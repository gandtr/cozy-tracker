// The volume slider's audio taper: slider position (0..1) <-> gain (0..VOLUME_MAX). Browser-safe.
//
// A power law, gain = (position / VOLUME_DEFAULT_POS) ** VOLUME_EXP, close to the cubic taper
// often used for volume controls: most of the travel goes to quiet levels, the top to the loud
// ones. Unity gain (1, the level the tracker starts at) sits at position 0.87, a step of the
// slider's 0.01 grid, and the exponent (about 2.9) puts VOLUME_MAX at the far end. Half travel
// is about -14 dB, a quarter about -31 dB. Gain is what the engines and setVolume() take; only
// the slider speaks in positions.

export const VOLUME_MAX = 1.5;
export const VOLUME_DEFAULT_POS = 0.87;
export const VOLUME_EXP = Math.log(VOLUME_MAX) / -Math.log(VOLUME_DEFAULT_POS);

export function gainFromPos(pos) {
  if (!(pos > 0)) return 0;
  if (pos >= 1) return VOLUME_MAX;
  return (pos / VOLUME_DEFAULT_POS) ** VOLUME_EXP;
}

export function posFromGain(gain) {
  if (!(gain > 0)) return 0;
  if (gain >= VOLUME_MAX) return 1;
  return VOLUME_DEFAULT_POS * gain ** (1 / VOLUME_EXP);
}
