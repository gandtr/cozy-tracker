import { TrackerDoc } from '../tracker-doc.js';
import { editKeyAction, stepOctave, noteEvent, parseCellField, cellWithField, instForChannel, OCTAVES } from '../cell-edit.js';
import { gridFromSong } from '../pattern-grid.js';
import { structuredOf } from './bridge.js';
/**
 * The player panel's editor, without a DOM: a song JSON in the tracker's own document
 * (player/tracker-doc.js: edits, undo, redo, dirty) edited with the tracker's own cell rules
 * (player/cell-edit.js: keys, notes, volume and effect checks), the Save call and the model-context
 * update that follows it. player/mcp-app/view.js wires it to the page; tests drive it with fake
 * tool calls. tools/mcp-app.js inlines this file into the ui:// resource with the two files it
 * imports, so the panel and the tracker share one implementation of the rules.
 */

/** The panel's editor over `song` (a song JSON object). */
export function createEditor(song) {
  const doc = new TrackerDoc(song);
  const sid = song?.sid !== undefined;
  const state = { octave: OCTAVES.start, instrument: 0, editMode: false };

  const event = (at) => doc.json.patterns?.[at.pattern]?.channels?.[at.ch]?.[at.row];
  const inside = (at) => {
    const pat = doc.json.patterns?.[at.pattern];
    return !!pat && Number.isInteger(at.row) && at.row >= 0 && at.row < pat.rows && Number.isInteger(at.ch) && at.ch >= 0;
  };

  /**
   * A key in edit mode on the cell `at` ({ pattern, row, ch }): what it did, or null when it is
   * not an edit key. { advance: true } after a note (the cursor moves down a row, as in the
   * tracker), { focus: 'vol' | 'fx' } for ; and ', { error } when the edit was refused.
   */
  function key(k, at) {
    if (!state.editMode) return null;
    const act = editKeyAction(k, state.octave);
    if (!act) return null;
    if (act.type === 'octave') { state.octave = stepOctave(state.octave, act.delta); return { octave: state.octave }; }
    if (act.type === 'field') return { focus: act.field };
    if (act.type === 'none') return {};
    if (!inside(at)) return { error: 'no cell there' };
    try {
      if (act.type === 'clear') { if (event(at)) doc.setCell(at.pattern, at.row, at.ch, null); return {}; }
      doc.setCell(at.pattern, at.row, at.ch, noteEvent(event(at), act.note, state.instrument, { sid }));
      return { advance: true, note: act.note };
    } catch (e) { return { error: e?.message ?? String(e) }; }
  }

  /** A typed volume or effect for the cell `at`: {} when applied (or nothing changed), or { error }. */
  function setField(field, raw, at) {
    if (!inside(at)) return { error: 'the cell this value was typed for is gone' };
    const parsed = parseCellField(field, raw);
    if (parsed.error) return { error: parsed.error };
    const next = cellWithField(event(at), field, parsed.value);
    if (next !== undefined) doc.setCell(at.pattern, at.row, at.ch, next);
    return {};
  }

  /**
   * The cursor moved from `from` to `to`. As in the tracker, the instrument box adopts a channel's
   * instrument only when the cursor moves to another channel: never on a move within the channel,
   * such as the advance after a note, so consecutive notes keep the chosen instrument.
   */
  function cursorMoved(from, to) {
    if (from && from.ch === to.ch) return state.instrument;
    const inst = instForChannel(doc.json.patterns?.[to.pattern], doc.json.patterns, to.ch, to.row);
    if (inst !== undefined && inst < (doc.json.samples?.length ?? 0)) state.instrument = inst;
    return state.instrument;
  }

  /** An edit of the song's structure through the document (order list, tempo): {} or { error }. */
  function structure(fn) {
    try { fn(doc); return {}; } catch (e) { return { error: e?.message ?? String(e) }; }
  }

  /**
   * The song's channels as the tracker's grid counts them (patterns and channel names), never the
   * compiled module's: libopenmpt leaves out an empty, unnamed last channel.
   */
  let counted = { version: -1, n: 0 };
  function channels() {
    if (counted.version !== doc.version) counted = { version: doc.version, n: gridFromSong(doc.json).channels.length };
    return counted.n;
  }
  /** A channel's name: the song's, else the compiled module's, else "Ch n". */
  const channelName = (c, moduleNames = []) => doc.json.channelnames?.[c] || moduleNames[c] || `Ch ${c + 1}`;

  return { doc, state, sid, key, setField, cursorMoved, structure, event, channels, channelName };
}

/** The text the model gets after saves from the panel: which files changed and that it must read them again. */
export function savedContext(saves) {
  const list = saves.map((s) => `${s.path} (saved ${s.at}, content hash ${s.hash.slice(0, 12)})`).join('; ');
  return `The person edited and saved ${saves.length === 1 ? 'a song' : 'songs'} in the cozy-tracker player panel: ${list}. `
    + 'The file on disk changed, so any copy of it from earlier in this conversation is out of date: read the song again '
    + '(read_song, or your own file tools) before you revise it. You still have not heard it: ask the person what they hear.';
}

/** The same news as a chat message from the person, for the "Tell the assistant" button (sent only on its click). */
export function savedMessage(saves) {
  const last = saves[saves.length - 1];
  return `I edited ${last.path} in the cozy-tracker player panel and saved it (content hash ${last.hash.slice(0, 12)}). `
    + 'The file on disk has changed: read it again before you revise it.';
}

/**
 * Save the editor's song to `path` with player_save, as the document stands now. Resolves to
 * { ok: true, hash, bytes, version } (the document is marked saved at the version sent, so an
 * edit made during the save stays unsaved), or { ok: false, conflict: 'changed' | 'gone', current }
 * (nothing was written), or { ok: false, error }. `call(name, args)` is the bridge's callTool.
 */
export async function saveSong(call, { path, editor, hash }) {
  const version = editor.doc.version;
  let r;
  try { r = await call('player_save', { path, song: editor.doc.snapshot(), hash }, { timeoutMs: 60000 }); } catch (e) {
    return { ok: false, error: e?.message ?? String(e) };
  }
  const s = structuredOf(r);
  if (r?.isError || !s?.saved) {
    if (s?.conflict) return { ok: false, conflict: s.conflict, current: s.hash ?? null };
    return { ok: false, error: r?.content?.[0]?.text ?? 'the save failed' };
  }
  editor.doc.markSaved(version);
  return { ok: true, hash: s.hash, bytes: s.bytes, version };
}

/**
 * After a save: tell the model through `ui/update-model-context` ("Each request overwrites the
 * previous context sent by the View", so every save so far is in it). `request(method, params)` is
 * the bridge's request. Resolves { ok: true } or { ok: false, error } (the host refused it, or has no
 * such method): the panel then offers a "Tell the assistant" button, which sends a chat message
 * only when the person clicks it.
 */
export async function tellModel(request, saves) {
  const text = savedContext(saves);
  try {
    await request('ui/update-model-context', {
      content: [{ type: 'text', text }],
      structuredContent: { event: 'cozy-tracker/song-saved', files: saves.map((s) => ({ path: s.path, hash: s.hash, at: s.at })) },
    }, { timeoutMs: 10000 });
    return { ok: true, text };
  } catch (e) {
    return { ok: false, error: `${e?.code !== undefined ? `${e.code} ` : ''}${e?.message ?? e}`, text, message: savedMessage(saves) };
  }
}

/** Save, then (only after a save that wrote the file) update the model context. */
export async function saveAndTell({ call, request }, { path, editor, hash, saves, now = () => new Date().toISOString() }) {
  const saved = await saveSong(call, { path, editor, hash });
  if (!saved.ok) return { saved, told: null };
  saves.push({ path, hash: saved.hash, at: now() });
  return { saved, told: await tellModel(request, saves) };
}
