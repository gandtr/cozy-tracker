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
