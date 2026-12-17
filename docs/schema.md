# JSON Schemas

Two JSON Schemas (draft 2020-12) describe the files this repository reads and writes:

| File | `$id` | Describes |
| --- | --- | --- |
| [schema/song.schema.json](../schema/song.schema.json) | `https://tracker.coze.org/schema/song.schema.json` | a song: what `json2it`, `json2mod`, `json2sid`, `json2midi` and `lint` read |
| [schema/manifest.schema.json](../schema/manifest.schema.json) | `https://tracker.coze.org/schema/manifest.schema.json` | the adaptive manifest `json2it` writes next to a module, `<name>.cozy.json` |

An editor uses them to complete keys, check values as you type and show each property's
description (units, ranges, defaults). They are generated from the code by
[tools/schema.js](../tools/schema.js); do not edit them by hand.

## Pointing an editor at them

**In the song.** Add a `$schema` key. The tools ignore it: the validator accepts it, the lint
reports nothing about it, and the compiled module is byte for byte the one built without it.

```json
{
  "$schema": "https://tracker.coze.org/schema/song.schema.json",
  "title": "example",
  "samples": [{ "name": "lead", "synth": { "preset": "lead.flute" } }],
  "patterns": [{ "rows": 16, "channels": [{ "0": { "note": "C-5", "instrument": 0 } }] }],
  "order": [0]
}
```

A path relative to the song works offline and pins the schema to the version of the tools you
build with: `"$schema": "../schema/song.schema.json"` for a song in this repository's `songs/`,
or the path to `node_modules/cozy-tracker/schema/song.schema.json` in a project that depends on
the package.

**In VS Code**, without touching the songs: map file patterns to the schemas in
`.vscode/settings.json` (or your user settings).

```json
{
  "json.schemas": [
    { "fileMatch": ["songs/*.json"], "url": "./schema/song.schema.json" },
    { "fileMatch": ["*.cozy.json"], "url": "./schema/manifest.schema.json" }
  ]
}
```

For a song with comments, map it under `.jsonc` the same way. Other editors with a JSON
language server (Neovim, Helix, Zed, JetBrains IDEs) take the same URL or path in their own
settings.

**In a tool or a build**, any draft 2020-12 validator reads them, for example Ajv's `Ajv2020`
class. A schema check is a quick first pass; run `node tools/lint.js` (or `validateSong` from
[tools/validate-song.js](../tools/validate-song.js)) for the whole check, because of the rules
below.

## What they cover

The song schema covers every key the validator knows: the top-level keys and their ranges;
`channelnames` (an object or a list), `channelpan`, `channelvol`; samples in each of their forms
(a `synth` wave with that wave's own parameters and ranges, a `preset` by name with overrides of
that preset's own parameters, a `file`, raw PCM `channels`, a hosted `asset`, a SID instrument)
with `volume`, `c5speed`, `detune`, `loop`, `susloop` and the IT `instrument` envelopes;
patterns, channels and events with the exact `note`, `vol` and `fx` syntax; `order`; the
`adaptive` block; and the `sid` object. SID instruments and the `sid` object come together, as
in every tool: a song with a SID instrument needs the `sid` object, and a song with the `sid`
object is held to the SID limits (at most 32 samples, all of them SID instruments, and at most 3
channels).

A `buffer` sample is not part of the JSON format. It is a WebAudio AudioBuffer that code hands to
the browser compiler (`compileSong` in `player/compile.js`); JSON cannot carry one. The schema
refuses a `buffer` key on a sample, and the validator refuses any `buffer` that is not an object
with `getChannelData`, so a song file that has one gets a message from `json2it` and the lint.

The manifest schema covers what `manifestOf` in
[tools/hosted/adaptive.js](../tools/hosted/adaptive.js) writes: `layers`, `sections` (at least
one), `loop`, and the game's own keys.

Three things are wider than you might expect, because the validator is:

- **Unknown keys are accepted** on the song, on samples (except `buffer`), patterns, events, layers, SID
  instruments and the `sid` object, and on the original synth waves (`sine` … `pluck`). The tools
  ignore them, so the schema does too. The sound library's voices (`membrane` … `noiseloop`) and
  the IT `instrument` settings refuse a key they do not have, and so does the schema.
- **`null` takes the default** for a voice's numeric parameters and for `voices`, `source` and
  `shape` (`{ "preset": "kick.punch", "decay": null }` is the preset with the voice's own default
  decay, not the preset's).
- **The game's own keys** in the adaptive block and on its layers are any JSON value.

## What only the validator checks

A schema describes each value on its own; it cannot compare one value with another elsewhere
in the file. The schema accepts a song that breaks one of these rules, and the validator
refuses it:

- an `order` entry must name an existing pattern
- an event's `instrument` must name an existing sample
- a row number must be below its pattern's `rows`
- a pattern must pack into 65535 bytes
- a loop or sustain loop must end after it starts
- raw PCM channels must be equal in length, and loops must lie inside them
- envelope ticks must rise
- an envelope's `loop` and `sustain` must be point indexes inside its points, first <= last
- a synth's parameters must work together (for example `additive`: cycle at least twice the harmonic count plus two; `ensemble`: voice offsets under periods/4, cutoffHigh needs cutoff, accent and breath need attack; `chip`: duty leaves a flat top at this cycle; `noiseloop`: size a power of two; `modal`, `fm`, `filterpluck`, `ensemble`: something audible below 0.45 x samplerate)
- a SID instrument's `loop` must be a step of its wavetable
- a SID song's `loop` and `sections` must be positions in `order`, and each sound effect's `instrument` an existing sample
- layer names must be unique
- a layer's channels must exist in the song
- section ranges must lie inside `order`, first <= last, without overlapping
- `loop` must name one of the sections
- the game's own keys must serialize to 16384 bytes or less together, nested at most 16 levels
- names are limited in UTF-16 code units, the schema counts characters (code points)

Where a reference has a fixed upper bound the schema does state it: an `instrument` is 0..254
and an `order` entry 0..253 (the most samples and patterns a song can have), a row key 0..1023,
a layer channel 0..63, a section position 0..65533. A preset override is checked against the
preset's voice; its combination with the preset's other parameters is the validator's.

The lint's warnings are advice about the music, not the format, and no schema has them.

## How they stay in step with the code

[tools/schema.js](../tools/schema.js) builds both schemas from the modules that enforce the
format, so they are not a second description that can drift:

- synth wave names (`WAVES_ALL`), each voice's parameters with their ranges, which are integers
  and which take `null`, its list parameters and their choices, read by asking `describeSynth`
  in [tools/synth.js](../tools/synth.js) (which keeps the tables private);
- preset names and the voice each one uses, from
  [tools/synth-presets.js](../tools/synth-presets.js);
- envelope kinds, value ranges, point and tick limits, from `validate-song.js`;
- SID waveform and filter names, from [tools/validate-sid.js](../tools/validate-sid.js);
- adaptive limits (layers, sections, name length, the game keys' byte and depth limits), from
  `adaptive.js`.

```sh
node tools/schema.js           # write schema/song.schema.json and schema/manifest.schema.json
node tools/schema.js --check   # exit 1 if they differ from what the code says now
```

`npm test` runs the check ([tests/schema.test.js](../tests/schema.test.js)), so adding a wave, a
preset or a parameter without regenerating fails the tests. The same file proves the schemas
agree with the validator:

- every song in `songs/` and `tests/fixtures/`, the synthetic test songs, the sound library's
  audition modules and every preset validate; every manifest in `demos/` and the manifest of every
  adaptive song validate;
- the `note`, `vol`, `fx`, row-key, channel-name, section-name and SID waveform and filter
  patterns accept exactly the strings the validator does, checked over every short string of
  their alphabets;
- a corpus of about 27000 malformed songs (every value of four test songs replaced by wrong types,
  boundary numbers, other strings and hostile values, keys removed and added; every synth
  parameter at and just past its limits): **the schema never rejects a song the validator
  accepts**. Of the songs the validator rejects, the schema catches about 93% (the test prints
  the counts); every one it misses breaks a rule listed above, and the test fails on a miss that
  breaks no listed rule;
- every adaptive block the validator accepts in that corpus gives a manifest that validates.

The tests evaluate the schemas with [tests/json-schema-lite.js](../tests/json-schema-lite.js), a
small evaluator for the keywords the schemas use, since the repository has no dependencies. Each
schema states that keyword subset in its `$comment`, and the evaluator refuses any other keyword,
so the schemas cannot start using one it would silently ignore.
