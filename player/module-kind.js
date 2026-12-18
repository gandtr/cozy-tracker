// What a module file is, from its first bytes, and the header facts a player shows before (or
// without) an engine: shared by the tracker (player/tracker.js, player/module-edit.js), the embed
// player (embed/) and the share tool (tools/share.js). Browser-safe; Node loads it too.

const text = (bytes, at, n) => String.fromCharCode(...bytes.subarray(at, at + n));
const latin1 = (bytes) => new TextDecoder('latin1').decode(bytes);
const asBytes = (buf) => (buf instanceof Uint8Array ? buf : new Uint8Array(buf));

/**
 * The module's format from its first bytes (the name only breaks a tie): 'it', 'xm', 's3m',
 * 'sid', 'mod' or 'unknown', and its name for people.
 */
export function moduleKind(buf, name = '') {
  const bytes = asBytes(buf);
  if (text(bytes, 0, 4) === 'IMPM') return { kind: 'it', label: 'Impulse Tracker (.it)' };
  if (/^[PR]SID$/.test(text(bytes, 0, 4)) || /\.sid$/i.test(name)) return { kind: 'sid', label: 'C64 SID (.sid)' };
  if (text(bytes, 0, 17) === 'Extended Module: ') return { kind: 'xm', label: 'FastTracker II (.xm)' };
  if (text(bytes, 0x2C, 4) === 'SCRM') return { kind: 's3m', label: 'Scream Tracker 3 (.s3m)' };
  if (/^(?:M\.K\.|M!K!|FLT[48]|\d\dCH|\dCHN)$/.test(text(bytes, 1080, 4)) || /\.mod$/i.test(name)) return { kind: 'mod', label: 'ProTracker (.mod)' };
  if (/\.it$/i.test(name)) return { kind: 'it', label: 'Impulse Tracker (.it)' }; // refused by the converter with the reason
  return { kind: 'unknown', label: 'a format the converter does not read' };
}

// Where each format keeps its song title, and how long the field is.
const TITLE_FIELD = { it: [4, 26], xm: [17, 20], s3m: [0, 28], mod: [0, 20], sid: [0x16, 32] };

/**
 * The song title stored in the module's header ('' when there is none or the format is not
 * known): printable text up to the first NUL, trimmed. Read as Latin-1, as the formats are.
 */
export function moduleTitle(buf, kind = moduleKind(buf).kind) {
  const field = TITLE_FIELD[kind];
  if (!field) return '';
  const bytes = asBytes(buf);
  if (bytes.length < field[0] + field[1]) return '';
  return latin1(bytes.subarray(field[0], field[0] + field[1])).replace(/\0.*$/s, '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim();
}

/** A PSID file that is not one of ours, as SidPlayer plays it: no patterns to show, so no position either. */
export function sidFile(buf) {
  const psid = new Uint8Array(buf.slice(0));
  const field = (at) => latin1(psid.slice(at, at + 32)).replace(/\0.*$/s, '');
  const tracker = ['PSID', field(0x36), field(0x56)].filter(Boolean).join(' · ');
  return { psid, org: null, meta: { title: field(0x16), tracker, totalPatterns: 0, totalOrders: 0, song: { channels: [], patterns: [], orders: [] } } };
}
