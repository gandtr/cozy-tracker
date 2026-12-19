// player/background-audio.js: the silent keeper element and the Media Session calls that let a
// page playing through Web Audio go on in the background and show on a phone's lock screen.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createBackgroundAudio, silenceWav } from '../player/background-audio.js';

/** A window with the pieces the module uses, each recording what is asked of it. */
function fakeEnv(options = {}) {
  const log = [], audios = [], handlers = {}, docListeners = {};
  class Audio {
    constructor() { this.paused = true; this.listeners = {}; this.attributes = {}; audios.push(this); }
    addEventListener(type, fn) { this.listeners[type] = fn; }
    setAttribute(name, value) { this.attributes[name] = value; }
    removeAttribute(name) { delete this.attributes[name]; if (name === 'src') this.src = ''; }
    play() { log.push('keeper.play'); if (options.refusePlay) return Promise.reject(new Error('NotAllowedError')); this.paused = false; return Promise.resolve(); }
    // As in a browser: the element is paused at once, and its pause event comes a task later.
    pause() { log.push('keeper.pause'); if (this.paused) return; this.paused = true; queueMicrotask(() => this.listeners.pause?.()); }
    /** The system pauses the element (another app took the sound). */
    systemPause() { this.paused = true; this.listeners.pause?.(); }
  }
  const mediaSession = {
    playbackState: 'none', metadata: null, position: undefined,
    setActionHandler(name, fn) {
      if (options.unknownActions?.includes(name)) throw new TypeError(`unknown action ${name}`);
      if (fn) handlers[name] = fn; else delete handlers[name];
    },
    setPositionState(state) { this.position = state ?? null; },
  };
  const env = {
    navigator: { mediaSession, audioSession: { type: 'auto' } },
    document: { visibilityState: 'visible', addEventListener(type, fn) { docListeners[type] = fn; }, removeEventListener(type) { delete docListeners[type]; } },
    Audio, Blob: class { constructor(parts, opts) { this.parts = parts; this.type = opts.type; } },
    URL: { createObjectURL: (blob) => { log.push(`url:${blob.type}:${blob.parts[0].length}`); return 'blob:keeper'; }, revokeObjectURL: (url) => log.push(`revoke:${url}`) },
    MediaMetadata: class { constructor(init) { Object.assign(this, init); } },
  };
  return { env, log, audios, handlers, mediaSession, docListeners };
}

function fakeContext(state = 'running') {
  const ctx = { state, resumed: 0, listeners: {},
    addEventListener(type, fn) { ctx.listeners[type] = fn; }, removeEventListener(type) { delete ctx.listeners[type]; },
    resume() { ctx.resumed++; ctx.state = 'running'; return Promise.resolve(); } };
  return ctx;
}

test('the keeper is six seconds of 48 kHz 16-bit stereo silence in a well-formed WAV', () => {
  const wav = silenceWav();
  const view = new DataView(wav.buffer), text = (at) => String.fromCharCode(...wav.subarray(at, at + 4));
  assert.deepEqual([text(0), text(8), text(12), text(36)], ['RIFF', 'WAVE', 'fmt ', 'data']);
  assert.equal(view.getUint32(4, true), wav.length - 8);
  assert.deepEqual([view.getUint16(20, true), view.getUint16(22, true), view.getUint32(24, true), view.getUint16(34, true)], [1, 2, 48000, 16]);
  assert.equal(view.getUint32(28, true), 48000 * 4);
  assert.equal(view.getUint32(40, true), wav.length - 44);
  assert.equal((wav.length - 44) / (48000 * 4), 6, 'Chrome on Android wants five seconds or more');
  assert.ok(wav.subarray(44).every((b) => b === 0));
});

test('playing starts the keeper once and names the sound as music; paused and stopped stop it', () => {
  const { env, log, audios, mediaSession } = fakeEnv();
  const bg = createBackgroundAudio(env);
  assert.equal(audios.length, 0, 'nothing is made before the music plays');
  bg.playing();
  assert.equal(env.navigator.audioSession.type, 'playback');
  assert.equal(audios.length, 1);
  assert.deepEqual([audios[0].loop, audios[0].src, audios[0].disableRemotePlayback, audios[0].attributes['x-webkit-airplay']], [true, 'blob:keeper', true, 'deny']);
  assert.equal(mediaSession.playbackState, 'playing');
  bg.playing(); // the next track: the keeper already plays
  assert.deepEqual(log.filter((l) => l === 'keeper.play'), ['keeper.play']);
  bg.paused();
  assert.deepEqual([audios[0].paused, mediaSession.playbackState], [true, 'paused']);
  bg.playing();
  assert.equal(log.filter((l) => l === 'keeper.play').length, 2);
  bg.stopped();
  assert.deepEqual([audios[0].paused, mediaSession.playbackState], [true, 'none']);
  assert.equal(audios.length, 1, 'one element for the life of the player');
});

test('the system\'s buttons run the page\'s handlers; a pause by the system pauses the music, the page\'s own does not', () => {
  const { env, audios, handlers, mediaSession } = fakeEnv({ unknownActions: ['stop'] });
  const bg = createBackgroundAudio(env);
  const ran = [];
  bg.actions({ play: () => ran.push('play'), pause: () => ran.push('pause'), stop: () => ran.push('stop'), nexttrack: () => ran.push('next'), seekto: (s) => ran.push(`seek ${s}`) });
  assert.deepEqual(Object.keys(handlers).sort(), ['nexttrack', 'pause', 'play', 'seekto'], 'an action this browser refuses does not stop the others');
  handlers.nexttrack({ action: 'nexttrack' });
  handlers.seekto({ action: 'seekto', seekTime: 12.5 });
  assert.deepEqual(ran, ['next', 'seek 12.5']);
  bg.playing();
  audios[0].systemPause();
  assert.deepEqual(ran.slice(2), ['pause']);
  assert.equal(mediaSession.playbackState, 'paused');
  bg.playing();
  bg.paused(); // the page paused: its own element pause is not a request
  audios[0].listeners.pause();
  assert.deepEqual(ran.slice(2), ['pause']);
  // A handler that throws is the page's problem, not the system's.
  bg.actions({ play: () => { throw new Error('boom'); } });
  assert.doesNotThrow(() => handlers.play({ action: 'play' }));
  assert.equal(handlers.pause, undefined, 'an action left out is taken away');
});

test('the pause event of the page\'s own stop, arriving after the next play, does not pause the new music', async () => {
  const { env, audios, mediaSession } = fakeEnv();
  const bg = createBackgroundAudio(env);
  const ran = [];
  bg.actions({ pause: () => ran.push('pause') });
  bg.playing();
  for (const end of ['stopped', 'paused']) {
    bg[end]();   // the keeper pauses; its event is still on its way
    bg.playing(); // Stop then Play in one go: the next track
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(ran, [], `${end}: the late event is not a request to pause`);
    assert.deepEqual([audios[0].paused, mediaSession.playbackState], [false, 'playing'], end);
  }
  // A pause that nothing follows is still the page's own.
  bg.paused();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(ran, []);
});

test('metadata and position reach the session; an unknown length clears the position', () => {
  const { env, mediaSession } = fakeEnv();
  const bg = createBackgroundAudio(env);
  bg.describe({ title: 'Cobalt Glider', artist: 'GPT-6.3 Astra', album: 'Cozy Tracker', artwork: [{ src: 'https://tracker.coze.org/assets/logo.png', sizes: '1024x1024', type: 'image/png' }] });
  assert.deepEqual({ ...mediaSession.metadata }, { title: 'Cobalt Glider', artist: 'GPT-6.3 Astra', album: 'Cozy Tracker',
    artwork: [{ src: 'https://tracker.coze.org/assets/logo.png', sizes: '1024x1024', type: 'image/png' }] });
  bg.describe({ title: 'No art' });
  assert.deepEqual({ ...mediaSession.metadata }, { title: 'No art', artist: '', album: '', artwork: [] });
  bg.position(102, 30);
  assert.deepEqual(mediaSession.position, { duration: 102, playbackRate: 1, position: 30 });
  bg.position(102, 500);
  assert.equal(mediaSession.position.position, 102, 'a position past the end is the end');
  bg.position(NaN, 3);
  assert.equal(mediaSession.position, null);
  bg.position(0);
  assert.equal(mediaSession.position, null);
});

test('a context an interruption stopped is resumed while music is wanted, and not otherwise', () => {
  const { env, docListeners } = fakeEnv();
  const bg = createBackgroundAudio(env);
  const ctx = fakeContext('suspended');
  bg.watch(ctx);
  assert.equal(ctx.resumed, 0, 'nothing plays: the context is left alone');
  bg.playing();
  assert.equal(ctx.resumed, 1);
  ctx.state = 'interrupted'; // a phone call
  ctx.listeners.statechange();
  assert.equal(ctx.resumed, 2);
  ctx.state = 'suspended';
  env.document.visibilityState = 'hidden';
  docListeners.visibilitychange();
  assert.equal(ctx.resumed, 2, 'not while the page is hidden on that event');
  env.document.visibilityState = 'visible';
  docListeners.visibilitychange();
  assert.equal(ctx.resumed, 3);
  bg.paused();
  ctx.state = 'suspended';
  ctx.listeners.statechange();
  assert.equal(ctx.resumed, 3, 'paused on purpose: it stays suspended');
  ctx.state = 'closed';
  bg.playing();
  assert.equal(ctx.resumed, 3, 'a closed context is never resumed');
});

test('where the browser has none of it, or refuses, every call is a no-op', async () => {
  for (const env of [{}, { navigator: {} }, fakeEnv({ refusePlay: true }).env,
    { navigator: { mediaSession: { setActionHandler() { throw new Error('no'); }, setPositionState() { throw new Error('no'); } } }, Audio: class { constructor() { throw new Error('no audio'); } } }]) {
    const bg = createBackgroundAudio(env);
    assert.doesNotThrow(() => {
      bg.actions({ play() {}, pause() {} });
      bg.playing(); bg.watch(fakeContext('suspended')); bg.describe({ title: 'T' }); bg.position(10, 1); bg.paused(); bg.stopped(); bg.dispose(); bg.playing();
    });
  }
  await new Promise((resolve) => setImmediate(resolve)); // a refused play() rejects quietly
});

test('dispose stops the keeper, frees its address and gives the buttons back', () => {
  const { env, log, audios, handlers, mediaSession, docListeners } = fakeEnv();
  const bg = createBackgroundAudio(env);
  const ctx = fakeContext();
  bg.actions({ play() {}, pause() {} });
  bg.playing(); bg.watch(ctx); bg.describe({ title: 'T' });
  bg.dispose();
  assert.deepEqual(Object.keys(handlers), []);
  assert.deepEqual([mediaSession.playbackState, mediaSession.metadata, audios[0].paused], ['none', null, true]);
  assert.ok(log.includes('revoke:blob:keeper'));
  assert.deepEqual([Object.keys(docListeners), Object.keys(ctx.listeners)], [[], []]);
  bg.playing();
  assert.equal(audios.length, 1, 'nothing starts again after dispose');
});
