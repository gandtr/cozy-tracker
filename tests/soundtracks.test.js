// The Soundtracks pages (soundtracks/): the playlists against the modules in demos/ and against
// the X68000 page's titles, and each page's jukebox, links and sitemap entry.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import libopenmptFactory from '../player/vendor/chiptune3/libopenmpt.worklet.js';
import { HELIOBANE_PC, HELIOBANE_AMIGA, FARSTRAND_PC, FARSTRAND_AMIGA } from '../soundtracks/tracks.js';
import { X68K_TRACKS } from '../x68k/opm-player.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const SETS = [
  { dir: 'heliobane-pc', name: 'HELIOBANE_PC', tracks: HELIOBANE_PC, ext: '.it', count: 25 },
  { dir: 'heliobane-amiga', name: 'HELIOBANE_AMIGA', tracks: HELIOBANE_AMIGA, ext: '.mod', count: 25 },
  { dir: 'farstrand-pc', name: 'FARSTRAND_PC', tracks: FARSTRAND_PC, ext: '.it', count: 27 },
  { dir: 'farstrand-amiga', name: 'FARSTRAND_AMIGA', tracks: FARSTRAND_AMIGA, ext: '.mod', count: 6 },
];
const bytesOf = (dir, file) => fs.readFileSync(path.join(ROOT, 'demos', dir, file));

test('each playlist lists every module of its folder once, and each file is what its extension says', () => {
  for (const { dir, tracks, ext, count } of SETS) {
    assert.equal(tracks.length, count, dir);
    assert.deepEqual(tracks.map((t) => t.file).sort(), fs.readdirSync(path.join(ROOT, 'demos', dir)).sort(), dir);
    assert.equal(new Set(tracks.map((t) => t.title)).size, count, `${dir}: unique titles`);
    for (const { file, title, note } of tracks) {
      assert.ok(title && note, `${dir}/${file} has a title and a note`);
      assert.equal(path.extname(file), ext);
      const bytes = bytesOf(dir, file);
      assert.ok(bytes.length > 2000, `${dir}/${file} is not empty`);
      if (ext === '.it') assert.equal(bytes.toString('latin1', 0, 4), 'IMPM', `${dir}/${file}`);
      else assert.equal(bytes.toString('latin1', 1080, 1084), 'M.K.', `${dir}/${file}`);
    }
  }
});

test('the Heliobane playlists have the X68000 page\'s titles and groups, in its order', () => {
  const stem = (file) => file.replace(/^song_/, '').replace(/^introsong/, 'intro').replace(/\.\w+$/, '');
  const row = (t) => [stem(t.file), t.title, t.group];
  assert.deepEqual(HELIOBANE_PC.map(row), X68K_TRACKS.map(row));
  assert.deepEqual(HELIOBANE_AMIGA.map(row), X68K_TRACKS.map(row));
});

test('the Farstrand Amiga tracks have the PC titles', () => {
  const titles = new Map(FARSTRAND_PC.map((t) => [t.file.replace('.it', ''), t.title]));
  for (const t of FARSTRAND_AMIGA) assert.equal(t.title, titles.get(t.file.replace('.mod', '')), t.file);
});

test('the notes state the channels, tempo and key the modules have', async () => {
  const lib = await libopenmptFactory();
  const problems = [];
  for (const { dir, tracks } of SETS) for (const { file, note } of tracks) {
    const [, channels, bpm, key] = /^(\d+) channels · (\d+) BPM(?: · (.+))?$/.exec(note) ?? [];
    const bytes = bytesOf(dir, file);
    const ptr = lib._malloc(bytes.length);
    lib.HEAPU8.set(bytes, ptr);
    const mod = lib._openmpt_module_create_from_memory(ptr, bytes.length, 0, 0, 0);
    lib._free(ptr);
    assert.ok(mod, `${dir}/${file} loads`);
    const used = new Set(), total = lib._openmpt_module_get_num_channels(mod);
    for (let o = 0; o < lib._openmpt_module_get_num_orders(mod); o++) {
      const p = lib._openmpt_module_get_order_pattern(mod, o);
      if (p >= lib._openmpt_module_get_num_patterns(mod)) continue; // an order-list marker
      for (let r = 0; r < lib._openmpt_module_get_pattern_num_rows(mod, p); r++) for (let c = 0; c < total; c++) {
        const n = lib._openmpt_module_get_pattern_row_channel_command(mod, p, r, c, 0);
        if (n >= 1 && n <= 120) used.add(c);
      }
    }
    lib._openmpt_module_destroy(mod);
    if (used.size !== Number(channels)) problems.push(`${dir}/${file}: ${used.size} channels, not ${channels}`);
    // The tempo and the key as the song message gives them ("D minor -> E minor, 156 BPM.").
    if (file.endsWith('.it')) {
      if (bytes[0x33] !== Number(bpm)) problems.push(`${dir}/${file}: ${bytes[0x33]} BPM, not ${bpm}`);
      const at = bytes.readUInt32LE(0x38);
      const message = bytes.toString('latin1', at, at + bytes.readUInt16LE(0x36)).replaceAll(' -> ', ' to ');
      if (!key || !key.split(', ').every((part) => message.includes(part))) problems.push(`${dir}/${file}: "${key}" is not in the message`);
      if (!message.includes(`${bpm} BPM`)) problems.push(`${dir}/${file}: the message has another tempo`);
    } else {
      const pc = SETS.find((s) => s.dir === dir.replace('amiga', 'pc')).tracks.find((t) => t.file === file.replace('.mod', '.it'));
      assert.ok(pc.note.includes(` ${bpm} BPM`), `${dir}/${file}: the PC module's tempo`);
      assert.equal(key, undefined, 'a ProTracker module names no key');
    }
  }
  assert.deepEqual(problems, []);
});

test('each page mounts the jukebox with its own playlist and folder, and shares the listen page\'s palette and script', () => {
  const vars = (h) => /:root\s*\{([^}]*)\}/.exec(h)[1].replace(/\/\*.*?\*\//g, '').replace(/\s+/g, '');
  const listen = read('listen/index.html');
  const tag = /jukebox\.js\?v=(\w+)/.exec(listen)[1];
  assert.equal(/jukebox\.js\?v=(\w+)/.exec(read('index.html'))[1], tag, 'the landing page has the same jukebox tag');
  const index = read('soundtracks/index.html');
  assert.equal(vars(index), vars(listen));
  for (const { dir, name, count } of SETS) {
    const page = read(`soundtracks/${dir}/index.html`);
    assert.equal(vars(page), vars(listen), dir);
    assert.ok(page.includes(`import { mountJukebox } from '../../listen/jukebox.js?v=${tag}';`), `${dir} imports the jukebox`);
    assert.match(page, new RegExp(`import \\{ ${name} \\} from '\\.\\./tracks\\.js\\?v=\\w+';`), dir);
    assert.ok(page.includes(`{ base: '../../demos/${dir}/', tracks: ${name},`), `${dir} mounts its folder`);
    assert.ok(page.includes('<div id="jukebox"></div>'), dir);
    assert.match(index, new RegExp(`<a href="${dir}/">.*>${count} tracks · `), `the index links ${dir}`);
  }
  assert.match(index, new RegExp(`<a href="\\.\\./x68k/">.*>${X68K_TRACKS.length} tracks · `));
});

test('every Soundtracks page is in the sitemap and has its own canonical address', () => {
  const sitemap = read('sitemap.xml');
  for (const dir of ['', ...SETS.map((s) => `${s.dir}/`)]) {
    const url = `https://tracker.coze.org/soundtracks/${dir}`;
    assert.ok(sitemap.includes(`<loc>${url}</loc>`), url);
    assert.ok(read(`soundtracks/${dir}index.html`).includes(`<link rel="canonical" href="${url}">`), url);
  }
});

test('the landing, listen and X68000 pages lead to the soundtracks', () => {
  const landing = read('index.html');
  assert.match(landing, /<a href="#soundtracks">Soundtracks<\/a>/);
  const from = landing.indexOf('<section class="band" id="soundtracks">');
  const section = landing.slice(from, landing.indexOf('</section>', from));
  for (const href of [...SETS.map((s) => `soundtracks/${s.dir}/`), 'x68k/', 'soundtracks/']) assert.ok(section.includes(`href="${href}"`), href);
  for (const file of ['listen/index.html', 'x68k/index.html']) assert.match(read(file), /<a href="\.\.\/soundtracks\/">Soundtracks<\/a>/, file);
});
