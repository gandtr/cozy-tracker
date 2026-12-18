# Listening

The songs in this repository are mostly written and revised by coding agents, and agents cannot
listen. Lint, loudness and the adaptive check stand in for hearing, and every report ends with
some form of "nobody listened". That stays true until a person listens, and until now nothing
recorded when someone did, to which build, or what they thought. After the next edit nobody could
tell whether the version in the repository was one a person had heard.

`tools/listen.js` closes that gap in three steps:

1. `review` renders the smallest useful things to hear (what changed, the loop seam, the
   transitions, the song once through) into a folder with a static page.
2. The listener plays them, marks each one OK or Issue, adds a note if they want, and saves
   `verdicts.json` from the page.
3. `record` checks that the file belongs to the build the song compiles to now and appends the
   verdicts to `listening.jsonl`; `status` then says, for every song, whether the current build
   has been heard.

A person's listening time is the scarce resource here. The review hands them short excerpts in
order of importance, and the excerpts of a before/after pair are level-matched, so they do not have
to compare two whole songs from memory.

## An example session

```sh
# an agent changed songs/lantern_walk.json; review what changed since the last commit
node tools/listen.js review songs/lantern_walk.json --since HEAD
# → build/review/lantern_walk/index.html: 3 excerpts, 49.0 s of audio (limit 600 s), build ceb34c789196

# a person opens build/review/lantern_walk/index.html in a browser, listens, chooses OK or Issue
# for each excerpt, clicks "Save verdicts" and gets verdicts.json in their downloads

node tools/listen.js record ~/Downloads/verdicts.json --by "Ada"
# → listening.jsonl: recorded 3 verdicts for songs/lantern_walk.json at build ceb34c789196 by Ada (commit 6a7f33a)

node tools/listen.js status
# → heard    songs/lantern_walk.json  build ceb34c789196: whole ok by Ada on 2026-12-18; heard: change:..., loop-seam, whole
#   unheard  songs/demo.json  build ee49fe432c41
#   ...
#   summary: 1 heard, 0 heard an earlier build, 0 with an open issue, 36 never heard (37 songs)
```

Then commit `listening.jsonl` with the song.

## review

```sh
node tools/listen.js review <song.json | module> [--against <old.json> | --since <git rev>] [--out <dir>]
                            [--max-seconds 600] [--max-wall-seconds 120] [--no-level-match] [--ledger <file>]
```

It writes a folder (default `build/review/<name>/`, outside git) holding the excerpts as 16-bit
stereo 48 kHz WAV files, `index.html`, and `cozy-listen-review.json` (the same content for tools:
the build, every excerpt, its files and gains, what was left out and why, and the size and SHA-256
of every file written). Excerpts, in order of importance:

| Excerpt | `what` | When |
|---|---|---|
| Before and after of each changed pattern | `change:pattern 3 (was 2), lead (ch5), rows 0-15` | with `--against` or `--since` |
| The loop seam | `loop-seam` | always |
| Each transition from the start section to every other section and back, direct and through each bridge | `transition:explore>combat`, `transition:explore>combat via:bridge` | adaptive songs |
| The whole song, once through | `whole` | always |
| Each section at its lowest and highest intensity | `section:combat@0`, `section:combat@1` | adaptive songs |

- **The whole song** is one pass, as the player plays it before it loops. For an adaptive song it is
  one pass of the start section (the manifest's `loop`, else its first section) with every layer
  sounding, which is where a game starts. A start section that never finishes a pass (position
  jumps that cycle inside it, so it never reaches its last order) has no whole song and no seam:
  both are listed as left out, and its first 30 s at most are offered as `section:<name>@1`,
  titled "not a whole pass", which `status` does not count as the whole song.
- **The loop seam** is the last two bars of a pass into the first two of the next, cut from one
  render that really plays through the seam (libopenmpt playing on into its second pass, or the
  section scheduler wrapping the start section), not two files stuck together. A bar is four
  beats: 240 / BPM seconds.
- **Transitions** are the paths [adaptive-check](adaptive-check.md) renders first: the start
  section to each other section and back, then the same through each bridge section (its name, or
  the part after its last `:`, starts with `bridge` or `to_`). Each is rendered by the runtime's own
  section scheduler with all layers on, and the excerpt runs from two bars before the switch to two
  bars after it, through the whole bridge. The switch comes where the playing order ends, as it
  does when a game calls `transitionTo()`.
- **Sections** are one pass each at intensity 0 (only the layers whose `above` is 0) and 1 (all
  layers); a song whose layers all sound from 0 gets only the second. The start section at 1 is
  the whole-song excerpt and is not repeated.
- **Changes**: the old version is a file (`--against`) or the same file at a git revision
  (`--since HEAD~1`; the song must be in a git repository). The old version's `file` samples come
  from the same place: with `--since`, as they were at that revision, so a WAV replaced at the
  same path is a change (the page says the JSON is the same but the build is not); a song outside
  this repository's work tree whose old version has `file` samples is refused, since its samples
  at that revision cannot be read. With `--against` they are read from the working tree, and an old
  song naming sample files that are no longer there is refused. [`diffSongs`](song-diff.md) says which
  patterns changed; for each one with a changed cell the review cuts the same musical place out of
  a render of each version, from a bar before the first changed row to a bar after the last, at
  most 30 s, where playback from the song's start first reaches that pattern. The line beside it
  is from the diff (`pattern 3: lead (ch5): 2 repitched, 1 changed`), and the diff's summary heads
  the page. When both versions build the same module byte for byte, the page says nothing sounding
  changed and adds no excerpt; when the diff reports no changed pattern (only settings, samples or
  the order changed), the page says so and points to the whole song.
- **Level matching.** A louder version tends to be preferred whatever its content, so in each
  before/after pair the louder side is lowered to the quieter side's integrated loudness
  ([BS.1770](loudness.md)); nothing is raised, so nothing clips. The page states the gain and both
  measurements. `--no-level-match` turns it off; an excerpt under 400 ms or silent cannot be
  measured, and the page says it was not matched.
- **Bounds.** Excerpts are taken in the order above while they fit `--max-seconds` of audio in all
  (default 600: ten minutes, about 110 MB of WAV), and renders stop when `--max-wall-seconds` of
  wall clock (default 120) have passed. Whatever did not fit, or could not be rendered, is listed
  under "Left out" on the page with its reason. An excerpt that does not fit is skipped and a
  shorter one after it can still go in.
- **Fades.** An excerpt cut out of a longer render fades in and out over 10 ms at the cut, so the
  cut itself does not click. The music's own start and end are left as they are, and so is the
  middle of a seam or transition excerpt, which is the part to listen to.
- **Same input, same folder.** File names are the first 8 hex digits of the build hash and what the
  excerpt is (`ecb2071f-whole.wav`, `ecb2071f-loop-seam.wav`,
  `ecb2071f-transition-explore-via-bridge-to-combat.wav`, `ecb2071f-change-p3-before.wav`), and the
  page holds no date, so a second run writes the same bytes, unless the wall clock ran out in one
  of them. Because the hash leads every name, a page left open after the folder was reused for
  another build cannot play the other build's audio: its files no longer exist.
- **Whose folder.** The tool writes into an empty or new folder, or into one it made: one holding
  its `cozy-listen-review.json` (with `"format": "cozy-listen-review"`) in which every other file is
  listed with the size and hash it was written with. Anything else in the folder (another file, a
  listed file that changed, a manifest of another format) and it refuses with exit 2, touching
  nothing. On a rerun it replaces or removes only those listed files. It never writes over an
  input.

A module with no source (`demos/night_bus.it`) can be reviewed too: its own bytes are rendered,
with its `.cozy.json` sidecar when it has one. `--against` and `--since` need a song JSON. A SID song
(one with a `sid` object) is refused: libopenmpt does not play SID. `record` and `status` work for
it.

### The page

`index.html` is static: no server, no network, no build step, no external font or script. Open it
from the folder in any browser. It shows the song's path and the build hash; each excerpt is an
`<audio>` element with an OK / Issue choice and a note. A before/after pair has a "Switch to after"
button that keeps the playback position, so the same bar can be heard both ways; one excerpt plays
at a time. "Save verdicts" downloads `verdicts.json`, which names the review folder and, for each
verdict, the files that were played:

```json
{
  "format": "cozy-listen-verdicts",
  "version": 1,
  "song": "songs/lantern_walk.json",
  "build": "ceb34c789196ab4804d01e4ef87cd7e15aa2bf3c7752a40ce4332d9140a1866a",
  "review": "build/review/lantern_walk",
  "verdicts": [
    { "what": "loop-seam", "verdict": "issue", "note": "a click at the seam", "at": "2026-12-18T09:30:00Z", "files": ["ceb34c78-loop-seam.wav"] }
  ]
}
```

Excerpts left without a choice are not saved, even with a note. The controls are native (radio
buttons, a text area, buttons), labelled and keyboard operable; text contrast is at least 4.5:1 in
the light and the dark colour scheme, and the page has no motion to reduce. Its logic is two small
functions in [tools/listen-page.js](../tools/listen-page.js); `verdictsFrom` (form state in, verdict
file out) is pure and tested under Node.

Opened from a web server, the server must answer HTTP range requests, or the browser cannot seek in
the audio and the before/after switch starts the other side from the beginning. `tools/serve.py`
(Python's `http.server`) does not; opening the file directly does not need it.

## record

```sh
node tools/listen.js record <verdicts.json> [--by <name>] [--ledger <file>]
```

It checks the file's shape (the keys above, `verdict` ok or issue, `at` an ISO 8601 time when
present), that every `what` is a name this song's excerpts can have (sections and transitions must
name sections of its manifest), and that `build` is the hash the song compiles to now. When the
song has changed since the page was made, it refuses, names both hashes and records nothing:
review the current version and listen again. While the review folder the file names still exists,
its `cozy-listen-review.json` must be for the same build and list each verdict's excerpt with the
same files; a folder since reused for another build means the open page may have played other
audio, and the file is refused. Then it appends one line per verdict to the ledger,
filling in:

- `by`: `--by`, else `git config user.name`. **This name is written into `listening.jsonl`, a file
  in a public repository.** Use the name or handle you are happy to publish.
- `at`: the time the page saved, else now.
- `commit`: the short hash of `HEAD` when the repository has one, else `null`.

A verdict already in the ledger (same song, build, what, verdict, note, name, and time when the file gave one) is not
written twice, so recording the same file again adds nothing. `record` never rewrites or removes a
line; it refuses to append to a ledger that does not parse, and says which lines are wrong.

## status

```sh
node tools/listen.js status [paths...] [--require] [--json] [--no-history] [--ledger <file>]
```

For each song under the paths (default: `songs/`, `examples/` and `demos/`) it compiles the song,
hashes the result and says one of:

| State | Meaning |
|---|---|
| `heard` | the last `whole` verdict at this build is ok, and no part's last verdict at this build is an issue. The line lists the parts heard. |
| `stale` | not heard at this build, but heard whole at an earlier one: the line gives the date and, when the song's source is in git at the commit recorded, the [song diff](song-diff.md) summary from that version to this one. |
| `issue` | some part's last verdict at this build is an issue: the line lists them with their notes. |
| `unheard` | none of these. Parts heard at this build, if any, are listed. |

A song that cannot be read, parsed, validated or compiled is listed as `unbuildable`, with the
reason, and counts against `--require`. A song is a `.json` file with `patterns` and `order` or a
`sid` object, or a `.json` file that does not parse (it may be a broken song); `*.cozy.json`
manifests are not songs; a module (`.it`, `.xm`, `.s3m`,
`.mod`, `.mptm`, `.sid`) counts when no song JSON of the same name sits beside it, so
`examples/adaptive-starter/song.it` is not counted twice. A file named on the command line is
always taken. The last line counts each state.

`--no-history` reports from the ledger and the current build alone: it reads no git history and
compiles no earlier version of a song (or its samples), so a `stale` song gives when and at which
build it was heard, without the diff. The MCP server's `listening_status` runs `status` this way.
Without the flag nothing changes. In an installed package the command is `cozy-listen status
--no-history`.

`--json` prints the same as a structure. `--require` exits 1 unless every song is heard: an
opt-in check for a release, not part of the test suite or CI. Other exit codes: 0, and 2 for a
usage error or a ledger that does not parse.

## The ledger

`listening.jsonl` at the repository root holds one verdict per line, appended and never edited, so
two branches that both record verdicts merge without conflict (git joins the added lines):

```json
{"song":"examples/adaptive-starter/song.json","build":"ecb2071f801db8ed9f5cbd8e4aa6cab12cb4b261670c54a11e325327b7252dca","what":"whole","verdict":"ok","note":"","by":"Ada","at":"2026-12-18T09:30:00Z","commit":"6a7f33a"}
```

| Key | Value |
|---|---|
| `song` | the song's path, relative to the ledger's folder, with forward slashes |
| `build` | the SHA-256 of what decides what is played: the IT module `json2it` builds (or the PSID file `json2sid` builds for a SID song; for a module with no source, the file) and, for an adaptive song or a module with a `.cozy.json` beside it, the manifest with its keys sorted |
| `what` | `whole`, `loop-seam`, `section:<name>@<intensity>`, `transition:<from>><to>` with ` via:<bridge>` when it goes through one, or `change:<pattern, channels and rows>` |
| `verdict` | `ok` or `issue` |
| `note` | free text, possibly empty |
| `by` | who listened |
| `at` | when, in UTC |
| `commit` | the commit `HEAD` was at when the verdict was recorded, or `null` |

The build is a hash of the compiled module and the manifest, not of the JSON, so a change that does
not change the sound (a comment in a generator, key order, a reformatted file) leaves a heard song
heard, while any change that reaches the module bytes or how a game plays it (the sections, the
layers, the loop section) makes it unheard again, including ones nobody would
hear (a sample's name, the song's title). For the same `song`, `build` and `what`, the later line
wins: an issue followed by an ok closes it. Line order is file order, not the `at` times. After a
merge, lines from both sides are in the order git joined them.

## What "heard" means

`heard` means that someone listened to excerpts of this exact build, rendered by this tool, said
the whole song was OK and said nothing was wrong with the parts they marked. It records that a
person listened and what they said. It does not:

- measure quality, or check the person's judgement, headphones or attention;
- cover what they did not mark: an adaptive song heard whole has had only its start section heard,
  and the status line lists the parts;
- cover other targets: the MOD, MIDI and SID exports of a song are other renderings, and an IT
  song heard here says nothing about how its MOD export sounds;
- carry over to a new build, however small the change.

## Limits

- The excerpts are offline renders through libopenmpt, the engine the player uses (the vendored
  WASM build, with the player's settings), not recordings of a game. A game that mixes the music
  with effects, ducks it, or calls `transitionTo()` mid-order is not what the excerpts play.
- Transitions play every layer and switch where the playing order ends; a transition at another
  intensity, or through a path other than those listed, is not rendered (`adaptive-check` measures
  all of them).
- A changed pattern is cut where playback from the song's start first reaches it. A pattern only a
  game reaches (a section after a section that loops by itself) is left out, with its reason. The
  row positions are exact to 128 frames (2.7 ms), so the lead-in may be up to that much longer
  than a bar. Patterns added or removed get no excerpt of their own; the summary names them.
- A bar is taken as 240 / BPM seconds from the song's starting tempo: for a song in another metre,
  or one that changes tempo, the "two bars" are approximate.
- A SID song cannot be reviewed (see above).
- Nothing in this repository plays audio aloud. The tool cannot listen and never writes a verdict
  on its own: every line in the ledger comes from a person's saved page.
