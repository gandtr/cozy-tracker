# HBO1 player core (Sharp X68000)

`hbo.c` and `hbo.h` are the portable C99 core of a music player for the Sharp X68000: it reads an
HBO1 song (up to eight Yamaha YM2151 FM channels and one MSM6258 ADPCM voice) and writes the chip
registers, one tick per timer interrupt. It has no library calls; a backend supplies `hbo_hw_opm`,
the timer, the ADPCM and the interrupt lock.

`node tools/json2opm.js` writes HBO1 files from song JSON, and
[docs/x68k-export.md](../../docs/x68k-export.md) describes the format: the header, the patches,
the streams and their event codes, the tick model and the tuning for the 4 MHz clock.

In this repository the core has one backend: `vendor/ymfm/wasm/hbo_wasm.cpp`, which runs it on an
emulated YM2151 for the X68000 page (`x68k/`) and for `json2opm --wav` (built by
`tools/build-hbo-wasm.sh` to `player/vendor/ymfm/hbo-ym2151.wasm`).

Not here: a backend for the X68000 itself (timer B on the MFP's interrupt, ADPCM through the
DMA controller). The comments in `hbo.c` and `hbo.h` name one (`hbo_x68k.c`) and a game's own
files (`src/game/fmfx.c`, `src/x68k/sound.c`); those are not in this repository. A song with six
FM channels or fewer leaves the chip's channels 7 and 8 untouched, for a program's own FM sound
effects (`json2opm --reserve 2` keeps a song to six).

Licence: these two files are under the project's MIT licence ([LICENSE](../../LICENSE)), not
MIT-0, so a program that ships them keeps the notice.
