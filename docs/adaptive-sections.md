# Exact adaptive section changes (web)

How the web player changes sections on the exact frame where the playing order ends. The code
is [player/adaptive-sections.js](../player/adaptive-sections.js), run by the libopenmpt worklet
([player/vendor/chiptune3/chiptune3.worklet.js](../player/vendor/chiptune3/chiptune3.worklet.js)).
The tests are in [tests/runtime.test.js](../tests/runtime.test.js), under "adaptive sections".

## Messages

- `CozyAdaptive.create` loads the module with `playAdaptive` (`ChiptuneJsPlayer#playAdaptive`).
  The worklet decodes the module twice there: the audible instance and a muted probe. It also
  builds the `SectionScheduler` and `SectionRenderer`. All of this happens before any audio, so
  nothing is decoded on the audio thread while music plays. Playback stays silent until a plan
  starts a section. When the module's metadata arrives, `create` checks every manifest section
  against the module's order count and rejects a manifest whose sections reach past it, naming
  them; the scheduler ignores such a section, so a jump to it would otherwise leave silence.
  The Godot wrapper's `load_module` makes the same check and returns false.
- Plans (`setSections` → worklet `adaptive`) carry `{ sections, queue, next, jump }`. `jump`
  starts a section now (a seek); `queue` with `next: true` starts at the next order end.
- The worklet posts `{ cmd: 'section', section, order, row, frame, seeked, exact }` for each
  section start it makes, and `CozyAdaptive` updates `section` and fires `onSection` from those.
  A `jump` is reported on the main thread when it is sent.

## Why the obvious approach leaks

libopenmpt processes a row when it renders the row's first frame. Reading one frame past the
boundary, seeing the order changed, dropping the frame and seeking still leaves that row's tick 0
in the mixer (notes started, effects applied). On Siege → Night that left up to 0.089 of
difference (signal ~0.46) for ~48 ms after the siege:bridge → siege:explore boundary. The offline
test catches it.

## How a boundary is found before it is played

- **Row clock.** A row lasts speed × ⌊rate × 2.5 / tempo⌋ frames (classic tempo mode). libopenmpt
  truncates; with round() several demos were one frame off per tick. From a known row start
  (a seek, or the previous row end) the renderer reads up to the predicted row end in one read and
  checks that the row did end there.
- **Probe.** A second instance of the module, every channel muted, is read for read in step with
  the audible one (a muted read costs ~10 µs per 128-frame quantum; the whole renderer measured
  ~16 µs per quantum in Node). At each row end the probe renders the next frame first, so the
  scheduler sees the module's natural next position. If the plan wants a different section, both
  instances seek before the audible one renders that frame.
- **Rows the clock cannot time** (row delays SEx/EEx, fine delays S6x, tempo slides, any
  `play.tempo_factor` other than 1, or a tempo factor changed inside the row): when such a row can
  end its order where the plan acts, the probe steps through it one frame at a time. That is exact
  and costs more CPU on those rows. Single-frame reads measured 0.3–15 µs each across runs.
- **Divergence.** The probe is trusted only while it is in step with the audible module. After
  every read that should leave both on the same frame, it must report the same row and the same
  position in seconds (within half a frame). libopenmpt's position in seconds is the seek
  target's song time plus the frames read since, so it shows how far into the row each instance
  is: a probe played ahead alone inside a row has the same row, speed and tempo but not the same
  time. Measured: two instances read in different chunk sizes stay within 1.3e-5 of a frame
  over 490 s of Siege → Night, wraps included. Before its prediction is used at a row end, the
  probe must also have the same speed, tempo and `play.tempo_factor`. After it renders ahead,
  the audible module must still be on the row the probe left; otherwise the probe is behind. If
  any check fails (set up differently, or moved or played alone), or libopenmpt has no position
  in seconds to compare, the renderer stops reading it. Section changes are then made after the chunk they happen in (late by at most a quantum) and
  reported with `exact: false`, until a seek puts both instances on the same row again. Settings
  that change timing (`setTempo`, `selectSubsong`, `setPos`, `setOrderRow`, `repeatCount`) are
  applied to both instances.

## Order ends and pattern loops

An order ends when the order changes, or the same order starts again (a song wrap, or a jump to
the pattern's own order, which is how a module loops a section natively). A pattern loop (IT
SBx, MOD/XM E6x) going back is not an order end: the scheduler counts the loop, and only the pass
that falls out of it ends the order.

- **A row that jumps to itself** (a one-row pattern with B to its own order, a B and C to the
  row's own position, or the one row of a one-order song wrapping) starts again at the same order
  and row, so no change of position shows it. At the row clock's predicted end, when the probe's
  first frame is still on that row and `libopenmptRows(...).restarts` says the row's own jump leads
  back to it, the renderer reports the row as started again (`SectionScheduler#observe` with
  `restart`), and the order ends there: a one-row section hands over to a queued section at its
  row end, exactly. The destination follows libopenmpt (verified by rendering): a C past the
  last row of the pattern it leads to goes to row 0 (B00 C01 on a one-row pattern restarts it),
  and on one IT row a B cancels an SBx loop in an earlier channel (the row restarts at once, the
  loop is not counted) while an SBx after the B loops first. An untimed row (a row delay, say)
  just before such a row is stepped through frame by frame, so the clock times the row after it.
  A self-jumping row which the clock cannot time itself is never seen to end.

- **S00** (IT) repeats the channel's last non-zero S command, so S00 after SB1 is a loop and
  S00 after SE1 a row delay. The scheduler keeps that memory from the rows it sees play. After a
  seek, libopenmpt takes the memory from replaying the song from its start (its GetLength), not
  from what played before the seek. So `memoryAt` follows the same path: from order 0, through
  position jumps and pattern breaks, to the first entry of each order, then down the pattern to
  the row. Measured: after order 1's SE1 played, a seek to order 2 still recalls the SB1 the path
  from the start ends on. A position the path from the start never reaches gets the memory from
  that order's own rows only. S3M's shared effect memory is not modelled. Finding out whether a
  module uses S00 reads every pattern cell once while the module loads, before any audio: about
  30–45 ms for the merged Siege → Night demo in Node, a few ms for a single song.
- **Seeks restart loop counting**, as they do in libopenmpt: `set_position_order_row` clears its
  pattern-loop state, and so does `SectionScheduler#moved`.

## Offline renders: routes and seamless loops

The hosted build renders adaptive exports with the same code
([tools/hosted/route.js](../tools/hosted/route.js)): `renderRoute` plays a route (each step's
section `repeats` times, layers muted per step by intensity as `CozyAdaptive#setIntensity` does)
and `renderLoop` the intro and one pass of the loop section. Each sets up the audible module and
the muted probe as the worklet does, posts the plan the runtime would (`jump` the first section,
`queue` the rest) and renders 128-frame quanta through `SectionRenderer`, so its section starts
are the worklet's, frame for frame, and so is its audio. `SectionRenderer#onStart` (unset in the
worklet) is how they act on a boundary: it runs after the order's last frame and before the next
section's first, where the route changes the channel mutes or, after the last pass, stops.

- **Seamless loops.** `renderLoop` plays the intro, then the loop section twice, and puts the
  loop points on the second pass, which ends the file; a route's `loop-seam` loops a last pass that
  follows a pass of the same section (adding one when the last step plays it once). After a wrap
  the file plays exactly what the module plays after that pass: the same seek rebuilds the same
  channels, or the module's own jump carries the same voices over. Measured on Siege → Night,
  Night Bus and Siege Engine: identical to the bit over a whole pass. Looping the first pass
  instead would not be: it follows the intro or the song's first seek (0.08–0.10 of difference).
  This needs the section in the same state after every pass: a seek restart always is; a restart
  by the module's own jump is not when a global volume slide, a random effect or other state that
  keeps changing carries across it. The cost is one more pass in the file. The seam is checked,
  not assumed: the first 0.1 s after the wrap must equal the module's own next pass within 2^-12.
  Voices that still change from pass to pass (a new note action of fade with a slow fadeout, a
  long release from the intro) fail it; then the third and fourth passes are tried, and the first
  that matches ends the file. None matching is RenderError code 'seam', and the build refuses.
- **Ring-out.** A seek cannot carry the route's voices anywhere: libopenmpt rebuilds the channels
  at the target from the song's start (`seek.sync_samples`, its default, which the runtime uses)
  or, with that off, cuts them (measured: a seek to an empty order keeps nothing of a ringing
  note). So `ringOutCheck` (tools/hosted/route.js) follows the route's last section in the song
  data to its last row:
  - when that section is the order list's last and its last row has no jump, the module flows by
    itself into empty patterns appended to the song (`withEmptyRows`): a true release, with every
    effect stopping on the next row, and the audio before it exact;
  - otherwise the last row is held (renderModule's mechanism). A held row without per-tick effects
    renders what empty rows render (within 1e-6). Its vibratos, tremolos and panbrellos make a
    natural ring and are allowed with a note. A retrigger, tremor, arpeggio or slide on a channel
    that may still sound would stutter or run away, and the hosted build refuses that ring-out
    before building. A channel counts as silent only after a cut (`^^`, or an SCx that fires) with
    nothing later in the pass that could revive it; a pass that cannot be followed is refused. `fade` takes the same paths for a tenth of a second.

## Tests

- A fake two-instance libopenmpt tags every frame with its order and row. It checks transitions
  requested mid-order and in the last quantum before a boundary, routes, module-jump adoption,
  and rows the clock cannot time.
- Real libopenmpt fixtures, each checked against a plain libopenmpt instance stepped one frame at
  a time:
  - pattern loops (12 and 16 rows), and a seek after a loop;
  - S00 recall through a jump that skips an order with SE1, after that order played, and after a
    seek;
  - a tempo factor set before the first section, and one changed inside an order's last row;
  - a misconfigured, moved or played-ahead probe, faster or slower, on timed rows and on a row
    delay: each change is late by at most a quantum and reported `exact: false`;
  - silence before the first section;
  - rows that jump to themselves (tests/adaptive-contract.test.js): a one-row section's restarts
    and its hand-over to a queued section, through SectionRenderer, the worklet processor and
    `renderRoute`.
- The hosted route and loop renderers against the worklet on Siege → Night: the same plan gives
  the same section-start frames, the same end frame and the same audio (to 1e-6). A seamless
  loop of Siege → Night, Siege Engine and Night Bus wraps into the worklet's own continuation for a second (to
  1e-6). Intensity, the ring-out paths and checks, and the build's recipes are in
  tests/route.test.js.
- Offline Siege → Night, through the worklet processor itself. The expected boundary frames come
  from order lengths measured on a separate plain instance and the plan rules, not from the
  renderer's reports. The audio then matches, to 1e-5, an oracle that seeks before each of those
  frames.

## Limits

- A row that ends earlier than its speed and tempo say (modern tempo mode, or an effect that is
  not modelled) is switched late and reported with `exact: false`.
- A seek still resets the channels, so audition transition attacks.
- A row that jumps to itself is seen to end only where the row clock times it: one with a row
  delay, fine delay or tempo slide on that row itself, any row under a tempo factor other than 1,
  or after the probe diverged, restarts unseen, and a queued section waits until something moves
  the module (no change is made, so none is reported, exact or late).
- The Godot wrapper (engines/godot) polls order/row once per frame, so a change lands on the
  first frame that sees the boundary, not on the boundary's own audio frame. An order ends there
  on a new order, or on the same order again from a lower row; a section start adopts the
  module's own arrival at the section's first order (rows 0–1, as the poll can see it a row
  late) without a seek, and seeks otherwise, as `SectionScheduler#_start` does.
  It does not count pattern loops: an SBx loop back looks like an
  order end, so a queued change can fire mid-order and a loop on a section's last order restarts
  the section. It cannot see a row that jumps to itself (a one-row self-looping section) end, so
  a change queued there waits; `transition_to(name, "", true)` (now) still jumps.
- `OfflineAudioContext`: a plan posted right before `startRendering()` can reach the worklet only
  after the render is done. Post it from `ctx.suspend(t)` instead.
