extends VBoxContainer
# DEMO-GAME-028 stats panel: plain Label rows fed by the live property sync.
#
# Single formatting source: format_rows() is static, and the acceptance
# runner (scripts/panel_runner.gd) recomputes the same dict from the live
# entity props, then asserts every Label text matches — so headless CI
# verifies the data binding without a renderer.
#
# Rows without a wire data source (spirit stones, bag items — no such
# properties exist on the Avatar face yet) render an explicit
# "(no data source)" marker instead of a fake value.

var rows := {} # row key -> Label
# Bound ClientApp. Untyped on purpose: typing it needs a preload of
# client_app.gd, and the app side may grow panel preloads of its own.
var app

# Row draw order (title first, no-source rows last).
const ROW_ORDER := ["title", "hp", "realm", "exp", "roots", "pets", "sect", "stones", "bag"]

static func format_rows(props: Dictionary) -> Dictionary:
	var roots: Dictionary = props.get("spiritRoots", {})
	var pets = props.get("petList", [])
	var pets_text := "none" if (pets == null or (pets as Array).is_empty()) else str(pets)
	return {
		"title": "%s  Lv %d  race %d  path %d" % [
			str(props.get("name", "")), int(props.get("level", 0)),
			int(props.get("race", 0)), int(props.get("path", 0))],
		"hp": "HP: %d" % int(props.get("hp", 0)),
		"realm": "Realm: %d (body %d)" % [
			int(props.get("realm", 0)), int(props.get("bodyLevel", 0))],
		"exp": "EXP: %d" % int(props.get("experience", 0)),
		"roots": "Roots: metal %d / wood %d / water %d / fire %d / earth %d" % [
			int(roots.get("metal", 0)), int(roots.get("wood", 0)),
			int(roots.get("water", 0)), int(roots.get("fire", 0)),
			int(roots.get("earth", 0))],
		"pets": "Pets: %s" % pets_text,
		"sect": "Sect: %s (id %d, rank points %d)" % [
			str(props.get("sectName", "")), int(props.get("sectId", 0)),
			int(props.get("rankPoints", 0))],
		"stones": "Stones: (no data source yet)",
		"bag": "Bag: (no data source yet)",
	}

func _init(p_app = null) -> void:
	name = "StatsPanel"
	var texts := format_rows({})
	for key in ROW_ORDER:
		var label := Label.new()
		label.name = "Row_%s" % key
		label.text = str(texts[key])
		add_child(label)
		rows[key] = label
	if p_app != null:
		bind(p_app)

func bind(p_app) -> void:
	app = p_app
	app.world_entered.connect(_on_world_entered)
	app.avatar_props_changed.connect(_on_props_changed)
	# Panels are usually constructed mid-session (after the own avatar already
	# entered the world), so the enter signal will not replay: render now.
	if app.avatar != null:
		_refresh()

func _on_world_entered(_entity) -> void:
	_refresh()

func _on_props_changed(_props: Dictionary) -> void:
	_refresh()

func _refresh() -> void:
	var texts := format_rows(app.avatar.props)
	for key in ROW_ORDER:
		rows[key].text = str(texts[key])
