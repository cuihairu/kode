extends RefCounted
# DEMO-GAME-027 Godot client skeleton — login chain state machine.
#
# Wire-for-wire mirror of the JS SDK boot loop (kbengine.js) and the demo
# bots loop (DEMO-023): loginapp connect -> importClientMessages(5) -> 518 ->
# hello + importServerErrorsDescr + login -> onLoginSuccessfully(502) ->
# baseapp redirect -> importClientMessages(207) -> 518 -> hello +
# importClientEntityDef(208) -> 519 -> loginBaseapp -> onCreatedProxies(504)
# -> server pushes client method onLoginOK -> reqSelectAvatar("") -> Avatar
# onEntityEnterWorld(507) + property updates (511).
#
# Message ids are never hardcoded beyond the JS SDK static bootstrap set
# (5/207/208/518, see message_ids.gd); everything else resolves by name from
# the server-driven import tables, so the skeleton keeps working if the
# engine renumbers its messages.

const MessageIds = preload("res://scripts/kb/message_ids.gd")
const PacketReader = preload("res://scripts/kb/packet_reader.gd")
const PacketWriter = preload("res://scripts/kb/packet_writer.gd")
const KbSocket = preload("res://scripts/kb/kb_socket.gd")
const Datatypes = preload("res://scripts/kb/datatypes.gd")
const ProtocolImport = preload("res://scripts/kb/protocol_import.gd")
const Entity = preload("res://scripts/kb/entity.gd")

signal stage(stage_name: String, info: Dictionary)
signal log_line(text: String)
signal entity_entered(entity: Entity)
signal entity_left_world(entity: Entity)
signal world_entered(entity: Entity)
signal avatar_props_changed(props: Dictionary)
signal failed(reason: String)

# Server KBEVersion::versionString() at the pinned demo engine (2.5.10);
# sent in hello. Mismatch is informational on the server, not a gate.
const ENGINE_VERSION := "2.5.10"
# Server script_version (kbengine_defaults.xml); the server DOES gate on
# this one — a mismatch answers Client_onScriptVersionNotMatch(522) and the
# follow-up login is rejected.
const SCRIPT_VERSION := "0.1.0"
# COMPONENT_CLIENT_TYPE MINI (common.h): a plain non-browser client. The
# server only special-cases BOTS(6) on the login body, which we must NOT be.
const CLIENT_TYPE_MINI := 7
# Server kicks silent clients after serverHeartbeatTick; 10s is well inside
# the JS SDK cadence (tick every heartbeatTick/2 seconds).
const HEARTBEAT_INTERVAL := 10.0

const STATE_CONNECT_LOGINAPP := "connect_loginapp"
const STATE_LOGINAPP_AUTH := "loginapp_auth"
const STATE_CONNECT_BASEAPP := "connect_baseapp"
const STATE_BASEAPP_BOOT := "baseapp_boot"
const STATE_IN_GAME := "in_game"

# Client_* message dispatch. Handler names are pinned here (no dynamic name
# building) so a table rename shows up as a loud "no handler" log line.
const HANDLERS := {
	"Client_onHelloCB": "_on_hello_cb",
	"Client_onScriptVersionNotMatch": "_on_script_version_not_match",
	"Client_onLoginSuccessfully": "_on_login_successfully",
	"Client_onLoginFailed": "_on_login_failed",
	"Client_onLoginBaseappFailed": "_on_login_baseapp_failed",
	"Client_onImportClientEntityDef": "_on_import_client_entity_def",
	"Client_onCreatedProxies": "_on_created_proxies",
	"Client_onRemoteMethodCall": "_on_remote_method_call",
	"Client_onRemoteMethodCallOptimized": "_on_remote_method_call_optimized",
	"Client_onEntityEnterWorld": "_on_entity_enter_world",
	"Client_onEntityLeaveWorld": "_on_entity_leave_world",
	"Client_onEntityLeaveWorldOptimized": "_on_entity_leave_world_optimized",
	"Client_onEntityEnterSpace": "_on_entity_enter_space",
	"Client_onEntityLeaveSpace": "_on_entity_leave_space",
	"Client_initSpaceData": "_on_init_space_data",
	"Client_onUpdatePropertys": "_on_update_propertys",
	"Client_onUpdatePropertysOptimized": "_on_update_propertys_optimized",
	"Client_onEntityDestroyed": "_on_entity_destroyed",
	"Client_onKicked": "_on_kicked",
	"Client_onAppActiveTickCB": "_on_app_active_tick_cb",
}

var state := STATE_CONNECT_LOGINAPP
var username := ""
var password := ""

var socket: KbSocket
var datatypes: Datatypes
var messages := {}        # 518 result: {by_name, by_id} (legs merged)
var module_table := {}    # 519 result
var entities := {}        # eid -> Entity
var entity_id_alias_list := []  # optimized eid decode (JS entityIDAliasIDList)
var wire_hexdump := false       # runner opt-in: log raw bytes for wire ids < 100
var entity_uuid := 0
var own_entity_id := 0    # proxy id from onCreatedProxies
var account_proxy: Entity
var space_id := 0
var avatar: Entity

var _buffered_props := {} # eid -> payload bytes (props before entity exists)
var _heartbeat_accum := 0.0

func _init() -> void:
	datatypes = Datatypes.new()
	socket = KbSocket.new()
	# Bootstrap framing: the four static ids from message_ids.gd; the 518
	# table import overwrites/extends this once it lands.
	socket.fixed_sizes = {
		MessageIds.LOGINAPP_IMPORT_CLIENT_MESSAGES: 0,
		MessageIds.BASEAPP_IMPORT_CLIENT_MESSAGES: 0,
		MessageIds.BASEAPP_IMPORT_CLIENT_ENTITY_DEF: 0,
		MessageIds.CLIENT_ON_IMPORT_CLIENT_MESSAGES: -1,
	}
	socket.connected.connect(_on_socket_connected)
	socket.message.connect(_on_socket_message)
	socket.disconnected.connect(_on_socket_disconnected)
	socket.frame_hex.connect(func(msg_id: int, body_len: int, hex: String) -> void:
		_log("wire id=%d len=%d %s" % [msg_id, body_len, hex]))

func start(p_username: String, p_password: String, login_ip: String, login_port: int) -> void:
	username = p_username
	password = p_password
	# Wire diagnosis (runner opt-in): dump low ids -- the unexported
	# app-internal ids are exactly where framing surprises live.
	if wire_hexdump:
		for msg_id in range(1, 100):
			socket.hexdump_ids[msg_id] = true
	_set_state(STATE_CONNECT_LOGINAPP, {"addr": "%s:%d" % [login_ip, login_port]})
	socket.connect_to(login_ip, login_port)

func finish() -> void:
	socket.close("app finish")

# Drive once per frame.
func tick(delta: float) -> void:
	socket.poll()
	_heartbeat_accum += delta
	if _heartbeat_accum >= HEARTBEAT_INTERVAL:
		_heartbeat_accum = 0.0
		_send_heartbeat()

func state_name() -> String:
	return state

# ---------------------------------------------------------------- lifecycle

func _set_state(s: String, info: Dictionary = {}) -> void:
	state = s
	_log("state -> %s %s" % [s, info])
	stage.emit(s, info)

func _log(text: String) -> void:
	log_line.emit(text)

func _on_socket_connected() -> void:
	if state == STATE_CONNECT_LOGINAPP:
		stage.emit("loginapp_connected", {})
		_send_bootstrap(MessageIds.LOGINAPP_IMPORT_CLIENT_MESSAGES)
		_set_state(STATE_LOGINAPP_AUTH, {"leg": "import"})
	elif state == STATE_CONNECT_BASEAPP:
		stage.emit("baseapp_connected", {})
		_send_bootstrap(MessageIds.BASEAPP_IMPORT_CLIENT_MESSAGES)
		_set_state(STATE_BASEAPP_BOOT, {"leg": "import"})

func _on_socket_disconnected(reason: String) -> void:
	_log("socket disconnected: %s" % reason)

# ---------------------------------------------------------------- dispatch

func _on_socket_message(msg_id: int, payload: PackedByteArray) -> void:
	if msg_id == MessageIds.CLIENT_ON_IMPORT_CLIENT_MESSAGES:
		_on_import_messages(PacketReader.new(payload))
		return
	var info: Dictionary = messages.get("by_id", {}).get(msg_id, {})
	var msg_name: String = info.get("name", "")
	var method_name: String = HANDLERS.get(msg_name, "")
	if method_name != "":
		call(method_name, PacketReader.new(payload))
	elif msg_name.begins_with("Client_"):
		_log("no handler for %s (%d), %d bytes" % [msg_name, msg_id, payload.size()])
	else:
		_log("ignore non-client msg %s (%d), %d bytes" % [msg_name, msg_id, payload.size()])

func _on_import_messages(r: RefCounted) -> void:
	var table := ProtocolImport.parse_message_table(r.whole_payload())
	# Merge legs (by_id/by_name, later leg wins): the baseapp table only
	# carries Baseapp-interface ids, while the fixed Client_* ids (519 entity
	# def import, 521 hello cb, 72 tick cb) live in the loginapp table and
	# must survive the merge or baseapp-leg dispatch loses its handlers.
	var merged := {
		"by_id": messages.get("by_id", {}),
		"by_name": messages.get("by_name", {}),
	}
	merged["by_id"].merge(table["by_id"], true)
	merged["by_name"].merge(table["by_name"], true)
	messages = merged
	for msg_id in table["by_id"]:
		socket.fixed_sizes[msg_id] = table["by_id"][msg_id]["len"]
	stage.emit("messages_imported", {"leg": _current_leg(), "count": table["by_name"].size()})
	if _current_leg() == "loginapp":
		# JS order (onImportClientMessagesCompleted): hello, then server
		# errors descr, then login — resolved by name from the fresh table.
		_send_hello()
		_send_by_name("Loginapp_importServerErrorsDescr", PackedByteArray())
		_send_login()
	else:
		_send_hello()
		_send_bootstrap(MessageIds.BASEAPP_IMPORT_CLIENT_ENTITY_DEF)

func _current_leg() -> String:
	return "baseapp" if state in [STATE_BASEAPP_BOOT, STATE_IN_GAME] else "loginapp"

# ---------------------------------------------------------------- handlers

func _on_hello_cb(r: RefCounted) -> void:
	var info := {
		"server_version": r.cstring(),
		"script_version": r.cstring(),
		"messages_digest": r.cstring(),
		"entity_def_digest": r.cstring(),
		"component_type": r.i32(),
	}
	stage.emit("hello_cb", info)

func _on_script_version_not_match(r: RefCounted) -> void:
	var server_script_version: String = r.cstring()
	stage.emit("script_version_not_match", {"server": server_script_version})
	failed.emit("script version not match, server wants %s" % server_script_version)

func _on_login_successfully(r: RefCounted) -> void:
	var account_name: String = r.cstring()
	var base_ip: String = r.cstring()
	var base_tcp_port: int = r.u16()
	var base_udp_port: int = r.u16()
	var server_datas: PackedByteArray = r.blob()
	stage.emit("login_ok", {
		"account": account_name,
		"baseapp": "%s:%d" % [base_ip, base_tcp_port],
		"udp_port": base_udp_port,
		"datas": server_datas.size(),
	})
	socket.close("loginapp done")
	_set_state(STATE_CONNECT_BASEAPP, {"addr": "%s:%d" % [base_ip, base_tcp_port]})
	socket.connect_to(base_ip, base_tcp_port)

func _on_login_failed(r: RefCounted) -> void:
	var code: int = r.u16()
	r.blob()
	stage.emit("login_failed", {"code": code})
	failed.emit("login failed code=%d" % code)

func _on_login_baseapp_failed(r: RefCounted) -> void:
	var code: int = r.u16()
	stage.emit("login_baseapp_failed", {"code": code})
	failed.emit("login baseapp failed code=%d" % code)

# 519: alias section + entity def modules. The reader cursor is at the
# payload start here, so the whole payload re-parses from scratch.
func _on_import_client_entity_def(r: RefCounted) -> void:
	module_table = ProtocolImport.parse_entity_defs(r.whole_payload(), datatypes)
	stage.emit("entity_defs_imported", {"modules": module_table["list"].size()})
	_send_login_baseapp()

func _on_created_proxies(r: RefCounted) -> void:
	entity_uuid = r.u64()
	var eid: int = r.i32()
	var entity_type: String = r.cstring()
	own_entity_id = eid
	# Two proxies arrive per session: the Account at login, then the selected
	# Avatar after reqSelectAvatar. account_proxy stays the Account; the
	# Avatar proxy is bound later in _on_entity_enter_world.
	if account_proxy == null:
		account_proxy = _create_entity(eid, entity_type)
		account_proxy.base_id = eid
	elif entities.get(eid) == null:
		_create_entity(eid, entity_type)
	stage.emit("proxies_created", {"eid": eid, "entity_type": entity_type, "uuid": entity_uuid})
	_replay_buffered_props(eid)

func _on_remote_method_call(r: RefCounted) -> void:
	var eid: int = r.i32()
	var entity: Entity = entities.get(eid)
	if entity == null:
		_log("remote method call for unknown entity %d" % eid)
		return
	var mod: Dictionary = module_table["by_name"].get(entity.entity_type, {})
	# Same leading component id (0 = none) as property streams, same width as
	# the method id (pcap of the live engine: 506 body = eid, 00, alias, args).
	var utype: int
	if mod.get("use_method_alias", false):
		r.u8() # component id
		utype = r.u8()
	else:
		r.u16() # component id
		utype = r.u16()
	var method: Dictionary = mod.get("client_methods_by_utype", {}).get(utype, {})
	if method.is_empty():
		_log("unknown client method utype=%d on %s" % [utype, entity.entity_type])
		return
	var args := []
	for arg_utype in method["args"]:
		args.append(datatypes.read(arg_utype, r))
	_log("method %s.%s(%s)" % [entity.entity_type, method["name"], str(args)])
	if method["name"] == "onLoginOK":
		stage.emit("on_login_ok", {"eid": eid})
		_send_req_select_avatar()

func _on_remote_method_call_optimized(r: RefCounted) -> void:
	# View-entity face: eid arrives through the alias list (u8 index unless
	# the list grew past 255), and the method utype is always the u8 alias
	# (the engine only picks this message when a method alias exists).
	var eid := _read_entity_id(r)
	var entity: Entity = entities.get(eid)
	if entity == null:
		_log("optimized method call for unknown entity %d" % eid)
		return
	var mod: Dictionary = module_table["by_name"].get(entity.entity_type, {})
	var utype: int = r.u8()
	var method: Dictionary = mod.get("client_methods_by_utype", {}).get(utype, {})
	if method.is_empty():
		_log("unknown optimized method utype=%d on %s" % [utype, entity.entity_type])
		return
	var args := []
	for arg_utype in method["args"]:
		args.append(datatypes.read(arg_utype, r))
	_log("method %s.%s(%s)" % [entity.entity_type, method["name"], str(args)])

func _on_entity_enter_world(r: RefCounted) -> void:
	var eid: int = r.i32()
	if own_entity_id > 0 and eid != own_entity_id:
		entity_id_alias_list.append(eid)
	var type_width: int = r.u16() if module_table["list"].size() > 255 else r.u8()
	var mod: Dictionary = module_table["by_utype"].get(type_width, {})
	var entity_type: String = mod.get("name", "<utype %d>" % type_width)
	var is_on_ground := true
	if r.remaining() > 0:
		is_on_ground = r.i8() != 0
	var entity: Entity = entities.get(eid)
	if entity == null:
		entity = _create_entity(eid, entity_type)
	entity.entity_type = entity_type
	entity.cell_id = eid
	entity.in_world = true
	_replay_buffered_props(eid)
	_log("enter world %s is_on_ground=%s" % [entity.describe(), str(is_on_ground)])
	entity_entered.emit(entity)
	# Bind the OWN avatar only: other players' avatars stream into the AOI
	# with the same entity_type, and binding them clobbers every downstream
	# consumer (panel, method sends) — the server then condemns the channel
	# for a proxy-id mismatch on the next entity call.
	if entity_type == "Avatar" and eid == own_entity_id:
		avatar = entity
		world_entered.emit(entity)

func _on_entity_leave_world(r: RefCounted) -> void:
	var eid: int = r.i32()
	r.u32() # space id
	var entity: Entity = entities.get(eid)
	if entity != null:
		entity.in_world = false
		entity.cell_id = 0
		entity_left_world.emit(entity)
	_forget_alias(eid)

# witness.cpp:813 flushes LEAVE_CLIENT_PENDING refs as the optimized variant
# (onEntityLeaveWorldOptimized, alias u8 through _addViewEntityIDToBundle),
# then updateEntitiesAliasID renumbers the remaining NORMAL refs -- drop the
# entity from the mirror list so every later alias index shifts the same way.
func _on_entity_leave_world_optimized(r: RefCounted) -> void:
	var eid: int = _read_entity_id(r)
	if eid == 0:
		return
	var entity: Entity = entities.get(eid)
	if entity != null:
		entity.in_world = false
		entity.cell_id = 0
		entity_left_world.emit(entity)
	_forget_alias(eid)

func _forget_alias(eid: int) -> void:
	var idx: int = entity_id_alias_list.find(eid)
	if idx >= 0:
		entity_id_alias_list.remove_at(idx)

func _on_entity_enter_space(r: RefCounted) -> void:
	# witness.cpp: [i32 entityID][u32 spaceID][i8 isOnGround when not on ground]
	var eid: int = r.i32()
	space_id = r.u32()
	_log("enter space %d entity %d" % [space_id, eid])

func _on_entity_leave_space(r: RefCounted) -> void:
	# witness.cpp: leave-space carries just the entity id, no space id.
	r.i32()

# spacememory.cpp: [u32 spaceID] then key/value cstring pairs (empty on the
# demo space, but the loop keeps the parser honest if data is ever attached).
func _on_init_space_data(r: RefCounted) -> void:
	space_id = r.u32()
	var datas := {}
	while r.remaining() > 0:
		var key: String = r.cstring()
		var value: String = r.cstring()
		datas[key] = value
	stage.emit("init_space_data", {"space_id": space_id, "datas": datas})

func _on_update_propertys(r: RefCounted) -> void:
	var eid: int = r.i32()
	_apply_property_stream(eid, r)

func _on_update_propertys_optimized(r: RefCounted) -> void:
	_apply_property_stream(_read_entity_id(r), r)

func _apply_property_stream(eid: int, r: RefCounted) -> void:
	var entity: Entity = entities.get(eid)
	if entity == null:
		# JS parity: buffer the whole payload (eid included) until the entity
		# is created by onCreatedProxies / onEntityEnterWorld, then replay it
		# through the eid-reading wrapper.
		_buffered_props[eid] = r.whole_payload()
		return
	var mod: Dictionary = module_table["by_name"].get(entity.entity_type, {})
	var props_by_utype: Dictionary = mod.get("props_by_utype", {})
	while r.remaining() > 0:
		# Every property entry carries a leading component id (0 = none)
		# before the key, with the same width as the key itself
		# (entity_macro.h addClientDataToStream / proxy.cpp initClientCellPropertys).
		var key: int
		if mod.get("use_property_alias", false):
			r.u8() # component id
			key = r.u8()
		else:
			r.u16() # component id
			key = r.u16()
		var prop: Dictionary = props_by_utype.get(key, {})
		if prop.is_empty():
			_log("unknown property key %d on %s" % [key, entity.entity_type])
			return
		var value: Variant = datatypes.read(prop["dtype"], r)
		entity.props[prop["name"]] = value
	if entity == avatar:
		avatar_props_changed.emit(entity.props)

func _on_entity_destroyed(r: RefCounted) -> void:
	var eid: int = r.i32()
	entities.erase(eid)

func _on_kicked(r: RefCounted) -> void:
	var code: int = r.u16()
	stage.emit("kicked", {"code": code})
	failed.emit("kicked code=%d" % code)

func _on_app_active_tick_cb(_r: RefCounted) -> void:
	pass # heartbeat acknowledged; kick watchdog is out of skeleton scope

# ---------------------------------------------------------------- entities

func _create_entity(eid: int, entity_type: String) -> Entity:
	var entity := Entity.new()
	entity.id = eid
	entity.entity_type = entity_type
	entities[eid] = entity
	return entity

func _replay_buffered_props(eid: int) -> void:
	if _buffered_props.has(eid):
		var payload: PackedByteArray = _buffered_props[eid]
		_buffered_props.erase(eid)
		_on_update_propertys(PacketReader.new(payload))

func _read_entity_id(r: RefCounted) -> int:
	if entity_id_alias_list.size() > 255:
		return r.i32()
	var alias_idx: int = r.u8()
	if alias_idx >= entity_id_alias_list.size():
		_log("entity id alias %d out of range (%d)" % [alias_idx, entity_id_alias_list.size()])
		return 0
	return entity_id_alias_list[alias_idx]

# ---------------------------------------------------------------- senders

func _send_bootstrap(msg_id: int) -> void:
	socket.send_message(msg_id, PackedByteArray(), 0)

func _send_by_name(name: String, payload: PackedByteArray) -> void:
	var info: Dictionary = messages.get("by_name", {}).get(name, {})
	if info.is_empty():
		_log("skip send %s (not in import table)" % name)
		return
	socket.send_message(info["id"], payload, info["len"])

func _send_hello() -> void:
	var w := PacketWriter.new()
	w.string(ENGINE_VERSION)
	w.string(SCRIPT_VERSION)
	w.blob(PackedByteArray()) # no encryption
	var name := "Baseapp_hello" if state in [STATE_BASEAPP_BOOT, STATE_IN_GAME] else "Loginapp_hello"
	_send_by_name(name, w.to_bytes())

func _send_login() -> void:
	var w := PacketWriter.new()
	w.i8(CLIENT_TYPE_MINI)
	w.blob(PackedByteArray()) # empty client datas
	w.string(username)
	w.string(password)
	# No entity-def digest: the server skips the digest check when the stream
	# runs empty (loginapp.cpp), which is exactly what the JS SDK relies on.
	_send_by_name("Loginapp_login", w.to_bytes())

func _send_login_baseapp() -> void:
	var w := PacketWriter.new()
	w.string(username)
	w.string(password)
	_send_by_name("Baseapp_loginBaseapp", w.to_bytes())
	stage.emit("login_baseapp_sent", {})

func _send_req_select_avatar() -> void:
	var entity := account_proxy
	if _send_base_method(entity, "reqSelectAvatar", func(w: PacketWriter) -> void:
		w.string("")): # empty = let the server pick first roster entry / create
		stage.emit("req_select_avatar_sent", {"eid": entity.id})

# Fire an exposed no/low-arg base method on an owned entity. Body layout:
# [i32 eid][u16 componentPropertyUID][u16 methodID][args...] (see
# Entity::onRemoteMethodCall in baseapp entity.cpp — it reads the component
# id then the utype itself, args follow in the method's own arg types).
func _send_base_method(entity, method_name: String, write_args: Callable = Callable()) -> bool:
	var mod: Dictionary = module_table["by_name"].get(entity.entity_type, {})
	var method: Dictionary = mod.get("base_methods_by_name", {}).get(method_name, {})
	if method.is_empty():
		failed.emit("%s missing from %s def" % [method_name, entity.entity_type])
		return false
	var w := PacketWriter.new()
	w.i32(entity.id)
	w.u16(0) # component property uid, 0 = plain entity method
	w.u16(method["utype"])
	if write_args.is_valid():
		write_args.call(w)
	_send_by_name("Entity_onRemoteMethodCall", w.to_bytes())
	return true

# Fire an exposed cell method on an owned entity. Same body layout as the
# base call, but on the dedicated pipe (EntityCallAbstract::newCall_ routes
# ENTITYCALL_TYPE_CELL to BaseappInterface::onRemoteCallCellMethodFromClient);
# the baseapp reads nothing but the channel proxy and appends the whole
# payload to CellappInterface::onRemoteCallMethodFromClient, whose reader is
# [i32 targetID][u16 componentPropertyUID][u16 methodID][args...] (the i32
# eid MUST stay: the baseapp forwards it verbatim, the cellapp consumes it).
func _send_cell_method(entity, method_name: String, write_args: Callable = Callable()) -> bool:
	var mod: Dictionary = module_table["by_name"].get(entity.entity_type, {})
	var method: Dictionary = mod.get("cell_methods_by_name", {}).get(method_name, {})
	if method.is_empty():
		failed.emit("%s missing from %s def" % [method_name, entity.entity_type])
		return false
	var w := PacketWriter.new()
	w.i32(entity.id)
	w.u16(0) # component property uid, 0 = plain entity method
	w.u16(method["utype"])
	if write_args.is_valid():
		write_args.call(w)
	_send_by_name("Baseapp_onRemoteCallCellMethodFromClient", w.to_bytes())
	return true

# DEMO-GAME-028: ask the server to advance practice; the exp property push
# that comes back is the deterministic panel-refresh trigger.
func send_practice() -> bool:
	if avatar == null:
		failed.emit("practice before own avatar entered the world")
		return false
	return _send_base_method(avatar, "reqPractice")

func _send_heartbeat() -> void:
	var name := "Loginapp_onClientActiveTick"
	if state in [STATE_BASEAPP_BOOT, STATE_IN_GAME]:
		name = "Baseapp_onClientActiveTick"
	_send_by_name(name, PackedByteArray())
