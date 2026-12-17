# SPDX-License-Identifier: MIT-0
# Copyright (c) Gand (Arda Karaduman, Tokyo, Japan). No attribution required: see LICENSE-MIT-0.

## CozyAdaptive — adaptive-music runtime for Godot 4.2+.
##
## Pairs a cozy-generated module (.it) with its manifest (.cozy.json):
##
##   var music := CozyAdaptive.create(self, "res://music/level1.it", "res://music/level1.cozy.json")
##   music.set_intensity(0.7)                       # mutes layers above the threshold
##   music.transition_to("combat")                  # jumps at the next pattern boundary
##   music.transition_to("explore", "bridge")       # musical transition via a bridge section
##
## Requires the godot-openmpt GDExtension (MIT):
##   https://github.com/Dudejoe870/godot-openmpt
## The classes are reached through ClassDB, so this script parses (and
## load_module returns false with an error) where the extension is missing.
##
## Manifest shape (emitted by cozy's json2it next to the .it):
##   { "layers":   [{ "name": "...", "channels": [..], "above": 0.0 }, ...],
##     "sections": { "name": [firstOrder, lastOrder], ... },
##     "loop": "explore" }
##
## Sections loop themselves until a transition is requested. When the module
## arrives at a section's first order by itself (its own Bxx self-loop, a
## bridge's Bxx into its destination, an intro running on), the arrival is
## adopted without a seek, as the web runtime does, so the voices the jump
## carries ring on. Layer control is engine-level channel muting (libopenmpt
## interactive interface) — sample-accurate and free.
##
## libopenmpt is not thread-safe and the audio thread renders the module while
## the game thread moves it, so every seek, mute and position read holds
## AudioServer.lock(). The stream is opened with sample sync off (a section
## starts fresh; the seek need not replay the song up to it), and the channel
## mutes are re-applied after every seek.
class_name CozyAdaptive
extends Node

signal section_changed(section_name: String)

var manifest: Dictionary = {}
var section: String = ""
var intensity: float = 1.0
var player: AudioStreamPlayer

var _playback  # AudioStreamPlaybackMPT
var _queue: Array = []
var _next_boundary: bool = false
var _settling: String = ""
var _last_order: int = -1
var _last_row: int = -1


static func create(parent: Node, module_path: String, manifest_path: String) -> CozyAdaptive:
	var ca := CozyAdaptive.new()
	parent.add_child(ca)
	ca.load_module(module_path, manifest_path)
	return ca


## Returns false (with push_error) when the manifest or module cannot load, or
## when a manifest section reaches past the module's order list.
## Validation uses push_error rather than assert, which release exports strip.
## On a node that already plays a module, a load that passes those checks
## replaces it: the old player is stopped and freed, and its queued transitions
## are dropped. A load refused by them leaves the playing module as it was.
func load_module(module_path: String, manifest_path: String) -> bool:
	if not ClassDB.class_exists("AudioStreamMPT"):
		push_error("CozyAdaptive: the godot-openmpt extension (AudioStreamMPT) is not loaded; copy it into addons/ (https://github.com/Dudejoe870/godot-openmpt)")
		return false
	var parsed = JSON.parse_string(FileAccess.get_file_as_string(manifest_path))
	if not _valid_manifest(parsed):
		push_error("CozyAdaptive: invalid .cozy.json manifest: " + manifest_path)
		return false
	var data := FileAccess.get_file_as_bytes(module_path)
	if data.is_empty():
		push_error("CozyAdaptive: cannot read module: " + module_path)
		return false
	var stream := ClassDB.instantiate("AudioStreamMPT") as AudioStream
	if stream == null:
		push_error("CozyAdaptive: cannot create an AudioStreamMPT")
		return false
	stream.call("set_data", data)
	if (stream.call("get_data") as PackedByteArray).is_empty():
		push_error("CozyAdaptive: libopenmpt cannot read the module: " + module_path)
		return false
	# A section past the order list would seek to an order the module does not have.
	var orders: int = stream.call("get_num_orders")
	var past := _sections_past(parsed["sections"], orders)
	if not past.is_empty():
		push_error("CozyAdaptive: %s has %d orders; manifest sections reach past them: %s (%s)" % [module_path, orders, ", ".join(past), manifest_path])
		return false
	_unload()  # a module this node already plays, and its queued transitions
	manifest = parsed
	stream.set("loop_mode", 1)  # AudioStreamMPT.LOOP_ENABLED
	stream.set("sync_samples", false)  # applied when the module opens

	player = AudioStreamPlayer.new()
	player.stream = stream
	add_child(player)
	player.play()
	_playback = player.get_stream_playback()
	if _playback == null:
		push_error("CozyAdaptive: the module did not start playing: " + module_path)
		_unload()
		return false
	AudioServer.lock()
	_playback.call("set_sync_samples", false)  # also on the live playback
	AudioServer.unlock()

	var sections: Dictionary = manifest["sections"]
	var start: String = manifest.get("loop", sections.keys().front())
	_jump(start)  # applies the mutes for the current intensity
	return true


## Stops and frees the player and forgets the module, its manifest, section and
## queued transitions. The intensity stays for the next module.
func _unload() -> void:
	if player:
		player.stop()
		player.queue_free()
	player = null
	_playback = null
	manifest = {}
	section = ""
	_queue = []
	_next_boundary = false
	_settling = ""
	_last_order = -1
	_last_row = -1


func _valid_manifest(m) -> bool:
	if not (m is Dictionary) or not (m.get("sections") is Dictionary) or m["sections"].is_empty():
		return false
	for sec in m["sections"]:
		var r = m["sections"][sec]
		if not (r is Array) or r.size() != 2 or int(r[0]) < 0 or int(r[1]) < int(r[0]):
			return false
	if m.has("loop") and not m["sections"].has(m["loop"]):
		return false
	for layer in m.get("layers", []):
		if not (layer is Dictionary) or not (layer.get("channels") is Array):
			return false
	return true


## "name [first, last]" for every section whose last order is not in the module.
func _sections_past(sections: Dictionary, orders: int) -> PackedStringArray:
	var out := PackedStringArray()
	for sec in sections:
		var r: Array = sections[sec]
		if int(r[1]) >= orders:
			out.append("%s [%d, %d]" % [sec, int(r[0]), int(r[1])])
	return out


## 0..1 — layers with `above` greater than this are muted.
func set_intensity(x: float) -> void:
	intensity = clampf(x, 0.0, 1.0)
	_apply_mutes()


## Writes every layer's mute state for the current intensity. Called by
## set_intensity; _jump writes them inside its seek's lock.
func _apply_mutes() -> void:
	if _playback == null:
		return
	var mutes := _mute_list()
	AudioServer.lock()
	_write_mutes(mutes)
	AudioServer.unlock()


## [channel, muted] for every layer channel at the current intensity, worked
## out before the lock so nothing between lock() and unlock() can fail.
func _mute_list() -> Array:
	var out: Array = []
	for layer in manifest.get("layers", []):
		var active := intensity >= float(layer.get("above", 0.0))
		for ch in layer["channels"]:
			out.append([int(ch), not active])
	return out


## The caller holds AudioServer.lock().
func _write_mutes(mutes: Array) -> void:
	for m in mutes:
		_playback.call("set_channel_mute_status", m[0], m[1])


## Names of layers currently sounding at this intensity.
func active_layers() -> Array:
	var out: Array = []
	for layer in manifest.get("layers", []):
		if intensity >= float(layer.get("above", 0.0)):
			out.append(layer["name"])
	return out


## Move to a named section at the next pattern boundary.
## Pass a `via` section (e.g. "bridge") to route through it once on the way.
func transition_to(section_name: String, via: String = "", now: bool = false) -> void:
	if _playback == null:
		push_error("CozyAdaptive: no module loaded")
		return
	for sec in [section_name, via]:
		if sec != "" and not manifest["sections"].has(sec):
			push_error("CozyAdaptive: unknown section: " + sec)
			return
	_queue = [via, section_name] if via != "" else [section_name]
	_next_boundary = true
	if now or not player.playing:
		_advance()


func pause() -> void:
	if player:
		player.stream_paused = true

func resume() -> void:
	if player:
		player.stream_paused = false

func set_volume_db(db: float) -> void:
	if player:
		player.volume_db = db


func _range_of(section_name: String) -> Array:
	return manifest["sections"][section_name]


## Seeks to a section's first order. The seek and the mutes share one lock,
## so the audio thread never renders the new position with other mutes.
func _jump(section_name: String) -> void:
	var first := int(_range_of(section_name)[0])
	var mutes := _mute_list()
	section = section_name
	_settling = section_name
	_last_order = -1  # force re-evaluation: the jump may target the order we're on
	_last_row = -1
	AudioServer.lock()
	_playback.call("seek", first, 0)
	_write_mutes(mutes)  # a seek can reset the playback's channel state
	AudioServer.unlock()
	section_changed.emit(section_name)


## Starts a section at an order end. Where the module has arrived at its first
## order by itself, the section is adopted without a seek (SectionScheduler's
## _start in player/adaptive-sections.js); rows 0-1, as a frame poll can see
## the arrival a row late. Anywhere else it seeks.
func _start(section_name: String, order: int, row: int) -> void:
	if order == int(_range_of(section_name)[0]) and row <= 1:
		section = section_name
		section_changed.emit(section_name)
	else:
		_jump(section_name)


func _advance() -> void:
	if not _queue.is_empty():
		# A via section plays its complete range before the destination.
		_next_boundary = false
		_jump(_queue.pop_front())


func _process(_delta: float) -> void:
	if _playback == null or not player.playing:
		return
	AudioServer.lock()
	var order: int = _playback.call("get_current_order")
	var row: int = _playback.call("get_current_row")
	AudioServer.unlock()
	var previous_order := _last_order
	# An order ends on a new order, or on the same order again from a lower
	# row (a one-order loop; the poll may see row 1). Adaptive sections use
	# linear patterns; an SBx loop back is indistinguishable here. A row that
	# jumps to itself (a one-row self-looping section) never changes order or
	# row, so its end is not seen at all (README: a documented limitation).
	var row_wrapped := order == previous_order and row < _last_row
	var boundary := order != previous_order or row_wrapped
	_last_order = order
	_last_row = row
	if not boundary or section == "":
		return

	var r := _range_of(section)
	if _settling != "":
		if order >= int(r[0]) and order <= int(r[1]):
			_settling = ""
		return
	var target := ""
	if _next_boundary and not _queue.is_empty():
		_next_boundary = false
		target = String(_queue.pop_front())
	elif previous_order == int(r[1]) or order < int(r[0]) or order > int(r[1]):
		# The section's last order ended, or the module left the section: the
		# rest of a via route (the whole bridge first), or the same section.
		target = String(_queue.pop_front()) if not _queue.is_empty() else section
	if target != "":
		_start(target, order, row)
