import test from 'node:test';
import assert from 'node:assert/strict';
import { TrackerDoc } from '../player/tracker-doc.js';

const song = () => ({
  title: 'doc',
  samples: [{ name: 'a', volume: 48 }, { name: 'b', volume: 32 }, { name: 'c', volume: 16 }],
  patterns: [
    {
      rows: 16,
      channels: [
        { 0: { note: 'C-5', instrument: 0, vol: 'v48' }, 2: { note: 'E-5', instrument: 1 }, 4: { note: '==' }, 6: { note: 'G-5', instrument: 2 } },
        { 1: { note: 'D-4', instrument: 1 }, 3: { note: 'A-4', instrument: 2 } },
      ],
    },
    { rows: 8, channels: [{ 0: { note: 'C-3', instrument: 2 } }] },
  ],
  orders: [0, 1],
});
const copy = (x) => JSON.parse(JSON.stringify(x));

test('constructor deep-copies the input and starts clean', () => {
  const src = song();
  const doc = new TrackerDoc(src);
  assert.deepEqual(doc.json, src);
  assert.notEqual(doc.json, src);
  src.patterns[0].channels[0][0].note = 'X-0';
  assert.equal(doc.json.patterns[0].channels[0][0].note, 'C-5');
  assert.equal(doc.dirty, false);
  assert.equal(doc.canUndo, false);
  assert.equal(doc.canRedo, false);
});

test('setCell / undo / redo restore the exact JSON', () => {
  const doc = new TrackerDoc(song());
  const base = copy(doc.json);
  doc.setCell(0, 1, 0, { note: 'F-4', instrument: 1 });
  doc.setCell(0, 0, 0, null);
  doc.setCell(1, 3, 2, { note: 'A-5', instrument: 0 }); // grows channels
  const after = copy(doc.json);
  assert.equal(doc.json.patterns[0].channels[0][1].note, 'F-4');
  assert.equal(doc.json.patterns[0].channels[0][0], undefined);
  assert.equal(doc.json.patterns[1].channels.length, 3);
  assert.equal(doc.undo(), true);
  assert.equal(doc.json.patterns[1].channels.length, 1, 'grown channels are dropped on undo');
  assert.equal(doc.undo(), true);
  assert.equal(doc.undo(), true);
  assert.deepEqual(doc.json, base);
  assert.equal(doc.undo(), false);
  assert.equal(doc.canUndo, false);
  assert.equal(doc.redo(), true);
  assert.equal(doc.redo(), true);
  assert.equal(doc.redo(), true);
  assert.deepEqual(doc.json, after);
  assert.equal(doc.redo(), false);
});

test('setCell copies the event and overwriting restores the previous one', () => {
  const doc = new TrackerDoc(song());
  const ev = { note: 'B-4', instrument: 2 };
  doc.setCell(0, 0, 0, ev);
  ev.note = 'mutated';
  assert.equal(doc.json.patterns[0].channels[0][0].note, 'B-4');
  doc.undo();
  assert.deepEqual(doc.json.patterns[0].channels[0][0], { note: 'C-5', instrument: 0, vol: 'v48' });
});

test('events are opaque: SID fields survive', () => {
  const doc = new TrackerDoc({ patterns: [{ rows: 4, channels: [{}] }], sid: { chip: 6581 } });
  const ev = { note: 'C-4', wave: 'pulse', pw: 2048, extra: { a: [1, 2] } };
  doc.setCell(0, 1, 0, ev);
  assert.deepEqual(doc.json.patterns[0].channels[0][1], ev);
  doc.undo();
  assert.deepEqual(doc.json.patterns[0].channels[0], {});
});

test('a pattern without channels gets them and loses them on undo', () => {
  const doc = new TrackerDoc({ patterns: [{ rows: 4 }] });
  doc.setCell(0, 1, 1, { note: 'C-4' });
  assert.deepEqual(doc.json.patterns[0].channels, [{}, { 1: { note: 'C-4' } }]);
  doc.undo();
  assert.deepEqual(doc.json, { patterns: [{ rows: 4 }] });
  doc.redo();
  assert.equal(doc.json.patterns[0].channels[1][1].note, 'C-4');
});

test('setCell rejects cells outside the song and leaves history alone', () => {
  const doc = new TrackerDoc(song());
  assert.throws(() => doc.setCell(5, 0, 0, null), RangeError);
  assert.throws(() => doc.setCell(0, 16, 0, { note: 'C-4' }), RangeError);
  assert.throws(() => doc.setCell(0, -1, 0, { note: 'C-4' }), RangeError);
  assert.throws(() => doc.setCell(0, 0, -1, { note: 'C-4' }), RangeError);
  assert.throws(() => doc.setCell(0, 0.5, 0, { note: 'C-4' }), RangeError);
  assert.equal(doc.canUndo, false);
});

test('a setCell that changes nothing is not a history step', () => {
  const doc = new TrackerDoc(song());
  doc.setCell(0, 9, 0, null);
  doc.setCell(0, 0, 0, { note: 'C-5', instrument: 0, vol: 'v48' });
  assert.equal(doc.canUndo, false);
  assert.equal(doc.dirty, false);
});

test('addSample appends, returns the index and undoes', () => {
  const doc = new TrackerDoc(song());
  const def = { name: 'new', synth: { wave: 'saw' } };
  const idx = doc.addSample(def);
  assert.equal(idx, 3);
  def.name = 'mutated';
  assert.equal(doc.json.samples[3].name, 'new');
  doc.undo();
  assert.equal(doc.json.samples.length, 3);
  doc.redo();
  assert.deepEqual(doc.json.samples[3], { name: 'new', synth: { wave: 'saw' } });
});

test('removeSample remaps instruments exactly like the player and undo restores them', () => {
  const doc = new TrackerDoc(song());
  const base = copy(doc.json);
  doc.removeSample(1);
  const j = doc.json;
  assert.deepEqual(j.samples.map((s) => s.name), ['a', 'c']);
  assert.deepEqual(j.patterns[0].channels[0], {
    0: { note: 'C-5', instrument: 0, vol: 'v48' }, 4: { note: '==' }, 6: { note: 'G-5', instrument: 1 },
  });
  assert.deepEqual(j.patterns[0].channels[1], { 3: { note: 'A-4', instrument: 1 } });
  assert.deepEqual(j.patterns[1].channels[0], { 0: { note: 'C-3', instrument: 1 } });
  const after = copy(j);
  assert.equal(doc.undo(), true);
  assert.deepEqual(doc.json, base);
  assert.equal(doc.redo(), true);
  assert.deepEqual(doc.json, after);
  doc.undo();
  assert.deepEqual(doc.json, base);
});

test('removeSample of the first and last sample, then undo', () => {
  for (const idx of [0, 2]) {
    const doc = new TrackerDoc(song());
    const base = copy(doc.json);
    doc.removeSample(idx);
    assert.equal(doc.json.samples.length, 2);
    for (const pat of doc.json.patterns) {
      for (const chn of pat.channels) for (const ev of Object.values(chn)) {
        if (ev.instrument !== undefined) assert.ok(ev.instrument < 2);
      }
    }
    doc.undo();
    assert.deepEqual(doc.json, base);
  }
});

test('removeSample keeps events without an instrument and rejects a bad index', () => {
  const doc = new TrackerDoc(song());
  doc.removeSample(0);
  assert.deepEqual(doc.json.patterns[0].channels[0][4], { note: '==' });
  assert.throws(() => doc.removeSample(2), RangeError);
  assert.throws(() => doc.removeSample(-1), RangeError);
  assert.throws(() => doc.removeSample(0.5), RangeError);
  assert.throws(() => new TrackerDoc({ patterns: [] }).addSample({ name: 'x' }), TypeError);
});

test('removeSample renumbers SID sound effects and refuses to remove one an effect plays', () => {
  const sidSong = () => ({ ...song(), sid: { model: '6581', sfx: [
    { name: 'zap', instrument: 2, note: 'C-6', frames: 5, tail: 3 },
    { name: 'thud', instrument: 1, note: 'C-4', frames: 8, tail: 10 },
  ] } });
  const doc = new TrackerDoc(sidSong());
  const base = copy(doc.json);
  doc.removeSample(0); // no effect plays 'a'
  assert.deepEqual(doc.json.sid.sfx.map((e) => [e.name, doc.json.samples[e.instrument].name]), [['zap', 'c'], ['thud', 'b']],
    'every effect keeps its instrument');
  const after = copy(doc.json);
  doc.undo();
  assert.deepEqual(doc.json, base);
  doc.redo();
  assert.deepEqual(doc.json, after);
  // 'b' plays the effect "thud": removing it would change or drop an effect a game calls by number
  const version = doc.version;
  assert.throws(() => doc.removeSample(0), /^Error: instrument "b" plays sound effect 1 \("thud"\); change or remove that effect \(sid\.sfx\) first$/);
  assert.deepEqual(doc.json, after, 'a refused removal changes nothing');
  assert.deepEqual([doc.version, doc.canRedo], [version, false], 'and is no history step');
  assert.equal(doc.usedBySfx(0).length, 1);
  assert.deepEqual(doc.usedBySfx(1), [{ index: 0, name: 'zap' }]);
});

test('removing an instrument from a whole SID song keeps every sound effect\'s instrument', async () => {
  const { sidSfxSong } = await import('./fixtures/sid-sfx.js');
  const doc = new TrackerDoc(sidSfxSong());
  const sounds = () => doc.json.sid.sfx.map((e) => [e.name, doc.json.samples[e.instrument].name]);
  const before = sounds(); // [['tick', 'noise tick'], ...]
  doc.removeSample(0); // without renumbering, every effect would play the next instrument
  assert.deepEqual(sounds(), before);
});

test('mixed edits unwind to the original and replay to the end', () => {
  const doc = new TrackerDoc(song());
  const base = copy(doc.json);
  doc.setCell(0, 5, 1, { note: 'C-4', instrument: 2 });
  doc.addSample({ name: 'd' });
  doc.removeSample(0);
  doc.setCell(1, 1, 0, { note: 'E-3', instrument: 0 });
  doc.removeSample(1);
  const end = copy(doc.json);
  while (doc.undo());
  assert.deepEqual(doc.json, base);
  while (doc.redo());
  assert.deepEqual(doc.json, end);
});

test('a new edit after undo discards the redo branch', () => {
  const doc = new TrackerDoc(song());
  doc.setCell(0, 1, 0, { note: 'F-4' });
  doc.setCell(0, 2, 0, { note: 'G-4' });
  doc.undo();
  assert.equal(doc.canRedo, true);
  doc.setCell(0, 3, 0, { note: 'A-4' });
  assert.equal(doc.canRedo, false);
  assert.equal(doc.redo(), false);
  assert.equal(doc.json.patterns[0].channels[0][2]?.note, 'E-5');
});

test('dirty follows the saved node through edit, save, undo and redo', () => {
  const doc = new TrackerDoc(song());
  doc.setCell(0, 1, 0, { note: 'F-4' });
  assert.equal(doc.dirty, true);
  doc.markSaved();
  assert.equal(doc.dirty, false);
  doc.undo();
  assert.equal(doc.dirty, true);
  doc.redo();
  assert.equal(doc.dirty, false);
  doc.setCell(0, 2, 0, { note: 'G-4' });
  assert.equal(doc.dirty, true);
  doc.undo();
  assert.equal(doc.dirty, false);
});

test('undoing back to the opening state is clean; saved after edits then undone all the way is dirty', () => {
  const doc = new TrackerDoc(song());
  doc.setCell(0, 1, 0, { note: 'F-4' });
  doc.undo();
  assert.equal(doc.dirty, false);
  doc.redo();
  doc.markSaved();
  doc.undo();
  assert.equal(doc.dirty, true);
});

test('Review Focus 4: edit A, save, undo, edit B is dirty', () => {
  const doc = new TrackerDoc(song());
  doc.setCell(0, 1, 0, { note: 'F-4' }); // A
  doc.markSaved();
  doc.undo();
  doc.setCell(0, 1, 0, { note: 'G-4' }); // B: same history depth as the saved state
  assert.equal(doc.dirty, true);
  doc.markSaved();
  assert.equal(doc.dirty, false);
});

test('a saved node on a discarded redo branch stays unreachable', () => {
  const doc = new TrackerDoc(song());
  doc.setCell(0, 1, 0, { note: 'F-4' });
  doc.markSaved();
  doc.undo();
  doc.setCell(0, 1, 0, { note: 'F-4' }); // same content, new node
  assert.equal(doc.dirty, true);
  doc.undo();
  assert.equal(doc.dirty, true, 'the saved node is gone from this branch; only markSaved clears dirty');
  doc.markSaved();
  assert.equal(doc.dirty, false);
});

test('version names the current node: 0 when opened, fresh per edit, restored by undo', () => {
  const doc = new TrackerDoc(song());
  assert.equal(doc.version, 0);
  doc.setCell(0, 1, 0, { note: 'F-4' });
  const a = doc.version;
  assert.notEqual(a, 0);
  doc.undo();
  assert.equal(doc.version, 0);
  doc.redo();
  assert.equal(doc.version, a);
  doc.undo();
  doc.setCell(0, 1, 0, { note: 'F-4' });
  assert.notEqual(doc.version, a, 'ids are never reused');
});

test('markSaved(version) marks the saved snapshot, not an edit made while saving', () => {
  const doc = new TrackerDoc(song());
  doc.setCell(0, 1, 0, { note: 'F-4' });
  const version = doc.version;
  const saved = doc.snapshot(); // the host starts saving this
  doc.setCell(0, 2, 0, { note: 'G-4' }); // an edit lands before the save completes
  doc.markSaved(version);
  assert.equal(doc.dirty, true, 'the edit after the snapshot is unsaved');
  doc.undo();
  assert.equal(doc.dirty, false, 'back at the saved version');
  assert.deepEqual(doc.snapshot(), saved);
  doc.redo();
  assert.equal(doc.dirty, true);
});

test('markSaved refuses a version the document never had', () => {
  const doc = new TrackerDoc(song());
  doc.setCell(0, 1, 0, { note: 'F-4' });
  for (const v of [-1, 2, 1.5, '1', null]) assert.throws(() => doc.markSaved(v), RangeError, String(v));
  assert.equal(doc.dirty, true);
  doc.markSaved(undefined); // the default: the current version
  assert.equal(doc.dirty, false);
});

test('onChange reports edits, undo and redo and unsubscribes', () => {
  const doc = new TrackerDoc(song());
  const seen = [];
  const off = doc.onChange((e) => seen.push(e));
  doc.setCell(0, 1, 0, { note: 'F-4' });
  doc.undo();
  doc.redo();
  doc.addSample({ name: 'd' });
  doc.removeSample(3);
  doc.markSaved();
  assert.deepEqual(seen.map((e) => e.kind), ['cell', 'cell', 'cell', 'addSample', 'removeSample', 'saved']);
  assert.deepEqual(seen.slice(0, 3).map((e) => [e.pattern, e.row, e.channel]), [[0, 1, 0], [0, 1, 0], [0, 1, 0]]);
  off();
  doc.setCell(0, 2, 0, { note: 'G-4' });
  assert.equal(seen.length, 6);
});

test('a throwing listener does not stop the others or corrupt the doc', () => {
  const doc = new TrackerDoc(song());
  let got = 0;
  doc.onChange(() => { throw new Error('boom'); });
  doc.onChange(() => { got++; });
  assert.throws(() => doc.setCell(0, 1, 0, { note: 'F-4' }), /boom/);
  assert.equal(got, 1);
  assert.equal(doc.json.patterns[0].channels[0][1].note, 'F-4');
  assert.equal(doc.canUndo, true);
});

test('history keeps the newest maxHistory edits; dirty still compares versions', () => {
  const doc = new TrackerDoc(song(), { maxHistory: 2 });
  doc.setCell(1, 1, 0, { note: 'D-3' });
  doc.markSaved();
  const saved = doc.version;
  doc.setCell(1, 2, 0, { note: 'E-3' });
  doc.setCell(1, 3, 0, { note: 'F-3' });
  assert.equal(doc.undo(), true);
  assert.equal(doc.undo(), true);
  assert.equal(doc.undo(), false, 'the first edit fell out of history');
  assert.equal(doc.version, saved, 'the oldest kept state is the saved one');
  assert.equal(doc.dirty, false);
  assert.deepEqual(copy(doc.json.patterns[1].channels[0]), { 0: { note: 'C-3', instrument: 2 }, 1: { note: 'D-3' } });
  assert.equal(doc.redo(), true);
  assert.equal(doc.dirty, true);
  assert.throws(() => new TrackerDoc(song(), { maxHistory: 0 }), RangeError);
});

const fullSong = () => ({
  title: 'struct',
  bpm: 128,
  ticks: 6,
  channelnames: { 0: 'lead', 1: 'bass' },
  channelpan: [24, 40],
  channelvol: [64, 56],
  samples: [{ name: 'a', synth: { wave: 'square' }, volume: 48 }],
  patterns: [
    {
      name: 'intro',
      rows: 8,
      channels: [
        { 0: { note: 'C-5', instrument: 0, vol: 'v48' }, 6: { note: 'G-5', instrument: 0, fx: 'H44' } },
        { 0: { note: 'C-3', instrument: 0 } },
      ],
    },
    {
      name: 'main',
      rows: 8,
      channels: [
        { 0: { note: 'E-5', instrument: 0 } },
        { 2: { note: 'E-3', instrument: 0 } },
      ],
    },
  ],
  order: [0, 1],
});

test('order list insert, move, set, remove and undo/redo restore exact JSON', () => {
  const doc = new TrackerDoc(fullSong());
  const base = copy(doc.json);
  doc.insertOrder(1, 0);
  assert.deepEqual(doc.json.order, [0, 0, 1]);
  doc.setOrderPattern(1, 1);
  assert.deepEqual(doc.json.order, [0, 1, 1]);
  doc.moveOrder(2, 0);
  assert.deepEqual(doc.json.order, [1, 0, 1]);
  doc.removeOrder(0);
  assert.deepEqual(doc.json.order, [0, 1]);
  const end = copy(doc.json);
  // no-ops do not push history
  const v = doc.version;
  doc.moveOrder(0, 0);
  doc.setOrderPattern(0, 0);
  assert.equal(doc.version, v);
  // cannot remove last order
  doc.removeOrder(1);
  assert.throws(() => doc.removeOrder(0), /at least one order slot/);
  const finalState = copy(doc.json);
  doc.undo();
  assert.deepEqual(doc.json, end);
  while (doc.undo());
  assert.deepEqual(doc.json, base);
  while (doc.redo());
  assert.deepEqual(doc.json, finalState);
});

test('order edits keep adaptive sections and SID loop/sections coherent and undo cleanly', () => {
  const adaptive = {
    ...fullSong(),
    order: [0, 0, 1, 1],
    adaptive: {
      layers: [{ name: 'lead', channels: [0], above: 0 }, { name: 'bass', channels: [1], above: 0.5 }],
      sections: { calm: [0, 1], action: [2, 3] },
      loop: 'calm',
    },
  };
  const doc = new TrackerDoc(adaptive);
  const base = copy(doc.json);
  doc.insertOrder(1, 0); // inside calm -> calm [0, 2], action [3, 4]
  assert.deepEqual(doc.json.adaptive.sections, { calm: [0, 2], action: [3, 4] });
  doc.removeOrder(3); // shrinks action to [3, 3]
  assert.deepEqual(doc.json.adaptive.sections, { calm: [0, 2], action: [3, 3] });
  // refusing to empty a 1-slot section leaves JSON unchanged
  assert.throws(() => doc.removeOrder(3), /only slot in adaptive section "action"/);
  while (doc.undo());
  assert.deepEqual(doc.json, base);

  const sid = {
    ...fullSong(),
    order: [0, 1, 0],
    sid: { model: '6581', speed: 6, loop: 1, sections: { intro: 0, chorus: 2 } },
  };
  const sdoc = new TrackerDoc(sid);
  const sbase = copy(sdoc.json);
  sdoc.insertOrder(1, 1);
  assert.equal(sdoc.json.sid.loop, 2);
  assert.deepEqual(sdoc.json.sid.sections, { intro: 0, chorus: 3 });
  sdoc.removeOrder(0);
  assert.equal(sdoc.json.sid.loop, 1);
  assert.deepEqual(sdoc.json.sid.sections, { intro: 0, chorus: 2 });
  while (sdoc.undo());
  assert.deepEqual(sdoc.json, sbase);
});

test('patterns: add, duplicate, resize (restoring trimmed notes), rename, remove and undo/redo', () => {
  const doc = new TrackerDoc(fullSong());
  const base = copy(doc.json);
  const p2 = doc.addPattern({ rows: 16, name: 'bridge', insertOrderAt: 1 });
  assert.equal(p2, 2);
  assert.deepEqual(doc.json.order, [0, 2, 1]);
  assert.equal(doc.json.patterns[2].rows, 16);
  assert.equal(doc.json.patterns[2].channels.length, 2);
  assert.equal(doc.json.patterns[2].name, 'bridge');

  const p3 = doc.duplicatePattern(0, { insertOrderAt: 3 });
  assert.equal(p3, 3);
  assert.equal(doc.json.patterns[3].name, 'intro copy');
  assert.equal(doc.json.patterns[3].channels[0][6].fx, 'H44');
  assert.deepEqual(doc.json.order, [0, 2, 1, 3]);

  // resize shrinks and trims row 6; undo brings row 6 back
  doc.resizePattern(0, 4);
  assert.equal(doc.json.patterns[0].rows, 4);
  assert.equal(doc.json.patterns[0].channels[0][6], undefined);
  doc.undo();
  assert.equal(doc.json.patterns[0].rows, 8);
  assert.deepEqual(doc.json.patterns[0].channels[0][6], { note: 'G-5', instrument: 0, fx: 'H44' });

  doc.renamePattern(0, 'opening');
  assert.equal(doc.json.patterns[0].name, 'opening');
  doc.renamePattern(0, '   ');
  assert.equal(Object.hasOwn(doc.json.patterns[0], 'name'), false);

  // removePattern refuses while referenced unless removeOrders: true
  assert.throws(() => doc.removePattern(2), /used in the order list/);
  doc.removePattern(2, { removeOrders: true });
  assert.equal(doc.json.patterns.length, 3);
  assert.deepEqual(doc.json.order, [0, 1, 2], 'later pattern indices in order shifted down');
  const end = copy(doc.json);

  while (doc.undo());
  assert.deepEqual(doc.json, base);
  while (doc.redo());
  assert.deepEqual(doc.json, end);
});

test('channels: add, rename, remove remap names/pan/vol/adaptive layers; SID refuses add/remove', () => {
  const adaptive = {
    ...fullSong(),
    adaptive: {
      layers: [{ name: 'lead', channels: [0], above: 0 }, { name: 'bass', channels: [1], above: 0.4 }],
      sections: { all: [0, 1] },
    },
  };
  const doc = new TrackerDoc(adaptive);
  const base = copy(doc.json);
  const c2 = doc.addChannel('arp');
  assert.equal(c2, 2);
  assert.equal(doc.json.patterns[0].channels.length, 3);
  assert.equal(doc.json.patterns[1].channels.length, 3);
  assert.equal(doc.json.channelnames[2], 'arp');

  doc.renameChannel(2, 'synth');
  assert.equal(doc.json.channelnames[2], 'synth');
  doc.removeChannel(0);
  assert.equal(doc.json.patterns[0].channels.length, 2);
  assert.deepEqual(doc.json.channelnames, { 0: 'bass', 1: 'synth' });
  assert.deepEqual(doc.json.channelpan, [40]);
  assert.deepEqual(doc.json.channelvol, [56]);
  assert.deepEqual(doc.json.adaptive.layers.map((l) => l.channels), [[], [0]]);
  doc.removeChannel(1);
  assert.throws(() => doc.removeChannel(0), /at least one channel/);
  // clearing last channel name removes channelnames cleanly
  doc.renameChannel(0, '');
  assert.equal(Object.hasOwn(doc.json, 'channelnames'), false);
  const end = copy(doc.json);

  while (doc.undo());
  assert.deepEqual(doc.json, base);
  while (doc.redo());
  assert.deepEqual(doc.json, end);

  const sdoc = new TrackerDoc({ ...fullSong(), sid: { model: '6581', speed: 6 } });
  assert.throws(() => sdoc.addChannel('voice 4'), /3 fixed voices/);
  assert.throws(() => sdoc.removeChannel(0), /3 fixed voices/);
  sdoc.renameChannel(0, 'pulse lead');
  assert.equal(sdoc.json.channelnames[0], 'pulse lead');
  sdoc.undo();
  assert.equal(sdoc.json.channelnames[0], 'lead');
});

test('setTempo updates IT bpm/ticks and SID speed with exact undo/redo', () => {
  const doc = new TrackerDoc({ ...fullSong(), bpm: undefined, ticks: undefined });
  delete doc.json.bpm; delete doc.json.ticks;
  const cleanDoc = new TrackerDoc(copy(doc.json));
  const base = copy(cleanDoc.json);
  cleanDoc.setTempo({ bpm: 140 });
  cleanDoc.setTempo({ ticks: 4 });
  assert.deepEqual([cleanDoc.json.bpm, cleanDoc.json.ticks], [140, 4]);
  assert.throws(() => cleanDoc.setTempo({ bpm: 10 }), RangeError);
  assert.throws(() => cleanDoc.setTempo({ ticks: 0 }), RangeError);
  cleanDoc.undo();
  cleanDoc.undo();
  assert.deepEqual(cleanDoc.json, base);

  const sdoc = new TrackerDoc({ ...fullSong(), sid: { model: '6581', speed: 6 } });
  const sbase = copy(sdoc.json);
  sdoc.setTempo({ sidSpeed: 4 });
  assert.equal(sdoc.json.sid.speed, 4);
  assert.throws(() => sdoc.setTempo({ sidSpeed: 1 }), RangeError);
  sdoc.undo();
  assert.deepEqual(sdoc.json, sbase);
});
