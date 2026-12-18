// player/cell-edit.js: the cell rules the tracker and the in-chat player panel share.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pianoNote, editKeyAction, stepOctave, noteEvent, parseCellField, cellWithField, instForChannel, volDecimal, OCTAVES } from '../player/cell-edit.js';

test('the keyboard piano: FT2/IT layout, two and a half octaves, nothing above B-9', () => {
  assert.equal(pianoNote('z', 5), 'C-5');
  assert.equal(pianoNote('S', 5), 'C#5', 'case does not matter');
  assert.equal(pianoNote('q', 4), 'C-5');
  assert.equal(pianoNote('p', 5), 'E-7');
  assert.equal(pianoNote('p', 8), null, 'above B-9');
  assert.equal(pianoNote('k', 5), null);
});

test('edit keys: notes, note off and cut, clear, octave, the two boxes', () => {
  assert.deepEqual(editKeyAction('x', 5), { type: 'note', note: 'D-5' });
  assert.deepEqual(editKeyAction('a', 5), { type: 'note', note: '==' });
  assert.deepEqual(editKeyAction('1', 5), { type: 'note', note: '^^' });
  assert.deepEqual(editKeyAction('Delete', 5), { type: 'clear' });
  assert.deepEqual(editKeyAction('Backspace', 5), { type: 'clear' });
  assert.deepEqual(editKeyAction('[', 5), { type: 'octave', delta: -1 });
  assert.deepEqual(editKeyAction(']', 5), { type: 'octave', delta: 1 });
  assert.deepEqual(editKeyAction(';', 5), { type: 'field', field: 'vol' });
  assert.deepEqual(editKeyAction("'", 5), { type: 'field', field: 'fx' });
  assert.deepEqual(editKeyAction('p', 8), { type: 'none' });
  assert.equal(editKeyAction('ArrowUp', 5), null);
  assert.equal(editKeyAction('k', 5), null);
  assert.equal(stepOctave(OCTAVES.min, -1), OCTAVES.min);
  assert.equal(stepOctave(OCTAVES.max, 1), OCTAVES.max);
});

test('a note entry keeps the cell, sets the instrument and a volume; off and cut stand alone', () => {
  assert.deepEqual(noteEvent(undefined, 'C-5', 2), { note: 'C-5', instrument: 2, vol: 'v48' });
  assert.deepEqual(noteEvent({ note: 'D-5', instrument: 0, vol: 'v20', fx: 'H44' }, 'E-5', 1), { note: 'E-5', instrument: 1, vol: 'v20', fx: 'H44' });
  assert.deepEqual(noteEvent({ note: 'D-5', fx: 'H44' }, 'E-5', 1, { sid: true }), { note: 'E-5', instrument: 1, fx: 'H44' });
  assert.deepEqual(noteEvent({ note: 'D-5', vol: 'v20' }, '==', 1), { note: '==' });
});

test('volume and effect: normalized, or refused with the reason', () => {
  assert.deepEqual(parseCellField('vol', '32'), { value: 'v32' });
  assert.deepEqual(parseCellField('vol', '7'), { value: 'v07' });
  assert.deepEqual(parseCellField('vol', 'P20'), { value: 'p20' });
  assert.deepEqual(parseCellField('vol', 'b9'), { value: 'b9' });
  assert.deepEqual(parseCellField('vol', '  '), { value: '' });
  assert.match(parseCellField('vol', '65').error, /^volume must be v00–v64/);
  assert.deepEqual(parseCellField('fx', 'h44'), { value: 'H44' });
  assert.match(parseCellField('fx', 'H4').error, /^effect must be a letter and two hex digits/);
  assert.deepEqual(cellWithField(undefined, 'vol', 'v10'), { vol: 'v10' });
  assert.deepEqual(cellWithField({ note: 'C-5', vol: 'v10' }, 'vol', ''), { note: 'C-5' });
  assert.equal(cellWithField({ vol: 'v10' }, 'vol', ''), null, 'the last field cleared deletes the cell');
  assert.equal(cellWithField({ note: 'C-5' }, 'fx', ''), undefined, 'nothing to clear');
});

test('the instrument a channel uses near a row, else anywhere; volumes in decimal', () => {
  const a = { channels: [{ 0: { note: 'C-5', instrument: 1 }, 10: { note: 'C-5', instrument: 3 } }, {}] };
  const b = { channels: [{}, { 4: { note: 'C-5', instrument: 2 } }] };
  assert.equal(instForChannel(a, [a, b], 0, 8), 3);
  assert.equal(instForChannel(a, [a, b], 0, 2), 1);
  assert.equal(instForChannel(a, [a, b], 1, 0), 2);
  assert.equal(instForChannel(a, [a, b], 2, 0), undefined);
  assert.equal(volDecimal('v40'), 'v64');
  assert.equal(volDecimal('...'), '...');
});
