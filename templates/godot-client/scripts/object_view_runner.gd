extends SceneTree
# DEMO-GAME-029 headless real-machine acceptance: the object view binds to the
# live AOI stream — neighbors enter/leave the view, the entity list matches the
# entity table, and every 2D top-down marker lands inside the map rect.
#
# Run (from the repo root, engine already started):
#   godot --headless --path templates/godot-client \
#     --script res://scripts/object_view_runner.gd -- \
#     --account=godotv001 --password=pwd123456 --ip=127.0.0.1 --port=20013 \
#     --timeout=90 --evidence=/tmp/godot-object-view.log
#
# Anchors: login reaches the world, the view builds, at least one non-self
# neighbor and one Monster appear (the demo spawns a monster ring 10-20 units
# from the origin, inside the 80-unit view radius), list rows match the live
# entity table (entity_rows is the single source), markers stay in bounds, an
# AOI enter and a leave are both observed, and the space face decodes
# (initSpaceData + enter space -> space 1). Exit code 0 = all green.

const ClientApp = preload("res://scripts/kb/client_app.gd")
const ObjectView = preload("res://scripts/kb/object_view.gd")

var app
var view
var anchors := {}
var anchor_details := {}
var log_records := []
var elapsed := 0.0
var timeout := 90.0
var world_at := -1.0
var left_seen := 0
var enter_seen := 0
var finished := false
var evidence_path := ""
var combat_started := false
var combat_tick := 0.0
var combat_attacks := 0
var wire_hexdump := false

func _initialize() -> void:
	var account := "godotv001"
	var password := "pwd123456"
	var ip := "127.0.0.1"
	var port := 20013
	for arg in OS.get_cmdline_user_args():
		var kv := arg.trim_prefix("--").split("=")
		if kv.size() != 2:
			continue
		match kv[0]:
			"account": account = kv[1]
			"password": password = kv[1]
			"ip": ip = kv[1]
			"port": port = int(kv[1])
			"timeout": timeout = float(kv[1])
			"evidence": evidence_path = kv[1]
			"wire": wire_hexdump = kv[1] == "1"
	for key in ["world_entered", "view_built", "neighbors_seen", "monster_seen", "rows_match", "markers_in_bounds", "aoi_enter_seen", "aoi_leave_seen", "space_parse_ok"]:
		anchors[key] = false

	app = ClientApp.new()
	app.wire_hexdump = wire_hexdump
	app.stage.connect(_on_stage)
	app.log_line.connect(_on_log)
	app.world_entered.connect(_on_world_entered)
	app.entity_entered.connect(_on_entity_entered)
	app.entity_left_world.connect(_on_entity_left_world)
	app.failed.connect(_on_failed)
	print("[godot-view] start account=%s %s:%d" % [account, ip, port])
	app.start(account, password, ip, port)

func _process(delta: float) -> bool:
	if app == null:
		quit(1)
		return true
	app.tick(delta)
	elapsed += delta
	_drive_combat(delta)
	# Leave closes early: the first AOI leave after a settle window is the
	# acceptance fact (kills land within ~20-40s of the fight loop starting).
	if world_at > 0.0 and not finished and left_seen >= 1 and elapsed >= world_at + 30.0:
		_evaluate()
	if world_at > 0.0 and not finished and elapsed >= world_at + 65.0:
		_evaluate()
	if elapsed >= timeout:
		_on_log("TIMEOUT after %ss" % elapsed)
		_evaluate()
	return finished

# DEMO-GAME-029: drive the demo combat loop from the godot client itself so a
# monster death is deterministic inside the probe window (bot kills happen
# mostly on respawned monsters far outside this avatar's view). The entry
# radar ping already set aiTargetId on the cell; reqGoto walks there,
# reqAttack strikes once in range -- the death then fires the optimized
# leave-world message this probe counts.
func _drive_combat(delta: float) -> void:
	if finished or world_at <= 0.0:
		return
	if not combat_started:
		if elapsed >= world_at + 12.0 and app.avatar != null:
			combat_started = true
			_on_log("combat drive start")
		else:
			return
	combat_tick += delta
	if combat_tick < 0.5 or app.avatar == null:
		return
	combat_tick = 0.0
	var apos: Vector3 = app.avatar.props.get("position", Vector3.ZERO)
	var best_eid := 0
	var best_dist := 1e12
	for eid in app.entities:
		var entity = app.entities[eid]
		if not entity.in_world or entity.entity_type != "Monster":
			continue
		var pos: Vector3 = entity.props.get("position", Vector3.ZERO)
		var dx := pos.x - apos.x
		var dz := pos.z - apos.z
		var d := dx * dx + dz * dz
		if d < best_dist:
			best_dist = d
			best_eid = eid
	if best_eid == 0:
		return
	if app._send_cell_method(app.avatar, "reqGoto"):
		combat_attacks += 1
	if app._send_cell_method(app.avatar, "reqAttack", func(w) -> void:
		w.u32(best_eid)):
		combat_attacks += 1

func _on_stage(stage_name: String, info: Dictionary) -> void:
	_on_log("stage %s %s" % [stage_name, info])
	if stage_name == "login_ok" or stage_name == "on_login_ok" or stage_name == "req_select_avatar_sent" or stage_name == "proxies_created":
		anchors[stage_name] = true
		anchor_details[stage_name] = info
	elif stage_name == "init_space_data":
		anchor_details["init_space_data"] = info

func _on_world_entered(entity) -> void:
	world_at = elapsed
	anchors["world_entered"] = true
	anchor_details["world_entered"] = {"eid": entity.id, "entity_type": entity.entity_type}
	view = ObjectView.new(app)
	root.add_child(view)
	anchors["view_built"] = view.rows.size() >= 1
	anchor_details["view_built"] = {"rows": view.rows.size()}
	_on_log("view built rows=%d" % view.rows.size())

func _on_entity_entered(entity) -> void:
	enter_seen += 1
	_on_log("aoi enter %s" % entity.describe())

func _on_entity_left_world(entity) -> void:
	left_seen += 1
	_on_log("aoi leave %s" % entity.describe())

func _on_failed(reason: String) -> void:
	_on_log("FAILED: %s" % reason)
	app.finish()
	_evaluate()

func _evaluate() -> void:
	if finished:
		return
	finished = true
	var neighbors := 0
	var monsters := 0
	for eid in app.entities:
		var entity = app.entities[eid]
		if not entity.in_world or eid == app.own_entity_id:
			continue
		neighbors += 1
		if entity.entity_type == "Monster":
			monsters += 1
	anchors["neighbors_seen"] = neighbors >= 1
	anchor_details["neighbors_seen"] = {"neighbors": neighbors}
	anchors["monster_seen"] = monsters >= 1
	anchor_details["monster_seen"] = {"monsters": monsters}
	if view != null:
		var expected: Dictionary = ObjectView.entity_rows(app.entities, app.own_entity_id)
		var mismatches := []
		for eid in expected:
			var label = view.rows.get(eid)
			if label == null:
				mismatches.append({"eid": eid, "got": "<missing>", "expected": expected[eid]})
			elif label.text != expected[eid]:
				mismatches.append({"eid": eid, "got": label.text, "expected": expected[eid]})
		for eid in view.rows:
			if not expected.has(eid):
				mismatches.append({"eid": eid, "got": view.rows[eid].text, "expected": "<gone>"})
		anchors["rows_match"] = mismatches.is_empty()
		anchor_details["rows_match"] = {"rows": expected.size(), "mismatches": mismatches}
		var outside := []
		for eid in view.markers:
			var m: Vector2 = view.markers[eid]
			if m.x < 0.0 or m.y < 0.0 or m.x > ObjectView.MAP_SIZE.x or m.y > ObjectView.MAP_SIZE.y:
				outside.append({"eid": eid, "marker": [m.x, m.y]})
		anchors["markers_in_bounds"] = view.markers.size() > 0 and outside.is_empty()
		anchor_details["markers_in_bounds"] = {"markers": view.markers.size(), "outside": outside}
	anchors["aoi_enter_seen"] = enter_seen >= 1
	anchor_details["aoi_enter_seen"] = {"enters": enter_seen}
	anchors["aoi_leave_seen"] = left_seen >= 1
	anchor_details["aoi_leave_seen"] = {"leaves": left_seen, "combat_attacks": combat_attacks}
	anchors["space_parse_ok"] = app.space_id == 1 and anchor_details.has("init_space_data")
	anchor_details["space_parse_ok"] = {"space_id": app.space_id}
	var passed := true
	for key in anchors:
		if not anchors[key]:
			passed = false
	print("[godot-view] anchors:")
	for key in anchors:
		print("[godot-view]   %s = %s %s" % [key, anchors[key], anchor_details.get(key, "")])
	print("[godot-view] result=%s" % ("PASS" if passed else "FAIL"))
	_write_evidence(passed)
	app.finish()
	if passed:
		quit(0)
	else:
		quit(1)

func _on_log(text: String) -> void:
	print("[godot-view] %s" % text)
	log_records.append({"elapsed": snappedf(elapsed, 0.001), "line": text})

func _write_evidence(passed: bool) -> void:
	var path := evidence_path
	if path == "":
		path = "user://DEMO-GAME-029-view.log"
	var f := FileAccess.open(path, FileAccess.WRITE)
	if f == null:
		print("[godot-view] cannot open evidence file %s" % path)
		return
	for rec in log_records:
		f.store_line(JSON.stringify(rec))
	f.store_line(JSON.stringify({"elapsed": snappedf(elapsed, 0.001), "anchors": anchors, "anchor_details": anchor_details, "result": "PASS" if passed else "FAIL"}))
	f.close()
	print("[godot-view] evidence written to %s" % path)
