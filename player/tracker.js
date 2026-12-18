// The tracker component: pattern view, editor, transport and the SID bar, mounted into any
// container. The public player (player/index.html) is a thin page over it; the hosted studio
// mounts the same component in hosted mode. Browser-safe.
//
//   mountTracker(container, { mode, assets, sidDriver, onDirtyChange, onSaveRequest, onExportRequest,
//                             onAdmissionChange, muted, loadForPlay, globalKeys, fetchBase })
//     -> { load(json, { name, assets }), loadModule(buf, name), convertModule(), doc, play(fromOrder), stop(),
//          setVolume(v), destroy(), toolbar, state }
//
// Keys reach a tracker when its own elements have focus (clicking the pattern view focuses it);
// with globalKeys (the public page, which mounts one tracker) also when nothing else has focus.
// Hosted downloads come from the server: the ⬇ buttons call onExportRequest({ format,
// json, version, dirty, model }) and are hidden without it.
//
// Hosted songs are judged by the studio's admission (tools/hosted/admit.js, in the preview
// worker). A song that fails it but is still song JSON (a stored draft after the policy got
// stricter, say) opens for repair: its errors show in the component, state.admission is
// { ok: false, errors, checking } and onAdmissionChange({ ok, errors, checking }) fires when any
// of them changes, and ▶, save and exports are refused with the reason. Every edit is checked
// again, debounced (`checking` until its result); a check of an older version is dropped. ▶, save
// and exports go ahead only for a version that passed, checking it at once when needed. A song
// that is not song JSON (it fails validateSong) is refused and the previous song stays.
// One hosted tracker can open song after song: load(json, { assets }) compiles with that song's
// asset entries and keeps them only when the song loads, so a refused song leaves the previous
// song and its assets as they were.
//
// Loading never makes a sound: load() compiles the song in the preview worker (so a missing
// sample or an invalid song reports at once), builds the pattern grid from the JSON and stops
// what was playing. ▶ pressed while a load is in flight waits for it and then plays; ▶ with
// nothing loaded or loading calls loadForPlay() (the public page loads its song box). ■ stops
// playback and a waiting ▶, never a load. No audio engine or AudioContext exists until play() (▶, Space) or a note
// audition asks for one. Three separate flags describe a song:
//   dirty         TrackerDoc: unsaved against the last markSaved(); onSaveRequest(json, { markSaved })
//                 gets a markSaved bound to the saved snapshot's version
//   compiledNode  the document version the cached module was compiled from (stale when the
//                 document has changed since); compiling never clears `dirty`
//   playing       an engine is playing (started and not paused)
import { ChiptuneJsPlayer } from './vendor/chiptune3/chiptune3.js';
import { SidPlayer } from './sid-player.js';
import { TrackerDoc } from './tracker-doc.js';
import { gridFromSong, updateGridCell } from './pattern-grid.js';
import { createPreviewCompiler } from './preview-client.js';
import { prgFromPsid, PUBLIC_MAX_SAMPLE_BYTES16, estimateSeconds } from './compile.js';
import { moduleKind, planItEdit, createModuleConverter, reportLines } from './module-edit.js';
import { unpackPattern, noteName, volName } from '../tools/it2json-core.js';
import { readWav, readWavHeader } from '../tools/wav.js';
import { MAX_SONG_JSON_BYTES } from './read-bounded.js';
import { report as sidReport } from '../tools/sid-compile.js';
import { gainFromPos, posFromGain, VOLUME_DEFAULT_POS } from './volume-taper.js';

const MIDDLE_C = 261.6256;
const NOTE_NAMES = ['C-', 'C#', 'D-', 'D#', 'E-', 'F-', 'F#', 'G-', 'G#', 'A-', 'A#', 'B-'];
const NOTE_STOPS = ['==', '^^']; // note off (loops keep sounding), note cut (silence)
// keyboard piano: two and a half octaves, FT2/IT layout
const PIANO = {
  z: 0, s: 1, x: 2, d: 3, c: 4, v: 5, g: 6, b: 7, h: 8, n: 9, j: 10, m: 11, ',': 12,
  q: 12, 2: 13, w: 14, 3: 15, e: 16, r: 17, 5: 18, t: 19, 6: 20, y: 21, 7: 22, u: 23,
  i: 24, 9: 25, o: 26, 0: 27, p: 28,
};
const SEG = [[0, 3], [4, 6], [6, 9], [10, 13]];
const LAYOUT = { rowH: 17, headH: 34, rowNumW: 34 };
const GRID_MIN_ROWS = 16; // the pattern view's least height, in rows (CSS: patwrap)
const NO_POS = '--:-- · ord -/- · row --';
const VU_HOLD_MS = 250; // levels older than this are not live (the worklet reports every 128 frames)
// The controls that add a sample instrument: not hosted (no file or raw samples), not for a SID song.
const SAMPLE_CONTROLS = ['instPath', 'instLoopLabel', 'instAdd', 'instFile'];
const HOSTED_LIMITS = { maxPatterns: 128, maxChannels: 32, maxRows: 256 };
const VOL_RE = /^(?:[vp](?:[0-5]?[0-9]|6[0-4])|[a-h]0?[0-9])$/;
const FX_RE = /^[A-Z][0-9A-Fa-f]{2}$/;

// The volume column as the grid draws it: volume and pan in decimal (v00–v64, p00–p64), as the
// song format writes them, the vol box shows them and Impulse Tracker displays them; libopenmpt's
// cell text (and pattern-grid.js, which matches it) has them in hex. Other columns are as given.
const volDecimal = (part) => /^[vp][0-9A-F]{2}$/.test(part) ? part[0] + String(parseInt(part.slice(1), 16)).padStart(2, '0') : part;
const hue = (i) => (i * 47 + 190) % 360;
const chColor = (i, l = 65, a = 1) => `hsla(${hue(i)}, 75%, ${l}%, ${a})`;
const SEGCOLOR = (i, chIdx) => [chColor(chIdx), '#8b93a7', '#7ec699', '#e0a458'][i];
const fmt = (s) => (s === undefined || isNaN(s)) ? '--:--' : `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const fileName = (title) => (title || 'song').replace(/\W+/g, '_');
const isTiming = (ev) => 'ATBC'.includes(ev?.fx?.[0]?.toUpperCase() || '_'); // speed, tempo, jump, break
const isSidSong = (json) => json !== null && typeof json === 'object' && json.sid !== undefined;
const latin1 = (bytes) => new TextDecoder('latin1').decode(bytes);

// The pattern grid of a JSON song. SID channels are voices: unnamed ones read "voice N".
function displayGrid(json) {
  const grid = gridFromSong(json);
  nameVoices(grid, json);
  return grid;
}
function nameVoices(grid, json) {
  if (isSidSong(json)) grid.channels.forEach((n, c) => { if (!n) grid.channels[c] = `voice ${c + 1}`; });
}

// What the info line says about a JSON song. `seconds` is the compile's duration, timed as the
// analysis times it (estimateSeconds, or admission's when hosted): a SID song's is in the
// driver's whole frames and stands; an IT song's is an estimate until libopenmpt reports one.
function songInfo(json, seconds) {
  const { loop, cut } = flowOf(json);
  const unestimated = rowsPlayed(json) > PREVIEW.rows || cut; // one meaning: a figure an edit could not recompute is not shown
  if (unestimated) seconds = null;
  return {
    unestimated,
    title: json.title, message: json.message,
    tracker: isSidSong(json) ? `SID ${json.sid.model || '6581'}` : 'IT (json)',
    totalPatterns: (json.patterns || []).length, totalOrders: (json.order || []).length,
    dur: seconds ?? undefined,
    estimated: !isSidSong(json) && seconds != null,
    loop,
  };
}

// What the page works through on its own thread before ▶, so a module or song from a public link
// cannot stall it: a module's preview decodes at most `cells` packed pattern bytes (a pattern
// shared by several orders counted once) and lists at most `orders` orders; a song's length is
// estimated over at most `rows` rows played (its orders' pattern rows, summed). Past them the page
// shows the first pattern and says the rest waits for ▶ (a module), or that the length is not
// estimated (a song). The worst a module can ask within it2json's own limits (MAX_CELLS, 4 Mi
// packed bytes) is about 0.7 s of event building here, so the preview's budget is smaller.
const PREVIEW = { orders: 4096, cells: 1 << 18, rows: 1 << 20 };

// A pattern's B and C commands, read once from its events (not its rows and channels): rows in
// order, each { row, to, at } with `to` the rightmost B's order (null: none, or a B to no such
// order in a SID song) and `at` the rightmost C's row (0 for SID; null: none).
function flowRows(p, len, sid) {
  const rows = new Map();
  (p?.channels || []).forEach((ch) => {
    for (const [r, ev] of Object.entries(ch || {})) {
      const fx = ev?.fx, row = Number(r);
      if (!(row < p.rows) || (fx?.[0] !== 'B' && fx?.[0] !== 'C')) continue;
      const at = rows.get(row) ?? { row, to: null, at: null };
      const n = parseInt(fx.slice(1), 16);
      if (fx[0] === 'B') { if (!sid || n < len) at.to = n; } else at.at = sid ? 0 : n || 0;
      rows.set(row, at);
    }
  });
  return [...rows.values()].sort((a, b) => a.row - b.row);
}
// Whether a song's flow loops forever: it does when playback comes back to a position it entered
// before (an order AND the row it entered it at), since from there it plays the same again. A
// jump back that enters at a row not played from before (a B with a C to a later row) can still
// end. The flow is estimateSeconds's (player/compile.js): the rightmost B picks the order, a C the
// row (row 0 for SID; past the pattern's end, row 0), a B to no such order goes on with the next;
// pattern loops (SBx) end and are not followed. Each pattern's commands are indexed once (flowRows)
// and each step costs a binary search; the walk stops after PREVIEW.rows rows played.
// Returns { loop, cut }: `loop` is the jump back that closes the cycle, { from, to, row } (from
// order `from` back to order `to`, entered at `row`), or null when playback reaches the end of
// the order list; `cut` is true when the walk stopped first (loop null: not known).
function flowOf(json) {
  const order = json.order || [], len = order.length, sid = isSidSong(json), index = new Map();
  const flow = (i) => { if (!index.has(i)) index.set(i, flowRows(json.patterns?.[i], len, sid)); return index.get(i); };
  const rowsOf = (oi) => json.patterns?.[order[oi]]?.rows ?? 0;
  // One step: from order `oi` entered at `row` to the position playback enters next ([order, row,
  // rows played]); an order past the list is the end.
  const step = (oi, row) => {
    const f = flow(order[oi]);
    let lo = 0, hi = f.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (f[m].row < row) lo = m + 1; else hi = m; }
    const hit = f[lo]; // the first B or C playback reaches from this entry; none: it plays to the end
    const next = hit?.to != null && hit.to < len ? hit.to : oi + 1, at = hit?.at ?? 0;
    return [next, at < rowsOf(next) ? at : 0, Math.max(1, (hit ? hit.row + 1 : rowsOf(oi)) - row)];
  };
  // The positions entered, one bit each: order × 256 + entry row (an entry row is a C's, below 256).
  const seen = new Uint8Array(Math.ceil(len * 256 / 8));
  let oi = 0, row = 0, walked = 0;
  while (oi < len) {
    const key = oi * 256 + row;
    if (seen[key >> 3] & (1 << (key & 7))) {
      // Round the cycle once from here: somewhere in it the order goes back (or stays), and that B
      // is the loop. A cycle cannot only go forward, so the walk finds one.
      let [o, r] = [oi, row];
      for (;;) {
        const [no, nr] = step(o, r);
        if (no <= o) return { loop: { from: o, to: no, row: nr }, cut: false };
        [o, r] = [no, nr];
      }
    }
    seen[key >> 3] |= 1 << (key & 7);
    let played;
    [oi, row, played] = step(oi, row);
    walked += played;
    if (walked > PREVIEW.rows) return { loop: null, cut: true };
  }
  return { loop: null, cut: false };
}
const loopOf = (json) => flowOf(json).loop;
// The rows a song's length estimate walks (estimateSeconds walks every row of every order).
const rowsPlayed = (json) => (json.order || []).reduce((n, i) => n + (json.patterns?.[i]?.rows ?? 0), 0);

// The info line's length, labelled with what it is: a song's estimate from its document
// (estimateSeconds: the order list once), a SID song's in the driver's frames, a module's as the
// engine reports it once it plays; a song or module whose flow comes back to a position it
// entered before loops forever (flowOf), so it says so, and where it jumps back to, instead of a
// time it never stops at.
function lengthText(info, module) {
  const loop = info.loop ? `loops forever: order ${info.loop.from} jumps back to order ${info.loop.to}${info.loop.row ? `, row ${info.loop.row}` : ''}` : '';
  if (module) {
    if (info.dur === undefined) return loop || (module === 'sid' ? 'length not known' : info.limited ? 'length not estimated: it shows once ▶ plays' : 'length shows once ▶ plays');
    return loop ? `${fmt(info.dur)} to the jump, then ${loop.replace('loops forever: ', 'it loops: ')}` : `${fmt(info.dur)} long`;
  }
  if (loop) return loop;
  if (info.dur === undefined) return info.unestimated ? `length not estimated: over ${PREVIEW.rows} rows to walk` : 'length not known';
  return `${info.estimated ? '~' : ''}${fmt(info.dur)} ${info.estimated ? 'estimated length' : 'long'}`;
}

// An Impulse Tracker module's patterns as song JSON (events written as the song format writes
// them), read from its headers and packed pattern data without decoding any sample: the pattern
// view shows a module this way before ▶, and libopenmpt's own grid replaces it once it plays.
// Returns { song, rest }: `song` has the first order's pattern decoded (one pattern: at most 64 KiB
// of packed data) and the others empty; rest() decodes the others into it when the module is
// within PREVIEW (true), and otherwise leaves them (false). Every pattern header is checked when
// the module is read, with it2json's refusals (1..1024 rows, data inside the file; unpackPattern's
// 64 channels and channel markers): a file it cannot read throws.
function itPatterns(buf) {
  const bytes = new Uint8Array(buf), view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (o) => view.getUint16(o, true), u32 = (o) => view.getUint32(o, true);
  const need = (o, n) => { if (o < 0 || o + n > bytes.length) throw new Error('truncated IT file'); };
  const text = (o, n) => { need(o, n); return latin1(bytes.subarray(o, o + n)).replace(/\0.*$/s, ''); };
  need(0, 0xC0);
  if (text(0, 4) !== 'IMPM') throw new Error('not an Impulse Tracker module');
  const ordNum = u16(0x20), insNum = u16(0x22), smpNum = u16(0x24), patNum = u16(0x26), special = u16(0x2E);
  let off = 0xC0;
  need(off, ordNum + 4 * (insNum + smpNum + patNum));
  const raw = bytes.subarray(off, off + ordNum), end = raw.indexOf(255);
  const order = [...raw.subarray(0, end < 0 ? raw.length : end)]; // --- ends the song
  off += ordNum;
  const pointer = (i) => u32(off + 4 * i);
  const patPtr = Array.from({ length: patNum }, (_, i) => pointer(insNum + smpNum + i));
  let firstData = bytes.length;
  for (let i = 0; i < insNum + smpNum + patNum; i++) { const p = pointer(i); if (p > 0 && p < firstData) firstData = p; }
  off += 4 * (insNum + smpNum + patNum);
  // Pattern and channel names: chunks after the edit history and MIDI configuration (parseIt's walk).
  if (special & 2 && off + 2 <= firstData) {
    const n = u16(off);
    if (off + 2 + 8 * n <= firstData && !/^(PNAM|CNAM)$/.test(text(off, 4))) off += 2 + 8 * n;
  }
  if (special & 8) off += 4896;
  let patternNames = [], channelNames = [];
  while (off + 8 <= firstData && /^[\x20-\x7e]{4}$/.test(text(off, 4))) {
    const id = text(off, 4), len = u32(off + 4);
    if (off + 8 + len > bytes.length) break;
    const names = (w) => Array.from({ length: Math.min(256, Math.floor(len / w)) }, (_, i) => text(off + 8 + i * w, w));
    if (id === 'PNAM') patternNames = names(32);
    else if (id === 'CNAM') channelNames = names(20);
    off += 8 + len;
  }
  // Every pattern's header, and the packed bytes of the distinct patterns (shared data counted once).
  const packedAt = new Map();
  const patterns = patPtr.map((p, i) => {
    const pattern = { rows: 64, channels: [] };
    if (patternNames[i]) pattern.name = patternNames[i];
    if (!p) return pattern; // a null pointer is an empty 64-row pattern
    need(p, 8);
    const len = u16(p), rows = u16(p + 2);
    if (rows < 1 || rows > 1024) throw new Error(`pattern ${i} has ${rows} rows (1..1024 supported)`);
    need(p + 8, len);
    pattern.rows = rows;
    packedAt.set(p, len);
    return pattern;
  });
  const decoded = new Map(); // pointer -> channels, so a shared pattern is unpacked once
  const decode = (i) => {
    const p = patPtr[i];
    if (!p) return;
    if (!decoded.has(p)) {
      const channels = [];
      for (const cell of unpackPattern(bytes.subarray(p + 8, p + 8 + packedAt.get(p)), patterns[i].rows, i)) {
        const ev = {};
        if (cell.note !== undefined) ev.note = cell.note < 120 ? noteName(cell.note) : cell.note === 255 ? '==' : cell.note === 254 ? '^^' : '~~~';
        if (cell.instrument) ev.instrument = cell.instrument - 1;
        const vol = cell.vol === undefined ? null : volName(cell.vol);
        if (vol) ev.vol = vol;
        if (cell.fx >= 1 && cell.fx <= 26) ev.fx = String.fromCharCode(64 + cell.fx) + cell.param.toString(16).toUpperCase().padStart(2, '0');
        if (!Object.keys(ev).length) continue;
        while (channels.length <= cell.ch) channels.push({});
        channels[cell.ch][cell.row] = ev;
      }
      decoded.set(p, channels);
    }
    patterns[i].channels = decoded.get(p);
  };
  if (order.length && order[0] < patterns.length) decode(order[0]); // what the view shows first
  const channelnames = {};
  channelNames.forEach((n, c) => { if (n) channelnames[c] = n; });
  let message = '';
  if (special & 1 && u16(0x36)) message = text(u32(0x38), Math.min(u16(0x36), 8000)).replace(/\r\n?/g, '\n');
  const song = { title: text(4, 26), message, channelnames, patterns, order };
  const packed = [...packedAt.values()].reduce((a, b) => a + b, 0);
  const within = order.length <= PREVIEW.orders && packed <= PREVIEW.cells;
  return { song, within, rest: () => { if (!within) return false; patterns.forEach((_, i) => decode(i)); return true; } };
}

// What ⬇ json writes for a song.
export const songFileText = (json) => JSON.stringify(json, null, 1);
const utf8Length = (text) => new TextEncoder().encode(text).length;
const mib = (bytes) => +(bytes / (1024 * 1024)).toFixed(2);
// The fewest bytes one more sample value adds to a saved song: a "0" on its own line, at the
// depth of samples[i].channels[c][k].
const VALUE_BYTES = songFileText({ samples: [{ channels: [[0, 0]] }] }).length - songFileText({ samples: [{ channels: [[0]] }] }).length;

// A WAV file (bytes) as an instrument definition for the song `json`. The song keeps a WAV as
// its sample values (about 20 bytes of JSON each), and the page opens song files of at most
// `limit` bytes, so a WAV that would make the saved song larger is refused with an Error that
// says how much would fit. Huge files are refused from the header, before decoding.
// `loop`: a single-cycle loop, tuned so the whole file is one cycle at middle C.
export function wavInstrument(bytes, { name, loop = false, json, limit = MAX_SONG_JSON_BYTES }) {
  const head = readWavHeader(bytes);
  if (head.frames * head.channels * VALUE_BYTES > limit - utf8Length(songFileText(json))) throw tooLong(head.frames / head.samplerate, limit);
  const wav = readWav(bytes);
  const def = { name, samplerate: wav.samplerate, channels: wav.channels, volume: loop ? 32 : 48 };
  if (loop) {
    const n = wav.channels[0].length;
    def.loop = { start: 0, end: n };
    def.c5speed = Math.round(n * MIDDLE_C);
  }
  checkRoom(json, def, limit);
  return def;
}
// Throws (wavInstrument's Error) unless the song `json` with the PCM sample `def` appended still
// saves within `limit`. The page checks again right before it adds the sample: the song may
// have grown while the sample was being validated (another import, an undo).
export function checkRoom(json, def, limit = MAX_SONG_JSON_BYTES) {
  const songBytes = utf8Length(songFileText(json));
  const room = limit - songBytes;
  const added = utf8Length(songFileText({ ...json, samples: [...(json.samples ?? []), def] })) - songBytes;
  const seconds = def.channels[0].length / def.samplerate;
  if (added > room) throw tooLong(seconds, limit, Math.floor(10 * seconds * room / added) / 10);
}
const tooLong = (seconds, limit, fitSeconds = 0) => new Error(`too long to keep in the song (${+seconds.toFixed(1)} s of audio): ` +
  `saved, the song would be over the ${mib(limit)} MiB a song file can have` + (fitSeconds > 0 ? `; about ${fitSeconds} s of it would fit` : ''));

// A PSID file that is not one of ours: no patterns to show, so no position either.
function sidFile(buf) {
  const psid = new Uint8Array(buf.slice(0));
  const text = (at) => latin1(psid.slice(at, at + 32)).replace(/\0.*$/s, '');
  const tracker = ['PSID', text(0x36), text(0x56)].filter(Boolean).join(' · ');
  return { psid, org: null, meta: { title: text(0x16), tracker, totalPatterns: 0, totalOrders: 0, song: { channels: [], patterns: [], orders: [] } } };
}

const CSS = `
.ct { --panel: #151821; --panel2: #1b1f2b; --text: #d7dae0; --dim: #6b7280; --accent: #4fc1ff; --edit: #e0a458;
  display: flex; flex-direction: column; gap: .6rem; min-height: 0; height: 100%; color: var(--text);
  font: 13px/1.45 ui-monospace, "SF Mono", Menlo, monospace; overflow-y: auto; }
/* The panels keep their height and the pattern view takes the rest, but never less than
   GRID_MIN_ROWS rows: when the panels (edit mode, a narrow window) leave less, the tracker scrolls. */
.ct > * { flex-shrink: 0; }
.ct h1 { font-size: .95rem; letter-spacing: .12em; color: var(--accent); margin: 0; }
.ct .panel { background: var(--panel); border-radius: 8px; padding: .5rem .75rem; }
.ct .row { display: flex; gap: .6rem; align-items: center; flex-wrap: wrap; }
.ct button { background: #232838; color: var(--text); border: 1px solid #333a4d;
  border-radius: 6px; padding: .3rem .8rem; font: inherit; cursor: pointer; }
.ct button:hover { border-color: var(--accent); }
.ct button.on { border-color: var(--edit); color: var(--edit); }
.ct button:disabled { opacity: .4; cursor: default; }
.ct input[type=text], .ct input[type=number], .ct select { background: #0a0c10; color: var(--text); border: 1px solid #333a4d;
  border-radius: 6px; padding: .3rem .5rem; font: inherit; }
.ct input[type=range] { accent-color: var(--accent); }
.ct .slider { display: inline-flex; align-items: center; gap: .2rem; }
.ct button.reset { padding: 0 .3rem; font-size: 11px; line-height: 1.4; }
.ct label { color: var(--dim); font-size: 11px; }
.ct [hidden] { display: none !important; }
.ct [data-ct=pos] { color: var(--accent); min-width: 15ch; }
.ct [data-ct=editState] { color: var(--edit); font-size: 11px; }
.ct [data-ct=order] { display: flex; gap: 3px; flex-wrap: wrap; }
.ct .ord { min-width: 26px; text-align: center; padding: 2px 4px; border-radius: 4px;
  background: var(--panel2); color: var(--dim); font-size: 11px; cursor: pointer; border: 1px solid transparent; }
.ct .ord.cur { color: #fff; border-color: var(--accent); background: #1e3a52; }
.ct .ord.sel { border-color: var(--edit); }
.ct [data-ct=scope] { width: 100%; height: 48px; display: block; border-radius: 8px; background: var(--panel); }
.ct [data-ct=patwrap] { flex: 1 1 0; min-height: ${LAYOUT.headH + GRID_MIN_ROWS * LAYOUT.rowH}px; position: relative; }
.ct [data-ct=pat] { width: 100%; height: 100%; display: block; border-radius: 8px; background: var(--panel); outline: none; }
.ct [data-ct=pat]:focus-visible { box-shadow: 0 0 0 2px var(--accent); }
.ct [data-ct=meta] { color: var(--dim); font-size: 11px; white-space: pre-wrap; max-height: 44px; overflow-y: auto; }
.ct [data-ct=admission] { color: #f2b8b5; font-size: 11px; white-space: pre-wrap; max-height: 88px; overflow-y: auto;
  border-left: 3px solid #e06c75; }
.ct [data-ct=convert], .ct [data-ct=report] { border-left: 3px solid var(--edit); font-size: 12px; }
.ct [data-ct=convert] { display: flex; gap: .4rem .6rem; align-items: center; flex-wrap: wrap; }
.ct [data-ct=convertText] { flex: 1 1 40ch; }
.ct [data-ct=report] { max-height: 30vh; overflow-y: auto; }
.ct [data-ct=report]:focus-visible { box-shadow: 0 0 0 2px var(--accent); outline: none; }
.ct [data-ct=reportList] { margin: .3rem 0 0; padding-left: 1.4rem; color: var(--dim); font-size: 11px; }
.ct [data-ct=instBar], .ct [data-ct=structBar], .ct [data-ct=sidBar], .ct [data-ct=keyHelp] { display: none; }
.ct [data-ct=instBar].show, .ct [data-ct=structBar].show, .ct [data-ct=sidBar].show { display: flex; }
.ct [data-ct=structBar] { padding: .35rem .6rem; gap: .45rem .8rem; font-size: 11px; }
.ct [data-ct=structBar] .grp { display: inline-flex; align-items: center; gap: .3rem; flex-wrap: wrap; }
.ct [data-ct=structBar] button { padding: .18rem .45rem; font-size: 11px; }
.ct [data-ct=structBar] input[type=text], .ct [data-ct=structBar] input[type=number], .ct [data-ct=structBar] select {
  padding: .16rem .35rem; font-size: 11px; }
.ct [data-ct=keyHelp].show { display: block; color: var(--dim); font-size: 11px; }
.ct [data-ct=sidStats] { color: var(--dim); font-size: 11px; }
.ct [data-ct=toolbar] { display: contents; }
`;

const TEMPLATE = `<style>${CSS}</style>
<div class="ct" data-ct="root">
<div class="row" style="justify-content: space-between">
  <h1>COZY_TRACKER <span data-ct="title"></span></h1>
  <span data-ct="editState"></span>
  <span data-ct="pos">${NO_POS}</span>
</div>
<div class="panel row">
  <button data-ct="play" title="play / resume">▶</button>
  <button data-ct="pause" title="pause (space)">⏸</button>
  <button data-ct="stop" title="stop">■</button>
  <button data-ct="edit" title="toggle edit mode (json songs; an .it module converts to one first)">✎ edit</button>
  <input type="range" data-ct="seek" aria-label="seek" min="0" max="100" step="0.1" value="0" style="flex:2; min-width:100px">
  <label>vol <input type="range" data-ct="vol" aria-label="volume" aria-valuetext="100%" min="0" max="1" step="0.01" value="${VOLUME_DEFAULT_POS}" style="width:60px"></label>
  <span class="slider"><label>tempo <input type="range" data-ct="tempo" aria-label="tempo" min="0.5" max="2" step="0.05" value="1" style="width:60px" title="tempo ×1 (double-click resets)"></label><button
    class="reset" data-ct="tempoReset" aria-label="reset tempo to normal" title="reset tempo to ×1">↺</button></span>
  <span class="slider"><label>pitch <input type="range" data-ct="pitch" aria-label="pitch" min="0.5" max="2" step="0.05" value="1" style="width:60px" title="pitch ×1 (double-click resets)"></label><button
    class="reset" data-ct="pitchReset" aria-label="reset pitch to normal" title="reset pitch to ×1">↺</button></span>
  <span data-ct="toolbar"></span>
</div>
<div class="panel" data-ct="convert" role="region" aria-label="convert this module to an editable song">
  <span data-ct="convertText" aria-live="polite"></span>
  <button data-ct="convertGo">convert to an editable song</button>
  <button data-ct="convertCancel">cancel</button>
</div>
<div class="panel" data-ct="report" role="region" aria-label="what did not carry over from the module" tabindex="-1">
  <div class="row"><span data-ct="reportHead"></span><span style="flex:1"></span><button data-ct="reportClose"
    aria-label="dismiss the conversion report">✕ dismiss</button></div>
  <ul data-ct="reportList"></ul>
</div>
<div class="panel row" data-ct="instBar">
  <label>instrument <select data-ct="instSel" aria-label="instrument" style="min-width:180px"></select></label>
  <input type="text" data-ct="instPath" aria-label="sample path" placeholder="samples/….wav" style="flex:1; min-width:160px">
  <label data-ct="instLoopLabel"><input type="checkbox" data-ct="instLoop" checked> single-cycle loop</label>
  <button data-ct="instAdd">+ add</button>
  <input type="file" data-ct="instFile" aria-label="add wav instrument" accept=".wav" style="font-size:11px; max-width:160px">
  <button data-ct="instDel">✕ remove</button>
  <span style="flex:1"></span>
  <button data-ct="dlJson">⬇ json</button>
  <button data-ct="dlIt">⬇ .it</button>
</div>
<div class="panel row" data-ct="structBar">
  <span class="grp">
    <label>ord <select data-ct="ordPat" aria-label="pattern for selected order"></select></label>
    <button data-ct="ordAdd" title="insert an order slot after the selected one">+ slot</button>
    <button data-ct="ordLeft" title="move selected order slot left" aria-label="move order left">←</button>
    <button data-ct="ordRight" title="move selected order slot right" aria-label="move order right">→</button>
    <button data-ct="ordDel" title="remove selected order slot">✕ slot</button>
  </span>
  <span class="grp">
    <button data-ct="patAdd" title="add a blank pattern and insert it into the order">+ pat</button>
    <button data-ct="patDup" title="duplicate this pattern and insert it into the order">⧉ dup</button>
    <button data-ct="patDel" title="delete this pattern">✕ pat</button>
    <label>rows <input type="number" data-ct="patRows" aria-label="pattern rows" min="1" max="1024" style="width:6.5ch"></label>
    <input type="text" data-ct="patName" aria-label="pattern name" placeholder="pattern name" style="width:12ch">
  </span>
  <span class="grp">
    <label>track <input type="text" data-ct="chName" aria-label="track name" placeholder="track name" style="width:11ch"></label>
    <button data-ct="chAdd" title="add a track (channel)">+ track</button>
    <button data-ct="chDel" title="remove current track (channel)">✕ track</button>
  </span>
  <span class="grp">
    <label data-ct="bpmWrap">BPM <input type="number" data-ct="songBpm" aria-label="song BPM" min="32" max="255" style="width:6ch"></label>
    <label data-ct="ticksWrap">spd <input type="number" data-ct="songTicks" aria-label="song speed (ticks per row)" min="1" max="255" style="width:5.5ch"></label>
    <label data-ct="sidSpeedWrap">spd <input type="number" data-ct="sidSpeed" aria-label="SID speed (frames per row)" min="2" max="255" style="width:5.5ch"></label>
  </span>
  <span class="grp">
    <label>vol <input type="text" data-ct="cellVol" aria-label="cell volume, decimal" placeholder="v48" maxlength="3" style="width:5.5ch" title="volume column in decimal, as the grid shows it and the song saves it: v00–v64 volume, p00–p64 pan, a0–h9 slides; a bare number is a volume; blank clears"></label>
    <label>fx <input type="text" data-ct="cellFx" aria-label="cell effect, hex" placeholder="H44" maxlength="3" style="width:5.5ch" title="effect: a letter and two hex digits, as the grid shows it and the song saves it (e.g. A06, D0F, H44, J37); blank clears"></label>
  </span>
</div>
<div class="panel" data-ct="keyHelp">keys: z s x d c v g b h n j m = C..B · q 2 w 3 e … = octave up · i 9 o 0 p = two up ·
  a = note off (===) · 1 = note cut (^^^) · Delete = remove · ; / ' = edit vol / fx ·
  arrows/PgUp/PgDn = cursor · Tab / Shift+Tab = next / previous track (past the last / first leaves the grid) ·
  [ ] = octave · - = = prev/next order · Space = play ·
  Ctrl/Cmd+Z = undo · Shift+Ctrl/Cmd+Z = redo · Ctrl/Cmd+S = save</div>
<div class="panel row" data-ct="sidBar">
  <label>SID <select data-ct="sidModel" aria-label="SID model"><option value="6581">6581</option><option value="8580">8580</option></select></label>
  <span data-ct="sidSfx" class="row"></span>
  <span style="flex:1"></span>
  <span data-ct="sidStats"></span>
  <button data-ct="dlSid">⬇ .sid</button>
  <button data-ct="dlPrg" title="load address + driver + song, for a game">⬇ .prg</button>
</div>
<div class="panel"><div data-ct="order"></div></div>
<canvas data-ct="scope"></canvas>
<div data-ct="patwrap">
  <canvas data-ct="pat" tabindex="0" aria-label="pattern view; scroll sideways or drag to see more channels"></canvas>
</div>
<div class="panel" data-ct="meta" aria-live="polite"></div>
<div class="panel" data-ct="admission" aria-live="polite" hidden></div>
</div>`;

// fetchBase (public mode): the URL a song's `file` samples and the SID driver (sid/) are fetched
// under; the page's origin by default. The local preview (tools/preview.js) serves the project
// under /project/.
export function mountTracker(container, { mode = 'public', assets, sidDriver, onDirtyChange, onSaveRequest, onExportRequest,
  onAdmissionChange, muted = false, loadForPlay, globalKeys = false, fetchBase } = {}) {
  if (mode !== 'public' && mode !== 'hosted') throw new Error(`unknown tracker mode: ${mode}`);
  const hosted = mode === 'hosted';
  container.innerHTML = TEMPLATE;
  const parts = new Map();
  const $ = (name) => {
    if (!parts.has(name)) parts.set(name, container.querySelector(`[data-ct="${name}"]`));
    return parts.get(name);
  };
  const previewer = createPreviewCompiler();
  const previewOptions = (a = assets) => hosted ? { mode: 'hosted', assets: a, sidDriver } : { mode: 'public', fetchBase: fetchBase ?? location.origin + '/' };
  $('meta').textContent = hosted ? 'no song loaded'
    : 'nothing loaded — Load a URL or drop a file: .json songs edit, .it modules play and convert to editable songs, .mod .xm .s3m .sid play';
  $('convert').hidden = $('report').hidden = true;
  let converter = null; // createModuleConverter(), made by the first conversion (a worker per conversion)
  if (hosted) for (const name of SAMPLE_CONTROLS) $(name).hidden = true; // file and raw samples are not hosted
  if (hosted && !onExportRequest) for (const name of ['dlJson', 'dlIt', 'dlSid', 'dlPrg']) $(name).hidden = true;
  $('patRows').setAttribute('max', hosted ? HOSTED_LIMITS.maxRows : 1024);

  // ---------- player state ----------
  let player = null, started = false, paused = false, seeking = false;
  const players = { it: null, sid: null }; // created on first play or audition; `player` is the active one
  let volume = 1;
  const factors = { tempo: 1, pitch: 1 }; // the tempo and pitch sliders (setFactor)
  const effVol = () => muted ? 0 : volume;
  if (muted) { $('vol').value = 0; $('vol').disabled = true; $('vol').title = 'muted'; $('vol').setAttribute('aria-valuetext', 'muted'); }
  let chScroll = 0;         // first visible channel when the pattern is wider than the view
  let grid = null;          // channels[], patterns[{rows:[[cell,…]]}], orders[]: from the JSON, or the worklet's meta.song
  let orders = [];
  let info = null;          // the info line: title, tracker, totalPatterns, totalOrders, dur, loop, message
  let moduleNote = '';      // a module not played yet: what the info line says first (loadModule)
  let engineDur;            // the engine's length of the song's module it plays (the seek bar's range)
  let vuAt = 0;             // when the engine last reported levels (Date.now())
  let cur = { order: 0, pattern: 0, row: 0, pos: 0 };
  let dispRow = 0;
  let vu = [], vuDisp = [];
  let scopeData = null;
  let chMute = [], chSolo = null; // per-channel mute + solo state
  const tracksOut = new Map(); // 'from>to' document versions -> { mute, solo } of the track removed between them
  let docSeen;                 // the document version the view last caught up with

  // ---------- document state ----------
  let doc = null, docName = null, unsubscribe = null;
  let version = 0;          // bumps on every document change (undo and redo included)
  let compiledNode = -1, compiledModule = null; // the cached module and the version it was built from
  let playingNode = null;   // the version the engine is playing (null when stopped)
  let binary = null;        // { buf, sid, name }: a module file, no JSON
  let sidModelChosen = false; // a .sid file: the user picked a model, not the header's
  let loadId = 0;           // bumps on every load; engine events of an earlier load are stale
  let lastDirty = false;
  let editMode = false;
  let cursor = { row: 0, ch: 0 };
  let selOrder = 0;         // selected order slot (which pattern we edit/play)
  let octave = 5;
  let curInst = 0;
  let destroyed = false;
  let admission = null;     // hosted: { ok, errors }, the newest result shown; public: null
  let admissionNode = -1;   // the version `admission` judged (-1: none, or its check failed)
  let admissionChecking = false, admissionTimer = 0, admissionCheck = null, lastAdmission = '';
  let conversion = null;    // the module conversion in flight: { promise, cancel }

  const playing = () => started && !paused;
  // Edits the playing module lacks (or, when stopped, the cached module lacks).
  const stale = () => !!doc && (started ? playingNode : compiledNode) !== version;
  const effMuted = (c) => chSolo !== null ? c !== chSolo : !!chMute[c];
  function applyMutes() {
    if (!player || !grid) return;
    grid.channels.forEach((_, c) => player.setChannelMute(c, effMuted(c)));
  }
  function toggleMute(c) { chMute[c] = !chMute[c]; applyMutes(); }
  function toggleSolo(c) { chSolo = chSolo === c ? null : c; applyMutes(); }
  function resetChannels(n) {
    vu = []; vuDisp = new Array(n).fill(0); chMute = new Array(n).fill(false); chSolo = null;
    tracksOut.clear(); docSeen = doc?.version;
  }

  // The info line. A module that has not played yet leads with what it is waiting for (moduleNote).
  function showInfo() {
    if (!info) return;
    $('meta').textContent = (moduleNote ? moduleNote + '\n' : '') +
      `${info.tracker || '?'} · ${grid ? grid.channels.length : 0}ch · ${info.totalPatterns} patterns · ${info.totalOrders} orders · ` +
      lengthText(info, binary && (binary.sid ? 'sid' : 'module')) +
      (info.message ? `\n${info.message.replace(/\n+/g, ' — ')}` : '');
    $('seek').max = (doc ? engineDur : undefined) || info.dur || 100; // the seek bar is the engine's
  }
  // A song's length follows its edits: the estimate again after a change to its order list,
  // patterns, tracks or tempo, or to a cell's A, T, B or C (estimateSeconds is cheap: one walk).
  // The cells ('pattern:row:channel') whose effect is A, T, B or C: an edit to one of them, or one
  // that writes such an effect, changes the length.
  let timingCells = new Set();
  function indexTiming() {
    timingCells = new Set();
    (doc?.json.patterns || []).forEach((p, pi) => (p.channels || []).forEach((ch, c) => {
      for (const [r, ev] of Object.entries(ch || {})) if (isTiming(ev)) timingCells.add(`${pi}:${r}:${c}`);
    }));
  }
  function refreshLength() {
    if (!doc || !info) return;
    indexTiming();
    try {
      const { loop, cut } = flowOf(doc.json);
      const unestimated = rowsPlayed(doc.json) > PREVIEW.rows || cut; // estimateSeconds walks every row played
      info = { ...info, unestimated, dur: unestimated ? undefined : estimateSeconds(doc.json), loop };
    }
    catch { info = { ...info, dur: undefined, loop: null }; }
    engineDur = undefined; // the module the engine timed is not this version any more
  }

  function initPlayer(kind) {
    const created = player = players[kind] = kind === 'sid' ? new SidPlayer() : new ChiptuneJsPlayer({ repeatCount: -1 });
    created.setVol(effVol()); // before anything can play
    bufCache = new WeakMap(); // audition buffers belong to a context
    created.ready = new Promise((resolve, reject) => {
      created.onInitialized(resolve);
      created.onError((e) => { if (e?.type === 'Init') reject(new Error('audio engine failed to start')); });
    });
    created.ready.catch(() => {
      if (players[kind] === created) players[kind] = null;
      if (player === created) player = null;
      created.context.close().catch(() => {});
    });
    // Each play() counts until its metadata (or load error) arrives (pagePlays, not a name an
    // engine uses for itself: SidPlayer has its own loads): progress meanwhile is from the
    // module being replaced, and metadata of a superseded play() is stale. loadId marks which
    // load the last play() was for.
    created.pagePlays = 0;
    const play = created.play.bind(created);
    created.play = (module) => { created.pagePlays++; created.loadId = loadId; play(module); };
    const loaded = () => { created.pagePlays = Math.max(0, created.pagePlays - 1); };
    const current = () => player === created && !created.pagePlays && created.loadId === loadId;
    created.onInitialized(() => {
      if (created.processNode) created.processNode.onprocessorerror = (e) => console.error('worklet processor died', e);
      created.analyser = created.context.createAnalyser();
      created.analyser.fftSize = 2048;
      scopeData = new Float32Array(created.analyser.fftSize);
      created.gain.connect(created.analyser);
    });
    // Only the active engine (`player`) may update the view: a late event from an engine
    // that was switched away from must not overwrite the other engine's song.
    created.onError((e) => {
      if (e?.type === 'ptr' || e?.load) loaded(); // the module was rejected: no metadata follows
      if (player !== created) return;
      $('meta').textContent = 'error: ' + (e?.type === 'ptr' ? 'not a playable module' : e?.type ?? 'unknown');
    });
    created.onMetadata((meta) => {
      loaded();
      if (!current()) return;
      if (doc) { // a JSON song keeps its own grid and its estimated length; the seek bar takes the engine's
        if (!isSidSong(doc.json)) {
          info = { ...info, tracker: meta?.tracker || info.tracker };
          engineDur = playingNode === version ? meta?.dur : undefined;
        }
      } else {
        grid = meta?.song?.patterns ? meta.song : { channels: meta?.song?.channels || [], patterns: [], orders: [] };
        grid.channels ??= [];
        grid.orders ??= [];
        orders = grid.orders.map((o) => o.pat);
        info = { ...(meta || {}), loop: info?.loop ?? null }; // the loop the module's patterns showed at load
        moduleNote = '';
        $('title').textContent = '· ' + (meta?.title || '(untitled)');
        // The grid the load showed had these tracks: mute and solo set before ▶ stay.
        if (grid.channels.length !== chMute.length) resetChannels(grid.channels.length);
        buildOrderStrip();
      }
      showInfo();
      applyMutes(); // the worklet resets mutes on every new module
    });
    created.onProgress((d) => {
      if (!started || !current()) return;
      cur = d;
      vu = d.vu || [];
      vuAt = Date.now();
      $('pos').textContent = `${fmt(d.pos)} · ord ${d.order}/${orders.length - 1} · row ${String(d.row).padStart(2, '0')}`;
      if (!seeking) $('seek').value = d.pos;
      if (editMode && selOrder !== d.order && !activeInput()) {
        selOrder = d.order;
        syncStructureControls();
        syncCellInputs();
      }
      markOrder(d.order);
    });
  }

  // ---------- order strip ----------
  function buildOrderStrip() {
    const el = $('order');
    el.innerHTML = '';
    orders.forEach((pat, i) => {
      const d = document.createElement('div');
      d.className = 'ord';
      d.textContent = pat;
      const pName = grid?.patterns?.[pat]?.name;
      d.title = `order ${i} → pattern ${pat}${pName ? ` (${pName})` : ''}`;
      d.onclick = () => {
        selOrder = i;
        cursor.row = 0;
        if (player && started) player.setOrderRow(i, 0);
        markOrder(cur.order);
        syncStructureControls();
        syncCellInputs();
      };
      el.appendChild(d);
    });
    markOrder(cur.order);
  }
  function markOrder(o) {
    [...$('order').children].forEach((d, i) => {
      d.classList.toggle('cur', i === o && started);
      d.classList.toggle('sel', editMode && i === selOrder);
    });
  }

  // ---------- canvases ----------
  const patC = $('pat'), scopeC = $('scope');
  function fitCanvas(c) {
    const r = c.getBoundingClientRect();
    const dpr = devicePixelRatio || 1;
    if (c.width !== Math.round(r.width * dpr) || c.height !== Math.round(r.height * dpr)) {
      c.width = Math.round(r.width * dpr); c.height = Math.round(r.height * dpr);
    }
    return { w: r.width, h: r.height, dpr };
  }

  // The viewed pattern's visible rows and channels, drawn every frame: a long, wide pattern costs
  // only what is on screen (no off-screen canvas; grid rows are built when first drawn).
  function drawRows(ctx, pat, w, h, chW, first, visible, nCh) {
    const { rowH, headH, rowNumW } = LAYOUT;
    const centerY = headH + (h - headH) / 2;
    const top = Math.max(0, Math.floor(dispRow - (centerY - headH) / rowH) - 1);
    const bottom = Math.min(pat.rows.length - 1, Math.ceil(dispRow + (h - centerY) / rowH) + 1);
    const last = Math.min(nCh, first + visible + 1);
    ctx.font = `${Math.min(13, chW / 9.2)}px ui-monospace, Menlo, monospace`;
    ctx.textBaseline = 'middle';
    const charW = ctx.measureText('0').width; // monospace: a segment and its space advance by length + 1
    for (let r = top; r <= bottom; r++) {
      const y = centerY + (r - dispRow) * rowH;
      if (r % 16 === 0) { ctx.fillStyle = 'rgba(255,255,255,.05)'; ctx.fillRect(0, y - rowH / 2, w, rowH); }
      else if (r % 4 === 0) { ctx.fillStyle = 'rgba(255,255,255,.02)'; ctx.fillRect(0, y - rowH / 2, w, rowH); }
      ctx.fillStyle = r % 4 === 0 ? '#9aa3b5' : '#525a6b';
      ctx.textAlign = 'right';
      ctx.fillText(String(r).padStart(2, '0'), rowNumW - 6, y);
      ctx.textAlign = 'left';
      const row = pat.rows[r];
      for (let ch = first; ch < last; ch++) {
        const x = rowNumW + (ch - first) * chW + 6;
        const cell = row[ch] || '';
        const empty = !cell.trim() || /^[.\s]+$/.test(cell);
        if (empty) { ctx.fillStyle = 'rgba(120,130,150,.18)'; ctx.fillText('···', x, y); continue; }
        let dx = 0;
        for (let seg = 0; seg < SEG.length; seg++) {
          const part = seg === 2 ? volDecimal(cell.slice(SEG[seg][0], SEG[seg][1])) : cell.slice(SEG[seg][0], SEG[seg][1]);
          if (part.trim() && !/^[.]+$/.test(part.trim())) {
            ctx.fillStyle = SEGCOLOR(seg, ch);
            ctx.fillText(part, x + dx, y);
          }
          dx += (part.length + 1) * charW;
        }
      }
    }
  }

  function viewPattern() {
    if (!grid || !grid.patterns?.length) return 0;
    const p = editMode ? (orders[selOrder] ?? 0) : cur.pattern;
    return Math.min(p, grid.patterns.length - 1);
  }

  // Channels keep a readable minimum width; wider songs scroll sideways.
  function channelView(w, nCh) {
    const { rowNumW } = LAYOUT;
    const chW = Math.max(112, (w - rowNumW - 8) / nCh);
    const visible = Math.max(1, Math.floor((w - rowNumW) / chW));
    const maxFirst = Math.max(0, nCh - visible);
    if (editMode) { // keep the edit cursor on screen
      if (cursor.ch < chScroll) chScroll = cursor.ch;
      if (cursor.ch >= chScroll + visible) chScroll = cursor.ch - visible + 1;
    }
    chScroll = Math.max(0, Math.min(maxFirst, Math.round(chScroll)));
    return { chW, first: chScroll, visible, maxFirst };
  }

  function drawPattern() {
    const { w, h, dpr } = fitCanvas(patC);
    const ctx = patC.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    if (!grid || !grid.patterns || !grid.patterns.length) {
      // A module only the worklet reads (MOD, XM, S3M): say where its patterns are, not a blank area.
      if (binary && !binary.sid) {
        ctx.fillStyle = '#9aa3b5'; ctx.font = '13px ui-monospace, Menlo, monospace';
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText('press ▶ to see the patterns', w / 2, h / 2);
      }
      return;
    }
    if (editMode) clampCursor(); // the viewed pattern follows playback and the order strip

    const patIdx = viewPattern();
    const nCh = grid.channels.length;
    const { rowH, headH, rowNumW } = LAYOUT;
    const { chW, first, visible, maxFirst } = channelView(w, nCh);

    const target = (editMode && !playing()) ? cursor.row : cur.row;
    dispRow += (target - dispRow) * 0.35;
    if (Math.abs(target - dispRow) > 12) dispRow = target;

    const centerY = headH + (h - headH) / 2;

    drawRows(ctx, grid.patterns[patIdx], w, h, chW, first, visible, nCh); // the header covers rows above it

    // playhead band
    const phY = centerY;
    const grad = ctx.createLinearGradient(0, phY - rowH, 0, phY + rowH);
    const col = editMode && !playing() ? '224,164,88' : '79,193,255';
    grad.addColorStop(0, `rgba(${col},0)`);
    grad.addColorStop(0.5, `rgba(${col},.14)`);
    grad.addColorStop(1, `rgba(${col},0)`);
    ctx.fillStyle = grad;
    ctx.fillRect(0, phY - rowH, w, rowH * 2);
    ctx.fillStyle = `rgba(${col},.9)`;
    ctx.fillRect(0, phY - rowH / 2, 3, rowH);
    ctx.fillRect(w - 3, phY - rowH / 2, 3, rowH);

    // edit cursor cell
    if (editMode) {
      const cy = centerY + (cursor.row - dispRow) * rowH;
      const cx = rowNumW + (cursor.ch - first) * chW;
      ctx.strokeStyle = 'rgba(224,164,88,.95)';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(cx + 2, cy - rowH / 2 + 1, chW - 6, rowH - 2);
    }

    // header
    ctx.fillStyle = '#11141c';
    ctx.fillRect(0, 0, w, headH);
    ctx.strokeStyle = 'rgba(255,255,255,.08)';
    ctx.beginPath(); ctx.moveTo(0, headH - .5); ctx.lineTo(w, headH - .5); ctx.stroke();
    // Levels are live while the engine plays and keeps reporting: stopped, paused or silent for
    // more than a moment, the meters fall to zero.
    const live = playing() && Date.now() - vuAt < VU_HOLD_MS;
    for (let c = first; c < Math.min(nCh, first + visible + 1); c++) {
      const x = rowNumW + (c - first) * chW + 6;
      const chMuted = effMuted(c);
      const level = live && vu[c] ? Math.min(1, (vu[c].left + vu[c].right) / 1.6) : 0;
      vuDisp[c] = Math.max(level, (vuDisp[c] || 0) * 0.88);
      if (vuDisp[c] < 0.01) vuDisp[c] = 0;
      ctx.fillStyle = 'rgba(255,255,255,.07)';
      ctx.fillRect(x, headH - 10, chW - 14, 5);
      ctx.fillStyle = chColor(c, 60, chMuted ? 0.25 : 0.95);
      ctx.shadowColor = chColor(c, 60, .9); ctx.shadowBlur = chMuted ? 0 : vuDisp[c] * 10;
      ctx.fillRect(x, headH - 10, (chW - 14) * vuDisp[c], 5);
      ctx.shadowBlur = 0;
      ctx.fillStyle = editMode && c === cursor.ch ? '#e0a458' : chColor(c, 72, chMuted ? 0.35 : 1);
      ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
      ctx.font = `bold 11px ui-monospace, Menlo, monospace`;
      ctx.fillText((grid.channels[c] || `ch ${c}`).slice(0, Math.floor((chW - 40) / 7)), x, headH - 16);
      // M / S buttons
      for (const [i, [label, on, color]] of [['M', chMute[c], '#e05a5a'], ['S', chSolo === c, '#e0c058']].entries()) {
        const bx = x + chW - 44 + i * 16;
        ctx.fillStyle = on ? color : 'rgba(255,255,255,.08)';
        ctx.fillRect(bx, 5, 13, 13);
        ctx.fillStyle = on ? '#0d0f14' : 'rgba(255,255,255,.45)';
        ctx.font = `bold 9px ui-monospace, Menlo, monospace`;
        ctx.fillText(label, bx + 3.5, 15);
      }
    }
    ctx.fillStyle = '#11141c'; // mask a partly visible channel under the row numbers
    ctx.fillRect(0, 0, rowNumW, headH);
    if (maxFirst > 0) { // horizontal scroll indicator
      const trackW = w - rowNumW;
      ctx.fillStyle = 'rgba(255,255,255,.06)';
      ctx.fillRect(rowNumW, h - 4, trackW, 4);
      ctx.fillStyle = 'rgba(79,193,255,.7)';
      ctx.fillRect(rowNumW + trackW * first / nCh, h - 4, trackW * visible / nCh, 4);
    }
  }

  function drawScope() {
    const { w, h, dpr } = fitCanvas(scopeC);
    const ctx = scopeC.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const analyser = player?.analyser;
    if (!analyser) return;
    analyser.getFloatTimeDomainData(scopeData);
    const grad = ctx.createLinearGradient(0, 0, w, 0);
    grad.addColorStop(0, '#4fc1ff'); grad.addColorStop(0.5, '#7ee787'); grad.addColorStop(1, '#e0a458');
    ctx.strokeStyle = grad;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    const step = scopeData.length / w;
    for (let x = 0; x < w; x++) {
      const v = scopeData[Math.floor(x * step)] || 0;
      const y = h / 2 - v * h * 0.46;
      x === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
    }
    ctx.stroke();
  }
  let frame = 0;
  (function loop() { if (destroyed) return; drawPattern(); drawScope(); frame = requestAnimationFrame(loop); })();

  // ---------- compile (preview worker) ----------
  // IT songs compile to the module's bytes, SID songs to what SidPlayer plays; failures throw.
  // `seconds` is the compile's duration estimate (or null). The JSON is copied when the request
  // is posted, so later edits are not part of it.
  async function compileJson(json, options = previewOptions()) {
    const r = await previewer.compile(json, options);
    if (!r.ok) throw Object.assign(new Error(r.errors.join('\n')), { admission: r.admission });
    const seconds = r.seconds ?? null;
    if (r.sid) {
      const result = { ...r.sid, prg: prgFromPsid(r.sid.psid) };
      const meta = { ...songInfo(json, seconds), song: { orders: (json.order || []).map((pat) => ({ pat })) } };
      return { module: { psid: r.sid.psid, org: r.sid.org, orderMap: r.sid.orderMap, meta, result }, seconds };
    }
    const it = r.it;
    return { module: it.byteOffset === 0 && it.byteLength === it.buffer.byteLength ? it.buffer : it.slice().buffer, seconds };
  }
  // The module of the current document version, compiled once.
  async function compiled() {
    if (compiledNode === version) return { module: compiledModule, node: version };
    const d = doc, node = version;
    const { module } = await compileJson(d.json);
    if (doc === d && version === node) { compiledModule = module; compiledNode = node; }
    return { module, node };
  }

  // ---------- SID songs ----------
  // The SID bar describes the module that is playing (or was just compiled).
  function showSidStats(module) {
    const result = module?.result;
    if (!result) return;
    $('sidStats').textContent = sidReport(result).split('\n')[0] + (result.warnings.size ? ` · ${result.warnings.size} warnings` : '');
    $('sidStats').title = sidReport(result);
  }
  function updateSidBar() {
    const sid = !!doc && isSidSong(doc.json);
    $('sidBar').classList.toggle('show', sid || !!binary?.sid);
    updateTransport();
    $('dlSid').disabled = $('dlPrg').disabled = !sid;
    $('dlIt').disabled = sid;
    for (const name of SAMPLE_CONTROLS) $(name).hidden = hosted || sid;
    $('sidSfx').innerHTML = '';
    if (!sid) {
      if (binary?.sid) { // the chip cRSID picks (C64.c): flags bits 5-4 at $77, 1x (8580 or either) the 8580
        const flags = binary.buf.byteLength > 0x77 ? new Uint8Array(binary.buf)[0x77] : 0;
        $('sidModel').value = (flags & 0x30) >= 0x20 ? '8580' : '6581';
        sidModelChosen = false;
      }
      return;
    }
    $('sidModel').value = doc.json.sid.model || '6581';
    (doc.json.sid.sfx || []).forEach((e, i) => {
      const b = document.createElement('button');
      b.textContent = `♪ ${e.name}`;
      b.title = `sound effect ${i} on voice 3`;
      b.onclick = () => player?.playSfx?.(i);
      $('sidSfx').appendChild(b);
    });
  }
  async function exportSid(field, ext) {
    if (!doc || !isSidSong(doc.json)) return;
    const title = doc.json.title;
    const { module } = await compiled();
    showSidStats(module);
    download(new Blob([field === 'prg' ? module.result.prg : module.psid]), fileName(title) + ext);
  }
  $('sidModel').onchange = () => { sidModelChosen = true; player?.setModel?.(+$('sidModel').value); };
  $('dlSid').onclick = () => hosted ? requestExport('sid') : guard(exportSid('psid', '.sid'));
  $('dlPrg').onclick = () => hosted ? requestExport('prg') : guard(exportSid('prg', '.prg'));

  // ---------- admission (hosted) ----------
  // ▶, save and exports go ahead only for a version that passed: an edit is checked once edits
  // pause, and an action on a version not checked yet checks it at once and waits.
  const ADMISSION_DELAY_MS = 300;
  function showAdmission() {
    const el = $('admission');
    el.hidden = !admission || admission.ok;
    el.textContent = el.hidden ? '' : `this song does not pass the studio's checks; preview, save and export wait until it does` +
      `${admissionChecking ? ' (checking your edit…)' : ''}:\n` + admission.errors.map((e) => '• ' + e).join('\n');
  }
  // Show the state, and tell the host when ok, errors or checking changed.
  function publishAdmission() {
    showAdmission();
    if (!admission) return;
    const view = { ok: admission.ok, errors: [...admission.errors], checking: admissionChecking };
    const key = JSON.stringify(view);
    if (key === lastAdmission) return;
    lastAdmission = key;
    try { onAdmissionChange?.(view); } catch (e) { console.error('onAdmissionChange failed', e); }
  }
  // A new song (or none) with its load's result: earlier checks are dropped, and the host hears
  // the new song's state.
  function resetAdmission(next) {
    clearTimeout(admissionTimer);
    admissionCheck = null;
    admission = next;
    admissionNode = next ? version : -1;
    admissionChecking = false;
    lastAdmission = '';
    publishAdmission();
  }
  // Each edit: check the newest version once edits pause; typing never waits for it.
  function scheduleAdmission() {
    if (!hosted || !doc) return;
    clearTimeout(admissionTimer);
    admissionChecking = true;
    publishAdmission();
    admissionTimer = setTimeout(admissionOfCurrent, ADMISSION_DELAY_MS);
  }
  // The admission result ({ ok, errors }) of the current version: known, being checked, or
  // checked now. A check that fails to run counts as a refusal and is tried again next time.
  // Only the result for the version still current is shown: a newer edit or load supersedes it.
  function admissionOfCurrent() {
    if (admissionNode === version) return Promise.resolve(admission);
    if (admissionCheck?.doc === doc && admissionCheck.node === version) return admissionCheck.promise;
    clearTimeout(admissionTimer);
    const d = doc, node = version;
    const promise = previewer.admit(d.json, previewOptions()).then( // posting copies this version
      (r) => ({ ok: r.ok, errors: r.errors }),
      (e) => ({ ok: false, errors: [`checking the song failed: ${e?.message ?? e}`], failed: true }));
    const check = admissionCheck = { doc: d, node, promise };
    if (!admissionChecking) { admissionChecking = true; publishAdmission(); }
    promise.then((r) => {
      if (admissionCheck === check) admissionCheck = null;
      if (destroyed || doc !== d || version !== node) return;
      admission = { ok: r.ok, errors: r.errors };
      admissionNode = r.failed ? -1 : node;
      admissionChecking = false;
      publishAdmission();
    });
    return promise;
  }
  function showRefusal(what, r) {
    const [first, ...more] = r.errors;
    $('meta').textContent = `${what} waits until the song passes the studio's checks: ${first}` + (more.length ? ` (and ${more.length} more)` : '');
  }
  // Run `action` (save, export) once the current version passes; otherwise say why. Call it in
  // the same task that took the snapshot the action hands on. A load (or destroy) before the
  // answer cancels it: a host that saves under the open song's id must never get the earlier
  // song's snapshot.
  function whenAdmitted(what, action) {
    const d = doc;
    if (!hosted) return guard(Promise.resolve().then(() => { if (!destroyed && doc === d) return action(); }));
    return guard(admissionOfCurrent().then((r) => {
      if (destroyed || doc !== d) return;
      if (r.ok) return action(); // r judged the snapshot, even if this song was edited since
      showRefusal(what, r);
    }));
  }

  // ---------- document changes (edits, undo, redo, save) ----------
  function notifyDirty() {
    const dirty = !!doc?.dirty;
    if (dirty === lastDirty) return;
    lastDirty = dirty;
    try { onDirtyChange?.(dirty); } catch (e) { console.error('onDirtyChange failed', e); }
  }
  // A listener that throws would make the edit call throw after the edit was committed.
  // Per-track view state (mute, solo, VU) follows its track. A channel change names the track it
  // adds or removes; undo and redo report the same change as the edit, so the new count says which
  // way it went. A track taken out keeps its mute and solo under the document versions it went
  // between, for the undo or redo that goes back the other way.
  function syncChannelArrays(nCh, change) {
    const at = change?.kind === 'channel' && (change.action === 'add' || change.action === 'remove') ? change.channel : -1;
    const from = docSeen, to = doc?.version;
    if (at >= 0 && at <= chMute.length && chMute.length + 1 === nCh) {
      const kept = tracksOut.get(`${to}>${from}`);
      tracksOut.delete(`${to}>${from}`);
      if (chSolo !== null && chSolo >= at) chSolo++;
      chMute.splice(at, 0, !!kept?.mute);
      vuDisp.splice(at, 0, 0);
      if (kept?.solo && chSolo === null) chSolo = at;
    } else if (at >= 0 && at < chMute.length && chMute.length - 1 === nCh) {
      tracksOut.set(`${from}>${to}`, { mute: chMute[at], solo: chSolo === at });
      chMute.splice(at, 1);
      vuDisp.splice(at, 1);
      if (chSolo === at) chSolo = null;
      else if (chSolo !== null && chSolo > at) chSolo--;
    } else if (chMute.length !== nCh) {
      while (chMute.length < nCh) chMute.push(false);
      while (vuDisp.length < nCh) vuDisp.push(0);
      chMute.length = nCh;
      vuDisp.length = nCh;
      if (chSolo !== null && chSolo >= nCh) chSolo = null;
    }
    // A module from before this edit keeps its own tracks; the next ▶ compiles and applies these.
    if (playingNode === null || playingNode === version) applyMutes();
  }
  function onDocChange(change) {
    try {
      if (change.kind !== 'saved') { version++; scheduleAdmission(); }
      if (change.kind === 'cell') {
        const nCh = grid.channels.length;
        updateGridCell(grid, doc.json, change.pattern, change.row, change.channel);
        const key = `${change.pattern}:${change.row}:${change.channel}`;
        if (timingCells.has(key) || isTiming(doc.json.patterns[change.pattern]?.channels?.[change.channel]?.[change.row])) { refreshLength(); showInfo(); }
        if (grid.channels.length !== nCh) { // a new channel widens every pattern
          nameVoices(grid, doc.json);
          resetChannels(grid.channels.length);
        }
        syncCellInputs();
      } else if (change.kind === 'addSample' || change.kind === 'removeSample') {
        if (change.kind === 'removeSample') { grid = displayGrid(doc.json); refreshLength(); showInfo(); } // events moved or went
        curInst = Math.max(0, Math.min(curInst, doc.json.samples.length - 1));
        refreshInstruments();
        syncCellInputs();
      } else if (change.kind === 'order' || change.kind === 'pattern' || change.kind === 'channel' || change.kind === 'tempo') {
        grid = displayGrid(doc.json);
        orders = grid.orders.map((o) => o.pat);
        if (info) info = { ...info, totalPatterns: (doc.json.patterns || []).length, totalOrders: orders.length };
        refreshLength();
        selOrder = Math.max(0, Math.min(selOrder, Math.max(0, orders.length - 1)));
        if (grid.channels.length !== chMute.length) syncChannelArrays(grid.channels.length, change);
        clampCursor();
        showInfo();
        buildOrderStrip();
        syncStructureControls();
        syncCellInputs();
      }
      updateEditState();
      notifyDirty();
    } catch (e) {
      console.error('tracker view update failed', e);
    } finally {
      docSeen = doc?.version;
    }
  }

  // ---------- note audition (WebAudio preview of the entered note) ----------
  // The open document's sample definitions (objects TrackerDoc never changes in place) -> { buf, s }.
  // Keyed by the object, not its contents: a WAV instrument holds every sample value.
  let bufCache = new WeakMap();
  let auditionStop = null;
  let auditionGen = 0; // a newer preview, stop() or a load supersedes one still preparing
  // Cut the sounding preview and void any preview still on its way (stop(), a load).
  function silenceAudition() {
    auditionGen++;
    if (auditionStop) auditionStop();
    auditionStop = null;
  }
  async function auditionNote(noteName, instIdx, volStr) {
    const gen = ++auditionGen;
    const live = () => gen === auditionGen && !destroyed;
    try {
      const d = doc;
      if (!d || isSidSong(d.json)) return; // SID instruments are driver programs, not samples
      const def = d.json.samples?.[instIdx];
      if (!def) return;
      const p = await ensurePlayer('it'); // a key press is a user gesture
      if (doc !== d || player !== p || !live()) return;
      let entry = bufCache.get(def);
      if (!entry) {
        const s = await previewer.sample(def, previewOptions());
        if (player !== p || !live()) return;
        // Clamp WebAudio AudioBuffer sampleRate into every browser's supported range and scale playbackRate to match.
        const bufRate = Math.max(8000, Math.min(96000, s.samplerate));
        const buf = p.context.createBuffer(s.channels.length, s.channels[0].length, bufRate);
        s.channels.forEach((chData, i) => buf.copyToChannel(Float32Array.from(chData), i));
        entry = { buf, bufRate, s: { c5speed: s.c5speed, samplerate: s.samplerate, volume: s.volume, loop: s.loop } };
        bufCache.set(def, entry);
      }
      const { buf, bufRate, s } = entry;
      // pitch: C-5 plays at c5speed; each semitone is a factor of 2^(1/12)
      const semi = NOTE_NAMES.indexOf(noteName.slice(0, 2)) + 12 * parseInt(noteName[2]) - 60;
      const rate = ((s.c5speed || s.samplerate) * Math.pow(2, semi / 12)) / bufRate;

      if (auditionStop) auditionStop(); // cut previous preview
      const src = p.context.createBufferSource();
      src.buffer = buf;
      src.playbackRate.value = rate;
      const g = p.context.createGain();
      const vol = (s.volume ?? 64) / 64 * (volStr?.startsWith('v') ? parseInt(volStr.slice(1)) / 64 : 0.75) * 0.6;
      g.gain.value = vol;
      src.connect(g); g.connect(p.gain); // through the engine's gain: muted stays silent
      const t = p.context.currentTime;
      if (s.loop) {
        src.loop = true;
        src.loopStart = (s.loop.start || 0) / bufRate;
        src.loopEnd = (s.loop.end ?? buf.length) / bufRate;
        g.gain.setValueAtTime(vol, t + 0.3);
        g.gain.linearRampToValueAtTime(0, t + 0.4); // short release, no clicks
        src.start(t); src.stop(t + 0.45);
      } else {
        src.start(t); src.stop(t + Math.min(buf.duration / rate, 2));
      }
      auditionStop = () => { try { g.gain.cancelScheduledValues(0); g.gain.value = 0; src.stop(); } catch {} };
      src.onended = () => { if (g) g.disconnect(); };
    } catch (e) { // best-effort, but say why a note stays silent (a sample over the size limit, say)
      if (!e?.shown && !destroyed) $('meta').textContent = 'note preview: ' + (e?.message ?? e);
    }
  }

  // ---------- edit operations ----------
  const jsonPattern = () => doc.json.patterns[viewPattern()];
  // The cursor may come from a longer pattern or a wider song: keep it inside the viewed
  // pattern. False when there is no cell to edit.
  function clampCursor() {
    const pat = grid?.patterns?.[viewPattern()], jpat = doc && jsonPattern();
    const nCh = grid ? grid.channels.length : 0;
    if (!pat || !jpat || !pat.rows.length || !nCh) return false;
    cursor.row = Math.max(0, Math.min(pat.rows.length - 1, jpat.rows - 1, cursor.row));
    cursor.ch = Math.max(0, Math.min(nCh - 1, cursor.ch));
    return true;
  }
  function setNote(noteName) {
    if (!clampCursor()) return;
    const p = viewPattern(), { row, ch } = cursor;
    const old = doc.json.patterns[p].channels?.[ch]?.[row] || {};
    const ev = NOTE_STOPS.includes(noteName) ? { note: noteName }
      : { ...old, note: noteName, instrument: curInst, ...(isSidSong(doc.json) ? {} : { vol: old.vol || 'v48' }) };
    doc.setCell(p, row, ch, ev);
    if (!NOTE_STOPS.includes(noteName)) auditionNote(noteName, curInst, ev.vol);
    cursor.row = Math.min(doc.json.patterns[p].rows - 1, row + 1);
    syncCellInputs();
    updateEditState();
  }
  function delNote() {
    if (!clampCursor()) return;
    const p = viewPattern();
    if (doc.json.patterns[p].channels?.[cursor.ch]?.[cursor.row]) doc.setCell(p, cursor.row, cursor.ch, null);
    syncCellInputs();
    updateEditState();
  }

  // Set or clear one optional field (`vol` or `fx`) on the cursor cell, or on `target` (the cell
  // the input captured, see typedInput). Clearing the last field deletes the empty event.
  function setCellField(field, raw, target) {
    if (!doc || !clampCursor()) return;
    const { pattern: p, row, ch } = target ?? { pattern: viewPattern(), ...cursor };
    if (!(row < doc.json.patterns[p]?.rows && ch < grid.channels.length)) {
      $('meta').textContent = 'cell error: the cell this value was typed for is gone';
      syncCellInputs();
      return;
    }
    const v = raw.trim();
    const curEv = doc.json.patterns[p].channels?.[ch]?.[row];
    let normalized = '';
    if (v) {
      if (field === 'vol') {
        const candidate = /^(?:[0-5]?[0-9]|6[0-4])$/.test(v) ? 'v' + v.padStart(2, '0') : v[0].toLowerCase() + v.slice(1);
        if (!VOL_RE.test(candidate)) {
          $('meta').textContent = `cell error: volume must be v00–v64, p00–p64, or a0–h9 (got "${v}")`;
          syncCellInputs();
          return;
        }
        normalized = candidate;
      } else {
        const upper = v.toUpperCase();
        if (!FX_RE.test(upper)) {
          $('meta').textContent = `cell error: effect must be a letter and two hex digits, e.g. H44 (got "${v}")`;
          syncCellInputs();
          return;
        }
        normalized = upper;
      }
    }
    if (!normalized) {
      if (!curEv || curEv[field] === undefined) { syncCellInputs(); return; }
      const next = { ...curEv };
      delete next[field];
      doc.setCell(p, row, ch, Object.keys(next).length ? next : null);
    } else {
      const next = { ...(curEv || {}), [field]: normalized };
      doc.setCell(p, row, ch, next);
    }
    syncCellInputs();
  }

  let refreshFocused = false; // a new document: even the focused input shows it (see dropTyped)
  const setInputVal = (el, val) => {
    if (!el || (!refreshFocused && typeof document !== 'undefined' && document.activeElement === el)) return;
    el.value = val;
  };
  function syncCellInputs() {
    if (!doc || !grid) {
      $('cellVol').value = '';
      $('cellFx').value = '';
      return;
    }
    const p = viewPattern();
    const ev = doc.json.patterns?.[p]?.channels?.[cursor.ch]?.[cursor.row];
    setInputVal($('cellVol'), ev?.vol ?? '');
    setInputVal($('cellFx'), ev?.fx?.toUpperCase() ?? ''); // as the grid draws it
  }
  function syncStructureControls() {
    if (!doc || !grid) return;
    const sid = isSidSong(doc.json);
    const pats = doc.json.patterns || [];
    const patIdx = viewPattern();
    const jpat = pats[patIdx];
    const nCh = grid.channels.length;
    const maxPats = hosted ? HOSTED_LIMITS.maxPatterns : 254;
    const maxCh = hosted ? HOSTED_LIMITS.maxChannels : 64;

    const ordSel = $('ordPat');
    ordSel.innerHTML = '';
    pats.forEach((p, i) => {
      const o = document.createElement('option');
      o.value = String(i);
      o.textContent = p.name ? `${i} · ${p.name}` : String(i);
      ordSel.appendChild(o);
    });
    ordSel.value = String(patIdx);
    $('ordLeft').disabled = selOrder <= 0;
    $('ordRight').disabled = selOrder >= orders.length - 1;
    $('ordDel').disabled = orders.length <= 1;

    $('patAdd').disabled = $('patDup').disabled = pats.length >= maxPats;
    $('patDel').disabled = pats.length <= 1;
    setInputVal($('patRows'), jpat ? String(jpat.rows) : '');
    setInputVal($('patName'), jpat?.name ?? '');

    setInputVal($('chName'), doc.json.channelnames?.[cursor.ch] ?? '');
    $('chAdd').hidden = $('chDel').hidden = sid;
    $('chAdd').disabled = sid || nCh >= maxCh;
    $('chDel').disabled = sid || nCh <= 1;

    $('bpmWrap').hidden = $('ticksWrap').hidden = sid;
    $('sidSpeedWrap').hidden = !sid;
    if (sid) setInputVal($('sidSpeed'), String(doc.json.sid.speed ?? 6));
    else {
      setInputVal($('songBpm'), String(doc.json.bpm ?? 120)); // the compiler's default (IT's, and the SID driver's)
      setInputVal($('songTicks'), String(doc.json.ticks ?? 6));
    }
  }

  function runDocEdit(label, fn) {
    try {
      fn();
      return true;
    } catch (e) {
      $('meta').textContent = `${label}: ${e?.message ?? e}`;
      syncStructureControls();
      syncCellInputs();
      return false;
    }
  }
  const commitOnEnter = (el, apply) => {
    el.onchange = apply;
    el.onkeydown = (e) => {
      if (e.key === 'Enter') { e.preventDefault(); apply(); patC.focus?.(); }
    };
  };
  // A value typed into the vol, fx, track name or pattern inputs commits to what was selected
  // when typing began: the input captures its target (pattern, row, channel) when it gains focus,
  // or on its first input, and drops it when it loses focus. While one of them (or the order's
  // pattern select) has focus, playback does not move the edit selection, and a click on the
  // pattern view commits the input before it moves the cursor. The target keeps the pattern and
  // channel objects too: if the song changed meanwhile (a host's edit), the commit finds them at
  // their new indexes, or is refused when they are gone.
  const typedInputs = new Set([$('ordPat')]), typedTargets = new Map();
  const activeInput = () => {
    const el = typeof document !== 'undefined' ? document.activeElement : null;
    return typedInputs.has(el) ? el : null;
  };
  const editTarget = () => {
    if (doc) clampCursor();
    const pattern = viewPattern(), jpat = doc?.json.patterns?.[pattern];
    return { doc, version: doc?.version, pattern, row: cursor.row, ch: cursor.ch, jpat, jch: jpat?.channels?.[cursor.ch] };
  };
  const STALE = {}; // a refused target: the change that follows Enter (on blur) is refused too
  const resolveTarget = (t) => {
    if (!t) return editTarget();
    if (t === STALE || t.doc !== doc) return null;
    if (doc.version === t.version) return t;
    const pattern = doc.json.patterns.indexOf(t.jpat);
    const ch = t.jch ? doc.json.patterns[pattern]?.channels?.indexOf(t.jch) ?? -1 : -1;
    return pattern < 0 || ch < 0 ? null : { ...t, pattern, ch };
  };
  const typedInput = (el, apply) => {
    typedInputs.add(el);
    el.addEventListener('focus', () => typedTargets.set(el, editTarget()));
    el.addEventListener('input', () => { if (!typedTargets.has(el)) typedTargets.set(el, editTarget()); });
    el.addEventListener('blur', () => typedTargets.delete(el));
    commitOnEnter(el, () => {
      const t = resolveTarget(typedTargets.get(el));
      if (t) return apply(t);
      typedTargets.set(el, STALE);
      $('meta').textContent = 'edit not applied: the song changed while the value was typed';
      refreshInputs();
    });
  };
  // A load replaced the document: values typed but not committed are dropped (they are not unsaved
  // edits, and must never commit to the new song), and every input shows the new song.
  const refreshInputs = () => {
    refreshFocused = true;
    try { syncStructureControls(); syncCellInputs(); } finally { refreshFocused = false; }
  };
  const dropTyped = () => { typedTargets.clear(); refreshInputs(); };

  $('ordPat').onchange = (e) => {
    if (!doc) return;
    const pat = Number(e.target.value);
    if (Number.isInteger(pat)) runDocEdit('order error', () => doc.setOrderPattern(selOrder, pat));
  };
  $('ordAdd').onclick = () => {
    if (!doc) return;
    const pat = viewPattern();
    const at = Math.min(selOrder + 1, doc.json.order.length);
    if (runDocEdit('order error', () => doc.insertOrder(at, pat))) {
      selOrder = at;
      cursor.row = 0;
      markOrder(cur.order);
      syncStructureControls();
      syncCellInputs();
    }
  };
  $('ordLeft').onclick = () => {
    if (!doc || selOrder <= 0) return;
    const to = selOrder - 1;
    if (runDocEdit('order error', () => doc.moveOrder(selOrder, to))) {
      selOrder = to;
      markOrder(cur.order);
      syncStructureControls();
    }
  };
  $('ordRight').onclick = () => {
    if (!doc || selOrder >= orders.length - 1) return;
    const to = selOrder + 1;
    if (runDocEdit('order error', () => doc.moveOrder(selOrder, to))) {
      selOrder = to;
      markOrder(cur.order);
      syncStructureControls();
    }
  };
  $('ordDel').onclick = () => {
    if (!doc || orders.length <= 1) return;
    runDocEdit('order error', () => doc.removeOrder(selOrder));
  };

  $('patAdd').onclick = () => {
    if (!doc) return;
    if (hosted && doc.json.patterns.length >= HOSTED_LIMITS.maxPatterns) {
      $('meta').textContent = `pattern error: hosted songs have at most ${HOSTED_LIMITS.maxPatterns} patterns`;
      return;
    }
    const rows = Math.min(hosted ? HOSTED_LIMITS.maxRows : 1024, jsonPattern()?.rows || 64);
    const at = Math.min(selOrder + 1, doc.json.order.length);
    if (runDocEdit('pattern error', () => doc.addPattern({ rows, insertOrderAt: at }))) {
      selOrder = at;
      cursor.row = 0;
      markOrder(cur.order);
      syncStructureControls();
      syncCellInputs();
    }
  };
  $('patDup').onclick = () => {
    if (!doc) return;
    if (hosted && doc.json.patterns.length >= HOSTED_LIMITS.maxPatterns) {
      $('meta').textContent = `pattern error: hosted songs have at most ${HOSTED_LIMITS.maxPatterns} patterns`;
      return;
    }
    const src = viewPattern();
    const at = Math.min(selOrder + 1, doc.json.order.length);
    if (runDocEdit('pattern error', () => doc.duplicatePattern(src, { insertOrderAt: at }))) {
      selOrder = at;
      cursor.row = 0;
      markOrder(cur.order);
      syncStructureControls();
      syncCellInputs();
    }
  };
  $('patDel').onclick = () => {
    if (!doc || doc.json.patterns.length <= 1) return;
    const p = viewPattern();
    const usedCount = doc.json.order.filter((x) => x === p).length;
    // If this pattern appears in just this one order slot (and other order slots exist), remove both in one undoable step.
    const removeOrders = usedCount === 1 && doc.json.order.length > 1;
    runDocEdit('pattern error', () => doc.removePattern(p, { removeOrders }));
  };
  typedInput($('patRows'), (target) => {
    if (!doc) return;
    const rows = parseInt($('patRows').value, 10);
    const maxRows = hosted ? HOSTED_LIMITS.maxRows : 1024;
    if (!Number.isInteger(rows) || rows < 1 || rows > maxRows) {
      $('meta').textContent = `pattern error: rows must be 1..${maxRows}`;
      syncStructureControls();
      return;
    }
    runDocEdit('pattern error', () => doc.resizePattern(target.pattern, rows));
  });
  typedInput($('patName'), (target) => {
    if (!doc) return;
    runDocEdit('pattern error', () => doc.renamePattern(target.pattern, $('patName').value));
  });

  typedInput($('chName'), (target) => {
    if (!doc || !grid || !grid.channels.length) return;
    runDocEdit('track error', () => doc.renameChannel(target.ch, $('chName').value));
  });
  $('chAdd').onclick = () => {
    if (!doc || !grid) return;
    if (hosted && grid.channels.length >= HOSTED_LIMITS.maxChannels) {
      $('meta').textContent = `track error: hosted songs have at most ${HOSTED_LIMITS.maxChannels} tracks`;
      return;
    }
    let added = -1;
    if (runDocEdit('track error', () => { added = doc.addChannel(); })) {
      cursor.ch = added;
      syncStructureControls();
      syncCellInputs();
    }
  };
  $('chDel').onclick = () => {
    if (!doc || !grid || grid.channels.length <= 1) return;
    runDocEdit('track error', () => doc.removeChannel(cursor.ch));
  };

  commitOnEnter($('songBpm'), () => {
    if (!doc || isSidSong(doc.json)) return;
    const bpm = parseInt($('songBpm').value, 10);
    if (!Number.isInteger(bpm) || bpm < 32 || bpm > 255) {
      $('meta').textContent = 'tempo error: BPM must be 32..255';
      syncStructureControls();
      return;
    }
    runDocEdit('tempo error', () => doc.setTempo({ bpm }));
  });
  commitOnEnter($('songTicks'), () => {
    if (!doc || isSidSong(doc.json)) return;
    const ticks = parseInt($('songTicks').value, 10);
    if (!Number.isInteger(ticks) || ticks < 1 || ticks > 255) {
      $('meta').textContent = 'tempo error: speed must be 1..255 ticks per row';
      syncStructureControls();
      return;
    }
    runDocEdit('tempo error', () => doc.setTempo({ ticks }));
  });
  commitOnEnter($('sidSpeed'), () => {
    if (!doc || !isSidSong(doc.json)) return;
    const sidSpeed = parseInt($('sidSpeed').value, 10);
    if (!Number.isInteger(sidSpeed) || sidSpeed < 2 || sidSpeed > 255) {
      $('meta').textContent = 'tempo error: SID speed must be 2..255 frames per row';
      syncStructureControls();
      return;
    }
    runDocEdit('tempo error', () => doc.setTempo({ sidSpeed }));
  });
  typedInput($('cellVol'), (target) => setCellField('vol', $('cellVol').value, target));
  typedInput($('cellFx'), (target) => setCellField('fx', $('cellFx').value, target));

  // entering a channel selects the instrument that channel plays
  // (nearest event with an instrument in the current pattern, else any pattern)
  function instForChannel(ch) {
    const scan = (pat) => {
      const chn = pat.channels?.[ch];
      if (!chn) return undefined;
      let best, bestDist = Infinity;
      for (const [r, ev] of Object.entries(chn)) {
        if (ev.instrument === undefined) continue;
        const d = Math.abs(+r - cursor.row);
        if (d < bestDist) { bestDist = d; best = ev.instrument; }
      }
      return best;
    };
    let inst = scan(jsonPattern());
    if (inst === undefined) for (const p of doc.json.patterns) { inst = scan(p); if (inst !== undefined) break; }
    return inst;
  }
  function syncInstToChannel() {
    if (!doc) return;
    const inst = instForChannel(cursor.ch);
    if (inst !== undefined && inst < doc.json.samples.length) {
      curInst = inst;
      $('instSel').value = curInst;
      updateEditState();
    }
  }

  function updateEditState() {
    $('editState').textContent = editMode
      ? `EDIT · oct ${octave} · inst ${String(curInst + 1).padStart(2, '0')} ${doc?.json.samples?.[curInst]?.name || ''}${doc?.dirty ? ' · unsaved' : ''}`
      : '';
    $('edit').classList.toggle('on', editMode);
    $('instBar').classList.toggle('show', editMode);
    $('structBar').classList.toggle('show', editMode);
    $('keyHelp').classList.toggle('show', editMode);
    markOrder(cur.order);
  }

  // ---------- instruments ----------
  function refreshInstruments() {
    const sel = $('instSel');
    sel.innerHTML = '';
    (doc?.json.samples || []).forEach((s, i) => {
      const o = document.createElement('option');
      o.value = i;
      o.textContent = `${String(i + 1).padStart(2, '0')} ${s.name || s.file?.split('/').pop() || 'sample'}`;
      sel.appendChild(o);
    });
    sel.value = curInst;
  }
  // A SID song's instruments are driver programs (samples[i].sid), which the page cannot make:
  // its sample controls are hidden (updateSidBar), and a sample reaching it anyway is refused,
  // since one would make the song fail validation.
  function refuseSidSample() {
    if (!doc || !isSidSong(doc.json)) return false;
    $('meta').textContent = "instrument error: a SID song's instruments are SID programs (samples[i].sid), not samples; add them in the song's JSON";
    return true;
  }
  // Adds def once the preview worker accepts it. A song loaded meanwhile drops it. A PCM sample
  // (a WAV) is measured again against the song as it is now, with nothing awaited between that
  // check and the add, so overlapping imports cannot together pass the size limit. `what`
  // (the file name) prefixes the error.
  async function addInstrumentDef(def, what) {
    const d = doc;
    if (!d || refuseSidSample()) return;
    try {
      await previewer.sample(def, previewOptions()); // validate now (fetch/parse/synthesize)
      if (doc !== d) return;
      if (def.channels) checkRoom(d.json, def);
      curInst = d.addSample(def);
      refreshInstruments();
      updateEditState();
    } catch (e) {
      $('meta').textContent = 'instrument error: ' + (what ? `${what}: ` : '') + e.message;
    }
  }

  $('instSel').onchange = (e) => { curInst = +e.target.value; updateEditState(); };
  $('instAdd').onclick = () => {
    const p = $('instPath').value.trim();
    if (!p || refuseSidSample()) return;
    addInstrumentDef($('instLoop').checked ? { name: p.split('/').pop(), file: p, loop: 'cycle', volume: 32 } : { name: p.split('/').pop(), file: p, volume: 48 });
    $('instPath').value = '';
  };
  $('instFile').onchange = async (e) => {
    const f = e.target.files[0];
    if (!f || !doc) return;
    e.target.value = '';
    if (refuseSidSample()) return;
    const d = doc;
    let def;
    try {
      const bytes = new Uint8Array(await f.arrayBuffer());
      if (doc !== d) return;
      def = wavInstrument(bytes, { name: f.name.replace(/\.wav$/i, ''), loop: $('instLoop').checked, json: d.json });
    } catch (err) { $('meta').textContent = `instrument error: ${f.name}: ${err.message}`; return; }
    return addInstrumentDef(def, f.name);
  };
  $('instDel').onclick = () => {
    if (!doc || doc.json.samples.length <= 1) return;
    // refused when a SID sound effect plays it (TrackerDoc.removeSample says which)
    try { doc.removeSample(curInst); } catch (e) { $('meta').textContent = 'instrument error: ' + e.message; }
  };

  // ---------- exports and save ----------
  // ⬇ json: in public mode the download is the save; hosted saves through onSaveRequest.
  function downloadJson() {
    if (!doc) return;
    download(new Blob([songFileText(doc.json)], { type: 'application/json' }), docName || 'song.json');
    doc.markSaved(); // saved; playback may still be stale
  }
  // Hosted: the host exports (from the server) what the person is looking at; `dirty` tells it
  // whether that is saved yet.
  function requestExport(format) {
    if (!doc || !onExportRequest) return;
    const sid = isSidSong(doc.json);
    if (format === 'it' ? sid : format !== 'json' && !sid) return; // a disabled button
    const request = { format, json: doc.snapshot(), version: doc.version, dirty: doc.dirty };
    if (format === 'sid' || format === 'prg') request.model = $('sidModel').value;
    whenAdmitted('export', () => onExportRequest(request));
  }
  function save() {
    if (!doc) return;
    if (!onSaveRequest) { if (!hosted) downloadJson(); return; }
    // markSaved marks this snapshot's version of this document, whatever is edited meanwhile.
    const saving = doc, version = doc.version, json = doc.snapshot();
    const markSaved = () => saving.markSaved(version);
    whenAdmitted('save', () => onSaveRequest(json, { markSaved }));
  }
  $('dlJson').onclick = () => hosted ? requestExport('json') : downloadJson();
  $('dlIt').onclick = () => hosted ? requestExport('it') : guard((async () => {
    if (!doc || isSidSong(doc.json)) return;
    const title = doc.json.title;
    const { module } = await compiled();
    download(new Blob([module]), fileName(title) + '.it');
  })());
  function download(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000); // some browsers cancel an immediately revoked download
  }

  // ---------- engines ----------
  async function ensurePlayer(kind) {
    if (!window.isSecureContext || !('audioWorklet' in (window.AudioContext?.prototype ?? {}))) {
      const a = document.createElement('a');
      a.href = `https://${location.host}${location.pathname}`;
      a.textContent = `https://${location.host}`;
      $('meta').replaceChildren('⚠ audio needs HTTPS — try ', a);
      throw Object.assign(new Error('secure context required for AudioWorklet'), { shown: true });
    }
    if (player && player !== players[kind]) { player.stop(); started = false; playingNode = null; }
    if (players[kind]) player = players[kind];
    else initPlayer(kind);
    const p = player;
    p.setVol(effVol());
    if (p.suspending) await p.suspending; // a load suspended it; resume after that settled
    if (p.context.state === 'suspended') await p.context.resume();
    await p.ready;
    return p;
  }
  // Loading stops playback and lets the engines' contexts sleep: nothing runs after a load.
  function halt() {
    if (player) player.stop();
    started = paused = false;
    playingNode = null;
    vu = []; // the meters fall from here (drawPattern)
    $('pos').textContent = NO_POS;
    markOrder(0);
  }
  function quiet() {
    halt();
    silenceAudition();
    for (const p of Object.values(players)) {
      if (p && p.context.state === 'running') {
        const s = p.suspending = p.context.suspend().catch(() => {}).then(() => { if (p.suspending === s) p.suspending = null; });
      }
    }
  }

  // Report failures in the info line instead of leaving the UI silently stuck.
  const guard = (promise, current = () => true) => Promise.resolve(promise).catch((e) => {
    if (!e?.shown && current() && !destroyed) $('meta').textContent = 'error: ' + (e?.message ?? e);
    return false;
  });
  // Loads and plays get generations. A newer load supersedes older loads and a ▶ waiting for
  // one; a newer ▶ supersedes an older ▶ but never a load; ■ supersedes a ▶ but lets a load
  // finish (a load makes no sound, and a deep link then ■ would otherwise leave nothing). Obsolete requests
  // check current() after each await and then neither start audio, change the loaded song nor
  // report errors.
  let loadGen = 0, playGen = 0;
  let pendingLoad = null; // the newest load while it is in flight: resolves true when it loaded
  // The song a load replaces may be edited while the load downloads and compiles: the load
  // captures the document and its version when it begins, and keeps(confirmDiscard) asks again
  // (no confirmDiscard: refuses) before replacing a document that changed since and has unsaved
  // edits. Edits already there when the load began were the caller's to confirm.
  function loadRequest(task, confirmDiscard) {
    const id = ++loadGen;
    playGen++;
    if (conversion) { conversion.cancel(); $('convert').hidden = true; } // superseded: its worker stops
    const current = () => id === loadGen && !destroyed;
    const before = { doc, version: doc?.version };
    const replaces = () => {
      if (!doc?.dirty || (doc === before.doc && doc.version === before.version)) return true;
      if (confirmDiscard?.()) return true;
      $('meta').textContent = 'load cancelled: the song was edited while the new one loaded';
      return false;
    };
    const p = guard(task(current, replaces), current);
    pendingLoad = p;
    p.then(() => { if (pendingLoad === p) pendingLoad = null; });
    return p;
  }
  function playRequest(task) {
    const id = ++playGen;
    const current = () => id === playGen && !destroyed;
    return guard(task(current), current);
  }

  // ---------- loading ----------
  // load(json | Promise<json>, { name, assets, confirmDiscard }): compile (no audio), then show the song for editing.
  // Resolves true when the song was loaded; false when it failed (the error is shown and the
  // previous song stays) or a newer request superseded it. Hosted, a song that fails admission
  // but is song JSON loads for repair, with no module; `assets` (hosted only) replaces the asset
  // entries for this song and what follows, once it loads. If the open song was edited while
  // this one loaded, confirmDiscard() decides whether to replace it (see loadRequest).
  function load(input, { name, assets: songAssets, confirmDiscard } = {}) {
    return loadRequest(async (current, replaces) => {
      const json = await input;
      if (!current()) return false;
      return openSong(json, { name, songAssets, current, replaces });
    }, confirmDiscard);
  }
  // A song (JSON) for load() and convertModule(): compiled, then shown in place of what was open.
  async function openSong(json, { name, songAssets, current, replaces }) {
    const useAssets = hosted && songAssets !== undefined ? songAssets : assets;
    let module = null, seconds = null, refusal = null;
    try {
      ({ module, seconds } = await compileJson(json, previewOptions(useAssets)));
    } catch (e) {
      if (!(hosted && e.admission && !e.admission.ok && e.admission.showable)) throw e;
      refusal = { ok: false, errors: e.admission.errors };
    }
    if (!current() || !replaces()) return false;
    quiet();
    loadId++;
    hideModulePanels();
    assets = useAssets;
    bufCache = new WeakMap(); // decoded with the last song's assets: an asset id names other bytes now
    unsubscribe?.();
    binary = null;
    doc = new TrackerDoc(json);
    docName = name ?? null;
    unsubscribe = doc.onChange(onDocChange);
    version = 0; compiledNode = module ? 0 : -1; compiledModule = module;
    grid = displayGrid(doc.json);
    orders = grid.orders.map((o) => o.pat);
    info = songInfo(doc.json, seconds);
    moduleNote = ''; engineDur = undefined;
    indexTiming();
    curInst = 0;
    cursor = { row: 0, ch: 0 };
    selOrder = 0;
    chScroll = 0;
    cur = { order: 0, pattern: orders[0] ?? 0, row: 0, pos: 0 }; // the first order's pattern
    resetChannels(grid.channels.length);
    $('title').textContent = '· ' + (doc.json.title || '(untitled)');
    $('seek').value = 0;
    showInfo();
    showSidStats(module);
    buildOrderStrip();
    refreshInstruments();
    dropTyped();
    updateEditState();
    updateSidBar();
    notifyDirty();
    resetAdmission(hosted ? refusal ?? { ok: true, errors: [] } : null);
    return true;
  }
  // The rest of an .it module's preview, a task after its load showed the first pattern: the other
  // patterns, the whole order strip and where its flow loops, when the module is within PREVIEW.
  // Dropped when another load came, or the engine's grid arrived first.
  function previewRest(id, b, preview) {
    if (destroyed || id !== loadId || binary !== b || moduleNote === '' || !preview.rest()) return;
    const song = preview.song;
    grid = gridFromSong(song);
    orders = grid.orders.map((o) => o.pat);
    while (chMute.length < grid.channels.length) { chMute.push(false); vuDisp.push(0); } // mutes set meanwhile stay
    info = { ...info, loop: loopOf(song) };
    buildOrderStrip();
    showInfo();
  }
  // loadModule(buf | Promise<buf>, name, { confirmDiscard }): a module file (.it/.mod/.xm/.s3m/.sid). An
  // Impulse Tracker module shows its patterns, order list, track names, title and message at once,
  // read from the file (itPatterns), nothing played; libopenmpt's grid and length replace them once ▶
  // plays it. Other formats are read only by the worklet: their patterns appear once ▶ plays.
  function loadModule(input, name = 'module', { confirmDiscard } = {}) {
    return loadRequest(async (current, replaces) => {
      const buf = await input;
      if (!current() || !replaces()) return false;
      const head = new Uint8Array(buf, 0, Math.min(4, buf.byteLength));
      const sid = /\.sid$/i.test(name) || /^[PR]SID/.test(latin1(head));
      quiet();
      loadId++;
      unsubscribe?.();
      unsubscribe = null;
      doc = null; docName = null;
      editMode = false; chScroll = 0;
      hideModulePanels();
      binary = { buf, sid, name };
      grid = null; orders = []; info = null; engineDur = undefined;
      const file = name.split('/').pop(), it = latin1(head) === 'IMPM';
      let preview = null, song = null;
      if (it) try { preview = itPatterns(buf); song = preview.song; } catch { song = null; } // libopenmpt may still play it
      if (song) {
        // The first order's pattern now; the other patterns, the order strip past the first order
        // and the loop walk in a task of their own, after the page has drawn (previewRest).
        grid = gridFromSong({ ...song, order: song.order.slice(0, 1) });
        orders = grid.orders.map((o) => o.pat);
        info = { tracker: 'Impulse Tracker', title: song.title, message: song.message, totalPatterns: song.patterns.length,
          totalOrders: song.order.length, dur: undefined, loop: null, limited: !preview.within };
        const id = loadId, b = binary;
        setTimeout(() => previewRest(id, b, preview), 0);
      }
      cur = { order: 0, pattern: orders[0] ?? 0, row: 0, pos: 0 }; // the first order's pattern
      resetChannels(grid ? grid.channels.length : 0);
      $('title').textContent = '· ' + ((sid && sidFile(buf).meta.title) || song?.title || file);
      $('seek').value = 0;
      moduleNote = `${file} loaded — press ▶ to play` + (!hosted && it ? ', or ✎ edit to convert it to an editable song' : '') +
        (grid || sid ? '' : '; its patterns show once it plays') +
        (info?.limited ? `\ntoo large to preview before playing (over ${PREVIEW.orders} orders or ${PREVIEW.cells} bytes of patterns): ` +
          'the first pattern shows; the others, the order list and the length once it plays' : '');
      $('meta').textContent = moduleNote;
      showInfo();
      buildOrderStrip();
      refreshInstruments();
      dropTyped();
      updateEditState();
      updateSidBar();
      notifyDirty();
      resetAdmission(null);
      return true;
    }, confirmDiscard);
  }

  // ---------- editing a module: conversion to a song ----------
  // An Impulse Tracker module opens for editing by becoming a song (player/module-edit.js). ✎ edit
  // on an .it module offers the conversion (the panel says what will happen, or why this module
  // is not converted, from its headers); confirmed, the module's bytes already in memory convert
  // in a worker of their own, as a load: a newer load supersedes it (and stops the worker), and
  // the song replaces what is open only as any load's song does (loadRequest). The song opens in
  // edit mode exactly as a .json song loads, with the report of what did not carry over shown
  // above the editor until it is dismissed. Other formats play only. Hosted trackers take songs,
  // not modules: nothing converts there.
  const moduleLimits = () => ({ jsonLimit: MAX_SONG_JSON_BYTES, sampleBudget: PUBLIC_MAX_SAMPLE_BYTES16 });
  const mibText = (bytes) => +(bytes / (1024 * 1024)).toFixed(1);
  function hideModulePanels() { $('convert').hidden = true; $('report').hidden = true; }
  // The convert panel with `text`; `go` shows the convert button, `closeLabel` names the other one.
  function showConvert(text, { go = false, closeLabel = 'cancel' } = {}) {
    $('convertText').textContent = text;
    $('convertGo').hidden = !go;
    $('convertGo').disabled = !go;
    $('convertCancel').textContent = closeLabel;
    $('convertCancel').setAttribute('aria-label', closeLabel === 'cancel' ? 'cancel the conversion' : 'close this message');
    $('convert').hidden = false;
  }
  function offerConversion() {
    if (!binary) { $('meta').textContent = 'edit mode needs a song: load a .json song (e.g. ../songs/lantern_walk.json), or an .it module to convert to one'; return; }
    const file = binary.name.split('/').pop();
    const { kind, label } = moduleKind(binary.buf, binary.name);
    if (kind !== 'it') {
      $('meta').textContent = `${file} (${label}) plays here but does not open for editing: only Impulse Tracker (.it) ` +
        'modules convert to an editable song, and .json songs edit as they are';
      return;
    }
    if (hosted) { $('meta').textContent = `${file}: modules are not converted here; open a song to edit it`; return; }
    if (conversion) { $('convertCancel').focus?.(); return; } // the panel already says it is converting
    const plan = planItEdit(binary.buf, moduleLimits());
    if (!plan.ok) {
      showConvert(`${file} ${plan.reason}`, { closeLabel: 'close' });
      $('convertCancel').focus?.();
      return;
    }
    const limit = moduleLimits().jsonLimit;
    showConvert(`${file} plays as it is. Convert it to a song you can edit? Its patterns, samples and instruments ` +
      `become song JSON in this page (an estimated ${mibText(plan.estimate)} MiB; nothing is uploaded), and what the song ` +
      'format cannot hold is listed before you edit. ' +
      (plan.estimate > limit ? `The estimate is over the ${mibText(limit)} MiB a song file can have here: the conversion ` +
        'measures the song and, if it is over, says so and leaves the module as it is. ' : '') +
      'Playback stops and mute and solo reset when the song opens. ⬇ json or ⬇ .it then saves the song; the module ' +
      'file itself is not changed.', { go: true });
    $('convertGo').focus?.();
  }
  // Convert the open .it module and open the song for editing. Resolves true when it opened.
  function convertModule() {
    const b = binary;
    if (!b || hosted || conversion || moduleKind(b.buf, b.name).kind !== 'it') return Promise.resolve(false);
    const file = b.name.split('/').pop();
    showConvert(`converting ${file}…`);
    return loadRequest(async (current, replaces) => {
      // Cancellable (Cancel, or a newer load) until the song is the open document: the worker's
      // job while it converts, then the compile before openSong commits. Until then nothing of
      // the module, its playback or its mute and solo state has changed.
      const handle = { job: null, cancelled: false, cancel() { this.cancelled = true; this.job?.cancel(); } };
      conversion = handle;
      try {
        return await convertTask(handle, () => current() && !handle.cancelled, replaces);
      } finally {
        if (conversion === handle) conversion = null;
        if (current() && handle.cancelled) $('meta').textContent = `conversion of ${file} cancelled`;
      }
    });
    async function convertTask(handle, live, replaces) {
      handle.job = (converter ??= createModuleConverter()).convert(b.buf, moduleLimits());
      const r = await handle.job.promise;
      if (!live()) return false;
      if (!r.ok) {
        const why = `${file} ${r.errors.join(' ')}`;
        showConvert(why, { closeLabel: 'close' });
        $('convertCancel').focus?.();
        $('meta').textContent = why;
        return false;
      }
      let opened;
      try {
        opened = await openSong(r.song, { name: file.replace(/\.it$/i, '') + '.json', current: live, replaces });
      } catch (e) { // converted, but the song did not compile: say so where the offer was
        if (live()) showConvert(`${file} converted, but the song did not compile: ${e?.message ?? e}`, { closeLabel: 'close' });
        throw e;
      }
      if (!opened) {
        if (live()) $('convert').hidden = true; // replaces() refused it and said why
        return false;
      }
      conversion = null; // committed: the song is open and the convert panel (Cancel with it) is gone
      editMode = true;
      syncStructureControls();
      syncCellInputs();
      updateEditState();
      showReport(file, r.report);
      return true;
    }
  }
  function showReport(file, items) {
    $('reportHead').textContent = items.length
      ? `${file} is now an editable song. ${items.length === 1 ? 'One thing' : `${items.length} things`} in the module ` +
        'did not carry over or changed, and the song saves without them (⬇ json, ⬇ .it):'
      : `${file} is now an editable song: everything in the module carried over.`;
    const list = $('reportList');
    list.innerHTML = '';
    for (const line of reportLines(items)) {
      const li = document.createElement('li');
      li.textContent = line;
      list.appendChild(li);
    }
    list.hidden = !items.length;
    $('report').hidden = false;
    $('report').focus?.(); // read before editing; Tab reaches dismiss, Escape dismisses
  }
  function dismissReport() { $('report').hidden = true; patC.focus?.(); }
  $('convertGo').onclick = () => { convertModule(); };
  $('convertCancel').onclick = () => {
    conversion?.cancel();
    $('convert').hidden = true;
    patC.focus?.();
  };
  $('reportClose').onclick = dismissReport;
  $('report').addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); dismissReport(); } });

  // ---------- transport ----------
  // ▶ plays what is loaded (including unsaved edits) from the selected order, compiling first
  // when the document changed since the last compile.
  async function startPlayback(current, fromOrder) {
    if (doc) {
      if (hosted) {
        const r = await admissionOfCurrent();
        if (!current()) return false;
        if (!r.ok) { showRefusal('preview', r); return false; }
      }
      const d = doc;
      await ensurePlayer(isSidSong(d.json) ? 'sid' : 'it');
      if (!current()) return false;
      const replay = !started || playingNode !== version;
      if (replay) {
        const { module, node } = await compiled();
        if (!current()) return false;
        showSidStats(module);
        player.play(module); // a new module plays at once, paused or not
        if (isSidSong(d.json)) player.setModel?.(+$('sidModel').value);
        playFactors();
        playingNode = node;
      }
      const wasPaused = !replay && paused;
      started = true; paused = false;
      player.setOrderRow(fromOrder ?? selOrder, 0);
      if (wasPaused) player.unpause(); // the module that was paused: seek, then run it
      updateEditState();
      return true;
    }
    if (binary) {
      const b = binary;
      await ensurePlayer(b.sid ? 'sid' : 'it');
      if (!current()) return false;
      player.play(b.sid ? sidFile(b.buf) : b.buf);
      if (b.sid && sidModelChosen) player.setModel?.(+$('sidModel').value); // the user's chip, not the header's again
      playFactors();
      started = true; paused = false;
      return true;
    }
    $('meta').textContent = hosted ? 'no song loaded' : 'nothing loaded — Load a URL or drop a file first';
    return false;
  }
  function play(fromOrder) {
    // Nothing loaded or loading: the host starts a load first (synchronously sets pendingLoad).
    if (!pendingLoad && !doc && !binary && loadForPlay) loadForPlay();
    const waiting = pendingLoad;
    return playRequest(async (current) => {
      if (waiting && !(await waiting)) return false; // it failed (shown) or a newer load replaced it
      if (!current()) return false;
      return startPlayback(current, fromOrder);
    });
  }
  function doPause() { if (started && !paused) { player.pause(); paused = true; } }
  function doResume() { if (started && paused) { player.unpause(); paused = false; } }
  function stop() {
    playGen++; // a pending ▶ (or the compile it waits for) no longer goes ahead
    silenceAudition(); // and no note preview keeps sounding or starts afterwards
    if (!player) return;
    halt();
  }
  // Volume is a gain (0..1.5, 1 = as rendered); the slider moves along an audio taper
  // (player/volume-taper.js), so its position is never the gain itself.
  function setVolume(v) {
    volume = v;
    if (!muted) {
      $('vol').value = posFromGain(v);
      $('vol').setAttribute('aria-valuetext', `${Math.round(v * 100)}%`);
    }
    player?.setVol(effVol());
  }
  // Tempo and pitch are factors (1 = as written); ↺ or a double-click on the slider puts one back to 1.
  // The engine keeps them on its module, and every play() makes a new module at ×1, so
  // playFactors() hands the sliders' factors to each module played (a slider moved before any
  // engine existed included).
  // SidPlayer seeks by order (the order strip) and runs at the PAL frame rate, so the seek bar and
  // the tempo and pitch sliders are off, with the reason, while a SID song or .sid file is
  // loaded; the sliders keep their factors for the next IT song or module, and only the IT
  // engine is sent them.
  const sidLoaded = () => (!!doc && isSidSong(doc.json)) || !!binary?.sid;
  const itPlayer = () => (player && player === players.it ? player : null);
  const SID_TITLES = {
    seek: 'a SID tune seeks by order: pick one in the order strip',
    tempo: 'a SID tune plays at the PAL frame rate: tempo does not change it',
    pitch: 'a SID tune plays at the PAL frame rate: pitch does not change it',
  };
  function updateTransport() {
    const sid = sidLoaded();
    $('seek').disabled = sid;
    $('seek').title = sid ? SID_TITLES.seek : '';
    for (const name of ['tempo', 'pitch']) {
      $(name).disabled = $(name + 'Reset').disabled = sid;
      $(name).title = sid ? SID_TITLES[name] : `${name} ×${factors[name]} (double-click resets)`;
      $(name + 'Reset').title = sid ? SID_TITLES[name] : `reset ${name} to ×1`;
    }
  }
  function setFactor(name, f) {
    factors[name] = f;
    $(name).value = f;
    updateTransport();
    if (name === 'tempo') itPlayer()?.setTempo(f);
    else itPlayer()?.setPitch(f);
  }
  function playFactors() {
    const p = itPlayer();
    if (!p) return;
    if (factors.tempo !== 1) p.setTempo(factors.tempo);
    if (factors.pitch !== 1) p.setPitch(factors.pitch);
  }

  $('play').onclick = () => {
    if (!started || (paused && stale()) || (editMode && stale())) return play();
    if (paused) doResume();
  };
  $('pause').onclick = () => { paused ? doResume() : doPause(); };
  $('stop').onclick = stop;
  $('edit').onclick = () => {
    if (!doc) { offerConversion(); return; }
    editMode = !editMode;
    if (editMode) {
      selOrder = started ? cur.order : selOrder;
      syncStructureControls();
      syncCellInputs();
    }
    updateEditState();
  };
  $('seek').oninput = () => { seeking = true; };
  $('seek').onchange = () => { itPlayer()?.setPos(parseFloat($('seek').value)); seeking = false; };
  $('vol').oninput = () => setVolume(gainFromPos(parseFloat($('vol').value)));
  for (const name of ['tempo', 'pitch']) {
    $(name).oninput = () => setFactor(name, parseFloat($(name).value));
    $(name).ondblclick = $(name + 'Reset').onclick = () => setFactor(name, 1);
  }

  // click grid: header = mute/solo buttons, body = place edit cursor
  let dragX = null, wheelX = 0, touchX = null;
  patC.addEventListener('mousedown', (e) => {
    if (!grid) return;
    const r = patC.getBoundingClientRect();
    const x = e.clientX - r.left, y = e.clientY - r.top;
    const { rowH, headH, rowNumW } = LAYOUT;
    const nCh = grid.channels.length;
    const { chW, first } = channelView(r.width, nCh);
    const colAt = (px) => px < rowNumW ? -1 : first + Math.floor((px - rowNumW) / chW);
    if (y < headH) {
      const c = colAt(x);
      if (c < 0 || c >= nCh) return;
      const relX = x - (rowNumW + (c - first) * chW + 6);
      if (y >= 4 && y <= 18) {
        if (relX >= chW - 44 && relX < chW - 31) return toggleMute(c);
        if (relX >= chW - 28 && relX < chW - 15) return toggleSolo(c);
      }
      return;
    }
    if (!editMode) { dragX = { x: e.clientX, first, chW }; return; }
    activeInput()?.blur(); // a value typed there commits (its change fires) before the cursor moves
    const centerY = headH + (r.height - headH) / 2;
    const row = Math.round(dispRow + (y - centerY) / rowH);
    const ch = colAt(x);
    const pat = grid.patterns[viewPattern()];
    if (pat && row >= 0 && row < pat.rows.length && ch >= 0 && ch < nCh) {
      const chChanged = ch !== cursor.ch;
      cursor = { row, ch };
      if (chChanged) { syncInstToChannel(); syncStructureControls(); }
      syncCellInputs();
    }
  });

  // sideways channel scrolling: wheel/trackpad, or drag outside edit mode
  const onMouseMove = (e) => { if (dragX) chScroll = dragX.first - (e.clientX - dragX.x) / dragX.chW; };
  const onMouseUp = () => { dragX = null; };
  addEventListener('mousemove', onMouseMove);
  addEventListener('mouseup', onMouseUp);
  patC.addEventListener('wheel', (e) => {
    const dx = e.shiftKey ? e.deltaY : e.deltaX;
    if (!dx || editMode) return;
    e.preventDefault();
    wheelX += dx; // trackpads send many small deltas; step one channel per ~60px
    if (Math.abs(wheelX) >= 60) { chScroll += Math.trunc(wheelX / 60); wheelX %= 60; }
  }, { passive: false });
  patC.addEventListener('touchstart', (e) => { if (!editMode) touchX = { x: e.touches[0].clientX, first: chScroll }; }, { passive: true });
  patC.addEventListener('touchmove', (e) => {
    if (!touchX || !grid) return;
    chScroll = touchX.first - (e.touches[0].clientX - touchX.x) / channelView(patC.getBoundingClientRect().width, grid.channels.length).chW;
  }, { passive: true });
  patC.addEventListener('touchend', () => { touchX = null; });

  // ---------- keyboard ----------
  // This tracker's keys: focus inside it, or (globalKeys) on nothing in particular.
  const ownsKey = (e) => container.contains(e.target) ||
    (globalKeys && (e.target === document.body || e.target === document.documentElement || e.target === document));
  async function onKeyDown(e) {
    if (!ownsKey(e)) return;
    const tag = (e.target?.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'select' || tag === 'textarea' || e.target?.isContentEditable) {
      if (e.key === 'Escape') e.target.blur();
      return;
    }
    if (e.altKey) return;
    if (e.metaKey || e.ctrlKey) {
      const k = (e.key || '').toLowerCase();
      if (k === 'z' && doc) { e.preventDefault(); if (e.shiftKey) doc.redo(); else doc.undo(); }
      else if (k === 's' && doc) { e.preventDefault(); save(); }
      return;
    }

    // Space on a button or link reached from the keyboard presses it (the browser's own); after a
    // mouse click it stays play/pause.
    if (e.code === 'Space' && (tag === 'button' || tag === 'a') && e.target.matches?.(':focus-visible')) return;
    if (e.code === 'Space') {
      e.preventDefault();
      if (!started) { await play(); return; }
      if (paused) { stale() ? await play() : doResume(); }
      else if (stale() && editMode) { await play(); }
      else { doPause(); }
      return;
    }
    if (!editMode || !grid || !clampCursor()) return;

    const pat = grid.patterns[viewPattern()];
    const nCh = grid.channels.length;
    switch (e.key) {
      case 'ArrowUp': e.preventDefault(); cursor.row = (cursor.row - 1 + pat.rows.length) % pat.rows.length; syncCellInputs(); return;
      case 'ArrowDown': e.preventDefault(); cursor.row = (cursor.row + 1) % pat.rows.length; syncCellInputs(); return;
      case 'ArrowLeft': e.preventDefault(); cursor.ch = (cursor.ch - 1 + nCh) % nCh; syncInstToChannel(); syncStructureControls(); syncCellInputs(); return;
      case 'ArrowRight': e.preventDefault(); cursor.ch = (cursor.ch + 1) % nCh; syncInstToChannel(); syncStructureControls(); syncCellInputs(); return;
      case 'Tab': { // only in the pattern view itself; past the last (Shift: first) track it leaves the grid
        const ch = cursor.ch + (e.shiftKey ? -1 : 1);
        if (e.target !== patC || ch < 0 || ch >= nCh) return; // the browser moves focus
        e.preventDefault(); cursor.ch = ch; syncInstToChannel(); syncStructureControls(); syncCellInputs(); return;
      }
      case 'PageUp': e.preventDefault(); cursor.row = Math.max(0, cursor.row - 16); syncCellInputs(); return;
      case 'PageDown': e.preventDefault(); cursor.row = Math.min(pat.rows.length - 1, cursor.row + 16); syncCellInputs(); return;
      case 'Home': e.preventDefault(); cursor.row = 0; syncCellInputs(); return;
      case 'End': e.preventDefault(); cursor.row = pat.rows.length - 1; syncCellInputs(); return;
      case 'Delete': case 'Backspace': e.preventDefault(); delNote(); return;
      case '[': octave = Math.max(1, octave - 1); updateEditState(); return;
      case ']': octave = Math.min(8, octave + 1); updateEditState(); return;
      case '-': if (orders.length > 1) { e.preventDefault(); selOrder = (selOrder - 1 + orders.length) % orders.length; cursor.row = 0; markOrder(cur.order); syncStructureControls(); syncCellInputs(); } return;
      case '=': if (orders.length > 1) { e.preventDefault(); selOrder = (selOrder + 1) % orders.length; cursor.row = 0; markOrder(cur.order); syncStructureControls(); syncCellInputs(); } return;
      case ';': e.preventDefault(); $('cellVol').focus?.(); $('cellVol').select?.(); return;
      case "'": e.preventDefault(); $('cellFx').focus?.(); $('cellFx').select?.(); return;
      case 'a': setNote('=='); return; // note off: an ordinary sample loop keeps sounding
      case '1': setNote('^^'); return; // note cut: silence
    }
    const k = e.key.toLowerCase();
    if (k in PIANO) {
      e.preventDefault();
      const semi = octave * 12 + PIANO[k];
      if (semi < 120) setNote(NOTE_NAMES[semi % 12] + Math.floor(semi / 12));
    }
  }
  addEventListener('keydown', onKeyDown);

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    loadGen++; playGen++;
    converter?.dispose();
    clearTimeout(admissionTimer);
    cancelAnimationFrame(frame);
    removeEventListener('keydown', onKeyDown);
    removeEventListener('mousemove', onMouseMove);
    removeEventListener('mouseup', onMouseUp);
    unsubscribe?.();
    previewer.dispose();
    for (const p of Object.values(players)) {
      if (!p) continue;
      try { p.stop(); } catch {}
      p.context.close().catch(() => {});
    }
    players.it = players.sid = player = null;
    container.innerHTML = '';
  }

  return {
    load, loadModule, convertModule, play, stop, setVolume, destroy,
    get doc() { return doc; },
    toolbar: $('toolbar'), // the host page's own controls go here (the public page's song box)
    // Read-only view of the transport and editor, for the host page and tests.
    get state() {
      return { playing: playing(), started, stale: stale(), compiledNode, version, editMode, cursor: { ...cursor }, grid, player,
        mutes: [...chMute], solo: chSolo, converting: !!conversion, meters: [...vuDisp],
        admission: admission && { ok: admission.ok, errors: [...admission.errors], checking: admissionChecking } };
    },
  };
}
