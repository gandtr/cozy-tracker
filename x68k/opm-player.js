/**
 * X68000 FM showcase: a playlist player for HBO1 songs (Sharp X68000, Yamaha YM2151 "OPM").
 *
 * Nothing is recorded. The game's player core (engines/x68k/hbo.c) and ymfm's YM2151 at 4 MHz are
 * compiled to WebAssembly (player/vendor/ymfm/hbo-ym2151.wasm) and run in an AudioWorklet
 * (hbo-worklet.js), which also reports each channel's note, pan and level for the mixer.
 *
 * A page mounts it with this module's mountX68kShowcase:
 *   mountX68kShowcase(document.querySelector('#showcase'), { base: 'demos/x68k/', keyboard: true });
 *
 * opts.tracks replaces the built-in playlist: [{ file, title, note, group, ch, dur, loop }].
 * opts.keyboard: Space plays and pauses, Left and Right change track, 1 to 8 mute a channel.
 * opts.onPlay(track) runs whenever a track starts.
 *
 * On a phone the music keeps playing with the page in the background or the screen locked, and
 * the lock screen shows the track with play, pause, previous and next (player/background-audio.js);
 * opts.background: false turns that off.
 *
 * No autostart: audio begins only on an explicit user click.
 */
import { createBackgroundAudio } from '../player/background-audio.js';
import { gainFromPos, VOLUME_DEFAULT_POS } from '../player/volume-taper.js';

const WASM_URL = new URL('../player/vendor/ymfm/hbo-ym2151.wasm', import.meta.url);
const WORKLET_URL = new URL('./hbo-worklet.js', import.meta.url);

// ch: FM channels the song uses; patches: FM patches in the file; kb: file size (KiB);
// dur: one pass in seconds; loop: the song goes back to its loop point when it reaches the end.
export const X68K_TRACKS = [
  // Screens and cinematics use 7 or 8 FM channels: no sound effects play over them.
  { file: 'song_title.hbo',        group: 'Screens & Cinematics', title: 'Title Screen',              note: '8-ch hero theme · brass, pulse lead & wide stereo arp',       ch: 8, patches: 11, kb: 46.0, dur: 86.8,  loop: true  },
  { file: 'introsong.hbo',         group: 'Screens & Cinematics', title: 'Opening Cinematic',         note: '8-ch prelude · Solmarch Yards & the fall of Aurel',           ch: 8, patches: 14, kb: 25.7, dur: 71.3,  loop: true  },
  { file: 'song_shop.hbo',         group: 'Screens & Cinematics', title: "Old Mott's Magpie",         note: '7-ch salvage counter · warm bass & brass shuffle',            ch: 7, patches: 10, kb: 18.4, dur: 79.6,  loop: true  },
  { file: 'song_clear.hbo',        group: 'Screens & Cinematics', title: 'Stage Clear',               note: '7-ch victory fanfare · one-shot jingle',                      ch: 7, patches: 11, kb: 3.0,  dur: 6.4,   loop: false },
  { file: 'song_gameover.hbo',     group: 'Screens & Cinematics', title: 'Game Over',                 note: '7-ch requiem · one-shot jingle',                              ch: 7, patches: 7,  kb: 2.0,  dur: 5.9,   loop: false },
  { file: 'song_ending.hbo',       group: 'Screens & Cinematics', title: 'World 1 Ending',            note: '7-ch Aurel epilogue · bell shimmer & choir pad',              ch: 7, patches: 13, kb: 32.8, dur: 87.6,  loop: true  },
  { file: 'song_ending_final.hbo', group: 'Screens & Cinematics', title: 'Final Ending',              note: '8-ch Sun-Killer finale · full resolution',                    ch: 8, patches: 10, kb: 11.4, dur: 87.1,  loop: false },

  // Stage songs use 6 FM channels: the game keeps channels 7 and 8 for its sound effects.
  { file: 'song_stage1.hbo',       group: 'World 1 · Aurel',      title: 'Stage 1 · Tharsis Belt',    note: '6-ch launch sortie · driving octave bass & bright lead',      ch: 6, patches: 10, kb: 44.7, dur: 102.7, loop: true  },
  { file: 'song_stage2.hbo',       group: 'World 1 · Aurel',      title: 'Stage 2 · Verdigris',       note: '6-ch glass debris field · crisp pluck & stereo counterline',  ch: 6, patches: 9,  kb: 34.8, dur: 98.6,  loop: true  },
  { file: 'song_stage3.hbo',       group: 'World 1 · Aurel',      title: 'Stage 3 · The Hollow Fleet',note: '6-ch dead armada · heavy bassline & FM brass stabs',          ch: 6, patches: 11, kb: 50.8, dur: 100.9, loop: true  },
  { file: 'song_stage4.hbo',       group: 'World 1 · Aurel',      title: 'Stage 4 · Cinder Crown',    note: '6-ch solar forge · metallic anvil intro & industrial drive',  ch: 6, patches: 10, kb: 42.1, dur: 99.1,  loop: true  },
  { file: 'song_stage5.hbo',       group: 'World 1 · Aurel',      title: "Stage 5 · Aurel's Corona",  note: '6-ch star dive · relentless pulse lead & tight FM kit',       ch: 6, patches: 11, kb: 44.1, dur: 95.6,  loop: true  },
  { file: 'song_boss.hbo',         group: 'World 1 · Aurel',      title: 'World 1 Herald',            note: '6-ch boss theme · urgent ostinato & piercing lead',           ch: 6, patches: 11, kb: 45.0, dur: 86.5,  loop: true  },

  { file: 'song_stage6.hbo',       group: 'World 2 · The Wake',   title: 'Stage 6 · Ashfall Drift',   note: '6-ch darkening rim · tense pulse & sparse drift',             ch: 6, patches: 11, kb: 48.1, dur: 82.6,  loop: true  },
  { file: 'song_stage7.hbo',       group: 'World 2 · The Wake',   title: "Stage 7 · Halvard's Rings", note: '6-ch ice ring gauntlet · crystalline chime & fast arps',      ch: 6, patches: 9,  kb: 30.6, dur: 88.5,  loop: true  },
  { file: 'song_stage8.hbo',       group: 'World 2 · The Wake',   title: 'Stage 8 · The Stormglass',  note: '6-ch lightning squall · surging bass & high-tension chorus',  ch: 6, patches: 12, kb: 26.7, dur: 74.1,  loop: true  },
  { file: 'song_stage9.hbo',       group: 'World 2 · The Wake',   title: 'Stage 9 · Cold Harbour',    note: '6-ch frozen shipyard · hull clanks, steam & brooding hook',   ch: 6, patches: 15, kb: 28.6, dur: 90.0,  loop: true  },
  { file: 'song_stage10.hbo',      group: 'World 2 · The Wake',   title: 'Stage 10 · The Heliopause', note: '6-ch boundary run · wide arpeggios into deep space',          ch: 6, patches: 9,  kb: 46.3, dur: 71.6,  loop: true  },
  { file: 'song_boss_w2.hbo',      group: 'World 2 · The Wake',   title: 'World 2 Herald',            note: '6-ch boss theme · cold steel assault & double-time groove',   ch: 6, patches: 12, kb: 46.1, dur: 86.5,  loop: true  },

  { file: 'song_stage11.hbo',      group: 'World 3 · Umbra',      title: 'Stage 11 · Dead Light',     note: '6-ch void entry · solemn FM choir chords & deep sub',         ch: 6, patches: 14, kb: 31.8, dur: 103.6, loop: true  },
  { file: 'song_stage12.hbo',      group: 'World 3 · Umbra',      title: 'Stage 12 · The Vein',       note: '6-ch pulsing walls · brisk choral stabs & syncopated kit',    ch: 6, patches: 15, kb: 36.9, dur: 90.0,  loop: true  },
  { file: 'song_stage13.hbo',      group: 'World 3 · Umbra',      title: 'Stage 13 · Ossuary of Stars', note: '6-ch split corridor · eerie bells & shadowed drive',        ch: 6, patches: 12, kb: 33.3, dur: 87.0,  loop: true  },
  { file: 'song_stage14.hbo',      group: 'World 3 · Umbra',      title: 'Stage 14 · Choirnest',      note: '6-ch hive sanctum · recessed ritual drums & dark choir',      ch: 6, patches: 12, kb: 36.8, dur: 84.1,  loop: true  },
  { file: 'song_stage15.hbo',      group: 'World 3 · Umbra',      title: 'Stage 15 · The First Mouth',note: '6-ch final approach · full-bore climax & choir crescendo',    ch: 6, patches: 16, kb: 36.5, dur: 81.2,  loop: true  },
  { file: 'song_boss_w3.hbo',      group: 'World 3 · Umbra',      title: 'World 3 Herald',            note: '6-ch final boss · relentless YM2151 showdown',                ch: 6, patches: 13, kb: 35.3, dur: 86.6,  loop: true  },
];

// The worklet reports a channel's key code as a semitone count from the chip's lowest key (C#).
// Named in tracker octaves, where A5 is 440 Hz.
const NOTE_NAMES = ['C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B', 'C'];
export function formatOpmNote(n) {
  if (n == null || n < 0) return '---';
  const name = NOTE_NAMES[n % 12];
  const oct = Math.floor(n / 12) + 1 + (n % 12 === 11 ? 1 : 0);
  return `${name}${oct}`;
}
// The YM2151's key codes are tuned for a 3.58 MHz clock. The X68000 runs the chip at 4 MHz, where
// every key sounds 1.92 semitones higher, so the songs are written two key codes low: the note
// that sounds is two semitones above the key code.
export const CLOCK_SEMITONES = 2;
export const soundingNote = (n) => (n == null || n < 0 ? '---' : formatOpmNote(n + CLOCK_SEMITONES));

export class OpmPlayer {
  constructor() {
    this.context = new AudioContext();
    this.gain = this.context.createGain();
    this.analyser = this.context.createAnalyser();
    this.analyser.fftSize = 2048;
    this.analyser.smoothingTimeConstant = 0.82;
    // The analyser taps the engine before the volume, so the visualizer shows a quiet or muted song too.
    this.gain.connect(this.context.destination);
    this.processNode = null;
    this.handlers = new Map();
    this.readyPromise = this._init();
  }

  async _init() {
    const resp = await fetch(WASM_URL);
    if (!resp.ok) throw new Error(`could not fetch the YM2151 engine (HTTP ${resp.status})`);
    const wasm = await resp.arrayBuffer();
    await this.context.audioWorklet.addModule(WORKLET_URL);
    this.processNode = new AudioWorkletNode(this.context, 'hbo-ym2151-processor', {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      processorOptions: { wasm },
    });
    this.processNode.port.onmessage = (e) => this._emit(e.data.cmd === 'err' ? 'error' : e.data.cmd, e.data);
    this.processNode.connect(this.gain);
    this.processNode.connect(this.analyser);
  }

  on(event, fn) {
    if (!this.handlers.has(event)) this.handlers.set(event, []);
    this.handlers.get(event).push(fn);
  }

  _emit(event, payload) {
    for (const fn of this.handlers.get(event) || []) fn(payload);
  }

  post(cmd, val) {
    this.processNode?.port.postMessage({ cmd, val });
  }

  async load(hboBytes, { loopMode = 'loop' } = {}) {
    await this.readyPromise;
    if (this.context.state === 'suspended') await this.context.resume();
    this.post('load', { hbo: hboBytes, loopMode });
  }

  setMuteMask(mask) { this.post('mute', { mask: mask & 0xFF }); }
  setLoopMode(loopMode) { this.post('loop', { loopMode }); }
  pause() { this.post('pause'); }
  unpause() { this.post('unpause'); }
  stop() { this.post('stop'); }
  setGain(g) { this.gain.gain.value = g; }

  async dispose() {
    this.stop();
    this.processNode?.disconnect();
    this.gain.disconnect();
    this.analyser.disconnect();
    if (this.context.state !== 'closed') await this.context.close();
  }
}

// Sizes in rem, nothing under .75rem (12 px); every text colour reaches 7:1 on the surfaces here.
// The transport and speaker glyphs, drawn: as text (⏮ ⏸ 🔊) a phone shows its colour emoji for them.
const icon = (d) => `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="${d}"/></svg>`;
const SPEAKER = 'M1.5 6v4H4l4 3.5v-11L4 6z';
const ICONS = {
  play: icon('M4.5 2.5v11l9-5.5z'), pause: icon('M4 3h3v10H4zM9 3h3v10H9z'), stop: icon('M4 4h8v8H4z'),
  prev: icon('M3 3h2v4.5L13 3v10L5 8.5V13H3z'), next: icon('M13 3h-2v4.5L3 3v10l8-4.5V13h2z'),
  mute: icon(`${SPEAKER}M10 6.2 11.2 5 12.8 6.6 14.4 5l1.2 1.2L14 7.8l1.6 1.6-1.2 1.2L12.8 9l-1.6 1.6L10 9.4l1.6-1.6z`),
  low: icon(`${SPEAKER}M9.5 5.5a3 3 0 0 1 0 5z`),
  loud: icon(`${SPEAKER}M9.5 5.5a3 3 0 0 1 0 5zM10.5 2.5a6 6 0 0 1 0 11v-1.6a4.5 4.5 0 0 0 0-7.8z`),
};

const CSS = `
.opm { background:var(--panel,#14171f); border:1px solid var(--line,#2a3040); border-radius:14px; overflow:hidden;
  font:15px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif; color:var(--text,#e6e9ef); }
.opm .mono { font-family:var(--font-mono,ui-monospace,"SF Mono",Menlo,monospace); }
.opm button { font-family:inherit; }
.opm button:focus-visible, .opm input:focus-visible, .opm .opm-track:focus-visible {
  outline:2px solid var(--cyan,#4fc1ff); outline-offset:2px; border-radius:3px; }
.opm canvas.opm-viz { display:block; width:100%; height:170px; background:#0a0c10; cursor:pointer; }
.opm .opm-vizbar { display:flex; align-items:center; gap:.4rem; flex-wrap:wrap; padding:.45rem .9rem; border-top:1px solid var(--line,#2a3040); }
.opm .opm-vlabel { color:var(--dim,#b7bfd0); font-size:.75rem; margin-right:.3rem; }
.opm .opm-vmode { font:600 .75rem/1 var(--font-mono,ui-monospace,"SF Mono",Menlo,monospace); letter-spacing:.02em; color:var(--dim,#b7bfd0);
  background:var(--panel2,#1b1f2b); border:1px solid var(--ctl-line,#6b7490); border-radius:6px; min-height:32px; padding:.3rem .7rem; cursor:pointer; }
.opm .opm-vmode:hover { color:var(--text,#e6e9ef); border-color:var(--cyan,#4fc1ff); }
.opm .opm-vmode.on, .opm .opm-vmode.on:hover { color:#0b0d12; background:var(--cyan,#4fc1ff); border-color:var(--cyan,#4fc1ff); }
.opm .opm-chip { margin-left:auto; color:var(--dim,#b7bfd0); font-size:.75rem; }

.opm .opm-mixer { padding:.7rem .9rem .8rem; border-top:1px solid var(--line,#2a3040); }
.opm .opm-mixhead { display:flex; align-items:center; gap:.6rem; margin-bottom:.55rem; min-height:1.7rem; }
.opm .opm-mixhint { color:var(--dim,#b7bfd0); font-size:.8rem; }
.opm .opm-unmute { margin-left:auto; flex-shrink:0; font:600 .75rem/1 var(--font-mono,ui-monospace,"SF Mono",Menlo,monospace); cursor:pointer; white-space:nowrap;
  color:var(--text,#e6e9ef); background:var(--panel2,#1b1f2b); border:1px solid var(--ctl-line,#6b7490); border-radius:6px; min-height:32px; padding:.35rem .7rem; }
.opm .opm-unmute:hover { border-color:var(--cyan,#4fc1ff); color:var(--cyan,#4fc1ff); }
.opm .opm-chs { display:grid; grid-template-columns:repeat(8, minmax(0, 1fr)); gap:.4rem; }
.opm .opm-ch { display:flex; flex-direction:column; align-items:center; gap:.25rem; padding:.4rem .25rem; border-radius:8px; min-width:0;
  background:var(--panel2,#1b1f2b); border:1px solid var(--ctl-line,#6b7490); color:var(--text,#e6e9ef); cursor:pointer; }
.opm .opm-ch:hover { border-color:var(--cyan,#4fc1ff); }
.opm .opm-ch.muted { border-color:var(--magenta,#ff6cc7); }
.opm .opm-ch.unused { border-style:dashed; cursor:default; }
.opm .opm-ch.unused:hover { border-color:var(--ctl-line,#6b7490); }
.opm .opm-ch-top { width:100%; display:flex; justify-content:space-between; padding:0 .2rem; font-size:.75rem; font-weight:600; }
.opm .opm-ch-id { color:var(--dim,#b7bfd0); }
.opm .opm-ch-pan { color:var(--gold,#e0a458); }
.opm .opm-ch-bar { width:14px; height:42px; border-radius:4px; background:#0a0c10; border:1px solid var(--ctl-line,#6b7490);
  display:flex; align-items:flex-end; overflow:hidden; }
.opm .opm-ch-bar i { display:block; width:100%; height:0; background:var(--cyan,#4fc1ff); }
.opm .opm-ch-note { font-size:.8rem; font-weight:600; }
.opm .opm-ch.muted .opm-ch-note { color:var(--magenta,#ff6cc7); }
.opm .opm-ch-alg { font-size:.75rem; color:var(--dim,#b7bfd0); }

.opm .opm-now { padding:.75rem 1rem .2rem; border-top:1px solid var(--line,#2a3040); display:flex; align-items:flex-start; gap:.8rem; }
.opm .opm-nowmain { min-width:0; }
.opm .opm-title { font-size:1.08rem; font-weight:700; }
.opm .opm-sub { color:var(--dim,#b7bfd0); font-size:.8rem; }
.opm .opm-right { margin-left:auto; text-align:right; flex-shrink:0; }
.opm .opm-time { color:var(--dim,#b7bfd0); font-size:.84rem; }
.opm .opm-loops { color:var(--green,#7ee787); font-size:.75rem; }

.opm .opm-controls { display:flex; gap:.5rem; align-items:center; flex-wrap:wrap; padding:.5rem 1rem .9rem; }
.opm .opm-btn { flex-shrink:0; width:40px; height:40px; border-radius:50%; border:1px solid var(--ctl-line,#6b7490);
  background:var(--panel2,#1b1f2b); color:var(--text,#e6e9ef); font-size:.95rem; padding:0; cursor:pointer; }
.opm .opm-btn:hover { border-color:var(--cyan,#4fc1ff); color:var(--cyan,#4fc1ff); }
.opm .opm-btn:focus-visible { border-radius:50%; }
.opm .opm-btn.main { width:52px; height:52px; font-size:1.2rem; border:1px solid var(--cyan,#4fc1ff); color:#0b0d12;
  background:var(--cyan,#4fc1ff); }
.opm .opm-btn.main:hover { color:#0b0d12; background:var(--cyan-hover,#7dd1ff); border-color:var(--cyan-hover,#7dd1ff); }
.opm button:active { transform:translateY(1px); }
.opm svg { display:block; width:1em; height:1em; margin:auto; fill:currentColor; }
.opm .opm-loop { font:600 .75rem/1 var(--font-mono,ui-monospace,"SF Mono",Menlo,monospace); letter-spacing:.02em; min-height:36px; padding:.55rem .9rem; border-radius:999px; cursor:pointer;
  border:1px solid var(--ctl-line,#6b7490); background:var(--panel2,#1b1f2b); color:var(--text,#e6e9ef); white-space:nowrap; }
.opm .opm-loop.on { border-color:var(--green,#7ee787); color:var(--green,#7ee787); }
.opm .opm-volwrap { display:inline-flex; align-items:center; gap:.4rem; padding:0 .8rem 0 .25rem; border-radius:999px;
  background:var(--panel2,#1b1f2b); border:1px solid var(--ctl-line,#6b7490); }
.opm .opm-mute { background:none; border:none; color:var(--text,#e6e9ef); font-size:1.1rem; line-height:1; padding:0; cursor:pointer; width:34px; height:34px; }
.opm .opm-mute:hover { color:var(--cyan,#4fc1ff); }
.opm .opm-vol { width:84px; accent-color:var(--cyan,#4fc1ff); cursor:pointer; margin:0; }

.opm .opm-list { border-top:1px solid var(--line,#2a3040); }
.opm .opm-listhead { padding:.6rem 1rem; color:var(--dim,#b7bfd0); font-size:.85rem; }
.opm .opm-group { padding:.7rem 1rem .25rem; color:var(--gold,#e0a458); font:600 .75rem/1 var(--font-mono,ui-monospace,"SF Mono",Menlo,monospace);
  letter-spacing:.1em; text-transform:uppercase; border-top:1px solid var(--line,#2a3040); }
.opm .opm-track { display:flex; align-items:center; gap:.9rem; padding:.55rem 1rem; cursor:pointer; }
.opm .opm-track:hover, .opm .opm-track:focus-visible, .opm .opm-track.current { background:var(--panel2,#1b1f2b); }
.opm .opm-track:focus-visible { outline-offset:-2px; }
.opm .opm-track .idx { color:var(--dim,#b7bfd0); font-size:.8rem; width:1.6em; text-align:right; flex-shrink:0; }
.opm .opm-tmeta { min-width:0; }
.opm .opm-track .t { display:block; font-weight:600; font-size:.92rem; }
.opm .opm-track .n { display:block; color:var(--dim,#b7bfd0); font-size:.8rem; }
.opm .opm-track .dur { margin-left:auto; flex-shrink:0; color:var(--dim,#b7bfd0); font-size:.8rem; white-space:nowrap; }
.opm .opm-eq { display:none; gap:2px; align-items:flex-end; height:13px; width:1.6em; justify-content:flex-end; flex-shrink:0; }
.opm .opm-track.playing .opm-eq { display:flex; }
.opm .opm-track.playing .idx { display:none; }
.opm .opm-eq i { width:3px; height:60%; background:var(--green,#7ee787); animation:opmeq .9s ease-in-out infinite; }
.opm .opm-eq i:nth-child(2) { animation-delay:.25s; height:100%; }
.opm .opm-eq i:nth-child(3) { animation-delay:.5s; }
.opm .opm-track.paused .opm-eq i { animation-play-state:paused; }
@keyframes opmeq { 0%,100% { transform:scaleY(.3);} 50% { transform:scaleY(1);} }
@media (max-width: 720px) {
  .opm .opm-chs { grid-template-columns:repeat(4, minmax(0, 1fr)); }
  .opm .opm-chip { display:none; }
}
@media (pointer: coarse) {
  .opm .opm-vmode, .opm .opm-unmute, .opm .opm-loop, .opm .opm-mute { min-height:40px; }
  .opm .opm-btn { width:44px; height:44px; }
  .opm .opm-vol { height:40px; }
}
@media (prefers-reduced-motion: reduce) {
  .opm .opm-eq i { animation:none; }
}
`;

export function mountX68kShowcase(container, opts = {}) {
  const base = opts.base ?? '../demos/x68k/';
  const tracks = Array.isArray(opts.tracks) && opts.tracks.length ? opts.tracks : X68K_TRACKS;
  const cache = new Map();
  if (!document.getElementById('opm-css')) {
    const st = document.createElement('style');
    st.id = 'opm-css';
    st.textContent = CSS;
    document.head.appendChild(st);
  }

  const totalKb = Math.round(tracks.reduce((sum, t) => sum + (t.kb || 0), 0));
  const idleSub = `${tracks.length} tracks${totalKb ? ` · ${totalKb} KB of song data` : ''} · generated as you listen`;
  const IDLE_CHIP = 'YM2151 · 4 MHz';

  container.innerHTML = `
    <div class="opm">
      <canvas class="opm-viz" title="click to cycle visualizer" aria-hidden="true"></canvas>
      <div class="opm-vizbar" role="group" aria-label="visualizer">
        <span class="opm-vlabel" aria-hidden="true">viz</span>
        <button type="button" class="opm-vmode on" data-m="wave" aria-pressed="true"><span aria-hidden="true">~</span> wave</button>
        <button type="button" class="opm-vmode" data-m="bars" aria-pressed="false"><span aria-hidden="true">||</span> bars</button>
        <button type="button" class="opm-vmode" data-m="rings" aria-pressed="false"><span aria-hidden="true">◎</span> rings</button>
        <span class="opm-chip mono">${IDLE_CHIP}</span>
      </div>
      <div class="opm-mixer" role="group" aria-label="YM2151 FM channels">
        <div class="opm-mixhead">
          <span class="opm-mixhint">Click a channel to mute it, Shift-click to hear it alone.${opts.keyboard ? ' Keys 1 to 8 mute too.' : ''}</span>
          <button type="button" class="opm-unmute" hidden>unmute all</button>
        </div>
        <div class="opm-chs">
          ${Array.from({ length: 8 }, (_, c) => `
            <button type="button" class="opm-ch" data-ch="${c}" aria-pressed="false" aria-label="mute channel ${c + 1}">
              <span class="opm-ch-top mono"><span class="opm-ch-id">CH${c + 1}</span><span class="opm-ch-pan" data-pan>C</span></span>
              <span class="opm-ch-bar"><i></i></span>
              <span class="opm-ch-note mono" data-note>---</span>
              <span class="opm-ch-alg mono" data-alg>ALG0</span>
            </button>`).join('')}
        </div>
      </div>
      <div class="opm-now">
        <div class="opm-nowmain">
          <div class="opm-title" aria-live="polite">Choose a track</div>
          <div class="opm-sub">${idleSub}</div>
        </div>
        <div class="opm-right">
          <div class="opm-time mono">--:-- / --:--</div>
          <div class="opm-loops mono" hidden></div>
        </div>
      </div>
      <div class="opm-controls">
        <button type="button" class="opm-btn opm-prev" title="previous" aria-label="previous track">${ICONS.prev}</button>
        <button type="button" class="opm-btn main opm-play" title="play/pause" aria-label="play">${ICONS.play}</button>
        <button type="button" class="opm-btn opm-stop" title="stop" aria-label="stop">${ICONS.stop}</button>
        <button type="button" class="opm-btn opm-next" title="next" aria-label="next track">${ICONS.next}</button>
        <button type="button" class="opm-loop on" aria-pressed="true" title="on: a looping track plays until you change it. off: it plays once, then the next track starts">loop track</button>
        <div class="opm-volwrap">
          <button type="button" class="opm-mute" title="mute or unmute" aria-label="mute or unmute">${ICONS.loud}</button>
          <input class="opm-vol" type="range" min="0" max="1" step="0.01" value="${VOLUME_DEFAULT_POS}" aria-label="volume">
        </div>
      </div>
      <div class="opm-list">
        <div class="opm-listhead">soundtrack · ${tracks.length} tracks</div>
        <div class="opm-rows"></div>
      </div>
    </div>`;

  const q = (sel) => container.querySelector(sel);
  const rowsEl = q('.opm-rows');
  const titleEl = q('.opm-title'), subEl = q('.opm-sub'), timeEl = q('.opm-time'), loopsEl = q('.opm-loops');
  const playBtn = q('.opm-play'), loopBtn = q('.opm-loop'), unmuteBtn = q('.opm-unmute'), chipEl = q('.opm-chip');
  // Each channel strip's parts, looked up once: they are written about 30 times a second.
  const chEls = Array.from(container.querySelectorAll('.opm-ch')).map((el) => ({
    el, bar: el.querySelector('.opm-ch-bar i'), note: el.querySelector('[data-note]'),
    pan: el.querySelector('[data-pan]'), alg: el.querySelector('[data-alg]'),
  }));
  // Writes text only when it changes.
  const setText = (el, text) => { if (el && el.textContent !== text) el.textContent = text; };

  const fmt = (s) => (!Number.isFinite(s) || s < 0)
    ? '--:--'
    : `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

  const trackRows = [];
  tracks.forEach((t, i) => {
    if (t.group && (i === 0 || t.group !== tracks[i - 1].group)) {
      const heading = document.createElement('div');
      heading.className = 'opm-group';
      heading.textContent = t.group;
      rowsEl.appendChild(heading);
    }
    const row = document.createElement('div');
    row.className = 'opm-track';
    row.tabIndex = 0;
    row.setAttribute('role', 'button');
    row.setAttribute('aria-label', `play ${t.title}`);
    row.innerHTML = `<span class="idx mono">${i + 1}</span>
      <span class="opm-eq" aria-hidden="true"><i></i><i></i><i></i></span>
      <span class="opm-tmeta"><span class="t">${t.title}</span><span class="n">${t.note ?? ''}</span></span>
      <span class="dur mono">${fmt(t.dur)}${t.loop ? ' <span title="loops" aria-hidden="true">∞</span>' : ''}</span>`;
    row.addEventListener('click', () => playTrack(i));
    // The row is a button: Enter and Space play its track. The page-wide key handler
    // (opts.keyboard) skips a handled key.
    row.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) playTrack(i);
    });
    rowsEl.appendChild(row);
    trackRows.push(row);
  });

  let player = null, timeData = null, freqData = null;
  let cur = -1, state = 'stopped', pos = 0, loops = 0, activeCh = 8, muteMask = 0;
  let loopMode = 'loop', generation = 0, disposed = false, frame = null, lastMeters = 0;
  let wakeViz = () => {}, stopViz = () => {};

  // Background playback and the lock screen (player/background-audio.js).
  const bg = opts.background === false ? null : createBackgroundAudio();
  const absolute = (url) => { try { return new URL(url, document.baseURI).href; } catch { return url; } };
  const nowPlaying = (t) => ({
    title: t.title, artist: t.group ?? '', album: typeof opts.album === 'string' ? opts.album : 'Heliobane · Sharp X68000',
    artwork: opts.tracks ? [] : [{ src: absolute(new URL('../assets/logo.png', import.meta.url).href), sizes: '1024x1024', type: 'image/png' }],
  });
  // A track that plays to an end has a length for the lock screen; one that loops for ever has none.
  const ends = (t) => Boolean(t) && (!t.loop || loopMode === 'once');
  const reportPosition = () => {
    const t = tracks[cur];
    if (ends(t) && loops === 0) bg?.position(t.dur, pos); else bg?.position(NaN);
  };

  let volPos = VOLUME_DEFAULT_POS, lastNonZeroVol = VOLUME_DEFAULT_POS;
  const volInput = q('.opm-vol'), muteBtn = q('.opm-mute');
  const applyVolume = () => {
    player?.setGain(gainFromPos(volPos));
    if (volInput) {
      volInput.value = String(volPos);
      volInput.setAttribute('aria-valuetext', volPos <= 0 ? 'muted' : `${Math.round(volPos * 100)}%`);
    }
    if (muteBtn) {
      muteBtn.innerHTML = volPos <= 0 ? ICONS.mute : volPos < 0.45 ? ICONS.low : ICONS.loud;
      muteBtn.setAttribute('aria-pressed', String(volPos <= 0));
    }
  };
  const setVolume = (p) => {
    const clamped = Math.max(0, Math.min(1, Number(p)));
    if (!Number.isFinite(clamped)) return;
    volPos = clamped;
    if (volPos > 0) lastNonZeroVol = volPos;
    applyVolume();
  };
  volInput?.addEventListener('input', (e) => setVolume(e.target?.value));
  muteBtn?.addEventListener('click', () => setVolume(volPos > 0 ? 0 : lastNonZeroVol));
  applyVolume();

  // The play button says what it does next.
  const syncPlay = () => {
    playBtn.innerHTML = state === 'loading' ? '…' : state === 'playing' ? ICONS.pause : ICONS.play;
    playBtn.setAttribute('aria-label', state === 'loading' ? 'stop loading' : state === 'playing' ? 'pause' : 'play');
    wakeViz();
  };

  const updateNow = () => {
    const t = cur >= 0 ? tracks[cur] : null;
    setText(timeEl, `${fmt(state === 'stopped' ? NaN : pos)} / ${t ? fmt(t.dur) : '--:--'}`);
    const live = t && state !== 'stopped';
    loopsEl.hidden = !live;
    if (live) setText(loopsEl, !t.loop ? 'plays once' : loops > 0 ? `loop ×${loops}` : loopMode === 'once' ? 'plays once' : 'loops');
  };

  const markRows = () => {
    trackRows.forEach((row, i) => {
      row.classList.toggle('current', i === cur);
      if (i === cur) row.setAttribute('aria-current', 'true');
      else row.removeAttribute('aria-current');
      row.classList.toggle('playing', i === cur && (state === 'playing' || state === 'paused'));
      row.classList.toggle('paused', i === cur && state === 'paused');
    });
  };

  // The mixer. `d` is the worklet's report (levels, notes, pans, algorithms); without one the
  // meters fall to zero and the last notes stay until playback stops.
  const PAN_TXT = ['--', 'L', 'R', 'C'];
  const renderChannels = (d = null) => {
    unmuteBtn.hidden = muteMask === 0;
    chEls.forEach((ch, c) => {
      const muted = (muteMask & (1 << c)) !== 0;
      const unused = c >= activeCh; // a stage song leaves channels 7 and 8 to the game's sound effects
      ch.el.classList.toggle('muted', muted && !unused);
      ch.el.classList.toggle('unused', unused);
      ch.el.setAttribute('aria-pressed', String(muted && !unused));
      if (unused) ch.el.setAttribute('aria-disabled', 'true'); else ch.el.removeAttribute('aria-disabled');
      ch.el.title = unused ? `channel ${c + 1}: kept for the game's sound effects in this song` : '';
      let level = 0;
      if (unused) {
        setText(ch.note, 'SFX'); setText(ch.pan, '--'); setText(ch.alg, '----');
      } else if (d && !muted && state === 'playing') {
        level = Math.min(100, Math.round((d.levels[c] / 255) * 100));
        setText(ch.note, soundingNote(d.notes[c]));
        setText(ch.pan, PAN_TXT[d.pans[c] & 3]);
        setText(ch.alg, `ALG${d.algs[c] & 7}`);
      } else {
        if (muted) setText(ch.note, 'MUTE');
        else if (state === 'stopped' || ch.note.textContent === 'MUTE' || ch.note.textContent === 'SFX') setText(ch.note, '---');
        if (state === 'stopped' || ch.alg.textContent === '----') { setText(ch.pan, 'C'); setText(ch.alg, 'ALG0'); }
      }
      const height = `${level}%`;
      if (ch.bar.style.height !== height) ch.bar.style.height = height;
    });
  };

  const setMuteMask = (nextMask) => {
    muteMask = nextMask & 0xFF;
    player?.setMuteMask(muteMask);
    renderChannels();
  };
  chEls.forEach(({ el }, c) => {
    el.addEventListener('click', (e) => {
      if (c >= activeCh) return;
      if (e?.altKey || e?.shiftKey) {
        // Solo: mute every other channel the song uses, or unmute all if this one is already alone.
        const used = (1 << activeCh) - 1;
        const solo = used & ~(1 << c);
        setMuteMask((muteMask & used) === solo ? 0 : solo);
      } else {
        setMuteMask(muteMask ^ (1 << c));
      }
    });
  });
  unmuteBtn.addEventListener('click', () => setMuteMask(0));

  loopBtn.addEventListener('click', () => {
    loopMode = loopMode === 'loop' ? 'once' : 'loop';
    loopBtn.classList.toggle('on', loopMode === 'loop');
    loopBtn.setAttribute('aria-pressed', String(loopMode === 'loop'));
    player?.setLoopMode(loopMode);
    updateNow();
    if (state === 'playing' || state === 'paused') reportPosition();
  });

  // prefers-reduced-motion: the meters and the visualizer draw about four times a second.
  const motion = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;
  const reduced = () => Boolean(motion?.matches);
  const REDUCED_INTERVAL_MS = 250;
  const now = () => (typeof performance === 'object' ? performance.now() : Date.now());

  const failPlayback = (message) => {
    player?.stop();
    state = 'stopped';
    bg?.stopped();
    setText(titleEl, message);
    syncPlay();
    markRows();
    updateNow();
    renderChannels();
  };

  async function ensurePlayer() {
    if (player) return player.readyPromise;
    if (!window.isSecureContext || !('audioWorklet' in (window.AudioContext?.prototype ?? {}))) {
      throw new Error('this browser has no AudioWorklet here (it needs HTTPS or localhost)');
    }
    const created = new OpmPlayer();
    player = created;
    created.on('pos', (d) => {
      if (disposed || state !== 'playing' || player !== created) return;
      pos = d.pos;
      loops = d.loops;
      activeCh = d.channels;
      updateNow();
      // The meters are skipped while nobody can see them, and slowed for reduced motion.
      if (document.visibilityState === 'hidden') return;
      const t = now();
      if (reduced() && t - lastMeters < REDUCED_INTERVAL_MS) return;
      lastMeters = t;
      renderChannels(d);
      setText(chipEl, `${IDLE_CHIP} · ${d.channels} ch · ${(4000000 / (1024 * (256 - d.nb))).toFixed(1)} Hz tick`);
    });
    created.on('ended', () => {
      if (disposed || state !== 'playing' || player !== created) return;
      playTrack((cur + 1) % tracks.length);
    });
    created.on('error', (e) => {
      if (disposed || player !== created) return;
      generation++;
      failPlayback(`Could not play ${tracks[cur]?.title ?? 'the track'}: ${e?.val || 'engine error'}`);
    });
    try {
      await created.readyPromise;
      timeData = new Float32Array(created.analyser.fftSize);
      freqData = new Uint8Array(created.analyser.frequencyBinCount);
      applyVolume();
      created.setMuteMask(muteMask);
    } catch (err) {
      if (player === created) player = null;
      created.dispose().catch(() => {});
      throw err;
    }
  }

  async function fetchHbo(file) {
    if (cache.has(file)) return cache.get(file);
    const resp = await fetch(base + file);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const bytes = new Uint8Array(await resp.arrayBuffer());
    cache.set(file, bytes);
    return bytes;
  }

  const slugOf = (t) => t.file.replace(/\.hbo$/i, '');

  async function playTrack(i) {
    if (disposed || !tracks[i]) return;
    const req = ++generation;
    const valid = () => !disposed && req === generation;
    const t = tracks[i];
    // The track that plays stops now: if the next one cannot be fetched, nothing plays on unseen.
    player?.stop();
    cur = i;
    state = 'loading';
    pos = 0;
    loops = 0;
    activeCh = t.ch ?? 8;
    // Inside the click: the silent keeper element may start, so the music survives a locked screen.
    bg?.playing();
    bg?.describe(nowPlaying(t));
    bg?.position(NaN);
    setText(titleEl, `Loading ${t.title}…`);
    setText(subEl, t.note ?? '');
    syncPlay();
    updateNow();
    markRows();
    renderChannels();
    // The address names the track, so a copied link opens the page on it.
    try { if (location.hash !== `#${slugOf(t)}`) history.replaceState(null, '', `#${slugOf(t)}`); } catch { /* no history here */ }

    try {
      await ensurePlayer();
      if (!valid()) return;
      bg?.watch(player.context);
      const bytes = await fetchHbo(t.file);
      if (!valid()) return;
      await player.load(bytes, { loopMode });
      if (!valid()) return;
      state = 'playing';
      setText(titleEl, t.title);
      setText(subEl, [t.group, t.note, t.patches ? `${t.patches} FM patches` : '', t.kb ? `${t.kb.toFixed(1)} KB` : ''].filter(Boolean).join(' · '));
      syncPlay();
      markRows();
      updateNow();
      reportPosition();
      opts.onPlay?.(t);
    } catch (err) {
      if (!valid()) return;
      failPlayback(`Could not play ${t.title}: ${err?.message ?? err}`);
    }
  }

  function togglePlay() {
    if (disposed) return;
    if (state === 'loading') { stopAll(); return; }
    if (state === 'stopped') { playTrack(cur < 0 ? 0 : cur); return; }
    if (state === 'playing') {
      player?.pause(); state = 'paused'; bg?.paused();
    } else {
      player?.unpause(); state = 'playing'; bg?.playing();
    }
    reportPosition();
    syncPlay();
    markRows();
    renderChannels();
  }

  function stopAll() {
    generation++;
    player?.stop();
    state = 'stopped';
    pos = 0;
    loops = 0;
    bg?.stopped();
    setText(chipEl, IDLE_CHIP);
    if (cur >= 0) { setText(titleEl, tracks[cur].title); setText(subEl, tracks[cur].note ?? ''); }
    syncPlay();
    updateNow();
    markRows();
    renderChannels();
  }

  const playNext = () => playTrack(((cur < 0 ? -1 : cur) + 1) % tracks.length);
  const playPrevious = () => playTrack(((cur < 0 ? 1 : cur) - 1 + tracks.length) % tracks.length);
  playBtn.addEventListener('click', togglePlay);
  q('.opm-stop').addEventListener('click', stopAll);
  q('.opm-next').addEventListener('click', playNext);
  q('.opm-prev').addEventListener('click', playPrevious);
  // The lock screen's and the headset's buttons do what the page's do.
  bg?.actions({
    play: () => { if (state === 'paused' || state === 'stopped') togglePlay(); },
    pause: () => { if (state === 'playing' || state === 'loading') togglePlay(); },
    stop: stopAll, previoustrack: playPrevious, nexttrack: playNext,
  });

  // Page keys, unless a focused control owns them: a field, a button (the playlist rows too) or
  // a link. A key a control handled is skipped.
  const OWN_KEYS = 'input, button, select, textarea, summary, a[href], [role="button"], [contenteditable]';
  const onKeydown = (e) => {
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
    const t = e.target;
    if (t?.closest ? t.closest(OWN_KEYS) : /^(input|button|select|textarea|summary|a)$/i.test(t?.tagName ?? '')) return;
    if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); playNext(); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); playPrevious(); }
    else if (e.key >= '1' && e.key <= '8') {
      const c = Number(e.key) - 1;
      if (c < activeCh) setMuteMask(muteMask ^ (1 << c));
    }
  };
  if (opts.keyboard) addEventListener('keydown', onKeydown);

  // A link that names a track (#song_title, or ?track=song_title) opens on it. It does not start.
  const wanted = (new URLSearchParams(location.search).get('track') || location.hash.replace(/^#/, '')).replace(/\.hbo$/i, '');
  const linked = wanted ? tracks.findIndex((t) => slugOf(t) === wanted) : -1;
  if (linked >= 0) {
    cur = linked;
    activeCh = tracks[linked].ch ?? 8;
    setText(titleEl, tracks[linked].title);
    setText(subEl, tracks[linked].note ?? '');
    markRows();
    updateNow();
  }
  renderChannels();

  // ---------- visualizers (as the jukebox draws them: listen/jukebox.js) ----------
  const viz = q('.opm-viz');
  const MODES = ['wave', 'bars', 'rings'];
  let mode = MODES.includes(opts.mode) ? opts.mode : 'wave';
  let ringPhase = 0;
  const barPeaks = [];
  const setMode = (m) => {
    mode = m;
    container.querySelectorAll('.opm-vmode').forEach((b) => {
      b.classList.toggle('on', b.dataset.m === m);
      b.setAttribute('aria-pressed', String(b.dataset.m === m));
    });
    wakeViz();
  };
  container.querySelectorAll('.opm-vmode').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.m)));
  viz.addEventListener('click', () => setMode(MODES[(MODES.indexOf(mode) + 1) % MODES.length]));
  setMode(mode);

  const fit = (c) => {
    const r = c.getBoundingClientRect();
    const dpr = devicePixelRatio || 1;
    if (c.width !== Math.round(r.width * dpr)) { c.width = Math.round(r.width * dpr); c.height = Math.round(r.height * dpr); }
    return { w: r.width, h: r.height, dpr };
  };
  const LINE = '#4fc1ff'; // one solid colour for every visualizer

  // The loop runs only while a track plays, the page is visible and the canvas is on screen.
  // When playback stops it draws one idle frame and ends. With prefers-reduced-motion it draws
  // about four frames a second, without trails, peak decay or spin.
  let onScreen = true, timer = null;
  const running = () => !disposed && state === 'playing' && Boolean(player?.analyser && timeData)
    && document.visibilityState !== 'hidden' && onScreen;
  const schedule = (delay = 0) => {
    if (disposed || frame !== null || timer !== null) return;
    if (delay > 0) timer = setTimeout(() => { timer = null; schedule(); }, delay);
    else frame = requestAnimationFrame(draw);
  };
  wakeViz = () => schedule();
  const io = typeof IntersectionObserver === 'function'
    ? new IntersectionObserver((entries) => { onScreen = entries[entries.length - 1].isIntersecting; wakeViz(); })
    : null;
  io?.observe(viz);
  document.addEventListener?.('visibilitychange', wakeViz);
  motion?.addEventListener?.('change', wakeViz);
  addEventListener('resize', wakeViz);
  stopViz = () => {
    if (frame !== null) cancelAnimationFrame(frame);
    if (timer !== null) clearTimeout(timer);
    frame = timer = null;
    io?.disconnect();
    document.removeEventListener?.('visibilitychange', wakeViz);
    motion?.removeEventListener?.('change', wakeViz);
    removeEventListener('resize', wakeViz);
  };

  function draw() {
    frame = null;
    if (disposed) return;
    const live = state === 'playing' && Boolean(player?.analyser && timeData);
    const calm = reduced();
    if (live) { player.analyser.getFloatTimeDomainData(timeData); player.analyser.getByteFrequencyData(freqData); }
    else { timeData?.fill(0); freqData?.fill(0); barPeaks.fill(0); }
    if (onScreen) paint(live, calm);
    if (running()) schedule(calm ? REDUCED_INTERVAL_MS : 0);
  }

  function paint(live, calm) {
    const { w, h, dpr } = fit(viz);
    const ctx = viz.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    // Trails need a stream of frames: an idle or reduced-motion frame starts from a clear canvas.
    if (mode === 'bars' || !live || calm) ctx.clearRect(0, 0, w, h);
    else { ctx.fillStyle = 'rgba(10,12,16,.28)'; ctx.fillRect(0, 0, w, h); }

    if (mode === 'wave') {
      ctx.strokeStyle = LINE;
      ctx.lineWidth = 2;
      ctx.beginPath();
      const n = timeData ? timeData.length : 2;
      for (let x = 0; x <= w; x += 2) {
        const v = timeData ? timeData[Math.floor(x / w * (n - 1))] : 0;
        const y = h / 2 - v * h * 0.42;
        x === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
      }
      ctx.stroke();
    } else if (mode === 'bars') {
      const N = 48;
      const bw = w / N;
      const bins = freqData ? Math.floor(freqData.length * 0.72) : N;
      for (let i = 0; i < N; i++) {
        let v = 0;
        if (freqData) {
          const a = Math.floor(i / N * bins), b = Math.floor((i + 1) / N * bins);
          for (let j = a; j < Math.max(b, a + 1); j++) v = Math.max(v, freqData[j]);
          v /= 255;
        }
        const bh = v * (h - 16);
        ctx.fillStyle = LINE;
        ctx.fillRect(i * bw + 1, h - bh, bw - 2, bh);
        barPeaks[i] = calm ? bh : Math.max(bh, (barPeaks[i] || 0) - 1.6);
        ctx.fillStyle = 'rgba(230,233,239,.85)';
        ctx.fillRect(i * bw + 1, h - barPeaks[i] - 3, bw - 2, 2);
      }
    } else {
      if (live && !calm) ringPhase += 0.0035;
      const cx = w / 2, cy = h / 2;
      let bass = 0;
      if (freqData) { for (let i = 0; i < 24; i++) bass += freqData[i]; bass /= 24 * 255; }
      const R = Math.min(w, h) * 0.28 + bass * 14;
      ctx.strokeStyle = LINE;
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      const STEPS = 256;
      const n = timeData ? timeData.length : 2;
      for (let i = 0; i <= STEPS; i++) {
        const th = (i / STEPS) * Math.PI * 2 + ringPhase;
        const v = timeData ? timeData[Math.floor(i / STEPS * (n - 1))] : 0;
        const rr = R + v * h * 0.3;
        i === 0 ? ctx.moveTo(cx + Math.cos(th) * rr, cy + Math.sin(th) * rr)
                : ctx.lineTo(cx + Math.cos(th) * rr, cy + Math.sin(th) * rr);
      }
      ctx.closePath();
      ctx.stroke();
    }
  }
  schedule(); // the idle frame

  async function dispose() {
    if (disposed) return;
    stopAll();
    disposed = true;
    stopViz();
    bg?.dispose();
    if (opts.keyboard) removeEventListener('keydown', onKeydown);
    await player?.dispose();
  }

  return { playTrack, togglePlay, stopAll, dispose, setVolume, setMuteMask,
    get volume() { return volPos; }, get state() { return state; }, get currentTrack() { return cur >= 0 ? tracks[cur] : null; } };
}
