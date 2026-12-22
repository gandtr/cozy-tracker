# cozy-tracker: notes for coding agents

You are working in a repository that keeps its soundtrack as code. Songs are JSON; the tools in
`tools/` compile, check and render them. This file is the working contract: the format, the
commands, and what to report. Run everything from the repository root.

Before composing a new song, read [docs/composing.md](docs/composing.md) (planning, harmony,
register, mix and the build loop). When choosing synth presets, read
[docs/sound-library.md](docs/sound-library.md) for each one's range and articulation.

## Rules

- A song with a generator (`songs/<name>.gen.js`) is authored there. Edit the generator, run it
  to regenerate `songs/<name>.json`, and commit both. Never hand-patch generated JSON alone.
- A song without a generator is authored in its JSON.
- `build/` is generated and not in git. `demos/` holds prebuilt modules: a source change does
  not update them; rebuild one deliberately when asked.
- Do not edit `vendor/` or `player/vendor/`.
- Nothing here plays audio aloud. If you did not listen to a render, say so: lint results and
  levels do not establish musical quality.

## Commands

```sh
npm test                                         # the regression tests
node tools/json2it.js songs/<name>.json          # → build/<name>.it (+ build/<name>.cozy.json)
node tools/json2it.js songs/<name>.json out.it   # explicit output path
node tools/lint.js songs/<name>.json             # source checks; --strict fails on warnings, --json for a report
node tools/render.js build/<name>.it --stats-only            # duration, peak, RMS, clipping
node tools/render.js build/<name>.it out.wav --solo 0,3      # stems: zero-based channels
node tools/analyze.js build/<name>.it --pattern 0            # a decoded pattern grid
node tools/it2json.js build/<name>.it songs/<name>_edited.json   # a tracker edit back to JSON
node tools/json2mod.js songs/<name>.json build/<name>.mod && node tools/mod-check.js build/<name>.mod   # Amiga, 4 channels
node tools/json2sid.js songs/<name>.json build/<name>.sid --measure 60   # C64, a song with a `sid` object
node tools/json2opm.js songs/<name>.json build/<name>.hbo --wav build/<name>.wav   # Sharp X68000, samples with an `x68k` field
node tools/json2midi.js songs/<name>.json build/<name>.mid   # MIDI for a DAW
node tools/adaptive-check.js songs/<name>.json   # an adaptive song: every section and level, waits, transitions
node tools/loudness.js build/a.it build/b.it     # loudness (LUFS) and true peak of a set of cues, side by side
node tools/song-diff.js old.json new.json        # what changed musically between two versions of a song
node tools/listen.js status songs/<name>.json    # has a person heard this build? (review / record are for people)
node tools/sound-library.js --audition <preset>  # → build/audition/<preset>.it
node tools/mcp-server.js --root .                # these tools for an AI assistant over MCP (docs/mcp.md)
claude plugin validate .                         # the repository as a plugin: .claude-plugin/, skills/ (docs/plugin.md)
node tools/pack-plugin.js openai                 # the skills-only ZIP for OpenAI's plugin directory (docs/plugin-submission.md)
python3 tools/serve.py 8123                      # local pages: /, /listen/, /player/
node tools/preview.js songs/<name>.json          # the tracker on a project, to listen, edit and save (docs/preview.md)
```

A tool exits non-zero, with a message, on arguments it does not take. The converters refuse to
write over their input.

## Song format

```jsonc
{
  "title": "example",            // up to 25 characters in the module
  "message": "free text",        // optional
  "bpm": 125,                    // tempo, 32..255
  "ticks": 6,                    // speed: ticks per row. A row lasts ticks × 2.5 / bpm seconds
  "mixvol": 64,                  // optional mix volume, 0..128
  "samples": [ /* see below */ ],
  "channelnames": { "0": "kick", "1": "bass" },      // optional
  "channelpan": [16, 48, 48, 16],                   // optional, 0 left .. 64 right
  "patterns": [ { "rows": 64, "channels": [ { "0": { "note": "C-5", "instrument": 0, "vol": "v48" } } ] } ],
  "order": [0, 1, 1, 2]          // pattern indexes, in playing order
}
```

- A pattern's `channels` is a list; each channel maps a row number to an event.
- An event may have `note`, `instrument`, `vol`, `fx`; any subset.
  - `note`: `C-5`, `F#4` (C-5 is middle C for the synth waves), `==` note off, `^^` note cut.
  - `instrument`: index into `samples`.
  - `vol`: the volume column. `v00`–`v64` volume, `p00`–`p64` pan, `a`–`h` slides.
  - `fx`: an Impulse Tracker effect, a letter and two hex digits (`J37` arpeggio, `D04` volume
    slide, `Bxx` jump to order, `Cxx` break to row, `Axx` speed, `Txx` tempo, `SBx` pattern
    loop). Effect memory and timing follow Impulse Tracker.
- Samples, one of:
  - `{ "name": "bass", "synth": { "wave": "square", "pulse": 0.25, "volume": 42 } }` — waves
    `sine|square|saw|triangle` (looped single cycles), `noise|kick` (one-shots), `pluck`.
  - `{ "name": "snare", "synth": { "preset": "snare.tight" } }` — a preset from
    `docs/sound-library.md`, which lists each one's range and the articulation it needs.
    Overrides go beside `preset` (`"seed": 9`).
  - `{ "name": "flute", "file": "samples/flute.wav", "loop": "cycle" }` — a WAV relative to the
    repository root. Only use files that are in the repository.
  - Optional per sample: `volume` (0–64 default), `loop` / `susloop` (`{ "start", "end" }`),
    `detune` (cents), `c5speed`, and `instrument` (IT envelopes; see README "IT instruments").
- Looped samples sound until they are stopped. In sample mode `==` does not stop an ordinary
  loop: end notes with `^^`, and lower the volume first when a hard cut would click.
- A note's `vNN` replaces the sample's default `volume`.

`node tools/lint.js` runs the validator first and reports format errors by path. Fix those before
anything else.

## Generators

`songs/lantern_walk.gen.js` is the worked example. A generator imports helpers from
`songs/lib.js` and ends with `writeSong(import.meta.url, song)`, which writes the JSON beside it.

- `nn('A-2')` / `ns(n)`: note name to semitone number and back; `up(note, semitones)`.
- `mel(events, { inst, semi, scale, rows })`: a channel from `[row, note, vol?, fx?]` tuples.
- `echo(events, { delay, scale, … })` and `echoChannel(channel, { delay, scale, … })`: a delayed,
  quieter copy of a line for another channel, cut at the pattern's end.
- `merge(...channels)`: overlay event maps for one channel (later wins per row).

Run it with `node songs/<name>.gen.js`.

## Adaptive songs

Add an `adaptive` block and `json2it` writes `<name>.cozy.json` next to the module:

```jsonc
"adaptive": {
  "layers":   [ { "name": "core", "channels": [3, 4], "above": 0 },
                { "name": "lead", "channels": [6],    "above": 0.8 } ],
  "sections": { "explore": [0, 3], "bridge": [4, 4], "combat": [5, 8] },
  "loop": "explore"
}
```

- `layers`: `channels` are zero-based; a layer sounds when the game's intensity is at or above
  `above` (0..1). Give each instrument that should drop in and out its own channel.
- `sections`: `[first, last]` positions in `order`. A section loops until the game asks for
  another. End a section's last pattern cleanly: cut or fade what should not ring into the
  next section, and start each section's first row with a note or a cut on the channels that
  matter. `json2it` prints a note for each section that does not.
- `loop`: the section a runtime starts in.
- A song without an `adaptive` block does not build next to an existing `<name>.cozy.json`:
  `json2it` refuses rather than leave a manifest that does not belong to the module. Delete or
  move the old manifest, or build to another path.
- `tools/merge.js` (`mergeSongs`) joins two songs and a bridge into one adaptive module.

Runtime calls, for reference: `CozyAdaptive.create(it, manifest)`, `setIntensity(0..1)`,
`transitionTo(section, { via })` in `player/cozy-adaptive.js`; `create`, `set_intensity`,
`transition_to` in `engines/godot/cozy_adaptive.gd`.

Check an adaptive song with `node tools/adaptive-check.js songs/<name>.json`
([docs/adaptive-check.md](docs/adaptive-check.md)): a plain render never plays the sections a
game jumps to. `examples/adaptive-starter/` is a complete adaptive song with its generator and a
page that drives it. The format is also described by `schema/song.schema.json`
([docs/schema.md](docs/schema.md)).

## Other targets

- **Amiga MOD**: arrange for exactly 4 channels, keep arpeggios within 8 semitones, then
  `json2mod` and `mod-check`. Read the exporter's report: it lists everything dropped or
  approximated.
- **C64 SID**: a `sid` object, at most 3 channels, SID instruments instead of samples. The
  format is `sid/FORMAT.md`; `tests/fixtures/sid_hedgerow_reel.json` is a complete song.
- **Sharp X68000**: every sample the song plays gets an `x68k` field with a YM2151 patch
  (`"x68k": { "opm": "pulse-lead" }` or a patch object); at most 8 FM channels, or 8 minus
  `--reserve`. The format is `docs/x68k-export.md`; `tests/fixtures/x68k_paper_kite.json` is a
  complete song. Volume slides and `S` effects are dropped: read the report. `--wav` renders on an
  emulated chip, which is not listening, and nothing here runs on a real X68000.
- **MIDI**: `json2midi` prints what MIDI could not carry.

## Verifying a change

1. `node tools/lint.js songs/<name>.json` — no errors; read every warning.
2. `node tools/json2it.js songs/<name>.json` — it builds.
3. `node tools/render.js build/<name>.it --stats-only` — the length is what you intended, the
   peak is below 1.0 with no clipped samples, and the RMS is not near silence.
4. `node tools/analyze.js build/<name>.it --pattern N` when you need to see what was written.
5. `npm test` if you changed anything under `tools/`, `player/`, `sid/` or `songs/lib.js`.
6. When you revised an existing song, `node tools/song-diff.js old.json new.json`: confirm that
   only what you meant to change is reported.
7. `node tools/listen.js status songs/<name>.json` says whether a person has heard the build you
   are handing over. `node tools/listen.js review ...` prepares excerpts for them. Never write a
   verdict into `listening.jsonl` yourself: only someone who listened records one
   ([docs/listening.md](docs/listening.md)).

Report what you ran, what it printed, and whether anyone listened.
