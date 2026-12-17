<!-- SPDX-License-Identifier: MIT-0 -->
# CozyAdaptive for Godot

`cozy_adaptive.gd` is licensed MIT-0 ([LICENSE-MIT-0](../../LICENSE-MIT-0)): copy it into your
game, no attribution required.

Adaptive-music runtime for Godot 4.2+ — the same two calls as the web runtime,
backed by [godot-openmpt](https://github.com/Dudejoe870/godot-openmpt) (MIT).

## Install

1. Install the godot-openmpt GDExtension (grab a release, drop it in `addons/`).
2. Copy `cozy_adaptive.gd` anywhere in your project (it registers the
   `CozyAdaptive` class).
3. Copy your cozy-generated `level1.it` + `level1.cozy.json` into the project.

## Use

```gdscript
var music: CozyAdaptive

func _ready() -> void:
    music = CozyAdaptive.create(self, "res://music/level1.it", "res://music/level1.cozy.json")

func _on_combat_started() -> void:
    music.transition_to("combat", "bridge")   # via the bridge, at the next boundary

func _on_danger_changed(danger: float) -> void:
    music.set_intensity(danger)               # engine-level channel muting
```

Signals: `section_changed(section_name)` fires on every section start
(requested transitions, a bridge's arrival and self-loops alike).

Notes:
- Sections loop themselves until you request a transition.
- When the module arrives at a section's first order by itself (the section's
  own `Bxx` back home, a bridge's `Bxx` into its destination, an intro running
  on into the loop), the wrapper adopts the arrival instead of seeking there,
  as the web runtime does, so the voices the jump carries ring on. It seeks
  only for a requested change, or when the module falls out of its section.
- `set_intensity` uses engine-level channel muting via libopenmpt's
  interactive interface — no crossfades, no extra players.
- `load_module` returns false (with an error) for a manifest whose sections
  reach past the module's order list. Called again on a node that already
  plays, it replaces the module: the old player is stopped and freed and its
  queued transitions are dropped; the intensity carries over. A load refused
  by the manifest or module checks leaves the playing module as it was.
- Multi-song modules made with cozy's `tools/merge.js` work as-is:
  `music.transition_to("nb:groove", "bridge")` crosses songs (key, tempo and
  loudness change with the section — the module carries its own clock stamps).

Audio thread: libopenmpt is not thread-safe and the audio thread renders the
module while the game thread moves it, so the wrapper holds `AudioServer.lock()`
around every seek, channel mute and position read; a seek and the mutes it
re-applies share one lock, and what they write is worked out before it, so the
unlock always runs. It opens the stream with sample sync off
(`sync_samples = false`: a section starts fresh, and a seek does not replay the
song up to it) and re-applies the layer mutes after every seek.
The stream is created through `ClassDB.instantiate("AudioStreamMPT")`, so the
script parses where the extension is missing; `load_module` then logs an error
and returns false instead of crashing.

Status: API-checked against the godot-openmpt source at commit 89eb704 (with
libopenmpt 0.7.4): `seek(order, row)`, `set_channel_mute_status`,
`get_current_order`, `set_sync_samples`. The script passes a headless Godot
parse check in a project, after `--import` (on the bare file, `--check-only`
stops at the `CozyAdaptive` self-reference: the class cache does not exist yet).

Run-time check (2026-11-08, Godot 4.7.2 headless, Dummy audio driver, nothing
heard): a gdUnit suite in a game project played two adaptive bundles built by
`tools/hosted/build.js`: a synthesized explore-combat song (layers `bed` 0,
`pulse` 0.35, `threat` 0.7) and a song of five self-looping regions with a
`to_<name>` bridge each. The module played in the AudioServer and the wrapper's
own `_process` steered it in real time; the tests only watched (and, to reach a
boundary sooner, moved the playback themselves, a seek the wrapper does not
make or count). Seven tests passed, four runs in a row:

- it loads and plays from the `loop` section's first order;
- `set_intensity` mutes exactly the channels of the layers above it (read back
  with `get_channel_mute_status`; the control channel never);
- `transition_to` seeks on the frame that sees the next order begin, at row 0
  of it in every run (the request mid-pattern waits for it);
- a section's own `Bxx` loop and a bridge's `Bxx` arrival are adopted without
  a seek (the seeks counted: the start, then one per requested change);
- the mutes hold across seeks (libopenmpt keeps them across a bare seek too,
  so the re-apply is insurance).

Not checked: listening, a game build, Windows and Linux, the adoption of an
intro's own arrival at the next section (untested, but the same code path as a
bridge's arrival), and low frame rates. The tests allowed a boundary to be seen
one row late, with rows of 0.1 s; the headless run polled at about 145 fps
(7 ms frames). That margin holds at 10 fps or more for such rows: a frame must
come at least once a row (speed x 2.5 / tempo seconds; 0.12 s at speed 6,
tempo 125), or a change lands later than a row after its boundary.

Transitions are scheduled from frame-polled order/row updates. They are not
sample-accurate and require audition in the target game. (The web runtime
switches inside its audio worklet on the exact boundary frame and counts SBx
pattern loops; this wrapper has neither: an SBx loop back to an earlier row
looks like an order end here. A queued request may then fire in the middle of
an order, and a pattern loop on a section's last order is taken for the
section's end: the wrapper seeks back to the section's first order instead of
letting the loop play.)

A row that jumps to itself is invisible to the poll: a one-row pattern whose
`Bxx` jumps to its own order (or a `Bxx`+`Cxx` to its own row, or a one-row,
one-order song) starts again at the same order and row, so the wrapper never
sees its order end, and a transition queued there never starts. The web
runtime times rows from the module's speed and tempo and sees it; this wrapper
reads only the order and row, so give a self-looping section at least two
rows, or call `transition_to(name, "", true)` to jump at once.

Checking a song for this wrapper: `node tools/adaptive-check.js <song> --runtime godot --fps <n>`
reports, at build time, what in a song this wrapper cannot schedule reliably at that frame rate
(rows shorter than a frame, order ends the poll cannot see, pattern loops, arrivals it re-seeks,
section starts that differ because it seeks with sample sync off). Its rules are derived from this
file's source, line by line, and it does not run Godot: see
[docs/adaptive-check.md](../../docs/adaptive-check.md#the-godot-profile).
