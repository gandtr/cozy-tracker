// The pattern grid of an Impulse Tracker module, read from the file itself: the shape
// libopenmpt's worklet reports as meta.song (channels[], patterns[{name, rows: string[][]}],
// orders[{name, pat}]) and the same 13-wide cells ("C-5 01v40 J37"), so a page can draw a
// module's patterns before the audio engine (about 1.5 MB) is loaded. The embed player shows the
// first pattern with it while idle; tests/it-grid.test.js compares it with libopenmpt cell for
// cell on the site's demo modules and for every byte value of each column. (One known
// difference: in a file saved by OpenMPT, libopenmpt moves a volume-column offset, `o`, to the
// effect column.)
//
// It reads the header, the order list, the pattern pointers and the names, and unpacks a pattern
// when its rows are first read. Samples and instruments are not touched. A preview only: where
// the file is cut short or malformed it returns null or blank cells and never throws.
// Browser-safe (no Node imports).

const NOTES = ['C-', 'C#', 'D-', 'D#', 'E-', 'F-', 'F#', 'G-', 'G#', 'A-', 'A#', 'B-'];
const EMPTY = '... .. .. ...';
const MAX_ROWS = 1024, MAX_CHANNELS = 64;
// Packed pattern bytes read at most, summed over the patterns (many pointers may share one
// block): past it there is no preview. tools/it2json-core.js holds an import to the same count.
const MAX_PACKED = 1 << 22;
const hex2 = (n) => n.toString(16).toUpperCase().padStart(2, '0');

// The volume column byte as libopenmpt shows it: a letter and two hex digits.
const VOLUME = [
  [0, 64, 'v'], [65, 74, 'a'], [75, 84, 'b'], [85, 94, 'c'], [95, 104, 'd'], [105, 114, 'e'],
  [115, 124, 'f'], [128, 192, 'p'], [193, 202, 'g'], [203, 212, 'h'], [223, 232, 'o'],
];
function volumeText(b) {
  if (b === undefined) return ' ..';
  const r = VOLUME.find(([lo, hi]) => b >= lo && b <= hi);
  return r ? r[2] + hex2(b - r[0]) : ' ..';
}
function noteText(n) {
  if (n === undefined || n === 253) return '...';
  if (n < 128) return NOTES[n % 12] + Math.floor(n / 12).toString(16).toUpperCase(); // octave 10 is A
  if (n === 255) return '===';
  if (n === 254) return '^^^';
  return '~~~'; // every other value fades the note
}
// The effect letter by number, as libopenmpt's IT reader maps them (the number's low six bits,
// below 128): A..Z for 1..26, then OpenMPT's own; `.` is no effect. Without an effect a
// parameter is still shown (" 12").
const EFFECTS = ` ABCDEFGHIJKLMNOPQRSTUVWXYZ#\\???${'.'.repeat(18)}??${'.'.repeat(12)}`;
function effectText(fx, param) {
  const letter = fx < 128 ? EFFECTS[fx & 63] : '.';
  if (letter === '.' || (letter === ' ' && !param)) return '...';
  return letter + hex2(param ?? 0);
}
const cellText = (c) => `${noteText(c.note)} ${c.instrument ? hex2(c.instrument) : '..'}${volumeText(c.vol)} ${effectText(c.fx ?? 0, c.param)}`;

/** A pattern's packed data as rows of cells: [{ note, instrument, vol, fx, param }] per channel, sparse. */
function unpack(data, rows) {
  const out = Array.from({ length: rows }, () => []);
  const lastMask = new Uint8Array(MAX_CHANNELS), last = Array.from({ length: MAX_CHANNELS }, () => ({}));
  let o = 0, row = 0;
  while (row < rows && o < data.length) {
    const cv = data[o++];
    if (cv === 0) { row++; continue; }
    const ch = (cv - 1) & 63;
    if (cv & 0x80) { if (o >= data.length) break; lastMask[ch] = data[o++]; }
    const mask = lastMask[ch], prev = last[ch], cell = {};
    if (mask & 1) prev.note = cell.note = data[o++];
    if (mask & 2) prev.instrument = cell.instrument = data[o++];
    if (mask & 4) prev.vol = cell.vol = data[o++];
    if (mask & 8) { prev.fx = cell.fx = data[o++]; prev.param = cell.param = data[o++]; }
    if (o > data.length) break; // the data ended inside this cell
    if (mask & 16) cell.note = prev.note;
    if (mask & 32) cell.instrument = prev.instrument;
    if (mask & 64) cell.vol = prev.vol;
    if (mask & 128) { cell.fx = prev.fx; cell.param = prev.param; }
    out[row][ch] = cell;
  }
  return out;
}

/** Whether the bytes begin an Impulse Tracker module. */
export const isIt = (bytes) => bytes?.length >= 0xC0 && bytes[0] === 0x49 && bytes[1] === 0x4D && bytes[2] === 0x50 && bytes[3] === 0x4D; // "IMPM"

/**
 * The grid of an IT module: { title, channels: string[], patterns: [{ name, rows }], orders:
 * [{ name, pat }] }, or null when the bytes are not an IT module, its tables do not fit in
 * the file, or its patterns hold more packed data than MAX_PACKED. `rows` is unpacked on first read. Channels: as many as the patterns use (packed
 * data is scanned for the highest channel, as libopenmpt does) or the file names, at least one.
 */
export function gridFromIt(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (!isIt(bytes)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (o) => view.getUint16(o, true), u32 = (o) => view.getUint32(o, true);
  const str = (o, n) => {
    let s = '';
    for (let i = 0; i < n && bytes[o + i]; i++) s += String.fromCharCode(bytes[o + i]);
    return s;
  };
  const ordNum = u16(0x20), insNum = u16(0x22), smpNum = u16(0x24), patNum = u16(0x26), special = u16(0x2E);
  let off = 0xC0;
  if (off + ordNum + 4 * (insNum + smpNum + patNum) > bytes.length) return null;
  const orderBytes = bytes.subarray(off, off + ordNum);
  off += ordNum;
  const pointers = [];
  for (let i = 0; i < insNum + smpNum; i++, off += 4) pointers.push(u32(off));
  const patPtr = [];
  for (let i = 0; i < patNum; i++, off += 4) patPtr.push(u32(off));

  // Between the tables and the first data block: edit history, MIDI macros, then named chunks.
  let firstData = bytes.length;
  for (const p of pointers) if (p > 0 && p < firstData) firstData = p;
  for (const p of patPtr) if (p > 0 && p < firstData) firstData = p;
  if (special & 0x02 && off + 2 <= firstData) {
    const n = u16(off);
    if (off + 2 + 8 * n <= firstData && !/^(PNAM|CNAM)$/.test(str(off, 4))) off += 2 + 8 * n;
  }
  if (special & 0x08) off += 4896;
  let patternNames = [], channelNames = [];
  while (off + 8 <= firstData && /^[\x20-\x7e]{4}$/.test(str(off, 4))) {
    const id = str(off, 4), len = u32(off + 4);
    if (off + 8 + len > bytes.length) break;
    const names = (w) => Array.from({ length: Math.floor(len / w) }, (_, i) => str(off + 8 + i * w, w));
    if (id === 'PNAM') patternNames = names(32);
    else if (id === 'CNAM') channelNames = names(20);
    off += 8 + len;
  }

  const packed = patPtr.map((p) => {
    if (!p || p + 8 > bytes.length) return { rows: 64, data: null }; // a null pointer is an empty 64-row pattern
    const len = u16(p), rows = u16(p + 2);
    if (rows < 1 || rows > MAX_ROWS) return { rows: 64, data: null };
    return { rows, data: bytes.subarray(p + 8, Math.min(bytes.length, p + 8 + len)) };
  });

  let total = 0;
  for (const p of packed) total += p.data ? p.data.length : 0;
  if (total > MAX_PACKED) return null;

  // The channel count: the highest channel any pattern's packed data names.
  let count = 1;
  for (const p of packed) {
    if (!p.data) continue;
    const { data } = p, masks = new Uint8Array(MAX_CHANNELS);
    for (let o = 0, row = 0; row < p.rows && o < data.length;) {
      const cv = data[o++];
      if (cv === 0) { row++; continue; }
      const ch = (cv - 1) & 63;
      if (cv & 0x80) masks[ch] = data[o++] ?? 0;
      const m = masks[ch];
      o += (m & 1) + ((m >> 1) & 1) + ((m >> 2) & 1) + ((m & 8) ? 2 : 0);
      if (ch + 1 > count) count = ch + 1;
    }
  }
  count = Math.max(count, Math.min(MAX_CHANNELS, channelNames.length)); // a named channel counts, used or not
  const channels = Array.from({ length: count }, (_, c) => channelNames[c] ?? '');

  const patterns = packed.map((p, i) => {
    let rows = null;
    return {
      name: patternNames[i] ?? '',
      get rows() {
        if (rows) return rows;
        const cells = p.data ? unpack(p.data, p.rows) : [];
        rows = Array.from({ length: p.rows }, (_, r) => Array.from({ length: count }, (_, c) => (cells[r]?.[c] ? cellText(cells[r][c]) : EMPTY)));
        return rows;
      },
    };
  });
  // The order list ends at the first `---` (255); `+++` (254) is a skipped entry.
  const orders = [];
  for (const pat of orderBytes) {
    if (pat === 255) break;
    if (pat !== 254) orders.push({ name: '', pat });
  }
  return { title: str(4, 26), channels, patterns, orders };
}
