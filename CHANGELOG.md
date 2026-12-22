# Changelog

What changed in cozy-tracker, newest first. Versions follow [semantic versioning](https://semver.org/).
The package has not been published to the npm registry yet; until it is, install it from GitHub
(see the README's Quickstart).

## Unreleased

Everything since the first public commit (version 1.0.0 in `package.json`).

### Added

- The jukebox filters its playlist by model: a bar of buttons above the playlist, and next, previous and
  the move to the next track stay inside the filter. The landing page's catalogue follows it.
  `opts.filter: false` leaves the bar out; `opts.onFilter` and `setFilter()` connect it to a page.
- An X68000 exporter: `node tools/json2opm.js <song.json> [out.hbo] [--orders out.json] [--reserve N]
  [--wav out.wav [--seconds S]]` (`cozy-json2opm`) writes a song whose samples carry an `x68k` field
  (a Yamaha YM2151 patch, by preset name or as an object) to an HBO1 file, the stream format the
  player core in `engines/x68k/` reads. Up to eight FM channels, or fewer with `--reserve`; notes,
  volumes, hard pans and IT's `J H E F G Q A T B C` effects, with the pitch effects written out per
  tick; the loop point from the order list, and a song that leaves by a jump past the order list
  plays once. `--wav` renders the file on the emulated YM2151 the X68000 page uses (the committed
  WebAssembly build, so no compiler). The compiler itself (`tools/opm-compile.js`) uses no Node
  APIs. The format, the `x68k` field, the presets and the limits are in
  [docs/x68k-export.md](docs/x68k-export.md); `tests/fixtures/x68k_paper_kite.json` is a complete
  song. An ADPCM drum voice (`x68k.adpcm`) is included as experimental. Not included: the X68000
  backend of the player, a lint or schema for the `x68k` field, and the browser tracker, which
  does not open or export HBO1. Nobody has listened to an exported song yet.

- Thirty tracks in the showcase (the jukebox, `/listen/` and the landing page's catalogue, 53 in all):
  fifteen one-line scenes, one per style, each composed by Claude Opus 5.6 and by Claude Sonnet 5.6 on
  2026-12-22. Twenty-eight are Impulse Tracker modules and two are C64 SID tunes; two of the modules
  have an adaptive manifest. Each has a share page under `s/`.

- Soundtracks pages (`soundtracks/`, on the site <https://tracker.coze.org/soundtracks/>): Heliobane
  for PC (25 Impulse Tracker modules) and Amiga (25 ProTracker modules), and Farstrand for PC (27)
  and Amiga (6), played in the jukebox from the modules in `demos/heliobane-pc/`,
  `demos/heliobane-amiga/`, `demos/farstrand-pc/` and `demos/farstrand-amiga/`, with an index that
  also links the X68000 page. The npm package leaves them out, as it does the other demos.
- The jukebox takes an optional `group` on a track in `opts.tracks`: the playlist puts the track
  under that heading.
- An X68000 page (`x68k/`, on the site <https://tracker.coze.org/x68k/>): the 25-track soundtrack
  of Heliobane for the Sharp X68000 (`demos/x68k/*.hbo`), played in the browser from the game's
  song files. The game's player core (`engines/x68k/hbo.c`) and ymfm's YM2151 at 4 MHz are built
  to WebAssembly (`player/vendor/ymfm/hbo-ym2151.wasm`, by `tools/build-hbo-wasm.sh`) and run in
  an AudioWorklet. The page has a mute and a solo for each of the eight FM channels with their
  notes, pans and levels, a loop switch (off: a looping track plays once, then the next starts),
  the jukebox's visualizers, and background and lock-screen playback.
- The jukebox plays C64 SID tunes: a `.sid` track goes through the SID engine (cRSID), which is
  fetched when the first one is chosen. A track's `seconds` is how long the jukebox plays a SID
  tune before it moves on. The showcase has two, Crystal Courier and Hedgerow Reel
  (`demos/*.sid`, with the song JSON each was built from), with share pages that play the song
  JSON and show its patterns.
- An embed player for posted links: `embed/?song=<url>` (on the site,
  <https://tracker.coze.org/embed/>) plays one module (`.it`, `.mod`, `.xm`, `.s3m`, `.sid`) or song
  JSON in an iframe, with Play/Stop, seek, volume, a level meter and a link to the full tracker; in
  a frame from about 300 px tall it shows the pattern: the first one while idle (song JSON and
  Impulse Tracker modules, read from the file by `player/it-grid.js`), then the playing one. The
  engine loads on the first click; a tall frame fetches the song when it opens. `cozy-share` (`tools/share.js`) writes a static share page for a song: Open Graph and
  X player tags, an oEmbed file, a 1200 × 630 waveform card rendered from the module, and the
  module, deterministically, with `--check`. The jukebox's tracks have share pages under `s/`; the
  jukebox has "copy link" and "copy embed" buttons for each track (on its playlist row and beside
  the playing track) and links the page, and a share page has "Copy link" and "Copy embed code"
  buttons and the iframe code under "Embed this player". See [docs/share.md](docs/share.md).
- Background playback on phones: the jukebox and the embed player keep playing with the page in the
  background or the screen locked, and show on the lock screen with the track's title and play,
  pause (and in the jukebox previous and next) buttons, where the browser allows it
  (`player/background-audio.js`).
- A player and editor panel in the chat for clients that show MCP Apps, such as Claude Desktop with
  a local server. `open_player` shows a panel that plays a song or module (libopenmpt in the panel,
  or a server render for a stricter sandbox), with mute and solo per channel, click-a-row and
  keyboard navigation, previous and next order, a pattern loop, a follow toggle and a larger
  display mode. A song JSON without a generator beside it can be edited there with the browser
  tracker's own keys and rules (`player/cell-edit.js`, shared with the tracker, and its
  `TrackerDoc`): cells, undo and redo, the order list and tempo. Edits compile and play without
  being saved (`player_compile`); Save (`player_save`) validates the song as `save_song` does,
  writes it only while the file is still the version the panel loaded, and then tells the model
  through `ui/update-model-context` that the file changed. Diagnostics measure what the host
  allows. A local test host comes with it: `node tools/mcp-app-host.js`. See
  [docs/mcp-app.md](docs/mcp-app.md).
- The player panel in the browser tracker's look, in a dark and a light theme (WCAG 2.2 AA text in
  both): it follows the chat client's theme, with Auto, Light and Dark to choose from; the grid
  shows the column colours, beat rows, the playing row, the cursor and edit cursor, and channel
  level meters. The panel shows the Cozy Tracker mark and one link to tracker.coze.org, which the
  client opens on a click (`ui/open-link`).
- The plugin as a skills-only package for OpenAI's plugin directory: `node tools/pack-plugin.js
  openai [--out <file>] [--check]` writes a deterministic ZIP (one top-level folder; the Agent
  Plugins manifest made from `.codex-plugin/plugin.json`, the one source of the listing; the
  skill; the MCP server's guides copied beside it as `references/`; the icons) after checking
  it against the directory's documented limits, and writes nothing when a check fails. See
  [docs/plugin-submission.md](docs/plugin-submission.md).
- The skill works in three modes: with the MCP tools; with the command-line tools in a shell
  (from the plugin folder or an installed package; it never installs them itself); and with
  neither, when it writes the song JSON from the guides, checks it by hand, hands it over as a
  file or one code block and points to the browser tracker, saying every time that no tool
  validated, built or measured it. It names no client. See [docs/plugin.md](docs/plugin.md).
- `cozy-listen status --no-history`: the report from the ledger and the current build alone, with
  no git history read and no earlier version compiled. The MCP server's `listening_status` uses it.
- `cozy-mcp --root-from-env <NAME>`: the workspace is the directory the environment variable
  holds, and the server refuses to start when it is unset, empty or not a directory. The plugin
  manifest starts the server with `--root-from-env CLAUDE_PROJECT_DIR`, so its arguments carry no
  variable but the plugin root.
- `cozy-preview` (`tools/preview.js`): the browser tracker on your own project, served on
  127.0.0.1 only behind a per-run token, with save and reload-from-disk controls on the page
  when it is served this way. `mountTracker` takes `fetchBase`. See [docs/preview.md](docs/preview.md).
- The repository is a plugin for AI assistants: `.claude-plugin/plugin.json` (the MCP server,
  started from the plugin's own copy with the project as its workspace), a `cozy-audio`
  marketplace in `.claude-plugin/marketplace.json`, the skill `skills/cozy-tracker/SKILL.md`,
  and `.codex-plugin/plugin.json` for Codex (the skill; the server is one entry in Codex's
  `config.toml`). See [docs/plugin.md](docs/plugin.md) and
  [docs/plugin-submission.md](docs/plugin-submission.md). The site has a privacy page,
  `privacy/index.html`.
- `cozy-mcp` (`tools/mcp-server.js`): a Model Context Protocol server over stdio, with no
  dependencies, for AI assistants. It implements MCP 2026-07-28 and the legacy 2025-11-25 and
  2025-06-18 handshake, and offers 15 tools (validate, read, lint, save, build, render and
  measure, render to WAV, analyze, adaptive check, diff, loudness, the sound library, listening
  status, module import), each either read-only or writing, the format
  guide, docs, schemas and examples as resources, and `compose_song` / `revise_song` prompts.
  Every path stays inside one workspace directory; every call is bounded in time, input, rendered
  audio and output. See [docs/mcp.md](docs/mcp.md). `tools/sound-library.js` now exports `GROUPS`
  and `modeOf`.
- `cozy-adaptive-check --max-total-seconds <s>` (`maxTotalSeconds`): a limit on all the audio a
  check renders, section passes and the Godot profile included, not only transitions. Without
  it nothing changes.
- `cozy-loudness` (`tools/loudness.js`): integrated loudness, short-term maximum and true peak by
  ITU-R BS.1770 / EBU R 128 for a set of cues, side by side, with outliers against the median
  marked. See [docs/loudness.md](docs/loudness.md).
- `cozy-diff` (`tools/song-diff.js`): what changed musically between two versions of a song,
  matching samples and patterns by content, so one change reports as one change; exits 0 when the
  songs are musically identical, 1 when they differ, 2 on an error, like `diff`. See
  [docs/song-diff.md](docs/song-diff.md).
- `cozy-adaptive-check` (`tools/adaptive-check.js`): plays an adaptive song the way a game does:
  renders each section at every intensity level, times the wait for a section change and renders
  the transitions between sections. See [docs/adaptive-check.md](docs/adaptive-check.md).
- JSON Schemas for songs and the adaptive manifest, generated from the code
  (`schema/song.schema.json`, `schema/manifest.schema.json`, `tools/schema.js`), exported as
  `cozy-tracker/schema/*`. See [docs/schema.md](docs/schema.md).
- `examples/adaptive-starter/`: a small browser scene with its adaptive cue, the cue's generator
  and the built files.
- `cozy-listen` (`tools/listen.js`): `review` prepares short excerpts for a person to hear (what
  changed, the loop seam, sections and transitions) on a static page, `record` appends their
  verdicts to `listening.jsonl` against the build they heard, and `status` says which songs are
  unheard or changed since. See [docs/listening.md](docs/listening.md).
- `cozy-adaptive-check --runtime godot [--fps n]`: what the frame-polled Godot wrapper cannot
  schedule reliably in a song (rows shorter than a frame, order ends it cannot see, pattern
  loops, rows that jump to themselves). The rules come from the wrapper's source and were not
  run in Godot.
- The browser tracker converts an open Impulse Tracker module into an editable song (in a worker,
  with a size check and a list of what does not carry over). `tools/it2json-core.js` is the
  converter without Node built-ins; the `cozy-it2json` command is unchanged.
- The lint simulates IT instruments: volume envelopes, fadeout, note off, new note actions and
  duplicate checks, with background voices counted in clashes, the voice budget and ringing
  warnings. See [docs/lint-instruments.md](docs/lint-instruments.md).
- `mountJukebox(el, { tracks })` (`cozy-tracker/jukebox`) takes a page's own playlist. The
  built-in playlist plays the repository's `demos/`, which the package leaves out; without them a
  track fails with a message that says to pass `tracks` and `base`.
- `SectionRenderer#onOrderEnd` in the web adaptive runtime, and `openSections` in the hosted route
  code, for tools that follow section playback.
- The package now lists the files it ships (`files` in `package.json`): the tools, runtimes,
  vendored players with their licences, schemas, the example songs, the starter example and the
  docs. The prebuilt demo modules, the website and the tests stay in the repository.
- A test that packs the package, installs it into a temporary project and runs every command
  from there.

### Changed

- **The site**: the landing page has a section on the plugin for Claude and Codex (unofficial,
  installed from this repository, running on your computer) with the install commands for each
  client and a recording of the player panel in the Claude desktop app
  (`assets/panel-demo.mp4`). Every page drops its gradients for solid colours, in CSS and on the
  canvases; body copy and labels reach 7:1 contrast, controls get a 3:1 boundary and a focus ring,
  the landing page's body text is 16 px and no label is under 12 px. The tracker page's grid takes
  the player panel's text colours. The landing and listen copy is rewritten in plain terms, with
  every number checked against the repository; the Unity tab is gone, since there is no Unity
  runtime. `tests/pages-a11y.test.js` holds the contrast, size and no-gradient floors.
- **The Codex setup is one entry for every project**, in Codex's own `config.toml` (`codex mcp add`), with no `--root`:
  the Codex CLI and the Codex in the ChatGPT desktop app start the server in the session's folder,
  which it serves. An entry in a project's `.codex/config.toml` may still pin that project. The
  plugin docs also note that Claude Code's server keeps the folder it started in when a session
  moves, give Claude Desktop's configuration folder on Linux, and record the player panel running
  in both desktop apps on Linux. See [docs/plugin.md](docs/plugin.md#codex).
- **Default outputs go under `./build/` of the directory you run a command in**, not under the
  package's own directory (`json2it`, `json2mod`, `json2midi`, `json2sid`, `render`,
  `sound-library --audition`, `hosted-build-cli`). A song's relative `file` samples resolve
  against the working directory too, in the compilers and in `lint`, and `sound-library --write`
  writes `docs/sound-library.md` there. Run from the repository root, as the docs say, nothing changes; run from an installed
  package, the commands no longer try to write inside `node_modules`.
- `render` prints a loudness line (integrated LUFS, short-term maximum, true peak) after the peak
  and RMS line; `--no-loudness` skips it on long renders.
- The converters, `analyze` and `render` refuse to write an output that is one of their inputs
  (the song, its WAV samples, the module) or another output under any name: through a symlink,
  a hard link or a different letter case. They check before writing anything.
- `json2it` refuses to build a song without an `adaptive` block next to an existing
  `<name>.cozy.json`, and names the file to move or delete, instead of leaving a manifest that
  does not belong to the module.
- `hosted-build-cli` removes the files it writes from `--out` before a run, so a failed build no
  longer leaves the previous build's module beside its report, and it writes the reports before
  running the exports.
- An adaptive block with layers and no sections builds one section, `song`, over the whole order
  list, instead of a manifest the runtimes reject.
- `mergeSongs` keeps or reports manifest data it used to drop.
- Lint and hosted admission results change for songs whose samples carry `instrument` settings:
  such notes now last as their envelopes and new note actions make them last, and admission no
  longer adds the note that instruments are not simulated (a pitch or filter envelope still gets
  one). Songs without instrument settings get exactly the output they got before.
- The `license` field reads `MIT AND MIT-0`, which is what the licence files say: the project is
  MIT and the runtime code that ships inside games is MIT-0.

### Fixed

- MCP server: `import_module` checks the song and every sample destination before writing
  anything (an existing sample is replaced only with `overwrite`) and refuses a song that a
  generator owns, as `save_song` does; one song-path rule for reading, saving and importing; one
  size rule for every result (the structured result and the text each bounded, a cut result
  keeping its required properties and saying what was omitted); one deadline per call, shared by
  its child processes, after which nothing is published, and a failed call removes only the files
  it created; `build_song` reports a MOD that fails mod-check as an error. The `revise_song`
  prompt no longer sends a SID song to `render_song`, which refuses it.
- adaptive-check: the audio budget is spent in order of importance (timed passes, other levels,
  transitions, then Godot seek comparisons), so `--runtime godot` with a small
  `--max-total-seconds` no longer renders nothing and fails.
- Tracker: a jump back into rows not yet played no longer reads as an endless loop; opening a
  local file clears `?song=`; song URLs with a query or fragment open as songs, and `.cozy.json`
  manifests are refused.
- The tracker page: an Impulse Tracker module opened by URL shows its first pattern, order list
  and names at load, without playing (other formats say their patterns show once they play);
  edit mode keeps at least sixteen rows of grid; volume and pan read as decimal in the grid and
  the box, as the song format writes them; channel meters fall to zero when playback stops; a
  song's length is its labelled estimate and follows edits; the Load box and the address bar
  agree. What the page computes at load is capped, so a crafted module cannot stall it.
- The adaptive starter: Stop returns every readout to idle and a new Start shows what was
  requested; shapes drift past the lantern instead of converging on it, a touch always brings
  combat, and a transition is not countermanded before it has arrived; the page links to its
  sources and fits a phone screen. The cue is unchanged.
- `hosted-build-cli` no longer deletes its own input: a song, assets manifest or asset file that is
  one of the files it writes in `--out` (for example a song saved as
  `build/hosted/report/report.json`, whose default `--out` owns `report.json`) is refused before
  anything is removed.
- MOD export refuses an oversized or too costly sample before it allocates or resynthesizes
  anything (it could ask for gigabytes or run for minutes before refusing).
- `json2midi`: no refusal of a song exactly at the length budget; the walk and pitch folding are
  bounded on untrusted songs; SID notes take their wavetable step's pitch and the keys the driver
  plays; retriggers and pattern loops on delayed rows count as Impulse Tracker plays them.
- A synth `wave` or formant that is not a string is refused before any sizing or synthesis.
- A `buffer` sample that is not an AudioBuffer passed from code is refused by validation instead
  of crashing the writer; the browser compiler bounds buffer and `file` samples and caches file
  samples by their resolved URL.
- Hosted admission answers malformed songs with errors instead of throwing, and bounds its error
  lists and asset reads.
- A row that jumps to itself ends where libopenmpt ends it, in the timing and the exports.
- Tracker page: order edits keep `Bxx` jumps, section indexes and the SID loop on their music;
  typed values never commit into another song, pattern or channel; mute and solo stay with their
  tracks through add, remove, undo and redo; a SID song always shows three voices; the chosen SID
  chip model applies on every play; Tab and Space leave the grid in edit mode.
- Pages: readable small text, ARIA state, reduced motion, an idle jukebox loop, and a landing demo
  whose Stop cancels a pending load.
