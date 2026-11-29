extends SceneTree
# DEMO-GAME-028 headless real-machine acceptance: the stats panel binds to
# the live property sync and refreshes when a practice push advances exp.
#
# Run (from the repo root, engine already started):
#   godot --headless --path templates/godot-client \
#     --script res://scripts/panel_runner.gd -- \
#     --account=godotp001 --password=pwd123456 --ip=127.0.0.1 --port=20013 \
#     --timeout=60 --evidence=/tmp/godot-panel.log
#
# Anchors: login chain reaches the world, panel rows match the live entity
# props (format_rows is the single source), the no-data-source rows stay
# honest, a reqPractice round-trip advances exp, and the property-change
# signal fires and re-renders the panel. Exit code 0 = all green.

const ClientApp = preload("res://scripts/kb/client_app.gd")
const StatsPanel = preload("res://scripts/kb/stats_panel.gd")

var app
var panel
var anchors := {}
var anchor_details := {}
var log_records := []
var elapsed := 0.0
var timeout := 60.0
var practice_at := -1.0
var exp_before := -1
var world_at := -1.0
var finished := false
var finalized := false
var evidence_path := ""

func _initialize() -> void:
	var account := "godotp001"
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
	for key in ["world_entered", "panel_built", "panel_rows_match", "panel_no_source_honest", "props_signal_seen", "exp_advanced"]:
		anchors[key] = false

	app = ClientApp.new()
	if app == null:
		print("[godot-panel] client app failed to construct")
		quit(1)
		return
	app.stage.connect(_on_stage)
	app.log_line.connect(_on_log)
	app.world_entered.connect(_on_world_entered)
	app.avatar_props_changed.connect(_on_props_changed)
	app.failed.connect(_on_failed)
	print("[godot-panel] start account=%s %s:%d" % [account, ip, port])
	app.start(account, password, ip, port)

func _process(delta: float) -> bool:
	if app == null:
		quit(1)
		return true
	app.tick(delta)
	elapsed += delta
	# One second in the world, fire practice; settle 8s for the push loop.
	if world_at > 0.0 and practice_at < 0.0 and elapsed >= world_at + 1.0:
		practice_at = elapsed
		exp_before = int(app.avatar.props.get("experience", -1))
		var ok: bool = app.send_practice()
		anchors["practice_sent"] = ok
		_on_log("practice sent ok=%s exp_before=%d" % [str(ok), exp_before])
	if world_at > 0.0 and not finished and elapsed >= world_at + 9.0:
		_evaluate()
	if elapsed >= timeout:
		_on_log("TIMEOUT after %ss" % elapsed)
		_evaluate()
	return finished

func _on_stage(stage_name: String, info: Dictionary) -> void:
	_on_log("stage %s %s" % [stage_name, info])
	if stage_name == "login_ok" or stage_name == "on_login_ok" or stage_name == "req_select_avatar_sent" or stage_name == "proxies_created":
		anchors[stage_name] = true
		anchor_details[stage_name] = info

func _on_world_entered(entity) -> void:
	world_at = elapsed
	anchors["world_entered"] = true
	anchor_details["world_entered"] = {"eid": entity.id, "entity_type": entity.entity_type}
	panel = StatsPanel.new(app)
	root.add_child(panel)
	anchors["panel_built"] = panel.rows.size() == panel.ROW_ORDER.size()
	anchor_details["panel_built"] = {"rows": panel.rows.keys()}
	_on_log("panel built rows=%s" % str(panel.rows.keys()))

func _on_props_changed(props: Dictionary) -> void:
	anchors["props_signal_seen"] = true
	anchor_details["props_signal_seen"] = {"experience": props.get("experience", null)}

func _on_failed(reason: String) -> void:
	_on_log("FAILED: %s" % reason)
	app.finish()
	_evaluate()

func _evaluate() -> void:
	if finished:
		return
	finished = true
	if panel != null and app.avatar != null:
		var expected: Dictionary = StatsPanel.format_rows(app.avatar.props)
		var mismatches := []
		for key in panel.ROW_ORDER:
			var got := str(panel.rows[key].text)
			if got != str(expected[key]):
				mismatches.append({"row": key, "got": got, "expected": str(expected[key])})
		anchors["panel_rows_match"] = mismatches.is_empty()
		anchor_details["panel_rows_match"] = {"mismatches": mismatches}
		var honest := str(panel.rows["stones"].text).contains("(no data source") \
			and str(panel.rows["bag"].text).contains("(no data source")
		anchors["panel_no_source_honest"] = honest
		if exp_before >= 0:
			anchors["exp_advanced"] = int(app.avatar.props.get("experience", 0)) > exp_before
			anchor_details["exp_advanced"] = {"before": exp_before, "after": int(app.avatar.props.get("experience", 0))}
	var passed := true
	for key in anchors:
		if not anchors[key]:
			passed = false
	print("[godot-panel] anchors:")
	for key in anchors:
		print("[godot-panel]   %s = %s %s" % [key, anchors[key], anchor_details.get(key, "")])
	print("[godot-panel] result=%s" % ("PASS" if passed else "FAIL"))
	_write_evidence(passed)
	app.finish()
	if passed:
		quit(0)
	else:
		quit(1)

func _on_log(text: String) -> void:
	print("[godot-panel] %s" % text)
	log_records.append({"elapsed": snappedf(elapsed, 0.001), "line": text})

func _write_evidence(passed: bool) -> void:
	var path := evidence_path
	if path == "":
		path = "user://DEMO-GAME-028-panel.log"
	var f := FileAccess.open(path, FileAccess.WRITE)
	if f == null:
		print("[godot-panel] cannot open evidence file %s" % path)
		return
	for rec in log_records:
		f.store_line(JSON.stringify(rec))
	f.store_line(JSON.stringify({"elapsed": snappedf(elapsed, 0.001), "anchors": anchors, "anchor_details": anchor_details, "result": "PASS" if passed else "FAIL"}))
	f.close()
	print("[godot-panel] evidence written to %s" % path)
