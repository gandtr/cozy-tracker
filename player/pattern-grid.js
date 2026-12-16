// The tracker's pattern grid, derived from song JSON. It has the shape libopenmpt's
// worklet reports as meta.song (channels[], patterns[{name, rows: string[][]}],
// orders[{name, pat}]), so the pattern view can draw a song without playing it.
// Browser-safe (no Node imports).

// libopenmpt's 13-wide empty cell.
export const EMPTY_CELL = '... .. .. ...';

// One event formatted like libopenmpt's pattern cell ("D-6 01v24 ..."). An absent event is ''.
export function cellString(ev) {
  if (!ev) return '';
  let note = '...';
  if (ev.note === '==') note = '===';
  else if (ev.note === '^^') note = '^^^';
  else if (ev.note) note = ev.note;
  const inst = ev.instrument !== undefined ? String(ev.instrument + 1).padStart(2, '0') : '..';
  let vol = ' ..';
  if (ev.vol) {
    const v = parseInt(ev.vol.slice(1));
    vol = ev.vol[0] + v.toString(16).toUpperCase().padStart(2, '0');
  }
  const fx = ev.fx ? ev.fx.toUpperCase() : '...';
  return `${note} ${inst}${vol} ${fx}`;
}

const cell = (json, pattern, row, channel) => {
  const ev = json.patterns?.[pattern]?.channels?.[channel]?.[row];
  return ev ? cellString(ev) : EMPTY_CELL;
};

function channelCount(json) {
  let n = 0;
  for (const p of json.patterns || []) n = Math.max(n, p.channels?.length || 0);
  for (const k of Object.keys(json.channelnames || {})) if (Number.isInteger(+k)) n = Math.max(n, +k + 1);
  return n;
}

// The rows a lazy row list has built so far (a sparse array; holes are rows not built yet).
const BUILT = Symbol('built rows');

// A row list that builds each row on first read, so a long, wide song costs only the rows the
// view reads. It reads like an array: length, rows[r], iteration (which builds every row).
function lazyRows(count, build) {
  return new Proxy(new Array(count), {
    get(target, key, receiver) {
      if (key === BUILT) return target;
      if (typeof key === 'string' && /^(0|[1-9][0-9]*)$/.test(key) && +key < count && !(key in target)) target[key] = build(+key);
      return Reflect.get(target, key, receiver);
    },
  });
}

export function gridFromSong(json) {
  const names = json.channelnames || {};
  const grid = { channels: Array.from({ length: channelCount(json) }, (_, c) => names[c] ?? '') };
  grid.patterns = (json.patterns || []).map((p, pi) => ({
    name: p.name ?? '',
    rows: lazyRows(p.rows, (r) => Array.from({ length: grid.channels.length }, (_, c) => cell(json, pi, r, c))),
  }));
  grid.orders = (json.order || []).map((pat) => ({ name: json.patterns?.[pat]?.name ?? '', pat }));
  return grid;
}

// Re-renders one cell after an edit (the JSON is already changed). A channel the grid does
// not have yet widens every row of every pattern.
export function updateGridCell(grid, json, pattern, row, channel) {
  while (grid.channels.length <= channel) {
    grid.channels.push(json.channelnames?.[grid.channels.length] ?? '');
    for (const p of grid.patterns) (p.rows[BUILT] ?? p.rows).forEach((r) => r.push(EMPTY_CELL)); // rows built later get it from the JSON
  }
  const cells = grid.patterns[pattern]?.rows[row];
  if (cells) cells[channel] = cell(json, pattern, row, channel);
}
