import test from 'node:test';
import assert from 'node:assert/strict';
import { gainFromPos, posFromGain, VOLUME_MAX, VOLUME_DEFAULT_POS } from '../player/volume-taper.js';

const dB = (g) => 20 * Math.log10(g);
const positions = Array.from({ length: 1001 }, (_, i) => i / 1000);

test('volume taper: endpoints, unity at the default position', () => {
  assert.equal(gainFromPos(0), 0);
  assert.equal(gainFromPos(1), VOLUME_MAX);
  assert.equal(VOLUME_MAX, 1.5, 'the same maximum as the old linear slider');
  assert.equal(gainFromPos(VOLUME_DEFAULT_POS), 1, 'the tracker starts at gain 1');
  assert.equal(posFromGain(0), 0);
  assert.equal(posFromGain(VOLUME_MAX), 1);
  assert.equal(posFromGain(1), VOLUME_DEFAULT_POS);
  assert.equal(Math.round(VOLUME_DEFAULT_POS * 100), VOLUME_DEFAULT_POS * 100, 'the default lies on the slider\'s 0.01 grid');
  // out of range and junk clamp instead of producing NaN or more than the maximum
  for (const [pos, gain] of [[-1, 0], [NaN, 0], [2, VOLUME_MAX]]) assert.equal(gainFromPos(pos), gain);
  for (const [gain, pos] of [[-1, 0], [NaN, 0], [9, 1]]) assert.equal(posFromGain(gain), pos);
});

test('volume taper: strictly increasing, and inverse in both directions', () => {
  for (let i = 1; i < positions.length; i++) assert.ok(gainFromPos(positions[i]) > gainFromPos(positions[i - 1]), `at ${positions[i]}`);
  for (const p of positions) assert.ok(Math.abs(posFromGain(gainFromPos(p)) - p) < 1e-12, `position ${p}`);
  for (let g = 0; g <= VOLUME_MAX; g += 0.005) assert.ok(Math.abs(gainFromPos(posFromGain(g)) - g) < 1e-12, `gain ${g}`);
});

test('volume taper: most of the travel is below unity gain, and it is finer there', () => {
  assert.ok(VOLUME_DEFAULT_POS >= 0.8, 'at least 80% of the travel is at or below gain 1 (linear: 67%)');
  // decibels per 1% of travel: small near unity and above, large only near silence
  const step = (p) => dB(gainFromPos(p + 0.01)) - dB(gainFromPos(p));
  assert.ok(step(0.9) < 1, `${step(0.9)} dB per 1% at the loud end`);
  assert.ok(Math.abs(dB(gainFromPos(0.5)) - -14) < 0.5, 'half travel is about -14 dB (linear: -2.5 dB)');
  assert.ok(Math.abs(dB(gainFromPos(0.25)) - -31.5) < 0.5, 'a quarter is about -31 dB (linear: -8.5 dB)');
  // the gain added by each 1% of travel grows towards the top: coarse at the loud end, fine at the quiet end
  const gainStep = (p) => gainFromPos(p + 0.01) - gainFromPos(p);
  assert.ok(gainStep(0.1) < 0.001 && gainStep(0.95) > 0.03);
});
