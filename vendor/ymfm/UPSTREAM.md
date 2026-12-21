# ymfm (vendored)

Aaron Giles' Yamaha FM cores, BSD 3-Clause ([LICENSE](LICENSE)): https://github.com/aaronsgiles/ymfm
at commit 81aec25ccbb98f4873a255f7551ac4dadac59b4a (2026-07-27). Only the YM2151 (OPM) files are
kept, unmodified. Update by copying the same files from a newer commit.

`wasm/hbo_wasm.cpp` is this project's WebAssembly interface (MIT): it runs the HBO1 player core
(`engines/x68k/hbo.c`) on ymfm's YM2151 at the X68000's 4 MHz and resamples the chip's 62,500 Hz
to the browser's rate. `tools/build-hbo-wasm.sh` builds `player/vendor/ymfm/hbo-ym2151.wasm` from
it (needs zig); the X68000 page (`x68k/`) plays through that file.
