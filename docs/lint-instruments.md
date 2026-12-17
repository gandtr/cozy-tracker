# What the lint simulates for IT instruments

A song whose samples carry IT instrument settings (`samples[i].instrument`, see README "IT
instruments") is written in instrument mode. Every sample then plays through an instrument: its
own, or a default one (new note action cut, no envelopes, fadeout 0) that plays like the plain
sample. In instrument mode the lint's voice simulation (`tools/analysis-core.js`, with the rules in
[tools/instrument-voices.js](../tools/instrument-voices.js)) follows the instrument tick by tick,
so its warnings about what is sounding (clashes, the voice budget, a looped sample left
unattended, a note ringing past the end, `==` that does not stop a note) see the same voices
libopenmpt plays.

A song without instrument settings is analyzed exactly as before. `tests/lint-instruments.test.js`
holds the report of every such song in the repository, and of every song the test suite
analyzes, to what the lint printed before instruments were simulated.

## Timing

Ticks count from the tick a note starts (tick 0). At speed 6 a row is six ticks; at tempo 125 a
tick lasts 20 ms. A voice sounds on a tick when its sample is still playing, its channel volume is
above 0, its volume envelope is above 0 there and its fade has not reached 0.

### Volume envelope

- The level on tick `t` is the envelope at position `p`, linear between points (value / 64). A
  new note starts at position 0, so an envelope that starts at 0 is silent on the note's first tick.
- After each tick the position moves on by one. While the note is held (no note off yet) a
  sustain range sends it back to the range's first point once it passes the last; otherwise a loop
  range does the same. Without either it stops at the last point.
- One tick after the position reaches the last point the envelope has ended. If the last value is
  0 the voice is gone (it was already silent there). Otherwise the fade starts.
- A sustain or loop range whose points are all 0 holds the voice silent: it sounds nowhere and
  never warns as ringing.

### Fadeout

- Once a voice is fading, every tick takes `fadeout` / 1024 of its level away, starting on the tick
  the fade begins. With fadeout `f` the voice is silent `ceil(1024 / f)` ticks later, after which
  it is gone. With fadeout 0 a fading voice keeps its level forever.
- The fade starts at a note off without a volume envelope, at a note off with a looping envelope
  if the fadeout is not 0, when the volume envelope ends above 0, and with NNA or DCA `fade`.

### Note off and note cut

- `==` releases the note: the envelope leaves its sustain and runs on, and the fade starts as
  above. If the note will still sound for ever (a looped sample with fadeout 0 and no volume
  envelope, an envelope that loops, or one that ends above 0), the lint warns `keyoff`.

### Past the end

A looped voice still playing when the song ends warns `end` if it rings on for ever, or if its
envelope or fade ends it only more than `maxRing` rows (16; and 96 ticks) after the end. That
warning says how long it rings: the ticks its envelope still has to run to its last point (and a
tick more, then the fade, when that point is above 0), or `ceil(fade / fadeout)` once it fades.
- `^^` and `SCx` stop the channel's own voice at once.
- Neither touches the channel's background voices.

### New note actions

When a note (not a portamento) starts on a channel whose voice still plays, that voice's
instrument decides what happens to it:

| `nna` | the old voice |
| --- | --- |
| `cut` | stops |
| `continue` | goes on in the background as it was |
| `off` | goes on in the background with a note off |
| `fade` | goes on in the background, fading |

A background voice keeps its own pitch, volume, envelope and fade. The channel's effects no longer
reach it, nor do `==`, `^^` or `SCx`. It ends when its sample, its envelope or its fade ends it.
Background voices count toward everything the lint checks: they clash (named as `ch0
(background)`), take part in the voice budget, warn as unattended or as ringing past the end, and
across a loop seam.

### Loop seams

Where playback jumps back to rows it has played, the rows after the seam play again with the
state carried across it. Every voice that crossed is followed there, into the background too when
a new note moves it. If a voice that rings on for ever crossed with a new note action other than
`cut`, the replay plays one whole pass, back to where the seam leads, and a channel that has more
voices ringing on there than at the seam warns `pileup`: every pass adds one, and IT plays them
all (a looped C-5 with NNA continue and `B00`: one voice, then two, three, ...).

### Duplicate check and action

Before the new note action, every voice on the channel (its own and its background voices) whose
instrument has a duplicate check is compared with the new note. Every check needs the same
instrument; with one instrument per sample `sample` and `instrument` are the same check, and `note`
also needs the same note. A duplicate gets the instrument's `dca`: `cut` stops it, `off` gives it a
note off, `fade` starts its fade. A `cut` on the channel's own voice also sets the channel volume
to 0, so a repeated note written without an instrument number plays silent (an instrument number,
or a `vNN`, sets the volume again).

### An instrument number alone

An instrument number without a note, for the last note's instrument, on a channel where no voice
plays (its sample ended, or its envelope or fade silenced it), plays the last note again from the
sample's start, envelope and fade from the top, unless `==` released it or `^^` cut it. After
`SCx` it starts the note again too (as in sample mode). A voice still playing goes on unchanged. A voice
that is still sounding goes on unchanged (its volume is set from the instrument as before).

## Partial: reported, not simulated

These appear as `PARTIAL` lines (the report's `limitations`); `lint --strict` fails on them unless
`--allow-partial` names them after a render has checked the song.

- **Pitch envelopes** (`pitchenv` without `filter`, with any point not 0): clash checks use the
  written note. `--allow-partial pitchenv`.
- **Filter envelopes** (`pitchenv` with `filter: true`): the filter may quieten a voice the lint
  counts as sounding. `--allow-partial filterenv`.
- **An instrument number alone that names another instrument** than the playing voice's.
- **More than 64 background voices at once** (see below).
- As before: the effects and volume-column effects the lint does not simulate (`G` and `g`
  portamento included, which keep the playing voice and its envelope here), and sustain-loop
  release tails.

Pan envelopes never change whether a voice sounds and are ignored.

## The bound on background voices

IT keeps up to 256 voices. The lint simulates at most 64 background voices at once
(`MAX_BACKGROUND_VOICES`); past that the quietest one leaves the simulation and a limitation says
so. Each tick therefore works on at most the channel count plus 64 voices. A row's entry state,
which the analysis keeps for every row when a song has section starts to replay, holds the
background voices as a 64-bit digest, so they do not multiply what it keeps per row. In instrument
mode the report's `metrics` add `backgroundVoices` (the most at once) and `voiceTicks` (the voices
simulated, tick by tick).

## Checked against libopenmpt

Each behaviour above is a test that builds a module through the normal compile path, renders
channel 0 solo with libopenmpt (a held note on channel 1 is muted), and marks a row as sounding when
its RMS is over 1% of a full sine. The simulation must give the rows the IT arithmetic predicts,
and every row where the render disagrees must sit beside a row where the simulation changes. The
measured rows (tempo 125, speed 6, 32 rows):

| case | simulated | rendered |
| --- | --- | --- |
| sustain, then `==` into a fading envelope | 0–9 | 0–9 |
| envelope ending at 0, no note off | 0–4 | 0–4 |
| envelope ending above 0, then fadeout 32 | 0–7 | 0–7 |
| NNA cut | 0–4 | 0–5 |
| NNA continue | 0–31 | 0–31 |
| NNA continue, the envelope ends the background voice | 0–9 | 0–9 |
| NNA off | 0–7 | 0–7 |
| NNA fade, fadeout 32 | 0–9 | 0–9 |
| NNA fade, fadeout 0 | 0–31 | 0–31 |
| DCT note, DCA cut, repeated note | 0–4 | 0–5 |
| DCT note, another note | 0–31 | 0–31 |
| DCT instrument, DCA off | 0–7 | 0–7 |
| DCT sample, DCA fade | 0–9 | 0–9 |
| DCT note, DCA cut, repeat without instrument number | 0–3 | 0–4 |
| looping envelope, `==`, fadeout 0 | 0–31 | 0–31 |
| `==` with NNA continue leaves the background voice | 0–31 | 0–31 |
| `==` with NNA cut | 0–6 | 0–6 |
| instrument number alone after the envelope ended | 0–1, 8–9 | 0–1, 8–9 |
| instrument number alone after `SCx` | 0–2, 4–11 | 0–2, 4–11 |
| instrument number alone after a one-shot ended | 0–4, 8–12 | 0–4, 8–12 |
| instrument number alone after `==` | 0–1 | 0–1 |
| the README pad (`pad.warm`, NNA off, fadeout 16) | 0–11, 16–24 | 0–11, 16–24 |

Also checked: voices per pass on a looping pattern (libopenmpt's own count of playing voices:
NNA continue 1, 2, 3, 4, 5, 6; cut, or an envelope ending within the pass, 1 each pass; one ending
a pass later 1, 2, 2, 2), the length of a tail past the end (a ring-out render rings 18 and 12 rows
where the lint counts 18 and 12, and is still loud 7 s after the end of a pad whose envelope ends on
tick 9999), and a restart under a note on another channel, which clashes.

The one-row differences are hard cuts on a row's first tick: the render's short volume ramp
leaves a little signal in that row. A ring-out render also confirms that the looping envelope
still sounds after the song's end, where the lint warns, and that the envelope ending at 0 does
not. None of this was listened to: the reference is the measured signal.
