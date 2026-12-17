/**
 * it2json core: an Impulse Tracker module (bytes) to song JSON, with a report of what the song
 * format cannot hold. Browser-safe: no fs, path, process or Buffer, so the tracker page (in a
 * worker) converts a module a visitor opens, and tools/it2json.js is the command line over it.
 *
 * The output is the structure tools/json2it.js compiles: samples become raw itwriter samples
 * (float PCM in the JSON). A module json2it wrote comes back byte-identical through json2it.
 *
 * Whatever the song format cannot hold (instrument envelopes and NNA, sample vibrato and default
 * pan, channel pan and volume, global volume, `+++` and order entries after `---`, note fades,
 * OpenMPT extensions) is listed in the report as dropped or approximated, never silently lost.
 * parseIt keeps every field it reads (instruments in full) so the song format can take more later.
 *
 * Hostile input: every size is checked against the file and the limits (MAX_SAMPLE_FRAMES,
 * MAX_CELLS, 255 samples and instruments, 254 patterns, 1..1024 rows, 64 channels) before
 * anything is decoded or allocated for it.
 */

import { validateSong } from './validate-song.js';

const NOTES = ['C-', 'C#', 'D-', 'D#', 'E-', 'F-', 'F#', 'G-', 'G#', 'A-', 'A#', 'B-'];
export const noteName = (n) => NOTES[n % 12] + Math.floor(n / 12);

// Header flags itwriter writes (stereo, linear slides, MIDI pitch controller) and
// the sample header fields it fixes: anything else is reported.
const WRITER_FLAGS = 0x49;

// Limits checked before anything is decoded, so a small hostile file cannot make the
// parser allocate gigabytes: decoded sample frames (all channels, Int16) and pattern
// cells summed over the module (a pattern may share another's packed data). A caller may
// lower them (options maxSampleFrames and maxCells): the browser tracker decodes no more
// sample frames than a song it can save could hold.
export const MAX_SAMPLE_FRAMES = 1 << 26; // 128 MiB of 16-bit PCM
export const MAX_CELLS = 1 << 22;
const limits = (opts) => ({
  maxSampleFrames: Math.min(MAX_SAMPLE_FRAMES, opts.maxSampleFrames ?? MAX_SAMPLE_FRAMES),
  maxCells: Math.min(MAX_CELLS, opts.maxCells ?? MAX_CELLS),
});

// ---------------------------------------------------------------------------
// Parsing: the IT file as it is, field for field (ITTECH.TXT, OpenMPT Load_it.cpp)

/**
 * Parse an IT module. Throws on a file that is not IT or is cut short, and on one past the
 * limits (opts: { maxSampleFrames, maxCells }, at most MAX_SAMPLE_FRAMES and MAX_CELLS).
 */
export function parseIt(input, opts = {}) {
  const { maxSampleFrames, maxCells } = limits(opts);
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const need = (off, len, what) => {
    if (off < 0 || off + len > bytes.length) throw new Error(`truncated IT file: ${what} at ${off} needs ${len} bytes`);
  };
  const u8 = (o) => view.getUint8(o), u16 = (o) => view.getUint16(o, true), u32 = (o) => view.getUint32(o, true);
  const str = (o, n) => {
    let s = '';
    for (let i = 0; i < n && bytes[o + i]; i++) s += String.fromCharCode(bytes[o + i]);
    return s;
  };

  need(0, 0xC0, 'header');
  if (str(0, 4) !== 'IMPM') throw new Error('not an Impulse Tracker module (no IMPM signature)');
  const header = {
    title: str(4, 26),
    highlight: [u8(0x1E), u8(0x1F)],
    ordNum: u16(0x20), insNum: u16(0x22), smpNum: u16(0x24), patNum: u16(0x26),
    cwt: u16(0x28), cmwt: u16(0x2A), flags: u16(0x2C), special: u16(0x2E),
    globalVolume: u8(0x30), mixVolume: u8(0x31), speed: u8(0x32), tempo: u8(0x33),
    separation: u8(0x34), pwd: u8(0x35),
    msgLength: u16(0x36), msgOffset: u32(0x38), reserved: str(0x3C, 4),
    channelPan: [...bytes.subarray(0x40, 0x80)],
    channelVolume: [...bytes.subarray(0x80, 0xC0)],
  };
  // The song format holds 255 samples and 254 patterns; IT holds no more than 255 instruments.
  if (header.smpNum > 255) throw new Error(`${header.smpNum} samples: the song format holds 255`);
  if (header.insNum > 255) throw new Error(`${header.insNum} instruments: IT holds 255`);
  let off = 0xC0;
  need(off, header.ordNum + 4 * (header.insNum + header.smpNum + header.patNum), 'order and pointer tables');
  const orders = [...bytes.subarray(off, off + header.ordNum)];
  off += header.ordNum;
  const table = (n) => { const t = []; for (let i = 0; i < n; i++, off += 4) t.push(u32(off)); return t; };
  const insPtr = table(header.insNum), smpPtr = table(header.smpNum), patPtr = table(header.patNum);
  while (patPtr.length && !patPtr[patPtr.length - 1]) patPtr.pop(); // trailing empty slots
  if (patPtr.length > 254) throw new Error(`${patPtr.length} patterns: the song format holds 254`);

  // Between the tables and the first data block: edit history, MIDI macros, then chunks.
  const firstData = Math.min(bytes.length, ...[...insPtr, ...smpPtr, ...patPtr].filter((p) => p > 0),
    ...(header.special & 1 && header.msgLength ? [header.msgOffset] : []));
  const extras = [];
  if (header.special & 0x02 && off + 2 <= firstData) {
    // Older cozy-tracker modules (and some other writers) set the flag without the block:
    // a count that does not fit before the first data block, or a chunk id, means none.
    const n = u16(off);
    if (off + 2 + 8 * n <= firstData && !/^(PNAM|CNAM)$/.test(str(off, 4))) {
      if (n) extras.push({ id: 'edit history', entries: n });
      off += 2 + 8 * n;
    }
  }
  if (header.special & 0x08) { extras.push({ id: 'MIDI configuration' }); off += 4896; }
  let patternNames = [], channelNames = [];
  while (off + 8 <= firstData && /^[\x20-\x7e]{4}$/.test(str(off, 4))) {
    const id = str(off, 4), len = u32(off + 4);
    if (off + 8 + len > bytes.length) break;
    const names = (w) => Array.from({ length: Math.floor(len / w) }, (_, i) => str(off + 8 + i * w, w));
    if (id === 'PNAM') patternNames = names(32);
    else if (id === 'CNAM') channelNames = names(20);
    else extras.push({ id, length: len });
    off += 8 + len;
  }

  let message = '';
  if (header.special & 1 && header.msgLength) {
    need(header.msgOffset, header.msgLength, 'song message');
    message = str(header.msgOffset, header.msgLength);
  }

  const instruments = insPtr.map((p, i) => (p ? parseInstrument(p, i, header.cmwt) : null));
  function parseInstrument(o, i, cmwt) {
    need(o, 0x22A, `instrument ${i + 1}`);
    if (str(o, 4) !== 'IMPI') throw new Error(`instrument at ${o}: no IMPI signature`);
    const keyboard = [];
    for (let k = 0; k < 120; k++) keyboard.push([u8(o + 0x40 + 2 * k), u8(o + 0x41 + 2 * k)]);
    if (cmwt < 0x200) { // IT 1.x instruments: one volume envelope of plain points
      return {
        old: true, filename: str(o + 4, 12), flags: u8(o + 0x11), fadeout: u16(o + 0x18),
        nna: u8(o + 0x1A), dct: u8(o + 0x1B), name: str(o + 0x20, 26), keyboard,
        volEnv: { flags: u8(o + 0x11) & 1 },
      };
    }
    const env = (e) => ({
      flags: u8(e), count: u8(e + 1), loop: [u8(e + 2), u8(e + 3)], sustain: [u8(e + 4), u8(e + 5)],
      nodes: Array.from({ length: Math.min(25, u8(e + 1)) }, (_, n) => [view.getInt8(e + 6 + 3 * n), u16(e + 7 + 3 * n)]),
    });
    return {
      filename: str(o + 4, 12), nna: u8(o + 0x11), dct: u8(o + 0x12), dca: u8(o + 0x13),
      fadeout: u16(o + 0x14), pps: view.getInt8(o + 0x16), ppc: u8(o + 0x17),
      globalVolume: u8(o + 0x18), pan: u8(o + 0x19), randomVolume: u8(o + 0x1A), randomPan: u8(o + 0x1B),
      name: str(o + 0x20, 26), filterCutoff: u8(o + 0x3A), filterResonance: u8(o + 0x3B),
      midiChannel: u8(o + 0x3C), midiProgram: u8(o + 0x3D), midiBank: u16(o + 0x3E), keyboard,
      volEnv: env(o + 0x130), panEnv: env(o + 0x182), pitchEnv: env(o + 0x1D4),
    };
  }

  const headers = smpPtr.map((p, i) => {
    need(p, 0x50, `sample ${i + 1} header`);
    if (str(p, 4) !== 'IMPS') throw new Error(`sample ${i + 1}: no IMPS signature`);
    return {
      filename: str(p + 4, 12), globalVolume: u8(p + 0x11), flags: u8(p + 0x12), volume: u8(p + 0x13),
      name: str(p + 0x14, 26), convert: u8(p + 0x2E), pan: u8(p + 0x2F), length: u32(p + 0x30),
      loopStart: u32(p + 0x34), loopEnd: u32(p + 0x38), c5speed: u32(p + 0x3C),
      susStart: u32(p + 0x40), susEnd: u32(p + 0x44), pointer: u32(p + 0x48),
      vibrato: { speed: u8(p + 0x4C), depth: u8(p + 0x4D), type: u8(p + 0x4E), rate: u8(p + 0x4F) },
    };
  });
  // Every sample's data must fit in the file (compressed data: at least a bit a frame)
  // and all of them in the budget, before any of it is decoded.
  let frames = 0;
  headers.forEach((s, i) => {
    if (!(s.flags & 1) || !s.length) return;
    checkSampleSize(bytes, s, i);
    frames += s.length * (s.flags & 4 ? 2 : 1);
  });
  if (frames > maxSampleFrames) throw new Error(`samples declare ${frames} frames; at most ${maxSampleFrames} are decoded`);
  const samples = headers.map((s, i) => ({ ...s, channels: s.flags & 1 && s.length ? readSampleData(bytes, s, i) : [] }));

  const packed = patPtr.map((p, i) => {
    if (!p) return null; // a null pointer is an empty 64-row pattern
    need(p, 8, `pattern ${i} header`);
    const len = u16(p), rows = u16(p + 2);
    if (rows < 1 || rows > 1024) throw new Error(`pattern ${i} has ${rows} rows (1..1024 supported)`);
    need(p + 8, len, `pattern ${i} data`);
    return { rows, data: bytes.subarray(p + 8, p + 8 + len) };
  });
  // Each cell takes at least one packed byte (a row may repeat a channel), counted per use.
  const cells = packed.reduce((n, p) => n + (p ? p.data.length : 0), 0);
  if (cells > maxCells) throw new Error(`patterns hold ${cells} packed bytes, up to as many cells; at most ${maxCells} are decoded`);
  const patterns = packed.map((p, i) => (p ? { rows: p.rows, cells: unpackPattern(p.data, p.rows, i) } : { rows: 64, cells: [], empty: true }));

  return { header, orders, instruments, samples, patterns, patternNames, channelNames, message, extras,
    trailer: findTrailer(bytes) };
}

// OpenMPT appends its extended song and instrument properties after the last block: the ids
// found in the last 64 KiB, in this order.
function findTrailer(bytes) {
  const from = Math.max(0, bytes.length - 65536);
  return ['STPM', 'XTPM', 'MPTX'].filter((id) => {
    const c = [...id].map((ch) => ch.charCodeAt(0));
    for (let i = from; i + 4 <= bytes.length; i++) {
      if (bytes[i] === c[0] && bytes[i + 1] === c[1] && bytes[i + 2] === c[2] && bytes[i + 3] === c[3]) return true;
    }
    return false;
  });
}

/**
 * The packed IT pattern format: a channel byte (bit 7: a new mask follows),
 * a mask (bits 0-3: note, instrument, volume, effect follow; bits 4-7: repeat
 * the channel's last one), then the values. Cells are listed as they appear.
 * Channels past 64 (an MPTM extension) are refused.
 */
export function unpackPattern(data, rows, index = 0) {
  const cells = [];
  const lastMask = new Array(64).fill(0), last = Array.from({ length: 64 }, () => ({}));
  let o = 0, row = 0;
  const byte = () => {
    if (o >= data.length) throw new Error(`pattern ${index}: packed data ends inside row ${row}`);
    return data[o++];
  };
  while (row < rows && o < data.length) {
    const cv = byte();
    if (cv === 0) { row++; continue; }
    // 0x80 is a mask flag with channel 0, which no channel has (IT counts them from 1).
    if (cv === 0x80) throw new Error(`pattern ${index} row ${row}: channel marker 0x80 names no channel`);
    const ch = (cv & 0x7F) - 1;
    if (ch > 63) throw new Error(`pattern ${index} row ${row}: channel ${ch + 1}; IT holds 64`);
    const mask = cv & 0x80 ? (lastMask[ch] = byte()) : lastMask[ch];
    const cell = { row, ch }, prev = last[ch];
    if (mask & 1) prev.note = cell.note = byte();
    if (mask & 2) prev.instrument = cell.instrument = byte();
    if (mask & 4) prev.vol = cell.vol = byte();
    if (mask & 8) { prev.fx = cell.fx = byte(); prev.param = cell.param = byte(); }
    if (mask & 16 && prev.note !== undefined) cell.note = prev.note;
    if (mask & 32 && prev.instrument !== undefined) cell.instrument = prev.instrument;
    if (mask & 64 && prev.vol !== undefined) cell.vol = prev.vol;
    if (mask & 128 && prev.fx !== undefined) { cell.fx = prev.fx; cell.param = prev.param; }
    cells.push(cell);
  }
  return cells;
}

// ---------------------------------------------------------------------------
// Sample data: 8/16-bit, signed/unsigned, mono/stereo, IT214/IT215 compressed.
// Every sample comes back as Int16 channels (8-bit data scaled by 256).

// Refuse what the decoder cannot read, and a length the data in the file cannot hold.
function checkSampleSize(bytes, s, index) {
  const at = `sample ${index + 1}`, nch = s.flags & 4 ? 2 : 1, avail = Math.max(0, bytes.length - s.pointer);
  if (s.convert & 0x10) throw new Error(`${at}: TX-Wave 12-bit data is not supported`);
  if (s.flags & 8) {
    if (s.convert & 0x0A) throw new Error(`${at}: compressed data with conversion flags 0x${s.convert.toString(16)} is not supported`);
    const blocks = Math.ceil(s.length / (s.flags & 2 ? 0x4000 : 0x8000));
    if (nch * (2 * blocks + Math.ceil(s.length / 8)) > avail) throw new Error(`${at}: ${s.length} compressed frames cannot fit in the ${avail} bytes left in the file`);
  } else {
    if ((s.convert & 0x0C) === 0x0C && s.flags & 2) throw new Error(`${at}: both delta conversions (0x04 and 0x08) set`);
    if (s.length * (s.flags & 2 ? 2 : 1) * nch > avail) throw new Error(`${at}: data runs past the end of the file`);
  }
}

function readSampleData(bytes, s, index) {
  const is16 = Boolean(s.flags & 2), stereo = Boolean(s.flags & 4), n = s.length;
  const nch = stereo ? 2 : 1;
  if (s.flags & 8) {
    const out = [];
    let pos = s.pointer;
    for (let c = 0; c < nch; c++) {
      const [pcm, next] = itDecompress(bytes, pos, n, is16, Boolean(s.convert & 4), index);
      out.push(pcm);
      pos = next;
    }
    return out;
  }
  const width = is16 ? 2 : 1;
  const signed = Boolean(s.convert & 1), bigEndian = Boolean(s.convert & 2), delta = Boolean(s.convert & 4);
  return Array.from({ length: nch }, (_, c) => {
    let raw = bytes.subarray(s.pointer + c * n * width, s.pointer + (c + 1) * n * width);
    if (s.convert & 8 && is16) { // byte delta (OpenMPT's PTM 8-to-16 flag, 16-bit only): a running sum over the bytes
      raw = Uint8Array.from(raw);
      for (let i = 1; i < raw.length; i++) raw[i] += raw[i - 1];
    }
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const pcm = new Int16Array(n);
    let acc = 0;
    for (let i = 0; i < n; i++) {
      const p = i * width;
      let v = is16 ? view.getUint16(p, !bigEndian) : raw[p];
      if (delta) v = acc = (acc + v) & (is16 ? 0xFFFF : 0xFF);
      if (is16) v = signed ? (v << 16) >> 16 : v - 0x8000;
      else v = (signed ? (v << 24) >> 24 : v - 0x80) * 256;
      pcm[i] = v;
    }
    return pcm;
  });
}

/**
 * IT214 (and IT215 with `doubleDelta`) sample decompression, as Impulse Tracker
 * 2.14 writes it: blocks of 0x8000 bytes of output (a 16-bit length, then a
 * bit stream read LSB first) with a variable bit width and delta coding.
 * Returns [Int16Array (8-bit values scaled by 256), offset after the data].
 */
export function itDecompress(bytes, start, length, is16, doubleDelta, index = 0) {
  if (length > Math.max(0, bytes.length - start) * 8) throw new Error(`sample ${index + 1}: ${length} compressed frames cannot fit in the file`);
  const out = new Int16Array(length);
  const top = is16 ? 17 : 9;       // the widest code: a value plus the width-change bit
  const blockFrames = is16 ? 0x4000 : 0x8000;
  let pos = start, done = 0;
  while (done < length) {
    if (pos + 2 > bytes.length) throw new Error(`sample ${index + 1}: compressed data ends early`);
    const blockLen = bytes[pos] | (bytes[pos + 1] << 8);
    pos += 2;
    if (pos + blockLen > bytes.length) throw new Error(`sample ${index + 1}: compressed block runs past the end of the file`);
    // Bits are counted within the block (at most 65535 * 8), so offsets stay exact in any file size.
    const base = pos, bits = blockLen * 8;
    let bit = 0;
    const read = (w) => {
      let v = 0;
      for (let i = 0; i < w; i++, bit++) {
        if (bit >= bits) throw new Error(`sample ${index + 1}: compressed block ends early`);
        v |= ((bytes[base + (bit >>> 3)] >> (bit & 7)) & 1) << i;
      }
      return v;
    };
    const frames = Math.min(blockFrames, length - done);
    let width = top, d1 = 0, d2 = 0, i = 0;
    while (i < frames) {
      let v = read(width);
      if (width < 7) { // short widths: one reserved code announces a new width
        if (v === 1 << (width - 1)) {
          v = read(is16 ? 4 : 3) + 1;
          width = v < width ? v : v + 1;
          continue;
        }
      } else if (width < top) { // middle widths: a small range at the top of the codes
        const border = ((is16 ? 0xFFFF : 0xFF) >> (top - width)) - (is16 ? 8 : 4);
        if (v > border && v <= border + (is16 ? 16 : 8)) {
          v -= border;
          width = v < width ? v : v + 1;
          continue;
        }
      } else if (width === top) { // full width: the top bit announces a new width
        if (v & (1 << (top - 1))) {
          width = (v + 1) & 0xFF;
          if (width < 1 || width > top) throw new Error(`sample ${index + 1}: invalid compressed bit width`);
          continue;
        }
      } else throw new Error(`sample ${index + 1}: invalid compressed bit width`);
      if (width < (is16 ? 16 : 8)) { const shift = 32 - width; v = (v << shift) >> shift; } // sign-extend the short code
      const wrap = is16 ? (x) => (x << 16) >> 16 : (x) => (x << 24) >> 24;
      d1 = wrap(d1 + v);
      d2 = wrap(d2 + d1);
      const value = doubleDelta ? d2 : d1;
      out[done + i] = is16 ? value : value * 256;
      i++;
    }
    done += frames;
    pos = base + blockLen;
  }
  return [out, pos];
}

// ---------------------------------------------------------------------------
// Float PCM that itwriter turns back into the same 16-bit values. itwriter
// writes s < 0 ? s * 0x8000 : s * 0x7FFF, truncated toward zero; the float
// chosen sits mid-interval, as short as still exact.

export const writerInt16 = (s) => {
  const c = Math.max(-1, Math.min(1, s));
  return Math.trunc(c < 0 ? c * 0x8000 : c * 0x7FFF);
};
let floatTable = null;
export function pcmFloat(v) {
  if (!floatTable) floatTable = new Float64Array(65536).fill(NaN);
  const k = v + 32768;
  if (!Number.isNaN(floatTable[k])) return floatTable[k];
  let f = v === 0 ? 0 : v === 32767 ? 1 : v === -32768 ? -1 : NaN;
  if (Number.isNaN(f)) {
    const mid = v > 0 ? (v + 0.5) / 32767 : (v - 0.5) / 32768;
    f = mid;
    for (let p = 4; p <= 17; p++) {
      const c = Number(mid.toPrecision(p));
      if (writerInt16(c) === v) { f = c; break; }
    }
  }
  return (floatTable[k] = f);
}
// The float32 counterpart, for float WAV files.
export function pcmFloat32(v) {
  const f = Math.fround(pcmFloat(v));
  return writerInt16(f) === v ? f : Math.fround(v > 0 ? (v + 0.5) / 32767 : (v - 0.5) / 32768);
}

// ---------------------------------------------------------------------------
// Mapping: the parsed module to the song JSON json2it compiles.

const VOL_RANGES = [ // IT volume column byte ranges and the song's letters (itwriter volToValue)
  [0, 64, 'v'], [65, 74, 'a'], [75, 84, 'b'], [85, 94, 'c'], [95, 104, 'd'],
  [105, 114, 'e'], [115, 124, 'f'], [128, 192, 'p'], [193, 202, 'g'], [203, 212, 'h'],
];
export function volName(b) {
  const r = VOL_RANGES.find(([lo, hi]) => b >= lo && b <= hi);
  return r ? `${r[2]}${String(b - r[0]).padStart(r[2] === 'v' || r[2] === 'p' ? 2 : 1, '0')}` : null;
}
const hex2 = (n) => n.toString(16).toUpperCase().padStart(2, '0');

// The reader keeps text bytes as they are (one character per byte), but itwriter writes every
// text field as ASCII (é becomes e, what has no ASCII form becomes ?): report what will change.
function checkAscii(text, what, warn) {
  const m = /[^\x00-\x7f]/.exec(text || '');
  if (m) warn(`${what}: byte 0x${hex2(m[0].charCodeAt(0))} past ASCII; json2it writes the text as ASCII`);
}

/**
 * Convert an IT module to song JSON. Returns { song, warnings, parsed }: warnings is a Map of
 * message -> count, parsed is parseIt's result. opts: manifest (an adaptive manifest object to
 * attach), maxSampleFrames and maxCells (parseIt's limits), and sampleDef(sample, index, warn),
 * which replaces each imported sample before the song is validated (the CLI's --samples-dir
 * turns them into WAV references there). An imported sample keeps its Int16 channels in a
 * non-enumerable `pcm`.
 */
export function itToSong(input, opts = {}) {
  const it = parseIt(input, opts);
  const { header } = it;
  const warnings = new Map();
  const warn = (m) => warnings.set(m, (warnings.get(m) || 0) + 1);

  const song = { title: it.header.title };
  checkAscii(it.header.title, 'title', warn);
  checkAscii(it.message, 'song message', warn);
  if (it.message) song.message = it.message.replace(/\r\n?/g, '\n');
  if (song.message && song.message.length > 8000) {
    warn('song message longer than 8000 characters cut to 8000');
    song.message = song.message.slice(0, 8000);
  }
  song.bpm = header.tempo;
  if (song.bpm < 32) { warn(`initial tempo ${header.tempo} below 32 raised to 32`); song.bpm = 32; }
  song.ticks = header.speed;
  if (!song.ticks) { warn('initial speed 0 replaced by 6'); song.ticks = 6; }
  song.mixvol = header.mixVolume;
  if (song.mixvol > 128) { warn(`mix volume ${header.mixVolume} above 128 lowered to 128`); song.mixvol = 128; }

  // Header settings itwriter fixes.
  if (header.globalVolume !== 128) warn(`global volume ${header.globalVolume} dropped (written as 128; scale the samples or add V${hex2(Math.min(128, header.globalVolume))} on the first row)`);
  if (header.separation !== 128) warn(`pan separation ${header.separation} dropped (written as 128)`);
  if (!(header.flags & 1)) warn('mono mixing flag dropped (written as stereo)');
  if (!(header.flags & 8)) warn('Amiga slides dropped (written with linear slides)');
  if (header.flags & 0x10) warn('old effects mode dropped');
  if (header.flags & 0x20) warn('Gxx shared memory with Exx/Fxx dropped');
  // Channels: as many as the patterns use. Initial pan and volume go to channelpan and
  // channelvol, up to the last channel that differs from centre and full volume; mute and
  // surround have no place there (reported for the channels that play).
  let width = 1;
  for (const p of it.patterns) for (const c of p.cells) width = Math.max(width, c.ch + 1);
  const pans = [], vols = [];
  for (let c = 0; c < 64; c++) {
    const used = c < width;
    let pan = header.channelPan[c], vol = header.channelVolume[c];
    if (pan & 0x80) { if (used) warn(`channel ${c} muted in the header: played unmuted`); pan &= 0x7F; }
    if (pan === 100) { if (used) warn(`channel ${c} surround pan written centred`); pan = 32; }
    else if (pan > 64) { if (used) warn(`channel ${c} pan ${pan} beyond 64 written centred`); pan = 32; }
    if (vol > 64) { if (used) warn(`channel ${c} volume ${vol} lowered to 64`); vol = 64; }
    pans.push(pan);
    vols.push(vol);
  }
  const upToLast = (list, value) => list.slice(0, list.findLastIndex((v) => v !== value) + 1);
  for (const e of it.extras) warn(`${e.id} ignored`);
  if (header.special & 0x02 && !it.extras.some((e) => e.id === 'edit history')) warn('edit history flag (no history stored) cleared');
  if (it.trailer.length) warn(`OpenMPT extended properties (${it.trailer.join(', ')}) ignored`);
  if (header.reserved === 'OMPT') warn('OpenMPT interpretation flag (OMPT) dropped');
  if (header.cwt !== 0xD1CE) warn(`tracker id 0x${header.cwt.toString(16).toUpperCase()} written as cozy-tracker's 0xD1CE`);

  // Samples. An empty slot keeps its number as a one-frame silent sample.
  song.samples = it.samples.map((s, i) => importSample(s, i, warn));
  if (!song.samples.length) { warn('module has no samples: added a silent one'); song.samples.push(silentSample('')); }

  const channelNames = it.channelNames.length ? it.channelNames.slice(0, 64) : null;
  channelNames?.forEach((n, c) => checkAscii(n, `channel ${c} name`, warn));

  // Orders: `+++` entries are skipped and jump targets renumbered; the song ends at `---`.
  const kept = [], newIndex = [];
  let ended = false;
  it.orders.forEach((p, i) => {
    if (ended) return;
    if (p === 255) { ended = true; return; }
    newIndex[i] = kept.length;
    if (p !== 254) kept.push(p);
  });
  const end = it.orders.indexOf(255) < 0 ? it.orders.length : it.orders.indexOf(255);
  const after = it.orders.slice(end + 1).filter((p) => p !== 255);
  if (after.length) warn(`${after.length} order entries after --- dropped (a Bxx jump there now goes to order 0)`);
  const skips = it.orders.slice(0, end).filter((p) => p === 254).length;
  if (skips) warn(`${skips} +++ order entries dropped (Bxx targets renumbered)`);
  const retarget = (t) => (t < newIndex.length && newIndex[t] < kept.length ? newIndex[t] : 0);

  // Instrument mode. The song format gives each sample one instrument that plays it on every
  // note (itwriter's layout): when every instrument is like that, pattern instrument numbers
  // just become their samples' numbers. Other keyboards (transposing, or split across samples)
  // are collapsed to the samples they play, cell by cell.
  const instrumentMode = Boolean(header.flags & 4);
  const simple = instrumentMode && it.instruments.every((ins) => !ins || keyboardSample(ins));
  if (instrumentMode) importInstruments(it.instruments, song.samples, simple, warn);
  const patterns = it.patterns.map((p, pi) => {
    const channels = Array.from({ length: width }, () => ({}));
    // Instrument mode: each channel's instrument, last note and the sample now playing,
    // followed down the pattern (state carried across patterns is not known here).
    const channelIns = new Array(64).fill(0), channelNote = new Array(64).fill(60), channelSmp = new Array(64).fill(0);
    for (const cell of p.cells) {
      const ev = {}, ch = cell.ch;
      let note = cell.note, ins = cell.instrument;
      if (note !== undefined && note >= 120 && note < 254) { warn('note fade dropped (the song format has no fade note)'); note = undefined; }
      const real = note !== undefined && note < 120;
      if (simple) {
        if (ins) {
          const inst = it.instruments[ins - 1];
          if (inst) ins = keyboardSample(inst);
          else { warn(`instrument ${ins} not in the module dropped`); ins = undefined; }
        }
      } else if (instrumentMode && (ins || real)) {
        if (ins) channelIns[ch] = ins;
        const inst = it.instruments[channelIns[ch] - 1];
        if (!inst) {
          if (ins) { warn(`instrument ${ins} not in the module dropped`); ins = undefined; }
          else warn('note before any instrument in its pattern channel left without one');
        } else {
          if (!real) warn('instrument without a note mapped through its channel\'s last note');
          const [mapped, smp] = inst.keyboard[real ? note : channelNote[ch]];
          if (real) { channelNote[ch] = note; if (mapped < 120) note = mapped; }
          if (!smp) { warn('instrument note mapped to no sample left without a sample'); ins = undefined; }
          else if (ins || smp !== channelSmp[ch]) {
            if (!ins) warn('sample number added where an instrument\'s keyboard switches sample');
            ins = channelSmp[ch] = smp;
          } else ins = undefined;
        }
      }
      if (note !== undefined) ev.note = note === 255 ? '==' : note === 254 ? '^^' : noteName(note);
      if (ins !== undefined) {
        if (ins === 0) warn('instrument 0 in a cell dropped');
        else if (ins > song.samples.length) warn(`instrument ${ins} beyond the ${song.samples.length} samples dropped`);
        else ev.instrument = ins - 1;
      }
      if (cell.vol !== undefined) {
        const v = volName(cell.vol);
        if (v) ev.vol = v; else warn(`volume column byte ${cell.vol} dropped (no IT meaning)`);
      }
      if (cell.fx !== undefined) {
        if (cell.fx >= 1 && cell.fx <= 26) {
          const param = cell.fx === 2 && (skips || after.length) ? retarget(cell.param) : cell.param;
          ev.fx = String.fromCharCode(64 + cell.fx) + hex2(param);
        } else if (cell.fx === 0) {
          if (cell.param) warn('effect parameter without an effect dropped');
        } else warn(`OpenMPT effect ${cell.fx} beyond Z dropped`);
      }
      if (channels[ch][cell.row] !== undefined) warn('second cell for the same channel and row dropped');
      else channels[ch][cell.row] = ev;
    }
    const pattern = {};
    const name = it.patternNames[pi];
    if (name) pattern.name = name;
    checkAscii(name, `pattern ${pi} name`, warn);
    pattern.rows = p.rows;
    pattern.channels = channels;
    return pattern;
  });

  // Order entries naming a pattern the module does not store play as empty 64-row patterns.
  for (const p of kept) while (p >= patterns.length) {
    warn(`order names missing pattern ${patterns.length}: added an empty 64-row pattern`);
    patterns.push({ rows: 64, channels: Array.from({ length: width }, () => ({})) });
  }
  if (!patterns.length) patterns.push({ rows: 64, channels: [{}] });
  if (!kept.length) { warn('empty order list: playing pattern 0'); kept.push(0); }
  if (patterns.length > 254) throw new Error(`${patterns.length} patterns; the song format holds 254`);

  if (channelNames) song.channelnames = channelNames;
  if (upToLast(pans, 32).length) song.channelpan = upToLast(pans, 32);
  if (upToLast(vols, 64).length) song.channelvol = upToLast(vols, 64);
  song.order = kept;
  song.patterns = patterns;
  if (opts.manifest) song.adaptive = opts.manifest;

  if (opts.sampleDef) song.samples = song.samples.map((s, i) => opts.sampleDef(s, i, warn));

  const errors = validateSong(song);
  if (errors.length) throw new Error(`imported song does not validate:\n${errors.join('\n')}`);
  return { song, warnings, parsed: it };
}

function silentSample(name) {
  return { name, samplerate: 8363, channels: [[0]] };
}

// itwriter writes the DOS filename from `filename`, else from the name, and the name from
// `name`, else from the filename. Keep the filename where it differs from what the name gives,
// and report where the writer will fill in one from the other.
function sampleText(s, at, out, warn) {
  checkAscii(s.name, `${at} name`, warn);
  checkAscii(s.filename, `${at} filename`, warn);
  if (s.filename === s.name.slice(0, 12)) return;
  if (!s.filename) { warn(`${at}: empty DOS filename written as ${JSON.stringify(s.name.slice(0, 12))}`); return; }
  if (!s.name) warn(`${at}: no name: the filename ${JSON.stringify(s.filename)} becomes the name too`);
  out.filename = s.filename;
}

function importSample(s, i, warn) {
  const at = `sample ${i + 1}`;
  if (!s.channels.length) {
    if (s.flags & 1 && s.length) warn(`${at}: unreadable data replaced by silence`);
    else if (s.name || s.filename) warn(`${at}: empty sample slot kept as one silent frame`);
    const out = silentSample(s.name);
    sampleText(s, at, out, warn);
    return out;
  }
  if (s.flags & 8) warn(`${at}: IT21${s.convert & 4 ? 5 : 4} compressed data decompressed (written uncompressed)`);
  if (!(s.flags & 2)) warn(`${at}: 8-bit data widened to 16-bit`);
  if (!(s.convert & 1)) warn(`${at}: unsigned data converted to signed`);
  if (!(s.flags & 8)) {
    if (s.convert & 2) warn(`${at}: big-endian data converted`);
    if (s.convert & 4) warn(`${at}: delta-coded data decoded`);
    if (s.convert & 8) warn(s.flags & 2 ? `${at}: byte-delta data decoded` : `${at}: byte-delta flag ignored on 8-bit data (as OpenMPT does)`);
  }
  let pcm = s.channels;
  if (s.globalVolume !== 64) {
    const g = Math.min(64, s.globalVolume) / 64;
    warn(`${at}: sample global volume ${s.globalVolume} baked into the PCM`);
    pcm = pcm.map((c) => Int16Array.from(c, (v) => Math.round(v * g)));
  }
  if (s.pan & 0x80) warn(`${at}: default pan ${s.pan & 0x7F} dropped`);
  const vib = s.vibrato;
  if (vib.depth && vib.speed) warn(`${at}: auto-vibrato (speed ${vib.speed}, depth ${vib.depth}, type ${vib.type}, rate ${vib.rate}) dropped`);
  const out = {};
  if (s.name || !s.filename) out.name = s.name;
  sampleText(s, at, out, warn);
  out.samplerate = s.c5speed;
  if (!s.c5speed) { warn(`${at}: C5 speed 0 replaced by 8363`); out.samplerate = 8363; }
  if (s.c5speed > 9999999) warn(`${at}: C5 speed ${s.c5speed} above IT's 9999999`);
  if (s.volume !== 64) out.volume = Math.min(64, s.volume);
  if (s.volume > 64) warn(`${at}: default volume ${s.volume} lowered to 64`);
  const loop = (on, start, end, pingpong, what) => {
    if (!on) return undefined;
    const e = Math.min(end, s.length);
    if (start >= e) { warn(`${at}: empty ${what} (${start}..${end}) dropped`); return undefined; }
    if (end > s.length) warn(`${at}: ${what} end ${end} past the sample clamped to ${s.length}`);
    return pingpong ? { start, end: e, pingpong: true } : { start, end: e };
  };
  const l = loop(s.flags & 0x10, s.loopStart, s.loopEnd, s.flags & 0x40, 'loop');
  const sl = loop(s.flags & 0x20, s.susStart, s.susEnd, s.flags & 0x80, 'sustain loop');
  if (l) out.loop = l;
  if (sl) out.susloop = sl;
  out.channels = pcm.map((c) => Array.from(c, pcmFloat));
  Object.defineProperty(out, 'pcm', { value: pcm }); // the Int16 data, for WAVs; not in the JSON
  return out;
}

// The one sample an instrument plays, untransposed, on every note; 0 for any other keyboard.
function keyboardSample(ins) {
  const smp = ins.keyboard[0][1];
  return smp && ins.keyboard.every(([note, s], k) => note === k && s === smp) ? smp : 0;
}

const NNA_NAMES = ['cut', 'continue', 'off', 'fade'], DCT_NAMES = ['off', 'note', 'sample', 'instrument'], DCA_NAMES = ['cut', 'off', 'fade'];

/**
 * Each instrument's settings (validate-song's `instrument`: envelopes, nna, dct, dca, fadeout)
 * go to the samples its keyboard plays; what that object cannot hold is reported. A module in
 * instrument mode stays in it: with no settings anywhere, the first sample gets an empty object.
 */
function importInstruments(instruments, samples, simple, warn) {
  if (!simple) warn('instrument mode: keyboards that transpose or split across samples collapsed to the samples they play');
  // Two instruments playing one sample become one, even with equal settings: duplicate
  // checks and NNA then treat their notes as the same instrument's.
  const given = new Map(); // sample number -> [instrument number, its settings as JSON]
  instruments.forEach((ins, i) => {
    if (!ins) return;
    const at = `instrument ${i + 1}`;
    const settings = instrumentSettings(ins, at, warn), text = JSON.stringify(settings);
    for (const smp of new Set(ins.keyboard.map(([, s]) => s).filter((s) => s && s <= samples.length))) {
      if (given.has(smp)) {
        const [first, firstText] = given.get(smp);
        warn(`${at}: merged with instrument ${first}, which also plays sample ${smp}` +
          (firstText === text ? ' (same settings; duplicate checks and NNA now see one instrument)' : '; its settings dropped, the first kept'));
        continue;
      }
      given.set(smp, [i + 1, text]);
      if (Object.keys(settings).length) withInstrument(samples[smp - 1], settings);
    }
  });
  if (samples.length && !samples.some((s) => s.instrument)) withInstrument(samples[0], {});
}

// Put `instrument` before the PCM, where a person reading the JSON finds it.
function withInstrument(sample, instrument) {
  const { channels } = sample;
  delete sample.channels;
  sample.instrument = instrument;
  if (channels !== undefined) sample.channels = channels;
}

function instrumentSettings(ins, at, warn) {
  const out = {};
  const lost = [];
  if (ins.old) {
    if (ins.volEnv.flags & 1) lost.push('IT 1.x volume envelope');
    if (ins.fadeout) lost.push('IT 1.x fadeout');
  } else {
    for (const [key, env] of [['volenv', ins.volEnv], ['panenv', ins.panEnv], ['pitchenv', ins.pitchEnv]]) {
      const e = importEnvelope(env, key, `${at} ${key}`, warn);
      if (e) out[key] = e;
    }
  }
  const named = (key, names, v) => {
    if (!v) return;
    if (names[v]) out[key] = names[v]; else lost.push(`${key} ${v}`);
  };
  named('nna', NNA_NAMES, ins.nna);
  named('dct', DCT_NAMES, ins.dct);
  if (!ins.old) named('dca', DCA_NAMES, ins.dca);
  if (!ins.old && ins.fadeout) {
    out.fadeout = Math.min(256, ins.fadeout);
    if (ins.fadeout > 256) warn(`${at}: fadeout ${ins.fadeout} lowered to 256`);
  }
  if (!ins.old) {
    if (ins.globalVolume !== 128) lost.push(`global volume ${ins.globalVolume}`);
    if (!(ins.pan & 0x80)) lost.push(`default pan ${ins.pan}`);
    if (ins.randomVolume || ins.randomPan) lost.push('random volume/pan');
    if (ins.pps) lost.push('pitch-pan separation');
    if (ins.filterCutoff & 0x80 || ins.filterResonance & 0x80) lost.push('initial filter');
    if (ins.midiChannel) lost.push('MIDI output');
  }
  if (lost.length) warn(`${at}: ${lost.join(', ')} dropped`);
  return out;
}

// An enabled IT envelope as {points, loop?, sustain?, filter?}, or null. Disabled envelopes do
// not sound and are left out without a report.
function importEnvelope(env, kind, at, warn) {
  if (!(env.flags & 1)) return null;
  const [min, max] = kind === 'volenv' ? [0, 64] : [-32, 32];
  if (env.count > 25) warn(`${at}: ${env.count} points cut to 25`);
  let points = env.nodes.map(([value, tick]) => [tick, value]);
  if (points.length === 1) {
    warn(`${at}: one point written as two`);
    points = [points[0], [1, points[0][1]]];
  }
  if (points.length < 2 || points[0][0] !== 0 || points.some(([t], i) => t > 9999 || (i && t <= points[i - 1][0]))) {
    warn(`${at}: ${points.length < 2 ? 'no points' : 'ticks not rising from 0 (to at most 9999)'}: dropped`);
    return null;
  }
  if (points.some(([, v]) => v < min || v > max)) {
    warn(`${at}: values beyond ${min}..${max} clamped`);
    points = points.map(([t, v]) => [t, Math.max(min, Math.min(max, v))]);
  }
  const out = { points };
  for (const [key, bit] of [['loop', 2], ['sustain', 4]]) {
    if (!(env.flags & bit)) continue;
    const [a, b] = env[key];
    if (a <= b && b < points.length) out[key] = [a, b];
    else warn(`${at}: ${key} [${a}, ${b}] outside its ${points.length} points dropped`);
  }
  if (kind === 'pitchenv' && env.flags & 0x80) out.filter = true;
  if (env.flags & 0x08) warn(`${at}: envelope carry dropped (a new note restarts the envelope)`);
  return out;
}

/** Song JSON text: the generators' one-space indent, with PCM arrays on one line. */
export function songText(song) {
  const arrays = [];
  const text = JSON.stringify(song, (k, v) => {
    if (k === 'channels' && Array.isArray(v) && Array.isArray(v[0]) && typeof v[0][0] === 'number') {
      arrays.push(v.map((c) => JSON.stringify(c)));
      return `\u0000PCM${arrays.length - 1}\u0000`;
    }
    return v;
  }, 1);
  return text.replace(/"\\u0000PCM(\d+)\\u0000"/g, (_, n) => `[\n${arrays[n].map((a) => `   ${a}`).join(',\n')}\n  ]`);
}

/** The report's items: one line per warning, with its count when it happened more than once. */
export const reportItems = (warnings) => [...warnings].map(([m, n]) => `${n > 1 ? `${n} x ` : ''}${m}`);

/** The report lines for warnings, most frequent first within the order found. */
export function report(warnings) {
  if (!warnings.size) return 'everything carried over';
  return ['not carried over / approximated:', ...reportItems(warnings).map((line) => `  ${line}`)].join('\n');
}

/**
 * Bytes in, song out: { song, report, warnings }, report being reportItems(warnings) (empty when
 * everything carried over). opts as itToSong's. Throws on what parseIt or the mapping refuses.
 */
export function convertIt(input, opts = {}) {
  const { song, warnings } = itToSong(input, opts);
  return { song, report: reportItems(warnings), warnings };
}

/**
 * The module's size from its headers alone, nothing decoded: { title, samples, frames,
 * patterns, packedBytes, orders }. frames counts every channel of the samples that hold data,
 * packedBytes the pattern data (a pattern sharing another's counted again). Throws what parseIt
 * throws for the header, the tables, the sample and pattern headers and the limits (opts as
 * parseIt's), so a file it accepts here fails later only in data it has not read.
 */
export function itLayout(input, opts = {}) {
  const { maxSampleFrames, maxCells } = limits(opts);
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const need = (off, len, what) => {
    if (off < 0 || off + len > bytes.length) throw new Error(`truncated IT file: ${what} at ${off} needs ${len} bytes`);
  };
  const u8 = (o) => view.getUint8(o), u16 = (o) => view.getUint16(o, true), u32 = (o) => view.getUint32(o, true);
  need(0, 0xC0, 'header');
  if (String.fromCharCode(...bytes.subarray(0, 4)) !== 'IMPM') throw new Error('not an Impulse Tracker module (no IMPM signature)');
  let title = '';
  for (let i = 0; i < 26 && bytes[4 + i]; i++) title += String.fromCharCode(bytes[4 + i]);
  const ordNum = u16(0x20), insNum = u16(0x22), smpNum = u16(0x24), patNum = u16(0x26);
  if (smpNum > 255) throw new Error(`${smpNum} samples: the song format holds 255`);
  if (insNum > 255) throw new Error(`${insNum} instruments: IT holds 255`);
  const tables = 0xC0 + ordNum;
  need(0xC0, ordNum + 4 * (insNum + smpNum + patNum), 'order and pointer tables');
  const pointer = (i) => u32(tables + 4 * i);
  const patPtr = Array.from({ length: patNum }, (_, i) => pointer(insNum + smpNum + i));
  while (patPtr.length && !patPtr[patPtr.length - 1]) patPtr.pop();
  if (patPtr.length > 254) throw new Error(`${patPtr.length} patterns: the song format holds 254`);
  let frames = 0;
  for (let i = 0; i < smpNum; i++) {
    const p = pointer(insNum + i);
    need(p, 0x50, `sample ${i + 1} header`);
    if (String.fromCharCode(...bytes.subarray(p, p + 4)) !== 'IMPS') throw new Error(`sample ${i + 1}: no IMPS signature`);
    const s = { flags: u8(p + 0x12), convert: u8(p + 0x2E), length: u32(p + 0x30), pointer: u32(p + 0x48) };
    if (!(s.flags & 1) || !s.length) continue;
    checkSampleSize(bytes, s, i);
    frames += s.length * (s.flags & 4 ? 2 : 1);
  }
  if (frames > maxSampleFrames) throw new Error(`samples declare ${frames} frames; at most ${maxSampleFrames} are decoded`);
  let packedBytes = 0;
  patPtr.forEach((p, i) => {
    if (!p) return;
    need(p, 8, `pattern ${i} header`);
    const len = u16(p), rows = u16(p + 2);
    if (rows < 1 || rows > 1024) throw new Error(`pattern ${i} has ${rows} rows (1..1024 supported)`);
    need(p + 8, len, `pattern ${i} data`);
    packedBytes += len;
  });
  if (packedBytes > maxCells) throw new Error(`patterns hold ${packedBytes} packed bytes, up to as many cells; at most ${maxCells} are decoded`);
  return { title, samples: smpNum, frames, patterns: patPtr.length, packedBytes, orders: ordNum };
}
