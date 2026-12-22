# Third-party notices

cozy-tracker is MIT licensed ([LICENSE](LICENSE)); its embedded runtimes are MIT-0
([LICENSE-MIT-0](LICENSE-MIT-0)). The components below are included in this repository under
their own licenses. Their license texts stay with them in the tree.

## Code

### itwriter

- Where: `vendor/itwriter/`
- What: writes Impulse Tracker `.it` files from a song structure. Used by `tools/json2it.js`, the
  hosted build and the browser compiler.
- Author: Chris McCormick. Source: https://github.com/chr15m/itwriter
- License: MIT. Text: [vendor/itwriter/LICENSE](vendor/itwriter/LICENSE)
- Changed here: sample loop and sustain-loop points, default volume, C5 speed, channel pan and
  volume, song messages, and IT instruments (envelopes, new note actions).

### chiptune3

- Where: `player/vendor/chiptune3/chiptune3.js`, `player/vendor/chiptune3/chiptune3.worklet.js`
- What: the AudioWorklet module player the tracker page, the jukebox and the web adaptive runtime
  use.
- Authors: the chiptune2.js and chiptune3 contributors (DrSnuggles). Source:
  https://github.com/DrSnuggles/chiptune
- License: MIT. Text: [player/vendor/chiptune3/LICENSE](player/vendor/chiptune3/LICENSE)
- Changed here: per-channel VU levels, formatted pattern data, channel mutes, and section
  switching through `player/adaptive-sections.js`.

### libopenmpt

- Where: `player/vendor/chiptune3/libopenmpt.worklet.js` (libopenmpt 0.8.7 compiled to
  WebAssembly, with its Emscripten runtime)
- What: the module playback engine, in the browser and in the Node tools (`tools/render.js`,
  `tools/analyze.js`, the tests).
- Authors: the OpenMPT Project Developers and Contributors; Olivier Lapicque. Source:
  https://lib.openmpt.org/
- License: BSD-3-Clause. Text, with the notices of the libraries linked into the build (miniz,
  MIT; minimp3, CC0 1.0; stb_vorbis, public domain / MIT; the Emscripten runtime, MIT):
  [player/vendor/chiptune3/OPENMPT-LICENSE.txt](player/vendor/chiptune3/OPENMPT-LICENSE.txt)
- Unchanged. If you ship the web runtime, this notice has to travel with it: the BSD license
  asks binary redistributions to reproduce it.

### cRSID

- Where: `vendor/crsid/` (C source) and `player/vendor/crsid/crsid.wasm` (built from it by
  `tools/build-crsid.sh`)
- What: a cycle-exact 6502 and SID 6581/8580 emulator. Plays `.sid` files and SID songs in the
  tracker page, renders them in `tools/json2sid.js`, and checks the SID driver in the tests.
- Author: Hermit (Mihaly Horvath), 2022. Source: https://github.com/r-moeritz/crsid-by-hermit
  (commit 641f09a)
- License, as its source states it (`vendor/crsid/libcRSID.c`): "WTF - do what the fuck you want
  with the code, but please mention me as the original author". This notice is that mention.
- Changed here: see [vendor/crsid/README.md](vendor/crsid/README.md). `vendor/crsid/wasm/` is
  this project's WebAssembly interface (MIT).

### ymfm

- Where: `vendor/ymfm/` (C++ source, the YM2151 files only) and
  `player/vendor/ymfm/hbo-ym2151.wasm` (built from it by `tools/build-hbo-wasm.sh`)
- What: an emulator of the Yamaha YM2151 (OPM) FM chip. The X68000 page (`x68k/`) plays Sharp
  X68000 songs through it.
- Author: Aaron Giles. Source: https://github.com/aaronsgiles/ymfm (commit 81aec25)
- License: BSD-3-Clause. Text: [vendor/ymfm/LICENSE](vendor/ymfm/LICENSE), and beside the built
  file: [player/vendor/ymfm/LICENSE](player/vendor/ymfm/LICENSE)
- Unchanged. `vendor/ymfm/wasm/` is this project's WebAssembly interface (MIT). If you ship the
  built file, this notice has to travel with it: the BSD license asks binary redistributions to
  reproduce it.

## Not included, but needed by a runtime

- godot-openmpt (MIT), https://github.com/Dudejoe870/godot-openmpt: the GDExtension
  `engines/godot/cozy_adaptive.gd` plays modules through. Install it in your Godot project.

## Sounds in the demo modules

- Every sample in `demos/*.it` is either synthesized by `tools/synth.js` or a single-cycle
  waveform from **AKWF** (Adventure Kid Waveforms) by Kristoffer Ekstrand, which its author
  released under CC0 1.0 Universal (public domain): https://github.com/KristofferKarlAxelEkstrand/AKWF-FREE
- AKWF waveforms are embedded in `first_light.it`, `night_bus.it`, `paper_hearts.it`,
  `siege_engine.it`, `siege_to_night.it` and `winter_orbit.it` (the samples named `(akwf)`). The
  other demos are fully synthesized, and so are the game soundtracks in the folders under `demos/`. CC0 asks for no credit; this is a courtesy.
- The AKWF files themselves are not in this repository. `tests/fixtures/*.json` name them by path
  only.

## Fonts and images

- `assets/fonts/` holds Latin-subset WOFF2 files of three typefaces, used by the project's own
  pages (`index.html`, `listen/`). The MCP App panel (`ui://cozy-tracker/player`, built by
  `tools/mcp-app.js`) embeds three of the files unchanged (IBM Plex Mono 400 and 600, Archivo
  700), from identical copies in `player/mcp-app/fonts/` with their licence texts, and shows
  those texts. All three are licensed under the SIL Open Font License 1.1;
  the subsets were taken unchanged from the Fontsource packages (https://fontsource.org).
  - **Archivo** 700, 800. Copyright 2020 The Archivo Project Authors
    (https://github.com/Omnibus-Type/Archivo). Text: [assets/fonts/OFL-Archivo.txt](assets/fonts/OFL-Archivo.txt)
  - **IBM Plex Sans** 400, 500, 600. Copyright 2019 IBM Corp. (https://github.com/IBM/plex).
    Text: [assets/fonts/OFL-IBMPlexSans.txt](assets/fonts/OFL-IBMPlexSans.txt)
  - **IBM Plex Mono** 400, 500, 600. Copyright 2017 IBM Corp. (https://github.com/IBM/plex).
    Text: [assets/fonts/OFL-IBMPlexMono.txt](assets/fonts/OFL-IBMPlexMono.txt)
- `assets/logo.png` and `assets/banner.png` are Cozy brand images by Gand. They are not licensed
  under the MIT License (see the trademark note in [LICENSE](LICENSE)); they are here so the
  project's own pages render. So is the Cozy Tracker mark, `assets/icon-tracker.png`, and its
  64-pixel copy `player/mcp-app/mark-64.png`, which the MCP App panel shows in its header.

## Reference material

- The SID driver's design follows Cadaver's (Lasse Öörni) article "Building a musicroutine". No
  code is taken from it.
