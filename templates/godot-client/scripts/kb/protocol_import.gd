extends RefCounted
# Parsers for the two server-driven import payloads:
#
#  518 Client_onImportClientMessages — message table:
#    u16 count, then per entry:
#      u16 msgID, i16 msgLen, STRING name, i8 argstype, u8 argSize,
#      u8[argSize] argTypes
#    msgLen >= 0 marks a fixed-length message; -1 marks variable length.
#
#  519 Client_onImportClientEntityDef — alias section + module sections
#  (field-for-field mirror of the JS SDK reader in kbengine.js):
#    u16 aliasSize, then per alias:
#      u16 utype, STRING name, STRING valname
#      FIXED_DICT: u8 keySize, STRING implementedBy,
#                  keySize x (STRING keyname, u16 keyutype)
#      ARRAY:      u16 uitemtype
#    then until end of stream, per module:
#      STRING name, u16 utype,
#      u16 propSize, u16 clientMethodSize, u16 baseMethodSize, u16 cellMethodSize
#      properties: u16 utype, u32 flags, i16 aliasID, STRING name,
#                  STRING defaultStr, u16 datatypeUtype
#      methods:    u16 utype, i16 aliasID, STRING name,
#                  u8 argSize, argSize x u16 datatypeUtype

const PacketReader = preload("res://scripts/kb/packet_reader.gd")

# Returns {by_name: {name: {id, len}}, by_id: {id: {id, name, len}}}.
static func parse_message_table(data: PackedByteArray) -> Dictionary:
	var r := PacketReader.new(data)
	var by_name := {}
	var by_id := {}
	var count: int = r.u16()
	for _i in range(count):
		var msg_id: int = r.u16()
		var msg_len: int = r.i16()
		var msg_name: String = r.cstring()
		var argstype: int = r.i8()
		var arg_size: int = r.u8()
		var arg_types := []
		for _j in range(arg_size):
			arg_types.append(r.u8())
		var info := {"id": msg_id, "name": msg_name, "len": msg_len, "argstype": argstype, "args": arg_types}
		if msg_name.length() > 0:
			by_name[msg_name] = info
		by_id[msg_id] = info
	return {"by_name": by_name, "by_id": by_id}

# Parses the alias section into datatypes and returns the module table:
# {list: Array of module dicts, by_name: {...}, by_utype: {...}}.
# Module dict:
#   {name, utype, use_property_alias, use_method_alias,
#    props_by_utype: {int: prop}, props_by_name,
#    client_methods_by_utype, client_methods_by_name,
#    base_methods_by_name, cell_methods_by_name}
# prop = {utype, flags, alias_id, name, default_str, dtype}
# method = {utype, alias_id, name, args: Array of datatype utypes}
#
# Index mirror (JS SDK kbengine.js): an aliased property/method is keyed by
# its alias id ONLY (the utype key is not written), so the 511/506 readers
# decode exactly the key widths the wire carries.
static func parse_entity_defs(data: PackedByteArray, datatypes: RefCounted) -> Dictionary:
	var r := PacketReader.new(data)
	var alias_size: int = r.u16()
	for _i in range(alias_size):
		var utype: int = r.u16()
		var name: String = r.cstring()
		var valname: String = r.cstring()
		var extra := {}
		if name == "FIXED_DICT":
			var key_size: int = r.u8()
			var keys := []
			extra["implementedBy"] = r.cstring()
			for _j in range(key_size):
				var keyname: String = r.cstring()
				var keyutype: int = r.u16()
				keys.append({"name": keyname, "utype": keyutype})
			extra["keys"] = keys
		elif name == "ARRAY":
			extra["item"] = r.u16()
		datatypes.register_alias(utype, name, valname, extra)

	var list := []
	var by_name := {}
	var by_utype := {}
	while r.remaining() > 0:
		var mod := _parse_module(r)
		list.append(mod)
		by_name[mod["name"]] = mod
		by_utype[mod["utype"]] = mod
	return {"list": list, "by_name": by_name, "by_utype": by_utype}

static func _parse_module(r: RefCounted) -> Dictionary:
	var mod_name: String = r.cstring()
	var utype: int = r.u16()
	var prop_size: int = r.u16()
	var client_method_size: int = r.u16()
	var base_method_size: int = r.u16()
	var cell_method_size: int = r.u16()

	var props_by_utype := {}
	var props_by_name := {}
	var use_prop_alias := false
	for _i in range(prop_size):
		var prop_utype: int = r.u16()
		var flags: int = r.u32()
		var alias_id: int = r.i16()
		var prop_name: String = r.cstring()
		var default_str: String = r.cstring()
		var dtype: int = r.u16()
		var prop := {"utype": prop_utype, "flags": flags, "alias_id": alias_id,
			"name": prop_name, "default_str": default_str, "dtype": dtype}
		props_by_name[prop_name] = prop
		if alias_id != -1:
			props_by_utype[alias_id] = prop
			use_prop_alias = true
		else:
			props_by_utype[prop_utype] = prop
		# JS parity note: the JS reader assigns usePropertyDescrAlias on every
		# property (last one wins). The engine emits a module consistently, so
		# keeping the last-wins mirror is safe.

	var client_by_utype := {}
	var client_by_name := {}
	var use_method_alias := false
	for _i in range(client_method_size):
		var m := _parse_method(r)
		client_by_name[m["name"]] = m
		if m["alias_id"] != -1:
			client_by_utype[m["alias_id"]] = m
			use_method_alias = true
		else:
			client_by_utype[m["utype"]] = m

	var base_by_name := {}
	for _i in range(base_method_size):
		var m := _parse_method(r)
		base_by_name[m["name"]] = m

	var cell_by_name := {}
	for _i in range(cell_method_size):
		var m := _parse_method(r)
		cell_by_name[m["name"]] = m

	return {"name": mod_name, "utype": utype,
		"use_property_alias": use_prop_alias, "use_method_alias": use_method_alias,
		"props_by_utype": props_by_utype, "props_by_name": props_by_name,
		"client_methods_by_utype": client_by_utype, "client_methods_by_name": client_by_name,
		"base_methods_by_name": base_by_name, "cell_methods_by_name": cell_by_name}

static func _parse_method(r: RefCounted) -> Dictionary:
	var utype: int = r.u16()
	var alias_id: int = r.i16()
	var name: String = r.cstring()
	var arg_size: int = r.u8()
	var args := []
	for _j in range(arg_size):
		args.append(r.u16())
	return {"utype": utype, "alias_id": alias_id, "name": name, "args": args}
