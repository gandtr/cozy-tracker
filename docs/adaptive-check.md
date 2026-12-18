# Checking an adaptive song

`tools/adaptive-check.js` plays an adaptive song the way a game would and reports what it
measured. A plain render only reaches what plain playback reaches, so combat themes, bridges and
regions a game jumps to are otherwise never rendered. This tool renders each of them at every
intensity level, times the wait for a section change, and renders transitions between sections.

```sh
node tools/adaptive-check.js songs/<name>.json                 # a song with an adaptive block
node tools/adaptive-check.js build/<name>.it                   # a module and the .cozy.json beside it
node tools/adaptive-check.js demos/iron_lantern.it demos/iron_lantern.cozy.json --max-wait 5
node tools/adaptive-check.js songs/<name>.json --runtime godot --fps 30   # also the Godot wrapper's profile
```

A song is compiled in memory as `json2it` compiles it (its `file` samples are read from the
repository); nothing is written unless you ask for `--json <file>`.

Everything is rendered through the web runtime's own section code
([player/adaptive-sections.js](../player/adaptive-sections.js)), set up as the worklet sets it up,
in its 128-frame quanta. Transitions go through `renderRoute` in
[tools/hosted/route.js](../tools/hosted/route.js), the renderer the hosted build uses. A section
starts on the frame the runtime starts it, and with the runtime's audio.
[adaptive-sections.md](adaptive-sections.md) describes that design and its limits.

## What it checks

1. **Coverage.** One pass of every section at every intensity level. The levels are 0 plus each
   layer's `above` value; each one sounds a different set of channels. A pass starts the way
   `transitionTo` starts a section in a game that is not playing yet: a seek to its first row. It
   ends where the section would start again. For each pass the report gives its length, peak,
   RMS, clipped samples, and whether it is effectively silent. A level whose muted channels are the
   same as another level's, among the channels that can sound in the section, is not rendered
   again: the report says which level it matches. A channel can sound in a section when the
   section plays a note on it, or when it sounds elsewhere in the song and the section's first row
   does not cut it (`^^` or `SCx`), because a seek rebuilds the voices the song would have there.
2. **Wait.** A game's `transitionTo` takes effect when the playing order ends, so the longest
   order in a section is the longest a player can wait for a change. The order ends come from the
   scheduler itself while it renders the pass: tempo and speed changes, row delays and pattern
   loops are counted as they play (a pattern loop going back does not end an order). For each
   section the report gives the number of orders played in one pass and the shortest, mean and
   longest order in seconds. With `--max-wait` a longer worst case fails the check. A pass that
   stops before it wraps (a jump keeps the section inside itself, past 300 s, or the wall clock
   ran out) stops with an order still playing. That order has lasted at least until then: it
   fails `--max-wait` once that is over the limit, and otherwise the wait is reported as not
   measured, at least so many seconds (a warning, never a pass).
3. **Seams.** Each section's own wrap (its last order back to its first, as it loops), and
   transitions between sections, are rendered with every layer sounding (intensity 1). A
   transition plays one whole pass of `from` (and of a bridge, when it goes through one) and the
   start of `to`, as `{ jump: from, queue: [via, to] }`. The render is first limited to the
   passes as measured plus a seam window. A pass can run longer inside a route than after a seek:
   a bridge the module reaches by its own jump keeps the speed the section before it set. So a
   route that falls short is rendered again with twice the frames, up to 300 s for each pass
   before the seam and within the audio budget. A route that still has not arrived is listed as
   not checked (did not arrive within the limit). One whose module stops without arriving fails
   (never arrives). At each seam the report gives the frame
   and time of the switch, whether the scheduler made it on its boundary frame (`exact`), the
   level on each side, and the discontinuity at the seam sample.
4. **Structure.** Orders that belong to no section (the runtime never plays them). Sections no transition reached, when every path into them was rendered and failed.
   First rows that leave a sounding channel without a note or cut (the `json2it` manifest note,
   from `adaptiveNotes` in [tools/hosted/adaptive.js](../tools/hosted/adaptive.js)).

A manifest that `CozyAdaptive.create` refuses is an input error (exit 2), refused in the
runtime's words before anything is rendered: no sections, a section that is not
`[firstOrder, lastOrder]` (integers, first at most last), a section reaching past the module's
order list, a `loop` that names no section, a layer without integer channels. A song with any of
these does not compile in the first place. A check in which nothing ran (every pass skipped, or
no pass finished and no order ended) fails.

### Which transitions, and in what order

Bridges are found by name: a section whose name, or the part after its last `:`, starts with
`bridge` or `to_` (any case), plus every section given with `--via`. `siege:bridge`, `bridge_up`
and `to_night` are bridges; `drawbridge` is not.

The number of paths grows with the square of the section count (494 for the 14 sections and two
bridges of `demos/siege_to_night.it`), so they are checked in this order and stop at a budget:

1. the start section (the manifest's `loop`, else its first section) to every other section, and
   back;
2. through each bridge: the start section to every other section, and back;
3. every other pair of sections, direct;
4. every other path through a bridge (`from -> bridge -> to`, three different sections).

A path stops being rendered when the audio rendered for transitions would pass `--max-seconds`
(or what the section passes left of `--max-total-seconds`), or when the wall clock passes
`--max-wall`. Every path that was not rendered is listed under
**not checked** with the reason, and a warning counts them. An unchecked path never disappears
from the report.

## Options and thresholds

| Option | Default | Meaning |
| --- | --- | --- |
| `--max-wait <s>` | none | A section whose longest order lasts longer fails. Without it the waits are reported only. |
| `--via <section>` | none | Also route transitions through this section (repeatable). |
| `--max-seconds <s>` | 1800 | Audio rendered for transitions before the rest are skipped. |
| `--max-wall <s>` | 120 | Wall clock for the whole check; passes and paths after it are skipped. |
| `--max-total-seconds <s>` | none | All audio the check renders (section passes, transitions and the Godot profile's seek renders), spent in order of importance ([below](#how-the-limits-are-spent)); what does not fit is skipped and listed under **not checked**, and a pass cut short by it is `partial`. The MCP server sets it. |
| `--silence-db <dB>` | -70 | A pass whose RMS is below this is effectively silent. |
| `--jump-db <dB>` | 12 | A transition seam whose level change goes this far beyond the `from` section's own wrap is flagged. |
| `--click <amount>` | 0.05 | The smallest discontinuity at a seam sample that is flagged as a click. |
| `--runtime <name>` | `web` | `godot` adds [the Godot profile](#the-godot-profile): what the frame-polled Godot wrapper cannot schedule reliably. The web checks are the same either way. |
| `--fps <n>` | 60 | The Godot profile's frame rate (with `--runtime godot` only): the wrapper reads the position once per frame. |
| `--json [file]` | | The full result as JSON, to a file, or to stdout with `-` or no value (then no text report). Put it after the input, or write `--json=-`. |
| `--strict` | | Warnings fail too, the Godot profile's included. |

### How the limits are spent

Nothing is reserved ahead. Each item gets what the items before it left, in this order:

1. the timed pass of every section (its top intensity level), in manifest order: the wait, the
   wrap and, with `--runtime godot`, the rows the profile reads;
2. the other intensity levels of every section;
3. transitions, in [the order above](#which-transitions-and-in-what-order), within `--max-seconds`
   as well;
4. with `--runtime godot`, the profile's seek comparisons (`seek-voices`), section by section. One
   that does not fit is skipped and the next is still tried.

So a Godot run spends the budget on the same web checks as a web run, with the same result, and
its seek comparisons only use what is left. The wall clock (`--max-wall`) stops whatever is
running when it runs out and skips the rest; each skipped item names the limit that stopped it. The
audio rendered is `summary.renderedSeconds` plus, with `--runtime godot`,
`runtime.summary.renderedSeconds`; together they stay within `--max-total-seconds`. A limit never
fails the check by itself: what it skips is a warning (a failure with `--strict`), and a pass it cut
short before any order ended is a wait not measured. A pass that ran its own 300 s (or past
`--max-wait`) without an order ending fails whatever budget was in force. A pass the wall clock
stopped before its first frame is not rendered, not checked. A check that measured neither a whole
section pass nor the length of one order fails, however the limits cut it short.

Rendering runs at roughly 400 to 500 times real time on the demos (`demos/iron_lantern.it`:
1317 s of audio in under 3 s), so the default budget of 30 minutes of audio is a few seconds of
work. It checks every path of a five-section song and about a quarter of
`demos/siege_to_night.it`'s paths; raise `--max-seconds` for the rest.

How the seam measures work, and why:

- **Level.** RMS over 50 ms on each side of the seam, floored at the silence threshold so a
  change from silence measures from there. Many sections end quietly before a loud downbeat; such
  a section makes the same jump every time it loops. So a transition's change is compared with
  the change the `from` section makes at its own wrap, and flagged when it goes more than 12 dB
  beyond it. A quiet section into a loud one is flagged; a section that fades before its own
  downbeat is not flagged for doing the same into the next one. Wraps themselves are measured and
  listed, never flagged for level.
- **Click.** At the seam sample, how far the sample lands from the straight line through the two
  before it (`|x[f] - 2x[f-1] + x[f-2]|`, the larger of the two channels). It is compared with the
  largest such value within a millisecond on either side. A smooth waveform predicts itself
  closely. A voice cut by the seek, or a sample restarting mid-wave, does not. Bright material
  (noise, saws) has large values everywhere and is not flagged. A seam is a likely click when the
  value is at least `--click` (0.05 of full scale) and more than 4 times the largest around it. On
  the demos the flagged seams measure 4.8 to 12 times their surroundings. The others stay under
  3.5.

## Reading the report

```
adaptive-check: Siege Engine (demos/siege_engine.it + demos/siege_engine.cozy.json)
6 sections, 21 orders, intensity levels 0, 0.25, 0.45, 0.65, 0.8; start section explore; bridges bridge

coverage: one pass of each section at each intensity level
  intro    @0       12.80 s  peak  -11.4 dBFS  RMS  -21.0 dBFS
  ...
wait: the change happens when the playing order ends, so the longest order is the worst wait
  explore    2 orders  shortest 4.27 s  mean 4.27 s  longest 4.27 s
  ...
seams, every layer sounding: ...
  bridge -> explore  at 4.267 s  -16.7 -> -13.4 dBFS (+3.3, +0.7 beyond the wrap)  discontinuity 0.3552 (around 0.0708)  CLICK
  ...
findings:
  WARN  orders 3-6, 10, 15, 18-19 belong to no section: the runtime never plays them
  WARN  seam bridge -> explore: a discontinuity of 0.3552 at the seam sample, 5x the largest within a millisecond around it (0.0708): a likely click (5 paths, e.g. bridge -> explore)
  note  section "intro" starts at O0: its first row has no note or cut on channels ...

summary: checked 92, failed 0, warnings 3, notes 6, skipped 0; rendered 847.9 s of audio in 2 s
Measured from renders only: nothing was listened to, and these numbers do not judge the music.
```

- `@0.45` is the intensity level. `same channels as @0, not rendered again` is a level the
  coverage rule skipped. `SILENT`, `CLIPPED n` and `(did not wrap)` mark a pass.
- In a seam line, `at` is the time of the switch in that render. `(late)` means it was not on its
  boundary frame. `-16.7 -> -13.4 dBFS (+3.3, +0.7 beyond the wrap)` is the level before and
  after, the change, and the change beyond the one the `from` section makes at its own wrap.
  `JUMP` and `CLICK` mark what the findings report.
- Each finding is one line. `FAIL` makes the exit status 1. `WARN` does so with `--strict`.
  `note` never does. A seam problem is reported once per seam (`from -> to`), with the number of
  paths that crossed it.
- Exit status: 0 when nothing failed, 1 when a check failed (or a warning, with `--strict`), 2 on a
  usage or input error (an unknown option, a file that cannot be read, a song without an adaptive
  block, a song that does not compile, a module without its manifest, a manifest the runtime
  refuses).

What fails: clipped samples in a pass, a pass or transition that could not be rendered, a
transition whose target never starts, an order over `--max-wait` (finished, or still playing
when the render stopped), a section in which no order ends within its pass's 300 s, a section no
rendered path reached, and a check in which nothing ran (no section pass finished and no order ended). What warns: a silent pass, a level jump
or click at a seam, a switch that was not exact, orders in no section, a wait that was not
measured (a pass the audio budget or the wall clock cut short included), and paths, passes or
Godot seek comparisons left unchecked (a route that did not arrive within its limit included).

### The JSON result

`--json` writes everything the report shows, and more: `coverage` (one entry per section and
level, with the muted channels), `timing` (each order's seconds in `orderSeconds`; `measured` false, `longest` null and
`atLeast` the lower bound for a pass that stopped with an order playing), `wraps`,
`transitions` (each with its `seams` and `status`: `checked`, `skipped` with a `reason`, or `error`),
`structure`, `findings` (`severity`, `check`, `message` and the sections concerned), `summary`,
`thresholds`, and `listened: false`; with `--runtime godot`, also `runtime` (below). Levels of digital silence (minus infinity dBFS) are `null`
in JSON. `checkAdaptive(songOrModule, options)` in the same file returns the same object, and
`formatReport(result)` the text.

## What it cannot tell you

- **Whether it sounds right.** Nothing is played aloud, and nobody listened. A flagged click may
  be a deliberate attack. A level jump may be the point of the transition. A section with clean
  numbers may still be wrong. Listen to the transitions it flags, and to the ones a game uses
  most.
- **Seams inside a section.** A request made while a section plays takes effect at the next
  order end, which may be any order of the section. Transitions are rendered from the end of a
  whole pass of `from`. A seam at an inner order boundary is timed (the wait) but its level and
  click are not measured.
- **Other intensities at a seam.** Seams are measured with every layer sounding. A layer muted at
  a lower intensity can hide or cause a click that this check does not see.
- **Intensity changes during a section.** Layers change instantly when the game calls
  `setIntensity`; the check renders whole passes at a fixed level.
- **Repeats.** One pass is rendered per section and level. A section whose voices change from
  pass to pass (a slow fade, a global volume slide) can differ on the second pass. The seamless
  loop export ([tools/hosted/route.js](../tools/hosted/route.js) `renderLoop`) checks that case
  for the loop section.
- **Transitions out of a section that never wraps.** A section that a jump keeps inside itself
  never ends its pass, so `renderRoute` cannot leave it. Its finished orders are timed and its
  wait is a lower bound, and paths out of it are listed as not checked.
- **The Godot wrapper.** It polls the position once per frame and does not count pattern loops
  ([adaptive-sections.md](adaptive-sections.md), Limits), so its switches can land later than
  the ones measured here. `--runtime godot` reports where that matters for a song
  ([the Godot profile](#the-godot-profile)); it is derived from the wrapper's source, not run in
  Godot.
- **Modules other than this repository's IT output.** Module input needs a manifest. Without
  readable song data (a module `it2json` cannot read, or whose order list differs), first rows
  are not checked and every level is rendered.

## The Godot profile

`--runtime godot [--fps <n>]` adds what the Godot wrapper,
[engines/godot/cozy_adaptive.gd](../engines/godot/cozy_adaptive.gd), will do with the same song.
The web runtime switches inside the audio thread on the exact frame where an order ends. The
wrapper reads the module's order and row once per game frame from the game thread and acts on
what it sees there. A song that is exact on the web can be late, or wrong, in Godot. The profile
says where, at build time.

**Derived from the wrapper's source; not run in Godot.** Godot and the godot-openmpt extension
are not part of this repository. Every rule below follows from lines of the wrapper (cited by line
number, as of this revision of the file) and, where the README already states it, from
[engines/godot/README.md](../engines/godot/README.md). What the wrapper's code does not show is
listed under [unknowns](#unknowns), not guessed. The report says so in its footer.

The profile never changes the web checks: their result is byte for byte the same with and
without it. Its findings are warnings or notes and stay apart: under a
`godot runtime (frame-polled, <fps> fps)` heading in the text report, and under `runtime` in the
JSON. With `--strict` its warnings fail too.

### What the wrapper does

| Situation | What `cozy_adaptive.gd` does | Lines |
| --- | --- | --- |
| Reading the position | Once per `_process` call (one game frame): `get_current_order` and `get_current_row`, under `AudioServer.lock()`. Nothing else is read: not the speed, the tempo or the time. Nothing runs while the player is not playing. | 269-275 |
| An order ended | When the order differs from the one the last poll saw, or the order is the same and the row is lower. Nothing else is a boundary. | 276-285 |
| After a seek | `_jump` sets `_last_order = -1`, so the next poll is always a boundary. It is spent settling: once the order is inside the section, `_settling` clears; no transition is acted on at that poll. | 240-242, 289-293 |
| When it acts | On a boundary: the queued request (`transition_to`, `_next_boundary`) first. Otherwise, when the previous poll saw the section's last order, or the module is outside the section: the rest of a via route, or the same section again. | 294-303 |
| How it starts a section | Adopts the module's own arrival without a seek when the poll sees the section's first order at row 0 or 1. Anywhere else, `_jump`: `seek(first, 0)`. The web scheduler adopts row 0 only. | 250-259, 236-247 |
| `transition_to(name, via, now)` | Queues `[via, name]` and waits for the next boundary; with `now`, or when the player is not playing, seeks at once. | 203-214, 262-266 |
| A seek | `seek(first, 0)` and the layer mutes in one lock. The stream was opened with `sync_samples` false, so the seek does not rebuild the voices the song would have at the target (README: "a section starts fresh"). The web runtime seeks with libopenmpt's default, which rebuilds them. | 32-34, 94-95, 106-108, 236-246 |
| Layers | `set_intensity` mutes every channel of each layer whose `above` is over the intensity, in manifest order, at once (`set_channel_mute_status`); a seek re-applies them. The same rule as the web runtime's `setIntensity`: no song rule follows from it. | 158-189, 245 |
| A pattern loop (`SBx`) going back | The row is lower on the same order: a boundary, as if the order had ended. The web scheduler counts the loop and ends the order only after it. | 277-283, 298; README 97-104 |
| A position jump (`Bxx`) or a break (`Cxx`) to another order | A new order: a boundary, as on the web. To the same order: a boundary only when the row is lower. At the same row (a row that jumps to itself) or a later row, nothing changes for the poll. | 282-283; README 106-112 |
| A row delay (`SEx`), a fine delay (`S6x`), a speed or tempo change, a tempo slide | Nothing: the wrapper does not time rows. They change only how long rows last, which the profile measures from the web scheduler's own rows. | 269-275 |
| A one-row section that jumps to itself | Order and row never change, so its end is never seen; a change queued there never starts. | 277-281; README 106-112 |
| A section whose last order is short | Its end is recognised only when a poll saw the last order (`previous_order == last`). A last order shorter than a frame can be skipped by the poll; when the module then jumps back into the section by itself, the end is missed. | 276, 298 |
| How late | The first poll after the boundary: up to one frame, plus however far the audio thread rendered in one go (the position read is libopenmpt's render position). Until then the order after the boundary plays; the seek cuts it. | 30-31, 269-275 |

### The rules

The profile records the rows the web scheduler plays in each section's timed pass: each row's
position, its start frame, and whether the scheduler counted an order end there. A row's length
is the gap between two row starts. Rows the row clock cannot time (row delays, tempo slides) are
found up to one 128-frame render quantum late, so their lengths are within 2.7 ms at 48 kHz;
the JSON's `shortestRow.exact` says which. `P` is one poll interval, `1 / fps`.

| Rule | Severity | Wrapper lines | Threshold | Reported |
| --- | --- | --- | --- | --- |
| `short-row` | warning | 269-275, 282-283; README 89-95 | a row shorter than `P` | the section's shortest row (order, row, ms) and how many rows are under a frame: a change can land more than a row after its boundary |
| `latency` | note | 30-31, 236-246, 269-275, 302-303 | always | per section: `P` in ms plus the mix block (unknown), and in rows at the section's fastest row |
| `settle` | warning | 240-242, 290-293 | the section's first order shorter than `P` | the first poll after a seek only settles, so that order can end unseen; for a one-order section the module plays on outside it |
| `short-last-order` | warning | 276, 298 | the last order shorter than `P`, in a section the module loops by its own jump | the wrapper can miss the section's end: a via route's next section waits another pass, `section_changed` does not fire |
| `unseen-wrap` | warning | 276-285 | a section the module loops by its own jump whose pass, less its longest row, is shorter than `P` | the poll can come back round to the order it saw at a row no lower: the wrap is not seen |
| `adopt-window` | warning (note when the section's own wrap is a seek) | 250-259 | rows 0 and 1 of the section's first order shorter than `P` together | an arrival seen at row 2 or later is re-seeked to row 0: what played plays again |
| `invisible-end` | warning | 277-283; README 106-112 | an order end on which the order stays and the row does not go down; and, without rendering, every row of a section whose own jump leads back to it (the web scheduler's `restarts` fact) | a self-jumping row or a jump forward in the same order: never seen; a queued change waits (never starts, when the section has no boundary the poll can see). A self-jumping row the pass from row 0 never plays is reported "reached only by a jump": a jump from another section can land the module there (the wrapper adopts row 0 or 1 of a first order), and it stays |
| `pattern-loop` | warning | 277-283, 298; README 97-104 | a row going back in an order without an order end (the web scheduler counted a loop) | a queued request can fire mid-order; on the section's last order the wrapper seeks back to the section's first order instead of playing the loop |
| `adopt-row-1` | note | 254-259 | the module arriving by itself at row 1 of the section's first order | the web runtime seeks to row 0; the wrapper adopts row 1 |
| `seek-voices` | note | 32-34, 94-95, 106-108; README 53-59 | the section's first order (at most 4 s) after a seek differing by 0.001 or more between sample sync on and off | rendered both ways with this repository's libopenmpt, every channel sounding: the most the two differ, and the RMS of the difference. Rendered last, with the audio the web checks left: a comparison that does not fit is listed under `not checked` with one warning |

Where the rule needs to know whether the module loops a section by its own jump, it uses what the
web scheduler did at the end of the timed pass: a section start without a seek. The `rows01Ms`,
`firstOrderMs` and `lastOrderMs` of a section are measured after a seek; a section the module
arrives at by a jump keeps the speed the order before set, which can differ.

### The JSON `runtime`

`runtime` is there only with `--runtime godot`: `name` (`godot`), `fps`, `frameMs`, `wrapper`
(the file the rules come from), `runInGodot: false`, `rules` (every rule evaluated, each with its
`wrapperLines`, `readmeLines` where the README states it, `threshold`, `severity` and the number of
`findings`, so a clean result still says what was checked), `sections` (per section: `wrap`
`adopted` or `seek`, `shortestRow`, `rowsUnderFrame`, `latency`, `firstOrderMs`, `lastOrderMs`,
`rows01Ms`, `invisibleEnds`, `loopBacks`, `seekStart`: `{ seconds, maxDiff, diffRmsDb }`, or
`{ status: "skipped", reason }` when the comparison did not fit the audio budget or the wall clock), `findings` (`severity`, `check: "godot"`,
`rule`, `message`), `unknowns`, and `summary` (`warnings`, `notes`, `renderedSeconds` for the
seek renders). The web `findings` and `summary` do not include the profile's. If the profile itself
fails, the web result is kept whole and `runtime` carries `error` and one failed check
(`godot profile failed: <reason>`), which makes the exit status 1.

### Unknowns

The wrapper and its README do not say these, so the profile reports them as unknown. Test them in
a game.

- **The audio server's mix block.** The poll reads where libopenmpt has rendered to, and the
  audio thread renders in blocks. A boundary can be seen up to a block later than one frame, and
  a seek lands that much later.
- **The output latency.** It delays when a change is heard after `transition_to` or
  `set_intensity`, not where in the music the change lands.
- **The game's real frame rate**, and its hitches: one frame that takes twice as long halves the
  effective `--fps` for that poll.
- **`sync_samples`.** The `seek-voices` rule assumes the extension's `sync_samples` is
  libopenmpt's `seek.sync_samples` (the README says it makes a section start fresh), and renders
  with this repository's libopenmpt, not the extension's 0.7.4.
- **The extension's render settings** (interpolation, stereo separation, Amiga resampler
  emulation). They change the sound, not the scheduling.
- **Speed and tempo.** Whether the extension exposes them does not matter here: the wrapper does
  not read them.

### Example

`examples/adaptive-starter/song.json` at 60 fps:

```
godot runtime (frame-polled, 60 fps): rules from engines/godot/cozy_adaptive.gd, one poll per frame (16.7 ms)
  explore  shortest row  125.0 ms (O0 R0)  a change up to 16.7 ms + mix block late (0.13 rows at its fastest)  wrap seek
  bridge   shortest row  125.0 ms (O8 R0)  a change up to 16.7 ms + mix block late (0.13 rows at its fastest)  wrap seek
  combat   shortest row  125.0 ms (O9 R0)  a change up to 16.7 ms + mix block late (0.13 rows at its fastest)  wrap seek
  rules checked: short-row, latency, settle, short-last-order, unseen-wrap, adopt-window, invisible-end, pattern-loop, adopt-row-1, seek-voices
  findings:
    note  every change lands up to 16.7 ms (one frame at 60 fps) after its order boundary, plus the audio server's mix block (unknown); ...
```

`wrap seek` means the section's last order runs on out of the section and the runtime seeks back;
in Godot the first fragment of the order after it plays before the seek (the `latency` note).
`demos/siege_engine.it` adds `seek-voices` notes for `explore` and `bridge`: after a seek, their
first 4 s differ by up to 0.11 and 0.14 between the runtimes, because the web seek rebuilds
voices the song has ringing there and the wrapper's does not.
