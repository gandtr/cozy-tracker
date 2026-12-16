import test from 'node:test';
import assert from 'node:assert/strict';
import { CozyScore } from '../player/cozy-score.js';

// A fake AudioContext and chiptune3 player: enough to see what CozyScore asks of them.
function param(value) {
  return {
    value,
    events: [],
    cancelScheduledValues() {},
    setValueAtTime(v, t) { this.events.push(['set', v, t]); this.value = v; },
    linearRampToValueAtTime(v, t) { this.events.push(['ramp', v, t]); this.value = v; },
  };
}
function fakeContext() {
  return {
    currentTime: 10,
    destination: {},
    state: 'running',
    createGain() { return { gain: param(1), connect() {}, disconnect() {} }; },
    suspend() { this.state = 'suspended'; },
    resume() { this.state = 'running'; },
  };
}
function fakePlayer() {
  const handlers = {};
  const on = (name) => (cb) => { (handlers[name] ??= []).push(cb); };
  const fire = (name, v) => { for (const cb of handlers[name] ?? []) cb(v); };
  const p = {
    calls: [],
    module: null,
    gain: { connect() {} },
    onInitialized: on('init'), onMetadata: on('meta'), onError: on('error'), onProgress: on('progress'),
    play(buf) { p.calls.push(['play', buf.name]); p.module = buf.name; if (!buf.broken) queueMicrotask(() => fire('meta', {})); else queueMicrotask(() => fire('error', { type: 'ptr' })); },
    pause() { p.calls.push(['pause']); },
    unpause() { p.calls.push(['unpause']); },
    setOrderRow(o, r) { p.calls.push(['seek', o, r]); },
    stop() { p.calls.push(['stop']); },
    progress: (order, row) => fire('progress', { order, row }),
  };
  queueMicrotask(() => fire('init'));
  return p;
}
function score(opts = {}) {
  const players = [];
  const fetched = [];
  const s = new CozyScore({
    context: fakeContext(),
    createPlayer: () => { const p = fakePlayer(); players.push(p); return p; },
    fetch: async (url) => { fetched.push(url); return { name: url, broken: url.includes('broken') }; },
    fadeOut: 1,
    ...opts,
  });
  const audible = () => players.find((p) => s._live?.player === p);
  return { s, players, fetched, audible };
}
const settle = () => new Promise((r) => setTimeout(r, 0));

test('the first cue starts its module at once, from the start, at full level', async () => {
  const { s, audible } = score();
  const changes = [];
  s.onChange((u) => changes.push(u));
  assert.equal(await s.cue('title.it'), true);
  assert.equal(s.url, 'title.it');
  assert.deepEqual(audible().calls, [['play', 'title.it'], ['pause'], ['seek', 0, 0], ['unpause']]);
  assert.equal(s._live.gain.gain.value, 1);
  assert.deepEqual(changes, ['title.it']);
  s.dispose();
});

test('a later cue loads ahead and switches on the playing module\'s next bar line', async (t) => {
  const { s, players } = score();
  await s.cue('title.it');
  const [a, b] = players;
  const next = s.cue('stage1.it');
  await settle();
  assert.deepEqual(b.calls, [['play', 'stage1.it'], ['pause']], 'loaded and held at its start');
  a.progress(0, 3);
  a.progress(0, 5);
  a.progress(0, 5);
  a.progress(0, 15);
  assert.equal(s.url, 'title.it', 'no bar line yet');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  a.progress(0, 16);
  assert.equal(await next, true);
  assert.equal(s.url, 'stage1.it');
  assert.deepEqual(b.calls.slice(2), [['seek', 0, 0], ['unpause']]);
  assert.deepEqual(a.calls.at(-1), ['unpause'], 'the old module keeps sounding while it fades');
  const fade = s._decks[0].gain.gain.events.at(-1);
  assert.deepEqual(fade, ['ramp', 0, 11], 'faded out over fadeOut seconds');
  t.mock.timers.tick(1050);
  assert.deepEqual(a.calls.at(-1), ['pause'], 'then it stops rendering');
  s.dispose();
});

test('a bar line can be a new order\'s row 0 after a pattern of odd length', async () => {
  const { s, players } = score();
  await s.cue('title.it');
  const next = s.cue('shop.it');
  await settle();
  players[0].progress(3, 40);
  players[0].progress(4, 0);
  assert.equal(await next, true);
  s.dispose();
});

test('the latest cue wins, and a cue for the playing module cancels the wait', async () => {
  const { s, players } = score();
  await s.cue('title.it');
  const first = s.cue('stage1.it');
  const second = s.cue('boss.it');
  assert.equal(await first, false);
  await settle();
  players[0].progress(1, 0);
  assert.equal(await second, true);
  assert.equal(s.url, 'boss.it');
  assert.ok(!players[1].calls.some((c) => c[1] === 'stage1.it'), 'the replaced cue never loads');

  const third = s.cue('title.it');
  assert.equal(await s.cue('boss.it'), true);
  assert.equal(await third, false);
  assert.equal(s.url, 'boss.it');
  s.dispose();
});

test('a module that does not load rejects its cue and leaves the playing one alone', async () => {
  const { s, players } = score();
  await s.cue('title.it');
  await assert.rejects(s.cue('broken.it'), /module failed to load \(ptr\)/);
  players[0].progress(0, 16);
  assert.equal(s.url, 'title.it');
  assert.equal(s._pending, null);
  s.dispose();
});

test('a cue made while paused switches at once, silently, for resume', async () => {
  const { s, players } = score();
  await s.cue('title.it');
  s.pause();
  assert.equal(s.context.state, 'running', 'a context the host passed in is not suspended');
  assert.deepEqual(players[0].calls.at(-1), ['pause'], 'the score pauses its module instead');
  assert.equal(await s.cue('ending.it'), true);
  assert.deepEqual(s._decks[0].gain.gain.events.at(-1), ['set', 0, 10], 'the old module is cut, not faded');
  assert.deepEqual(players[1].calls.at(-1), ['seek', 0, 0], 'the new one waits at its start');
  s.resume();
  assert.equal(players[1].module, 'ending.it');
  assert.deepEqual(players[1].calls.at(-1), ['unpause']);
  s.dispose();
});

test('no bar line within maxWait: the switch happens on the next report', async () => {
  const { s, players } = score({ maxWait: 0 });
  await s.cue('title.it');
  const next = s.cue('stage1.it');
  await settle();
  players[0].progress(0, 7);
  assert.equal(await next, true);
  s.dispose();
});

test('modules are fetched once and a deck reloads only when it holds another module', async () => {
  const { s, players, fetched } = score();
  await s.cue('a.it');
  const toB = s.cue('b.it');
  await settle();
  players[0].progress(0, 16);
  await toB;
  await new Promise((r) => setTimeout(r, 1100)); // let deck 0 finish fading a.it
  const toA = s.cue('a.it');
  await settle();
  players[1].progress(0, 32);
  await toA;
  assert.deepEqual(fetched, ['a.it', 'b.it']);
  assert.equal(players[0].calls.filter((c) => c[0] === 'play').length, 1, 'a.it was still loaded on its deck');
  assert.deepEqual(players[0].calls.slice(-2), [['seek', 0, 0], ['unpause']], 'and restarts from the top');
  s.dispose();
});
