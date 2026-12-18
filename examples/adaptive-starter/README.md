# Adaptive starter

A small browser scene whose music follows the player, with the music's source beside it. You
carry a lantern around a field while shapes drift past. The nearer they come, the higher the
music's intensity and the more layers sound. Now and then one shape turns toward the lantern; if
it touches, the music moves to combat through a one-bar bridge, and the shape is driven off. Live
at <https://tracker.coze.org/examples/adaptive-starter/>.

The page makes two runtime calls, and shows each one as it makes it:

```js
music.setIntensity(0.45);                      // which layers sound
music.transitionTo('combat', { via: 'bridge' }); // which section plays next
```

## Files

| File | What it is |
|---|---|
| `song.gen.js` | The cue's source: a generator script. The plan is the comment at the top. |
| `song.json` | What the generator writes. Do not edit it by hand. |
| `song.it`, `song.cozy.json` | The built module and its adaptive manifest, checked in so the page needs no build step. |
| `starter.js` | The scene. At the top: `musicFor` (game state in, `{ intensity, section }` out), `mayRequest` (the rule against flapping), `calmFor` (a touch always brings combat) and `steer` (the runtime calls). Then the game, one run's state and `readout` (what the panel shows), then drawing and input. |
| `index.html` | The page. It loads the runtime from `../../player/cozy-adaptive.js` and nothing from the network. |

## Run it

From the repository root:

```sh
python3 tools/serve.py 8123
```

Open <http://127.0.0.1:8123/examples/adaptive-starter/> and press Start. Move with the arrow keys
or W A S D while the field has focus, or drag on the field (mouse, pen or touch). Browsers block
audio worklets on `file://` pages, so the page has to be served.

## The scene's rules

These are on the page too:

1. Shapes drift across the field. The nearer the nearest one comes, the higher the intensity,
   and the more layers sound. The lantern's glow marks where shapes start to count.
2. Now and then one shape turns toward the lantern (◈). Step aside: it gives up after 12 seconds.
3. A shape that touches the lantern starts combat, through a one-bar bridge. The lantern drives
   it off (◇) and it leaves the field.
4. A touch always brings combat, even when rule 5 makes it wait. Once combat plays, it ends 4
   seconds after the latest of: combat starting, the last touch, the driven-off shape leaving the
   field. Then explore returns.
5. The music changes only at a bar line, every 2 seconds. Once a change is requested, no other is
   sent until it has arrived and the new section has played for 6 seconds: *Next* says what is
   waiting. A return to explore that falls due during the wait is sent when the wait ends, unless
   the lantern is touched again.

A visitor who does nothing hears explore for 20 seconds or more, the intensity rising and falling
as shapes pass, then a combat of about 8 to 14 seconds, then explore again, and so on.
`tests/adaptive-starter.test.js` plays five minutes of that with fixed seeds and checks the time
in each section, the intensity's range and every runtime call. Rule 5 is `mayRequest`: a request
for the section playing or pending is never sent, and a contrary request waits until the first
has arrived and held. Without it, a shape grazing the lantern just as combat was ending would ask
for explore and then combat again within a second, before explore could even start. Rule 4 is
`calmFor`: a touch is an event, not a state, so until combat has been heard after it there is no
calm, and a combat request that rule 5 holds is never dropped because the shape left early.

## The cue

Lantern Field, written for this example. Tonic D, 120 BPM, speed 6: a row is 0.125 s and every
pattern is one 16-row bar of 2 s.

| Section | Orders | Bars | Harmony |
|---|---|---|---|
| `explore` (the loop) | 0–7 | 8 | D dorian: Dm G7 Dm Am, Dm G7 C Dm |
| `bridge` | 8 | 1 | Bb then A: brings in D minor's B flat and stops on the dominant |
| `combat` | 9–16 | 8 | D minor: Dm Bb C A, Dm Bb Gm7 A |

| Layer | Channels | Sounds at intensity | Plays |
|---|---|---|---|
| `bed` | 0, 1 | 0 and up | two pad voices |
| `bass` | 2 | 0.25 and up | held roots in explore, plucked eighths in combat |
| `drums` | 3, 4 | 0.5 and up | half time in explore, driving in combat |
| `lead` | 5 | 0.75 and up | the tune: kalimba in explore, brass in combat |

A transition starts at the next bar line, so the longest wait is **2 s**. Combat's first bar
comes one bridge bar later: at most 4 s after the touch. Going back to explore waits at most 2 s.
Every bar starts each channel with a note or a cut, so any bar line is a clean place to change.

## Three places to edit

1. **A note in the tune.** In `song.gen.js`, the `EXPLORE` and `COMBAT` tables hold one line per
   bar: the chord, the two pad notes, and the lead as `[row, note, rows]`. Change the first
   explore bar's last note, `[12, 'D-6', 4]`, to `[12, 'A-5', 4]`, say, then rebuild (below).
   Keep notes on rows 0, 4, 8 and 12 in the bar's chord; `tools/lint.js` warns about clashes.
2. **A layer threshold.** In `song.gen.js`, the `adaptive.layers` list at the bottom. Raise
   `drums` from `above: 0.5` to `above: 0.7` and the drums wait until the shapes are closer.
   Rebuild, then reload the page.
3. **The game-to-music mapping.** In `starter.js`, `TUNING` and `musicFor`. `far` and `near` set
   the distances that map to intensity 0 and 1; `calmSeconds` is how long combat lasts after the
   latest of combat starting, the last touch and the driven-off shape leaving; `holdSeconds` is the least time a section plays before another
   change is requested. `musicFor` is a plain function, so you can change the rule (count the
   shapes in range instead of the nearest one, say) without touching the drawing. `SCENE` sets
   the game's own pace: how fast shapes move, when one turns toward the lantern. No rebuild:
   reload.

## Rebuild

From the repository root:

```sh
node examples/adaptive-starter/song.gen.js
node tools/json2it.js examples/adaptive-starter/song.json examples/adaptive-starter/song.it
```

The first command writes `song.json`; the second writes `song.it` and, beside it,
`song.cozy.json`. Commit all four files with the generator. `tests/adaptive-starter.test.js`
regenerates them and fails if the checked-in copies differ.

## Check a change

```sh
node tools/lint.js examples/adaptive-starter/song.json --strict
node tools/render.js examples/adaptive-starter/song.it --stats-only
node --test tests/adaptive-starter.test.js
```

Lint should report no errors and no warnings. The render's peak should stay below 1.0 with no
clipped samples. The test renders each section at the lowest and highest intensity through the
runtime's own section code. `node tools/analyze.js examples/adaptive-starter/song.it --pattern 8`
prints the bridge as a pattern grid. None of these tell you whether it sounds good: listen.

## In Godot

The same `song.it` and `song.cozy.json` work with the Godot wrapper. Follow
[engines/godot/README.md](../../engines/godot/README.md) to install it, copy both files into
your project, and make the same calls:

```gdscript
music = CozyAdaptive.create(self, "res://music/song.it", "res://music/song.cozy.json")
music.set_intensity(intensity)
music.transition_to("combat", "bridge")
```

Port `musicFor`, `mayRequest` and `calmFor` to GDScript as they are: they only read a distance, a count
and two timers. Feed `arrive` from the wrapper's `section_changed` signal.

Nobody has listened to this cue yet. Lint, levels and renders check it; they do not judge it.
