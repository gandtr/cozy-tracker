# Composing with cozy-tracker

A starter guide for writing a song, for a coding agent or a person. It covers general tracker
craft and music theory; [AGENTS.md](../AGENTS.md) is the format and command reference, and
[sound-library.md](sound-library.md) lists each preset's range and articulation. The worked
example is [songs/lantern_walk.gen.js](../songs/lantern_walk.gen.js): read it alongside this.

Pitch names follow Impulse Tracker: **`C-5` is middle C** (about 262 Hz) for the synth waves, so
the octave digit is one higher than in scientific pitch (`C-3` is about 65 Hz).

## 1. Plan the piece before writing notes

Write the plan as a comment at the top of the generator, as Lantern Walk does.

- **Key and scale.** One tonic and mode (G major, A minor, D dorian). List its seven notes so you
  can check every pitch against them.
- **Tempo and grid.** `bpm` and `ticks` set the row length (`ticks × 2.5 / bpm` seconds). With
  `ticks: 6`, 4 rows are a beat and 16 rows a 4/4 bar, so a 64-row pattern is one 4-bar phrase.
  At 118 BPM that pattern lasts about 8 s.
- **Length.** Aim for 45–90 s: typically 4–8 distinct patterns, reused through `order`.
- **Form.** Not one pattern looping. A shape such as Intro → A → A' → B → A, with a turnaround
  bar at the end of the last pattern that leads back to the first. Give each pattern a `name`.
- **Voices.** Decide what each channel does before composing (drums, bass, harmony, lead), and
  pick presets from [sound-library.md](sound-library.md) by their range and mode.

## 2. Harmony: prevent clashes by construction

- **Commit to a progression per bar** and write it down: `i – VI – III – VII` (Am F C G) or
  `I – V – vi – IV` (C G Am F). Lantern Walk keeps a `chords` table and builds bass and harmony
  from it, so every voice agrees on the chord.
- **Stay diatonic** unless you mean to borrow (a `bVII` in major, a major `V` in minor). Mark the
  borrowed chord in the plan so it is a decision, not an accident.
- **Strong beats are chord tones.** On a 16-row bar, rows 0, 4, 8 and 12 carry the beat; the lead
  note on those rows should be the chord's root, third or fifth (or a planned 7th/9th).
- **Keep non-chord tones short**: passing and neighbor notes on off-rows, one or two rows long,
  resolving by step to a chord tone.
- **Watch held notes across chord changes.** A note sustained into the next chord becomes a
  clash; cut it (`^^`) or move it on the change row. `node tools/lint.js` reports held-note and
  arpeggio clashes: read each warning rather than silencing it.
- **Bass on the root** on the downbeat of each chord; fifths and octaves in between.

## 3. Register: give each voice its own space

In this repo's note names:

| Role | Range | Notes |
|---|---|---|
| Kick, snare, hats | the preset's note | Percussion pitch is timbre, not register: use the range in the catalog (`kick.punch` at C-5). |
| Bass, sub | C-3 – C-4 | `bass.round` centers on D-3..C-4, `bass.sub` C-2..C-4. One bass voice at a time. |
| Chords, arps, pads | C-4 – C-6 | Spread voicings; no close-position chords below C-4, or the low end turns to mud. |
| Lead melody | C-5 – C-7 | Above the harmony. Lantern Walk's lead sits between A-5 and B-6. |

Leave a gap between bass and the bottom of the chords. If two voices must share a register, give
them different rhythms so they take turns.

## 4. Melody, rhythm and breathing room

- **Phrases of 4 and 8 bars.** A question (ends on a non-tonic note, often the 2nd or 5th) and an
  answer (ends on the tonic). Lantern Walk's A ends on D, A' on G.
- **A motif, then variation.** Build from a short cell (a pickup, a leap, a held target). In A',
  keep the rhythm and change the ending; don't copy A verbatim.
- **Rests are part of the tune.** Don't fill every row. A lead that breathes leaves room for the
  answer, the bass and the listener. Notes of different lengths (2, 3, 5 rows) sound sung; every
  note two rows long sounds like a sequencer.
- **Syncopation.** Start a note on an off-row (row 2, 6, 10) or tie across a beat, sparingly.
- **Contrast in B.** Change register, density or harmony: a lower lead, fewer drums, the
  relative minor's chords. Lantern Walk's B drops the hats for a bar and moves the lead down.
- **Shape the contour.** One high point per phrase, approached by step and left by a leap down or
  a step; avoid wandering up and down without a target.

## 5. Mix balance, dynamics and tracker polish

- **Volume hierarchy (`vNN`).** Lead, kick and snare forward; bass solid underneath; pads and arps
  quieter so they support rather than mask. A starting point: lead v36–v44, kick v48–v60, snare
  v40–v56, bass v26–v38 (bass presets such as `bass.round` run hotter than thin pulse leads),
  harmony v12–v24, hats v12–v28. Balance by ear, then by stats.
- **Accents and ghosts.** Louder on strong beats, quieter ghost notes and off-beat hats
  (alternate v24/v14 on hats). Groove lives in these differences.
- **End looped notes deliberately.** Cycle and loop samples hold until cut. In sample mode `==`
  does not stop an ordinary loop: end every note with `^^`, and lower the volume a row before the
  cut when a hard stop would click (Lantern Walk's `voice()` helper does both). Cut at chord and
  phrase boundaries so nothing bleeds into the next chord.
- **Stereo.** `channelpan` is 0 (left) to 64 (right), 32 center. Keep kick and bass at 32;
  spread arps, pads and hats a little left and right (16–48). The MOD export ignores it.
- **Effects, lightly** (IT effects, a letter and two hex digits):
  - `Jxy` arpeggio: chord color from one voice (`J37` minor, `J47` major).
  - `Hxy` vibrato on long lead notes only, starting a few rows into the note.
  - `Dxy` volume slide: `D04` fades out, `D40` fades in.
  - `Gxx` tone portamento: slide into the next note; `G00` continues the slide.
  
  `--strict` lint fails where it cannot simulate an effect; after checking those in a render,
  accept them with `--allow-partial H,G`.

## 6. Four-channel ProTracker (`.mod`) discipline

An Amiga MOD has exactly 4 channels, one effect per cell and hard-panned voices. Arrange for it
from the start:

| Channel | Role |
|---|---|
| 0 | Drums: kick, snare and hat interleaved on one lane (a new hit cuts the last) |
| 1 | Bass |
| 2 | Chords as a `Jxy` arpeggio or short stabs |
| 3 | Lead melody, plus fills in its rests |

- Keep arpeggios within 8 semitones (`J37`, `J47`; not `J49`), and repeat `Jxy` on every held row —
  arpeggio lasts only one row in ProTracker.
- Keep samples short: one-shot drums, single-cycle waves for tones.
- The volume column and the effect compete for one slot: on a note row the volume wins, so set the
  sample's default `volume` and omit `vNN` on rows that carry `Jxy` or another effect, and put
  fades on the rows between notes.
- Build and check: `node tools/json2mod.js songs/<name>.json build/<name>.mod && node tools/mod-check.js build/<name>.mod`,
  then read the exporter's report of what it dropped or approximated.

## 7. Build, check, iterate

Write a generator, not raw JSON: helpers keep repeated sections, transpositions and volume
shapes in one place. Start from a copy of `songs/lantern_walk.gen.js`; `songs/lib.js` gives
`mel`, `echo`, `echoChannel`, `merge`, `nn`, `ns` and `up`, and `writeSong` writes the JSON.

```sh
node songs/<name>.gen.js                          # → songs/<name>.json
node tools/lint.js songs/<name>.json --strict     # read every warning
node tools/json2it.js songs/<name>.json           # → build/<name>.it  (or json2mod.js for Amiga)
node tools/render.js build/<name>.it --stats-only # length, peak, RMS, clipping
node tools/analyze.js build/<name>.it --pattern 0 # see what was written
python3 tools/serve.py 8123                       # audition: /player/?song=../build/<name>.it
```

- **Lint budget and echo channels.** `lint.js` warns if more than 4 pitched voices sound together
  or if a delayed `echoChannel` overlaps a moving melody by 1–2 semitones. Keep active pitched
  layers to 4 at a time, and use echo sparingly (on held targets or octave-spaced lines, or after
  checking the render by ear).
- **Levels.** The duration is what you planned, the peak is below 1.0 (around −3 to −1 dBFS
  leaves headroom) with zero clipped samples, and the RMS is not near silence. Raise or lower
  `mixvol` (or individual note volumes) to hit that range.
- **Stems.** `--solo 1` or `--mute 0` renders one voice to check a part on its own.
- **Listen and revise musically.** Lint and levels catch mistakes, not dull tunes. Check the loop
  seam, the transitions between sections and whether the melody is memorable. If nobody listened,
  say so when you report.

## Going further

This guide covers general tracker fundamentals. Extend it with your own genre notes or agent
skills (drum patterns, voicings, forms for the music you write), or use
[Cozy Studio](https://studio.coze.org/) for hosted composing with dedicated style skills.
