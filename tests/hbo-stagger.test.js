import test from 'node:test';
import assert from 'node:assert/strict';
import { stagger } from '../tools/hbo-stagger.js';
import { C } from '../tools/hbo-events.js';

// one FM stream: a note at 0 keyed off at `off`, then a patch change and a note at `at`
const twoNotes = (off, at, patch = 1) => [[0, C.PATCH, 0], [0, C.NOTE, 9, 0], [off, C.KEYOFF], [at, C.PATCH, patch], [at, C.NOTE, 9, 0]];
const patchTicks = (ev) => ev.filter((e) => e[1] === C.PATCH).map((e) => e[0]);

test('stagger: patch loads that meet on a tick move apart, into ticks where their channel is silent', () => {
  const s = stagger({ ctl: [], pcm: [], fm: [twoNotes(10, 24), twoNotes(10, 24), twoNotes(10, 24)] }, 48, null);
  const loads = s.fm.map((ev) => patchTicks(ev)[1]);
  assert.equal(new Set(loads).size, 3, `three ticks: ${loads}`);
  assert.equal(s.preroll, 2, 'three patches on the first tick: two silent ticks before it');
  for (const t of loads) assert.ok(t >= 12 + 2 && t <= 24 + 2, `${t}: after the key off and its release, by the note`);
  for (const ev of s.fm) assert.deepEqual(ev.filter((e) => e[1] === C.NOTE).map((e) => e[0]), [2, 26], 'the notes do not move');
  assert.deepEqual(s.fm.map((ev) => patchTicks(ev)[0]).sort(), [0, 1, 2]);
});

test('stagger: a channel still sounding (no key off) keeps its patch load at its note; a cut frees it at once', () => {
  const legato = [[0, C.PATCH, 0], [0, C.NOTE, 9, 0], [24, C.PATCH, 1], [24, C.NOTE, 9, 0]];
  const cut = [[0, C.PATCH, 0], [0, C.NOTE, 9, 0], [6, C.VOL, 127], [6, C.KEYOFF], [24, C.PATCH, 1], [24, C.NOTE, 9, 0]];
  const busy = twoNotes(5, 24);                       // makes tick 24 and the ones before it contested
  const s = stagger({ ctl: [], pcm: [], fm: [legato, cut, busy] }, 48, null);
  assert.equal(patchTicks(s.fm[0])[1], 24 + s.preroll, 'legato: stays');
  assert.ok(patchTicks(s.fm[1])[1] >= 6 + s.preroll, 'after the cut');
});

test('stagger: the loop mark is crossed only where the song ends on the same patch; a restatement that changes nothing goes', () => {
  // both need patch 1 on the loop tick (24); channel 0 ends the song on it, channel 1 on patch 2
  const same = [[0, C.PATCH, 0], [0, C.NOTE, 9, 0], [10, C.KEYOFF], [24, C.PATCH, 1], [24, C.NOTE, 9, 0]];
  const other = [[0, C.PATCH, 0], [0, C.NOTE, 9, 0], [10, C.KEYOFF], [24, C.PATCH, 1], [24, C.NOTE, 9, 0], [36, C.KEYOFF],
    [40, C.PATCH, 2], [40, C.NOTE, 9, 0]];
  const s = stagger({ ctl: [], pcm: [], fm: [same, other] }, 48, 24);
  assert.equal(patchTicks(s.fm[1])[1], s.loopTick, 'ends on patch 2: a jump back needs the load at the mark');
  assert.ok(patchTicks(s.fm[0])[1] < s.loopTick, 'ends on patch 1: it makes way, before the mark');
  // patch 1 before the loop, at it, and at the end: the restated load at the loop is dropped
  const restated = [[0, C.PATCH, 1], [0, C.NOTE, 9, 0], [24, C.PATCH, 1], [24, C.NOTE, 9, 0]];
  const r = stagger({ ctl: [], pcm: [], fm: [restated] }, 48, 24);
  assert.deepEqual(patchTicks(r.fm[0]), [0]);
  assert.equal(r.dropped, 1);
});

test('stagger: at most five silent ticks at the start, and every stream (control and ADPCM too) moves with them', () => {
  const fm = Array.from({ length: 6 }, () => [[0, C.PATCH, 0], [0, C.NOTE, 9, 0]]);
  const s = stagger({ ctl: [[0, C.TEMPO, 198]], pcm: [[3, C.PCM, 0]], fm }, 48, 0);
  assert.deepEqual([s.preroll, s.total, s.loopTick, s.ctl[0][0], s.pcm[0][0]], [5, 53, 5, 5, 8]);
  const perTick = s.fm.map((ev) => patchTicks(ev)[0]).sort((a, b) => a - b);
  assert.deepEqual(perTick, [0, 1, 2, 3, 4, 5], 'one patch load a tick');
});

test('stagger: a channel silent at the song\'s end loads the loop\'s patch there, and its load at the loop may then move', () => {
  // loop at 24, needs patch 1 there; ends the song on patch 2, keyed off at 40: the end loads patch 1 again
  const ev = [[0, C.PATCH, 0], [0, C.NOTE, 9, 0], [10, C.KEYOFF], [24, C.PATCH, 1], [24, C.NOTE, 9, 0], [30, C.KEYOFF],
    [34, C.PATCH, 2], [34, C.NOTE, 9, 0], [40, C.KEYOFF]];
  const blocker = [[0, C.PATCH, 0], [0, C.NOTE, 9, 0], [10, C.KEYOFF], [24, C.PATCH, 1], [24, C.NOTE, 9, 0], [30, C.KEYOFF],
    [34, C.PATCH, 2], [34, C.NOTE, 9, 0]];                // ends sounding: its load stays at the loop
  const s = stagger({ ctl: [], pcm: [], fm: [ev, blocker] }, 48, 24);
  const t = patchTicks(s.fm[0]), values = s.fm[0].filter((e) => e[1] === C.PATCH).map((e) => e[2]);
  assert.deepEqual(values.slice(-1), [1], 'the song ends on the loop\'s patch');
  assert.ok(t.at(-1) >= 42 + s.preroll - 1 && t.at(-1) < s.total, 'in the silence after the last key off');
  assert.ok(t[1] < s.loopTick, 'the first pass loads it before the mark, out of the blocker\'s way');
  assert.equal(patchTicks(s.fm[1])[1], s.loopTick);
});

test('stagger: a load never passes an earlier one on its channel; no end preload where a key on comes first after the mark', () => {
  // patch B at 10 with no key on (a glide's instrument change), then patch C and a note at 20; another channel
  // holds tick 20, so C wants to move: it may not go before B
  const glide = [[0, C.PATCH, 0], [0, C.NOTE, 9, 0], [2, C.KEYOFF], [6, C.PAN, 0xc0], [10, C.PATCH, 1], [20, C.PATCH, 2], [20, C.NOTE, 9, 0]];
  const holder = [[0, C.PATCH, 0], [0, C.NOTE, 9, 0], [20, C.PATCH, 5], [20, C.NOTE, 9, 0]];
  const s = stagger({ ctl: [], pcm: [], fm: [glide, holder] }, 40, null);
  const loads = s.fm[0].filter((e) => e[1] === C.PATCH).map((e) => [e[0], e[2]]);
  const atNote = loads.filter(([t]) => t <= 20 + s.preroll).at(-1);
  assert.equal(atNote[1], 2, `the note plays patch 2: ${JSON.stringify(loads)}`);
  assert.ok(loads.every(([t], i) => i === 0 || t >= loads[i - 1][0]), 'in order');
  // patch A before the loop (10), retriggers at 12 and 13 on it, patch B at 20, A at 26, silent from 28: no end preload
  const q = [[0, C.PATCH, 1], [0, C.NOTE, 9, 0], [12, C.NOTE, 9, 0], [13, C.NOTE, 9, 0], [20, C.PATCH, 2], [20, C.NOTE, 9, 0],
    [26, C.PATCH, 1], [26, C.NOTE, 9, 0], [28, C.KEYOFF]];
  const r = stagger({ ctl: [], pcm: [], fm: [q] }, 40, 10);
  assert.deepEqual(r.fm[0].filter((e) => e[1] === C.PATCH).map((e) => e[2]), [1, 2, 1], 'no load added at the end');
});
