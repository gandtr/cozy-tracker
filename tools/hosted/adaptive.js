// The adaptive manifest of a song (`song.adaptive`): layers, sections, a loop section and the keys
// a game adds. One strict validator shared by the CLI (tools/validate-song.js, tools/json2it.js),
// the lint (tools/analysis-core.js) and hosted admission (tools/hosted/admit.js), so a manifest
// that builds on the command line is the one admission accepts and a host stores with the module.
// Browser-safe: no node modules.

const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const integer = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
const plain = (v) => { const p = Object.getPrototypeOf(v); return p === Object.prototype || p === null; };
// A canonical array index ("0", "1", ... "4294967294"): JavaScript orders such keys first, numerically.
const arrayIndex = (k) => /^(0|[1-9][0-9]*)$/.test(k) && Number(k) <= 2 ** 32 - 2;

export const LIMITS = Object.freeze({ maxLayers: 16, maxSections: 32, maxNameLength: 64, maxExtraBytes: 16384, maxExtraDepth: 16 });
// Keys a JSON value must not carry anywhere: they reach the prototype chain of whoever copies them.
const BANNED = new Set(['__proto__', 'constructor', 'prototype']);
const KNOWN = new Set(['layers', 'sections', 'loop']);
// The one section manifestOf emits for empty `sections`: the whole order list.
const WHOLE_SONG = 'song';
const LAYER_KEYS = ['name', 'channels', 'above'];
// A hostile value gets a short report.
const MAX_VALUE_ERRORS = 5;

// A reduction, not Math.max(...list): an untrusted song's pattern list can be longer than a call's arguments.
const channelCount = (song) => (Array.isArray(song?.patterns) ? song.patterns : []).reduce((n, p) => Math.max(n, Array.isArray(p?.channels) ? p.channels.length : 0), 0);
const encoder = new TextEncoder();

// Errors for a value that must be JSON (null, boolean, finite number, string, array, plain object).
function jsonErrors(value, at, errors, depth = 0) {
  if (errors.length >= MAX_VALUE_ERRORS) return;
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return;
  if (typeof value === 'number') { if (!Number.isFinite(value)) errors.push(`${at}: not a JSON value (a number must be finite)`); return; }
  if (typeof value !== 'object') { errors.push(`${at}: not a JSON value (${typeof value})`); return; }
  if (depth >= LIMITS.maxExtraDepth) { errors.push(`${at}: nested deeper than ${LIMITS.maxExtraDepth} levels`); return; }
  if (Array.isArray(value)) { value.forEach((v, i) => jsonErrors(v, `${at}[${i}]`, errors, depth + 1)); return; }
  if (!plain(value)) { errors.push(`${at}: not a JSON value (not a plain object)`); return; }
  for (const [k, v] of Object.entries(value)) {
    if (BANNED.has(k)) { errors.push(`${at}.${k}: key not allowed`); continue; }
    jsonErrors(v, `${at}.${k}`, errors, depth + 1);
  }
}

/**
 * Errors for a song's `adaptive` manifest (none when the song has none). Strict:
 *  - layers (optional, absent means none): at most 16, `{ name, channels, above }` plus the
 *    game's own keys (see below); names unique, 1..64 characters; channels unique integers inside
 *    the song's channel count; above 0..1;
 *  - sections: at most 32, `{ name: [first, last] }` with integers inside the order list,
 *    first <= last, no two overlapping; names 1..64 characters and never an array index ("0",
 *    "1", ...), which JavaScript would list first whatever order manifestOf writes; `{}` (layers
 *    only) is valid, and manifestOf then emits one whole-song section;
 *  - loop (optional) names a section;
 *  - any other key, on the manifest or on a layer, is the game's own: a JSON value, never
 *    `__proto__`, `constructor` or `prototype` at any depth, at most 16384 bytes (16 KiB)
 *    serialized for all of them together.
 * @param {object} song
 * @returns {string[]}
 */
export function validateAdaptive(song) {
  const a = song?.adaptive;
  if (a === undefined) return [];
  if (!object(a)) return ['adaptive: expected an object with layers and sections'];
  const errors = [];
  const orderLength = Array.isArray(song.order) ? song.order.length : 0;
  const nCh = channelCount(song);
  // The game's own keys, on the manifest and on its layers: JSON values, one shared byte budget.
  const extraErrors = [];
  const layerExtras = [];

  if (a.layers !== undefined && !Array.isArray(a.layers)) errors.push('adaptive.layers: expected an array');
  else if (a.layers !== undefined) {
    if (a.layers.length > LIMITS.maxLayers) errors.push(`adaptive.layers: at most ${LIMITS.maxLayers} layers (got ${a.layers.length})`);
    const names = new Set();
    a.layers.slice(0, LIMITS.maxLayers).forEach((l, i) => {
      const at = `adaptive.layers[${i}]`;
      if (!object(l)) { errors.push(`${at}: expected an object`); return; }
      const own = {};
      for (const k of Object.keys(l).filter((x) => !LAYER_KEYS.includes(x))) {
        if (BANNED.has(k)) extraErrors.push(`${at}.${k}: key not allowed`);
        else { jsonErrors(l[k], `${at}.${k}`, extraErrors); own[k] = l[k]; }
      }
      layerExtras.push(own);
      if (typeof l.name !== 'string' || l.name.length < 1 || l.name.length > LIMITS.maxNameLength) errors.push(`${at}.name: expected a string of 1..${LIMITS.maxNameLength} characters`);
      else if (names.has(l.name)) errors.push(`${at}.name: duplicate layer name ${JSON.stringify(l.name)}`);
      else names.add(l.name);
      if (!Array.isArray(l.channels)) errors.push(`${at}.channels: expected an array of channel numbers`);
      else if (l.channels.length > nCh) errors.push(`${at}.channels: ${l.channels.length} channels listed, the song has ${nCh}`);
      else {
        const seen = new Set();
        for (const c of l.channels) {
          if (!integer(c, 0, nCh - 1)) errors.push(`${at}.channels: channel ${JSON.stringify(c)} is not an integer inside the song (0..${nCh - 1})`);
          else if (seen.has(c)) errors.push(`${at}.channels: channel ${c} listed twice`);
          else seen.add(c);
        }
      }
      if (typeof l.above !== 'number' || !(l.above >= 0 && l.above <= 1)) errors.push(`${at}.above: expected a number 0..1`);
    });
  }

  const sections = [];
  if (!object(a.sections)) errors.push('adaptive.sections: expected an object of name: [first, last] ({} for layers over the whole song)');
  else {
    const entries = Object.entries(a.sections);
    if (entries.length > LIMITS.maxSections) errors.push(`adaptive.sections: at most ${LIMITS.maxSections} sections (got ${entries.length})`);
    for (const [name, range] of entries.slice(0, LIMITS.maxSections)) {
      const at = `adaptive.sections.${name}`;
      if (name === '') { errors.push('adaptive.sections: section name must not be empty'); continue; }
      if (BANNED.has(name)) { errors.push(`${at}: section name not allowed`); continue; }
      if (name.length > LIMITS.maxNameLength) { errors.push(`adaptive.sections: section name ${JSON.stringify(name.slice(0, 16))}... is ${name.length} characters (expected 1..${LIMITS.maxNameLength} characters)`); continue; }
      if (arrayIndex(name)) { errors.push(`adaptive.sections: section name ${JSON.stringify(name)} is an array index; JavaScript lists such keys first, out of musical order (use a name such as "r${name}")`); continue; }
      if (!Array.isArray(range) || range.length !== 2 || !integer(range[0], 0, orderLength - 1) || !integer(range[1], 0, orderLength - 1)) {
        errors.push(`${at}: expected [first, last] integers inside the order list (0..${orderLength - 1})`);
      } else if (range[0] > range[1]) errors.push(`${at}: first order ${range[0]} is after last order ${range[1]} (expected first <= last)`);
      else sections.push({ name, first: range[0], last: range[1] });
    }
    sections.sort((x, y) => x.first - y.first || x.last - y.last);
    let reach = null; // the section with the furthest last order so far
    for (const s of sections) {
      if (reach && s.first <= reach.last) errors.push(`adaptive.sections: "${reach.name}" [${reach.first}, ${reach.last}] overlaps "${s.name}" [${s.first}, ${s.last}]`);
      if (!reach || s.last > reach.last) reach = s;
    }
  }

  if (a.loop !== undefined && (typeof a.loop !== 'string' || !object(a.sections) || !Object.hasOwn(a.sections, a.loop)))
    errors.push(`adaptive.loop: ${JSON.stringify(a.loop)} is not a section`);

  const extras = Object.keys(a).filter((k) => !KNOWN.has(k));
  for (const k of extras) {
    if (BANNED.has(k)) extraErrors.push(`adaptive.${k}: key not allowed`);
    else jsonErrors(a[k], `adaptive.${k}`, extraErrors);
  }
  for (const e of extraErrors) errors.push(e);
  if (!extraErrors.length) {
    const size = (v) => encoder.encode(JSON.stringify(v)).length;
    const bytes = (extras.length ? size(Object.fromEntries(extras.map((k) => [k, a[k]]))) : 0) +
      layerExtras.reduce((n, o) => n + (Object.keys(o).length ? size(o) : 0), 0);
    if (bytes > LIMITS.maxExtraBytes) errors.push(`adaptive: extra keys on the manifest and its layers are ${bytes} bytes serialized (limit ${LIMITS.maxExtraBytes})`);
  }
  return errors;
}

const patternAt = (song, order) => { const p = song.patterns?.[song.order?.[order]]; return object(p) && Array.isArray(p.channels) ? p : null; };
const sounds = (ev) => object(ev) && typeof ev.note === 'string' && ev.note !== '==' && ev.note !== '^^';
// A note, a cut or a note-off, or an SCx cut: the voice that was ringing on this channel answers.
// (Not an SCx in a SID song: its compiler drops S effects.)
const answers = (ev, sid) => object(ev) && (typeof ev.note === 'string' || (!sid && typeof ev.fx === 'string' && ev.fx.startsWith('SC')));

/**
 * Lint notes for a valid manifest, `{ order, row, message }` each (none when the manifest does not
 * validate: the errors speak first). Informational, not warnings: a section's first row leaves a
 * channel without a note or cut although that channel sounds outside the section, so voices of
 * the section a game came from can ring into it. (A loop section needs no B jump back: the web
 * runtime and the route renderer loop it by seeking.)
 */
export function adaptiveNotes(song) {
  if (song?.adaptive === undefined || validateAdaptive(song).length) return [];
  const found = [];
  const ranges = Object.entries(song.adaptive.sections).map(([name, [first, last]]) => ({ name, first, last })).sort((x, y) => x.first - y.first);
  const nCh = channelCount(song);
  for (const { name, first, last } of ranges) {
    const outside = new Set();
    song.order.forEach((_, order) => {
      if (order >= first && order <= last) return;
      const p = patternAt(song, order);
      if (p) p.channels.forEach((ch, c) => { if (Object.values(ch ?? {}).some(sounds)) outside.add(c); });
    });
    const p = patternAt(song, first);
    if (!p) continue;
    const ringing = [];
    for (let c = 0; c < nCh; c++) if (outside.has(c) && !answers(p.channels[c]?.[0], song.sid !== undefined)) ringing.push(c);
    if (ringing.length) found.push({ order: first, row: 0, message: `section "${name}" starts at O${first}: its first row has no note or cut on channel${ringing.length > 1 ? 's' : ''} ` +
      `${ringing.slice(0, 8).join(', ')}${ringing.length > 8 ? ', ...' : ''}, so voices from the section a game comes from can ring into it` });
  }
  return found;
}

/** The lint notes of adaptiveNotes as messages (the lint reports them as `notes`, never warnings). @param {object} song @returns {string[]} */
export function adaptiveWarnings(song) {
  return adaptiveNotes(song).map((f) => `adaptive: ${f.message}`);
}

// A copy of the object's own keys outside `known`, alphabetical (validated JSON values).
const gameKeys = (o, isKnown) => Object.fromEntries(Object.keys(o).filter((k) => !isKnown(k)).sort().map((k) => [k, JSON.parse(JSON.stringify(o[k]))]));

/**
 * The sidecar a game runtime reads (`<module>.cozy.json`): the validated manifest as a copy, its
 * keys in a fixed order (layers, sections, loop, then the game's own keys alphabetically; a
 * layer's name, channels, above, then its own game keys alphabetically). Sections come in musical
 * order, by first order, then last, then name, whatever order the song keeps them in: a runtime
 * starts a manifest without a `loop` at its first section, and a canonical (key-sorted) copy of
 * the song, such as the studio's revisions, must start where the author's file does. Empty
 * `sections` (layers over a song that just loops) become one whole-song section, `song`
 * [0, order.length - 1], and `loop` names it: every runtime needs a section to play. Null for a
 * song without one; throws, naming the errors, for an invalid one.
 * @param {object} song
 * @returns {object|null}
 */
export function manifestOf(song) {
  const a = song?.adaptive;
  if (a === undefined) return null;
  const errors = validateAdaptive(song);
  if (errors.length) throw new Error(`Invalid adaptive manifest:\n${errors.join('\n')}`);
  const whole = Object.keys(a.sections).length === 0;
  const out = {
    layers: (a.layers ?? []).map((l) => ({ name: l.name, channels: [...l.channels], above: l.above, ...gameKeys(l, (k) => LAYER_KEYS.includes(k)) })),
    sections: whole ? { [WHOLE_SONG]: [0, Math.max(0, song.order.length - 1)] } : Object.fromEntries(Object.entries(a.sections)
      .sort(([an, [af, al]], [bn, [bf, bl]]) => af - bf || al - bl || (an < bn ? -1 : an > bn ? 1 : 0))
      .map(([name, [first, last]]) => [name, [first, last]])),
  };
  if (whole) out.loop = WHOLE_SONG;
  else if (a.loop !== undefined) out.loop = a.loop;
  Object.assign(out, gameKeys(a, (k) => KNOWN.has(k)));
  return out;
}
