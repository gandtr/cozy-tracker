// The tracker page's transport, instruments and note previews (player/tracker.js), in a VM with
// fake audio engines (tests/tracker-page-harness.js). Regression tests for the 2026-11-10 audit.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { trackerPage, pageSong, plain, wavBytes } from './tracker-page-harness.js';
import { describeAsset } from '../tools/hosted/assets.js';
import { wavInstrument, songFileText } from '../player/tracker.js';
import { analyzeSongCore } from '../tools/analysis-core.js';
import { readDriver } from '../tools/json2sid.js';
import { sidSfxSong } from './fixtures/sid-sfx.js';

test('edit mode with nothing loaded suggests a song the public page can open', async () => {
  const t = trackerPage();
  t.$('edit').onclick();
  const suggested = /\(e\.g\. (\S+\.json)\)/.exec(t.$('meta').textContent)?.[1];
  assert.ok(suggested, t.$('meta').textContent);
  // the page lives in player/: the suggestion is relative to it
  const song = JSON.parse(fs.readFileSync(new URL('../player/' + suggested, import.meta.url), 'utf8'));
  t.serve(suggested, song);
  await t.load(suggested); // public compile: the suggested song must need no sample file the site does not serve
  assert.equal(t.tracker.doc?.json.title, song.title, t.$('meta').textContent);
  assert.doesNotMatch(t.$('meta').textContent, /^error/);
  t.$('edit').onclick();
  assert.equal(t.state().editMode, true);
});

test('play(order) while paused resumes the engine, with or without pending edits', async () => {
  const t = trackerPage({ search: '?muted=1' });
  t.serve('a.json', pageSong('A', [8, 8]));
  await t.load('a.json');
  await t.play();
  const engine = t.engines[0];
  t.$('pause').onclick();
  assert.equal(engine.paused, true);
  assert.equal(await t.tracker.play(1), true); // no edits: no new module, only a seek
  assert.equal(engine.plays.length, 1, 'nothing to recompile');
  assert.deepEqual(plain(engine.calls.filter((c) => c[0] === 'seek').at(-1)), ['seek', 1, 0]);
  assert.equal(t.state().playing, true);
  assert.equal(engine.paused, false, 'the engine plays what the tracker says is playing');
  // paused again with an edit pending: the new module plays (play() runs the engine)
  t.$('pause').onclick();
  t.tracker.doc.setCell(0, 0, 0, { note: 'C-5', instrument: 0 });
  assert.equal(await t.tracker.play(0), true);
  assert.equal(engine.plays.length, 2);
  assert.deepEqual([t.state().playing, engine.paused], [true, false]);
});

test('play(order) while paused resumes a SID song through the SID player\'s unpause, not the order seek', async () => {
  const t = trackerPage({ search: '?muted=1' });
  const sid = JSON.parse(fs.readFileSync(new URL('./fixtures/sid_hedgerow_reel.json', import.meta.url), 'utf8'));
  t.serve('reel.json', sid);
  await t.load('reel.json');
  await t.play();
  const engine = t.engines[0];
  assert.equal(engine.kind, 'sid');
  t.$('pause').onclick();
  assert.equal(engine.paused, true);
  const from = engine.calls.length;
  assert.equal(await t.tracker.play(1), true);
  // the fake's order seek leaves the pause alone, as the SID worklet's does once it only seeks
  assert.deepEqual(plain(engine.calls.slice(from).filter((c) => c[0] !== 'vol')), [['seek', 1, 0], 'unpause'], 'seek, then unpause; no new tune');
  assert.deepEqual([t.state().playing, engine.paused, engine.plays.length], [true, false, 1]);
});

// The tempo and pitch each module gets: the last factors sent after each play().
function factorsPerPlay(engine) {
  const out = [];
  for (const c of engine.calls) {
    if (c === 'play') out.push({ tempo: 1, pitch: 1 });
    else if (out.length && (c[0] === 'tempo' || c[0] === 'pitch')) out.at(-1)[c[0]] = c[1];
  }
  return out;
}

test('a SID song\'s length on the info line is the analysis\'s, in the driver\'s frames', async () => {
  // The driver counts PAL frames, not the IT clock: the song's bpm and speed over its rows would say otherwise.
  const song = JSON.parse(fs.readFileSync(new URL('./fixtures/sid_hedgerow_reel.json', import.meta.url), 'utf8'));
  const seconds = analyzeSongCore(song).metrics.seconds;
  const clock = `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
  const t = trackerPage();
  t.serve('pulse.json', song);
  await t.load('pulse.json');
  assert.match(t.$('meta').textContent, new RegExp(` orders · ${clock}`));
  assert.doesNotMatch(t.$('meta').textContent, /~/, 'not marked as an estimate');
  assert.equal(t.$('seek').max, seconds);
  // Hosted: admission's figure, the same.
  const hosted = trackerPage().mount({ mode: 'hosted', sidDriver: readDriver() });
  await hosted.tracker.load(song);
  assert.match(hosted.$('meta').textContent, new RegExp(` orders · ${clock}`));
});

test('tempo and pitch hold for every module played: ■ ▶, a recompile, the next song, a module file', async () => {
  const t = trackerPage({ search: '?muted=1' });
  // moved before any engine exists
  t.$('tempo').value = '1.5'; t.$('tempo').oninput();
  t.$('pitch').value = '0.75'; t.$('pitch').oninput();
  assert.equal(t.engines.length, 0);
  t.serve('a.json', pageSong('A'));
  await t.load('a.json');
  await t.play();
  const engine = t.engines[0];
  const set = { tempo: 1.5, pitch: 0.75 };
  assert.deepEqual(factorsPerPlay(engine), [set], 'the first module plays at the sliders\' factors');
  t.$('stop').onclick();
  await t.play();
  assert.deepEqual(factorsPerPlay(engine), [set, set], '■ ▶ makes a new module');
  t.$('edit').onclick();
  await t.key('z');
  await t.key(' ', 'Space'); // the edit recompiles
  await t.settled();
  assert.equal(engine.plays.length, 3);
  assert.deepEqual(factorsPerPlay(engine).at(-1), set, 'a recompile');
  t.serve('b.json', pageSong('B'));
  t.tracker.doc.markSaved(); // no "discard edits?" question
  await t.load('b.json');
  await t.play();
  assert.deepEqual(factorsPerPlay(engine).at(-1), set, 'the next song');
  t.serve('m.it', new ArrayBuffer(16));
  await t.load('m.it');
  await t.play();
  assert.equal(engine.plays.length, 5);
  assert.deepEqual(factorsPerPlay(engine).at(-1), set, 'a module file');
  assert.deepEqual([t.$('tempo').value, t.$('pitch').value], [1.5, 0.75], 'the sliders say what plays');
  // back to ×1: the next module plays as written
  t.$('tempoReset').onclick();
  t.$('pitchReset').onclick();
  t.$('stop').onclick();
  await t.play();
  assert.deepEqual(factorsPerPlay(engine).at(-1), { tempo: 1, pitch: 1 });
});

// The transport controls the SID player cannot follow: it seeks by order and plays at the PAL frame rate.
const SID_OFF = ['seek', 'tempo', 'pitch', 'tempoReset', 'pitchReset'];
const offFor = (t) => SID_OFF.filter((name) => t.$(name).disabled);

test('seek, tempo and pitch are off with a SID song or .sid file, with the reason, and back for IT', async () => {
  const sid = JSON.parse(fs.readFileSync(new URL('./fixtures/sid_hedgerow_reel.json', import.meta.url), 'utf8'));
  const psid = new Uint8Array(0x80); psid.set([0x50, 0x53, 0x49, 0x44]); // "PSID"
  for (const hosted of [false, true]) {
    const t = trackerPage({ search: '?muted=1' });
    const page = hosted ? t.mount({ mode: 'hosted', sidDriver: readDriver() }) : { tracker: t.tracker, $: t.$ };
    const $ = page.$, label = hosted ? 'hosted' : 'public';
    const play = async () => { $('play').onclick(); await t.settled(); };
    // Factors set before anything loads, for the IT songs below.
    $('tempo').value = '1.5'; $('tempo').oninput();
    $('pitch').value = '0.75'; $('pitch').oninput();
    await page.tracker.load(sid);
    await t.settled();
    assert.deepEqual(offFor({ $ }), SID_OFF, `${label}: a SID song`);
    for (const name of SID_OFF) assert.match($(name).title, /SID/, `${label}: ${name} says why`);
    await play();
    const engine = t.engines.at(-1);
    assert.equal(engine.kind, 'sid');
    $('seek').value = '30'; $('seek').onchange();
    assert.deepEqual(plain(engine.calls.filter((c) => ['tempo', 'pitch', 'pos'].includes(c[0]))), [], `${label}: nothing sent to the SID player`);
    assert.deepEqual([$('tempo').value, $('pitch').value], [1.5, 0.75], `${label}: the sliders keep their factors`);
    // An IT song: on again, and it plays at the factors.
    await page.tracker.load(pageSong('A'));
    await t.settled();
    assert.deepEqual(offFor({ $ }), [], `${label}: an IT song`);
    assert.equal($('tempo').title, 'tempo ×1.5 (double-click resets)');
    assert.equal($('tempoReset').title, 'reset tempo to ×1');
    await play();
    assert.equal(t.engines.at(-1).kind, 'it');
    assert.deepEqual(factorsPerPlay(t.engines.at(-1)).at(-1), { tempo: 1.5, pitch: 0.75 }, `${label}: the IT song plays at the factors`);
    if (hosted) continue;
    // Files: a .sid off, a module on.
    t.$('stop').onclick();
    t.$('file').onchange({ target: { files: [{ name: 'tune.sid', arrayBuffer: async () => psid.buffer }] } });
    await t.settled();
    assert.deepEqual(offFor(t), SID_OFF, 'a .sid file');
    t.serve('m.it', new ArrayBuffer(16));
    await t.load('m.it');
    assert.deepEqual(offFor(t), [], 'a module file');
  }
});

test('a note preview plays the open song\'s asset, not one of the same name from the song before', async () => {
  const t = trackerPage();
  const h = t.mount({ mode: 'hosted', assets: {} });
  const entry = async (frames) => { const bytes = wavBytes(frames); return { ...(await describeAsset(bytes)), bytes }; };
  const song = (title) => ({ ...pageSong(title), samples: [{ name: 'hit', asset: 'hit' }] });
  // a preview decodes its sample off the page's turn: wait for the source it starts, not for a fixed number of turns
  const preview = async () => {
    const had = t.sources.length;
    await t.key('z', 'KeyZ', { target: h.$('pat') });
    for (let i = 0; i < 2000 && t.sources.length === had; i++) await new Promise((resolve) => setTimeout(resolve, 1));
    await t.settled();
    assert.equal(t.sources.length, had + 1, 'the note key starts one preview');
    return t.sources.at(-1).buffer.length;
  };
  assert.equal(await h.tracker.load(song('A'), { assets: { hit: await entry(100) } }), true);
  h.$('edit').onclick();
  assert.equal(await preview(), 100, 'song A previews its own "hit"');
  assert.equal(await preview(), 100);
  assert.equal(t.sampleRequests.length, 1, 'a second note reuses the decoded sample');
  assert.equal(await h.tracker.load(song('B'), { assets: { hit: await entry(300) } }), true);
  assert.equal(h.tracker.doc.json.title, 'B');
  assert.equal(await preview(), 300, 'song B previews its own "hit"');
  h.tracker.destroy();
});

test('a SID song: ✕ remove keeps sound effects on their instruments, and + add offers no IT samples', async () => {
  const t = trackerPage();
  const sid = sidSfxSong();
  t.serve('sid.json', sid);
  await t.load('sid.json');
  assert.equal(t.tracker.doc.json.title, sid.title);
  t.$('edit').onclick();
  const sampleControls = ['instPath', 'instLoopLabel', 'instAdd', 'instFile'];
  assert.deepEqual(sampleControls.map((n) => t.$(n).hidden), [true, true, true, true], 'SID instruments are not samples');
  // even when reached (a stale button, say), + add refuses with a message instead of breaking the song
  t.$('instPath').value = 'library/samples/kick.wav';
  t.$('instAdd').onclick();
  await t.settled();
  assert.equal(t.tracker.doc.json.samples.length, sid.samples.length);
  assert.match(t.$('meta').textContent, /^instrument error: a SID song's instruments are SID programs/);
  // ✕ remove: an instrument no effect uses goes, and every effect keeps its sound
  const sounds = () => t.tracker.doc.json.sid.sfx.map((e) => [e.name, t.tracker.doc.json.samples[e.instrument].name]);
  const before = sounds();
  t.$('instSel').onchange({ target: { value: '0' } });
  t.$('instDel').onclick();
  assert.equal(t.tracker.doc.json.samples.length, sid.samples.length - 1);
  assert.deepEqual(sounds(), before);
  // one an effect plays stays, and the page says why
  const zap = t.tracker.doc.json.sid.sfx[0].instrument;
  t.$('instSel').onchange({ target: { value: String(zap) } });
  t.$('instDel').onclick();
  assert.equal(t.tracker.doc.json.samples.length, sid.samples.length - 1);
  assert.equal(t.$('meta').textContent, 'instrument error: instrument "noise tick" plays sound effect 0 ("tick"); change or remove that effect (sid.sfx) first');
  // an IT song shows the sample controls again
  t.tracker.doc.markSaved();
  t.serve('a.json', pageSong('A'));
  await t.load('a.json');
  assert.deepEqual(sampleControls.map((n) => t.$(n).hidden), [false, false, false, false]);
});

const savedBytes = (json) =>Buffer.byteLength(songFileText(json));

test('a WAV instrument that would make the saved song too large for the page to open is refused', () => {
  // the audit's trigger: 20 s of mono 44.1 kHz made a 19.6 MiB song, over the page's own limit
  const song = pageSong('A');
  assert.throws(() => wavInstrument(wavBytes(20 * 44100, { samplerate: 44100 }), { name: 'long', json: song }),
    /^Error: too long to keep in the song \(20 s of audio\): saved, the song would be over the 16 MiB a song file can have; about 1\d\.\d s of it would fit$/);
  // what is accepted saves within the limit, right up to it
  const limit = 200_000;
  const fit = (frames, json = song) => { try { return wavInstrument(wavBytes(frames), { name: 'w', json, limit }); } catch { return null; } };
  let lo = 1, hi = 50_000; // the largest WAV accepted
  while (lo < hi) { const mid = Math.ceil((lo + hi) / 2); if (fit(mid)) lo = mid; else hi = mid - 1; }
  const def = fit(lo);
  const saved = savedBytes({ ...song, samples: [...song.samples, def] });
  assert.ok(saved <= limit && saved > limit - 100, `${saved} bytes saved, limit ${limit}`);
  assert.equal(fit(lo + 1), null);
  // the estimate of what fits is one the user can act on
  const message = (() => { try { wavInstrument(wavBytes(2 * lo), { name: 'w', json: song, limit }); } catch (e) { return e.message; } })();
  const fitSeconds = +/about ([\d.]+) s of it would fit/.exec(message)[1];
  assert.ok(Math.abs(fitSeconds - lo / 22050) < 0.1, `${fitSeconds} s against ${lo / 22050} s`);
  // a song already near the limit has less room
  const bigger = { ...song, message: 'x'.repeat(100_000) };
  assert.ok(fit(lo, bigger) === null && fit(Math.floor(lo / 3), bigger) !== null);
  // a WAV that cannot fit even at the fewest bytes per value is refused from its header, before
  // decoding (so with no estimate)
  assert.throws(() => wavInstrument(wavBytes(limit / 4), { name: 'huge', json: song, limit }),
    /^Error: too long to keep in the song \(2\.3 s of audio\): saved, the song would be over the 0\.19 MiB a song file can have$/);
  // a single-cycle loop
  const loop = wavInstrument(wavBytes(64), { name: 'cyc', loop: true, json: song });
  assert.deepEqual([loop.loop, loop.c5speed, loop.volume], [{ start: 0, end: 64 }, Math.round(64 * 261.6256), 32]);
});

test('the WAV input refuses a too-long WAV with a message; an accepted one saves a song the page opens again', async () => {
  const limit = 200_000;
  const t = trackerPage({ jsonLimit: limit });
  t.serve('a.json', pageSong('A'));
  await t.load('a.json');
  const pick = async (name, bytes) => {
    const input = { files: [{ name, size: bytes.length, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) }], value: name };
    await t.$('instFile').onchange({ target: input });
    await t.settled();
    assert.equal(input.value, '', 'the input is ready for the next file');
  };
  await pick('long.wav', wavBytes(20_000));
  assert.match(t.$('meta').textContent, /^instrument error: long\.wav: too long to keep in the song \(0\.9 s of audio\): saved, the song would be over the 0\.19 MiB a song file can have; about 0\.\d s of it would fit$/);
  assert.equal(t.tracker.doc.json.samples.length, 1, 'nothing added');
  await pick('short.wav', wavBytes(2000));
  assert.equal(t.tracker.doc.json.samples.length, 2);
  assert.equal(t.tracker.doc.json.samples[1].name, 'short');
  t.$('dlJson').onclick();
  const file = t.downloads.at(-1);
  assert.equal(file.name, 'a.json');
  assert.ok(file.blob.size <= limit, `${file.blob.size} bytes`);
  // and the page opens it again
  t.serve('again.json', new Response(await file.blob.arrayBuffer()));
  await t.load('again.json');
  assert.equal(t.tracker.doc.json.samples[1].name, 'short');
});

test('two WAV imports in flight together cannot both pass the size limit', async () => {
  const limit = 200_000;
  const t = trackerPage({ jsonLimit: limit });
  const song = pageSong('A');
  t.serve('a.json', song);
  await t.load('a.json');
  // a WAV that takes about 60% of the room: one fits, two do not
  const cost = (frames) => savedBytes({ ...song, samples: [...song.samples, wavInstrument(wavBytes(frames), { name: 'w', json: song })] }) - savedBytes(song);
  const frames = Math.floor(10_000 * 0.6 * (limit - savedBytes(song)) / cost(10_000));
  const file = (name) => { const bytes = wavBytes(frames); return { name, size: bytes.length, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) }; };
  const names = () => t.tracker.doc.json.samples.map((s) => s.name);
  // Sample checks wait for release(): each import has passed its first size check and waits
  // there, which is where an overlapping import, an undo or a load can land.
  t.holdSamples(true);
  const pick = async (name) => {
    const requests = t.sampleRequests.length;
    const done = t.$('instFile').onchange({ target: { files: [file(name)], value: name } });
    await t.settled();
    assert.equal(t.sampleRequests.length, requests + 1, `${name} passed its first check and waits`);
    return { done, release: () => { t.sampleRequests.at(requests).release(); return done.then(t.settled); } };
  };
  // both are picked before either is added
  const first = await pick('one.wav'), second = await pick('two.wav');
  await first.release();
  await second.release();
  assert.deepEqual(names(), ['sq', 'one'], 'only the first fits');
  assert.match(t.$('meta').textContent, /^instrument error: two\.wav: too long to keep in the song \([\d.]+ s of audio\): saved, the song would be over the 0\.19 MiB a song file can have; about [\d.]+ s of it would fit$/);
  t.$('dlJson').onclick();
  assert.ok(t.downloads.at(-1).blob.size <= limit, `${t.downloads.at(-1).blob.size} bytes`);
  // an undo landing while an import waits: removing "one" makes room, the import checks against
  // that, then the undo brings "one" back before the import is added
  t.$('instSel').onchange({ target: { value: '1' } });
  t.$('instDel').onclick();
  assert.deepEqual(names(), ['sq']);
  const four = await pick('four.wav');
  await t.key('z', 'KeyZ', { ctrlKey: true });
  assert.deepEqual(names(), ['sq', 'one']);
  await four.release();
  assert.deepEqual(names(), ['sq', 'one'], 'the undo stands; the import is refused');
  assert.match(t.$('meta').textContent, /^instrument error: four\.wav: too long to keep in the song/);
  // a load landing while an import waits: the import is dropped, not added to the new song
  t.$('instSel').onchange({ target: { value: '1' } });
  t.$('instDel').onclick(); // room for one again
  assert.deepEqual(names(), ['sq']);
  t.tracker.doc.markSaved();
  const three = await pick('three.wav');
  t.holdSamples(false);
  t.serve('b.json', pageSong('B'));
  await t.load('b.json');
  await three.release();
  assert.equal(t.tracker.doc.json.title, 'B');
  assert.deepEqual(names(), ['sq']);
});

test('a note preview never serializes the instrument it plays', async () => {
  const t = trackerPage({ spyStringify: true });
  const song = { ...pageSong('A'), samples: [{ name: 'pcm', samplerate: 22050, channels: [Array.from({ length: 50_000 }, (_, i) => (i % 100) / 100)] }] };
  t.serve('a.json', song);
  await t.load('a.json');
  t.$('edit').onclick();
  const before = t.stringified.length;
  await t.key('z');
  await t.settled();
  await t.key('x');
  await t.settled();
  assert.equal(t.sources.length, 2, 'both notes previewed');
  assert.equal(t.sampleRequests.length, 1, 'the second reuses the decoded sample');
  const big = t.stringified.slice(before).filter((s) => s.value?.channels || s.size > 1000);
  assert.deepEqual(big.map((s) => s.size), [], 'no sample definition was stringified');
});

test('manual structure editing: order list, patterns, tracks, tempo, and cell vol/fx compile cleanly and undo', async () => {
  const t = trackerPage({ search: '?muted=1' });
  const hosted = t.mount({ mode: 'hosted', sidDriver: readDriver() });
  const $ = hosted.$;
  const doc = () => hosted.tracker.doc;
  const start = pageSong('EditMe', [8, 8]);
  assert.equal(await hosted.tracker.load(start), true);
  $('edit').onclick();
  assert.equal($('structBar').classList.contains('show'), true);

  // Order list: insert slot, assign pattern, move, remove
  $('ordAdd').onclick();
  assert.deepEqual(plain(doc().json.order), [0, 0, 1]);
  $('ordPat').onchange({ target: { value: '1' } });
  assert.deepEqual(plain(doc().json.order), [0, 1, 1]);
  $('ordLeft').onclick();
  assert.deepEqual(plain(doc().json.order), [1, 0, 1]);
  $('ordDel').onclick();
  assert.deepEqual(plain(doc().json.order), [0, 1]);

  // Patterns: add blank, rename, resize, duplicate, delete
  $('patAdd').onclick(); // inserts pattern 2 at order 1
  assert.equal(doc().json.patterns.length, 3);
  assert.deepEqual(plain(doc().json.order), [0, 2, 1]);
  $('patName').value = 'chorus';
  $('patName').onchange();
  assert.equal(doc().json.patterns[2].name, 'chorus');
  $('patRows').value = '16';
  $('patRows').onchange();
  assert.equal(doc().json.patterns[2].rows, 16);
  // Hosted cap on pattern rows (>256 refused cleanly)
  $('patRows').value = '512';
  $('patRows').onchange();
  assert.equal(doc().json.patterns[2].rows, 16);
  assert.match($('meta').textContent, /rows must be 1\.\.256/);
  $('patDup').onclick(); // duplicates pattern 2 -> pattern 3 at order 2
  assert.equal(doc().json.patterns.length, 4);
  assert.equal(doc().json.patterns[3].name, 'chorus copy');
  $('patDel').onclick(); // deletes pattern 3 and its lone order slot in one step
  assert.equal(doc().json.patterns.length, 3);
  assert.deepEqual(plain(doc().json.order), [0, 2, 1]);

  // Tracks/channels: add, rename, remove
  assert.equal($('chAdd').hidden, false);
  $('chAdd').onclick();
  assert.equal(hosted.tracker.state.grid.channels.length, 2);
  $('chName').value = 'bass';
  $('chName').onchange();
  assert.equal(doc().json.channelnames[1], 'bass');
  assert.equal(hosted.tracker.state.grid.channels[1], 'bass');
  $('chDel').onclick();
  assert.equal(hosted.tracker.state.grid.channels.length, 1);

  // Tempo & speed
  $('songBpm').value = '144';
  $('songBpm').onchange();
  $('songTicks').value = '4';
  $('songTicks').onchange();
  assert.deepEqual([doc().json.bpm, doc().json.ticks], [144, 4]);

  // Cell volume & FX editing + validation (selOrder is now slot 2 -> pattern 1)
  const activePat = doc().json.order[2];
  $('cellVol').value = '32'; // shorthand -> v32
  $('cellVol').onchange();
  $('cellFx').value = 'h44'; // uppercased -> H44
  $('cellFx').onchange();
  assert.deepEqual(plain(doc().json.patterns[activePat].channels[0][0]), { vol: 'v32', fx: 'H44' });
  $('cellFx').value = 'bad!';
  $('cellFx').onchange();
  assert.match($('meta').textContent, /cell error/);
  assert.equal($('cellFx').value, 'H44');
  // Clearing both vol and fx deletes the empty event
  $('cellVol').value = '';
  $('cellVol').onchange();
  $('cellFx').value = '';
  $('cellFx').onchange();
  assert.equal(doc().json.patterns[activePat].channels[0][0], undefined);

  // Edited song passes admission and compiles/plays
  await t.runTimers();
  assert.equal(hosted.tracker.state.admission.ok, true, JSON.stringify(hosted.tracker.state.admission.errors));
  assert.equal(await hosted.tracker.play(), true);

  // Undo unwinds back to clean start
  while (doc().undo());
  assert.equal(doc().dirty, false);
  assert.deepEqual(plain(doc().json.order), [0, 1]);
  assert.equal(doc().json.patterns.length, 2);
  hosted.tracker.destroy();
});

test('SID song edit mode hides IT track/BPM controls and edits SID speed and voice names', async () => {
  const t = trackerPage({ search: '?muted=1' });
  const sid = JSON.parse(fs.readFileSync(new URL('./fixtures/sid_hedgerow_reel.json', import.meta.url), 'utf8'));
  t.serve('sid.json', sid);
  await t.load('sid.json');
  t.$('edit').onclick();
  assert.equal(t.$('chAdd').hidden, true);
  assert.equal(t.$('chDel').hidden, true);
  assert.equal(t.$('bpmWrap').hidden, true);
  assert.equal(t.$('ticksWrap').hidden, true);
  assert.equal(t.$('sidSpeedWrap').hidden, false);
  t.$('sidSpeed').value = '5';
  t.$('sidSpeed').onchange();
  assert.equal(t.tracker.doc.json.sid.speed, 5);
  t.$('chName').value = 'pulse bass';
  t.$('chName').onchange();
  assert.equal(t.tracker.doc.json.channelnames[0], 'pulse bass');
  t.tracker.doc.undo();
  t.tracker.doc.undo();
  assert.equal(t.tracker.doc.dirty, false);
});
