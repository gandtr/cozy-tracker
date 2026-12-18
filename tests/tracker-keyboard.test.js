// The tracker page's keyboard (Tab, Space, the way out of the pattern grid), its tempo default,
// the SID chip model on every play, and per-track view state through track edits, driven
// headlessly through tests/tracker-page-harness.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { trackerPage, pageSong, plain } from './tracker-page-harness.js';
import { compileSong } from '../player/compile.js';

const threeTracks = (title = 'K') => ({ ...pageSong(title), channelnames: { 0: 'a', 1: 'b', 2: 'c' },
  patterns: [{ rows: 8, channels: [{}, {}, {}] }] });

async function editing(song = threeTracks()) {
  const t = trackerPage({ search: '?muted=1' });
  t.serve('k.json', song);
  await t.load('k.json');
  t.$('edit').onclick();
  assert.equal(t.state().editMode, true);
  return t;
}
// A keydown at `target`: whether the page took it (called preventDefault).
async function taken(t, key, code, target, mods = {}) {
  let prevented = false;
  await t.key(key, code, { target, preventDefault() { prevented = true; }, ...mods });
  return prevented;
}

test('in edit mode Tab and Shift+Tab on a button or the page body are the browser\'s', async () => {
  const t = await editing();
  for (const [label, target] of [['▶', t.$('play')], ['+ slot', t.$('ordAdd')], ['body', t.document.body]]) {
    for (const shiftKey of [false, true]) {
      const before = t.state().cursor.ch;
      assert.equal(await taken(t, 'Tab', 'Tab', target, { shiftKey }), false, `${label}, shift ${shiftKey}`);
      assert.equal(t.state().cursor.ch, before, `${label}: the cursor stays`);
    }
  }
});

test('Tab in the focused pattern view moves between tracks and leaves the grid past the last or first track', async () => {
  const t = await editing();
  const pat = t.$('pat');
  assert.equal(t.state().cursor.ch, 0);
  assert.equal(await taken(t, 'Tab', 'Tab', pat), true);
  assert.equal(t.state().cursor.ch, 1);
  assert.equal(await taken(t, 'Tab', 'Tab', pat), true);
  assert.equal(t.state().cursor.ch, 2);
  assert.equal(await taken(t, 'Tab', 'Tab', pat), false, 'Tab at the last track leaves the grid');
  assert.equal(t.state().cursor.ch, 2);
  assert.equal(await taken(t, 'Tab', 'Tab', pat, { shiftKey: true }), true);
  assert.equal(await taken(t, 'Tab', 'Tab', pat, { shiftKey: true }), true);
  assert.equal(t.state().cursor.ch, 0);
  assert.equal(await taken(t, 'Tab', 'Tab', pat, { shiftKey: true }), false, 'Shift+Tab at the first track leaves the grid');
  assert.equal(t.state().cursor.ch, 0);
  // a one-track song: Tab always leaves
  const one = await editing(pageSong('one'));
  assert.equal(await taken(one, 'Tab', 'Tab', one.$('pat')), false);
  assert.equal(await taken(one, 'Tab', 'Tab', one.$('pat'), { shiftKey: true }), false);
});

test('Space on a keyboard-focused button presses the button, not play', async () => {
  const t = await editing();
  const slot = t.$('ordAdd');
  slot.focusVisible = true; // focus reached from the keyboard
  assert.equal(await taken(t, ' ', 'Space', slot), false, 'left to the button');
  assert.equal(t.state().started, false, 'playback did not start');
  assert.deepEqual(plain(t.tracker.doc.json.order), [0]);
  slot.onclick(); // what the browser does with the Space it was left
  assert.deepEqual(plain(t.tracker.doc.json.order), [0, 0]);
  // focused by a mouse click, Space stays play/pause (as for the ↺ buttons)
  slot.focusVisible = false;
  assert.equal(await taken(t, ' ', 'Space', slot), true);
  assert.equal(t.state().started, true);
});

test('note keys still enter notes with focus on the pattern view or the page body', async () => {
  const t = await editing();
  await t.key('z', 'KeyZ', { target: t.$('pat') });
  assert.equal(t.tracker.doc.json.patterns[0].channels[0][0]?.note, 'C-5');
  await t.key('x', 'KeyX'); // the body
  assert.equal(t.tracker.doc.json.patterns[0].channels[0][1]?.note, 'D-5');
});

test('the pattern view is focusable, shows its focus, and the key help names the way out', () => {
  const t = trackerPage();
  const html = t.document.getElementById('tracker').html;
  assert.match(html, /<canvas data-ct="pat" tabindex="0"/);
  assert.match(html, /\[data-ct=pat\]:focus-visible \{[^}]*(outline|box-shadow): [^;}]*[1-9]px/);
  const help = /data-ct="keyHelp">([^<]*)</.exec(html)[1];
  assert.match(help, /Tab/);
  assert.match(help, /leaves/);
});

test('the BPM shown for a song without one is the tempo it compiles at', async () => {
  const song = pageSong('no bpm');
  assert.equal(song.bpm, undefined);
  const compiledBpm = (await compileSong(structuredClone(song))).it[51];
  const t = await editing(song);
  assert.equal(t.$('songBpm').value, String(compiledBpm));
  assert.equal(compiledBpm, 120);
});

// A .sid file of PSID v2 whose header's SID model bits (flags bits 5-4) are `bits`.
function psidFile(bits = 0b01) {
  const psid = new Uint8Array(0x80);
  psid.set([0x50, 0x53, 0x49, 0x44]); // "PSID"
  new DataView(psid.buffer).setUint16(4, 2); // version 2
  new DataView(psid.buffer).setUint16(6, 0x7c); // data offset
  new DataView(psid.buffer).setUint16(0x76, bits << 4); // flags
  return psid;
}
const loadSid = async (t, psid) => {
  t.$('file').onchange({ target: { files: [{ name: 'tune.sid', arrayBuffer: async () => psid.buffer }] } });
  await t.settled();
};

test('a .sid file\'s model select shows the chip the emulator picks from the header, and an untouched select changes nothing', async () => {
  // cRSID: bits 00 (unknown) and 01 are the 6581, 10 and 11 (either chip) the 8580
  for (const [bits, model] of [[0b00, '6581'], [0b01, '6581'], [0b10, '8580'], [0b11, '8580']]) {
    const t = trackerPage({ search: '?muted=1' });
    await loadSid(t, psidFile(bits));
    assert.equal(t.$('sidModel').value, model, `bits ${bits.toString(2)}`);
    await t.play();
    assert.deepEqual(models(t.engines[0]), ['play'], `bits ${bits.toString(2)}: the first ▶ leaves the header's model`);
    t.$('stop').onclick();
    await t.play();
    assert.deepEqual(models(t.engines[0]), ['play', 'play'], `bits ${bits.toString(2)}: so does the second`);
  }
  // a user's choice applies on every ▶ after it
  const t = trackerPage({ search: '?muted=1' });
  await loadSid(t, psidFile(0b11));
  t.$('sidModel').value = '6581';
  t.$('sidModel').onchange();
  await t.play();
  t.$('stop').onclick();
  await t.play();
  assert.deepEqual(models(t.engines[0]), ['play', ['model', 6581], 'play', ['model', 6581]]);
  // a new file starts from its own header again
  await loadSid(t, psidFile(0b11));
  assert.equal(t.$('sidModel').value, '8580');
  t.$('stop').onclick();
  await t.play();
  assert.deepEqual(models(t.engines[0]).slice(4), ['play']);
});
const models = (engine) => plain(engine.calls.filter((c) => c === 'play' || c[0] === 'model'));

test('a .sid file plays with the chosen chip model on every ▶', async () => {
  const t = trackerPage({ search: '?muted=1' });
  await loadSid(t, psidFile());
  assert.equal(t.$('sidModel').value, '6581');
  await t.play();
  const engine = t.engines[0];
  assert.equal(engine.kind, 'sid');
  t.$('sidModel').value = '8580';
  t.$('sidModel').onchange();
  t.$('stop').onclick();
  await t.play();
  const calls = models(engine);
  assert.deepEqual(calls.slice(calls.lastIndexOf('play')), ['play', ['model', 8580]], 'the second ▶ keeps 8580');
});

test('a JSON SID song plays with the chosen chip model on every ▶', async () => {
  const fs = await import('node:fs');
  const t = trackerPage({ search: '?muted=1' });
  t.serve('reel.json', JSON.parse(fs.readFileSync(new URL('./fixtures/sid_hedgerow_reel.json', import.meta.url), 'utf8')));
  await t.load('reel.json');
  await t.play();
  const engine = t.engines[0];
  t.$('sidModel').value = '8580';
  t.$('sidModel').onchange();
  t.$('stop').onclick();
  await t.play();
  const calls = models(engine);
  assert.deepEqual(calls.slice(calls.lastIndexOf('play')), ['play', ['model', 8580]]);
});

// A click on track c's M or S button in the pattern view's header (800px wide, all tracks shown).
function headerButton(t, c, button) {
  const nCh = t.state().grid.channels.length;
  const chW = Math.max(112, (800 - 34 - 8) / nCh);
  const relX = button === 'M' ? chW - 40 : chW - 24;
  t.mousedown(t.$('pat'), { clientX: 34 + c * chW + 6 + relX, clientY: 10 });
}
const view = (t) => ({ mutes: plain(t.state().mutes), solo: t.state().solo, names: plain(t.state().grid.channels) });

test('mute and solo follow their tracks through track removal, undo and redo', async () => {
  const t = await editing();
  const doc = t.tracker.doc;
  headerButton(t, 2, 'M');
  assert.deepEqual(view(t), { mutes: [false, false, true], solo: null, names: ['a', 'b', 'c'] });
  doc.removeChannel(0);
  assert.deepEqual(view(t), { mutes: [false, true], solo: null, names: ['b', 'c'] });
  doc.undo();
  assert.deepEqual(view(t), { mutes: [false, false, true], solo: null, names: ['a', 'b', 'c'] });
  doc.redo();
  assert.deepEqual(view(t), { mutes: [false, true], solo: null, names: ['b', 'c'] });
  doc.undo();
  // the removed track's own mute and solo come back with it
  headerButton(t, 0, 'M');
  headerButton(t, 1, 'S');
  assert.deepEqual(view(t), { mutes: [true, false, true], solo: 1, names: ['a', 'b', 'c'] });
  doc.removeChannel(1);
  assert.deepEqual(view(t), { mutes: [true, true], solo: null, names: ['a', 'c'] });
  doc.undo();
  assert.deepEqual(view(t), { mutes: [true, false, true], solo: 1, names: ['a', 'b', 'c'] });
  doc.removeChannel(0);
  assert.deepEqual(view(t), { mutes: [false, true], solo: 0, names: ['b', 'c'] });
  doc.undo();
  assert.deepEqual(view(t), { mutes: [true, false, true], solo: 1, names: ['a', 'b', 'c'] });
});

test('an added track\'s mute follows it through undo and redo', async () => {
  const t = await editing();
  const doc = t.tracker.doc;
  headerButton(t, 1, 'M');
  doc.addChannel('d');
  assert.deepEqual(view(t), { mutes: [false, true, false, false], solo: null, names: ['a', 'b', 'c', 'd'] });
  headerButton(t, 3, 'M');
  doc.undo();
  assert.deepEqual(view(t), { mutes: [false, true, false], solo: null, names: ['a', 'b', 'c'] });
  doc.redo();
  assert.deepEqual(view(t), { mutes: [false, true, false, true], solo: null, names: ['a', 'b', 'c', 'd'] });
});

test('a track edit during playback leaves the playing module\'s mutes alone until the next ▶ compiles', async () => {
  const t = await editing();
  await t.play();
  const engine = t.engines[0];
  headerButton(t, 2, 'M');
  assert.deepEqual(plain(engine.muteCalls.slice(-3)), [[0, false], [1, false], [2, true]]);
  const sent = engine.muteCalls.length;
  t.tracker.doc.removeChannel(0); // the playing module still has tracks a, b, c
  t.tracker.doc.undo();
  t.tracker.doc.redo();
  assert.equal(engine.muteCalls.length, sent, 'no mutes by the new track indexes reach the old module');
  await t.play(); // the edit compiles: tracks b, c
  assert.deepEqual(plain(engine.muteCalls.slice(-2)), [[0, false], [1, true]]);
  t.$('stop').onclick();
  t.tracker.doc.undo(); // stopped: nothing plays, so the mutes simply follow
  await t.play();
  assert.deepEqual(plain(engine.muteCalls.slice(-3)), [[0, false], [1, false], [2, true]]);
});

// The instrument box follows the track the cursor moves to (a move to another track), not the
// row a note entry advances to: two notes in a row keep the chosen instrument even when the next
// row already holds a note with another one. The player panel (player/mcp-app/) follows this rule.
test('entering notes keeps the chosen instrument; only a move to another track adopts that track\'s', async () => {
  const song = { ...threeTracks(), samples: [{ name: 'sq', synth: { wave: 'square' } }, { name: 'tri', synth: { wave: 'triangle' } }],
    patterns: [{ rows: 8, channels: [{ 2: { note: 'C-5', instrument: 0 } }, { 0: { note: 'C-5', instrument: 0 } }, {}] }] };
  const t = await editing(song);
  const pat = t.$('pat');
  await taken(t, 'ArrowDown', 'ArrowDown', pat);
  t.$('instSel').onchange({ target: { value: '1' } });
  await taken(t, 'z', 'KeyZ', pat);
  assert.equal(t.state().cursor.row, 2, 'the entry advanced onto the row with the instrument-1 note');
  await taken(t, 'x', 'KeyX', pat);
  const ch0 = plain(t.tracker.doc.json.patterns[0].channels[0]);
  assert.equal(ch0[1].instrument, 1);
  assert.equal(ch0[2].instrument, 1, 'the second note keeps the chosen instrument');
  await taken(t, 'ArrowRight', 'ArrowRight', pat);
  await taken(t, 'z', 'KeyZ', pat);
  assert.equal(plain(t.tracker.doc.json.patterns[0].channels[1])[3].instrument, 0, 'a move to another track adopts its instrument');
});
