extends Control
# DEMO-GAME-027 minimal onEnterWorld view: run the login chain and reflect
# its progress in a label. The real UI faces (panels, HUD) are later demo
# items; this scene exists so the skeleton boots as a project.

const ClientApp = preload("res://scripts/kb/client_app.gd")
const StatsPanel = preload("res://scripts/kb/stats_panel.gd")
const ObjectView = preload("res://scripts/kb/object_view.gd")

const DEFAULT_IP := "127.0.0.1"
const DEFAULT_PORT := 20013
const DEFAULT_ACCOUNT := "godot001"
const DEFAULT_PASSWORD := "pwd123456"

var app: ClientApp

@onready var status_label: Label = $Status

func _ready() -> void:
	var ip := DEFAULT_IP
	var port := DEFAULT_PORT
	var account := DEFAULT_ACCOUNT
	var password := DEFAULT_PASSWORD
	for arg in OS.get_cmdline_user_args():
		var kv := arg.trim_prefix("--").split("=")
		if kv.size() != 2:
			continue
		match kv[0]:
			"ip": ip = kv[1]
			"port": port = int(kv[1])
			"account": account = kv[1]
			"password": password = kv[1]

	app = ClientApp.new()
	app.stage.connect(_on_stage)
	app.log_line.connect(_on_log)
	app.world_entered.connect(_on_world_entered)
	app.failed.connect(_on_failed)
	app.start(account, password, ip, port)

func _process(delta: float) -> void:
	app.tick(delta)

func _on_stage(stage_name: String, info: Dictionary) -> void:
	status_label.text = "%s %s" % [stage_name, info]

func _on_log(text: String) -> void:
	print("[godot-client] %s" % text)

func _on_world_entered(entity) -> void:
	status_label.text = "%s entered the world" % entity.describe()
	# DEMO-GAME-028 stats panel, live-bound to the property sync.
	var panel := StatsPanel.new(app)
	add_child(panel)
	# DEMO-GAME-029 object view: AOI entity list + top-down marker map.
	var view := ObjectView.new(app)
	add_child(view)

func _on_failed(reason: String) -> void:
	status_label.text = "FAILED: %s" % reason
