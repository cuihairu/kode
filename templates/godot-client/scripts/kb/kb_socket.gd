extends RefCounted
# TCP socket with the KBEngine message framing.
#
# Wire layout (mirrors KBEngine Bundle::send / MessageHandler onmessage):
#   u16 msgID
#   fixed-length message (table msgLen >= 0): body follows, no length field
#   variable-length message (table msgLen == -1):
#     u16 payloadLen (+ u32 realLen when payloadLen == LEN_ESCAPE)
#
# send_message() takes the resolved fixed size (>= 0) or -1 for variable so
# this class stays free of message-table knowledge. TCP partial reads are
# absorbed by _rxbuf; frames are only decoded once fully arrived.

signal message(msg_id: int, payload: PackedByteArray)
# Wire-level diagnosis: when hexdump_ids is non-empty, every frame whose id
# is a key also emits frame_hex with the raw header+body leading bytes, so a
# mis-split can be decoded off-line against the message table.
signal frame_hex(msg_id: int, body_len: int, hex: String)
var hexdump_ids := {}
signal connected
signal disconnected(reason: String)

const MessageIds = preload("res://scripts/kb/message_ids.gd")

var tcp: StreamPeerTCP
var fixed_sizes := {} # msg id -> fixed body size (table msgLen), -1 = variable

var _rxbuf := PackedByteArray()
var _connected_emitted := false

func _init() -> void:
	tcp = StreamPeerTCP.new()
	tcp.set_no_delay(true)

func connect_to(ip: String, port: int) -> int:
	var err := tcp.connect_to_host(ip, port)
	return err

func close(reason := "client close") -> void:
	if tcp.get_status() != StreamPeerTCP.STATUS_NONE:
		tcp.disconnect_from_host()
	# Reset the connected gate here, not only in poll()'s NONE/ERROR branch:
	# the loginapp->baseapp handoff closes and reconnects in the same frame,
	# so poll never observes STATUS_NONE and the stale gate would swallow the
	# second connected signal.
	_connected_emitted = false
	# Drop any half-received frame: the buffer belongs to the link that just
	# closed. The loginapp->baseapp handoff reconnects in the same frame, so
	# leftover bytes would otherwise be decoded as the start of the baseapp
	# stream (wrong msg id -> permanent frame mis-split).
	_rxbuf.clear()
	disconnected.emit(reason)

# Named to avoid Object.is_connected (signal membership), which it would
# otherwise override.
func is_link_up() -> bool:
	return tcp.get_status() == StreamPeerTCP.STATUS_CONNECTED

# Drive once per frame: promote TCP state, drain bytes, decode whole frames.
func poll() -> void:
	tcp.poll()
	var status := tcp.get_status()
	if status == StreamPeerTCP.STATUS_CONNECTED and not _connected_emitted:
		_connected_emitted = true
		connected.emit()
	if status == StreamPeerTCP.STATUS_CONNECTED:
		var avail := tcp.get_available_bytes()
		while avail > 0:
			var chunk := avail if avail < 65536 else 65536
			var res := tcp.get_partial_data(chunk)
			if res[0] != OK:
				close("tcp read error %d" % res[0])
				return
			_rxbuf.append_array(res[1])
			avail = tcp.get_available_bytes()
		_decode_frames()
	elif status == StreamPeerTCP.STATUS_ERROR or status == StreamPeerTCP.STATUS_NONE:
		if _connected_emitted:
			disconnected.emit("tcp status %d" % status)
			_connected_emitted = false
		# the link is gone: its half-received frames go with it (see close())
		_rxbuf.clear()

func send_message(msg_id: int, payload: PackedByteArray, fixed_size: int) -> void:
	var out := PackedByteArray()
	out.append(msg_id & 0xFF)
	out.append((msg_id >> 8) & 0xFF)
	if fixed_size < 0:
		var n := payload.size()
		if n < MessageIds.LEN_ESCAPE:
			out.append(n & 0xFF)
			out.append((n >> 8) & 0xFF)
		else:
			out.append(0xFF)
			out.append(0xFF)
			var m := n
			for _i in range(4):
				out.append(m & 0xFF)
				m >>= 8
	out.append_array(payload)
	if tcp.get_status() == StreamPeerTCP.STATUS_CONNECTED:
		tcp.put_data(out)

func _decode_frames() -> void:
	while true:
		if _rxbuf.size() < 2:
			return
		var msg_id := int(_rxbuf[0]) | (int(_rxbuf[1]) << 8)
		var fixed_size: int = fixed_sizes.get(msg_id, -1)
		var header_len := 2
		var body_len := -1
		if fixed_size >= 0:
			body_len = fixed_size
		else:
			if _rxbuf.size() < 4:
				return
			var short_len := int(_rxbuf[2]) | (int(_rxbuf[3]) << 8)
			if short_len == MessageIds.LEN_ESCAPE:
				if _rxbuf.size() < 8:
					return
				body_len = 0
				for _i in range(4):
					body_len |= int(_rxbuf[4 + _i]) << (8 * _i)
				header_len = 8
			else:
				body_len = short_len
				header_len = 4
		if _rxbuf.size() < header_len + body_len:
			return
		var payload := _rxbuf.slice(header_len, header_len + body_len)
		if hexdump_ids.has(msg_id):
			var n: int = mini(32, header_len + body_len)
			var hex := ""
			for _i in range(n):
				hex += "%02x " % _rxbuf[_i]
			frame_hex.emit(msg_id, body_len, hex)
		_rxbuf = _rxbuf.slice(header_len + body_len)
		message.emit(msg_id, payload)
