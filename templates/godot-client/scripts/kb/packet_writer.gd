extends RefCounted
# Little-endian writer for KBEngine message payloads.
#
# Strings are UTF-8 + NUL (no length prefix); blobs are u32 length + bytes.
# (DEMO-GAME-027: minimal protocol chain, mirrors the JS SDK Bundle payload
# writers; message framing itself lives in kb_socket.gd.)

var _buf := StreamPeerBuffer.new()

func _init() -> void:
	_buf.big_endian = false

func _put(b: PackedByteArray) -> void:
	_buf.put_data(b)

func u8(v: int) -> void:
	_buf.put_u8(v & 0xFF)

func i8(v: int) -> void:
	u8(v & 0xFF)

func u16(v: int) -> void:
	_buf.put_u16(v & 0xFFFF)

func i16(v: int) -> void:
	u16(v & 0xFFFF)

func u32(v: int) -> void:
	_buf.put_u32(v & 0xFFFFFFFF)

func i32(v: int) -> void:
	_buf.put_32(v)

func u64(v: int) -> void:
	_buf.put_u64(v)

func i64(v: int) -> void:
	_buf.put_64(v)

func f32(v: float) -> void:
	_buf.put_float(v)

func f64(v: float) -> void:
	_buf.put_double(v)

# UTF-8 + NUL terminator.
func string(s: String) -> void:
	_put(s.to_utf8_buffer())
	u8(0)

# u32 length + bytes.
func blob(b: PackedByteArray) -> void:
	u32(b.size())
	_put(b)

func to_bytes() -> PackedByteArray:
	return _buf.data_array
