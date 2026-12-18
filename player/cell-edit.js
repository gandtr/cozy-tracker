// Editing one pattern cell of a song JSON: the keys, the note names, the validation of the volume
// and effect columns, and the events an edit writes. Browser-safe, no imports. The tracker
// (player/tracker.js) and the in-chat player panel (player/mcp-app/view.js, inlined by
// tools/mcp-app.js) both edit through these functions, so the two follow the same rules.

export const NOTE_NAMES = ['C-', 'C#', 'D-', 'D#', 'E-', 'F-', 'F#', 'G-', 'G#', 'A-', 'A#', 'B-'];
export const NOTE_STOPS = ['==', '^^']; // note off (loops keep sounding), note cut (silence)
// keyboard piano: two and a half octaves, FT2/IT layout
export const PIANO = {
  z: 0, s: 1, x: 2, d: 3, c: 4, v: 5, g: 6, b: 7, h: 8, n: 9, j: 10, m: 11, ',': 12,
  q: 12, 2: 13, w: 14, 3: 15, e: 16, r: 17, 5: 18, t: 19, 6: 20, y: 21, 7: 22, u: 23,
  i: 24, 9: 25, o: 26, 0: 27, p: 28,
};
export const VOL_RE = /^(?:[vp](?:[0-5]?[0-9]|6[0-4])|[a-h]0?[0-9])$/;
export const FX_RE = /^[A-Z][0-9A-Fa-f]{2}$/;
export const OCTAVES = Object.freeze({ min: 1, max: 8, start: 5 });

// The volume column as the grid draws it: volume and pan in decimal (v00–v64, p00–p64), as the
// song format writes them, the vol box shows them and Impulse Tracker displays them; libopenmpt's
// cell text (and pattern-grid.js, which matches it) has them in hex. Other columns are as given.
export const volDecimal = (part) => /^[vp][0-9A-F]{2}$/.test(part) ? part[0] + String(parseInt(part.slice(1), 16)).padStart(2, '0') : part;

/** The note a piano key plays at `octave` ("C-5"), or null (not a piano key, or above B-9). */
export function pianoNote(key, octave) {
  const k = String(key ?? '').toLowerCase();
  if (!Object.hasOwn(PIANO, k)) return null;
  const semi = octave * 12 + PIANO[k];
  return semi < 120 ? NOTE_NAMES[semi % 12] + Math.floor(semi / 12) : null;
}

/**
 * What a key does to the cell under the cursor in edit mode, or null when it is not an edit key:
 * { type: 'note', note } (a piano key, `a` note off, `1` note cut), { type: 'clear' } (Delete,
 * Backspace), { type: 'octave', delta } ([ and ]), { type: 'field', field } (; volume, ' effect).
 */
export function editKeyAction(key, octave) {
  switch (key) {
    case 'Delete': case 'Backspace': return { type: 'clear' };
    case '[': return { type: 'octave', delta: -1 };
    case ']': return { type: 'octave', delta: 1 };
    case ';': return { type: 'field', field: 'vol' };
    case "'": return { type: 'field', field: 'fx' };
    case 'a': return { type: 'note', note: '==' }; // note off: an ordinary sample loop keeps sounding
    case '1': return { type: 'note', note: '^^' }; // note cut: silence
  }
  if (typeof key !== 'string' || !Object.hasOwn(PIANO, key.toLowerCase())) return null;
  const note = pianoNote(key, octave);
  return note ? { type: 'note', note } : { type: 'none' };
}

/** The octave after a [ or ] (kept within OCTAVES). */
export const stepOctave = (octave, delta) => Math.max(OCTAVES.min, Math.min(OCTAVES.max, octave + delta));

/**
 * The event a note entry writes over `old` (the cell's event or undefined): a note off or cut on
 * its own; otherwise the note with `instrument`, keeping the cell's other fields, and (not in a
 * SID song) the cell's volume or v48.
 */
export function noteEvent(old, note, instrument, { sid = false } = {}) {
  if (NOTE_STOPS.includes(note)) return { note };
  const prev = old || {};
  return { ...prev, note, instrument, ...(sid ? {} : { vol: prev.vol || 'v48' }) };
}

/**
 * A typed volume or effect: { value } normalized ('' clears the field), or { error } with the
 * sentence the tracker shows. Volume: 0–64 (as v00–v64), v00–v64, p00–p64 or a0–h9; effect: a
 * letter and two hex digits.
 */
export function parseCellField(field, raw) {
  const v = String(raw ?? '').trim();
  if (!v) return { value: '' };
  if (field === 'vol') {
    const candidate = /^(?:[0-5]?[0-9]|6[0-4])$/.test(v) ? 'v' + v.padStart(2, '0') : v[0].toLowerCase() + v.slice(1);
    if (!VOL_RE.test(candidate)) return { error: `volume must be v00–v64, p00–p64, or a0–h9 (got "${v}")` };
    return { value: candidate };
  }
  if (field === 'fx') {
    const upper = v.toUpperCase();
    if (!FX_RE.test(upper)) return { error: `effect must be a letter and two hex digits, e.g. H44 (got "${v}")` };
    return { value: upper };
  }
  return { error: `no field ${field}` };
}

/**
 * The cell after setting `field` to a parsed `value` ('' clears it): the new event, null to delete
 * the cell (its last field cleared), or undefined when nothing changes.
 */
export function cellWithField(ev, field, value) {
  if (!value) {
    if (!ev || ev[field] === undefined) return undefined;
    const next = { ...ev };
    delete next[field];
    return Object.keys(next).length ? next : null;
  }
  return { ...(ev || {}), [field]: value };
}

/**
 * The instrument nearest to `row` in channel `ch` of `pattern`, else the first one that channel
 * uses in any pattern of `patterns`, else undefined: what the instrument box follows when the
 * cursor moves to another channel.
 */
export function instForChannel(pattern, patterns, ch, row) {
  const scan = (pat) => {
    const chn = pat?.channels?.[ch];
    if (!chn) return undefined;
    let best, bestDist = Infinity;
    for (const [r, ev] of Object.entries(chn)) {
      if (ev?.instrument === undefined) continue;
      const d = Math.abs(+r - row);
      if (d < bestDist) { bestDist = d; best = ev.instrument; }
    }
    return best;
  };
  let inst = scan(pattern);
  if (inst === undefined) for (const p of patterns || []) { inst = scan(p); if (inst !== undefined) break; }
  return inst;
}
