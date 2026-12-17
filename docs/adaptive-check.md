# Checking an adaptive song

`tools/adaptive-check.js` plays an adaptive song the way a game would and reports what it
measured. A plain render only reaches what plain playback reaches, so combat themes, bridges and
regions a game jumps to are otherwise never rendered. This tool renders each of them at every
intensity level, times the wait for a section change, and renders transitions between sections.

```sh
node tools/adaptive-check.js songs/<name>.json                 # a song with an adaptive block
node tools/adaptive-check.js build/<name>.it                   # a module and the .cozy.json beside it
node tools/adaptive-check.js demos/iron_lantern.it demos/iron_lantern.cozy.json --max-wait 5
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
these does not compile in the first place. A check in which nothing ran (every pass skipped)
fails.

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

A path stops being rendered when the audio rendered for transitions would pass `--max-seconds`,
or when the wall clock passes `--max-wall`. Every path that was not rendered is listed under
**not checked** with the reason, and a warning counts them. An unchecked path never disappears
from the report.

## Options and thresholds

| Option | Default | Meaning |
| --- | --- | --- |
| `--max-wait <s>` | none | A section whose longest order lasts longer fails. Without it the waits are reported only. |
| `--via <section>` | none | Also route transitions through this section (repeatable). |
| `--max-seconds <s>` | 1800 | Audio rendered for transitions before the rest are skipped. |
| `--max-wall <s>` | 120 | Wall clock for the whole check; passes and paths after it are skipped. |
| `--silence-db <dB>` | -70 | A pass whose RMS is below this is effectively silent. |
| `--jump-db <dB>` | 12 | A transition seam whose level change goes this far beyond the `from` section's own wrap is flagged. |
| `--click <amount>` | 0.05 | The smallest discontinuity at a seam sample that is flagged as a click. |
| `--json [file]` | | The full result as JSON, to a file, or to stdout with `-` or no value (then no text report). Put it after the input, or write `--json=-`. |
| `--strict` | | Warnings fail too. |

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
when the render stopped), a section in which no order ends before the render stops, a section no
rendered path reached, and a check in which nothing ran. What warns: a silent pass, a level jump
or click at a seam, a switch that was not exact, orders in no section, a wait that was not
measured, and paths or passes left unchecked (a route that did not arrive within its limit
included).

### The JSON result

`--json` writes everything the report shows, and more: `coverage` (one entry per section and
level, with the muted channels), `timing` (each order's seconds in `orderSeconds`; `measured` false, `longest` null and
`atLeast` the lower bound for a pass that stopped with an order playing), `wraps`,
`transitions` (each with its `seams` and `status`: `checked`, `skipped` with a `reason`, or `error`),
`structure`, `findings` (`severity`, `check`, `message` and the sections concerned), `summary`,
`thresholds`, and `listened: false`. Levels of digital silence (minus infinity dBFS) are `null`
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
  the ones measured here.
- **Modules other than this repository's IT output.** Module input needs a manifest. Without
  readable song data (a module `it2json` cannot read, or whose order list differs), first rows
  are not checked and every level is rendered.
