// The merged adaptive manifest: mergeSongs keeps what both songs' manifests declare (sections,
// layers, loop, the game's own keys) or says what it could not keep through opts.onWarning, and
// never lets one song's names overwrite the other's.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeSongs } from '../tools/merge.js';

const song = (adaptive, extra = {}) => ({
  title: 'song', samples: [{ name: 'sq', synth: { wave: 'square' } }],
  patterns: [{ rows: 16, channels: [{}, {}] }], order: [0, 0, 0, 0],
  ...(adaptive ? { adaptive } : {}), ...extra,
});
const merge = (a, b, opts = {}) => {
  const warnings = [];
  const merged = mergeSongs(a, b, { onWarning: (m) => warnings.push(m), ...opts });
  return { merged, warnings };
};

test('A\'s loop is the merged start section; B\'s own loop is reported, not dropped silently', () => {
  const a = song({ sections: { x: [0, 1], y: [2, 3] }, loop: 'y' });
  const b = song({ sections: { p: [0, 1], q: [2, 3] }, loop: 'q' });
  const { merged, warnings } = merge(a, b);
  assert.equal(merged.adaptive.loop, 'a:y');
  assert.equal(warnings.length, 1, warnings.join('\n'));
  assert.match(warnings[0], /B's loop section "q".*"b:q".*"a:y"/);
  // An explicit opts.loop is the caller's choice: nothing to report.
  assert.deepEqual(merge(a, b, { loop: 'b:q' }).warnings, []);
  assert.equal(merge(a, b, { loop: 'b:q' }).merged.adaptive.loop, 'b:q');
});

test('B\'s loop is the start section when A declares none', () => {
  const { merged, warnings } = merge(song({ sections: { x: [0, 3] } }), song({ sections: { p: [0, 1], q: [2, 3] }, loop: 'q' }));
  assert.equal(merged.adaptive.loop, 'b:q');
  assert.deepEqual(warnings, []);
  // Only B is adaptive.
  const onlyB = merge(song(), song({ sections: { p: [0, 1], q: [2, 3] }, loop: 'q', layers: [{ name: 'l', channels: [1], above: 0.5 }] }));
  assert.equal(onlyB.merged.adaptive.loop, 'b:q');
  assert.deepEqual(onlyB.merged.adaptive.sections, { 'b:p': [4, 5], 'b:q': [6, 7] });
  assert.deepEqual(onlyB.merged.adaptive.layers, [{ name: 'b:l', channels: [3], above: 0.5 }]);
  // Only A is adaptive.
  const onlyA = merge(song({ sections: { x: [0, 3] }, loop: 'x' }), song());
  assert.equal(onlyA.merged.adaptive.loop, 'a:x');
  assert.deepEqual(onlyA.merged.adaptive.sections, { 'a:x': [0, 3] });
});

test('manifest-level game keys of both songs are carried over; a conflict keeps A\'s and is reported', () => {
  const a = song({ sections: { x: [0, 3] }, crossfade: 2, mood: { a: 1 } });
  const b = song({ sections: { p: [0, 3] }, crossfade: 4, mood: { a: 1 }, stinger: 'boom' });
  const { merged, warnings } = merge(a, b);
  assert.equal(merged.adaptive.crossfade, 2);
  assert.deepEqual(merged.adaptive.mood, { a: 1 });
  assert.equal(merged.adaptive.stinger, 'boom');
  assert.equal(warnings.length, 1, warnings.join('\n'));
  assert.match(warnings[0], /adaptive\.crossfade.*A 2.*B 4/);
  // Keys from one song only.
  assert.equal(merge(song({ sections: { x: [0, 3] }, crossfade: 2 }), song()).merged.adaptive.crossfade, 2);
  assert.equal(merge(song(), song({ sections: { p: [0, 3] }, crossfade: 4 })).merged.adaptive.crossfade, 4);
});

test('equal nameA and nameB are refused before anything is built', () => {
  const a = song({ sections: { x: [0, 3] } });
  const b = song({ sections: { x: [0, 3] } });
  let bridgeCalled = false;
  assert.throws(() => mergeSongs(a, b, { nameA: 's', nameB: 's', bridge: () => { bridgeCalled = true; return { patterns: [] }; } }),
    /nameA and nameB are both "s"/);
  assert.equal(bridgeCalled, false);
});

test('a section or layer name that both songs reach after prefixing is refused', () => {
  // "x" + ":" + "y:z" and "x:y" + ":" + "z" are the same name.
  const a = song({ sections: { 'y:z': [0, 3] }, layers: [{ name: 'k:l', channels: [0], above: 0 }] });
  const b = song({ sections: { z: [0, 3] } });
  assert.throws(() => mergeSongs(a, b, { nameA: 'x', nameB: 'x:y', onWarning: () => {} }), /section "x:y:z"/);
  const c = song({ sections: { s: [0, 3] }, layers: [{ name: 'l', channels: [0], above: 0 }] });
  assert.throws(() => mergeSongs(a, c, { nameA: 'x', nameB: 'x:k', onWarning: () => {} }), /layer "x:k:l"/);
  // The same section and layer names in both songs stay apart under distinct prefixes.
  const same = song({ sections: { explore: [0, 3] }, layers: [{ name: 'core', channels: [0, 1], above: 0 }] });
  const { merged } = merge(same, same);
  assert.deepEqual(merged.adaptive.sections, { 'a:explore': [0, 3], 'b:explore': [4, 7] });
  assert.deepEqual(merged.adaptive.layers.map((l) => [l.name, l.channels]), [['a:core', [0, 1]], ['b:core', [2, 3]]]);
});

test('untitled sources get a title from nameA and nameB, at most 25 characters', () => {
  const untitled = song(null, { title: undefined });
  assert.equal(merge(untitled, untitled).merged.title, 'a -> b');
  assert.equal(merge(untitled, untitled, { nameA: 'siege', nameB: 'nb' }).merged.title, 'siege -> nb');
  assert.equal(merge(song(null, { title: 'Dawn' }), untitled, { nameB: 'nb' }).merged.title, 'Dawn -> nb');
  const long = merge(untitled, untitled, { nameA: 'a-very-long-section-prefix', nameB: 'another' }).merged;
  assert.ok(long.title.length <= 25, long.title);
  assert.doesNotMatch(long.title + long.message, /undefined/);
  assert.equal(merge(untitled, untitled, { title: 'explicit' }).merged.title, 'explicit');
});

test('a bridge\'s own adaptive block is reported: the bridge is one section', () => {
  const a = song({ sections: { x: [0, 3] } });
  const { merged, warnings } = merge(a, a, {
    bridge: () => ({ patterns: [{ rows: 16, channels: [{}] }], adaptive: { sections: { half: [0, 0] } } }),
  });
  assert.deepEqual(merged.adaptive.sections, { 'a:x': [0, 3], bridge: [4, 4], 'b:x': [5, 8] });
  assert.equal(warnings.length, 1, warnings.join('\n'));
  assert.match(warnings[0], /bridge's adaptive block is ignored/);
});
