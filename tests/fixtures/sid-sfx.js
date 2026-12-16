// A SID song with sound effects for the tests: the Hedgerow Reel fixture plus three effects on
// instruments the tune also uses, so removing an earlier instrument has to renumber them.
import fs from 'node:fs';

export function sidSfxSong() {
  const reel = JSON.parse(fs.readFileSync(new URL('./sid_hedgerow_reel.json', import.meta.url), 'utf8'));
  const instrument = (name) => {
    const i = reel.samples.findIndex((s) => s.name === name);
    if (i < 1) throw new Error(`the fixture has no instrument "${name}" after the first`);
    return i;
  };
  reel.title = 'Hedgerow Reel with effects (SID)';
  reel.sid = { ...reel.sid, sfx: [
    { name: 'tick', instrument: instrument('noise tick'), note: 'C-6', frames: 5, tail: 3 },
    { name: 'chime', instrument: instrument('lead octave'), note: 'C-5', frames: 8, tail: 10 },
    { name: 'call', instrument: instrument('stab 0-7-12'), note: 'G-5', frames: 20, tail: 12 },
  ] };
  return reel;
}
