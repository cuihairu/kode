extends RefCounted
# KBEngine datatype registry + codecs.
#
# The Client_onImportClientEntityDef (519) alias section binds utype ids and
# display names to types; FIXED_DICT entries carry their key order and child
# utypes, ARRAY entries carry their item utype. Child utypes may reference
# aliases that have not been parsed yet, so resolution happens lazily through
# the registries below at read/write time (the JS SDK does the same via its
# deferred bind() pass).
#
# Values decode to plain GDScript types: ints/floats/String/PackedByteArray
# for builtins, Array for ARRAY, Dictionary for FIXED_DICT (declared key
# order). PYTHON family is rejected loudly — no demo entity property uses it
# on a client-visible face, and silently returning null would hide drift.

const MessageIds = preload("res://scripts/kb/message_ids.gd")

var by_utype := {} # int -> codec dict
var by_name := {}  # String -> codec dict (builtin names + alias valnames)

func _simple(kind: String) -> Dictionary:
	return {"kind": kind}

func _builtin_defaults() -> void:
	for t in MessageIds.BUILTIN_TYPES:
		if t in ["FIXED_DICT", "ARRAY", "PYTHON", "PY_DICT", "PY_LIST", "PY_TUPLE"]:
			continue
		by_name[t] = _simple(t)

func _init() -> void:
	_builtin_defaults()

# One alias-section entry from 519. extra is only set for FIXED_DICT
# ({"keys": Array of {name, utype}, "implementedBy": String}) and
# ARRAY ({"item": int}).
func register_alias(utype: int, name: String, valname: String, extra: Dictionary = {}) -> void:
	var codec: Dictionary
	if name == "FIXED_DICT":
		codec = {"kind": "FIXED_DICT", "keys": extra.get("keys", []), "implementedBy": extra.get("implementedBy", "")}
	elif name == "ARRAY":
		codec = {"kind": "ARRAY", "item": int(extra.get("item", 0))}
	elif by_name.has(name):
		codec = by_name[name]
	else:
		push_error("datatypes: alias %s(%d) references unknown base type %s" % [valname, utype, name])
		codec = _simple("UINT8")
	var display := valname if valname.length() > 0 else "Null_%d" % utype
	by_utype[utype] = codec
	by_name[display] = codec

func read(utype: int, r: RefCounted) -> Variant:
	var codec: Dictionary = by_utype.get(utype, {})
	if codec.is_empty():
		push_error("datatypes: read for unbound utype %d" % utype)
		return null
	var kind: String = codec["kind"]
	match kind:
		"INT8": return r.i8()
		"INT16": return r.i16()
		"INT32": return r.i32()
		"INT64": return r.i64()
		"UINT8": return r.u8()
		"UINT16": return r.u16()
		"UINT32": return r.u32()
		"UINT64": return r.u64()
		"FLOAT": return r.f32()
		"DOUBLE": return r.f64()
		"STRING", "UNICODE_STRING": return r.cstring()
		"BLOB": return r.blob()
		"VECTOR2": return Vector2(r.f32(), r.f32())
		"VECTOR3": return Vector3(r.f32(), r.f32(), r.f32())
		"VECTOR4": return Vector4(r.f32(), r.f32(), r.f32(), r.f32())
		"ARRAY":
			var count: int = r.u32()
			# Bound the count by the bytes left in the frame (2026-12-01 review
			# fix): every item costs at least one byte (an empty nested ARRAY
			# still carries its u32 count), so a count above the remaining
			# buffer cannot be a valid frame. Without this gate a corrupt or
			# hostile u32 count spins range(count) through billions of reads
			# that silently return 0 past the end.
			var left: int = r.remaining()
			if count > left:
				push_error("datatypes: ARRAY count %d exceeds the %d bytes left in the frame" % [count, left])
				return null
			var out := []
			for _i in range(count):
				out.append(read(codec["item"], r))
			return out
		"FIXED_DICT":
			var out := {}
			for key in codec["keys"]:
				out[key["name"]] = read(key["utype"], r)
			return out
		_:
			push_error("datatypes: no codec for kind %s (utype %d)" % [kind, utype])
			return null

func write(utype: int, w: RefCounted, value: Variant) -> bool:
	var codec: Dictionary = by_utype.get(utype, {})
	if codec.is_empty():
		push_error("datatypes: write for unbound utype %d" % utype)
		return false
	var kind: String = codec["kind"]
	match kind:
		"INT8": w.i8(value)
		"INT16": w.i16(value)
		"INT32": w.i32(value)
		"INT64": w.i64(value)
		"UINT8": w.u8(value)
		"UINT16": w.u16(value)
		"UINT32": w.u32(value)
		"UINT64": w.u64(value)
		"FLOAT": w.f32(value)
		"DOUBLE": w.f64(value)
		"STRING", "UNICODE_STRING": w.string(value)
		"BLOB": w.blob(value)
		"VECTOR2":
			w.f32(value.x); w.f32(value.y)
		"VECTOR3":
			w.f32(value.x); w.f32(value.y); w.f32(value.z)
		"VECTOR4":
			w.f32(value.x); w.f32(value.y); w.f32(value.z); w.f32(value.w)
		"ARRAY":
			w.u32(value.size())
			for item in value:
				write(codec["item"], w, item)
		"FIXED_DICT":
			for key in codec["keys"]:
				write(key["utype"], w, value.get(key["name"]))
		_:
			push_error("datatypes: no codec for kind %s (utype %d)" % [kind, utype])
			return false
	return true
