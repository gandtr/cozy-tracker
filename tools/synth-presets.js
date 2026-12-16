/**
 * The sound library: named synth presets, usable from song JSON as
 *   { "name": "snare", "synth": { "preset": "snare.tight" } }
 * with optional overrides of the preset's own parameters
 *   { "synth": { "preset": "snare.tight", "seed": 9, "tone": 210 } }.
 *
 * Pure data, no imports: synth.js reads it in Node and in the browser player.
 * A published preset keeps its sound (tests pin each one's PCM hash). To change
 * a sound, add a new name instead, so existing songs keep compiling identically.
 *
 * Fields: synth (a synth.js spec), role (percussion | bass | keys | lead | pad | fx),
 * range (lowest and highest note that sounds right, JSON note names; percussion
 * lists its natural pitch at C-5 and how far it bends), about (what it is), and
 * play (the articulation it needs: sample mode has no envelopes).
 */

// Harmonic recipes: a round bass, a brass section and organ drawbars.
const BASS_AMPS = [1, 0.62, 0.45, 0.3, 0.25, 0.18, 0.14, 0.11, 0.09, 0.08, 0.07, 0.06];
const BRASS_AMPS = Array.from({ length: 20 }, (_, k) => Math.round((k === 1 ? 0.8 : 1 / (k + 1) ** 1.15) * 1000) / 1000);
const ORGAN_AMPS = [1, 0.75, 0.5, 0.55, 0, 0.35, 0, 0.3, 0, 0.08, 0, 0.1];

/**
 * Partials of a plucked or struck string for the `modal` voice: harmonics 1..n, stretched by
 * `stretch` (stiffness: ratio k * sqrt(1 + stretch k^2), normalized at k = 1), levels from the pluck
 * or strike `position` along the string (|sin(pi k position)| / k^tilt, so position 1/2 drops the
 * even harmonics), decay `decay` per second at the fundamental rising as k^damping. Each `stage`
 * [share, decay factor, detune] adds the whole set again: two detuned stages beat like a doubled
 * course, a fast and a slow stage give a two-stage decay.
 */
const strung = ({ n, position, tilt = 1, decay, damping = 1, stretch = 0, stages = [[1, 1, 0]] }) => stages.flatMap(([share, factor, detune]) =>
  Array.from({ length: n }, (_, i) => {
    const k = i + 1, r = (x) => Math.round(x * 10000) / 10000;
    return [r(k * Math.sqrt((1 + stretch * k * k) / (1 + stretch)) * (1 + detune)), r((share * Math.abs(Math.sin(Math.PI * k * position))) / k ** tilt),
      r(decay * factor * k ** damping)];
  }));
const SAW5 = [[0, 1], [-1, 0.8], [1, 0.8], [-2, 0.5], [2, 0.5]];
// Power chord on a sub-fundamental an octave below the root:
// root = harmonics 2, 4, 6.., fifth = 3, 6, 9.., octave = 4, 8, 12..; hp thins harmonics 1-2, boost lifts those from `from` up.
const powerHarm = ({ n = 64, roll = 0.3, hp = 0, boost = 1, from = 16 } = {}) => {
  const h = new Array(n).fill(0);
  for (const [b, level] of [[2, 1], [3, 0.8], [4, 0.6]]) for (let m = 1; b * m <= n; m++) h[b * m - 1] += level / m ** roll;
  return h.map((x, i) => Math.round(x * (i + 1 <= 2 ? 1 - hp : 1) * (i + 1 >= from ? boost : 1) * 1000) / 1000);
};
// Three strings on a sub-fundamental an octave below the written note (semitones -12), one 18 cents flat and one sharp,
// so the written note names the chord's root.
const GUITAR = { wave: "ensemble", cycle: 256, periods: 192, voices: [[0, 1, -12], [-1, 0.5, -12], [1, 0.5, -12]], drive: 1.5 };
// Chord tones as ensemble voices [offset, level, semitones]: each tone and a quieter partner one period off, so the chord beats gently.
const chordVoices = (semis, levels) => semis.flatMap((semi, i) => [[0, levels[i], semi], [i % 2 ? -1 : 1, levels[i] * 0.45, semi]]);

export const PRESETS = {
  // ------------------------------------------------------------ drums
  "kick.punch": {
    synth: { wave: "membrane", seconds: 0.24, freqStart: 190, freqEnd: 48, sweep: 30, decay: 10, click: 0.5, drive: 2.2 },
    role: "percussion", range: ["C-5", "C-5"],
    about: "Punchy electronic kick: swept sine body, short click, soft clip. 0.24 s.",
    play: "Trigger at C-5 on its own channel or a shared drum lane; a hat on the same channel cuts its tail.",
  },
  "kick.soft": {
    synth: { wave: "membrane", seconds: 0.3, freqStart: 120, freqEnd: 46, sweep: 22, decay: 9, click: 0.08, drive: 0.8 },
    role: "percussion", range: ["C-5", "C-5"],
    about: "Rounded, low-click kick for lo-fi, ambient and gentle grooves. 0.3 s.",
    play: "Pairs with the rim or brush-like snares; vary v40-v56 for ghosted kicks.",
  },
  "snare.tight": {
    synth: { wave: "snare", seconds: 0.18, tone: 196, toneDecay: 30, noise: 0.9, noiseDecay: 18, snap: 0.45, drive: 1.6 },
    role: "percussion", range: ["A#4", "D-5"],
    about: "Bright, short snare: two body modes, high-passed noise and a crack. 0.18 s.",
    play: "Backbeat at v48-v60; ghost notes at v14-v24 for breaks. Small pitch shifts change its weight. Break takes (jungle): noise 1.4, snap 0.8, toneDecay 45, room 0.45, roomDecay 16, seconds 0.2, seeds 21-25 as separate samples; C#5-D-5 for a brighter take.",
  },
  "snare.gated": {
    synth: { wave: "snare", seconds: 0.34, tone: 175, toneDecay: 22, noise: 0.8, noiseDecay: 10, snap: 0.35, room: 0.9, roomDecay: 3, drive: 1.8, release: 0.05 },
    role: "percussion", range: ["A-4", "C#5"],
    about: "Big snare with a baked, abruptly gated room tail (synthwave, power ballads). 0.34 s.",
    play: "Mostly beats 2 and 4. Its tail fills the gap, so avoid rolls with it; use snare.tight for fills.",
  },
  "rim": {
    synth: { wave: "modal", seconds: 0.09, freq: 1700, partials: [[1, 1, 60], [1.74, 0.5, 80], [2.9, 0.25, 110]], strike: 0.6, strikeDecay: 600, drive: 1.5 },
    role: "percussion", range: ["G-4", "D-5"],
    about: "Rimshot / side-stick click: a high woody resonance and a noise tick. 0.09 s.",
    play: "Lo-fi and bossa backbeats, or a quiet timekeeper; it barely masks anything. Castanets: the same at C-6..G-6, rolls one note a row.",
  },
  "clap": {
    synth: { wave: "clap", seconds: 0.18, bursts: 3, spacing: 0.009, tail: 24 },
    role: "percussion", range: ["A#4", "D-5"],
    about: "Hand clap: three close noise bursts and a short diffuse tail. 0.18 s.",
    play: "Layer with a snare by putting it on another channel on the same row, a few volume steps under.",
  },
  "hat.closed": {
    synth: { wave: "hat", seconds: 0.05, decay: 70, metal: 0.5 },
    role: "percussion", range: ["G-4", "E-5"],
    about: "Closed hi-hat: metallic square cluster plus noise, high-passed. 0.05 s.",
    play: "Alternate v24/v14 on eighths or sixteenths. Share a channel with hat.open so the closed hat chokes it.",
  },
  "hat.open": {
    synth: { wave: "hat", seconds: 0.4, decay: 9, metal: 0.55 },
    role: "percussion", range: ["G-4", "E-5"],
    about: "Open hi-hat, same metal as hat.closed with a long tail. 0.4 s.",
    play: "Off-beats. Choke it with the next closed hat on the same channel, or ^^ it.",
  },
  "cymbal.crash": {
    synth: { wave: "hat", seconds: 1.6, decay: 2.6, metal: 0.4, tune: 1.45, seed: 9 },
    role: "percussion", range: ["F-4", "D-5"],
    about: "Crash cymbal: wide metallic cluster and noise with a slow decay. 1.6 s.",
    play: "Section downbeats only. Give it its own channel so drums don't cut it; ^^ before a quiet entry.",
  },
  "tom.round": {
    synth: { wave: "membrane", seconds: 0.34, freqStart: 230, freqEnd: 105, sweep: 14, decay: 8, overtone: 0.3, click: 0.25, drive: 1.4, seed: 41 },
    role: "percussion", range: ["E-4", "G-5"],
    about: "Round tom: swept skin with an inharmonic overtone. Pitch it with the note for fills.",
    play: "Fills descend in thirds or fourths (G-5, E-5, C-5, G-4); keep them under two beats.",
  },
  "shaker": {
    synth: { wave: "shaker", seconds: 0.12, grains: 7, spread: 0.011, grainDecay: 420 },
    role: "percussion", range: ["A#4", "D-5"],
    about: "Shaker: a seeded cluster of short band-passed grains. 0.12 s.",
    play: "Sixteenths with an accent shape (v20 v10 v14 v10); seeds give alternative takes.",
  },
  "perc.block": {
    synth: { wave: "modal", seconds: 0.14, freq: 880, partials: [[1, 1, 38], [2.57, 0.45, 60], [4.4, 0.2, 90]], strike: 0.25, strikeDecay: 900 },
    role: "percussion", range: ["C-3", "C-6"],
    about: "Wood block: short woody modes. Pitch it with the note for two-tone clave patterns.",
    play: "Off-beat ostinatos or a clave. Two notes a fifth apart make a tick/tock. Two octaves down (C-3..C-4) it is a log or slit drum.",
  },
  "perc.cowbell": {
    synth: { wave: "modal", seconds: 0.3, freq: 562, partials: [[1, 0.6, 9], [3, 0.2, 14], [5, 0.08, 20], [1.504, 0.4, 9], [4.51, 0.13, 14], [7.52, 0.05, 20]], strike: 0.2 },
    role: "percussion", range: ["A#4", "D-5"],
    about: "Cowbell: two square-like inharmonic tones with a two-stage ring. 0.3 s.",
    play: "Sparingly: quarter or dotted rhythms. It cuts through everything.",
  },
  "perc.clank": {
    synth: { wave: "modal", seconds: 0.42, freq: 180, partials: [[1, 1, 5], [1.63, 0.85, 7], [2.62, 0.7, 9], [4.1, 0.55, 12], [6.6, 0.45, 15], [10.3, 0.35, 19], [16.2, 0.25, 25]], strike: 0.8, strikeDecay: 90, drive: 1.8 },
    role: "percussion", range: ["C-4", "C-6"],
    about: "Inharmonic metal hit: plating, anvil, chain.",
    play: "Industrial accents; pitch changes the size of the object.",
  },
  "chip.kick": {
    synth: { wave: "membrane", seconds: 0.08, freqStart: 1046, freqEnd: 131, sweep: 40, decay: 22, click: 0, drive: 2, attack: 0.0005, seed: 11 },
    role: "percussion", range: ["C-5", "C-5"],
    about: "Chip kick: a sine dropping from about C-6 toward C-3 in 80 ms, clipped toward a square, no click layer.",
    play: "Between bass notes on the bass channel (a one-row hit, then the bass note); v48-v64. Higher notes give a shorter, higher drop.",
  },
  "chip.noise.snare": {
    synth: { wave: "lfsr", seconds: 0.12, decay: 28, seed: 1 },
    role: "percussion", range: ["G-4", "C-6"],
    about: "Chip noise snare: 1-bit noise from a 15-bit LFSR clocked at 22050 Hz, exponential decay, 0.12 s.",
    play: "Interleave on a pitched channel's empty rows (snare onto the bass channel); C-5 for the snare, C-6 for a tighter one. `short: 1` gives the metallic LFSR loop.",
  },
  "chip.noise.hat": {
    synth: { wave: "lfsr", seconds: 0.03, decay: 120, seed: 1 },
    role: "percussion", range: ["C-5", "C-8"],
    about: "Chip noise hat: the same LFSR noise, 0.03 s. Played 2-4 octaves up it gets shorter and brighter.",
    play: "C-6..C-8 on off-beats or every row, alternating v32/v16; an E portamento down on it makes a zap. `short: 1` for a metallic tick.",
  },
  "drum.darbuka.dum": {
    synth: { wave: "membrane", seconds: 0.45, freqStart: 150, freqEnd: 92, sweep: 22, decay: 8, overtone: 0.45, click: 0.3, drive: 1, attack: 0.0005, seed: 11 },
    role: "percussion", range: ["G-4", "F-5"],
    about: "Darbuka-like bass stroke (dum): a deep membrane falling 150 to 92 Hz with an inharmonic overtone. 0.45 s.",
    play: "With drum.darbuka.tek on one channel (a tek cuts the dum): dum on strong beats at v64, tek strokes at v64 / v32 / v21 for accents, plain and ghost strokes.",
  },
  "drum.darbuka.tek": {
    synth: { wave: "modal", seconds: 0.09, freq: 950, partials: [[1, 1, 55], [1.62, 0.6, 75], [2.31, 0.4, 100]], strike: 0.9, strikeDecay: 1400 },
    role: "percussion", range: ["G-4", "F-5"],
    about: "Darbuka-like rim stroke (tek / ka): short high modes around 950 Hz under a noise slap. 0.09 s.",
    play: "Three levels: v64 accent, v32 plain, v21 ghost; a doum-tek-tek rhythm needs the ghosts. Djembe slap: the same an octave down.",
  },
  "drum.tabla": {
    synth: { wave: "modal", seconds: 0.9, freq: 330, partials: [[1, 1, 5], [2, 0.6, 7], [3, 0.45, 9], [4, 0.3, 12], [5, 0.2, 16]], strike: 0.35, strikeDecay: 1000 },
    role: "percussion", range: ["A-4", "E-5"],
    about: "Tabla-like treble drum (dayan): a pitched head with harmonic overtones, 330 Hz at C-5. 0.9 s.",
    play: "Tune it to the tonic: it sounds about 4 semitones above the written note (C-5 sounds E-5), so write the note a major third below the tonic (G#4 for a C tonic). Strokes at v64 / v32 / v21; a damped stroke is a ^^ one row after the note. Bass drum: drum.frame with freqStart 125 and sweep 4 (a bayan-like glide).",
  },
  "drum.frame": {
    synth: { wave: "membrane", seconds: 0.6, freqStart: 100, freqEnd: 68, sweep: 9, decay: 6, overtone: 0.7, click: 0.15, drive: 0.8, attack: 0.0005, seed: 11 },
    role: "percussion", range: ["E-4", "G-5"],
    about: "Frame-drum-like low stroke (bendir, tar, daf): a large membrane with a strong inharmonic overtone. 0.6 s.",
    play: "Low stroke on the downbeat at v64, rim strokes from drum.darbuka.tek or rim at v32 / v21. With freqStart 125 and sweep 4 it is a tabla bayan whose pitch falls slowly; with click 0.5, drive 1.6 and overtone 0.3, at A-4..C-5, a taiko-like action drum.",
  },
  "perc.timpani": {
    synth: { wave: "modal", seconds: 3.2, octave: -1, partials: [[1, 1, 1.5], [1.5, 0.5, 2.1], [1.98, 0.35, 2.7], [2.44, 0.22, 3.4], [2.94, 0.12, 4.3], [0.62, 0.45, 18]], strike: 0.5, strikeDecay: 300, drive: 1.2 },
    role: "percussion", range: ["C-3", "C-5"],
    about: "Timpani-like kettle drum: tuned membrane modes (1, 1.5, 1.98, 2.44, 2.94) over a short thud, pitched by the note; generated at C-4.",
    play: "Tonic and fifth under cadences. A roll into the downbeat: one note a row on one channel, v16 rising to v48, or fast alternating notes on two channels (or Q retriggers), v16 to v64.",
  },
  "perc.gong": {
    synth: { wave: "modal", seconds: 7, freq: 110, attack: 0.02, partials: [[1, 1, 0.5], [1.48, 0.7, 0.65], [2.1, 0.55, 0.8], [2.92, 0.4, 1], [3.61, 0.3, 1.2], [4.87, 0.2, 1.5], [6.3, 0.12, 1.8]], strike: 0.3, strikeDecay: 60 },
    role: "percussion", range: ["G-4", "C-6"],
    about: "Gong / temple bell: seven inharmonic modes from 110 Hz decaying slowly, a soft mallet attack. 7 s at C-5.",
    play: "Section starts only, on its own channel so nothing cuts it; ^^ (or a volume fade) before a quiet passage. Higher notes make a smaller bell.",
  },
  "perc.tambourine": {
    synth: { wave: "modal", seconds: 0.25, samplerate: 32000, freq: 2800, partials: [[1, 1, 22], [1.37, 0.8, 25], [1.71, 0.7, 28], [2.13, 0.6, 30], [2.58, 0.5, 34], [3.05, 0.4, 38], [3.6, 0.35, 42], [4.4, 0.25, 50]], strike: 0.6, strikeDecay: 200 },
    role: "percussion", range: ["A#4", "D-5"],
    about: "Tambourine: a cluster of high inharmonic jingle modes (2.8-12 kHz) over a noise shake. 0.25 s.",
    play: "16th lines with an accent shape (v40 v16 v24 v16); off-beat 8ths at v32. Each hit rings into the next; ^^ to choke it.",
  },
  "cymbal.ride": {
    synth: { wave: "hat", seconds: 2, decay: 2, metal: 0.85, tune: 1.6, seed: 5, attack: 0.002 },
    role: "percussion", range: ["F-4", "E-5"],
    about: "Ride cymbal: a dense metallic cluster with a 2-ms attack and a long, even decay. 2 s.",
    play: "8th-note or jazz ride patterns at v32 with accents at v44; on its own channel (or it chokes the hats); ^^ chokes it. Shorter variant: seconds 0.7, decay 5.",
  },
  "perc.noise": {
    synth: { wave: "swell", shape: "fall", seconds: 0.15, from: 4000, to: 900, resonance: 0.6, onset: 1500, seed: 101 },
    role: "percussion", range: ["G-4", "C-6"],
    about: "Noise percussion: band-passed noise whose resonant filter falls 4 kHz to 900 Hz, a scratch-like tick. 0.15 s.",
    play: "16th lines cycling variants on one channel: seed 101-106 for different grains, from 900 / to 4000 for a rising scratch; levels v24-v40. Neck scrape: seconds 0.7, from 5000, to 600, resonance 0.8. Brush snare swish: seconds 0.25, from 6000, to 2500, resonance 0.1, onset 60.",
  },
  "drum.conga": {
    synth: { wave: "membrane", seconds: 0.3, freqStart: 380, freqEnd: 330, sweep: 25, decay: 11, overtone: 0.35, click: 0.25, drive: 1.1, attack: 0.0005, seed: 11 },
    role: "percussion", range: ["G-4", "C-6"],
    about: "Conga-like hand drum: a skin tone falling only from 380 to 330 Hz, a light inharmonic overtone and a slap tick. 0.3 s.",
    play: "Rolls and tumbao patterns on two pitches a fourth or fifth apart (open tones v48, muted v24); one note a row in rolls.",
  },
  // ------------------------------------------------------------ basses
  "bass.round": {
    synth: { wave: "additive", harmonics: BASS_AMPS, cycle: 128 },
    role: "bass", range: ["A#2", "C-5"],
    about: "Rounded harmonic bass: a fundamental with enough upper harmonics to read on small speakers. Static loop.",
    play: "Needs authored volume (v48 accent, v34 held) and ^^ endings. Center roots on D-3..C-4.",
  },
  "bass.pluck": {
    synth: { wave: "filterpluck", source: "saw", seconds: 0.9, octave: -2, cutoff: 160, envAmount: 2600, envDecay: 22, resonance: 0.45, decay: 3.5, drive: 1.3 },
    role: "bass", range: ["E-2", "C-5"],
    about: "Plucked synth bass: saw through a resonant low-pass that closes. Generated at C-3, so it decays naturally there.",
    play: "Eighth-note synthwave basses and funky lines. It decays by itself; ^^ only to shorten it. Picked rock bass: click 0.4, decay 6, drive 2.5.",
  },
  "bass.detuned": {
    synth: { wave: "ensemble", cycle: 64, periods: 64, voices: [[0, 1], [1, 0.7]], harmonics: [1, 0.7, 0.5, 0.36, 0.3, 0.2, 0.16, 0.12, 0.1, 0.08, 0.06, 0.05], drive: 1.6 },
    role: "bass", range: ["C-3", "C-5"],
    about: "Two beating voices with saturation: a slow throb. Moving loop.",
    play: "Sustained bass under sparse music. It fills a lot of low end: don't stack it with another bass.",
  },
  "bass.sub": {
    synth: { wave: "additive", harmonics: [1, 0.18], cycle: 64 },
    role: "bass", range: ["C-2", "C-4"],
    about: "Sub bass: a sine with a soft second harmonic, so small speakers still show the pitch. Static loop.",
    play: "Long held roots under pads; fade it at the chord change (or ^^ on the change row). Swell from v00 when it enters with a pad.",
  },
  "bass.sweep": {
    synth: { wave: "filterpluck", source: "saw", seconds: 1.5, octave: -2, cutoff: 120, cutoffEnd: 3000, envAmount: 0, envDecay: 0, resonance: 0.6, decay: 0, drive: 1.3, release: 0.05, highpass: 20 },
    role: "bass", range: ["C-3", "C-5"],
    about: "Swept saw bass: a resonant low-pass opening from 120 Hz to 3 kHz along the 1.5-s sample (at C-3), so later sample offsets start brighter.",
    play: "Sample offset picks the timbre: O00 dark, O20, O40, O60, O78 brightest (a ladder in one sample slot). Hold it for a slow opening; ^^ to end.",
  },
  "chip.bass": {
    synth: { wave: "chip", shape: "pulse", duty: 0.5, soft: 3, cycle: 32 },
    role: "bass", range: ["F-2", "F-4"],
    about: "Chip bass: a 32-frame square with three-step ramps on each edge (a softened square). Static loop.",
    play: "Two-row notes with a decay (D0x or a v48, v32, v16 shape) and ^^; octave bounces on 8ths.",
  },
  "acid.closed": {
    synth: { wave: "filterpluck", source: "saw", octave: -1, seconds: 0.5, decay: 5, cutoff: 180, envAmount: 500, envDecay: 14, resonance: 0.8, drive: 1.5, highpass: 20 },
    role: "bass", range: ["E-3", "F-5"],
    about: "Acid ladder, step 1 of 4: a saw through a resonant low-pass (0.8) with a small envelope (180 + 500 Hz). Generated at C-4.",
    play: "Switch acid.closed / half / open / bright per note (instrument number) for a filter line; accents by volume, slides by G and G00.",
  },
  "acid.half": {
    synth: { wave: "filterpluck", source: "saw", octave: -1, seconds: 0.5, decay: 5, cutoff: 260, envAmount: 1300, envDecay: 12, resonance: 0.85, drive: 1.5, highpass: 20 },
    role: "bass", range: ["E-3", "F-5"],
    about: "Acid ladder, step 2 of 4: cutoff 260 Hz, envelope 1300 Hz, resonance 0.85.",
    play: "The ladder's middle-low state; cycle it with the other three (4-3-2-1, or ping-pong).",
  },
  "acid.open": {
    synth: { wave: "filterpluck", source: "saw", octave: -1, seconds: 0.5, decay: 5, cutoff: 420, envAmount: 2800, envDecay: 10, resonance: 0.88, drive: 1.5, highpass: 20 },
    role: "bass", range: ["E-3", "F-5"],
    about: "Acid ladder, step 3 of 4: cutoff 420 Hz, envelope 2800 Hz, resonance 0.88.",
    play: "Accented notes of the line; keep notes to one or two rows.",
  },
  "acid.bright": {
    synth: { wave: "filterpluck", source: "saw", octave: -1, seconds: 0.5, decay: 5, cutoff: 600, envAmount: 4500, envDecay: 9, resonance: 0.9, drive: 1, highpass: 20 },
    role: "bass", range: ["E-3", "F-5"],
    about: "Acid ladder, step 4 of 4: cutoff 600 Hz, envelope 4500 Hz, resonance 0.9.",
    play: "Peaks of the line and the build before a drop; sparing, or it stops reading as a step.",
  },
  "bass.upright": {
    synth: { wave: "modal", seconds: 1.6, octave: -2, strike: 0.5, strikeDecay: 600,
      partials: strung({ n: 14, position: 0.2, tilt: 1, decay: 3, damping: 1.3 }) },
    role: "bass", range: ["E-2", "C-4"],
    about: "Upright-bass-like pluck (contrabass, bass guitar): 14 harmonics plucked at a fifth of the string, upper ones dying fast, a woody finger thump. Generated at C-3.",
    play: "2-4-row walking, funk and jungle bass notes, v44-v56; it decays by itself, ^^ to stop a note short. Dead-note pickups: seconds 0.09, release 0.06. Slap pop: strike 1.2, strikeDecay 60, drive 2.5.",
  },
  // ------------------------------------------------------------ keys
  "keys.tine": {
    synth: { wave: "fm", seconds: 2.5, ratio: 1, index: 2.2, indexDecay: 5, decay: 1.1, tine: 0.18, tineDecay: 45 },
    role: "keys", range: ["C-4", "C-7"],
    about: "Electric-piano tine: two-operator FM whose brightness falls after the strike. Decays by itself.",
    play: "Chords spread over three channels (rootless voicings), one note each; v28-v40 per voice.",
  },
  "keys.mallet": {
    synth: { wave: "modal", seconds: 1.4, partials: [[1, 1, 3.2], [3.93, 0.28, 12], [9.2, 0.08, 30]], strike: 0.05, attack: 0.002 },
    role: "keys", range: ["C-5", "C-8"],
    about: "Wooden mallet (marimba-like): rounded fundamental, fast-decaying upper modes.",
    play: "Arpeggios and hooks; repeated notes need re-strikes, there is no sustain.",
  },
  "bell.clear": {
    synth: { wave: "modal", seconds: 4.5, partials: [[1, 1, 0.7], [2, 0.5, 1.1], [3.01, 0.32, 1.7], [4.17, 0.18, 2.4], [5.43, 0.12, 3.3], [6.79, 0.06, 4.5]], attack: 0.001, release: 0.5 },
    role: "keys", range: ["C-5", "C-8"],
    about: "Clear bell / celesta: a strong fundamental with soft, slightly stretched partials. Rings about 2.6 s at C-5 before falling 20 dB, half that an octave up.",
    play: "Sparse melody or answers; alternate two channels so each tail rings under the next strike. Longer: override seconds and the partial decays.",
  },
  "organ.drawbar": {
    synth: { wave: "additive", harmonics: ORGAN_AMPS, cycle: 64 },
    role: "keys", range: ["C-4", "C-7"],
    about: "Drawbar organ (8', 4', 2 2/3', 2', 1 3/5', 1'). Static loop: it holds until cut.",
    play: "Chords or bass+chord stabs. It never decays: write every release as a cut.",
  },
  "keys.piano": {
    synth: { wave: "modal", seconds: 9, octave: -1, strike: 0.12, strikeDecay: 500,
      partials: strung({ n: 16, position: 1 / 7, tilt: 0.8, decay: 0.2, damping: 1.1, stretch: 0.0004, stages: [[0.5, 5, 0], [0.5, 1, 0.0005]] }) },
    role: "keys", range: ["C-3", "C-7"],
    about: "Piano-like struck string: 16 stretched harmonics struck at 1/7, each in a fast and a slow stage (a bright first second, then a long body). Generated at C-4.",
    play: "Struck chord tones and leads that ring by themselves, one note per channel; v40-v56, softer inner voices. ^^ is a damper: write it where the pedal would lift.",
  },
  "keys.dulcimer": {
    synth: { wave: "modal", seconds: 2.4, strike: 0.45, strikeDecay: 600,
      partials: strung({ n: 10, position: 0.11, tilt: 0.9, decay: 1.3, damping: 0.9, stretch: 0.0003, stages: [[1, 1, -0.002], [0.8, 1, 0.002]] }) },
    role: "keys", range: ["C-4", "C-7"],
    about: "Hammered-dulcimer-like (santur, cimbalom): paired strings 0.4% apart beating about 1 Hz at C-5, struck near the end.",
    play: "Fast repeated notes and tremolo (the same note every row, alternating two channels), arpeggios; v32-v48. It rings on: ^^ only at phrase ends.",
  },
  "keys.kalimba": {
    synth: { wave: "modal", seconds: 1.6, partials: [[1, 1, 2.4], [5.4, 0.22, 16], [13.3, 0.07, 40]], strike: 0.15, strikeDecay: 1500 },
    role: "keys", range: ["C-5", "C-7"],
    about: "Kalimba-like tine (mbira, music box): a near-sine with two short inharmonic tine modes (5.4 and 13.3).",
    play: "Ostinatos of two to four notes, one note per row or two; alternate two channels so each note rings under the next.",
  },
  "pluck.lute": {
    synth: { wave: "modal", seconds: 4, octave: -1, strike: 0.3, strikeDecay: 1200,
      partials: strung({ n: 16, position: 0.15, tilt: 0.9, decay: 0.55, damping: 1.1 }) },
    role: "keys", range: ["E-3", "C-6"],
    about: "Plucked lute or guitar (oud-, saz-, lute- and guitar-like): 16 harmonics plucked near the bridge, the upper ones dying first, a pick tick. Generated at C-4.",
    play: "Melody with ornaments (a one-row grace note a step above or below, trills on alternate rows, tremolo on held notes), or comp stacks of 4-7 voices one per channel; v40-v56.",
  },
  "pluck.koto": {
    synth: { wave: "modal", seconds: 3, strike: 0.35, strikeDecay: 900,
      partials: strung({ n: 12, position: 0.22, tilt: 0.8, decay: 0.9, damping: 0.8, stretch: 0.0002 }) },
    role: "keys", range: ["C-4", "C-7"],
    about: "Koto-like plucked zither (also harp, kantele): 12 slightly stretched harmonics that decay slowly together, about 2.5 s at C-5.",
    play: "Pentatonic figures and arpeggios on two alternating channels so the notes overlap; a press-bend is an E/F slide of a semitone after the pluck.",
  },
  "pluck.sitar": {
    synth: { wave: "modal", seconds: 2.5, strike: 0.25, strikeDecay: 700, drive: 1.6,
      partials: Array.from({ length: 12 }, (_, i) => [i + 1, Math.round(1000 / (i + 1) ** 0.55) / 1000, Math.round((1.6 + 0.08 * i) * 100) / 100]) },
    role: "keys", range: ["C-4", "C-6"],
    about: "Sitar-like bright pluck: 12 harmonics whose upper ones decay almost as slowly as the fundamental, saturated (a buzz-like edge).",
    play: "Melody and octave figures over a drone (reed.drone); slides between notes with G (meend); v40-v52.",
  },
  "strings.pizz": {
    synth: { wave: "modal", seconds: 1, octave: -1, strike: 0.4, strikeDecay: 150,
      partials: strung({ n: 16, position: 0.42, tilt: 1.1, decay: 4, damping: 0.8 }) },
    role: "keys", range: ["D-3", "C-7"],
    about: "Pizzicato strings: a string plucked near the middle (weak even harmonics) with a short body thump. Generated at C-4.",
    play: "Off-beat chords one note per channel, walking bass lines, stabs; v40-v56. It ends by itself.",
  },
  "pluck.harp": {
    synth: { wave: "modal", seconds: 5, octave: -1, strike: 0.1, strikeDecay: 800,
      partials: strung({ n: 16, position: 0.3, tilt: 1.2, decay: 0.5, damping: 0.8 }) },
    role: "keys", range: ["C-3", "C-7"],
    about: "Harp-like plucked string: 16 harmonics plucked at 0.3 of the string with a soft finger noise, a long ring. Generated at C-4.",
    play: "Arpeggios and glissandi one note a row over two or three alternating channels, so each note rings under the next; v32-v48.",
  },
  "bell.tubular": {
    synth: { wave: "modal", seconds: 5, strike: 0.2, strikeDecay: 400,
      partials: [[0.224, 0.15, 0.9], [0.617, 0.3, 0.8], [1, 0.25, 0.6], [1.209, 0.55, 0.7], [2, 1, 0.65], [2.986, 0.8, 0.8], [4.17, 0.5, 1.1]] },
    role: "keys", range: ["C-4", "C-6"],
    about: "Tubular-bell-like chime: the modes of a struck tube (0.22, 0.62, 1.21, 2, 2.99, 4.17 of the note) over a weak partial at the note itself, where the ear places the strike tone.",
    play: "Section starts and cadences, one strike at a time on its own channel; it rings for seconds, so leave space or ^^ it.",
  },
  // ------------------------------------------------------------ leads
  "lead.brass": {
    synth: { wave: "additive", harmonics: BRASS_AMPS, cycle: 128 },
    role: "lead", range: ["A#3", "C-7"],
    about: "Brassy lead: bright saw-like harmonics with a strong second partial. Static loop.",
    play: "Swell the attack (v30, v44, v40) and add shallow H vibrato on held notes.",
  },
  "lead.pwm": {
    synth: { wave: "pwm", cycle: 128, periods: 96, center: 0.5, depth: 0.32, harmonics: 24 },
    role: "lead", range: ["C-4", "C-7"],
    about: "Pulse lead whose width sweeps about 2.7 times a second at C-5 (faster when played higher).",
    play: "Synthwave and Amiga leads. Shape its volume; the movement alone does not articulate.",
  },
  "lead.flute": {
    synth: { wave: "ensemble", cycle: 64, periods: 240, voices: [[0, 1], [1, 0.12]], harmonics: [1, 0.22, 0.09, 0.04, 0.02],
      attack: 0.06, accent: 0.15, breath: 0.3, breathTone: 2200, seed: 83 },
    role: "lead", range: ["G-4", "D-7"],
    about: "Flute-like lead (also shakuhachi, ney): a near-sine with a faint second voice beating 1.1 Hz at C-5, and a 0.12-s head with a breath chiff before the loop.",
    play: "Swell held notes (v20, v36, v48 over 2-4 rows), ^^ to end. Vibrato is optional; when used, H81 from 4-8 rows into the note. Breathier sustain: pad.air very low on another channel.",
  },
  "lead.pluck": {
    synth: { wave: "filterpluck", source: "saw", octave: 0, seconds: 0.6, cutoff: 400, envAmount: 6000, envDecay: 20, resonance: 0.5, decay: 5, drive: 1.2, highpass: 20 },
    role: "lead", range: ["C-4", "C-7"],
    about: "Synth pluck lead: a saw through a resonant low-pass that closes in about 150 ms. Generated at C-5.",
    play: "16th figures and broken chords, one tone a row with an accent shape (v48 v30 v38 v30); an echo channel 3 rows later at half volume. Chord stabs: one note per channel on three channels.",
  },
  "reed.oboe": {
    synth: { wave: "ensemble", cycle: 64, periods: 120, voices: [[0, 1]], source: "saw", formant: "e", attack: 0.03, breath: 0.12, breathTone: 1800, seed: 85 },
    role: "lead", range: ["C-4", "F-6"],
    about: "Oboe-like double reed (also shawm, zurna, chanter): a saw through fixed vowel formants (400, 2000, 2550 Hz), a short tongued head.",
    play: "Reed leads with ornaments (one-row grace notes, trills); swell long notes from v32, slight vibrato (H82). Breathy sax-range lead: breath 0.35, played C-4..C-6, the drift by shallow H vibrato.",
  },
  "reed.accordion": {
    synth: { wave: "ensemble", cycle: 64, periods: 240, voices: [[0, 1], [-2, 0.6], [2, 0.6]], source: "saw", rolloff: 0.4, attack: 0.005 },
    role: "lead", range: ["F-3", "C-6"],
    about: "Accordion-like free reeds: three bright reeds, one in tune, one flat and one sharp by two periods, beating about 2.2 Hz at C-5 (a musette tremolo). Moving loop.",
    play: "Melody and the left-hand oom-pah (bass on 1, chord on 2 and 3 in a waltz); bellows swells by volume. It never decays: ^^ every note end.",
  },
  "strings.solo": {
    synth: { wave: "ensemble", cycle: 64, periods: 240, voices: [[0, 1], [-1, 0.35]], source: "saw", rolloff: 0.3, formant: "violin",
      attack: 0.05, breath: 0.4, breathTone: 3500, seed: 87 },
    role: "lead", range: ["G-4", "E-7"],
    about: "Violin- or fiddle-like solo string: a saw through fixed violin-body resonances (280, 460, 560 Hz and a 2.7 kHz bridge hill) with a weak second voice, and a 50-ms bowed rise with bow noise.",
    play: "Bowed swell (v24 to v44 over two rows), slides with G; double stops on a second channel. Vibrato is optional (the orchestral masters rarely write it); when used, late: H81, then H82, from 4-8 rows in.",
  },
  "chip.pulse": {
    synth: { wave: "chip", shape: "pulse", duty: 0.25, cycle: 32 },
    role: "lead", range: ["C-4", "C-7"],
    about: "Chip pulse: a 32-frame two-level pulse at 25% duty. Every duty has the same peak-to-peak level, as on the hardware.",
    play: "The duty series is overrides: duty 0.125, 0.1875, 0.25, 0.3125, 0.375, 0.4375, 0.5 as seven samples, swapped per note or per bar. Arpeggios (J) and per-note decays.",
  },
  "brass.horns": {
    synth: { wave: "ensemble", cycle: 64, periods: 300, voices: [[0, 1], [1, 0.7], [-1, 0.6]], harmonics: [1, 0.8, 0.55, 0.35, 0.2, 0.12, 0.07, 0.04],
      drive: 0.8, attack: 0.1 },
    role: "lead", range: ["F-3", "F-5"],
    about: "Horn-section-like loop: three brass voices a period apart with a soft, saturated horn spectrum and a 0.1-s swell (at C-5; 0.15 s at F-4) before the loop.",
    play: "Fanfares and long theme notes, one note per channel; hold v40-v56 and swell longer notes further by volume; ^^ or a fade to end. Its range ends at F-5: a higher theme goes to strings.solo or lead.brass.",
  },
  // ------------------------------------------------------------ guitars
  "guitar.chug": {
    synth: { ...GUITAR, harmonics: powerHarm({ roll: 0.7, hp: 0.5 }), attack: 0.001, seconds: 0.055, release: 0.004 },
    role: "guitar", range: ["D-3", "A-3"],
    about: "Palm-mute chug: a driven power chord (root, fifth, octave; a muted spectrum) held flat and stopped: 0.22 s at C-3 with a 16-ms release.",
    play: "The riff's 16ths and 8ths on the root (the note names the root); accent with volume, never with a fade; a second channel with detune 8 beside synth doubles it.",
  },
  "guitar.power": {
    synth: { ...GUITAR, harmonics: powerHarm({ roll: 0.3, hp: 0.7, boost: 1.4 }), attack: 0.002, fall: 0.6, accent: 2.16 },
    role: "guitar", range: ["D-3", "C-4"],
    about: "Open power chord (an open spectrum): it sags about 10 dB over 2.4 s at C-3, then holds in a loop until the next note.",
    play: "Downbeats and held chords on the root; let it ring to the next note or ^^. Double it on a second channel with detune 8 beside synth.",
  },
  "guitar.lead": {
    synth: { wave: "ensemble", cycle: 256, periods: 8, voices: [[0, 1]], harmonics: Array.from({ length: 40 }, (_, k) => Math.round(1000 / (k + 1) ** 0.8) / 1000),
      drive: 2, attack: 0.006 },
    role: "guitar", range: ["E-4", "E-6"],
    about: "Driven lead guitar: one overdriven tone with a 6-ms attack. Static loop.",
    play: "Slurs (G with no instrument), bends (Gxx then G00), late vibrato (H86 from the third row), written release. Dive: an E slide down an octave over 0.5-1 s, fading, over perc.noise's neck-scrape override.",
  },
  // ------------------------------------------------------------ pads
  "pad.warm": {
    synth: { wave: "ensemble", cycle: 64, periods: 240, voices: [[0, 1], [-1, 0.8], [1, 0.8]], source: "saw", rolloff: 0.9 },
    role: "pad", range: ["C-4", "C-6"],
    about: "Warm ensemble pad: three softened saw voices beating about 1.1 Hz at C-5 (the rate doubles each octave up). Moving loop.",
    play: "Fade in over 4-8 rows, hold low (v16-v24), fade out, then ^^. One chord tone per channel.",
  },
  "pad.vowel": {
    synth: { wave: "ensemble", cycle: 64, periods: 240, voices: [[0, 1], [-1, 0.8], [1, 0.8], [-2, 0.35], [2, 0.35]], source: "saw", formant: "a" },
    role: "pad", range: ["F-4", "C-6"],
    about: "Choir 'aah': five detuned voices through vowel formants; beats 1.1-2.2 Hz at C-5. Formants move with pitch.",
    play: "Slow swells in its range; outside it the vowel turns into a different color.",
  },
  "strings.ensemble": {
    synth: { wave: "ensemble", cycle: 64, periods: 360, voices: SAW5, source: "saw", rolloff: 0.5, cutoff: 2200, resonance: 0.1,
      attack: 0.1, breath: 0.35, breathTone: 3000, seed: 81 },
    role: "pad", range: ["C-3", "C-6"],
    about: "String-section-like loop: five saws through a dark low-pass (2.2 kHz at C-5), beating 0.36-0.73 Hz at C-4, with a bowed 0.1-s rise (at C-5) and bow noise before the loop.",
    play: "One chord tone per channel; swell from v00 over 4-32 rows by tempo, hold v24-v40, fade, ^^. Stab (struck, falls to 40% and holds): attack 0.012, fall 0.25, accent 1.5. Marcato: attack 0.03, fall 0.1, accent 0.5. Stamp-only swells: attack 0, breath 0.",
  },
  "pad.soft": {
    synth: { wave: "additive", harmonics: [1, 0, 0.1], cycle: 64 },
    role: "pad", range: ["C-4", "C-7"],
    about: "Soft high pad: a sine with a quiet third harmonic, flute-like, no beating. Static loop.",
    play: "The quiet upper notes of a voicing that must not thicken; swell in, hold low (v12-v24), fade, ^^.",
  },
  "pad.air": {
    synth: { wave: "noiseloop", size: 65536, center: 1200, width: 1.5, move: 1.5, seed: 91 },
    role: "pad", range: ["C-4", "C-6"],
    about: "Breath / air noise: band-passed noise (1.5 octaves wide) whose band drifts 1.5 octaves up and back once a 3-s loop (at C-5). No pitch; the note moves the band.",
    play: "A wash under an intro or a breakdown, swelled from v00 over 8-16 rows and faded like a pad; keep it under v20.",
  },
  "reed.drone": {
    synth: { wave: "ensemble", cycle: 64, periods: 480, voices: [[0, 1], [1, 0.5], [-2, 0.25]], source: "saw", rolloff: 0.6, formant: "o" },
    role: "pad", range: ["C-3", "C-5"],
    about: "Reed drone (bagpipe, harmonium): three saw reeds through an 'o' formant, beating 0.55 and 1.1 Hz at C-5. Moving loop.",
    play: "Tonic (and the fifth on a second channel) for whole sections: swell in over 16-28 rows, hold, fade and ^^ at the section end.",
  },
  "chord.major": {
    synth: { wave: "ensemble", cycle: 64, periods: 480, voices: chordVoices([0, 4, 7, 12], [1, 0.8, 0.8, 0.6]), source: "saw", rolloff: 0.8 },
    role: "pad", range: ["C-4", "C-6"],
    about: "Major chord in one loop: root, third, fifth and octave from soft saws (each with a partner beating 0.55 Hz at C-5); the note names the root.",
    play: "A one-channel chord bed: swell and fade like a pad. A stab shot (one note is one chord): seconds 0.4, attack 0.002, fall 0.25, accent 3.",
  },
  "chord.minor": {
    synth: { wave: "ensemble", cycle: 64, periods: 480, voices: chordVoices([0, 3, 7, 12], [1, 0.8, 0.8, 0.6]), source: "saw", rolloff: 0.8 },
    role: "pad", range: ["C-4", "C-6"],
    about: "Minor chord in one loop: root, minor third, fifth and octave, as chord.major.",
    play: "As chord.major; switch major and minor by instrument number at each change.",
  },
  "chord.min7": {
    synth: { wave: "ensemble", cycle: 64, periods: 480, voices: chordVoices([0, 3, 7, 10], [1, 0.8, 0.75, 0.7]), source: "saw", rolloff: 0.8 },
    role: "pad", range: ["C-4", "C-6"],
    about: "Minor-seventh chord in one loop: root, minor third, fifth and minor seventh, as chord.major.",
    play: "House stabs (one note is one chord) with volume accents, and dub chords with an echo channel.",
  },
  "pad.supersaw": {
    synth: { wave: "ensemble", cycle: 64, periods: 400, voices: [[0, 1], [-2, 0.8], [3, 0.8], [-5, 0.6], [6, 0.6], [-7, 0.45], [8, 0.45]], source: "saw", rolloff: 0.4, drive: 0.5, attack: 0.005 },
    role: "pad", range: ["C-4", "C-6"],
    about: "Supersaw pad: seven saws up to eight periods apart (beats up to 5.2 Hz at C-5), lightly saturated. Moving loop.",
    play: "Trance pads under a lead (C-4..A#4 keeps it out of the lead's way); two alternating channel sets with releases at each change.",
  },
  "loop.resosaw": {
    synth: { wave: "ensemble", cycle: 64, periods: 720, voices: [[0, 1]], source: "saw", cutoff: 500, cutoffHigh: 3000, resonance: 0.85, attack: 0.005 },
    role: "pad", range: ["C-4", "C-6"],
    about: "Resonant saw loop: one saw whose resonant low-pass sweeps 500 Hz to 3 kHz and back once a 2.75-s loop (at C-5).",
    play: "Volume-column gates (v64 / v00 on alternate rows, or a 32-step pattern) on a held note, octave bounces with GF0.",
  },
  // ------------------------------------------------------------ fx
  "fx.riser": {
    synth: { wave: "swell", shape: "rise", seconds: 2, from: 300, to: 7000, resonance: 0.55 },
    role: "fx", range: ["C-5", "C-5"],
    about: "Noise riser: a sweep up into the next downbeat. 2 s at C-5.",
    play: "Start it 2 s before a section; trigger lower/higher notes to stretch/shorten it. Cymbal or reverse swell: from 1500, to 9000, resonance 0.3 and seconds the swell's length (a beat, or 1-2 bars); it ends at full level, so the downbeat is its cut.",
  },
  "fx.downwash": {
    synth: { wave: "swell", shape: "fall", seconds: 2.4, from: 6000, to: 250, resonance: 0.5 },
    role: "fx", range: ["C-5", "C-5"],
    about: "Noise downwash: a falling sweep after an impact or into a breakdown. 2.4 s.",
    play: "On a section's first row with a crash or alone; keep it out from under the lead's entry.",
  },
  "fx.hit": {
    synth: { wave: "modal", seconds: 0.8, strike: 0.8, strikeDecay: 60, drive: 2,
      partials: [
        ...Array.from({ length: 10 }, (_, i) => [i + 1, Math.round(1000 / (i + 1) ** 0.7) / 1000, Math.round((5.5 + 1.6 * i) * 10) / 10]),
        ...Array.from({ length: 6 }, (_, i) => [1.5 * (i + 1), Math.round(700 / (i + 1) ** 0.8) / 1000, 7 + 2 * i]),
        [0.5, 0.8, 8], [0.25, 0.5, 12]] },
    role: "fx", range: ["C-4", "C-5"],
    about: "Orchestra-hit-like burst: harmonics of a root and its fifth, two sub-octave thuds and a noise burst, saturated.",
    play: "Section downbeats and stabs on the chord root, v56-v64, with a crash; it is an open fifth, so it fits major and minor.",
  },
};
