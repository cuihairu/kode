extends RefCounted
# Little-endian reader over a KBEngine message payload.
#
# KBEngine wire scalars are little-endian. Strings are UTF-8 with a single
# NUL terminator and no length prefix; blobs are u32 length + bytes.
#
# (DEMO-GAME-027: minimal protocol chain, mirrors the JS SDK MemoryStream.)
# Judgment: StreamPeerBuffer.get_data(n) returns Array [err, PackedByteArray]
# and GDScript force-casts the wrong side silently — use the typed scalar
# getters (get_u8/get_u16/...) everywhere, and unpack the Array only for
# bulk reads.

var _buf := StreamPeerBuffer.new()

func _init(data: PackedByteArray = PackedByteArray()) -> void:
	if data.size() > 0:
		_buf.data_array = data

func remaining() -> int:
	return _buf.get_available_bytes()

# The full payload this reader wraps (independent of the current cursor);
# used to re-parse a 519 body or to buffer an 511 body for later replay.
func whole_payload() -> PackedByteArray:
	return _buf.data_array

func u8() -> int:
	return _buf.get_u8()

func i8() -> int:
	return _buf.get_8()

func u16() -> int:
	return _buf.get_u16()

func i16() -> int:
	return _buf.get_16()

func u32() -> int:
	return _buf.get_u32()

func i32() -> int:
	return _buf.get_32()

# GDScript ints are 64-bit signed, so u64 values >= 2^63 wrap negative;
# engine u64 fields (entity uuid) stay far below that in demo scale.
func u64() -> int:
	return _buf.get_u64()

func i64() -> int:
	return _buf.get_64()

func f32() -> float:
	return _buf.get_float()

func f64() -> float:
	return _buf.get_double()

func raw(n: int) -> PackedByteArray:
	if _buf.get_available_bytes() < n:
		push_error("packet_reader: short read want=%d have=%d" % [n, _buf.get_available_bytes()])
		return PackedByteArray()
	var res: Array = _buf.get_data(n)
	if res[0] != OK:
		push_error("packet_reader: get_data error %d" % res[0])
		return PackedByteArray()
	return res[1]

# NUL-terminated UTF-8 string (KBEngine STRING / UNICODE_STRING on the wire).
func cstring() -> String:
	var bytes := PackedByteArray()
	while remaining() > 0:
		var c := u8()
		if c == 0:
			break
		bytes.append(c)
	return bytes.get_string_from_utf8()

# u32 length prefixed byte array (KBEngine BLOB).
func blob() -> PackedByteArray:
	var n := u32()
	return raw(n)
