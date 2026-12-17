// Resource bounds of the public preview compiler (player/compile.js): `buffer` samples and
// `file` WAV samples count against the sample budget, and nothing is allocated or fetched past it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compileSong, resolvePreviewSample } from '../player/compile.js';
import { readBounded } from '../player/read-bounded.js';
import { pageSong, wavBytes, deferred, flushTasks } from './tracker-page-harness.js';

// Array construction past `max` elements throws instead of allocating, for the length of fn.
async function guardArrays(fn, max = 1e6) {
  const real = globalThis.Array;
  globalThis.Array = new Proxy(real, { construct(t, a) {
    if (typeof a[0] === 'number' && a[0] > max) throw new Error(`guard ${a[0]}`);
    return Reflect.construct(t, a);
  } });
  try { return await fn(); } finally { globalThis.Array = real; }
}

const song = (samples) => ({ ...pageSong('budget'), samples });
const fileOptions = (fetch, extra = {}) => ({ mode: 'public', fetchBase: 'https://example.test/', fetch, ...extra });

// A stand-in for a WebAudio AudioBuffer.
const audioBuffer = (frames, numberOfChannels = 1, sampleRate = 22050) => ({
  numberOfChannels, length: frames, sampleRate,
  getChannelData: (c) => Float32Array.from({ length: frames }, (_, i) => ((i + c) % 7) / 10),
});

test('a serialized buffer sample is refused by validation before anything is allocated', async () => {
  const s = song([{ buffer: { numberOfChannels: 100000000 } }]);
  const r = await guardArrays(() => compileSong(s));
  assert.equal(r.ok, false);
  assert.equal(r.it, null);
  assert.doesNotMatch(r.errors.join('\n'), /guard/);
  assert.match(r.errors.join('\n'), /^samples\[0\]: buffer must be an AudioBuffer/m);
  for (const buffer of [{ numberOfChannels: 1, length: 4, sampleRate: 8000 }, 'x', null, [1, 2]]) {
    const again = await guardArrays(() => compileSong(song([{ buffer }])));
    assert.equal(again.ok, false, JSON.stringify(buffer));
    assert.match(again.errors.join('\n'), /buffer must be an AudioBuffer/);
  }
  await assert.rejects(guardArrays(() => resolvePreviewSample({ buffer: { numberOfChannels: 1e8 } }, { mode: 'public' })),
    /buffer must be an AudioBuffer/);
});

test('an AudioBuffer from code compiles within channel and frame bounds', async () => {
  const ok = await compileSong(song([{ name: 'take', buffer: audioBuffer(300, 2), volume: 30 }]));
  assert.equal(ok.ok, true, ok.errors.join('\n'));
  assert.ok(ok.it.length > 300 * 2 * 2);
  const s = await resolvePreviewSample({ name: 'take', buffer: audioBuffer(10) }, { mode: 'public' });
  assert.equal(s.samplerate, 22050);
  assert.equal(s.channels.length, 1);
  assert.equal(s.channels[0].length, 10);
  assert.equal(s.buffer, undefined, 'the writer never sees the buffer itself');

  const three = await compileSong(song([{ buffer: audioBuffer(10, 3) }]));
  assert.match(three.errors.join('\n'), /^samples\[0\]: buffer must be an AudioBuffer with 1 or 2 channels/);
  const huge = { ...audioBuffer(1), length: 1e9, getChannelData: () => { throw new Error('read'); } };
  const big = await guardArrays(() => compileSong(song([{ buffer: huge }]), { maxSampleBytes16: 1000 }));
  assert.match(big.errors.join('\n'), /^samples\[0\]: sample data is 2000000000 bytes as 16-bit PCM \(limit 1000\)/);
  // Buffers and synth samples share one budget.
  const both = await compileSong(song([{ buffer: audioBuffer(400) }, { buffer: audioBuffer(400) }]), { maxSampleBytes16: 1000 });
  assert.match(both.errors.join('\n'), /samples: 1600 bytes of sample data as 16-bit PCM \(limit 1000/);
  // A channel that is not the buffer's length is refused, not written.
  const short = { ...audioBuffer(10), getChannelData: () => new Float32Array(3) };
  assert.match((await compileSong(song([{ buffer: short }]))).errors.join('\n'), /buffer channel 0 is not 10 frames/);
});

test('file samples count against the sample budget, and one URL is fetched once', async () => {
  const urls = [];
  const fetch = async (url) => { urls.push(String(url)); return new Response(wavBytes(80)); };
  const s = song([{ file: 'x.wav' }, { file: 'x.wav' }]);
  const r = await compileSong(s, fileOptions(fetch, { maxSampleBytes16: 200 }));
  assert.equal(r.ok, false);
  assert.equal(r.it, null);
  assert.match(r.errors.join('\n'), /samples\[1\]: x\.wav brings the sample data to 320 bytes as 16-bit PCM \(limit 200 in the public player\)/);
  assert.deepEqual(urls, ['https://example.test/x.wav']);

  urls.length = 0;
  const fits = await compileSong(s, fileOptions(fetch, { maxSampleBytes16: 320 }));
  assert.equal(fits.ok, true, fits.errors.join('\n'));
  assert.deepEqual(urls, ['https://example.test/x.wav']);
  // Synth data (a square wave is 512 bytes) and file data share the budget.
  const synthOnly = await compileSong(song([{ synth: { wave: 'square' } }]), fileOptions(fetch, { maxSampleBytes16: 600 }));
  assert.equal(synthOnly.ok, true, synthOnly.errors.join('\n'));
  const mixed = await compileSong(song([{ synth: { wave: 'square' } }, { file: 'x.wav' }]), fileOptions(fetch, { maxSampleBytes16: 600 }));
  assert.match(mixed.errors.join('\n'), /^samples\[1\]: x\.wav brings the sample data to 672 bytes/);
});

test('a WAV header over the budget is refused before its PCM is decoded', async () => {
  // 40044 bytes: inside the body bound for a 1000-byte budget (2 x 1000 + 64 KiB), 40000 bytes of PCM.
  const bytes = wavBytes(20_000);
  const opts = fileOptions(async () => new Response(bytes), { maxSampleBytes16: 1000 });
  const r = await guardArrays(() => compileSong(song([{ file: 'big.wav' }]), opts), 10_000);
  assert.equal(r.ok, false);
  assert.doesNotMatch(r.errors.join('\n'), /guard/);
  assert.match(r.errors.join('\n'), /^samples\[0\]: big\.wav brings the sample data to 40000 bytes as 16-bit PCM \(limit 1000/);
  await assert.rejects(guardArrays(() => resolvePreviewSample({ file: 'big.wav' }, opts), 10_000),
    /^Error: big\.wav is 40000 bytes as 16-bit PCM \(limit 1000\)/);
  // Past the body bound it is refused while reading.
  const huge = await compileSong(song([{ file: 'huge.wav' }]), fileOptions(async () => new Response(wavBytes(40_000)), { maxSampleBytes16: 1000 }));
  assert.match(huge.errors.join('\n'), /^samples\[0\]: huge\.wav is larger than 0\.06 MiB/);
});

test('a sample file response is read only up to its bound', async () => {
  let pulls = 0, cancelled = false;
  const endless = () => new Response(new ReadableStream({
    pull(c) { pulls++; c.enqueue(new Uint8Array(1024)); },
    cancel() { cancelled = true; },
  }));
  const r = await compileSong(song([{ file: 'endless.wav' }]), fileOptions(async () => endless(), { maxSampleBytes16: 4096 }));
  assert.equal(r.ok, false);
  assert.match(r.errors.join('\n'), /^samples\[0\]: endless\.wav is larger than/);
  assert.ok(cancelled, 'the stream is cancelled');
  assert.ok(pulls < 128, `${pulls} chunks read`); // 2 x 4096 bytes and 64 KiB of headroom
  // A declared length over the bound is refused before reading.
  pulls = 0;
  const declared = new Response(new ReadableStream({ pull(c) { pulls++; c.enqueue(new Uint8Array(1)); } }), { headers: { 'content-length': String(1e9) } });
  const d = await compileSong(song([{ file: 'declared.wav' }]), fileOptions(async () => declared, { maxSampleBytes16: 4096 }));
  assert.equal(d.ok, false);
  assert.ok(pulls <= 1, `${pulls} chunks read`);
});

test('sample files are fetched a few at a time, and none start after a refusal', async () => {
  const pending = new Map(), started = [];
  let inFlight = 0, peak = 0;
  const fetch = (url) => {
    started.push(String(url));
    inFlight++; peak = Math.max(peak, inFlight);
    const d = deferred();
    pending.set(String(url), d);
    return d.promise.finally(() => { inFlight--; });
  };
  const samples = Array.from({ length: 12 }, (_, i) => ({ file: `s${i}.wav` }));
  const run = compileSong(song(samples), fileOptions(fetch));
  for (let i = 0; i < 12; i++) {
    await flushTasks();
    const next = [...pending.entries()].find(([u]) => !u.endsWith('#done'));
    if (!next) break;
    pending.delete(next[0]);
    pending.set(`${next[0]}#done`, next[1]);
    next[1].resolve(new Response(wavBytes(20)));
  }
  const r = await run;
  assert.equal(r.ok, true, r.errors.join('\n'));
  assert.equal(started.length, 12);
  assert.equal(peak, 4, `${peak} fetches at once`);

  // Over budget on the first file: the queued ones never start.
  started.length = 0;
  const big = await compileSong(song(samples), fileOptions(async (url) => { started.push(url); return new Response(wavBytes(200)); }, { maxSampleBytes16: 100 }));
  assert.equal(big.ok, false);
  assert.ok(started.length <= 4, `${started.length} fetches started`);
});

test('readBounded still reads a body without a stream, within its limit', async () => {
  const bytes = new Uint8Array([1, 2, 3]);
  const res = { ok: true, arrayBuffer: async () => bytes.buffer };
  assert.deepEqual([...await readBounded(res, 3)], [1, 2, 3]);
  await assert.rejects(readBounded({ ok: true, arrayBuffer: async () => bytes.buffer }, 2, 'x'), /x is larger than/);
  // A shared pool bounds several bodies together.
  const pool = { left: 5, limit: 5, what: 'files' };
  await readBounded(new Response(new Uint8Array(3)), 10, 'a', pool);
  await assert.rejects(readBounded(new Response(new Uint8Array(3)), 10, 'b', pool), /files are larger than/);
});

// Like a WebAudio AudioBuffer: the fields are prototype getters, so JSON.stringify gives {}.
class GetterBuffer {
  #frames;
  constructor(frames) { this.#frames = frames; }
  get numberOfChannels() { return 1; }
  get length() { return this.#frames; }
  get sampleRate() { return 22050; }
  getChannelData() { return new Float32Array(this.#frames).fill(0.25); }
}

test('a shared cache never hands one buffer sample the PCM of another', async () => {
  const s = song([{ buffer: new GetterBuffer(300) }, { buffer: new GetterBuffer(10) }]);
  const plain = await compileSong(s, { maxSampleBytes16: 620 });
  assert.equal(plain.ok, true, plain.errors.join('\n'));
  const cache = new Map();
  const cached = await compileSong(s, { maxSampleBytes16: 620, cache });
  assert.equal(cached.ok, true, cached.errors.join('\n'));
  assert.equal(cached.it.length, plain.it.length, 'the module holds a 300-frame and a 10-frame sample');
  const s10 = await resolvePreviewSample({ buffer: new GetterBuffer(10) }, { cache });
  assert.equal(s10.channels[0].length, 10);
});

test('overlapping compiles that share a cache keep the file samples they counted', async () => {
  const cache = new Map();
  const slow = deferred();
  const tight = compileSong(song([{ file: 'x.wav' }]), fileOptions(() => slow.promise, { fetchBase: 'https://a.test/', maxSampleBytes16: 200, cache }));
  await flushTasks();
  const other = await compileSong(song([{ file: 'x.wav' }]), fileOptions(async () => new Response(wavBytes(300)), { fetchBase: 'https://b.test/', cache }));
  assert.equal(other.ok, true, other.errors.join('\n'));
  slow.resolve(new Response(wavBytes(80)));
  const r = await tight;
  const alone = await compileSong(song([{ file: 'x.wav' }]), fileOptions(async () => new Response(wavBytes(80)), { maxSampleBytes16: 200 }));
  assert.equal(r.ok, true, r.errors.join('\n'));
  assert.equal(r.it.length, alone.it.length, 'the 80-frame WAV that passed the budget is the one written');
  // A cached sample from another directory is not reused for the same relative name.
  const again = await compileSong(song([{ file: 'x.wav' }]), fileOptions(async () => new Response(wavBytes(80)), { fetchBase: 'https://a.test/', maxSampleBytes16: 200, cache }));
  assert.equal(again.ok, true, again.errors.join('\n'));
  assert.equal(again.it.length, alone.it.length);
});
