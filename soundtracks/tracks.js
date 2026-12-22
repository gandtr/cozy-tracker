/**
 * The soundtracks on the site's /soundtracks/ pages: one playlist for each game version, in the
 * form listen/jukebox.js takes as opts.tracks ({ file, title, note, group }). Files are relative to
 * the page's `base`, the soundtrack's folder under demos/.
 *
 * Channel counts are the channels with notes in them, tempos are the modules' own, and keys come
 * from the song message in the Impulse Tracker files (the ProTracker files have none).
 * tests/soundtracks.test.js checks the lists against the modules.
 */

const SCREENS = 'Screens & Cinematics', W1 = 'World 1 · Aurel', W2 = 'World 2 · The Wake', W3 = 'World 3 · Umbra';

// The 25 pieces of Heliobane, with the titles, groups and order of the X68000 page
// (X68K_TRACKS in x68k/opm-player.js): [file stem, group, title, channels in the PC module, BPM, key].
const HELIOBANE = [
  ['title', SCREENS, 'Title Screen', 10, 156, 'D minor to E minor'],
  ['intro', SCREENS, 'Opening Cinematic', 12, 156, 'D minor'],
  ['shop', SCREENS, "Old Mott's Magpie", 7, 120, 'F blues, swung 16ths'],
  ['clear', SCREENS, 'Stage Clear', 10, 150, 'D major'],
  ['gameover', SCREENS, 'Game Over', 7, 150, 'D minor'],
  ['ending', SCREENS, 'World 1 Ending', 10, 120, 'D major'],
  ['ending_final', SCREENS, 'Final Ending', 12, 105, 'D minor to D major'],
  ['stage1', W1, 'Stage 1 · Tharsis Belt', 9, 168, 'E minor to F# minor'],
  ['stage2', W1, 'Stage 2 · Verdigris', 10, 165, 'B minor to C# minor'],
  ['stage3', W1, 'Stage 3 · The Hollow Fleet', 10, 170, 'D minor'],
  ['stage4', W1, 'Stage 4 · Cinder Crown', 9, 175, 'E minor'],
  ['stage5', W1, "Stage 5 · Aurel's Corona", 11, 180, 'B minor'],
  ['boss', W1, 'World 1 Herald', 10, 176, 'C minor to C# minor'],
  ['stage6', W2, 'Stage 6 · Ashfall Drift', 11, 175, 'F minor to E minor'],
  ['stage7', W2, "Stage 7 · Halvard's Rings", 11, 164, 'F# minor to G# minor'],
  ['stage8', W2, 'Stage 8 · The Stormglass', 12, 168, 'G minor'],
  ['stage9', W2, 'Stage 9 · Cold Harbour', 12, 160, 'Eb minor to E minor'],
  ['stage10', W2, 'Stage 10 · The Heliopause', 11, 188, 'C# minor to D# minor'],
  ['boss_w2', W2, 'World 2 Herald', 12, 176, 'A minor to Bb minor'],
  ['stage11', W3, 'Stage 11 · Dead Light', 13, 158, 'F minor'],
  ['stage12', W3, 'Stage 12 · The Vein', 12, 160, 'C# minor to D minor'],
  ['stage13', W3, 'Stage 13 · Ossuary of Stars', 12, 166, 'A minor to Bb minor'],
  ['stage14', W3, 'Stage 14 · Choirnest', 12, 172, 'D Phrygian dominant to Eb'],
  ['stage15', W3, 'Stage 15 · The First Mouth', 13, 176, 'D minor to Eb minor'],
  ['boss_w3', W3, 'World 3 Herald', 13, 178, 'G minor to G# minor'],
];

const OPENING = 'Title & Prologue', PLACES = 'Places', BOSSES = 'Bosses', ENDINGS = 'Ending & Credits';

const FARSTRAND = [
  ['title', OPENING, 'Far Strand', 13, 90, 'D minor'],
  ['prologue', OPENING, 'Prologue', 17, 100, 'D minor'],
  ['prologue_fall', OPENING, 'Prologue: the fall', 17, 150, 'D minor'],
  ['prologue_halm', OPENING, 'Prologue: Halm', 17, 100, 'E minor'],
  ['halm', PLACES, 'Halm', 15, 100, 'E minor'],
  ['arbour', PLACES, 'The Arbour', 14, 84, 'E minor, 3/4'],
  ['heart', PLACES, 'The Grove Heart', 13, 96, 'B minor'],
  ['knot', PLACES, 'The Knot', 18, 92, 'A minor / Dorian'],
  ['strand', PLACES, 'The Strand', 14, 140, 'D minor'],
  ['mott', PLACES, "Mott's Stall", 13, 100, 'F blues, swung 16ths'],
  ['verrin', PLACES, 'Verrin', 18, 90, 'F# minor'],
  ['bell', PLACES, 'The Hollow Bell', 13, 60, 'F# minor'],
  ['benchmark', PLACES, 'The Benchmark', 15, 80, 'D minor'],
  ['rim', PLACES, 'The Rim', 17, 64, 'A minor'],
  ['carcanet', PLACES, 'Carcanet', 17, 105, 'C minor'],
  ['aft', PLACES, 'Aft', 11, 60, 'E minor'],
  ['sunder', PLACES, 'Sunder', 17, 120, 'B minor'],
  ['ninth_light', PLACES, 'Ninth Light', 22, 96, 'D minor'],
  ['taproot', PLACES, 'The Taproot', 18, 130, 'D minor / Phrygian'],
  ['marrow', PLACES, 'The Marrow', 15, 70, 'A'],
  ['boss', BOSSES, 'Herald', 13, 160, 'E minor'],
  ['undertow', BOSSES, 'The Undertow', 14, 150, 'F# minor'],
  ['boss_kell', BOSSES, 'Kell, a dirge', 20, 100, 'D Phrygian'],
  ['boss_kell_fall', BOSSES, 'Kell, Falling', 18, 176, 'D Phrygian'],
  ['boss_hesper_yes', BOSSES, 'Hesper, Turned', 17, 150, 'D Dorian'],
  ['ending', ENDINGS, 'Ending', 18, 80, 'D minor to D major'],
  ['credits', ENDINGS, 'Credits', 17, 80, 'D minor to D major'],
];

const pc = ([stem, group, title, channels, bpm, key]) =>
  ({ file: `${stem}.it`, title, note: `${channels} channels · ${bpm} BPM · ${key}`, group });
const amiga = (channels) => ([stem, group, title, , bpm]) =>
  ({ file: `${stem}.mod`, title, note: `${channels} channels · ${bpm} BPM`, group });

export const HELIOBANE_PC = HELIOBANE.map(pc);
export const HELIOBANE_AMIGA = HELIOBANE.map(amiga(4));
export const FARSTRAND_PC = FARSTRAND.map(pc);
// Six pieces, too few to group. Their notes are on three of the format's four channels.
export const FARSTRAND_AMIGA = ['title', 'halm', 'arbour', 'heart', 'aft', 'boss']
  .map((stem) => amiga(3)(FARSTRAND.find((t) => t[0] === stem)))
  .map(({ group: _group, ...track }) => track);
