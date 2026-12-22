/**
 * cozy jukebox — self-rendering playlist player component.
 * Used by the landing page (collapsed playlist) and /listen (expanded).
 *
 *   import { mountJukebox } from './listen/jukebox.js';
 *   mountJukebox(document.querySelector('#jukebox'), { base: 'demos/', collapsedPlaylist: true });
 *
 * opts.tracks replaces the built-in playlist (the site's demos, which the npm package leaves out):
 *   mountJukebox(el, { base: "music/", tracks: [{ file: "theme.it", title: "Theme", note: "title screen" }] });
 * A track's `group` puts it under that heading in the playlist (without one: its model and date).
 * When the tracks name two models or more, a bar of buttons filters the playlist by model, and next,
 * previous and the move to the next track stay inside the filter; the track that plays is left alone.
 * opts.filter: false leaves the bar out. opts.onFilter(model) runs when the filter changes, with the
 * track's whole `model` or null for all; the returned setFilter(model | null) changes it from the page.
 * opts.onPlay() runs whenever a track starts, e.g. to stop other audio on the page.
 * A track's `share` (a URL) is its share page: "copy link" on its playlist row and beside the title
 * of the chosen track puts that address on the clipboard, and "share page" opens it. A track's
 * `embed` (the address of a player page for an iframe) gives it "copy embed", which copies the
 * iframe's HTML. The built-in tracks have their s/<slug>/ pages and the embed player beside demos/.
 *
 * A `.sid` file (a C64 tune, PSID or RSID) plays through the SID engine, which is fetched when
 * the first one is chosen. A SID tune has no end: a track's `seconds` is how long the jukebox
 * plays it before it moves on (one pass of the tune); without it the tune plays until skipped.
 *
 * On a phone the music keeps playing with the page in the background or the screen locked, and
 * the lock screen shows the track with play, pause, previous and next (player/background-audio.js).
 * A track's `artwork` (an image URL) and opts.album show there; opts.background: false turns it off.
 *
 * No autostart: audio begins only on an explicit user click.
 */
import { ChiptuneJsPlayer } from '../player/vendor/chiptune3/chiptune3.js';
import { createBackgroundAudio } from '../player/background-audio.js';

// The SID engine (cRSID, about 60 kB) and the PSID reader, fetched when a SID tune is first chosen.
const sidParts = () => Promise.all([import('../player/sid-player.js'), import('../player/module-kind.js')]).then(([p, k]) => ({ SidPlayer: p.SidPlayer, sidFile: k.sidFile }));
// A SID tune, by its name or its first bytes.
const isSidTune = (buf, file) => /\.sid$/i.test(file) || (buf?.byteLength >= 4 && /^[PR]SID$/.test(String.fromCharCode(...new Uint8Array(buf, 0, 4))));

// Who composed each track and when, from the commit that added it — so the
// playlist doubles as a record of model progress. The thirty tracks of 2026-12-22 are fifteen scenes,
// one per style, each given to Claude Opus 5.6 and to Claude Sonnet 5.6: the two lists run in the same order.
const OPUS56 = { model: 'Claude Opus 5.6', date: '2026-12-22' };
const SONNET56 = { model: 'Claude Sonnet 5.6', date: '2026-12-22' };
const OPUS55_DEC17 = { model: 'Claude Opus 5.5', date: '2026-12-17' };
const ASTRA63 = { model: 'GPT-6.3 Astra', date: '2026-12-17' };
const STUDIO_DEC = { model: 'Cozy Studio · Opus 5.5', date: '2026-12-06' };
const OPUS55_DEC = { model: 'Claude Opus 5.5', date: '2026-12-06' };
const OPUS55_OCT = { model: 'Claude Opus 5.5', date: '2026-10-26' };
const OPUS55_SEP = { model: 'Claude Opus 5.5', date: '2026-09-23' };
// A SID track's `song` is the song JSON its .sid was built from: its share page and embed code
// play that, so the player shows the patterns (a .sid file has none to show).
const TRACKS = [
  { file: 'iron_lantern.it', title: 'Iron Lantern', note: 'adaptive synthwave · explore, bridge, combat & boss', ...OPUS55_DEC17 },
  { file: 'cobalt_glider.it', title: 'Cobalt Glider', note: 'chiptune · 150 BPM D major melodic hook', ...ASTRA63 },
  { file: 'midnight_ferry.it', title: 'Midnight Ferry', note: 'jazz-hop · 88 BPM swung pocket & warm chords', ...ASTRA63 },
  { file: 'folded_flotilla.it', title: 'Folded Flotilla', note: 'chiptune · G major, 132 BPM lilt & a paper-boat race', ...OPUS56 },
  { file: 'roll_call_line_312.it', title: 'Roll Call, Line 312', note: 'amiga demoscene · 4-ch E minor, 138 BPM call-and-reply brass', ...OPUS56 },
  { file: 'four_sails_at_noon.it', title: 'Four Sails at Noon', note: 'amiga game music · 4-ch G mixolydian, 12/8 windmill hemiola', ...OPUS56 },
  { file: 'hidden_line_coast.it', title: 'Hidden Line Coast', note: 'demo-style · D minor to A major, 125 BPM night flight', ...OPUS56 },
  { file: 'page_ninety.it', title: 'Page Ninety', note: 'jazz-hop · E-flat major, 82 BPM, swing over a slow dryer', ...OPUS56 },
  { file: 'salt_air_skyline.it', title: 'Salt Air Skyline', note: 'synthwave · 110 BPM coastal drive, D lifting to E major', ...OPUS56 },
  { file: 'dapple_at_handover.it', title: 'Dapple at Handover', note: 'ambient · D/F lydian, 60 BPM in three, light through leaves', ...OPUS56 },
  { file: 'wet_well.it', title: 'Wet Well', note: 'dark ambient · B Phrygian, 69 BPM, two pumps in 5/4', ...OPUS56 },
  { file: 'four_right_turns.it', title: 'Four Right Turns', note: 'jungle · E minor, 172 BPM, a new key at every corner', ...OPUS56 },
  { file: 'the_planks_give_first.it', title: 'The Planks Give First', note: 'rock-metal · D minor boss duel, 144 to 176 BPM', ...OPUS56 },
  { file: 'ten_millimetres_of_air.it', title: 'Ten Millimetres of Air', note: 'trance-techno · G minor to A minor, 142 BPM maglev race', ...OPUS56 },
  { file: 'four_bells_outbound.it', title: 'Four Bells, Outbound', note: 'orchestral · G major, 114 BPM, 3/4 harbour overture', ...OPUS56 },
  { file: 'eleven_steps_round_the_fire.it', title: 'Eleven Steps Round the Fire', note: 'world & folk · D nikriz, 11/16 kopanitsa circle dance', ...OPUS56 },
  { file: 'two_flashes_ten_seconds.it', title: 'Two Flashes, Ten Seconds', note: 'game loop · 6/8 lighthouse watch, storm on the same tune', ...OPUS56 },
  { file: 'the_tower_strikes_thirteen.sid', title: 'The Tower Strikes Thirteen', note: 'C64 SID · three-voice G minor in 10/8, a bell that strikes 13', seconds: 91.77, song: 'the_tower_strikes_thirteen.json', ...OPUS56 },
  { file: 'newsprint_regatta.it', title: 'Newsprint Regatta', note: 'chiptune · G major, 128 BPM shuffled whistle hook', ...SONNET56 },
  { file: 'ink_still_wet.it', title: 'Ink Still Wet', note: 'amiga demoscene · 4-ch A mixolydian, 135 BPM crew intro', ...SONNET56 },
  { file: 'millstream_noon.it', title: 'Millstream Noon', note: 'amiga game music · 4-ch D major, 125 BPM windmill valley', ...SONNET56 },
  { file: 'phosphor_headland.it', title: 'Phosphor Headland', note: 'demo-style · D minor, 125 BPM night-flight end part', ...SONNET56 },
  { file: 'dryer_number_seven.it', title: 'Dryer Number Seven', note: 'jazz-hop · F major, 84 BPM swung, mallet & warm tines', ...SONNET56 },
  { file: 'sodium_shoreline.it', title: 'Sodium Shoreline', note: 'synthwave · A to B major, 104 BPM coast drive at dusk', ...SONNET56 },
  { file: 'ferns_on_second_watch.it', title: 'Ferns on Second Watch', note: 'ambient · D lydian, 66 BPM, flute hands over to harp', ...SONNET56 },
  { file: 'flywheel_under_flagstones.it', title: 'Flywheel Under Flagstones', note: 'dark ambient · D phrygian, 60 BPM, a pump still turning', ...SONNET56 },
  { file: 'steam_stall_shortcut.it', title: 'Steam Stall Shortcut', note: 'jungle · E dorian, 170 BPM chopped breaks & a bike bell', ...SONNET56 },
  { file: 'chainfall_gate.it', title: 'Chainfall Gate', note: 'rock-metal · E minor, 138 to 150 BPM boss fight', ...SONNET56 },
  { file: 'rime_rail_overtake.it', title: 'Rime Rail Overtake', note: 'trance-techno · E minor to F# minor, 140 BPM maglev lift', ...SONNET56 },
  { file: 'past_the_breakwater.it', title: 'Past the Breakwater', note: 'orchestral · D major, 104 BPM, one broad harbour theme', ...SONNET56 },
  { file: 'threshing_floor_ring.it', title: 'Threshing Floor Ring', note: 'world & folk · D hijaz, a 7/8 circle dance', ...SONNET56 },
  { file: 'keeping_the_lamp.it', title: 'Keeping the Lamp', note: 'game loop · D minor, 6/8 watch that builds into a storm', ...SONNET56 },
  { file: 'escapement_stair.sid', title: 'Escapement Stair', note: 'C64 SID · three-voice D minor, 125 BPM clockwork & tower bell', seconds: 91.93, song: 'escapement_stair.json', ...SONNET56 },
  { file: 'brass_and_butter.it', title: 'Brass & Butter Sky-Port', note: 'free style · F→G shuffled sky-port town', ...STUDIO_DEC },
  { file: 'crooked_salvage_barge.it', title: 'Crooked Salvage Barge', note: 'chiptune · Fm→Gm salvage shop shuffle', ...STUDIO_DEC },
  { file: 'copper_bar_skytrain.it', title: 'Copper-Bar Skytrain', note: 'amiga demoscene · 4-ch G→A anthem', ...STUDIO_DEC },
  { file: 'clockwork_rooftops.it', title: 'Clockwork Rooftops', note: 'amiga game music · 4-ch action stage', ...STUDIO_DEC },
  { file: 'silver_zeppelin.it', title: 'Silver Zeppelin at Golden Hour', note: 'demo-style · 1990s PC demo flight', ...STUDIO_DEC },
  { file: 'tram_line_ramen.it', title: 'Tram Line Ramen Blues', note: 'jazz-hop · swung F jazz-blues', ...STUDIO_DEC },
  { file: 'viaduct_at_1am.it', title: 'Viaduct at 1 AM', note: 'synthwave · Dm→Em midnight escape', ...STUDIO_DEC },
  { file: 'sunken_nave.it', title: 'Sunken Nave', note: 'ambient · D Lydian arctic cathedral', ...STUDIO_DEC },
  { file: 'monsoon_skiff_run.it', title: 'Monsoon Skiff Run', note: 'jungle · 170 BPM chopped breaks', ...STUDIO_DEC },
  { file: 'slag_bridge_run.it', title: 'Slag Bridge Run', note: 'rock-metal · Em→F#m forge world', ...STUDIO_DEC },
  { file: 'ringskimmer.it', title: 'Ringskimmer', note: 'trance-techno · F#m→G#m solar-sail race', ...STUDIO_DEC },
  { file: 'armada_at_daybreak.it', title: 'Armada at Daybreak', note: 'orchestral · canyon citadel overture', ...STUDIO_DEC },
  { file: 'lantern_bazaar.it', title: 'Lantern Bazaar at Dusk', note: 'world & folk · 9/8 D hijaz bazaar', ...STUDIO_DEC },
  { file: 'crystal_courier.sid', title: 'Crystal Courier', note: 'C64 SID · three-voice crystal-cavern stage theme', seconds: 89.38, song: 'crystal_courier.json', ...STUDIO_DEC },
  { file: 'reactor_descent.it', title: 'Reactor Descent', note: 'dark ambient · E phrygian geothermal shaft', ...OPUS55_DEC },
  { file: 'hedgerow_reel.sid', title: 'Hedgerow Reel', note: 'C64 SID · three-voice folk reel in D', seconds: 51.07, song: 'hedgerow_reel.json', ...OPUS55_OCT },
  { file: 'peach_orchard.it', title: 'Peach Orchard', note: 'bright chip-pop · canon shimmer, pulsing stabs', ...OPUS55_SEP },
  { file: 'tide_pool_radio.it', title: 'Tide Pool Radio', note: 'D dorian drift · auto-panned arp, gliding bass', ...OPUS55_SEP },
  { file: 'crypt_lanterns.it', title: 'Crypt Lanterns', note: '12/8 dungeon gallop · gated hats, phrygian turn', ...OPUS55_SEP },
  { file: 'skyline_relay.it', title: 'Skyline Relay', note: 'G minor chase · octave bass, harmonised chorus', ...OPUS55_SEP },
];
const credit = (t) => [t.model, t.date].filter(Boolean).join(' · ');
const groupOf = (t) => t.group || credit(t); // the playlist heading a track sits under
// A model's name on its filter button: "Claude Opus 5.6" is "Opus 5.6", "Cozy Studio · Opus 5.5" is "Cozy Studio".
const modelLabel = (model) => model.replace(/^Claude /, '').split(' · ')[0];
const countOf = (n) => `${n} track${n === 1 ? '' : 's'}`;
// A track's share page (tools/share-site.js writes s/<slug>/ for each built-in track): a page with
// the player and the tags X and others read, for posting a link. A page's own tracks may name one
// as `share`; the built-in tracks have theirs beside demos/ on the site.
const siteOf = (base) => base.replace(/[^/.][^/]*\/$/, ''); // the folder demos/ sits in
const builtInShare = (base, file) => `${siteOf(base)}s/${file.replace(/\.(?:it|sid)$/i, '').replace(/_/g, '-')}/`;
// The iframe a share page shows and its oembed.json gives (tools/share.js writes the same).
const attr = (text) => String(text).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const iframeCode = (src, title) => `<iframe src="${attr(src)}" title="${attr(`Player: ${title}`)}" width="480" height="480" loading="lazy" ` +
  'sandbox="allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox" style="border:0;max-width:100%"></iframe>';
// The two copy buttons of a track: their text, their accessible name, and what is announced.
const COPY = {
  link: { text: 'copy link', label: (title) => `copy the share link of ${title}`, said: 'link copied' },
  embed: { text: 'copy embed', label: (title) => `copy the embed code of ${title}`, said: 'embed code copied' },
};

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
.jb { background:var(--panel,#14171f); border:1px solid var(--line,#2a3040); border-radius:14px; overflow:hidden;
  font:15px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif; color:var(--text,#e6e9ef); }
.jb .mono { font-family:var(--font-mono,ui-monospace,"SF Mono",Menlo,monospace); }
.jb canvas.jb-viz { display:block; width:100%; height:170px; background:#0a0c10; cursor:pointer; }
.jb .jb-vizbar { display:flex; align-items:center; gap:.4rem; padding:.45rem .9rem; border-top:1px solid var(--line,#2a3040); }
.jb .jb-vmode { font:600 .75rem/1 var(--font-mono,ui-monospace,"SF Mono",Menlo,monospace); letter-spacing:.02em; color:var(--dim,#b7bfd0);
  background:var(--panel2,#1b1f2b); border:1px solid var(--ctl-line,#6b7490); border-radius:6px; min-height:32px; padding:.3rem .7rem; cursor:pointer; }
.jb .jb-vmode:hover { color:var(--text,#e6e9ef); border-color:var(--cyan,#4fc1ff); }
.jb .jb-vmode.on, .jb .jb-vmode.on:hover { color:#0b0d12; background:var(--cyan,#4fc1ff); border-color:var(--cyan,#4fc1ff); }
.jb .jb-now { padding:.75rem 1rem .2rem; display:flex; align-items:baseline; gap:.8rem; }
.jb .jb-title { font-size:1.08rem; font-weight:700; }
.jb .jb-time { margin-left:auto; color:var(--dim,#b7bfd0); font-size:.84rem; }
.jb .jb-now { flex-wrap:wrap; row-gap:.3rem; }
.jb .jb-share { color:var(--cyan,#4fc1ff); font-size:.8rem; text-underline-offset:3px; white-space:nowrap; }
.jb .jb-copy, .jb .jb-embed, .jb .jb-rowcopy { font:600 .75rem/1 var(--font-mono,ui-monospace,"SF Mono",Menlo,monospace); letter-spacing:.04em; white-space:nowrap; cursor:pointer;
  color:var(--text,#e6e9ef); background:var(--panel2,#1b1f2b); border:1px solid var(--ctl-line,#6b7490); border-radius:6px; min-height:32px; padding:.35rem .7rem; }
.jb .jb-copy:hover, .jb .jb-embed:hover, .jb .jb-rowcopy:hover { border-color:var(--cyan,#4fc1ff); color:var(--cyan,#4fc1ff); }
.jb .jb-copy.done, .jb .jb-embed.done, .jb .jb-rowcopy.done { border-color:var(--green,#7ee787); color:var(--green,#7ee787); }
.jb .jb-line { display:flex; align-items:center; }
.jb .jb-line .jb-track { flex:1; min-width:0; }
.jb .jb-line:hover, .jb .jb-line:has(.jb-track.current) { background:var(--panel2,#1b1f2b); }
.jb .jb-rowcopy { flex-shrink:0; margin:0 0 0 .4rem; }
.jb .jb-line > :last-child { margin-right:1rem; }
.jb .jb-line > .jb-track:last-child { margin-right:0; }
/* A narrow playlist keeps the link button; the embed code is beside the title of the chosen track. */
@media (max-width: 560px) {
  .jb .jb-rowcopy { padding:.35rem .55rem; }
  .jb .jb-rowcopy.embed { display:none; }
  .jb .jb-line > .jb-rowcopy:not(.embed) { margin-right:.7rem; }
}
.jb .jb-said { position:absolute; width:1px; height:1px; overflow:hidden; clip-path:inset(50%); white-space:nowrap; }
.jb .jb-share:focus-visible, .jb button:focus-visible, .jb summary:focus-visible, .jb input:focus-visible {
  outline:2px solid var(--cyan,#4fc1ff); outline-offset:2px; border-radius:3px; }
.jb .jb-btn:focus-visible { border-radius:50%; }
.jb .jb-controls { display:flex; gap:.5rem; align-items:center; flex-wrap:wrap; padding:.5rem 1rem .9rem; }
.jb .jb-btn { flex-shrink:0; width:40px; height:40px; border-radius:50%; border:1px solid var(--ctl-line,#6b7490);
  background:var(--panel2,#1b1f2b); color:var(--text,#e6e9ef); font-size:.95rem; padding:0; cursor:pointer; }
.jb .jb-btn:hover { border-color:var(--cyan,#4fc1ff); color:var(--cyan,#4fc1ff); }
.jb .jb-btn.main { width:52px; height:52px; font-size:1.2rem; border:1px solid var(--cyan,#4fc1ff); color:#0b0d12;
  background:var(--cyan,#4fc1ff); }
.jb .jb-btn.main:hover { color:#0b0d12; background:var(--cyan-hover,#7dd1ff); border-color:var(--cyan-hover,#7dd1ff); }
.jb button:active { transform:translateY(1px); }
.jb svg { display:block; width:1em; height:1em; margin:auto; fill:currentColor; }
.jb .jb-volwrap { display:inline-flex; align-items:center; gap:.4rem; margin-left:.4rem;
  padding:0 .8rem 0 .25rem; border-radius:999px; background:var(--panel2,#1b1f2b); border:1px solid var(--ctl-line,#6b7490); }
.jb .jb-mute { background:none; border:none; color:var(--text,#e6e9ef); font-size:1.1rem; line-height:1;
  padding:0; cursor:pointer; width:34px; height:34px; }
.jb .jb-mute:hover { color:var(--cyan,#4fc1ff); }
.jb .jb-vol { width:84px; accent-color:var(--cyan,#4fc1ff); cursor:pointer; margin:0; }
.jb .jb-hint { margin-left:auto; color:var(--dim,#b7bfd0); font-size:.75rem; }
.jb .jb-filter { display:flex; flex-wrap:wrap; gap:.4rem; padding:.6rem 1rem; border-top:1px solid var(--line,#2a3040); }
.jb .jb-model { font:600 .75rem/1.2 var(--font-mono,ui-monospace,"SF Mono",Menlo,monospace); letter-spacing:.04em; min-height:36px; color:var(--dim,#b7bfd0);
  background:var(--panel2,#1b1f2b); border:1px solid var(--ctl-line,#6b7490); border-radius:6px; padding:.3rem .65rem; cursor:pointer; }
.jb .jb-model:hover { border-color:var(--cyan,#4fc1ff); color:var(--text,#e6e9ef); }
.jb .jb-model.on, .jb .jb-model.on:hover { color:#0b0d12; background:var(--cyan,#4fc1ff); border-color:var(--cyan,#4fc1ff); }
.jb .jb-model span { margin-left:.5em; font-weight:400; }
.jb .jb-line[hidden], .jb .jb-group[hidden] { display:none; }
.jb details { border-top:1px solid var(--line,#2a3040); }
.jb summary { padding:.6rem 1rem; cursor:pointer; color:var(--dim,#b7bfd0); font-size:.85rem; user-select:none; }
.jb summary:hover { color:var(--cyan,#4fc1ff); }
.jb .jb-track { display:flex; align-items:center; gap:.9rem; padding:.55rem 1rem; cursor:pointer; }
.jb .jb-track:hover, .jb .jb-track:focus-visible { background:var(--panel2,#1b1f2b); }
.jb .jb-track:focus-visible { outline:2px solid var(--cyan,#4fc1ff); outline-offset:-2px; }
.jb .jb-track.current { background:var(--panel2,#1b1f2b); }
.jb .jb-track .idx { color:var(--dim,#b7bfd0); font-size:.8rem; width:1.4em; text-align:right; }
.jb .jb-track .t { font-weight:600; font-size:.92rem; }
.jb .jb-track .n { color:var(--dim,#b7bfd0); font-size:.8rem; }
.jb .jb-group:first-child { border-top:none; }
.jb .jb-group { padding:1rem 1rem .35rem; color:var(--gold,#e0a458); font:600 .75rem/1 var(--font-mono,ui-monospace,"SF Mono",Menlo,monospace);
  letter-spacing:.1em; text-transform:uppercase; border-top:1px solid var(--line,#2a3040); }
.jb .jb-track .dur { margin-left:auto; color:var(--dim,#b7bfd0); font-size:.8rem; }
.jb .jb-eq { display:none; gap:2px; align-items:flex-end; height:13px; width:15px; }
.jb .jb-track.playing .jb-eq { display:flex; }
.jb .jb-track.playing .idx { display:none; }
.jb .jb-eq i { width:3px; height:60%; background:var(--green,#7ee787); animation:jbeq .9s ease-in-out infinite; }
.jb .jb-eq i:nth-child(2) { animation-delay:.25s; height:100%; }
.jb .jb-eq i:nth-child(3) { animation-delay:.5s; }
.jb .jb-track.paused .jb-eq i { animation-play-state:paused; }
@keyframes jbeq { 0%,100% { transform:scaleY(.3);} 50% { transform:scaleY(1);} }
/* On a phone the transport and the volume share a row, and the hint takes the next. */
@media (max-width: 560px) {
  .jb .jb-controls { gap:.35rem; }
  .jb .jb-volwrap { margin-left:auto; }
  .jb .jb-vol { width:56px; }
  .jb .jb-hint { flex-basis:100%; margin-left:0; }
  .jb .jb-hint:empty { display:none; }
}
@media (pointer: coarse) {
  .jb .jb-vmode, .jb .jb-model, .jb .jb-copy, .jb .jb-embed, .jb .jb-rowcopy, .jb .jb-mute { min-height:40px; }
  .jb .jb-btn { width:44px; height:44px; }
  .jb .jb-vol { height:40px; }
}
@media (prefers-reduced-motion: reduce) {
  .jb .jb-eq i { animation:none; }
}
`;

export function mountJukebox(container, opts = {}) {
  const base = opts.base ?? '../demos/';
  // opts.tracks: [{ file, title, note?, group?, model?, date? }], files relative to base. The default is the
  // site's showcase, which plays from the repository's demos/ (not in the npm package).
  const tracks = Array.isArray(opts.tracks) && opts.tracks.length ? opts.tracks : TRACKS;
  const models = [...new Set(tracks.map((t) => t.model).filter(Boolean))];
  const filterBar = opts.filter !== false && models.length > 1;
  if (!document.getElementById('jb-css')) {
    const st = document.createElement('style');
    st.id = 'jb-css';
    st.textContent = CSS;
    document.head.appendChild(st);
  }

  container.innerHTML = `
    <div class="jb">
      <canvas class="jb-viz" title="click to cycle visualizer" aria-hidden="true"></canvas>
      <div class="jb-vizbar" role="group" aria-label="visualizer">
        <span style="color:var(--dim,#b7bfd0); font-size:.75rem; margin-right:.3rem;" aria-hidden="true">viz</span>
        <button class="jb-vmode on" data-m="wave" aria-pressed="true"><span aria-hidden="true">~</span> wave</button>
        <button class="jb-vmode" data-m="bars" aria-pressed="false"><span aria-hidden="true">||</span> bars</button>
        <button class="jb-vmode" data-m="rings" aria-pressed="false"><span aria-hidden="true">◎</span> rings</button>
      </div>
      <div class="jb-now">
        <div class="jb-title" aria-live="polite">Choose a track</div>
        <button class="jb-copy" type="button" hidden>copy link</button>
        <button class="jb-embed" type="button" hidden>copy embed</button>
        <a class="jb-share" target="_blank" rel="noopener" hidden>share page</a>
        <span class="jb-said" role="status"></span>
        <div class="jb-time mono">--:-- / --:--</div>
      </div>
      <div class="jb-controls">
        <button class="jb-btn jb-prev" title="previous" aria-label="previous track">${ICONS.prev}</button>
        <button class="jb-btn main jb-play" title="play/pause" aria-label="play">${ICONS.play}</button>
        <button class="jb-btn jb-stop" title="stop" aria-label="stop">${ICONS.stop}</button>
        <button class="jb-btn jb-next" title="next" aria-label="next track">${ICONS.next}</button>
        <div class="jb-volwrap">
          <button class="jb-mute" title="mute or unmute" aria-label="mute or unmute">${ICONS.loud}</button>
          <input class="jb-vol" type="range" min="0" max="1" step="0.01" value="0.87" aria-label="volume">
        </div>
        <span class="jb-hint">${opts.tracks ? '' : 'each track names the model that composed it'}</span>
      </div>
      ${filterBar ? '<div class="jb-filter" role="group" aria-label="filter by model"></div>' : ''}
      <details class="jb-list"${opts.collapsedPlaylist ? '' : ' open'}>
        <summary>playlist · ${countOf(tracks.length)}</summary>
        <div class="jb-rows"></div>
      </details>
    </div>`;

  const q = (sel) => container.querySelector(sel);
  const rows = q('.jb-rows');
  const trackRows = []; // playlist rows by track index (group headings are not tracks)
  const lines = [], headings = []; // by track index too: a row's line, and the heading it sits under
  let heading = null;
  tracks.forEach((t, i) => {
    if (groupOf(t) && (i === 0 || groupOf(t) !== groupOf(tracks[i - 1]))) {
      heading = document.createElement('div');
      heading.className = 'jb-group';
      heading.textContent = groupOf(t);
      rows.appendChild(heading);
    }
    const row = document.createElement('div');
    row.className = 'jb-track';
    row.tabIndex = 0;
    row.setAttribute('role', 'button');
    row.setAttribute('aria-label', `play ${t.title}`);
    row.innerHTML = `<span class="idx mono">${i + 1}</span>
      <span class="jb-eq"><i></i><i></i><i></i></span>
      <span><div class="t">${t.title}</div><div class="n">${t.note}</div></span>
      <span class="dur mono"></span>`;
    row.addEventListener('click', () => playTrack(i));
    // The row is a button: Enter and Space play its track. The page-wide Space handler
    // (opts.keyboard) skips a handled key, so it cannot toggle the load straight off again.
    row.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) playTrack(i);
    });
    // The row is itself a button, so its "copy link" button sits beside it, not inside it.
    const line = document.createElement('div');
    line.className = 'jb-line';
    line.appendChild(row);
    for (const kind of ['link', 'embed']) {
      if (!copyText(kind, i)) continue;
      const copy = document.createElement('button');
      copy.className = kind === 'embed' ? 'jb-rowcopy embed' : 'jb-rowcopy';
      copy.type = 'button';
      copy.textContent = COPY[kind].text;
      copy.setAttribute('aria-label', COPY[kind].label(t.title));
      copy.addEventListener('click', () => copyOf(kind, i, copy));
      line.appendChild(copy);
    }
    rows.appendChild(line);
    trackRows.push(row);
    lines.push(line);
    headings.push(groupOf(t) ? heading : null);
  });

  // The model filter: null shows every track. Playback keeps the whole playlist's indexes and steps
  // over the tracks that are not shown.
  let filter = null;
  const shown = (i) => filter === null || tracks[i].model === filter;
  const step = (from, by) => {
    let i = from;
    do i = (i + by + tracks.length) % tracks.length; while (!shown(i));
    return i;
  };
  const firstShown = () => step(-1, 1);
  const modelButtons = (filterBar ? [null, ...models] : []).map((model) => {
    const n = model === null ? tracks.length : tracks.filter((t) => t.model === model).length;
    const button = document.createElement('button');
    const count = document.createElement('span');
    button.className = 'jb-model';
    button.type = 'button';
    button.textContent = model === null ? 'All' : modelLabel(model);
    button.setAttribute('aria-label', `${button.textContent}, ${countOf(n)}`);
    if (model !== null) button.title = model;
    count.textContent = String(n);
    button.appendChild(count);
    button.addEventListener('click', () => setFilter(model));
    q('.jb-filter').appendChild(button);
    return { model, button };
  });
  const markModels = () => modelButtons.forEach(({ model, button }) => {
    button.classList.toggle('on', model === filter);
    button.setAttribute('aria-pressed', String(model === filter));
  });
  markModels();
  function setFilter(model) {
    const next = model ?? null;
    if (next !== null && !models.includes(next)) throw new RangeError('unknown model');
    if (disposed || next === filter) return;
    filter = next;
    markModels();
    for (const h of headings) if (h) h.hidden = true;
    let n = 0, group = null;
    tracks.forEach((t, i) => {
      lines[i].hidden = !shown(i);
      if (!shown(i)) return;
      trackRows[i].querySelector('.idx').textContent = String(++n);
      // Two runs of one group can meet once the tracks between them are hidden: one heading does.
      if (headings[i] && groupOf(t) !== group) headings[i].hidden = false;
      group = groupOf(t);
    });
    q('.jb-list summary').textContent = `playlist · ${countOf(n)}${filter === null ? '' : ` · ${modelLabel(filter)}`}`;
    opts.onFilter?.(filter);
  }

  let player = null, analyser = null, timeData = null, freqData = null;
  // The SID engine, made beside the module engine (on its AudioContext) when a SID tune is first
  // chosen, and the engine that plays the current track: `player` or `sid`.
  let sid = null, sidReady = null, sidFile = null, voice = null;
  let playerReady = null, generation = 0, disposed = false, frame = null;
  let cur = -1, state = 'stopped', dur = 0, pos = 0, lastStart = 0;

  // Background playback and the lock screen (player/background-audio.js).
  const bg = opts.background === false ? null : createBackgroundAudio();
  const nowPlaying = (i) => {
    const t = tracks[i];
    const art = typeof t.artwork === 'string' && t.artwork ? { src: absolute(t.artwork) }
      : opts.tracks ? null : { src: absolute(`${siteOf(base)}assets/logo.png`), sizes: '1024x1024', type: 'image/png' };
    return { title: t.title, artist: t.model ?? '', album: opts.tracks ? (typeof opts.album === 'string' ? opts.album : '') : 'Cozy Tracker', artwork: art ? [art] : [] };
  };

  // Perceptual audio taper matching player/volume-taper.js (unity gain at 0.87, max 1.5 at 1.0).
  const VOL_MAX = 1.5, VOL_DEFAULT = 0.87, VOL_EXP = Math.log(VOL_MAX) / -Math.log(VOL_DEFAULT);
  const gainFromPos = (p) => (!(p > 0) ? 0 : p >= 1 ? VOL_MAX : (p / VOL_DEFAULT) ** VOL_EXP);
  let volPos = VOL_DEFAULT, lastNonZeroVol = VOL_DEFAULT;
  const volInput = q('.jb-vol');
  const muteBtn = q('.jb-mute');
  const applyVolume = () => {
    const g = gainFromPos(volPos);
    for (const p of [player, sid]) if (p?.gain?.gain) p.gain.gain.value = g;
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

  const fmt = (s) => (isNaN(s) || s === undefined) ? '--:--' : `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
  const updateNow = () => { q('.jb-time').textContent = `${fmt(state === 'stopped' ? NaN : pos)} / ${fmt(dur || NaN)}`; };
  const markRows = () => {
    trackRows.forEach((row, i) => {
      row.classList.toggle('current', i === cur);
      if (i === cur) row.setAttribute('aria-current', 'true'); else row.removeAttribute('aria-current');
      row.classList.toggle('playing', i === cur && (state === 'playing' || state === 'paused'));
      row.classList.toggle('paused', i === cur && state === 'paused');
    });
  };
  // The main button's glyph and accessible name follow the state; a state change also wakes
  // the visualizer, which runs only while a track plays.
  let wakeViz = () => {}, stopViz = () => {};
  const syncPlay = () => {
    const b = q('.jb-play');
    b.innerHTML = state === 'loading' ? '…' : state === 'playing' ? ICONS.pause : ICONS.play;
    b.setAttribute('aria-label', state === 'loading' ? 'stop loading' : state === 'playing' ? 'pause' : 'play');
    wakeViz();
  };

  async function ensurePlayer() {
    if (playerReady) return playerReady;
    // AudioWorklet requires a secure context — plain http gets a clear hint
    if (!window.isSecureContext || !('audioWorklet' in (window.AudioContext?.prototype ?? {}))) {
      const a = document.createElement('a');
      a.href = `https://${location.host}${location.pathname}`;
      a.textContent = `https://${location.host}`;
      q('.jb-title').replaceChildren('⚠ audio needs HTTPS: try ', a);
      throw Object.assign(new Error('secure context required for AudioWorklet'), { shown: true });
    }
    // 48 kHz: libopenmpt takes any rate; the SID engine none above 65535.
    const context = new window.AudioContext({ sampleRate: 48000 });
    const created = player = new ChiptuneJsPlayer({ repeatCount: 0, context });
    created.gain.connect(context.destination); // with a context given, chiptune3 leaves its output unconnected
    playerReady = new Promise((resolve, reject) => {
      created.onInitialized(resolve);
      created.onError((e) => {
        if (e?.type === 'Init') reject(new Error('audio engine failed to start'));
        else failPlayback(e);
      });
    }).then(() => {
      if (disposed) return;
      analyser = player.context.createAnalyser();
      analyser.fftSize = 2048;
      analyser.smoothingTimeConstant = 0.82;
      timeData = new Float32Array(analyser.fftSize);
      freqData = new Uint8Array(analyser.frequencyBinCount);
      player.gain.connect(analyser);
      applyVolume();
      player.onMetadata((m) => {
        if (disposed || state !== 'playing' || voice !== player) return;
        dur = m.dur;
        if (cur >= 0) trackRows[cur].querySelector('.dur').textContent = fmt(m.dur);
        updateNow();
        bg?.position(dur, pos);
      });
      player.onProgress((d) => { if (!disposed && state === 'playing' && voice === player) { pos = d.pos; updateNow(); } });
      // An end posted by the previous track can arrive just after a new start.
      player.onEnded(() => {
        if (disposed || state !== 'playing' || voice !== player || Date.now() - lastStart < 1500) return;
        playNext();
      });
    });
    // A failed start must not stay cached: close it and let the next click retry.
    playerReady.catch(() => {
      if (player === created) { player = null; playerReady = null; }
      created.context?.close?.().catch(() => {});
    });
    return playerReady;
  }

  // A SID file's position is the AudioContext's clock since the tune started (the engine reports
  // none for a file), less the time it was paused. A SID tune has no end: the track's `seconds`
  // is where the jukebox moves on.
  let sidTimer = null, sidAt = 0, sidBase = 0;
  const sidTick = () => {
    if (disposed || state !== 'playing' || voice !== sid) return;
    pos = sidBase + (sid.context.currentTime - sidAt);
    updateNow();
    if (dur > 0 && pos >= dur) playNext();
  };
  function sidClock(run) {
    if (sidTimer !== null) { clearInterval(sidTimer); sidTimer = null; }
    if (run) { sidAt = sid.context.currentTime; sidTimer = setInterval(sidTick, 250); }
  }

  // The SID engine, on the module engine's AudioContext and into the same analyser.
  function ensureSid() {
    if (sidReady) return sidReady;
    const ready = sidReady = (async () => {
      const parts = await sidParts();
      const made = new parts.SidPlayer({ context: player.context });
      try {
        await new Promise((resolve, reject) => {
          made.onInitialized(resolve);
          made.onError((e) => {
            if (e?.type === 'Init') reject(new Error('the SID engine failed to start'));
            else if (voice === made) failPlayback(e);
          });
        });
      } catch (e) { made.gain.disconnect(); throw e; }
      if (disposed) { made.processNode?.disconnect(); made.gain.disconnect(); return null; }
      made.gain.connect(analyser);
      // The worklet has the tune: it sounds from here.
      made.onMetadata(() => { if (!disposed && state === 'playing' && voice === made) { sidBase = 0; sidClock(true); } });
      sid = made; sidFile = parts.sidFile;
      applyVolume();
      return made;
    })();
    ready.catch(() => { if (sidReady === ready) sidReady = null; }); // the next SID tune tries again
    return ready;
  }

  // The worklet rejected the module (unreadable data) after play() was sent.
  function failPlayback(e) {
    if (disposed || state !== 'playing' || cur < 0) return;
    generation++;
    sidClock(false);
    player?.stop(); sid?.stop();
    state = 'stopped'; pos = 0;
    bg?.stopped();
    syncPlay();
    q('.jb-title').textContent = `could not play ${tracks[cur].title} (${e?.type ?? 'error'})`;
    updateNow(); markRows();
  }

  // A track's share page: the one it names, or for the built-in playlist its s/<slug>/ page.
  function shareHref(i) {
    return typeof tracks[i].share === 'string' && tracks[i].share ? tracks[i].share : opts.tracks ? null : builtInShare(base, tracks[i].file);
  }

  // A track's embed code: the iframe of its player page (the one it names, or for the built-in
  // playlist the embed player beside demos/ with the module's whole address).
  function embedCode(i) {
    const t = tracks[i];
    if (typeof t.embed === 'string' && t.embed) return iframeCode(absolute(t.embed), t.title);
    if (opts.tracks) return null;
    return iframeCode(`${absolute(`${siteOf(base)}embed/`)}?song=${encodeURIComponent(absolute(base + (t.song ?? t.file)))}&title=${encodeURIComponent(t.title)}`, t.title);
  }
  function absolute(href) {
    try { return new URL(href, document.baseURI).href; } catch { return href; }
  }

  // What a copy button puts on the clipboard: the share page's whole address, or the embed code.
  function copyText(kind, i) {
    if (!tracks[i]) return null;
    if (kind === 'embed') return embedCode(i);
    const href = shareHref(i);
    return href ? absolute(href) : null;
  }

  // The chosen track's copy buttons and "share page" link, beside its title.
  function showShare(i) {
    const link = q('.jb-share');
    for (const [kind, sel] of [['link', '.jb-copy'], ['embed', '.jb-embed']]) {
      const button = q(sel);
      if (!button) continue;
      const has = Boolean(copyText(kind, i));
      button.hidden = !has;
      if (has) button.setAttribute('aria-label', COPY[kind].label(tracks[i].title));
    }
    const href = shareHref(i);
    if (!link) return;
    link.hidden = !href;
    if (!href) return;
    link.href = href;
    link.setAttribute('aria-label', `share page for ${tracks[i].title} (new tab)`);
  }

  // Puts a track's share link (the whole address of its share page) or embed code on the clipboard
  // and says so on the button for a moment. Where the browser refuses the clipboard, the share
  // page, which shows both, opens in a new tab instead.
  const copyTimers = new Map();
  async function copyOf(kind, i, button) {
    const text = copyText(kind, i);
    if (!text) return false;
    let copied = false;
    try { await navigator.clipboard.writeText(text); copied = true; } catch { copied = copyByCommand(text); }
    if (disposed) return copied;
    if (!copied) {
      const page = copyText('link', i);
      if (page) window.open?.(page, '_blank', 'noopener');
      return false;
    }
    q('.jb-said').textContent = `${COPY[kind].said}: ${tracks[i].title}`;
    if (button) {
      if (button.offsetWidth) button.style.minWidth = `${button.offsetWidth}px`; // "copied" is shorter: keep the row still
      button.textContent = 'copied';
      button.classList.add('done');
      clearTimeout(copyTimers.get(button));
      copyTimers.set(button, setTimeout(() => {
        copyTimers.delete(button);
        button.textContent = COPY[kind].text;
        button.classList.remove('done');
      }, 1800));
    }
    return true;
  }
  // The older way, for pages the Clipboard API is closed to (plain http, an iframe without the permission).
  function copyByCommand(text) {
    try {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand('copy');
      area.remove();
      return Boolean(ok);
    } catch { return false; }
  }
  q('.jb-copy')?.addEventListener('click', () => { if (cur >= 0) copyOf('link', cur, q('.jb-copy')); });
  q('.jb-embed')?.addEventListener('click', () => { if (cur >= 0) copyOf('embed', cur, q('.jb-embed')); });

  async function playTrack(i) {
    if (disposed) return;
    if (!Number.isInteger(i) || !tracks[i]) throw new RangeError('unknown track index');
    const request = ++generation;
    const current = () => !disposed && request === generation;
    cur = i;
    state = 'loading';
    sidClock(false);
    pos = 0; dur = 0;
    // Here, before anything is awaited: a click that starts the music may also start the keeper.
    bg?.playing();
    bg?.describe(nowPlaying(i));
    bg?.position(NaN);
    syncPlay();
    q('.jb-title').textContent = `loading ${tracks[i].title}…`;
    updateNow(); markRows();
    try {
      await ensurePlayer();
      if (!current()) return;
      bg?.watch(player.context);
      player.stop(); sid?.stop();
      if (player.context.state === 'suspended') await player.context.resume();
      if (!current()) return;
      const response = await fetch(base + tracks[i].file);
      if (!current()) return;
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const buf = await response.arrayBuffer();
      if (!current()) return;
      const tune = isSidTune(buf, tracks[i].file);
      if (tune && !(await ensureSid() && current())) return;
      voice = tune ? sid : player;
      lastStart = Date.now();
      state = 'playing';
      if (tune) {
        dur = tracks[i].seconds > 0 && Number.isFinite(tracks[i].seconds) ? tracks[i].seconds : 0;
        trackRows[i].querySelector('.dur').textContent = fmt(dur || NaN);
        updateNow();
        bg?.position(dur || NaN, 0);
        sid.play(sidFile(buf));
      } else player.play(buf);
      opts.onPlay?.();
      syncPlay();
      q('.jb-title').textContent = tracks[i].title;
      q('.jb-hint').textContent = credit(tracks[i]);
      showShare(i);
      markRows();
    } catch (error) {
      if (!current()) return;
      state = 'stopped';
      bg?.stopped();
      syncPlay();
      // The built-in playlist is this repository's demos/, which the npm package leaves out.
      const hint = !opts.tracks && /^HTTP 404$/.test(error.message) ? ' (the built-in playlist needs the repository\'s demos/; pass your own opts.tracks and opts.base)' : '';
      if (!error.shown) q('.jb-title').textContent = `could not load ${tracks[i].title}: ${error.message}${hint}`;
      updateNow(); markRows();
    }
  }
  function togglePlay() {
    if (disposed) return;
    if (state === 'loading') { stopAll(); return; }
    if (state === 'stopped') { playTrack(cur < 0 || !shown(cur) ? firstShown() : cur); return; }
    if (state === 'playing') {
      if (voice === sid && sidTimer !== null) { sidBase = pos = sidBase + (sid.context.currentTime - sidAt); sidClock(false); }
      voice.pause(); state = 'paused'; bg?.paused(); syncPlay();
    } else {
      voice.unpause(); state = 'playing'; bg?.playing(); syncPlay();
      if (voice === sid) sidClock(true);
    }
    bg?.position(dur, pos);
    markRows();
  }
  function stopAll() {
    generation++; // pending initialization/download/decode can no longer start audio
    sidClock(false);
    player?.stop(); sid?.stop();
    state = 'stopped'; pos = 0;
    bg?.stopped();
    syncPlay();
    updateNow(); markRows();
  }

  async function dispose() {
    if (disposed) return;
    disposed = true;
    stopAll();
    stopViz();
    bg?.dispose();
    if (opts.keyboard) removeEventListener('keydown', onKeydown);
    analyser?.disconnect();
    for (const p of [player, sid]) { p?.processNode?.disconnect(); p?.gain.disconnect(); }
    if (player && player.context.state !== 'closed') await player.context.close();
  }

  const playNext = () => playTrack(step(cur, 1));
  const playPrevious = () => playTrack(cur < 0 ? firstShown() : step(cur, -1));
  q('.jb-play').addEventListener('click', togglePlay);
  q('.jb-stop').addEventListener('click', stopAll);
  q('.jb-next').addEventListener('click', playNext);
  q('.jb-prev').addEventListener('click', playPrevious);
  // The lock screen's and the headset's buttons do what the page's do.
  bg?.actions({
    play: () => { if (state === 'paused' || state === 'stopped') togglePlay(); },
    pause: () => { if (state === 'playing' || state === 'loading') togglePlay(); },
    stop: stopAll, previoustrack: playPrevious, nexttrack: playNext,
  });
  // Space toggles play unless a focused control owns it: a field, a button (the playlist rows
  // too), the playlist's summary (open/close) or a link. A key a control handled is skipped.
  const OWN_SPACE = 'input, button, select, textarea, summary, a[href], [role="button"], [contenteditable]';
  const onKeydown = (e) => {
    if (e.code !== 'Space' || e.defaultPrevented) return;
    const t = e.target;
    if (t?.closest ? t.closest(OWN_SPACE) : /^(input|button|select|textarea|summary|a)$/i.test(t?.tagName ?? '')) return;
    e.preventDefault();
    togglePlay();
  };
  if (opts.keyboard) addEventListener('keydown', onKeydown);

  // ---------- visualizers ----------
  const viz = q('.jb-viz');
  const MODES = ['wave', 'bars', 'rings'];
  let mode = opts.mode || 'wave';
  let ringPhase = 0;
  const barPeaks = [];
  const setMode = (m) => {
    mode = m;
    container.querySelectorAll('.jb-vmode').forEach((b) => {
      b.classList.toggle('on', b.dataset.m === m);
      b.setAttribute('aria-pressed', String(b.dataset.m === m));
    });
    wakeViz();
  };
  container.querySelectorAll('.jb-vmode').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.m)));
  viz.addEventListener('click', () => setMode(MODES[(MODES.indexOf(mode) + 1) % MODES.length]));
  setMode(mode);

  const fit = (c) => {
    const r = c.getBoundingClientRect();
    const dpr = devicePixelRatio || 1;
    if (c.width !== Math.round(r.width * dpr)) { c.width = Math.round(r.width * dpr); c.height = Math.round(r.height * dpr); }
    return { w: r.width, h: r.height, dpr };
  };
  const LINE = '#4fc1ff'; // one solid colour for every visualizer

  // The loop runs only while a track plays and the page is visible, and only while the canvas
  // is on screen unless opts.onLevel still wants levels (the landing page's hero meter). When
  // playback stops it draws one idle frame and ends. With prefers-reduced-motion it draws about
  // four frames a second, without trails, peak decay or spin.
  const motion = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;
  const reduced = () => Boolean(motion?.matches);
  const REDUCED_INTERVAL_MS = 250;
  let onScreen = true, timer = null;
  const running = () => !disposed && state === 'playing' && Boolean(analyser)
    && document.visibilityState !== 'hidden' && (onScreen || Boolean(opts.onLevel));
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
    const live = state === 'playing' && Boolean(analyser);
    const calm = reduced();
    if (live) { analyser.getFloatTimeDomainData(timeData); analyser.getByteFrequencyData(freqData); }
    else { timeData && timeData.fill(0); freqData && freqData.fill(0); barPeaks.fill(0); }
    reportLevel(live);
    if (onScreen) paint(live, calm);
    if (running()) schedule(calm ? REDUCED_INTERVAL_MS : 0);
  }

  function reportLevel(live) {
    if (opts.onLevel) {
      let rms = 0, peak = 0;
      if (live && timeData && timeData.length) {
        let sum = 0;
        for (let i = 0; i < timeData.length; i++) {
          const s = timeData[i];
          sum += s * s;
          const a = Math.abs(s);
          if (a > peak) peak = a;
        }
        rms = Math.sqrt(sum / timeData.length);
      }
      opts.onLevel(rms, peak, live ? timeData : null, live ? freqData : null, live ? { file: tracks[cur]?.file, title: tracks[cur]?.title, model: tracks[cur]?.model, pos, dur } : null);
    }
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

  return { playTrack, togglePlay, stopAll, dispose, setVolume, setFilter, get volume() { return volPos; }, get state() { return state; }, get currentTrack() { return cur >= 0 ? tracks[cur] : null; } };
}
