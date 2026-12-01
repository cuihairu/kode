extends SceneTree
# DEMO-GAME-027 headless real-machine acceptance runner.
#
# Mirrors the demo bots loop anchors (DEMO-023): loginapp connect -> 518 ->
# hello/login -> 502 -> baseapp redirect -> 518 -> 519 defs -> loginBaseapp
# -> 504 proxy -> server-pushed onLoginOK -> reqSelectAvatar("") -> Avatar
# onEntityEnterWorld + client-visible property updates.
#
# Run (from the repo root, engine already started):
#   godot --headless --path templates/godot-client \
#     --script res://scripts/acceptance_runner.gd \
#     -- --evidence=docs/acceptance-evidence/evidence/DEMO-GAME-027-godot.log
#
# Optional user args (after --):
#   --account=godot001 --password=pwd123456 --ip=127.0.0.1 --port=20013
#   --timeout=90
# Exit code 0 = every anchor green; the evidence log is JSONL, one record
# per anchor/log line, mirroring the demo acceptance-evidence convention.

const ClientApp = preload("res://scripts/kb/client_app.gd")

# Anchors in bots-loop order. Each flips true on the matching stage signal.
const ANCHOR_STAGES := {
	"loginapp_connected": "loginapp_connected",
	"messages_imported_loginapp": "messages_imported",
	"hello_cb": "hello_cb",
	"login_ok": "login_ok",
	"baseapp_connected": "baseapp_connected",
	"messages_imported_baseapp": "messages_imported",
	"entity_defs_imported": "entity_defs_imported",
	"login_baseapp_sent": "login_baseapp_sent",
	"proxies_created": "proxies_created",
	"on_login_ok": "on_login_ok",
	"req_select_avatar_sent": "req_select_avatar_sent",
	# avatar_enter_world / avatar_props are not stage signals: they live in
	# WORLD_ANCHORS below and flip in _on_world_entered.
}

# Anchors that flip on the world_entered SIGNAL instead of a stage. They
# are pre-registered false like the stage anchors (2026-12-01 review fix:
# they used to be created only when the world leg fired, so a run that
# timed out before entering the world finalized with every registered
# anchor true -> false PASS; a missed anchor is now always a FAIL).
const WORLD_ANCHORS := ["avatar_enter_world", "avatar_props"]

var app
var anchors := {}
var anchor_details := {}
var log_records := []
var elapsed := 0.0
var timeout := 90.0
var finished := false
var finalized := false
var evidence_path := ""

func _initialize() -> void:
	var account := "godot001"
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
	for key in ANCHOR_STAGES:
		anchors[key] = false
	for key in WORLD_ANCHORS:
		anchors[key] = false

	app = ClientApp.new()
	if app == null:
		print("[godot-acceptance] client app failed to construct")
		quit(1)
		return
	app.stage.connect(_on_stage)
	app.log_line.connect(_on_log)
	app.world_entered.connect(_on_world_entered)
	app.failed.connect(_on_failed)
	print("[godot-acceptance] start account=%s %s:%d" % [account, ip, port])
	app.start(account, password, ip, port)

func _process(delta: float) -> bool:
	if app == null:
		quit(1)
		return true
	app.tick(delta)
	elapsed += delta
	if finished and not app.socket.is_link_up():
		_finalize()
		return true
	if elapsed >= timeout:
		_on_log("TIMEOUT after %ss" % elapsed)
		_finalize()
		return true
	return false

func _on_stage(stage_name: String, info: Dictionary) -> void:
	_on_log("stage %s %s" % [stage_name, info])
	if stage_name == "messages_imported":
		# One stage name per server leg; split into two anchors so the
		# evidence log shows both 518 imports independently.
		var key := "messages_imported_loginapp" if info.get("leg", "") == "loginapp" else "messages_imported_baseapp"
		anchors[key] = true
		anchor_details[key] = info
		return
	for key in ANCHOR_STAGES:
		if ANCHOR_STAGES[key] == stage_name:
			anchors[key] = true
			anchor_details[key] = info

func _on_world_entered(entity) -> void:
	_on_log("WORLD ENTERED %s props=%s" % [entity.describe(), entity.props])
	anchors["avatar_enter_world"] = true
	anchor_details["avatar_enter_world"] = {"eid": entity.id, "entity_type": entity.entity_type}
	anchors["avatar_props"] = _props_probe_ok()
	anchor_details["avatar_props"] = app.avatar.props.duplicate()
	app.finish()
	finished = true

func _on_failed(reason: String) -> void:
	_on_log("FAILED: %s" % reason)
	finished = true
	app.finish()

func _on_log(text: String) -> void:
	print("[godot-acceptance] %s" % text)
	log_records.append({"elapsed": snappedf(elapsed, 0.001), "line": text})

func _props_probe_ok() -> bool:
	var props: Dictionary = app.avatar.props
	if props.get("name", "") == "":
		return false
	return props.has("level") or props.has("hp") or props.has("spiritRoots")

func _finalize() -> void:
	if finalized:
		return
	finalized = true
	var passed := true
	for key in anchors:
		if not anchors[key]:
			passed = false
	print("[godot-acceptance] anchors:")
	for key in anchors:
		print("[godot-acceptance]   %s = %s %s" % [key, anchors[key], anchor_details.get(key, "")])
	print("[godot-acceptance] result=%s" % ("PASS" if passed else "FAIL"))
	_write_evidence(passed)
	if passed:
		quit(0)
	else:
		quit(1)

func _write_evidence(passed: bool) -> void:
	var path := evidence_path
	if path == "":
		path = "user://DEMO-GAME-027-godot.log"
	var f := FileAccess.open(path, FileAccess.WRITE)
	if f == null:
		print("[godot-acceptance] cannot open evidence file %s" % path)
		return
	for rec in log_records:
		f.store_line(JSON.stringify(rec))
	f.store_line(JSON.stringify({"elapsed": snappedf(elapsed, 0.001), "anchors": anchors, "anchor_details": anchor_details, "result": "PASS" if passed else "FAIL"}))
	f.close()
	print("[godot-acceptance] evidence written to %s" % path)
