---
name: cozy-tracker
description: Compose, revise and check game music written as cozy-tracker song JSON. Use when the user asks for a song, a soundtrack cue, chiptune or tracker music, adaptive music with layers and sections, or an Impulse Tracker (.it), ProTracker (.mod), C64 SID or MIDI file; when they want to change an existing cozy-tracker song (song JSON or a songs/*.gen.js generator); or when they ask whether a song builds, how loud it is, whether its adaptive sections work, or whether anyone has listened to it. Works with the cozy-tracker MCP tools, with its command-line tools in a shell, or with neither.
---

# Composing and checking songs with cozy-tracker

A cozy-tracker song is a JSON file: tempo, samples (mostly synthesized presets), patterns of
note events and an order list. The cozy-tracker tools validate, lint, build, render and measure
songs on the user's computer. This skill is the working loop. The format and the craft are in the
guides named below: read them instead of guessing.

Explicit instructions from the user come first. Where they conflict with this skill, follow the
user and say which step you left out.

## First: which mode you are in

Decide once, at the start, and tell the user which mode you are working in.

**Mode A: tools connected.** The cozy-tracker MCP tools are available: `validate_song`,
`read_song`, `lint_song`, `save_song`, `build_song`, `render_song`, `render_wav`,
`analyze_module`, `check_adaptive`, `diff_songs`, `compare_loudness`, `list_presets`,
`describe_preset`, `listening_status` and `import_module`, and in a client that shows app panels
also `open_player`. Some clients add a prefix, such as
`mcp__plugin_cozy-tracker_cozy-tracker__validate_song`: match a tool by the part after the last
`__`. Every path a tool takes is relative to the project directory; absolute paths and paths that
lead out of it are refused.

**Mode B: no tools, but a shell where cozy-tracker runs.** You can run commands, `node --version`
prints 24 or later, and one of these is true:

- This skill sits in a cozy-tracker checkout or plugin folder: the folder two levels above this
  file (`../../` from `SKILL.md`) holds `tools/json2it.js`. Call it the plugin folder, and run its
  tools as `node <plugin folder>/tools/<file>.js` from the user's project directory.
- The project has the package installed: `node_modules/.bin/cozy-lint` and the other `cozy-*`
  commands exist. Run them from the project directory.
- The `cozy-*` commands are on the `PATH` (`cozy-lint` runs).

Check before you rely on one. Do not install, download or clone anything yourself. If no route
works, tell the user how to get the tools (the setup page,
https://github.com/gandtr/cozy-tracker/blob/main/docs/plugin.md: a clone of the repository with
Node 24, or `npm install github:gandtr/cozy-tracker` in their project) and carry on in mode C.

**Mode C: neither.** No tools and no shell, for example in a chat on the web or on a phone. You
write the song as JSON yourself, check it by hand, and hand it to the user to open in the browser
tracker. Nothing is validated, built or measured by a tool in this mode.

## The guides, in each mode

| Guide | Mode A: resource | Mode B: in the plugin folder | Mode C: beside this skill |
|---|---|---|---|
| Song format (events, samples, presets, generators, adaptive blocks, other targets) | `cozy://guide/format` | `AGENTS.md`, from "Song format" to "Other targets" | `references/format.md` |
| Composing (planning, harmony, register, mix, MOD discipline, the loop) | `cozy://docs/composing` | `docs/composing.md` | `references/composing.md` |
| Sound library (each preset's range and articulation) | `cozy://docs/sound-library` | `docs/sound-library.md` | `references/sound-library.md` |
| Adaptive check (what it renders and how to read it) | `cozy://docs/adaptive-check` | `docs/adaptive-check.md` | `references/adaptive-check.md` |
| Song JSON Schema | `cozy://schema/song` | `schema/song.schema.json` | `references/song.schema.json` |
| Worked example: song and generator | `cozy://examples/lantern-walk/song`, `cozy://examples/lantern-walk/generator` | `songs/lantern_walk.json`, `songs/lantern_walk.gen.js` | `references/lantern_walk.json`, `references/lantern_walk.gen.js` |
| Generator helpers | `cozy://examples/lib` | `songs/lib.js` | `references/lib.js` |
| Adaptive starter: song and generator | `cozy://examples/adaptive-starter/song`, `cozy://examples/adaptive-starter/generator` | `examples/adaptive-starter/song.json`, `examples/adaptive-starter/song.gen.js` | `references/adaptive-starter.json`, `references/adaptive-starter.gen.js` |

In mode A, if the client cannot read resources, read the plugin folder's files when you can. With
the package installed, the plugin folder is `node_modules/cozy-tracker/`. In mode C, `references/`
is the folder next to this `SKILL.md`; if it is missing, say that you are working from memory of
the format and are even less sure of the result.

In mode A the server also offers two prompts, `compose_song` and `revise_song`, that bundle the
guides and this loop.

## Before writing notes

1. Read the format guide.
2. Before composing a new song, read the composing guide. Choose presets from the sound library
   (in mode A, `list_presets` and `describe_preset` give the same facts) and keep each one in its
   range.
3. Look at the worked example, and at the adaptive starter for an adaptive song.

## Write the song

- Plan first, as the composing guide says: key and scale, tempo and grid (a row lasts
  ticks × 2.5 / bpm seconds), length, form, and what each channel plays. Write the plan down: a
  comment at the top of a generator, or in your reply in mode C.
- **As a generator** (`songs/<name>.gen.js`, which the composing guide prefers when the user can
  run Node 24; modes A and B): it imports helpers from `songs/lib.js` and ends with
  `writeSong(import.meta.url, song)`, which writes `songs/<name>.json` beside it. The helpers must
  be importable from the generator: a copy of `lib.js` beside it, or the installed package
  (`cozy-tracker/songs/lib.js`). If the project has neither, copy the helpers into it as
  `songs/lib.js` first (the "Generator helpers" row of the table above; the file needs only
  Node), or write a generator that imports nothing. Run it with `node songs/<name>.gen.js`. A
  song with a generator is edited in the generator, never by hand-patching its JSON; keep both.
- **Any script that writes a song is that song's generator.** It belongs in the project as
  `songs/<name>.gen.js`, beside the JSON it writes. Never leave it in a temporary or scratch
  folder: the JSON would outlive its source, and the next revision would have to patch the JSON
  by hand. If you wrote one elsewhere, move it into the project and run it from there before you
  report.
- **As JSON**: write the file with your own file tools, or in mode A with `save_song`, which
  validates first and refuses an invalid song, an existing file without `overwrite: true`, and a
  song that has a generator beside it. In mode C the JSON goes in your reply.
- To revise a song, read it first (`read_song` or your file tools) and keep a copy of the old
  version for the diff. In mode C, ask the user to paste or attach the song if you do not have it.
- A module edited in a tracker comes back as JSON with `import_module` (mode A) or `cozy-it2json
  <in.it> <out.json>` (mode B).

## Check it, in this order (modes A and B)

| Step | Mode A tool | Mode B command |
|---|---|---|
| Format errors by path; fix every one first | `validate_song` | `cozy-lint <song.json>` (it validates first) |
| Read every warning: clashes, too many voices, echo overlaps, effects not simulated | `lint_song` | `cozy-lint <song.json>` (`--strict` fails on warnings, `--json` for a report) |
| Build | `build_song` (`format`: `it`, `mod`, `sid` or `midi`) | `cozy-json2it`, `cozy-json2mod` then `cozy-mod-check <file.mod>`, `cozy-json2sid`, `cozy-json2midi`, each `<song.json> [out]` |
| Render and measure | `render_song` (`solo`, `mute`); `render_wav` writes the WAV | `cozy-render <the module this build wrote> --stats-only` (`--solo 0,3`, `--mute 2`; give a WAV path to write one) |
| See what was written | `analyze_module` with `pattern` | `cozy-analyze <the module this build wrote> --pattern N` |
| An adaptive song | `check_adaptive` (`max_wait`, `via`) | `cozy-adaptive-check <song.json>` (`--max-wait <s>`, `--via <section>`) |
| After a revision | `diff_songs` | `cozy-diff old.json new.json` |
| Cues that play in one game | `compare_loudness` | `cozy-loudness a.it b.it` (`--target <LUFS>`) |
| Has a person heard it | `listening_status` | `cozy-listen status <song.json>` |

In mode B the command names are those of an installed package. From the plugin folder the same
tools are `node <plugin folder>/tools/<file>.js`: `lint.js`, `json2it.js`, `json2mod.js`,
`mod-check.js`, `json2sid.js`, `json2midi.js`, `render.js`, `analyze.js`, `adaptive-check.js`,
`song-diff.js`, `loudness.js`, `listen.js` and `it2json.js`. Outputs default to `build/` under the
directory you run them in.

In mode B, render and analyze the file the build step just wrote, by the path the converter
printed: `build/<name>.it` after `cozy-json2it`, `build/<name>.mod` after `cozy-json2mod`. Never
measure a module left over from an earlier build: it is not this song. `cozy-render` does not
read MIDI files. To measure a song you exported as MIDI, also build its `.it` from the same JSON
and render that, and say that the numbers are the module's, not the MIDI file's.

What to look for:

- The build: read the converter's report. For MOD, exactly 4 channels; the report lists what was
  dropped or approximated, and a module that fails mod-check is not to be reported as built. For
  MIDI, read what MIDI could not carry.
- The render: the length is what you planned, the peak is below 1.0 (about -3 to -1 dBFS) with
  zero clipped samples, and the RMS is not near silence. Render single voices to check a part.
- An adaptive song: a plain render never plays the sections a game jumps to. The adaptive check
  renders every section at every intensity level, times the wait for a section change, and renders
  the loop seams and the transitions. Read the structure findings too: orders in no section,
  sections no transition reached, first rows that leave a channel sounding.
- After a revision, confirm that the diff reports only what you meant to change.

**SID songs** (a song with a `sid` object) are not rendered by `render_song` or `cozy-render`:
libopenmpt does not play SID, and both refuse it. Check a SID song with validation, the lint and
the SID build's report (its size and frames per row). In mode B, `cozy-json2sid <song.json>
[out.sid] --measure 60` also reports the play routine's CPU cost per frame, and
`--wav build/<name>.wav --seconds 60` renders it in a SID emulator to a WAV file that
`cozy-loudness` can measure. Through the MCP tools a SID song is not rendered at all: say so.

## Mode C: no tools

1. Write the whole song as JSON from `references/format.md`, the composing guide and the
   examples. Use only `synth` samples (waves or presets): a `file` sample needs a WAV that the
   browser page cannot fetch from the user's computer. Keep it small enough to check by eye.
2. Check it by hand against the format rules:
   - `bpm` 32..255, `ticks` 1..255, `mixvol` 0..128; `samples` 1..255, `patterns` 1..254, `order`
     at least one entry, every order entry an index into `patterns`.
   - Each sample has exactly one of `synth` or `file`; a preset name is one the sound library
     lists; `volume` 0..64.
   - Each pattern has `rows` 1..1024 and 1..64 channels; every row key is a whole number below
     `rows`.
   - Notes are like `C-5` or `F#4`, or `==` (off) or `^^` (cut); `instrument` is an index into
     `samples`; `vol` is `v00`..`v64`, `p00`..`p64` or a slide `a0`..`h9`; `fx` is a capital
     letter and two hex digits.
   - An `adaptive` block names existing channels and order positions, as the format guide says.
   - A SID song follows "Other targets" in the format guide: a `sid` object, at most 3 channels
     and SID instruments instead of samples.
   - The JSON parses: no comments and no trailing commas.
3. Give the user the song: as a file named `<name>.json` when the client can attach one,
   otherwise as one complete code block to save as `<name>.json`. Never split it across blocks.
4. Tell them to open https://tracker.coze.org/player/ and load the file there with the file
   chooser, or by dropping it on the page. That page, in their browser:
   - compiles the song and refuses one that the format validator rejects, showing the errors (the
     same validation the command-line build runs; a SID song goes through the SID compiler);
   - plays it, steps through its patterns and orders, mutes tracks, and edits cells, patterns,
     the order list, tracks and tempo;
   - downloads the song as JSON (⬇ json) and as an Impulse Tracker module (⬇ .it), and a SID song
     as a `.sid` or `.prg` file.

   It does not lint, export MOD or MIDI, measure levels or loudness, or check adaptive sections:
   it plays the order list straight through, so layers and sections are not exercised.
5. Say plainly, every time in this mode: nothing was validated, linted, built, rendered or
   measured by a tool. The checks were by hand, and the page is the first place the song meets
   the validator. If it reports errors, ask the user to paste them, and fix the song.
6. For the full checks, point to the setup page named under mode B.

## Nobody listened

Nothing in this skill plays audio aloud, and you cannot hear. Lint results, levels, loudness and
the adaptive check measure renders; they do not establish that the music is good. Do not describe
a song as sounding good, balanced or memorable on their strength. In mode C there are not even
measurements.

Only a person who listened records a verdict, with `cozy-listen record` (docs/listening.md in the
cozy-tracker repository). Never write a verdict into `listening.jsonl` yourself, and never present
a measurement as a listening result. When the user should listen, say what to listen for: the
loop seam, the transitions, the change you made. In mode B, `cozy-listen review <song.json>`
prepares short excerpts for them; the MCP server does not offer it.

## Let the user hear it

In mode A, where the client shows panels in the conversation (the `open_player` tool is there),
the player panel is the first choice: call `open_player` on the song when the user wants to hear,
see or edit it, and after a build when they asked to listen. The panel plays the song for the
user, with mute and solo, the order list and the patterns; for a song JSON without a generator
beside it, the user can edit cells and save the song back to its file. A song saved from the panel
changed on disk: read it again before you revise it.

Otherwise, in modes A and B, after a song builds, offer the preview: a local page with the browser
tracker where the user can play the song, step through its patterns and orders, mute tracks, edit
cells and save the song back to its file. Start it only when the user wants it, and only with a
shell:

- From the project directory, in the background: `node <plugin folder>/tools/preview.js
  <song.json or module>`, or `cozy-preview <song>` with the package installed.
- It prints one line with a URL that carries a one-time token. Give the user that URL. It listens
  on 127.0.0.1 only and sends nothing anywhere. Stop the process you started when the user is done.
- A song saved from the page changed on disk: read it again before you revise it. A song with a
  generator is not saved over; the page says to edit the generator.

Without a panel or a shell, and in mode C, the page at https://tracker.coze.org/player/ plays a
song file the user opens there. Either way, say plainly that you still have not heard anything:
the panel and the page let the user listen, not you.

## What to report

- The mode you worked in.
- What you wrote or changed, and where: the song, its generator, the built files.
- Modes A and B: the checks you ran and what they printed: validation, every lint warning and what
  you did about it, the build's report, the render's duration, peak, RMS and clipping (for a SID
  song, that it was not rendered, or the WAV you rendered in mode B), the adaptive check's
  findings, the diff after a revision, and anything a tool reported as not checked, not measured
  or truncated.
- Mode C: that nothing was checked by a tool, what you checked by hand, and how to open the song
  in the browser tracker.
- Whether anyone has listened, as `listening_status` or `cozy-listen status` reports it. For a new
  or changed build, say that nobody has.
