#!/usr/bin/env node
/**
 * share-site: the site's own share pages: s/<slug>/ for each track of the jukebox's showcase
 * (the TRACKS list in listen/jukebox.js, which plays demos/*.it and demos/*.sid), made with tools/share.js.
 *
 *   node tools/share-site.js           # write s/<slug>/ for every track
 *   node tools/share-site.js --check   # exit 1 if any page is missing or out of date
 *
 * Each page points at the module already on the site (--module-url .../demos/<file>; for a SID
 * track the song JSON its .sid was built from, so the player shows the patterns), so no module is
 * copied, and takes its title and description from the track list. Run it from a
 * checkout of the repository (the npm package has no demos/). tests/share.test.js runs the check.
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { parseCli, usageError, isMain } from './cli.js';
import { buildShare, staleFiles, writeShare, ShareError } from './share.js';
import { PACKAGE_ROOT } from './resolve-sample.js';

export const SITE = 'https://tracker.coze.org/';
const USAGE = 'Usage: node tools/share-site.js [--check]';

/** A track's page name: its file without .it or .sid, underscores as hyphens (listen/jukebox.js links the same). */
export const slugOf = (file) => file.replace(/\.(?:it|sid)$/i, '').replace(/_/g, '-');

/**
 * The showcase as listen/jukebox.js declares it: [{ file, title, note, model, date }]. The list is
 * plain object literals; it is read from the file (the jukebox module itself is for browsers).
 */
export function showcaseTracks(root = PACKAGE_ROOT) {
  const source = fs.readFileSync(path.join(root, 'listen/jukebox.js'), 'utf8');
  const start = source.search(/^const \w+ = \{ model:/m), end = source.indexOf('];', source.indexOf('const TRACKS = ['));
  if (start < 0 || end < 0) throw new Error('listen/jukebox.js: the TRACKS list was not found');
  const tracks = vm.runInNewContext(`${source.slice(start, end + 2)}\nTRACKS;`, Object.create(null), { timeout: 1000 });
  return JSON.parse(JSON.stringify(tracks)); // plain objects of this realm
}

/** The share options of one track. */
export function trackShare(track, root = PACKAGE_ROOT) {
  const slug = slugOf(track.file);
  const played = track.song ?? track.file; // a SID track's song JSON: the player compiles it and shows its patterns
  const credit = [track.model, track.date].filter(Boolean).join(', ');
  return {
    slug,
    input: path.join(root, 'demos', played),
    out: path.join(root, 's', slug),
    options: {
      url: `${SITE}s/${slug}/`,
      moduleUrl: `${SITE}demos/${played}`,
      title: track.title,
      description: [track.note && track.note[0].toUpperCase() + track.note.slice(1), credit ? `Composed by ${credit}.` : ''].filter(Boolean).join('. ').replace(/\.\. /, '. '),
    },
  };
}

async function main(argv = process.argv.slice(2)) {
  const { values: v, positionals } = parseCli(USAGE, { check: { type: 'boolean' } }, argv);
  if (positionals.length) usageError(USAGE, 'no file arguments');
  let stale = 0;
  for (const track of showcaseTracks()) {
    const t = trackShare(track);
    let built;
    try { built = await buildShare(t.input, t.options); } catch (e) {
      if (e instanceof ShareError) { console.error(`share-site: ${track.file}: ${e.message}`); process.exit(1); }
      throw e;
    }
    for (const n of built.notes) console.warn(`note: ${t.slug}: ${n}`);
    const rel = path.relative(process.cwd(), t.out) || '.';
    if (v.check) {
      const files = staleFiles(t.out, built.files);
      if (files.length) { stale++; console.error(`${rel}: out of date: ${files.join(', ')}`); }
      continue;
    }
    writeShare(t.out, built.files);
    console.log(`${rel}/ (${built.files.map((f) => f.name).join(', ')})`);
  }
  if (stale) { console.error(`${stale} share page${stale === 1 ? ' is' : 's are'} out of date: run node tools/share-site.js`); process.exit(1); }
  if (v.check) console.log('share pages: up to date');
}

if (isMain(import.meta.url)) await main();
