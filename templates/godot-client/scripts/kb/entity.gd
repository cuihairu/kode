extends RefCounted
# Client-side entity mirror (minimal JS SDK Entity face).
#
# Property values live in `props` (plain dict, keyed by property name as
# declared in the .def) — the skeleton view and acceptance runner read from
# there; per-class behavior scripts are out of scope for DEMO-GAME-027.

var id := 0
var entity_type := "" # class name from the def module table (e.g. "Avatar")
var in_world := false
var base_id := 0      # base EntityCall id (0 = no base proxy)
var cell_id := 0      # cell EntityCall id (0 = no cell attached)
var props := {}

func describe() -> String:
	return "%s(id=%d)" % [entity_type, id]
