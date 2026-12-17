// Edits the tracker page must not lose or misplace (player/tracker.js), in the page harness:
// a load that finishes after the open song was edited, and typed values that commit after the
// edit cursor or the selected order moved. Regression tests for the 2026-12-17 audit.
// The browser's order of events (mousedown on the pattern view, then the input's change as
// focus moves) is emulated by the harness's mousedown(); it was not observed in a browser here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { trackerPage, pageSong, plain, deferred } from './tracker-page-harness.js';

// ---------- loads that finish after the open song was edited ----------

const moduleBytes = () => new TextEncoder().encode('IMPM a module body').buffer;
// A file as the file input and drop hand it over, whose bytes arrive when `pending` resolves.
const fileOf = (name, pending) => ({ name, size: 100, arrayBuffer: () => pending.promise });

// Opens song A for editing, starts a load with start(t) while nothing is dirty, edits A while
// it is in flight, then lets it finish with `body`.
async function editWhileLoading({ answer, start, body, routes = {} }) {
  const t = trackerPage({ confirmAnswer: answer, routes });
  t.serve('a.json', pageSong('A'));
  await t.load('a.json');
  t.$('edit').onclick();
  await start(t);
  assert.equal(t.confirms.length, 0, 'nothing to discard when the load began');
  await t.key('1'); // an edit while the replacement downloads
  assert.equal(t.tracker.doc.dirty, true);
  return t;
}

const starts = {
  'a JSON link': (pending) => ({ routes: { 'b.json': { pending } }, start: (t) => t.load('b.json'), body: pageSong('B') }),
  'a module link': (pending) => ({ routes: { 'b.it': { pending } }, start: (t) => t.load('b.it'), body: moduleBytes() }),
  'an opened file': (pending) => ({ start: async (t) => { t.$('file').onchange({ target: { files: [fileOf('b.json', pending)] } }); await t.settled(); },
    body: new TextEncoder().encode(JSON.stringify(pageSong('B'))).buffer }),
  'a dropped file': (pending) => ({ start: async (t) => { await t.windowEvent('drop', { dataTransfer: { files: [fileOf('b.it', pending)] } }); await t.settled(); },
    body: moduleBytes() }),
};

for (const [what, make] of Object.entries(starts)) {
  test(`${what} that finishes after an edit asks again, and keeps the edited song on no`, async () => {
    const pending = deferred();
    const { routes, start, body } = make(pending);
    const t = await editWhileLoading({ answer: false, start, routes });
    pending.resolve(body);
    await t.settled();
    assert.equal(t.confirms.length, 1, 'asked before the edit is discarded');
    assert.deepEqual([t.tracker.doc?.json.title, t.tracker.doc?.dirty], ['A', true]);
    assert.equal(t.tracker.doc.json.patterns[0].channels[0][0]?.note !== undefined, true, 'the edit is still there');
  });

  test(`${what} that finishes after an edit replaces the song on yes`, async () => {
    const pending = deferred();
    const { routes, start, body } = make(pending);
    const t = await editWhileLoading({ answer: true, start, routes });
    pending.resolve(body);
    await t.settled();
    assert.equal(t.confirms.length, 1);
    if (/module|dropped/.test(what)) assert.equal(t.tracker.doc, null, 'the module replaced the song');
    else assert.deepEqual([t.tracker.doc.json.title, t.tracker.doc.dirty], ['B', false]);
  });
}

test('edits confirmed away when the load began are not asked about twice', async () => {
  const pending = deferred();
  const t = trackerPage({ routes: { 'b.json': { pending } } });
  t.serve('a.json', pageSong('A'));
  await t.load('a.json');
  t.$('edit').onclick();
  await t.key('1');
  await t.load('b.json'); // asked here: yes
  assert.equal(t.confirms.length, 1);
  pending.resolve(pageSong('B'));
  await t.settled();
  assert.equal(t.confirms.length, 1, 'nothing changed since the answer');
  assert.equal(t.tracker.doc.json.title, 'B');
});

test('a load superseded by a newer one is dropped without asking', async () => {
  const older = deferred(), newer = deferred();
  const t = trackerPage({ routes: { 'b.json': { pending: older }, 'c.json': { pending: newer } } });
  t.serve('a.json', pageSong('A'));
  await t.load('a.json');
  t.$('edit').onclick();
  await t.load('b.json');
  await t.key('1');
  await t.load('c.json'); // the edit is dirty: asked here (yes)
  assert.equal(t.confirms.length, 1);
  newer.resolve(pageSong('C'));
  await t.settled();
  older.resolve(pageSong('B'));
  await t.settled();
  assert.equal(t.confirms.length, 1, 'the superseded load neither asks nor loads');
  assert.equal(t.tracker.doc.json.title, 'C');
});

test('an embedder\'s load with no confirmDiscard keeps edits made while it was in flight', async () => {
  const t = trackerPage();
  const h = t.mount();
  assert.equal(await h.tracker.load(pageSong('A')), true);
  const pending = deferred();
  const loading = h.tracker.load(pending.promise);
  h.tracker.doc.setCell(0, 0, 0, { note: 'C-5', instrument: 0 });
  pending.resolve(pageSong('B'));
  assert.equal(await loading, false);
  assert.deepEqual([h.tracker.doc.json.title, h.tracker.doc.dirty], ['A', true]);
  assert.equal(t.confirms.length, 0);
});

// ---------- typed values commit to what was selected when typing began ----------

const twoChannels = () => ({ title: 'T', samples: [{ name: 'sq', synth: { wave: 'square' } }],
  channelnames: { 0: 'lead' }, patterns: [{ rows: 8, channels: [{}, {}] }], order: [0] });
// The pattern view's point for a row and channel (800×400 canvas, two channels, view at row 0).
const cellPoint = (row, ch) => ({ clientX: 34 + ch * 379 + 10, clientY: 34 + (400 - 34) / 2 + row * 17 });

async function editing(song) {
  const t = trackerPage();
  t.serve('s.json', song);
  await t.load('s.json');
  t.$('edit').onclick();
  return t;
}

test('an effect typed for one cell lands there when a click on another cell commits it', async () => {
  const t = await editing(twoChannels());
  const before = plain(t.tracker.doc.json);
  const fx = t.$('cellFx');
  fx.focus();
  fx.value = 'D0F';
  t.mousedown(t.$('pat'), cellPoint(3, 1));
  assert.deepEqual(plain(t.state().cursor), { row: 3, ch: 1 }, 'the click moved the cursor');
  assert.equal(fx.value, '', 'the input shows the clicked cell, not the value typed for the last one');
  assert.deepEqual(plain(t.tracker.doc.json.patterns[0].channels), [{ 0: { fx: 'D0F' } }, {}]);
  t.tracker.doc.undo();
  assert.deepEqual(plain(t.tracker.doc.json), before);
  t.tracker.doc.redo();
  assert.deepEqual(plain(t.tracker.doc.json.patterns[0].channels), [{ 0: { fx: 'D0F' } }, {}]);
});

test('a volume typed for one cell lands there even when its change comes after the selection moved', async () => {
  const song = pageSong('P', [8, 8]);
  const t = await editing(song);
  const vol = t.$('cellVol');
  vol.focus();
  vol.value = '40';
  t.$('order').children[1].onclick(); // the edit selection moves to order 1; the input keeps focus
  vol.onchange();
  assert.deepEqual(plain(t.tracker.doc.json.patterns.map((p) => p.channels)), [[{ 0: { vol: 'v40' } }], [{}]]);
});

test('a track name typed for one channel names that channel when a click on another commits it', async () => {
  const t = await editing(twoChannels());
  const before = plain(t.tracker.doc.json);
  const name = t.$('chName');
  name.focus();
  name.value = 'melody';
  t.mousedown(t.$('pat'), cellPoint(0, 1));
  assert.equal(t.state().cursor.ch, 1);
  assert.equal(name.value, '', 'the input shows the clicked channel\'s name');
  assert.deepEqual(plain(t.tracker.doc.json.channelnames), { 0: 'melody' });
  t.tracker.doc.undo();
  assert.deepEqual(plain(t.tracker.doc.json), before);
});

function twoPatterns() {
  const song = pageSong('P', [8, 8]);
  song.patterns[1].channels[0][6] = { note: 'C-5', instrument: 0 };
  return song;
}

test('playback does not move the pattern a focused row-count input resizes', async () => {
  const t = await editing(twoPatterns());
  await t.play();
  const before = plain(t.tracker.doc.json);
  const e = t.document.activeElement = t.$('patRows');
  e.value = '4';
  t.engines[0].fire('onProgress', { order: 1, pattern: 1, row: 0, pos: 1 });
  e.onchange();
  assert.deepEqual(t.tracker.doc.json.patterns.map((p) => p.rows), [4, 8]);
  assert.deepEqual(plain(t.tracker.doc.json.patterns[1].channels[0]), { 6: { note: 'C-5', instrument: 0 } });
  t.tracker.doc.undo();
  assert.deepEqual(plain(t.tracker.doc.json), before);
});

test('a pattern name typed while playback moves on renames the pattern shown when typing began', async () => {
  const t = await editing(twoPatterns());
  await t.play();
  const name = t.$('patName');
  name.focus();
  name.value = 'intro';
  t.engines[0].fire('onProgress', { order: 1, pattern: 1, row: 0, pos: 1 });
  name.blur();
  assert.deepEqual(t.tracker.doc.json.patterns.map((p) => p.name), ['intro', undefined]);
  // once nothing is being typed, playback moves the selection again
  t.engines[0].fire('onProgress', { order: 1, pattern: 1, row: 1, pos: 1.1 });
  assert.equal(t.$('patRows').value, '8');
  assert.equal(t.$('patName').value, '');
});

// ---------- typed values never reach another song, or a moved pattern or channel ----------

test('a value typed but not committed when another song opens is dropped, not applied to the new song', async () => {
  const pending = deferred();
  const t = trackerPage({ routes: { 'b.json': { pending } } });
  t.serve('a.json', pageSong('A'));
  await t.load('a.json');
  t.$('edit').onclick();
  await t.load('b.json');
  const rows = t.$('patRows'), bpm = t.$('songBpm');
  rows.focus();
  rows.value = '4';
  rows.dispatch('input');
  const b = pageSong('B');
  b.patterns[0].channels[0][6] = { note: 'C-5', instrument: 0 };
  pending.resolve(b);
  await t.settled();
  // An uncommitted value is not an unsaved edit: the load does not ask about it.
  assert.equal(t.confirms.length, 0);
  assert.equal(t.tracker.doc.json.title, 'B');
  assert.equal(rows.value, '8', 'the focused input shows the new song');
  rows.onkeydown({ key: 'Enter', preventDefault() {} });
  assert.deepEqual(plain(t.tracker.doc.json.patterns[0]), plain(b.patterns[0]), 'B keeps its rows and its row-6 note');
  assert.equal(t.tracker.doc.dirty, false);
  // the same holds for a song-wide input
  bpm.focus();
  bpm.value = '90'; // typed, not committed, when the next song opens
  t.$('url').value = 'c.json';
  t.serve('c.json', pageSong('C'));
  await t.load('c.json');
  bpm.blur();
  assert.deepEqual([t.tracker.doc.json.title, t.tracker.doc.json.bpm, t.tracker.doc.dirty], ['C', undefined, false]);
});

// A song whose order plays patterns 1 and 2; pattern 0 is not used.
function threePatterns() {
  const song = pageSong('H', [8, 8, 8]);
  song.order = [1, 2];
  song.patterns[2].channels[0][6] = { note: 'C-5', instrument: 0 };
  return song;
}

test('a row count typed while the host removes an earlier pattern resizes the pattern it was typed for', async () => {
  const t = await editing(threePatterns());
  const rows = t.$('patRows');
  rows.focus(); // order 0: pattern 1
  rows.value = '4';
  t.tracker.doc.removePattern(0); // the host's edit: pattern 1 is now pattern 0
  rows.onkeydown({ key: 'Enter', preventDefault() {} });
  assert.deepEqual(t.tracker.doc.json.patterns.map((p) => p.rows), [4, 8]);
  assert.deepEqual(plain(t.tracker.doc.json.patterns[1].channels[0]), { 6: { note: 'C-5', instrument: 0 } }, 'the next pattern keeps its notes');
});

test('a value typed for a pattern the host removed meanwhile is not applied anywhere', async () => {
  const t = await editing(threePatterns());
  const name = t.$('patName');
  name.focus(); // pattern 1
  name.value = 'gone';
  t.tracker.doc.removePattern(1, { removeOrders: true });
  const before = plain(t.tracker.doc.json);
  name.onkeydown({ key: 'Enter', preventDefault() {} });
  assert.deepEqual(plain(t.tracker.doc.json), before);
  assert.match(t.$('meta').textContent, /changed/);
});

test('a track name typed while the host removes an earlier channel names the channel it was typed for', async () => {
  const song = twoChannels();
  song.patterns[0].channels.push({});
  song.channelnames = { 0: 'lead', 1: 'bass', 2: 'pad' };
  const t = await editing(song);
  t.mousedown(t.$('pat'), { clientX: 34 + 2 * 252 + 10, clientY: 34 + 183 });
  assert.equal(t.state().cursor.ch, 2);
  const name = t.$('chName');
  name.focus();
  name.value = 'strings';
  t.tracker.doc.removeChannel(0); // channel 2 is now channel 1
  name.onkeydown({ key: 'Enter', preventDefault() {} });
  assert.deepEqual(plain(t.tracker.doc.json.channelnames), { 0: 'bass', 1: 'strings' });
});
