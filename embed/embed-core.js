// The embed player's logic without the DOM or audio: what the page's address asks for, what to
// call the song, how a cell splits into its columns, which rows the pattern view shows, and the
// words for each state. embed/embed.js drives the page with it; tests run it under Node.
// Browser-safe.
//
// Everything that comes from the address (the song URL, the title) is untrusted: it is shown
// with textContent only, and the song URL reaches one URL sink, the tracker link, as an encoded
// query value (trackerHref).

/** Module formats the embed plays by name; any other name is tried as a module and sniffed. */
export const MODULE_EXTENSIONS = ['it', 'mod', 'xm', 's3m', 'sid'];
/** A ?song= longer than this is refused (a song URL, not a data dump). */
export const MAX_URL_LENGTH = 4096;
/** A ?title= is cut to this many characters. */
export const MAX_TITLE_LENGTH = 120;
/** A file name shown as the title is cut to this many characters. */
export const MAX_NAME_LENGTH = 80;
export const THEMES = ['auto', 'light', 'dark'];

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g;
const cut = (s, n) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

/** A title from the address: control and bidi-override characters out, spaces collapsed, cut; null when empty. */
export function cleanTitle(raw) {
  if (typeof raw !== 'string') return null;
  const t = raw.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();
  return t ? cut(t, MAX_TITLE_LENGTH) : null;
}

/** What a path names: 'manifest' (.cozy.json, not a song), 'song' (.json) or 'module' (anything else). */
export function kindOfPath(pathname) {
  if (/\.cozy\.json$/i.test(pathname)) return 'manifest';
  if (/\.json$/i.test(pathname)) return 'song';
  return 'module';
}

/** The last segment of a URL's path, decoded when it decodes, cleaned like a title; '' when there is none. */
export function fileName(href) {
  let seg;
  try { seg = new URL(href).pathname.split('/').filter(Boolean).pop() ?? ''; } catch { return ''; }
  try { seg = decodeURIComponent(seg); } catch { /* keep it as written */ }
  const t = cleanTitle(seg);
  return t ? cut(t, MAX_NAME_LENGTH) : '';
}

/**
 * The song a ?song= value names, resolved against the page: { ok: true, href, name, kind } or
 * { ok: false, error }. Only http: and https: URLs (relative ones resolve to the page's own
 * scheme), no user name or password in them, at most MAX_URL_LENGTH characters.
 */
export function songUrl(raw, pageHref) {
  const formats = '.it, .mod, .xm, .s3m, .sid or song .json';
  if (typeof raw !== 'string' || !raw.trim()) return { ok: false, error: `No song given. Add ?song= with the address of a ${formats} file.` };
  const value = raw.trim();
  if (value.length > MAX_URL_LENGTH) return { ok: false, error: `The song address is longer than ${MAX_URL_LENGTH} characters.` };
  let url;
  try { url = new URL(value, pageHref); } catch { return { ok: false, error: 'The song address is not a URL.' }; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return { ok: false, error: 'The song address must be an http or https URL.' };
  if (url.username || url.password) return { ok: false, error: 'The song address must not carry a user name or password.' };
  url.hash = '';
  const kind = kindOfPath(url.pathname);
  if (kind === 'manifest') return { ok: false, error: 'That is a build manifest (.cozy.json), not a song: link the module or the song .json.' };
  return { ok: true, href: url.href, name: fileName(url.href), kind };
}

/**
 * The page's parameters: { song (songUrl's answer), title (cleanTitle or null), theme
 * ('auto' | 'light' | 'dark'), muted (?muted=1: every engine at volume 0) }.
 */
export function readParams(search, pageHref) {
  const p = new URLSearchParams(search);
  const theme = p.get('theme');
  return {
    song: songUrl(p.get('song'), pageHref),
    title: cleanTitle(p.get('title')),
    theme: THEMES.includes(theme) ? theme : 'auto',
    muted: p.get('muted') === '1',
  };
}

/** Whether fetched bytes are JSON (a song) rather than a module: the first non-space byte is `{`. */
export function looksLikeJson(bytes) {
  for (let i = 0; i < Math.min(bytes.length, 64); i++) {
    const b = bytes[i];
    if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d || b === 0xef || b === 0xbb || b === 0xbf) continue; // space, BOM
    return b === 0x7b;
  }
  return false;
}

/**
 * Whether a song JSON can be drawn before the compiler has validated it (the idle preview): its
 * patterns, order and channel names are of the sizes the format allows, so drawing it cannot ask
 * for more than a real song does. Cells are checked as they are drawn.
 */
export function drawable(json) {
  const patterns = json?.patterns, order = json?.order, names = json?.channelnames;
  if (!Array.isArray(patterns) || patterns.length < 1 || patterns.length > 254) return false;
  if (!Array.isArray(order) || order.length < 1 || order.length > 65534) return false;
  if (!order.every((p) => Number.isInteger(p) && p >= 0 && p < patterns.length)) return false;
  if (names != null && (typeof names !== 'object' || Object.keys(names).some((k) => Number.isInteger(+k) && +k > 63))) return false;
  return patterns.every((p) => p && typeof p === 'object' && Number.isInteger(p.rows) && p.rows >= 1 && p.rows <= 1024
    && Array.isArray(p.channels) && p.channels.length <= 64);
}

/** The title to show: the address's ?title=, else the song's own (module header or song JSON), else the file name. */
export function displayTitle({ param = null, own = '', name = '' } = {}) {
  const fromSong = cleanTitle(typeof own === 'string' ? own : '');
  return param || fromSong || name || 'Untitled song';
}

/** Seconds as m:ss (h:mm:ss past an hour); '-:--' when unknown. */
export function formatTime(seconds) {
  if (!(Number.isFinite(seconds) && seconds >= 0)) return '-:--';
  const s = Math.floor(seconds);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`;
}

/** The seek slider's words: "0:12 of 1:42". */
export function seekText(pos, dur) {
  return Number.isFinite(dur) && dur > 0 ? `${formatTime(pos)} of ${formatTime(dur)}` : formatTime(pos);
}

/**
 * The full tracker for this song: the site's player/ beside embed/, with the song's absolute URL
 * as the ?song= value (encoded). Without a song, the tracker alone.
 */
export function trackerHref(songHref, pageHref) {
  const base = new URL('../player/', pageHref).href;
  return songHref ? `${base}?song=${encodeURIComponent(songHref)}` : base;
}

/** The site's root, where the preview worker fetches a song's `file` samples and the SID driver. */
export const siteRoot = (pageHref) => new URL('../', pageHref).href;

/**
 * A pattern cell as libopenmpt formats it ("C-5 01v40 J37", 13 wide; pattern-grid.js writes the
 * same for song JSON) split into note, instrument, volume and effect, each as wide as in the cell
 * (the volume is 3 wide: "v40" or " .."), so n + ' ' + i + v + ' ' + f is the cell again.
 */
export function cellParts(text) {
  const s = typeof text === 'string' && text.length >= 13 ? text : '... .. .. ...';
  return [s.slice(0, 3), s.slice(4, 6), s.slice(6, 9), s.slice(10, 13)];
}
/** Whether a cell field is empty (dots only). */
export const emptyField = (part) => /^\.+$/.test(part.trim());

/**
 * The rows the pattern view shows around the playing row: `span` rows each side of `current`,
 * as row numbers, -1 where the window runs past the pattern (drawn blank).
 */
export function rowWindow(rowCount, current, span) {
  const out = [];
  for (let r = current - span; r <= current + span; r++) out.push(r >= 0 && r < rowCount ? r : -1);
  return out;
}

/** The transport button for a state: its label and whether it reads as pressed (playing). */
export function transport(state) {
  if (state === 'loading') return { label: 'Stop', text: 'Loading', pressed: true, busy: true };
  if (state === 'playing') return { label: 'Stop', text: 'Stop', pressed: true, busy: false };
  return { label: 'Play', text: 'Play', pressed: false, busy: false };
}

/** A failed fetch in words: an HTTP status, a size limit, or the cross-origin / network case fetch cannot tell apart. */
export function fetchError(error, href) {
  let host = '';
  try { host = new URL(href).host; } catch { /* no host */ }
  const message = String(error?.message ?? error);
  if (/^HTTP \d+/.test(message)) return `The song host answered ${message}.`;
  if (/larger than/.test(message)) return `The song file is too large: ${message}.`;
  if (error?.name === 'TypeError') return `Could not fetch the song from ${host || 'its host'}: the host is unreachable or refuses cross-origin reads (CORS).`;
  return `Could not load the song: ${message}`;
}

/** The engine's error event in words. */
export function engineError(type) {
  if (type === 'Init') return 'The audio engine did not start in this browser.';
  if (type === 'ptr' || type === 'dur' || type === 'Load') return 'The audio engine could not read this file: it is not a module it knows, or it is damaged.';
  return `The audio engine stopped with an error (${String(type ?? 'unknown')}).`;
}
