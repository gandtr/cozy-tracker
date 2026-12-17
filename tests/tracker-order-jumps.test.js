// Order-list edits keep every order index in the song pointing at the same music: Bxx jumps in
// pattern cells, adaptive.sections, sid.loop and sid.sections. And a SID song always has 3 voices.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { TrackerDoc } from '../player/tracker-doc.js';
import { trackerPage, pageSong, plain } from './tracker-page-harness.js';

const copy = (x) => JSON.parse(JSON.stringify(x));
const fx = (doc, p, row = 0, c = 0) => doc.json.patterns[p].channels[c][row]?.fx;

// Each edit, then undo and redo, restores the exact JSON on both sides.
function assertUndoRedo(doc, before) {
  const after = copy(doc.json);
  doc.undo();
  assert.deepEqual(doc.json, before, 'undo restores the JSON before the edit');
  doc.redo();
  assert.deepEqual(doc.json, after, 'redo restores the JSON after the edit');
}

// order [0, 1, 2]; pattern 2 loops back to order 1 on its last row.
const loopSong = () => {
  const s = pageSong('loop', [8, 8, 8]);
  s.patterns[2].channels[0][7] = { note: 'C-5', instrument: 0, fx: 'B01' };
  return s;
};

test('removeOrder shifts a later jump target down with the sections (audit repro)', () => {
  const s = pageSong('orders', [8, 8, 8]);
  s.patterns[0].channels[0][0] = { fx: 'B02' };
  s.adaptive = { sections: { boss: [2, 2] } };
  const d = new TrackerDoc(s);
  const before = copy(d.json);
  d.removeOrder(1);
  assert.deepEqual(d.json.order, [0, 2]);
  assert.deepEqual(d.json.adaptive.sections, { boss: [1, 1] });
  assert.equal(fx(d, 0), 'B01', 'the jump still lands on pattern 2');
  assertUndoRedo(d, before);
});

test('a loop jump keeps its music through removeOrder and insertOrder', () => {
  const d = new TrackerDoc(loopSong());
  const base = copy(d.json);
  d.removeOrder(0);
  assert.deepEqual(d.json.order, [1, 2]);
  assert.equal(fx(d, 2, 7), 'B00', 'still loops to pattern 1, not to what was order 2');
  assertUndoRedo(d, base);
  d.undo();

  d.insertOrder(1, 0);
  assert.deepEqual(d.json.order, [0, 0, 1, 2]);
  assert.equal(fx(d, 2, 7), 'B02', 'does not re-enter the intro');
  assert.deepEqual(d.json.patterns[2].channels[0][7], { note: 'C-5', instrument: 0, fx: 'B02' }, 'only the target changes');
  assertUndoRedo(d, base);

  // inserting after the target leaves it alone; appending too
  d.undo();
  d.insertOrder(2, 1);
  assert.equal(fx(d, 2, 7), 'B01');
  d.insertOrder(d.json.order.length, 0);
  assert.equal(fx(d, 2, 7), 'B01');
  while (d.undo());
  assert.deepEqual(d.json, base);
});

test('a pattern used in several slots has one jump cell, shifted once', () => {
  const s = pageSong('shared', [8, 8, 8]);
  s.order = [0, 1, 2, 1];
  s.patterns[1].channels[0][7] = { fx: 'B02' };
  const d = new TrackerDoc(s);
  const base = copy(d.json);
  d.removeOrder(0);
  assert.deepEqual(d.json.order, [1, 2, 1]);
  assert.equal(fx(d, 1, 7), 'B01', 'one target serves both uses');
  assertUndoRedo(d, base);
});

test('a jump whose target slot is removed goes to the slot that takes its place, or the last slot', () => {
  const s = pageSong('gone', [8, 8, 8, 8]);
  s.patterns[3].channels[0][7] = { fx: 'B01' };
  s.patterns[0].channels[0][7] = { fx: 'B03' };
  const d = new TrackerDoc(s);
  const base = copy(d.json);

  const r1 = d.removeOrder(1);
  assert.deepEqual(d.json.order, [0, 2, 3]);
  assert.equal(fx(d, 3, 7), 'B01', 'now names order 1, pattern 2: the slot that took its place');
  assert.equal(fx(d, 0, 7), 'B02', 'a later target moves down');
  assert.deepEqual(r1, [{ pattern: 3, channel: 0, row: 7, from: 1, to: 1 }], 'the retargeted jump is reported');
  assertUndoRedo(d, base);

  const mid = copy(d.json);
  const r2 = d.removeOrder(2); // the last slot, pattern 3, which pattern 0 jumps to
  assert.deepEqual(d.json.order, [0, 2]);
  assert.equal(fx(d, 0, 7), 'B01', 'clamped to the new last slot');
  assert.deepEqual(r2, [{ pattern: 0, channel: 0, row: 7, from: 2, to: 1 }]);
  assertUndoRedo(d, mid);

  const r3 = d.insertOrder(0, 1);
  assert.equal(r3, 0, 'insertOrder still returns the index');
  while (d.undo());
  assert.deepEqual(d.json, base);
});

test('removeOrder with no retargeted jump reports none', () => {
  const d = new TrackerDoc(loopSong());
  assert.deepEqual(d.removeOrder(2), []);
});

test('other effects and non-jump cells are left alone', () => {
  const s = pageSong('odd', [8, 8, 8]);
  s.patterns[0].channels[0] = { 1: { fx: 'C02' }, 2: { fx: 'A06' }, 3: { note: 'C-5', instrument: 0 } };
  const d = new TrackerDoc(s);
  const base = copy(d.json);
  d.insertOrder(0, 1);
  d.moveOrder(0, 2);
  assert.deepEqual(d.json.patterns, base.patterns);
  while (d.undo());
  assert.deepEqual(d.json, base);
});

test('a jump past the end of the order list stays past the end (it ends the song)', () => {
  // order [0, 1], B02 on pattern 0's first row: the song ends there
  const s = pageSong('end', [8, 8]);
  s.patterns[0].channels[0][0] = { fx: 'B02' };
  const d = new TrackerDoc(s);
  const base = copy(d.json);
  d.addPattern({ rows: 8, insertOrderAt: 1 });
  assert.deepEqual(d.json.order, [0, 2, 1]);
  assert.equal(fx(d, 0), 'B03', 'insert shifts it like any other target, so it stays past the end');
  assertUndoRedo(d, base);
  d.undo();
  d.insertOrder(1, 0);
  assert.equal(fx(d, 0), 'B03');
  d.undo();

  // remove shifts it down, still past the end; move leaves it past the end
  const t = pageSong('end', [8, 8, 8]);
  t.patterns[0].channels[0] = { 0: { fx: 'B03' }, 1: { fx: 'B09' } };
  const e = new TrackerDoc(t);
  const tbase = copy(e.json);
  e.removeOrder(2);
  assert.deepEqual([fx(e, 0, 0), fx(e, 0, 1)], ['B02', 'B08']);
  assert.ok(e.json.order.length <= 2);
  assertUndoRedo(e, tbase);
  e.undo();
  e.moveOrder(0, 2);
  assert.deepEqual([fx(e, 0, 0), fx(e, 0, 1)], ['B03', 'B09']);
  assertUndoRedo(e, tbase);
});

test('a SID song without sid.loop loops to order 0: the implicit loop follows its music', () => {
  const s = pageSong('sidloop', [8, 8, 8]);
  s.sid = { model: '6581', speed: 6 };
  const d = new TrackerDoc(s);
  const base = copy(d.json);
  d.moveOrder(0, 1);
  assert.equal(d.json.sid.loop, 1, 'written once the loop is no longer order 0');
  assertUndoRedo(d, base);
  d.undo();
  assert.equal(Object.hasOwn(d.json.sid, 'loop'), false, 'undo restores the song without the key');

  d.insertOrder(0, 2);
  assert.equal(d.json.sid.loop, 1);
  assertUndoRedo(d, base);
  d.undo();

  d.removeOrder(0); // the slot that takes order 0's place is order 0: nothing to write
  assert.equal(Object.hasOwn(d.json.sid, 'loop'), false);
  d.undo();
  d.moveOrder(1, 2);
  assert.equal(Object.hasOwn(d.json.sid, 'loop'), false);
  d.insertOrder(1, 0);
  assert.equal(Object.hasOwn(d.json.sid, 'loop'), false);
  while (d.undo());
  assert.deepEqual(d.json, base);
});

test('lower-case hex jump digits are read and the shifted target is written in hex', () => {
  const s = pageSong('hex', Array(12).fill(4));
  s.patterns[11].channels[0][3] = { fx: 'B0a' };
  const d = new TrackerDoc(s);
  d.insertOrder(0, 0);
  assert.equal(fx(d, 11, 3), 'B0B');
  d.removeOrder(0);
  d.removeOrder(0);
  assert.equal(fx(d, 11, 3), 'B09');
});

test('a shift past B FF refuses the edit and changes nothing', () => {
  const s = pageSong('long', [4, 4]);
  s.order = Array.from({ length: 300 }, (_, i) => i % 2);
  s.patterns[1].channels[0][3] = { fx: 'BFF' };
  const d = new TrackerDoc(s);
  const base = copy(d.json);
  const v = d.version;
  assert.throws(() => d.insertOrder(0, 0), /FF/);
  assert.throws(() => d.addPattern({ rows: 4, insertOrderAt: 3 }), /FF/);
  assert.throws(() => d.duplicatePattern(0, { insertOrderAt: 3 }), /FF/);
  assert.deepEqual(d.json, base);
  assert.equal(d.version, v);
  assert.equal(d.canUndo, false);
  // a move that would carry a jump target past FF is refused too
  d.setCell(0, 0, 0, { fx: 'B05' });
  const before = copy(d.json);
  assert.throws(() => d.moveOrder(5, 299), /FF/);
  assert.deepEqual(d.json, before);
  // inserting after the target is fine
  d.insertOrder(299, 0);
  assert.equal(fx(d, 1, 3), 'BFF');
});

test('removePattern shifts jumps past every removed slot and retargets jumps into them', () => {
  const s = pageSong('pat', [8, 8, 8, 8]);
  s.order = [0, 1, 2, 1, 3];
  s.patterns[3].channels[0][7] = { fx: 'B02' }; // to pattern 2 at order 2
  s.patterns[0].channels[0][7] = { fx: 'B03' }; // to pattern 1 at order 3, which goes
  s.patterns[2].channels[0][7] = { fx: 'B04' }; // to pattern 3 at order 4
  s.adaptive = { sections: { a: [0, 2], b: [3, 4] } };
  const d = new TrackerDoc(s);
  const base = copy(d.json);
  const r = d.removePattern(1, { removeOrders: true });
  assert.deepEqual(d.json.order, [0, 1, 2]);
  assert.deepEqual(d.json.adaptive.sections, { a: [0, 1], b: [2, 2] });
  assert.equal(fx(d, 2, 7), 'B01', 'old pattern 3 (now 2) still jumps to old pattern 2');
  assert.equal(fx(d, 0, 7), 'B02', 'retargeted to the slot that took order 3\'s place');
  assert.equal(fx(d, 1, 7), 'B02', 'old pattern 2 (now 1) still jumps to old pattern 3');
  assert.deepEqual(r, [{ pattern: 0, channel: 0, row: 7, from: 3, to: 2 }]);
  assertUndoRedo(d, base);
});

test('addPattern and duplicatePattern with insertOrderAt shift jumps, the copy\'s too', () => {
  const d = new TrackerDoc(loopSong());
  const base = copy(d.json);
  d.addPattern({ rows: 4, insertOrderAt: 0 });
  assert.equal(fx(d, 2, 7), 'B02');
  assertUndoRedo(d, base);
  const mid = copy(d.json);
  const p = d.duplicatePattern(2, { insertOrderAt: 1 });
  assert.deepEqual(d.json.order, [3, 4, 0, 1, 2]);
  assert.equal(fx(d, 2, 7), 'B03');
  assert.equal(fx(d, p, 7), 'B03', 'the copy plays the same music');
  assertUndoRedo(d, mid);
  while (d.undo());
  assert.deepEqual(d.json, base);
});

test('moveOrder renumbers jumps, sid.loop and sid.sections so each follows its music', () => {
  const s = pageSong('move', [8, 8, 8, 8]);
  s.sid = { model: '6581', speed: 6, loop: 2, sections: { intro: 0, sting: 3 } };
  s.patterns[3].channels[0][7] = { fx: 'B02' };
  s.patterns[0].channels[0][7] = { fx: 'B01' };
  const d = new TrackerDoc(s);
  const base = copy(d.json);
  d.moveOrder(2, 1);
  assert.deepEqual(d.json.order, [0, 2, 1, 3]);
  assert.equal(d.json.sid.loop, 1, 'the loop still names pattern 2');
  assert.deepEqual(d.json.sid.sections, { intro: 0, sting: 3 });
  assert.equal(fx(d, 3, 7), 'B01', 'jump to pattern 2 follows it');
  assert.equal(fx(d, 0, 7), 'B02', 'jump to pattern 1 follows it');
  assertUndoRedo(d, base);

  d.moveOrder(0, 3);
  assert.deepEqual(d.json.order, [2, 1, 3, 0]);
  assert.equal(d.json.sid.loop, 0);
  assert.deepEqual(d.json.sid.sections, { intro: 3, sting: 2 });
  assert.equal(fx(d, 3, 7), 'B00');
  assert.equal(fx(d, 0, 7), 'B01');
  while (d.undo());
  assert.deepEqual(d.json, base);
});

test('moveOrder moves adaptive sections with their slots and refuses a move that splits one', () => {
  const s = pageSong('sections', [8, 8, 8, 8, 8]);
  s.adaptive = { sections: { a: [0, 1], b: [2, 3], c: [4, 4] }, loop: 'a' };
  const d = new TrackerDoc(s);
  const base = copy(d.json);
  const v = d.version;

  // the audit's move: slot 2 (b) into a's range would split a
  assert.throws(() => d.moveOrder(2, 1), /split adaptive section "a"/);
  assert.throws(() => d.moveOrder(1, 2), /split adaptive section "a"/);
  assert.throws(() => d.moveOrder(4, 1), /split adaptive section "a"/);
  assert.deepEqual(d.json, base);
  assert.equal(d.version, v);

  d.moveOrder(3, 2); // inside b
  assert.deepEqual(d.json.order, [0, 1, 3, 2, 4]);
  assert.deepEqual(d.json.adaptive.sections, { a: [0, 1], b: [2, 3], c: [4, 4] });
  assertUndoRedo(d, base);
  d.undo();

  // a whole one-slot section moves with its slot; the others close up
  const t = pageSong('sections', [8, 8, 8, 8]);
  t.adaptive = { sections: { a: [0, 0], b: [1, 3] } };
  t.patterns[3].channels[0][7] = { fx: 'B01' };
  const e = new TrackerDoc(t);
  const tbase = copy(e.json);
  assert.throws(() => e.moveOrder(0, 2), /split adaptive section "b"/);
  e.moveOrder(0, 3);
  assert.deepEqual(e.json.order, [1, 2, 3, 0]);
  assert.deepEqual(e.json.adaptive.sections, { a: [3, 3], b: [0, 2] });
  assert.equal(fx(e, 3, 7), 'B00');
  assertUndoRedo(e, tbase);
});

test('removing an order slot through the page carries the jump with it', async () => {
  const t = trackerPage();
  const s = loopSong();
  t.serve('loop.json', s);
  await t.load('loop.json');
  t.tracker.doc.removeOrder(0);
  assert.equal(plain(t.tracker.doc.json).patterns[2].channels[0][7].fx, 'B00');
});

// ---------- SID voices ----------

const cutSid = () => {
  const s = JSON.parse(fs.readFileSync(new URL('./fixtures/sid_hedgerow_reel.json', import.meta.url), 'utf8'));
  for (const p of s.patterns) p.channels.length = 2;
  s.channelnames = s.channelnames.slice(0, 2);
  return s;
};

test('a SID song written with fewer than three voices gets the rest as empty voices', () => {
  const d = new TrackerDoc(cutSid());
  assert.ok(d.json.patterns.every((p) => p.channels.length === 3), 'every pattern has 3 voices');
  assert.ok(d.json.patterns.every((p) => Object.keys(p.channels[2]).length === 0), 'the added voice is empty');
  assert.equal(d.dirty, false, 'an untouched song is not dirty');
  assert.equal(d.canUndo, false);
  const base = copy(d.json);

  d.setCell(0, 0, 2, { note: 'C-5', instrument: 0 });
  assert.deepEqual(d.json.patterns[0].channels[2], { 0: { note: 'C-5', instrument: 0 } });
  d.undo();
  assert.deepEqual(d.json, base, 'undo keeps the third voice');

  assert.throws(() => d.addChannel(), /3 fixed voices/);
  const p = d.addPattern({ rows: 16 });
  assert.equal(d.json.patterns[p].channels.length, 3, 'a new pattern gets 3 voices');
  d.undo();
  assert.deepEqual(d.json, base);
});

test('a SID song with no channel names and one voice still gets 3; an IT song is not padded', () => {
  const s = cutSid();
  for (const p of s.patterns) p.channels.length = 1;
  delete s.channelnames;
  const d = new TrackerDoc(s);
  assert.ok(d.json.patterns.every((p) => p.channels.length === 3));
  assert.equal(d.json.patterns[d.addPattern()].channels.length, 3);

  const it = pageSong('it', [8]);
  const e = new TrackerDoc(it);
  assert.deepEqual(e.json, it);
  assert.equal(e.json.patterns[e.addPattern()].channels.length, 1);
});

test('the page shows three voices for a SID song cut to two, and the song stays clean', async () => {
  const t = trackerPage();
  t.serve('cut.json', cutSid());
  await t.load('cut.json');
  assert.equal(t.state().grid.channels.length, 3);
  assert.equal(t.tracker.doc.dirty, false);
});
