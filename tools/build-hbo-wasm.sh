#!/usr/bin/env bash
# Builds player/vendor/ymfm/hbo-ym2151.wasm from vendor/ymfm (ymfm YM2151 by Aaron Giles, BSD-3-Clause)
# and engines/x68k/hbo.c (HBO1 player core). Needs zig (>= 0.13) with its bundled wasm32 C/C++ toolchain
# (no Emscripten needed; produces a standalone freestanding .wasm with zero host imports).
set -euo pipefail
cd "$(dirname "$0")/.."

ZIG="${ZIG:-$(command -v zig || echo "$HOME/.local/bin/zig")}"
if [[ ! -x "$ZIG" ]]; then
  echo "zig not found (install zig or set ZIG=/path/to/zig)" >&2
  exit 1
fi

OUT="player/vendor/ymfm/hbo-ym2151.wasm"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

"$ZIG" cc -target wasm32-wasi -O2 -std=c99 -DNDEBUG \
  -ffunction-sections -fdata-sections \
  -c engines/x68k/hbo.c -o "$TMP/hbo.o"

"$ZIG" c++ -target wasm32-wasi -O2 -std=c++17 -DNDEBUG \
  -fno-exceptions -fno-rtti -ffunction-sections -fdata-sections \
  -c vendor/ymfm/ymfm_opm.cpp -o "$TMP/ymfm_opm.o"

"$ZIG" c++ -target wasm32-wasi -O2 -std=c++17 -DNDEBUG \
  -fno-exceptions -fno-rtti -ffunction-sections -fdata-sections \
  -c vendor/ymfm/wasm/hbo_wasm.cpp -o "$TMP/hbo_wasm.o"

"$ZIG" cc -target wasm32-freestanding -O2 -nostdlib \
  -Wl,--no-entry -Wl,--gc-sections -Wl,--strip-all \
  -o "$OUT" "$TMP/hbo.o" "$TMP/ymfm_opm.o" "$TMP/hbo_wasm.o"

chmod 644 "$OUT"
ls -lh "$OUT"
