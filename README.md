![cozy-tracker](assets/banner.png)

# cozy-tracker

**Soundtrack as code in your repo.** A song is a JSON file. You, or the coding agent you already
use, write it, diff it and review it like any other source. `cozy-tracker` compiles it to an
Impulse Tracker module (from a few kilobytes to about a megabyte), lints it, renders it, and
gives your game a small runtime that mutes layers and jumps between sections while the music
plays.

- **Adaptive by construction.** Each instrument has its own channel. Intensity mutes layers;
  transitions jump between named sections on the exact frame a pattern ends. One file.
- **Text in, modules out.** JSON in git, `.it` (and optionally ProTracker `.mod`, C64 `.sid`,
  Sharp X68000 FM, MIDI) out. Build the whole soundtrack in CI.
- **Checkable.** A linter for held-note clashes and density, offline rendering through the same
  libopenmpt the player uses, and level stats you can assert on.
- **Yours to ship.** The tools are MIT. The runtime code that ends up inside your game (the web
  and Godot adaptive runtimes, the SID driver) is MIT-0: no attribution required.

cozy-tracker is part of [Cozy Audio](https://coze.org/). If you would rather describe the music
and get the score, [Cozy Studio](https://studio.coze.org/) is the hosted product built on
this engine, and [Cozy DAW](https://daw.coze.org/) is where a mix gets finished.

## Quickstart

Node 24 (what CI runs). There are no npm dependencies: the players and writers are vendored.

```sh
npm install
node tools/json2it.js songs/demo.json   # → build/demo.it
python3 tools/serve.py 8123             # no-cache dev server, project root, localhost only
open http://localhost:8123/             # landing page with the jukebox and adaptive demos
open http://localhost:8123/player/      # the tracker: load ../build/demo.it, press Load
```

A portable example that uses no sample files:

```sh
npm test
npm run build:example           # generates Lantern Walk JSON + IT
npm run lint:example            # strict check for this fixture
node tools/render.js build/lantern_walk.it
```

Open `player/?song=../build/lantern_walk.it` on the local server to audition it. To edit a
module by hand, open `build/*.it` in Schism Tracker or OpenMPT; `tools/it2json.js` brings the
edit back as JSON. The browser tracker can also convert an open `.it` module into an editable
song.

### Install without cloning

The commands install straight from GitHub (the npm registry name is not published yet):

```sh
npm install -g github:gandtr/cozy-tracker   # cozy-json2it, cozy-lint, cozy-render, ... on your PATH
npm install github:gandtr/cozy-tracker      # or into one project; run them with npx cozy-json2it
```

Each `node tools/<tool>.js` in this README is also a command named `cozy-<tool>`:
`cozy-json2it`, `cozy-it2json`, `cozy-json2mod`, `cozy-mod-check`, `cozy-json2sid`,
`cozy-json2opm`, `cozy-json2midi`, `cozy-lint`, `cozy-render`, `cozy-analyze`, `cozy-adaptive-check`,
`cozy-loudness`, `cozy-sound-library`, plus `cozy-diff` (`tools/song-diff.js`),
`cozy-hosted-build` (`tools/hosted-build-cli.js`) and `cozy-mcp` (`tools/mcp-server.js`). The browser and Godot runtimes are in the
package too (`import { CozyAdaptive } from 'cozy-tracker/adaptive'`). The prebuilt demos are not:
a page that embeds `cozy-tracker/jukebox` passes its own playlist,
`mountJukebox(el, { base: 'music/', tracks: [{ file: 'theme.it', title: 'Theme' }] })`.
When its tracks name two or more `model`s, the jukebox shows a filter by model (`filter: false` leaves
it out; `onFilter(model)` and the returned `setFilter(model)` connect it to the page).

The commands work on the directory you run them in. Relative paths, including a song's `file`
samples, resolve against the working directory, and default outputs go under `./build/` there.
The package's own files (the SID driver, the players, the presets) are read from wherever it is
installed, and nothing is ever written into it. Run from the repository root, as everywhere else
in this README, the working directory is the repository.

### From an AI assistant (MCP)

`cozy-mcp` (`tools/mcp-server.js`) is a Model Context Protocol server over stdio: an assistant
that speaks MCP can validate, lint, build, render and measure songs, check adaptive songs and
read the format guide, inside one project directory. Start it with
`node tools/mcp-server.js --root <project>`; [docs/mcp.md](docs/mcp.md) lists the tools, the
workspace rules and limits, and the protocol revisions it implements.
In a client that shows MCP App panels, `open_player` also puts a player and editor for a song in the chat ([docs/mcp-app.md](docs/mcp-app.md)).

### Use it from an AI assistant

This repository is also a plugin for Claude Code, Claude Cowork and Codex: the MCP server plus a
skill for the compose, build and check loop. In Claude Code, run
`/plugin install cozy-tracker --marketplace gandtr/cozy-tracker` (or
`/plugin marketplace add gandtr/cozy-tracker`, then `/plugin install cozy-tracker@cozy-audio`).
The server runs on your computer with `node`, reads and writes only inside the project you have
open, and sends nothing anywhere. Without the server (a chat on the web or a phone, or a
skills-only listing such as OpenAI's plugin directory, packed with `node tools/pack-plugin.js
openai`), the skill uses the command-line tools when a shell has them, and otherwise writes the
song for you to open in the [browser tracker](https://tracker.coze.org/player/), saying that no
tool checked it. [docs/plugin.md](docs/plugin.md) covers every client, Claude Desktop and Codex
setup, updates and removal.

## The workflow

```
songs/*.json ─→ tools/json2it.js ─→ build/*.it (+ *.cozy.json manifest)
     ▲               │                   ├→ player/  — browser tracker (view/edit)
     │               │                   ├→ listen/  — jukebox with visualizers
songs/*.gen.js       ├─ tools/lint.js    ├→ Schism Tracker / OpenMPT (human editing)
(optional            └─ tools/render.js  └→ your game — CozyAdaptive runtimes
 generators)                                (web: player/cozy-adaptive.js,
                                             Godot: engines/godot/)
```

1. Keep song sources in your repo: plain JSON, or a small generator script
   (`songs/lantern_walk.gen.js`) that writes the JSON with helpers from `songs/lib.js`.
2. Have your agent write or revise them. [AGENTS.md](AGENTS.md) (also `CLAUDE.md`, a symlink)
   describes the format and the commands for an agent such as Claude Code or Codex, and
   [docs/composing.md](docs/composing.md) is the included starter guide to composing: planning
   a form, harmony, register, mix balance, 4-channel MOD arrangement and the build loop. The
   showcase tracks on [tracker.coze.org](https://tracker.coze.org/) were composed with the
   deeper genre-specific composer skills built for [Cozy Studio](https://studio.coze.org/); build
   your own skills on top of this open-source engine, or use Studio directly.
3. Build, lint and render in CI. A clean lint and healthy levels do not prove a good tune:
   listen before you ship.
4. Ship the `.it`, its `.cozy.json` manifest and a runtime.

## Song JSON

The structure [itwriter](vendor/itwriter/UPSTREAM-README.md) takes (title, bpm, ticks, samples,
patterns, order), with extended sample definitions:

```jsonc
{
  "title": "example", "bpm": 125, "ticks": 6,
  "samples": [
    { "name": "bass",  "synth": { "wave": "square", "pulse": 0.25, "volume": 42 } },
    { "name": "kick",  "synth": { "wave": "kick", "seconds": 0.3 } },
    { "name": "snare", "synth": { "preset": "snare.tight" } },
    { "name": "flute", "file": "samples/flute.wav", "loop": "cycle" }
  ],
  "patterns": [{ "rows": 32, "channels": [
    { "0": { "note": "C-5", "instrument": 1, "vol": "v64" } },          // channel 0: row → event
    { "0": { "note": "A-3", "instrument": 0, "fx": "J37" }, "8": { "note": "^^" } }
  ] }],
  "order": [0]
}
```

An event has `note` (`C-5`, `F#4`; `==` note off, `^^` note cut), `instrument` (a sample's
index), `vol` (the volume column: `v00`–`v64`, `p00`–`p64` pan, slides `a`–`h`) and `fx` (an IT
effect, `A`–`Z` with two hex digits). `bpm` is the tempo, `ticks` the speed (ticks per row).

**Synth waves.** `sine|square|saw|triangle` (single-cycle, looped, C-5 = middle C),
`noise|kick` (one-shot percussion), `pluck` (a decaying pitched tone). Noise takes a repeatable
`seed`; cycle waves are centered to remove DC.

**Sound library.** `{ "synth": { "preset": "snare.tight" } }` uses one of 77 named, synthesized
presets (drums and hand percussion, basses, keys and plucked strings, guitars, winds, strings,
chords, pads, chip voices, effects), optionally overriding its parameters (`"seed": 9`). The
catalog, with each sound's range and the articulation it needs, is
[docs/sound-library.md](docs/sound-library.md); `node tools/sound-library.js --audition <preset>`
builds a short preview module. The presets' voice algorithms (`membrane`, `snare`, `hat`, `clap`,
`shaker`, `modal`, `fm`, `filterpluck`, `swell`, `additive`, `ensemble`, `pwm`, `chip`, `lfsr`,
`noiseloop`) are usable as waves directly; see the parameter tables in `tools/synth.js`.

**Sample files.** `"file"` names a WAV relative to the project root. `"loop": "cycle"` loops the
whole file as a single-cycle waveform and tunes it automatically; `{ "start", "end" }` sets loop
points. Raw PCM (`"samplerate"` and `"channels"`) works too. You are responsible for the license
of the samples you add.

**Sample volume.** A sample's `volume` is a default, replaced by a note's explicit `vNN`. Lower
event volumes or `mixvol` when balancing notes that already stamp their volume.

**Channel pan and volume.** `"channelpan": [16, 48, 48, 16]` sets each channel's initial pan (0
left, 32 centre, 64 right) and `"channelvol"` its channel volume (0–64), from channel 0 up;
`null` or a missing entry keeps the default. The MOD export ignores both.

**IT instruments.** A sample may carry IT instrument settings; the module is then written in
instrument mode with one instrument per sample, so pattern `instrument` numbers keep meaning
sample numbers:

```jsonc
{ "name": "pad", "synth": { "preset": "pad.warm" }, "instrument": {
  "volenv": { "points": [[0, 0], [24, 44], [30, 40], [54, 0]], "sustain": [2, 2] },
  "panenv": { "points": [[0, -16], [96, 16], [192, -16]], "loop": [0, 2] },
  "pitchenv": { "points": [[0, 32], [6, 0]] },
  "nna": "off", "dct": "off", "dca": "cut", "fadeout": 16 } }
```

Envelopes have 2–25 `[tick, value]` points (ticks rise from 0, at most 9999; volume 0–64, pan
and pitch −32..32, pitch in half semitones), with optional `loop` and `sustain` point ranges
and, for `pitchenv`, `filter: true`. `nna` is `cut|continue|off|fade`, `dct`
`off|note|sample|instrument`, `dca` `cut|off|fade`, `fadeout` 0–256 (1/1024 of the level a tick,
once a note off or the end of the volume envelope releases the note). A `continue` voice never
gets a note off: end it with a volume envelope that reaches 0. The lint simulates volume
envelopes, fadeout, note off, new note actions and duplicate checks, and reports pitch and filter
envelopes as not simulated ([docs/lint-instruments.md](docs/lint-instruments.md)). The MOD export
does not model instruments.

**Schemas.** [schema/song.schema.json](schema/song.schema.json) and
[schema/manifest.schema.json](schema/manifest.schema.json) describe the song format and the
adaptive manifest for editors and tools (a song may carry `"$schema"`; the compilers ignore it).
They are generated from the code and never refuse a song the validator accepts; the rules only
the validator checks are listed in [docs/schema.md](docs/schema.md).

## Checking the output

`node tools/render.js build/song.it` renders to `build/song.wav` through the same libopenmpt
build the player uses, and prints duration, peak, RMS and clipping stats (`--stats-only` skips
the WAV; `--solo 4,5,6` or `--mute 7` renders stems, channels zero-based as in the JSON).

`node tools/lint.js songs/song.json` validates the source and checks the written order timeline
for sustained notes, arpeggio clashes and density. `--json` emits a structured report;
`--strict` fails on warnings or incomplete simulation (`--allow-partial H,G` accepts effects you
checked in a render). Warnings need musical judgment. In sample mode, `==` does not stop an
ordinary loop: use `^^`, and shape the volume before a cut when needed. Audition the render and
the loop seams.

`node tools/analyze.js <module>` prints a module's structure and stats (tempo, channels, effect
usage, note ranges); `--pattern N` prints a tracker grid; `--dir <dir> --out file.json` sweeps
every module in a directory.

`render.js` also prints integrated loudness, the short-term maximum and true peak after ITU-R
BS.1770 / EBU R 128. `node tools/loudness.js build/a.it build/b.it c.wav` puts a set of cues in
one table, with each cue's distance from the set's median or from `--target <LUFS>`, and flags
the ones outside `--tolerance`. It measures and never changes a song:
[docs/loudness.md](docs/loudness.md).

`node tools/song-diff.js old.json new.json` says what changed musically between two versions of
a song: settings, samples, notes moved, repitched, added or removed per pattern and channel, the
order list, the adaptive block. Patterns and samples are matched by content first, so one
inserted pattern is reported as one, and it states what is untouched:
[docs/song-diff.md](docs/song-diff.md).

Agents cannot listen, so `node tools/listen.js review song.json` prepares what a person should
hear: short excerpts of what changed (before and after, level-matched), the loop seam, each
section and the transitions, on a static page. `record` appends the listener's verdicts to
`listening.jsonl` against the build they heard, and `status` says which songs are unheard or
changed since: [docs/listening.md](docs/listening.md).

## Adaptive music (CozyAdaptive)

A song can declare an `adaptive` block: intensity-ordered layers and named sections.

```jsonc
"adaptive": {
  "layers": [ { "name": "core",  "channels": [3, 4],    "above": 0 },
              { "name": "drums", "channels": [0, 1, 2], "above": 0.45 },
              { "name": "lead",  "channels": [6, 8],    "above": 0.8 } ],
  "sections": { "explore": [7, 8], "bridge": [9, 9], "combat": [11, 14] },   // order ranges
  "loop": "explore"
}
```

`json2it` then writes a `<name>.cozy.json` manifest next to the `.it`. A song without an
`adaptive` block is not built next to an existing `<name>.cozy.json`: `json2it` refuses rather
than leave a manifest beside the module that does not belong to it. The web runtime
[player/cozy-adaptive.js](player/cozy-adaptive.js) pairs the two:

```js
import { CozyAdaptive } from './player/cozy-adaptive.js';

const music = await CozyAdaptive.create('siege_engine.it', 'siege_engine.cozy.json');
music.setIntensity(0.7);                          // engine-level layer muting
music.transitionTo('combat', { via: 'bridge' });  // jump at the next pattern boundary
```

Sections loop themselves until a transition is requested. The audio worklet makes the change on
the exact frame where the playing pattern ends, so no row of another pattern plays first
([docs/adaptive-sections.md](docs/adaptive-sections.md)). A seek still resets the module's
channels, so audition transition attacks in context. `create()` rejects, rather than hanging, if
the worklet, manifest or module fails to load or times out (`{ timeout: 15000 }` by default);
call `music.dispose()` when finished to release the AudioContext.

The Godot runtime ([engines/godot/](engines/godot/)) offers the same two calls on top of the
godot-openmpt extension. It schedules from frame-polled positions, so its transitions are not
sample-accurate. There is no Unity wrapper yet.

The landing page ([index.html](index.html)) runs both demos live.

`node tools/adaptive-check.js songs/song.json` plays an adaptive song the way a game does: every
section at every intensity level, the longest wait for a section change, and transitions direct
and through bridges. It reports level, clipping and silence for each pass and the level change
and clicks at each seam, and it lists every path it did not check. A plain render never reaches
the sections a game jumps to: [docs/adaptive-check.md](docs/adaptive-check.md). With
`--runtime godot` it also reports what the frame-polled Godot wrapper cannot schedule reliably
(rows shorter than a frame, order ends it cannot see); those rules come from the wrapper's source
and were not run in Godot.

[examples/adaptive-starter/](examples/adaptive-starter/) is a small browser scene whose music
follows what the player does, with the cue's generator beside it: change a note or a layer
threshold, rebuild, and the scene plays the new music.

### Bridging two songs into one module

[tools/merge.js](tools/merge.js) merges two songs and a composed bridge into one adaptive
module: B's channels and instruments are remapped after A's, every pattern's row 0 is stamped
with tempo, speed and loudness (Txx/Axx/Vxx on control channels), and section names are
prefixed. The stamp is the state the source song itself has at that point of its order list, so
tempo slides, speed changes and global-volume slides carried across patterns survive the merge.
Where the source reaches one order entry in different states by different paths, `mergeSongs`
throws unless you pass `onStateConflict: 'first'` or `'omit'`. The bridge factory gets
`ctx.aEnd` and `ctx.bStart` to ramp between. `demos/siege_to_night.it` is built this way: Siege
Engine (E minor, 150 BPM) walks into Night Bus (A minor, 112 BPM) over an E pedal with a stepped
tempo ramp.

```js
music.transitionTo('nb:groove', { via: 'bridge' }); // cross songs, musically
```

## Back from the tracker: IT to JSON

`node tools/it2json.js build/song.it songs/song_edited.json` reads an Impulse Tracker module,
for example one a person edited in Schism Tracker or OpenMPT, and writes song JSON that
`json2it.js` compiles back to the same module. It refuses to overwrite its input, and prints
what it could not carry over.

- **Exact for json2it's own output.** A song that builds to IT comes back byte-identical through
  json → it → json → it, and so do the prebuilt `demos/*.it`. A module a tracker saved comes back
  with the same patterns, orders and sample data, not the same bytes. A `<name>.cozy.json`
  beside the module becomes the `adaptive` block.
- **Samples.** 8- and 16-bit, signed or unsigned, mono or stereo, IT214/IT215 compressed: all
  become raw 16-bit samples, written as float PCM in the JSON, with loops, sustain loops,
  ping-pong, C5 speed, default volume and the DOS filename. `--samples-dir dir` writes 32-bit
  float WAVs there instead and refers to them with `file`.
- **Patterns.** Every cell as the JSON event json2it writes: notes, `==`/`^^`, sample, volume
  column and effects `A`–`Z`. `+++` orders are skipped and `Bxx` targets renumbered; the song
  ends at the first `---`.
- **Instruments and channels.** Initial channel pan and volume become
  `channelpan`/`channelvol`. A module in instrument mode keeps its envelopes, NNA, duplicate
  check and action and fadeout in `samples[i].instrument`.
- **Reported, not silently dropped.** What the JSON cannot hold (instruments that share a
  sample, default pan, auto-vibrato, OpenMPT's extra effects and more) is listed.
- **Refused.** More than 255 samples or 254 patterns, rows outside 1..1024, channels past 64,
  and modules that would decode to more than 64 Mi sample frames.

A song with a generator (`songs/<name>.gen.js`) is regenerated from it: import to a new file
and port the edit into the generator, don't patch the JSON.

## ProTracker MOD export (Amiga)

`node tools/json2mod.js songs/song.json build/song.mod` writes a 4-channel ProTracker module
(M.K., 31 samples) for Paula and replayers such as ptplayer. The song must already be arranged
for 4 channels.

- **Samples.** Synthesized as for json2it, then resampled to signed 8-bit
  ([tools/mod-samples.js](tools/mod-samples.js)): a sample's highest note maps to at most A-3
  (period 127; the PAL hardware minimum is 123), and whole-sample loops are resynthesized so
  they stay seamless and in tune.
- **Ranged copies.** A single-cycle lead or bass is split into copies by note range
  ([tools/mod-copies.js](tools/mod-copies.js)). Each copy is retuned for its notes and keeps
  only the harmonics Paula can play without images below 16 kHz. Keep arpeggios within 8
  semitones (J37, J47, not J49).
- **Gate.** `node tools/mod-check.js build/song.mod` replays the MOD as ptplayer does and fails
  on held notes more than 3 cents off equal temperament, or loops imaging over -37 dB below
  16 kHz.
- **Patterns.** Converted by [tools/mod-patterns.js](tools/mod-patterns.js): patterns longer
  than 64 rows are split, jumps and breaks retargeted, IT effect memory resolved, and slides and
  vibrato converted to period units.
- **One effect per cell.** A MOD cell holds one effect, so the volume column and the effect
  column compete: the note volume wins on note rows (a note cut beats it), the effect elsewhere.
- **Report.** The exporter prints each sample's mapping and everything it dropped or
  approximated. Pans are always dropped: Paula channels are hard left/right.

## C64 SID songs

A song with a `sid` object and at most three channels compiles to a SID driver and its data
instead of an IT module ([sid/FORMAT.md](sid/FORMAT.md)):

```sh
node tools/json2sid.js songs/<song>.json build/<song>.sid --measure 60
node tools/json2sid.js songs/<song>.json build/<song>.sid --prg build/<song>.prg --org 0x8800   # for a game
node tools/json2sid.js songs/<song>.json build/<song>.sid --wav build/<song>.wav --seconds 60  # silent render
```

The driver plays wavetable instruments, pulse and filter sweeps, IT's `J F E G H A T B C`
effects, sections a game can start, and sound effects on voice 3. The player page opens `.sid`
files and SID songs. `tests/fixtures/sid_hedgerow_reel.json` is a complete SID song to start
from.

## Sharp X68000 songs

A song whose samples carry an `x68k` field (an FM patch for the Yamaha YM2151) exports to an HBO1
file, this project's stream format for the X68000 ([docs/x68k-export.md](docs/x68k-export.md)):

```sh
node tools/json2opm.js songs/<song>.json build/<song>.hbo
node tools/json2opm.js songs/<song>.json build/<song>.hbo --reserve 2                        # channels 7 and 8 stay the game's
node tools/json2opm.js songs/<song>.json build/<song>.hbo --wav build/<song>.wav --seconds 60   # silent render
```

Up to eight FM channels, with notes, volumes, hard pans and IT's `J H E F G Q A T B C` effects;
the report lists what was dropped (volume slides among it). The same JSON still builds as an IT
module, since each sample keeps its `synth` or `file`. `--wav` renders on the emulated chip the
X68000 page uses, with no compiler. `tests/fixtures/x68k_paper_kite.json` is a complete song to
start from. HBO1 is not MDX: it is read by the player core in `engines/x68k/`, and the X68000
backend of that player is not in this repository. An ADPCM drum voice exists and is experimental.

## MIDI export

`node tools/json2midi.js songs/song.json build/song.mid` writes a format 1 MIDI file for a DAW:
a track per instrument, the tempo map, a marker at every adaptive section, and a report of what
MIDI cannot carry.

## The tracker page and the jukebox

- `player/` is a browser tracker: pattern view with playhead, VU meters, oscilloscope,
  per-channel solo/mute, and an edit mode for `.json` songs (piano-roll keyboard with audition,
  instrument add/remove, in-browser compile, JSON and `.it` download). Edit on an Impulse
  Tracker module offers to convert it to a song first and lists what does not carry over; MOD,
  XM, S3M and SID modules play only. Space pauses and resumes.
  Keys: `z s x d c v g b h n j m` = C..B, `q 2 w 3 e …` = octave up, `a` = note off (`==`),
  `1` = note cut (`^^`), Delete = remove, arrows/PgUp/PgDn = cursor, `[ ]` = octave.
- `listen/` is the jukebox (`listen/jukebox.js`: playlist, transport, wave/bars/rings
  visualizers), embedded on the landing page too. It plays modules and `.sid` tunes; a SID track's
  `seconds` is where it moves on to the next.
- `player/cozy-score.js` (CozyScore) is for a soundtrack of separate modules: it cues the next
  module on the playing one's bar line and crossfades.
- `embed/` is a small player for one song in an iframe (`embed/?song=<url>`), and `cozy-share`
  (`tools/share.js`) writes a static share page for a song, with the tags X and others read, a
  waveform card and an oEmbed file, so a posted link can play the song. See
  [docs/share.md](docs/share.md).

`cozy-preview` (`tools/preview.js`) opens this tracker on your own project: run it in the
project directory (`cozy-preview songs/theme.json`) and open the URL it prints. It lists the
project's songs and modules, plays them, and saves an edited song back to its file (a song with a
generator is refused: edit the generator). It listens on 127.0.0.1 only, needs the per-run token
in that URL, and stops with Ctrl+C. See [docs/preview.md](docs/preview.md).

`mountTracker(container, { mode: 'hosted', … })` embeds the tracker in another page under an
admission policy for untrusted songs (`tools/hosted/`: size, time and work limits, synthesized
or content-addressed samples only). `node tools/hosted-build-cli.js <song.json>` runs the same
bounded build from the command line.

## Demos

`demos/` holds 62 prebuilt modules and six adaptive manifests, plus four C64 SID tunes with their song JSON, among them
the 53 tracks the landing page and the jukebox play. Each was written as song JSON by a model (for
those 53 the pages credit which one, and when) and compiled with `json2it` (`json2sid` for the SID
tunes). Their samples are synthesized,
plus CC0 AKWF single-cycle waveforms in six of them. Open any of them in the tracker: `player/?song=../demos/night_bus.it`.

`demos/x68k/` holds the 25 songs of a Sharp X68000 game's soundtrack as HBO1 files, the stream the
game's own player reads ([docs/x68k-export.md](docs/x68k-export.md)). The X68000 page (`x68k/`)
plays them on an emulated Yamaha YM2151; the tracker does not open them.

Four more folders hold game soundtracks as the modules themselves: `demos/heliobane-pc/` (25 `.it`),
`demos/heliobane-amiga/` (25 `.mod`), `demos/farstrand-pc/` (27 `.it`) and `demos/farstrand-amiga/`
(6 `.mod`). The Soundtracks pages (`soundtracks/`, on the site
<https://tracker.coze.org/soundtracks/>) play them in the jukebox. All of their samples are
synthesized.

## Layout

- `songs/` — song sources (`demo.json`, the Lantern Walk example and its generator) and
  `lib.js`, helpers for generator scripts
- `tools/` — `json2it.js` (compiler), `it2json.js` (IT back to JSON), `json2mod.js` and
  `mod-check.js` (Amiga), `json2sid.js` (C64), `json2opm.js` (X68000, with `opm-compile.js` and
  `opm-run.js`), `json2midi.js`, `lint.js`, `render.js`,
  `analyze.js`, `loudness.js`, `song-diff.js`, `listen.js`, `adaptive-check.js`, `merge.js`, `schema.js`,
  `mcp-server.js` (the MCP server, with `mcp-core.js` and the other `mcp-*.js`),
  `synth.js` + `synth-presets.js` + `sound-library.js` (the sound
  library), `hosted/` (bounded builds), `serve.py` (dev server)
- `schema/` — JSON Schemas for songs and adaptive manifests
- `examples/` — the adaptive starter: a playable scene with its cue's source
- `sid/` — the C64 SID driver (6502) and its format
- `player/` — the browser tracker, the adaptive and score runtimes, vendored chiptune3 +
  libopenmpt, and the cRSID and ymfm YM2151 builds
- `listen/` — the jukebox
- `x68k/` — the X68000 page: a Sharp X68000 soundtrack (HBO1 songs in `demos/x68k/`) played on an
  emulated YM2151, built from `engines/x68k/hbo.c` and `vendor/ymfm/` by `tools/build-hbo-wasm.sh`
- `soundtracks/` — the Soundtracks pages: an index and a jukebox page for each game version, with their
  playlists in `tracks.js`
- `embed/` and `s/`: the embed player, and the share pages of the jukebox's tracks
- `engines/godot/` — CozyAdaptive for Godot 4
- `engines/x68k/` — the HBO1 player core for the Sharp X68000 (the X68000 page and `json2opm --wav` run it)
- `demos/` — prebuilt modules and manifests, and the game soundtracks in folders of their own
- `docs/` — [composing.md](docs/composing.md) (the starter composing guide),
  [adaptive-sections.md](docs/adaptive-sections.md) (how exact section changes work),
  [sound-library.md](docs/sound-library.md) (the preset catalog),
  [adaptive-check.md](docs/adaptive-check.md) (checking an adaptive song),
  [schema.md](docs/schema.md) (the schemas), [loudness.md](docs/loudness.md),
  [song-diff.md](docs/song-diff.md), [listening.md](docs/listening.md),
  [lint-instruments.md](docs/lint-instruments.md), [mcp.md](docs/mcp.md), [share.md](docs/share.md),
  [x68k-export.md](docs/x68k-export.md) (the X68000 exporter and the HBO1 format)
- `vendor/` — itwriter and the cRSID source
- `tests/` — `npm test` (Node's test runner; nothing is played aloud)
- `build/` — generated files (not in git)

## License

- The project is [MIT](LICENSE), copyright Gand (Arda Karaduman, Tokyo, Japan).
- The files that end up inside your games and exports are [MIT-0](LICENSE-MIT-0), no
  attribution required: `sid/driver.s`, `sid/voice.s`, `player/cozy-adaptive.js`,
  `player/adaptive-sections.js` and `engines/godot/`.
- Vendored components keep their licenses: itwriter (MIT), chiptune3 (MIT), libopenmpt
  (BSD-3-Clause), cRSID. If you ship the web runtime, libopenmpt's and chiptune3's notices go
  with it. See [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
- The modules you compose and build with these tools are yours.
- The Cozy names and logos are not licensed under MIT.
