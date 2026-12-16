import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { TrackerDoc } from '../player/tracker-doc.js';
import { cellString, gridFromSong, updateGridCell, EMPTY_CELL } from '../player/pattern-grid.js';

// A song by name: songs/<name>.json, or a test fixture in tests/fixtures/.
const load = (name) => JSON.parse(fs.readFileSync([`../songs/${name}.json`, `./fixtures/${name}.json`]
  .map((p) => new URL(p, import.meta.url)).find((u) => fs.existsSync(u)), 'utf8'));

test('cellString formats events and keeps "" for an absent event', () => {
  assert.equal(cellString(undefined), '');
  assert.equal(cellString(null), '');
  assert.equal(cellString({ note: 'D-6', instrument: 0, vol: 'v36' }), 'D-6 01v24 ...');
  assert.equal(cellString({ note: '^^', fx: 'j37' }), '^^^ .. .. J37');
  assert.equal(cellString({ note: '==' }), '=== .. .. ...');
  assert.equal(cellString({}), EMPTY_CELL);
  assert.equal(EMPTY_CELL, '... .. .. ...');
});

test('gridFromSong reproduces the worklet meta.song shape (lantern_walk)', () => {
  const j = load('lantern_walk');
  const grid = gridFromSong(j);
  assert.deepEqual(grid.channels, ['lead', 'bass', 'harmony', 'drums']);
  assert.equal(grid.patterns.length, 4);
  for (const p of grid.patterns) {
    assert.equal(p.rows.length, 64);
    assert.ok(p.rows.every((r) => r.length === 4 && r.every((c) => typeof c === 'string' && c.length === 13)));
    assert.equal(typeof p.name, 'string');
  }
  assert.deepEqual(grid.orders.map((o) => o.pat), [0, 1, 2, 3]);
  assert.ok(grid.orders.every((o) => typeof o.name === 'string'));
  assert.equal(grid.patterns[0].rows[2][0], 'D-6 01v24 ...');
  assert.equal(grid.patterns[0].rows[1][3], EMPTY_CELL);
});

test('gridFromSong handles a SID song (hedgerow reel)', () => {
  const j = load('sid_hedgerow_reel');
  const grid = gridFromSong(j);
  assert.equal(grid.patterns.length, j.patterns.length);
  assert.deepEqual(grid.channels, ['bass', 'tune', 'chords / octave line']);
  grid.patterns.forEach((p, i) => {
    assert.equal(p.rows.length, j.patterns[i].rows);
    assert.ok(p.rows.every((r) => r.length === 3));
  });
  assert.deepEqual(grid.orders.map((o) => o.pat), j.order);
  assert.equal(grid.patterns[0].rows[0][0], cellString(j.patterns[0].channels[0][0]));
});

test('updateGridCell reflects a TrackerDoc setCell, clearing and growing channels', () => {
  const doc = new TrackerDoc(load('lantern_walk'));
  const grid = gridFromSong(doc.json);
  doc.setCell(0, 1, 3, { note: 'C-5', instrument: 1, vol: 'v64' });
  updateGridCell(grid, doc.json, 0, 1, 3);
  assert.equal(grid.patterns[0].rows[1][3], 'C-5 02v40 ...');
  doc.setCell(0, 1, 3, null);
  updateGridCell(grid, doc.json, 0, 1, 3);
  assert.equal(grid.patterns[0].rows[1][3], EMPTY_CELL);
  doc.setCell(1, 4, 5, { note: 'A-4', instrument: 0 });
  updateGridCell(grid, doc.json, 1, 4, 5);
  assert.equal(grid.channels.length, 6);
  assert.equal(grid.patterns[1].rows[4][5], 'A-4 01 .. ...');
  assert.equal(grid.patterns[0].rows[0][5], EMPTY_CELL);
  // Rows are lazy (a Proxy over a sparse array): build every row before comparing, since Node 20's
  // deepEqual reads the sparse target directly while Node 24's reads through the proxy.
  const built = (g) => ({ ...g, patterns: g.patterns.map((p) => ({ ...p, rows: Array.from(p.rows) })) });
  assert.deepEqual(built(grid), built(gridFromSong(doc.json)));
});
