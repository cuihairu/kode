extends VBoxContainer
# DEMO-GAME-029 object view: in-world entity list + 2D top-down marker map.
#
# Single formatting source: entity_rows() and entity_markers() are static, and
# the acceptance runner (scripts/object_view_runner.gd) recomputes the same
# dicts from the live entity table, then asserts every Label and marker
# matches — so headless CI verifies the AOI binding without a renderer.
#
# The map plane is top-down: world +x maps right, world +z maps down, origin
# centered. WORLD_HALF_SPAN mirrors the engine cellapp defaultViewRadius
# (kbengine_defaults.xml radius 80), so every in-view entity maps inside the
# panel rect by construction; out-of-span entities would draw outside and the
# runner treats that as a failure rather than clamping (honest over pretty).

const WORLD_HALF_SPAN := 80.0
const MAP_SIZE := Vector2(160, 160)

# Mirror of cell/monster_ai.py AI_* encoding; aiState reaches the client now
# that Monster.def flags it CELL_AND_OTHER_CLIENTS (the view gate fix).
const AI_STATE_NAMES := {0: "IDLE", 1: "WANDER", 2: "CHASE", 3: "ATTACK", 4: "RETURN"}

var app # bound ClientApp (untyped: avoids a preload cycle with client_app.gd)
var rows := {}    # entity id -> Label
var markers := {} # entity id -> Vector2, recomputed every refresh

var _map_header: Label
var _list_box: VBoxContainer

# Static formatting source: entity id -> list row text, sorted by entity id.
# Position shown as (x, z) — the top-down plane drops y (height). Monsters
# carry their client-visible aiState as a bracket tag.
static func entity_rows(entities: Dictionary, own_id: int) -> Dictionary:
	var ids: Array = entities.keys()
	ids.sort()
	var out := {}
	for eid in ids:
		var entity = entities[eid]
		if not entity.in_world:
			continue
		var pos: Vector3 = entity.props.get("position", Vector3.ZERO)
		var who := " (you)" if eid == own_id else ""
		var state_tag := ""
		var state: int = int(entity.props.get("aiState", 255))
		if entity.entity_type == "Monster" and AI_STATE_NAMES.has(state):
			state_tag = " [%s]" % AI_STATE_NAMES[state]
		out[eid] = "%s(%d)%s%s @ (%.1f, %.1f)" % [
			entity.entity_type, eid, who, state_tag, pos.x, pos.z]
	return out

# Static mapping source: world (x, z) -> local panel coords for the markers.
static func entity_markers(entities: Dictionary, half_span: float, size: Vector2) -> Dictionary:
	var out := {}
	for eid in entities:
		var entity = entities[eid]
		if not entity.in_world:
			continue
		var pos: Vector3 = entity.props.get("position", Vector3.ZERO)
		out[eid] = Vector2(
			size.x * 0.5 + pos.x / half_span * size.x * 0.5,
			size.y * 0.5 + pos.z / half_span * size.y * 0.5)
	return out

func _init(p_app = null) -> void:
	name = "ObjectView"
	_map_header = Label.new()
	_map_header.name = "MapHeader"
	add_child(_map_header)
	_list_box = VBoxContainer.new()
	_list_box.name = "EntityList"
	add_child(_list_box)
	if p_app != null:
		bind(p_app)

func bind(p_app) -> void:
	app = p_app
	app.entity_entered.connect(_on_entity_changed)
	app.entity_left_world.connect(_on_entity_changed)
	# Panels are usually constructed mid-session (the own avatar already
	# entered the world), so render the current snapshot right away.
	set_process(true)
	_refresh()

func _process(_delta: float) -> void:
	# Positions stream in continuously for moving entities; re-render each
	# frame from the entity table (11 rows is nothing) instead of wiring a
	# per-property signal for every neighbor.
	_refresh()

func _on_entity_changed(_entity) -> void:
	_refresh()

func _refresh() -> void:
	if app == null:
		return
	var texts := entity_rows(app.entities, app.own_entity_id)
	markers = entity_markers(app.entities, WORLD_HALF_SPAN, MAP_SIZE)
	_map_header.text = "Entities in view: %d | map %dx%d spans +-%.0f" % [
		texts.size(), int(MAP_SIZE.x), int(MAP_SIZE.y), WORLD_HALF_SPAN]
	# Upsert labels in id order; drop labels for entities no longer in world.
	for eid in texts:
		if not rows.has(eid):
			var label := Label.new()
			label.name = "Entity_%d" % eid
			_list_box.add_child(label)
			rows[eid] = label
		rows[eid].text = texts[eid]
	for eid in rows.keys():
		if not texts.has(eid):
			rows[eid].queue_free()
			rows.erase(eid)
