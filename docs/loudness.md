# Loudness

Peak and RMS say how big a waveform is. They do not say how loud it sounds: a bass line and a
hi-hat with the same RMS are heard at very different levels. `tools/loudness.js` measures loudness
the way broadcast and streaming do, after ITU-R BS.1770 and EBU R 128, so that a set of cues written
for one game can be checked for the one that is too loud or too quiet.

A measurement is not a listening test. It tells you where to look; it does not tell you that a cue
sounds right. Nothing in this repository plays audio aloud, so say whether anyone listened.

```sh
node tools/render.js build/<name>.it --stats-only    # adds a loudness line after the peak/RMS line
node tools/loudness.js build/a.it build/b.it c.wav   # a table comparing cues
node tools/loudness.js build/*.it --target -18       # distance from a target, and the gain to reach it
node tools/loudness.js build/*.it --tolerance 1.5 --json
```

## The numbers

| Number | Unit | What it is |
| --- | --- | --- |
| integrated | LUFS | The loudness of the whole cue: one number to compare cues by. Quiet stretches (below −70 LUFS, and more than 10 LU under the cue's own level) are left out, so a cue's silences and fade-outs do not drag it down. |
| short-term max | LUFS | The loudest 3 seconds. How hard the loudest passage hits. |
| momentary max | LUFS | The loudest 400 ms (in `--json` and the module API). How hard the loudest hit lands. |
| range (LRA) | LU | How much the loudness moves over the cue, in the EBU's sense: the spread between its quieter and louder 3-second stretches (10th to 95th percentile), ignoring silence and the quietest background. A steady loop reads near 0; a cue that builds from quiet to loud reads 10 or more. In `--json` and the module API. |
| true peak | dBTP | The highest point of the waveform between the samples, estimated by 4× oversampling. It can be above the sample peak, and above 0 dBTP even when no sample clips, which is where a later resampler or encoder can clip. |
| sample peak | dBFS | The largest sample, as `render.js` already reports it (there as a linear value and in dBFS). |

LUFS is a level relative to digital full scale: −23 LUFS is quieter than −14 LUFS by 9 LU, and an
LU is a decibel. A full-scale 1 kHz sine on both stereo channels reads about 0 LUFS; at −23 dBFS it
reads −23 LUFS.

When a number cannot be measured it is `-inf` (`null` in JSON):

- under 400 ms there is no gating block, so no integrated or momentary loudness (`status: "short"`);
- when no 400 ms block is above −70 LUFS the cue is silent as far as the standard is concerned
  (`status: "silent"`);
- under 3 s there is no short-term window, so no short-term maximum and no range.

## What it follows

The texts worked from are ITU-R BS.1770-5 (11/2023), EBU Tech 3341 (2023) and EBU Tech 3342 (2023).

- **K-weighting**, BS.1770-5 Annex 1, Tables 1 and 2: the head-shelf pre-filter and the RLB high-pass.
  The tables give coefficients for 48 kHz only and ask other rates for "the same frequency
  response". The two 48 kHz biquads are solved back into the bilinear-transform parameters they were
  made from (corner frequency, Q, and the gains at DC, in the band and at the top) and rebuilt for
  the actual rate. At 48 kHz this gives the published coefficients exactly.
- **Channel weights**, Table 3: left and right 1.0. A mono input is one channel of weight 1.0, so it
  reads 3.01 LU under the same signal on both stereo channels. Modules always render in stereo;
  this matters only for mono WAVs.
- **Gating**, eqs. (3) to (7): 400 ms blocks every 100 ms (75% overlap), the absolute gate at
  −70 LUFS, then the relative gate 10 LU under the absolute-gated level. An incomplete block at the
  end is dropped.
- **Momentary and short-term loudness**, Tech 3341 §2.2: sliding rectangular windows of 400 ms and
  3 s, ungated. The maxima are taken at every sample position where a whole window fits.
- **Loudness range**, Tech 3342 §3.1 and its reference implementation: short-term loudness every
  100 ms, gated at −70 LUFS and at −20 LU relative, then the 95th minus the 10th percentile.
- **True peak**, BS.1770-5 Annex 2: 4× oversampling with the Annex's 48-tap, 4-phase FIR, in
  floating point (so without its 12.04 dB headroom step). The reported true peak is never below
  the sample peak, since the waveform passes through its samples. The signal is taken to have
  silence before its first sample and after its last, so an over between the final samples (or the
  first ones) is counted; everything else ends at the last frame, and an incomplete 400 ms block
  there is dropped, as BS.1770 says.

Not implemented: the 5.1 and object-based parts of BS.1770 (Annexes 3 and 4) and the BS.1771
exponential "momentary" meter. The input is mono or stereo.

## How exactly

`tests/loudness.test.js` synthesizes the EBU minimum-requirements signals (the EBU's own WAV files are
not in the repository) and checks each against the published tolerance. At 48 kHz:

| Test | Signal | Expected | Measured |
| --- | --- | --- | --- |
| Tech 3341 #1 | 1 kHz stereo sine, −23 dBFS, 20 s | M, S, I −23.0 ±0.1 | −22.993 |
| Tech 3341 #2 | as #1 at −33 dBFS | M, S, I −33.0 ±0.1 | −32.993 |
| (calibration) | as #1 at −40 dBFS | I −40.0 ±0.1 | −39.993 |
| Tech 3341 #3 | 10 s −36, 60 s −23, 10 s −36 dBFS | I −23.0 ±0.1 | −23.014 |
| Tech 3341 #4 | #3 with 10 s at −72 dBFS each side | I −23.0 ±0.1 | −23.014 |
| Tech 3341 #5 | 20 s −26, 20.1 s −20, 20 s −26 dBFS | I −23.0 ±0.1 | −22.979 |
| Tech 3341 #9 | (1.34 s −20, 1.66 s −30) × 5 | S −23.0 ±0.1 | max −22.986 |
| Tech 3341 #10 | i·0.15 s silence, 3 s at −23, 1 s silence | max S −23.0 ±0.1 | −22.993 for every i |
| Tech 3341 #12 | (0.18 s −20, 0.22 s −30) × 25 | M −23.0 ±0.1 | max −22.960 |
| Tech 3341 #13 | i·20 ms silence, 400 ms at −23, 1 s silence | max M −23.0 ±0.1 | −22.994 for every i |
| Tech 3341 #15 | fs/4 sine, 0.5 FFS, 0° | −6.0 +0.2/−0.4 dBTP | −6.021 |
| Tech 3341 #16 | fs/4 sine, 0.5 FFS, 45° (samples at −9.03 dBFS) | −6.0 +0.2/−0.4 dBTP | −5.976 |
| Tech 3341 #17 | fs/6 sine, 0.5 FFS, 60° | −6.0 +0.2/−0.4 dBTP | −6.313 |
| Tech 3341 #18 | fs/8 sine, 0.5 FFS, 67.5° | −6.0 +0.2/−0.4 dBTP | −6.026 |
| Tech 3341 #19 | fs/4 sine, 1.41 FFS, 45° | +3.0 +0.2/−0.4 dBTP | +3.029 |
| Tech 3342 #1 | 20 s at −20 then −30 dBFS | LRA 10 ±1 | 10.000 |
| Tech 3342 #2 | −20 then −15 dBFS | LRA 5 ±1 | 5.000 |
| Tech 3342 #3 | −40 then −20 dBFS | LRA 20 ±1 | 20.000 |
| Tech 3342 #4 | −50, −35, −20, −35, −50 dBFS | LRA 15 ±1 | 15.000 |

The tests use 1000 Hz where the standard's reference is 997 Hz. BS.1770's −0.691 offset cancels the
K-weighting at 997 Hz exactly (this implementation's filter and offset sum to 0.0000 dB there); at
1000 Hz the filter gives 0.0067 dB more, which is the −22.993. Cases #3 to #5 have their expected values worked out from the gating
definition in comments in the test. Cases #6 to #8 (5.0-channel and the EBU's programme
recordings) and the true-peak cases #20 to #23 (a single period of fs/4 built at 4× and filtered
down) are not tested. For case #9 only the maximum is checked, not that the short-term reading
stays constant.

**Other sample rates.** A biquad cannot hold the shelf's shape close to the Nyquist frequency, so
the 1 kHz reading drifts at low rates. The same −23 dBFS tone reads:

| Rate | 8 kHz | 11.025 kHz | 16 kHz | 22.05 kHz | 32 kHz | 44.1 kHz | 48 kHz | 96 kHz | 192 kHz |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| LUFS | −23.195 | −23.097 | −23.040 | −23.015 | −23.001 | −22.994 | −22.993 | −22.989 | −22.988 |

So it is within the EBU's ±0.1 LU from 16 kHz up. Measure at 44.1 or 48 kHz; `render.js` and the cue
table render at 48 kHz unless told otherwise.

## Comparing a game's cues

Build every cue, then put them in one table. Four of the demos, for example:

```sh
node tools/loudness.js demos/paper_hearts.it demos/lantern_walk.it demos/pixel_rain.it demos/neon_glow.it
```

```
cue                    seconds  integrated LUFS  short-term max LUFS  true peak dBTP  vs median LU
demos/paper_hearts.it    71.31            -15.1                -13.8            -4.5          +1.4
demos/lantern_walk.it    32.61            -18.6                -17.5            -5.6          -2.0  OUTLIER
demos/pixel_rain.it      40.10            -17.5                -14.9            -6.1          -1.0
demos/neon_glow.it       53.86            -15.6                -13.9            -5.0          +1.0

median: -16.6 LUFS; tolerance ±2 LU
1 outlier(s): demos/lantern_walk.it
```

(`lantern_walk` is 2.04 LU under the median, just past the default tolerance; the table rounds it.)

- By default each cue is compared with the **median** of the set: the cues are meant to sit at one
  level, and the median ignores a single stray cue. `--target <LUFS>` compares with a fixed level
  instead and adds the **gain** in dB that would bring each cue to it.
- `--tolerance <LU>` (default 2) is how far from the median or target a cue may be before it is
  flagged. A cue flagged, or one that cannot be measured (silent, under 400 ms), makes the exit
  code 1, so the table can run in a check.
- `--json` gives every number, including momentary maximum, loudness range and sample peak.
- WAV files (mono or stereo) are measured at their own rate. Modules are rendered once through
  libopenmpt, as `render.js` renders them, at `--rate` (48000 by default), for at most 30 minutes.
- A cue that cannot be measured (no such file, not audio, a WAV with more than two channels or
  longer than 30 minutes) is a row of its own marked "not measured", and an outlier; the other
  cues are still measured. The same file given twice is measured once.

The tool reports; it never rewrites a song or changes a volume. To act on a gain, change the song:
`mixvol` scales the whole module in amplitude, so a gain of g dB is `mixvol × 10^(g/20)` (doubling
`mixvol` raised a test tone by 6.0 LU). `mixvol` stops at 128; past that, raise sample volumes or
`vNN`. Then build and measure again.

A target is the game's choice. EBU R 128 sets −23 LUFS for broadcast programmes; music services play
back around −14 to −16 LUFS. What matters most is that the cues agree with each other, which is what the median comparison checks.
True peak is the other number to watch: keep it below about −1 dBTP if the audio will be resampled
or encoded.

## Limits

- **A measurement is not a listening test.** Two cues at the same LUFS can still feel unequal: a
  sparse cue with loud hits and a dense pad may match in number and not in the ear. BS.1770 itself
  says it is not suited to pure tones.
- **Looping cues.** A module is rendered once through its order list, and libopenmpt stops when the
  song loops. A cue that plays an intro once and then loops a section is measured over the intro and
  one pass of the loop, while in the game the loop is heard many times. An adaptive module is
  measured as one cue across all its sections and at full intensity (every layer sounding); when
  sections differ in level, the integrated figure is their mix, and the short-term maximum and
  the range say more.
- **Ring-out tails.** The render ends with libopenmpt's 100 ms fade (or with `render.js --end
  ring-out` and its tail). Gating leaves near-silent tails out of the integrated loudness, but a long
  audible tail lowers it, and a short cue's tail is a larger part of it.
- **Short cues.** Stingers under 3 s have no short-term maximum or range, and under 400 ms no
  integrated loudness at all. Compare stingers by momentary maximum and true peak (`--json`).
- **Sample rate.** See above: below 16 kHz the K-weighting drifts by more than 0.1 LU.
- **Cost.** The measurement takes about as long as the render: 0.17 s for a 90 s song, 2.5 s for
  30 minutes of music at 48 kHz (up to 7.6 s for 30 minutes of a signal that keeps getting louder,
  where every sample needs the true-peak filter). `render.js --no-loudness` skips it.
- **Memory.** The meter keeps no audio: it holds the last 3 s of weighted power (1.2 MB at 48 kHz)
  and two numbers per 100 ms (under 600 KB for half an hour). The audio itself is in memory, one
  cue at a time: a render holds 8 bytes a stereo frame (about 0.7 GB for 30 minutes at 48 kHz),
  and a WAV is read whole and decoded to 16 bytes a stereo frame on top of the file (about 1.4 GB
  for 30 minutes at 48 kHz).
