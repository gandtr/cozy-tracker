# Song diff

`tools/song-diff.js` compares two versions of a song JSON and says what changed musically. A git
diff of a generated song is hard to read: inserting one pattern renumbers every later one, and
"the lead in pattern 6 changed" looks the same as "everything changed". The song diff matches
samples and patterns by content first, so a revision that touched one thing reports one thing.

It reports what changed, not whether the change is any good.

```sh
node tools/song-diff.js old.json new.json           # text
node tools/song-diff.js --stat old.json new.json    # the summary paragraph only
node tools/song-diff.js --json old.json new.json    # the structured result
git show HEAD~1:songs/x.json > /tmp/x.old.json && node tools/song-diff.js /tmp/x.old.json songs/x.json
```

Exit status, as with `diff`: 0 when the songs are musically identical, 1 when they differ, 2 on a
usage error, a file that cannot be read or parsed, or a song that does not validate (the
validator's messages are printed). Formatting, a setting written out at its default (`bpm` 120,
`ticks` 6, `mixvol` 48, pan 32, channel volume 64, a `null` pan or volume entry) and key order are
not differences, except where key order changes what is built (see
[Where order matters](#where-order-matters)). "Identical" is meant to be safe to trust: anything
that changes what `json2it` or `json2sid` builds is a difference, even an empty event (`{}`), which
the IT writer packs into the pattern. The tests check this by compiling every pair they call
identical and comparing the bytes. The reverse does not hold: some reported differences build the
same bytes (an explicit `"nna": "cut"`, a `detune` of 0, a channel name past 20 characters).

### Absent and null

An absent value and an explicit `null` are different, except where the format reads them the same
way: `channelpan` and `channelvol` entries (`null` keeps the default) and `channelnames` (a channel
listed as `null` or not listed below the last listed one is written as an empty name; the module's
name table runs up to the last channel listed, so listing one more, even as `""`, is a change). In a
synth spec, `null` overrides a preset's value with the wave's default: adding `"seconds": null` to
a `snare.tight` sample changes its length, and is reported as `synth.seconds: 0.18 → (none)`. In
`--json`, an absent value is `null` and the entry has `"absent": "from"` or `"absent": "to"` when the
other side is an explicit `null`; the text shows `(none)` against `null`.

The comparison is [tools/song-diff-core.js](../tools/song-diff-core.js): `diffSongs(old, new)`
returns the result below and `formatDiff(result)` turns it into text. It uses no Node modules
and reads no files, so a page or another tool can call it on songs it already has. It assumes
valid songs; the command line validates them first.

## The summary

The first line counts what changed in each group and ends with what is untouched:

```text
summary: 1 pattern changed (channels lead); 1 pattern added; 11 patterns renumbered; order +1 slot (21 → 22 slots, 1344 → 1408 rows); 1 sample added, 9 samples renumbered; settings changed (bpm); adaptive: 1 layer changed, 6 sections renumbered with the order (same music). Untouched: nothing.
```

`Untouched` lists the groups with nothing to report: `settings`, `samples`, `patterns`, `order`,
and `adaptive` and `sid` when the old song has those blocks. This is the claim a reviewer checks
when a change was meant to stay small: "Untouched: settings, samples, order, adaptive" after an
edit to one pattern.

## The groups

**settings**: `title`, `message`, `bpm`, `ticks`, `mixvol`, `channelnames`, `channelpan` and
`channelvol` per channel, and any top-level key the song format does not define.

**samples**: added, removed, renamed, renumbered (moved to another index with nothing else
changed) and changed. A changed sample lists each changed field by its path in the sample:
`synth.wave`, `synth.preset`, `file`, `volume`, `loop`, `detune`, `c5speed`, `instrument` (IT
envelopes and the rest of the instrument block), `sid.adsr`, `sid.wave` and so on for a SID
instrument. Arrays, such as an envelope's points, are compared whole. A synth spec is compared as
the synth resolves it (`resolveSynthSpec` in `tools/synth.js`): the preset's values, then the
written overrides. A preset written out in full, or an override equal to the preset's value, is
no change (the `preset` name itself is still compared), and a changed parameter shows the value it
had, preset or written.

**patterns**: added, removed, renumbered and changed. For a changed pattern: its row count and
name if they changed, channels added or removed, and for each changed channel the cells:

| Mark | Meaning |
|---|---|
| `+ row 8: G-5 i2 v40` | a cell where there was none |
| `- row 26: E-5 i2` | a cell that is gone |
| `> row 12 → 14: A-5 i2` | the same note and instrument on another row (with any volume or effect change) |
| `~ row 0: F#5 → G-5` | the same row with another note (with any other field change) |
| `~ row 20: vol v40 → v20` | the same row with another volume, effect, instrument, or a note added to or taken from an existing cell |
| `~ row 0: C-3 plays another instrument (implicit): i1 → i0` | an unchanged SID note that names no instrument and now plays another one (see below) |

An empty event (`{}`) is a cell, shown as `(empty cell)`.

**Implicit instruments.** A note without an `instrument` plays the one its channel had last. In a
SID song, a note before any instrument on its channel plays instrument 0 (`tools/sid-tracks.js`).
When index 0 holds another sample in the new song (a sample inserted at the front, say), such a
note plays another instrument although its cell did not change; it is reported on its pattern.
Which notes those are is found by walking the order from the song's start and from each
`sid.sections` start, and from the target of each `B` jump, with every channel starting without
an instrument; this can report a note the compiler never reaches without one, never the reverse.
Covered and not covered:

- An IT note before any instrument on its channel plays nothing in both versions, so a sample
  inserted at the front does not change it and nothing is reported.
- A note that takes its instrument from an earlier cell, in its own pattern or one played
  before it, compares through that cell: the earlier cell's instrument is compared by the sample
  it names, so renumbering is no change and a real change is reported on that cell.
- Not covered: a note whose carried instrument changes only because playback reaches its pattern
  from another place (an order or jump edit); the order or the jump is reported, not the note.
  The MIDI and MOD exporters are not checked.
Instruments in cells are shown with the new song's sample numbers (`i2`); a cell that still uses
a sample the new song no longer has shows it as `i(old 3)`. Text output shows at most 32 cell
lines per channel; `--json` lists all of them.

**order**: slots inserted, removed and moved, and the song's length before and after, in order
slots and rows. Rows are the sum of each slot's pattern rows: `B` jumps and `C` breaks are not
followed.

**adaptive**: layers added, removed, renamed (same channels and `above`, another name) and
changed (`channels` as written, `above`, a layer's own keys), and the layer order; sections
added, removed, renamed, changed, and renumbered with the order; `loop`; other manifest keys.

**sid**: each changed key of the `sid` block. `loop` and `sections` are order positions: a
position that moved with an order insertion and still points at the same slot is reported as
renumbered, not changed. The key order of `sections` is reported too. `sfx[i]` effects are
compared by index (a game plays an effect by its number), with their `instrument` read through
the sample matching, so a sample inserted at the front does not change them.

## Where order matters

Most key order in a song changes nothing that is built, and the diff ignores it. Two places are
different, and a change of order there is reported with a line that says why:

| Where | Why it matters |
|---|---|
| `sid.sections` key order | `tools/sid-tracks.js` walks the sections in key order. An order slot reached in more than one way (after two different slots, each jumping there) is compiled for its first arrival, so swapping two section keys can change the bytes of a shared track and how it plays. |
| `adaptive.layers` list order | The runtimes (`player/cozy-adaptive.js`, `engines/godot/cozy_adaptive.gd`) apply layers in list order, so a channel listed in two layers sounds as the later one says; `manifestOf` writes the layers in this order. |

Arrays are always compared in order: `sid.sfx` (effect numbers are indexes), a layer's
`channels` (the manifest keeps them as written), envelope points, the order list.

Key order that is ignored, and why:

- `adaptive.sections`: `manifestOf` sorts sections by range before writing the manifest, and
  sections cannot overlap, so their key order reaches no output.
- `channelnames` and pattern rows: their keys are integers, which JavaScript always lists in
  numeric order, whatever order the file has.
- Everything else (the song's top-level keys, sample and synth settings, events, the game's own
  manifest keys): read by name, never in sequence.

## Matching rules

### Samples

Samples are paired in four passes; each pass pairs only what earlier passes left:

1. identical samples (name and content), the same index first, then in index order;
2. the same content under another name (renamed);
3. the same name with other content (changed);
4. by place: an unpaired old sample pairs with the first unpaired new sample of the same kind
   (synth, file, asset, sid, PCM) that sits between the new positions of its nearest paired
   neighbours (changed, often with a new name too).

Anything left is added or removed. Pattern cells are compared through this pairing: when a
sample is inserted at index 0 and every `instrument` number goes up by one, the cells compare
equal and nothing is reported for them.

### Patterns

Each channel of each pattern is hashed from its cells (note, instrument through the sample
pairing, volume, effect, by row); a pattern's identity is its row count and its channel hashes.
Patterns are then paired in three passes:

1. identical content, the same index first, then in index order;
2. closest content: pairs that share the most identical, non-empty channels at the same channel
   index, found through an index of channel hashes (no cell-by-cell comparison of every pair);
   ties go to the pair with the closer indexes;
3. by place, as for samples, with no condition on content.

A pattern name is not part of the content: a renamed pattern is reported as changed with its
new name. Only paired patterns whose content differs are compared cell by cell.

### Order and sections

Order slots are compared by pattern identity: an old slot stands for the new pattern its old
pattern was paired with. The alignment is a longest common subsequence after the common prefix
and suffix are taken off. A slot removed at one place and inserted at another with the same
pattern is a move.

A section is unchanged in music when the slots it covers in the old song and in the new song
hold the same patterns (by identity) in the same order. If its numbers differ it is reported as
renumbered with the order; if the music differs, as changed. A section that is gone under one
name and present under another with the same music is renamed.

## Limits

- Identical copies of a pattern are paired by index first. Inserting a second copy of an
  existing pattern at the front can therefore report the copy at its old index as kept and a
  later one as added; the order alignment still shows one slot inserted.
- Closest-content matching counts whole channels. A pattern where every channel changed a
  little is paired by place, not by content.
- A note moved onto a row that already had a note is reported as a removal there and a change
  of the other row, not as a move.
- A move pairs a removed and an added cell with the same note and instrument by the nearest row,
  however far apart they are. In a heavily rewritten channel some reported moves are
  coincidences.
- Channels are compared by index. A channel inserted in the middle of every pattern reports
  every later channel as changed.
- The order alignment is exact up to a table of four million cells (about 2000 × 2000 slots
  after the common prefix and suffix); a larger differing middle is reported as removed and
  inserted whole.
- Song length is counted straight through the order; jumps, breaks and pattern loops are not
  followed. Use `node tools/render.js --stats-only` for the played duration.
- Sample audio is not compared: a `file` sample whose WAV changed on disk under the same path
  is unchanged here.
- Cost: on a 128-pattern, 32-channel, 256-row song with a cell on every row (about a million
  cells) a diff takes well under a second; the test suite checks this.

## The JSON result

`--json` prints `diffSongs`'s result. Sample and pattern numbers are indexes; `from` is the old
song's and `to` the new song's.

```jsonc
{
  "identical": false,
  "summary": "1 pattern changed (channels lead); ...",
  "untouched": ["samples"],               // groups with nothing to report
  "settings": { "changed": [{ "key": "bpm", "from": 150, "to": 154 }] },   // also "channelnames[2]", "channelpan[0]"
  "samples": {
    "added":   [{ "index": 0, "name": "shaker", "source": "preset hat.closed" }],
    "removed": [{ "index": 4, "name": "pad", "source": "synth triangle" }],
    "moved":   [{ "from": 0, "to": 1, "name": "kick" }],
    "renamed": [{ "from": 2, "to": 3, "oldName": "lead", "name": "saw lead" }],
    "changed": [{ "from": 1, "to": 2, "name": "bass", "oldName": "bass sq",   // oldName only when renamed too
                  "fields": [{ "path": "synth.pulse", "from": 0.25, "to": 0.5 }] }]
  },
  "patterns": {
    "added":   [{ "index": 0, "rows": 64 }],
    "removed": [{ "index": 9, "rows": 64 }],
    "moved":   [{ "from": 1, "to": 2 }],
    "changed": [{
      "from": 0, "to": 1,
      "rows": [64, 32],                   // only when the row count changed
      "name": ["", "intro"],              // only when the name changed
      "channels": [
        { "channel": 4, "name": "pad", "status": "removed", "events": 12 },
        { "channel": 6, "name": "lead",
          "added":     [{ "row": 8, "event": { "note": "G-5", "instrument": 2 } }],
          "removed":   [{ "row": 57, "event": { "note": "B-5", "instrument": 7, "vol": "v32" } }],
          "moved":     [{ "from": 12, "to": 14, "note": "A-5", "instrument": 2, "changes": { "vol": ["v40", "v32"] } }],
          "repitched": [{ "row": 56, "from": "E-6", "to": "D-6" }],
          "changed":   [{ "row": 20, "fields": { "vol": ["v40", "v20"], "fx": [null, "D04"] } }] }
      ]
    }]
  },
  "order": {
    "before": { "slots": 21, "rows": 1344 }, "after": { "slots": 22, "rows": 1408 },
    "inserted": [{ "at": 0, "pattern": 0 }],      // new slot and its pattern
    "removed":  [{ "at": 5, "pattern": 3 }],      // old slot and its old pattern
    "moved":    [{ "from": 4, "to": 0, "pattern": 3 }]
  },
  "adaptive": {
    "present": [true, true],              // in the old song, in the new song
    "layers":   { "added": [], "removed": [], "renamed": [{ "from": "lead", "to": "melody" }],
                  "changed": [{ "name": "lead", "fields": [{ "key": "above", "from": 0.8, "to": 0.85 }] }],
                  "reordered": [{ "from": ["core", "lead"], "to": ["lead", "core"], "why": "runtimes apply layers in list order, ..." }] },
    "sections": { "added": [{ "name": "pre", "range": [0, 0] }], "removed": [],
                  "renamed": [{ "from": "intro", "to": "start", "range": [[0, 0], [0, 0]] }],
                  "changed": [{ "name": "explore", "from": [1, 3], "to": [1, 2] }],
                  "shifted": [{ "name": "combat", "from": [11, 14], "to": [12, 15] }] },
    "loop": ["explore", "intro"],         // only when it changed
    "other": [{ "key": "stinger", "from": null, "to": { "at": 2 } }]
  },
  "sid": {
    "present": [true, true],
    "changed": [{ "key": "model", "from": "6581", "to": "8580" }],   // also "sections.cleared", "sfx[0]"
    "shifted": [{ "key": "loop", "from": 4, "to": 5 }],
    "reordered": [{ "key": "sections", "from": ["verse", "bridge"], "to": ["bridge", "verse"], "why": "the SID compiler walks sections in key order, ..." }]
  }
}
```

In cells, `instrument` is the new song's sample index, or the string `"old:3"` for an old sample
the new song does not have. A field that is absent on one side is `null`. A channel can also carry
`"implicit": [{ "row": 0, "note": "C-3", "from": 1, "to": 0 }]`: an unchanged note that now plays
sample `to` where it played the sample now numbered `from`.

## Example

A revision of `tests/fixtures/siege_engine.json` that inserts a pattern and a sample at the
front, edits two notes of the lead, raises the tempo and one layer's threshold:

```text
summary: 1 pattern changed (channels lead); 1 pattern added; 11 patterns renumbered; order +1 slot (21 → 22 slots, 1344 → 1408 rows); 1 sample added, 9 samples renumbered; settings changed (bpm); adaptive: 1 layer changed, 6 sections renumbered with the order (same music). Untouched: nothing.

settings
  ~ bpm: 150 → 154

samples
  + 0 "shaker" (preset hat.closed)
  renumbered: 0-8 → 1-9

patterns
  + 0 (64 rows)
  renumbered: 1-11 → 2-12
  ~ 1 (was 0)
      lead (ch6)
        ~ row 56: E-6 → D-6
        - row 57: B-5 i7 v32
        ~ row 58: A-5 → B-5, vol v34 → v32

order: 21 → 22 slots, 1344 → 1408 rows
  + slot 0: pattern 0

adaptive
  ~ layer lead: above 0.8 → 0.85
  = section intro [0, 2] → [1, 3]: same music, renumbered with the order
  = section explore [7, 8] → [8, 9]: same music, renumbered with the order
  ...
```

The B-5 at row 57 was moved onto row 58, which already held an A-5: the diff reports the cell
that is gone and the note that replaced the A-5 (see Limits).
