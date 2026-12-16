// songs/lib.js echoChannel, heard rather than read: rendered silently through libopenmpt, each
// echoed note must sound at `scale` times its source note, whatever IT's volume memory does
// (an instrument resets the volume to the sample's, a bare note keeps the channel's).
import test from 'node:test';
import assert from 'node:assert/strict';
import itwriter from '../vendor/itwriter/index.js';
import { resolveSample } from '../tools/resolve-sample.js';
import { renderModule } from '../tools/render-core.js';
import { echoChannel } from '../songs/lib.js';

const RATE = 48000, TICKS = 6, BPM = 125;
const ROW = Math.round(RATE * TICKS * 2.5 / BPM); // frames a row
const ROWS = 16;

// RMS of one channel over a row, skipping the first quarter (the attack ramp).
function rowLevel(pcm, pattern, row) {
  const from = (pattern * ROWS + row) * ROW + ROW / 4, to = (pattern * ROWS + row + 1) * ROW;
  let sum = 0;
  for (let i = from; i < to; i++) sum += pcm[i] * pcm[i];
  return Math.sqrt(sum / (to - from));
}

async function levels(sources, { delay, scale }) {
  const patterns = sources.map((src) => ({ rows: ROWS, channels: [src, echoChannel(src, { delay, scale, rows: ROWS })] }));
  const song = { title: 'echo levels', bpm: BPM, ticks: TICKS,
    samples: [resolveSample({ name: 'square', synth: { wave: 'square', cycle: 32 } })], patterns, order: patterns.map((_, i) => i) };
  const bytes = new Uint8Array(itwriter(song));
  const maxFrames = patterns.length * ROWS * ROW;
  const [src, echo] = await Promise.all([0, 1].map((ch) => renderModule(bytes, { rate: RATE, maxFrames, solo: [ch] })));
  return { src: src.left, echo: echo.left };
}

const ratio = (l, [p, row], delay) => rowLevel(l.echo, p, row + delay) / rowLevel(l.src, p, row);

test('an echoed bare note keeps the proportion its source has after a vNN', async () => {
  // v16, then a bare note (still 16); an instrument (back to 64), then a bare note (still 64)
  const src = { 0: { note: 'C-5', instrument: 0, vol: 'v16' }, 4: { note: 'D-5' }, 8: { note: 'C-5', instrument: 0 }, 11: { note: 'E-5' } };
  const l = await levels([src], { delay: 2, scale: 0.5 });
  for (const at of [[0, 0], [0, 4], [0, 8], [0, 11]]) {
    assert.ok(rowLevel(l.src, ...at) > 0.01, `source row ${at[1]} sounds`);
    const r = ratio(l, at, 2);
    assert.ok(Math.abs(r - 0.5) < 0.05, `echo of row ${at[1]} at ${r.toFixed(3)} of its source, not 0.5`);
  }
});

test('an echo that starts on a bare note, after the previous echo lost its tail, is still in proportion', async () => {
  // Pattern 0's last onset (row 14, an instrument: volume 64) echoes past the pattern and is
  // dropped, and the echo is cut on row 15; pattern 1 starts on a bare note at that volume.
  const first = { 0: { note: 'C-5', instrument: 0, vol: 'v16' }, 14: { note: 'C-5', instrument: 0 } };
  const second = { 0: { note: 'D-5' }, 6: { note: 'E-5' } };
  const l = await levels([first, second], { delay: 3, scale: 0.5 });
  for (const at of [[0, 0], [1, 0], [1, 6]]) {
    const r = ratio(l, at, 3);
    assert.ok(Math.abs(r - 0.5) < 0.05, `echo of pattern ${at[0]} row ${at[1]} at ${r.toFixed(3)} of its source, not 0.5`);
  }
});
