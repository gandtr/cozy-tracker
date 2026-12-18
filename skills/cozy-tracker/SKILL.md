---
name: cozy-tracker
description: Compose, revise and check game music with the cozy-tracker tools. Use when the user asks for a song, a soundtrack cue, chiptune or tracker music, adaptive music with layers and sections, or an Impulse Tracker (.it), ProTracker (.mod), C64 SID or MIDI file; when they want to change an existing cozy-tracker song (song JSON or a songs/*.gen.js generator); or when they ask whether a song builds, how loud it is, whether its adaptive sections work, or whether anyone has listened to it.
---

# Composing and checking songs with cozy-tracker

A cozy-tracker song is a JSON file. The plugin's MCP server (`cozy-tracker`) validates, lints,
builds, renders and measures songs, and reads and writes only inside the user's project
directory. This skill is the working loop. The format and the craft are in the guides the server
serves: read them instead of guessing.

## Tool names

The server's tools are `validate_song`, `read_song`, `lint_song`, `save_song`, `build_song`,
`render_song`, `render_wav`, `analyze_module`, `check_adaptive`, `diff_songs`,
`compare_loudness`, `list_presets`, `describe_preset`, `listening_status` and `import_module`.
Clients add a prefix: in Claude Code they appear as
`mcp__plugin_cozy-tracker_cozy-tracker__<tool>` (for example
`mcp__plugin_cozy-tracker_cozy-tracker__validate_song`). Match a tool by the part after the last
`__`. If none of them is available, the server is not connected: say so and point the user to
the setup page, docs/plugin.md in the cozy-tracker repository, rather than working without the
checks.

Every path a tool takes is relative to the project directory. Absolute paths and paths that lead
out of it are refused.

## Before writing notes

1. Read the format: the resource `cozy://guide/format` (the song format, events, samples,
   generators, adaptive blocks). The JSON Schema is `cozy://schema/song`.
2. Before composing a new song, read `cozy://docs/composing` (planning, harmony, register,
   melody, mix balance, MOD discipline, the build loop). Choose presets with `list_presets` and
   `describe_preset`, or read `cozy://docs/sound-library`, for each preset's range and
   articulation.
3. The worked example is `cozy://examples/lantern-walk/song` with its generator
   `cozy://examples/lantern-walk/generator`; the adaptive starter is
   `cozy://examples/adaptive-starter/song` and `cozy://examples/adaptive-starter/generator`.

If the client cannot read resources, the same text is in the plugin's folder: `AGENTS.md`,
`docs/composing.md`, `docs/sound-library.md`, `docs/adaptive-check.md`,
`songs/lantern_walk.gen.js` and `examples/adaptive-starter/`.

The server also offers two prompts, `compose_song` and `revise_song`, that bundle the guides and
this loop.

## Write the song

- Plan first, as the composing guide says: key and scale, tempo and grid, length, form, and what
  each channel plays. Write the plan down (a comment at the top of a generator).
- **As a generator** (`songs/<name>.gen.js`, which the composing guide prefers, when the user can
  run Node 24): it imports helpers from `songs/lib.js` (resource `cozy://examples/lib`) and ends
  with `writeSong(import.meta.url, song)`, which writes `songs/<name>.json` beside it. The helpers
  must be importable from the generator: a copy of `lib.js` beside it, or the installed package
  (`cozy-tracker/songs/lib.js`). Run it with `node songs/<name>.gen.js`. A song with a generator
  is edited in the generator, never by hand-patching its JSON; keep both.
- **As JSON**: write the file with your own file tools, or with `save_song`, which validates first
  and refuses an invalid song, an existing file without `overwrite: true`, and a song that has a
  generator beside it.
- To revise a song, read it first (`read_song` or your file tools) and keep a copy of the old
  version for `diff_songs`.
- A module edited in a tracker comes back as JSON with `import_module`.

## Check it, in this order

1. `validate_song`: format errors by path. Fix every one before anything else.
2. `lint_song`: read every warning (held-note and arpeggio clashes, too many voices at once, echo
   overlaps, effects it could not simulate). Fix each one, or say why it stands.
3. `build_song`: `it` by default (an adaptive song also gets its `.cozy.json` manifest); `mod`
   for Amiga (exactly 4 channels; read the exporter's report of what it dropped or approximated);
   `sid` for a song with a `sid` object; `midi` for a DAW (read what MIDI could not carry).
4. `render_song`: the length is what you planned, the peak is below 1.0 (about -3 to -1 dBFS)
   with zero clipped samples, and the RMS is not near silence. `solo` and `mute` render single
   voices to check a part. `render_wav` writes the same render as a WAV file when the user wants
   one.
5. `analyze_module` with `pattern` when you need to see what was written.
6. An adaptive song: `check_adaptive`. A plain render never plays the sections a game jumps to.
   It renders every section at every intensity level, times the wait for a section change
   (`max_wait` fails a longer one), and renders the loop seams and the transitions (`via` for a
   bridge). Read the structure findings too: orders in no section, sections no transition
   reached, first rows that leave a channel sounding.
7. After a revision: `diff_songs` with the old and the new version. Confirm that only what you
   meant to change is reported.
8. A set of cues that play in one game: `compare_loudness`, against their median or a `target`.
9. `listening_status`: whether a person has heard each song's current build.

## Nobody listened

Nothing in this plugin plays audio aloud, and you cannot hear. Lint results, levels, loudness and
the adaptive check measure renders; they do not establish that the music is good. Do not describe
a song as sounding good, balanced or memorable on their strength.

Only a person who listened records a verdict, with `cozy-listen record` (docs/listening.md in the
cozy-tracker repository). Never write a verdict into `listening.jsonl` yourself, and never present
a measurement as a listening result. When the user should listen, say what to listen for: the
loop seam, the transitions, the change you made. With a shell and a cozy-tracker checkout,
`node tools/listen.js review` prepares short excerpts for them; the server does not offer it.

## Let the user hear it

After a song builds, offer the preview: a local page with the browser tracker where the user can
play the song, step through its patterns and orders, mute tracks, edit cells and save the song
back to its file. Start it only when the user wants it:

- With a shell, from the project directory, in the background:
  `node "${CLAUDE_PLUGIN_ROOT}/tools/preview.js" <song.json or module>` (where that variable is
  not filled in, use the plugin's folder, the root of the cozy-tracker repository; installed from
  npm, the command is `cozy-preview <song>`).
- It prints one line with a URL that carries a one-time token. Give the user that URL. It listens
  on 127.0.0.1 only and sends nothing anywhere. Stop the process you started when the user is done.
- A song saved from the page changed on disk: read it again before you revise it. A song with a
  generator is not saved over; the page says to edit the generator.
- Say plainly that you still have not heard anything: the preview lets the user listen, not you.

## What to report

- What you wrote or changed, and where: the song, its generator, the built files.
- The checks you ran and what they printed: validation, every lint warning and what you did about
  it, the build's report, the render's duration, peak, RMS and clipping, and for an adaptive song
  the check's findings; after a revision, the diff.
- Anything a tool reported as not checked, not measured or truncated.
- Whether anyone has listened, as `listening_status` reports it. For a new or changed build, say
  that nobody has.
