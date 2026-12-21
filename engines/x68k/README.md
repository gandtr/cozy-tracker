# HBO1 player core (Sharp X68000)

`hbo.c` and `hbo.h` are the portable C99 core of the music player a Sharp X68000 game runs: it
reads an HBO1 song (up to eight Yamaha YM2151 FM channels and one MSM6258 ADPCM voice) and writes
the chip registers, one tick per timer interrupt. It has no library calls; a backend supplies
`hbo_hw_opm`, the timer and the ADPCM.

In this repository the core has one backend: `vendor/ymfm/wasm/hbo_wasm.cpp`, which runs it on an
emulated YM2151 in the browser for the X68000 page (`x68k/`, built by `tools/build-hbo-wasm.sh`).

Not here yet: the X68000 backend (timer B, DMAC), the exporter that writes HBO1 from a song JSON,
and the format's description. The comments in `hbo.c` and `hbo.h` name them (`hbo_x68k.c`,
`json2opm`, `docs/x68k-export.md`, a game's `src/game/fmfx.c`); those files are not in this
repository.
