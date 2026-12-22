# The X68000 exporter and the HBO1 format

`node tools/json2opm.js songs/<song>.json` exports a song to an HBO1 file (`.hbo`) for the Sharp X68000: up to eight FM channels on the Yamaha YM2151 (OPM) and, experimentally, one ADPCM voice on the OKI MSM6258. HBO1 is this project's own format. It is not MDX or any other existing X68000 music format, and X68000 music drivers do not read it. A file is a set of event streams that a small player reads one tick at a time from the YM2151's timer B interrupt: `engines/x68k/hbo.c` is that player's portable core, and the X68000 page (`x68k/`) runs it on an emulated chip.

What has been checked and what has not is listed at the end. In short: the files play on the emulated YM2151 in this repository, and nobody has yet listened to an exported song or run one on a real X68000 from this repository.

## The command

```sh
node tools/json2opm.js <song.json> [out.hbo] [--orders out.json] [--reserve N] [--wav out.wav [--seconds S]]
```

- Without `out.hbo` the file goes to `build/<song>.hbo` under the working directory.
- `--reserve N` (0, 1 or 2; default 0) leaves the chip's last N channels to the program's own sound effects. The song may then use 8 - N FM channels, and one with more is refused. The file's bytes do not change.
- `--orders out.json` writes the tick each order starts at (see The orders file).
- `--wav out.wav` renders the exported file on the emulated chip to a stereo 16-bit WAV at 62,500 Hz, the YM2151's own sample rate at 4 MHz. Without `--seconds` it renders the song once (two seconds more for a song that does not loop). It plays nothing aloud. The render needs no compiler: the engine is the committed `player/vendor/ymfm/hbo-ym2151.wasm`.

The command prints the file's size, channels, patches, length in ticks and seconds, loop tick and first timer B value, then a list headed `not carried over / approximated:` with a count for everything it dropped or changed. Read that list. A song it cannot export ends with a one-line message and exit status 1, and nothing is written.

## The song

An X68000 song is an ordinary cozy-tracker song whose samples carry an `x68k` field. The sample itself (`synth`, `file`, ...) stays, so the same JSON still builds as an Impulse Tracker module; the X68000 plays the `x68k` part instead of the sample. `tests/fixtures/x68k_paper_kite.json` is a complete song.

```json
{ "name": "lead", "synth": { "wave": "square" }, "x68k": { "opm": "pulse-lead" } }
```

A sample that the song's notes play needs `x68k.opm` or `x68k.adpcm`. A sample nothing plays may go without.

### The `x68k` field of a sample

| Field | Meaning |
|---|---|
| `opm` | an FM patch: a preset's name (see Presets) or a patch object (see Patches) |
| `adpcm` | instead of `opm`: `{ "rate": 15625, "priority": 0 }`, the sample's own audio on the ADPCM voice (see ADPCM, experimental) |
| `note` | the note this sample's C-5 plays, e.g. `"C-3"`; other notes move with it. For drums, which have a pitch of their own. |
| `gate` | ticks after a key on at which the exporter writes a key off (1 or more). A closed and an open hat can share one patch this way. |
| `sweep` | `[semitones, ticks]`: the note starts that many semitones high and falls to its pitch over that many ticks, steeply first (a kick's pitch drop) |
| `att` | attenuation added to this sample's notes, in TL steps of 0.75 dB (-127..127; below 0 is louder) |
| `chorus` | `true`: the carriers are detuned against each other (DT1 3 and 7 in turn), so they beat |
| `am` | 1..3: the channel's AMS, with AMS-EN set on the modulators, so the LFO moves the timbre |
| `pm` | 1..7: the channel's PMS, the LFO's vibrato |

`note`, `gate`, `sweep`, `att`, `chorus`, `am` and `pm` go with `opm` only.

### Patches

A patch object has the YM2151's own fields. Left out, a field is 0, except `mul`, which is 1.

| Field | Range | Register |
|---|---|---|
| `con` | 0..7 | algorithm (`$20` bits 0-2); required |
| `fl` | 0..7 | feedback of M1 (`$20` bits 3-5) |
| `pms`, `ams` | 0..7, 0..3 | LFO sensitivity (`$38`) |
| `ops` | four objects | the operators in register order: M1, M2, C1, C2 |

Each operator: `ar` 0..31, `d1r` 0..31, `d2r` 0..31, `rr` 0..15, `d1l` 0..15, `tl` 0..127 (0 is loudest), `ks` 0..3, `mul` 0..15, `dt1` 0..7, `dt2` 0..3, `ame` 0..1.

Which operators are carriers follows from the algorithm: C2 for 0 to 3, C1 and C2 for 4, M2, C1 and C2 for 5 and 6, all four for 7. A note's volume is added to the carriers' `tl` only.

`fromVopm` in `tools/opm.js` reads a VOPM `.opm` bank (the text format several FM editors save) into patch objects, and `toVopm` writes one. There is no command for either yet.

### Presets

| Name | What it is |
|---|---|
| `saw-bass` | algorithm 4, two stacks, feedback on M1 |
| `pulse-lead` | algorithm 5, one modulator on carriers at 1, 2 and 3 times the note |
| `organ` | algorithm 7, four sines at 1, 2, 4 and 8 times the note |
| `kick` | play it with `"note": "C-3", "sweep": [12, 4]` |
| `snare` | at C-5: a 262 Hz body and noise from feedback 7 |
| `hat` | at `"note": "C-7"`; rings while keyed, so `"gate": 3` makes a closed hat |
| `crash` | the hat's operators with a long decay, at C-7 |

The presets were written from the chip's documented behaviour and have not been tuned by ear. Treat them as starting points.

### Song settings

Four optional keys at the top of the song. Their names are provisional: a later version may move them into one object.

| Key | Meaning (default) |
|---|---|
| `x68kAtt` | attenuation added to every FM note, in TL steps of 0.75 dB, -127..127 (0). The song's level: with many channels at full volume the chip's output clips. |
| `x68kPan` | how far from the centre (in IT's 0..255 pan, 1..128) an `Xxx` pan must be to put the channel on one side (65: only `X00`-`X3F` and `XC1`-`XFF`) |
| `x68kLfo` | `{ "lfrq": 0..255, "amd": 0..127, "pmd": 0..127, "wave": 0..3 }`: the chip's one LFO, for the samples with `am` or `pm`. The file is then version 2. |
| `x68kLoop` | `false`: the song plays once and ends, wherever its order list would lead |

## Channels

Each pattern channel that plays FM samples becomes one FM stream, in channel order: the first on the chip's channel 1, and so on. A channel that plays ADPCM samples goes to the one ADPCM stream, as do all others like it. A channel must not play both kinds, and a channel with no notes (one that only carries `Axx` or `Bxx`, say) takes no stream. Patterns that no order reaches do not count.

The YM2151 has eight channels. If the program around the music plays FM sound effects, give it the last one or two with `--reserve`: the player core treats a song of six channels or fewer as leaving channels 7 and 8 alone.

## What is carried over

| In the song | In the file |
|---|---|
| a note | key off, pitch, key on (`$80`); the patch and volume first if they changed |
| `==` | key off (`$82`): the patch's release runs |
| `^^` | attenuation 127 and key off: silent at once |
| `vNN`, a sample's `volume` | attenuation (`$83`): `round(-20 log10(v / 64) / 0.75)` steps, plus `x68kAtt` and the sample's `att` |
| an instrument on a row without a note | the instrument the channel's next notes play |
| `Axx` speed | the waits between rows |
| `Txx` tempo, `T20` and up | a timer B value (`$86`) |
| `Bxx`, `Cxx` | the order of the timeline and its loop (see The loop and the end) |
| `Xxx` pan | left, right or both (`$85`): the chip has no positions between |
| `Jxy` arpeggio, `Hxy` vibrato, `Exx`/`Fxx` slides (fine and extra fine too), `Gxx` glide | a pitch event (`$81`) on each tick the pitch changes |
| `Qxy` retrigger | note events on its ticks, with its volume change |

The pitch effects are played out by the exporter, tick by tick, with IT's effect memory, so the player has no effect code at all. A test compares the render with values measured from libopenmpt's playing of the same rows, to within 6 cents a tick.

Dropped, each counted in the report: volume slides (`Dxx`, `Kxx`, `Lxx`) and every other effect letter, all `Sxx` effects (pattern loops `SBx`, pattern delays `SEx`, note delays and cuts), tempo slides (`T0x`, `T1x`), the volume column's pans and slides, `channelpan` and `channelvol`. Write a fade as `vNN` on each row.

Ignored without a line in the report: `mixvol` (use `x68kAtt`), a sample's `detune`, `c5speed`, loops and IT instrument settings (they belong to the sample, which the FM channel does not play), and the `adaptive` block.

## Ticks and tempo

One tick of the file is one Impulse Tracker tick. A row lasts `ticks` of them (the song's speed, changed by `Axx`), and the player is called once a tick by timer B of the YM2151. IT's tick rate is `bpm x 2 / 5` Hz. Timer B's period is `1024 x (256 - NB) / 4,000,000` seconds, so the exporter writes `NB = 256 - round(3906.25 / rate)` and the rate that really plays is `3906.25 / (256 - NB)` Hz.

Timer B's steps are coarse. 125 BPM plays at 50.08 Hz (0.16% fast). From 117 BPM up some tempos miss by more than 0.5% (126 BPM does; 254 BPM is 1.2% off), and the report says so when one does. Tempos below 39 BPM are refused: timer B cannot count that slowly.

## Tuning

The X68000 clocks the YM2151 at 4 MHz. The key codes in Yamaha's documentation are for 3.579545 MHz, where key code `$4A` (octave 4, A) is 440 Hz. Every frequency the chip makes scales with its clock, so at 4 MHz the same code sounds `4 / 3.579545 = 1.1175` times higher, 192.3 cents. The exporter lowers every pitch by that much.

A pitch in the file is 16 bits: `64 x k + kf`, where `k` counts semitones from the chip's lowest key code (0..95) and `kf` is the key fraction in 64ths of a semitone. The player turns `k` into the KC register (`$28`: the octave in bits 4-6, and the note code, which skips every fourth value: 0 1 2 4 5 6 8 9 10 12 13 14 for C# to C) and writes `kf x 4` to KF (`$30`).

cozy-tracker's A-5 is 440 Hz. It becomes pitch 3461: `k` 54 (key code `$48`, the chip's G) and 5/64 of a semitone. On the emulated chip it measures 439.88 Hz. The notes that fit the chip's eight octaves are D#1 to D-9 (19.4 Hz to 4.7 kHz); a note outside them is refused.

## The loop and the end

The exporter follows the order list from order 0 as Impulse Tracker plays it: each pattern leaves by its first `Bxx` or `Cxx` (the rightmost one on a row), or runs into the next order, and the last order runs into the first. It stops when it would enter an order at a row it has already entered there. That place is the loop point: every stream gets a loop mark (`$FE`) at its tick, and at the end (`$FF`) the player goes back to it.

So a song with no jumps loops to its start, a song whose last pattern ends in `B02` loops to order 2, and an intro before order 2 plays once.

A song ends, and plays once, in two cases: the path leaves by a `Bxx` past the end of the order list (as in IT, where that ends the song), or the song sets `"x68kLoop": false`. The header's loop flag is then 0 and no stream has a loop mark.

After the jump back, each channel's first note loads its patch and volume again. If the song ends in another tempo than the loop point was first played at, the loop point restates its tempo. A pan set after the loop point stays set, so set the pans the loop needs at the loop point.

## Patch loads

Loading a patch is up to 26 register writes, each with a wait for the chip. Several on one tick make that tick's interrupt long. The exporter therefore moves each load to an earlier tick on which its channel is silent (after a key off and two ticks of release, or at once after a cut), choosing ticks with few other loads. Notes never move. If several channels need a patch on the first tick, the song starts with up to five silent ticks for them, and the report says how many. The loop tick and the orders file count those ticks.

## The HBO1 file

All numbers are big-endian. Offsets are from the start of the file.

| Offset | Size | Meaning |
|---|---|---|
| 0 | 4 | `HBO1` |
| 4 | 2 | version: 1, or 2 when the song sets the LFO (event `$89`) |
| 6 | 2 | flags: bit 0, the song loops |
| 8 | 1 | FM streams, 0..8 |
| 9 | 1 | 1 if there is an ADPCM stream |
| 10 | 1 | patches |
| 11 | 1 | ADPCM samples |
| 12 | 1 | timer B's NB at the start |
| 13 | 1 | 0 |
| 14 | 4 | offset of the patches |
| 18 | 4 | offset of the ADPCM table |
| 22 | 4 each | offset of each stream: the control stream, the FM streams, then the ADPCM stream if there is one |

A patch is 28 bytes: FL and CON as `$20` holds them (without the pan bits), PMS and AMS as `$38` holds them, the carrier mask (bit 0 M1, 1 M2, 2 C1, 3 C2), a zero, then six rows of four bytes for M1, M2, C1, C2: DT1/MUL (`$40`), TL (`$60`), KS/AR (`$80`), AMS-EN/D1R (`$A0`), DT2/D2R (`$C0`), D1L/RR (`$E0`).

An ADPCM table entry is 12 bytes: the data's offset (4), its length in bytes (4), the rate code (0: 7,812.5 Hz, 1: 10,416.7 Hz, 2: 15,625 Hz), the priority, and two zeros. The data follows the streams, each sample on an even offset.

A stream is a run of bytes. All streams have the same length in ticks.

| Byte | Meaning |
|---|---|
| `$00`-`$7F` | wait: the stream's next byte is read that many ticks plus one later |
| `$80` hi lo | note: key off, the pitch, key on with all four operators |
| `$81` hi lo | pitch, without a new key on |
| `$82` | key off |
| `$83` aa | attenuation 0..127, added to the carriers' TL (127 at most) |
| `$84` nn | load patch nn |
| `$85` pp | pan: `$40` left, `$80` right, `$C0` both |
| `$86` nb | timer B's NB (control stream) |
| `$87` nn | play ADPCM sample nn (ADPCM stream) |
| `$88` | stop the ADPCM voice |
| `$89` lfrq amd pmd wave | set the LFO (control stream, version 2) |
| `$FE` | the loop mark |
| `$FF` | the end: back to the loop mark if the song loops, else the stream is over |

The song is over when every stream is.

## The orders file

`--orders out.json` is for a program that starts a song somewhere other than its beginning:

```json
{ "ticks": 387, "loop": 3, "streams": 5, "channels": [1, 2, 3, 4],
  "orders": [{ "order": 0, "row": 0, "tick": 3 }, { "order": 1, "row": 0, "tick": 195 }] }
```

`ticks` is the length, `loop` the loop tick (`null` for a song that ends), `channels` the stream of each pattern channel (`null` for a channel without one), and `orders` the entries of the playback path in playing order with the tick each starts at. The `.hbo` is the same with and without the option.

## ADPCM (experimental)

A sample with `"x68k": { "adpcm": { "rate": 15625, "priority": 1 } }` is stored as OKI 4-bit ADPCM and played by the MSM6258: the sample's own audio, mixed to mono and resampled so that C-5 plays it at its `c5speed`. `rate` is 7812, 10416 or 15625 Hz (the divisions of the X68000's 8 MHz ADPCM clock). Every such sample is stored, played or not.

There is one voice. A drum that starts while another sounds takes the voice if its `priority` is the same or higher, and is dropped otherwise; of two on one tick the higher plays. Notes other than C-5 play as C-5, volumes are ignored, loops are dropped, and a sample is at most 65,535 bytes (8.4 seconds at 15,625 Hz), the count of one DMA transfer.

This path is marked experimental because no published song uses it. The encoder and the stream are tested, and the engine in this repository plays the samples, but how loud the ADPCM voice is against the FM channels on a real machine has not been checked: the engine's mix of the two is a guess.

## Playing a file

`engines/x68k/hbo.c` is the player: `hbo_play(song)`, `hbo_stop()`, and `hbo_tick()` once per timer B interrupt. It is C99 without library calls and expects a backend with four functions: write one YM2151 register, set timer B, play ADPCM data, and lock out the interrupt. This repository has one backend, the WebAssembly build that the X68000 page and `--wav` use (`vendor/ymfm/wasm/hbo_wasm.cpp`). A backend for the X68000 itself is not here.

## What is checked, and what is not

Checked by `npm test`, on the emulated YM2151 (ymfm) at 4 MHz: A-5 sounds at 440 Hz within 2 cents; arpeggio, vibrato and slides match values measured from libopenmpt's playing of the same rows within 6 cents a tick; a note keyed again in the same tick sounds again; the fixture song renders with sound on every channel and loops; a song that ends is silent afterwards.

Not checked:

- Nobody has listened to an exported song. The numbers above are measurements of a render.
- Nothing exported by this command has run on a real X68000 or in an X68000 emulator from this repository, because the X68000 backend of the player is not in it.
- The presets are untuned.
- The level of the ADPCM voice against FM.
