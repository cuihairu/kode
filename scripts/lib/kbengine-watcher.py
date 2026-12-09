"""Component discovery + queryWatcher client shared by the DEMO-GAME-042 live
legs (copied from scripts/kbvis001-watcher-probe.py, KB-VIS-001, which locked
the wire codec against src/backend/kbengineProtocol.ts):
  - discovery is a UDP query on the machine broadcast port 20086 (msg id 4);
  - a watcher query is a TCP frame on the component intaddr:intport with the
    per-component-type msgid from messages_fixed_defaults.xml, body = the
    NUL-terminated path; replies carry msgid 65502 (CONSOLE_WATCHERCB_MSGID).
Pure stdlib.
"""

import socket
import struct
import time

MACHINE_BROADCAST_PORT = 20086
MACHINE_MSG_QUERY_ALL_INTERFACES = 4
CONSOLE_WATCHER_CB_MSG_ID = 65502
WATCHER_QUERY_MSG_IDS = {
    1: 41006,
    2: 41003,
    3: 41004,
    4: 41005,
    5: 41002,
    6: 41001,
    10: 41008,
    13: 41007,
}
COMPONENT_NAMES = [
    "unknown", "dbmgr", "loginapp", "baseappmgr", "cellappmgr", "cellapp",
    "baseapp", "client", "machine", "console", "logger", "bots", "watcher",
    "interfaces", "tool",
]


def read_cstring(buf, off):
    end = buf.index(b"\x00", off)
    return buf[off:end].decode("utf-8", "replace"), end + 1


def parse_component_info(buf):
    """Mirror of parseComponentInfo (kbengineProtocol.ts): numerics little
    endian except the two ports (engine stores them big endian)."""
    off = 0
    uid = struct.unpack_from("<i", buf, off)[0]; off += 4
    username, off = read_cstring(buf, off)
    component_type = struct.unpack_from("<i", buf, off)[0]; off += 4
    component_id = struct.unpack_from("<Q", buf, off)[0]; off += 8
    off += 8  # componentIDEx
    off += 4  # globalOrderID
    group_order_id = struct.unpack_from("<i", buf, off)[0]; off += 4
    off += 4  # genuuidSections
    intaddr = ".".join(str(b) for b in buf[off:off + 4]); off += 4
    intport = struct.unpack_from(">H", buf, off)[0]; off += 2
    off += 4  # extaddr
    off += 2  # extport
    _, off = read_cstring(buf, off)  # extaddrEx
    pid = struct.unpack_from("<I", buf, off)[0]; off += 4
    off += 4  # cpu
    off += 4  # mem
    off += 4  # usedmem
    off += 1  # state
    off += 4  # machineID
    off += 8 * 4  # extradata..extradata3
    off += 4  # backaddr
    off += 2  # backport
    return {
        "name": COMPONENT_NAMES[component_type] if 0 <= component_type < len(COMPONENT_NAMES) else f"component_{component_type}",
        "componentType": component_type,
        "componentID": component_id,
        "groupOrderID": group_order_id,
        "intaddr": intaddr,
        "intport": intport,
        "pid": pid,
    }


def discover_components(timeout_s=1.5):
    """UDP query interfaces on the machine broadcast port; dedupe by
    type:id:pid."""
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.settimeout(0.3)
    sock.bind(("0.0.0.0", 0))
    port = sock.getsockname()[1]
    username = b"kode\x00"
    uid = -1
    body = struct.pack("<i", uid) + username + struct.pack(">H", port)
    frame = struct.pack("<HH", MACHINE_MSG_QUERY_ALL_INTERFACES, len(body)) + body
    sock.sendto(frame, ("127.0.0.1", MACHINE_BROADCAST_PORT))
    components = {}
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        try:
            data, _addr = sock.recvfrom(65536)
        except socket.timeout:
            continue
        try:
            info = parse_component_info(data)
        except (ValueError, struct.error, IndexError):
            continue
        components[f"{info['componentType']}:{info['componentID']}:{info['pid']}"] = info
    sock.close()
    return sorted(components.values(), key=lambda c: (c["componentType"], c["groupOrderID"]))


def _parse_watcher_frame(body):
    off = 0
    frame_type = body[off]; off += 1
    result = {"type": frame_type, "values": {}, "keys": []}
    if frame_type == 0:
        while off < len(body):
            path, off = read_cstring(body, off)
            name, off = read_cstring(body, off)
            value_id = struct.unpack_from("<H", body, off)[0]; off += 2
            value_type = body[off]; off += 1
            if value_type == 12:  # string
                value, off = read_cstring(body, off)
            else:
                # non-string scalars: the type sizes follow the watcher data
                # types; tolerate by recording the raw slice start only.
                value = body[off:off + 8].hex()
                off += 8
            result["values"][f"{path}/{name}"] = value
    elif frame_type == 1:
        _root, off = read_cstring(body, off)
        while off < len(body):
            key, off = read_cstring(body, off)
            result["keys"].append(key)
    return result


def query_watcher(info, path="", idle_s=1.0):
    """One queryWatcher against a component; collect WATCHERCB frames until
    the socket goes idle. The directory root is the EMPTY path."""
    msg_id = WATCHER_QUERY_MSG_IDS.get(info["componentType"])
    if msg_id is None:
        return {"skipped": f"no watcher query msgid for type {info['componentType']}"}
    body = path.encode("utf-8") + b"\x00"
    frame = struct.pack("<HH", msg_id, len(body)) + body
    frames = []
    sock = socket.create_connection((info["intaddr"], info["intport"]), timeout=idle_s)
    sock.settimeout(idle_s)
    sock.sendall(frame)
    buf = b""
    try:
        while True:
            try:
                chunk = sock.recv(65536)
            except socket.timeout:
                break
            if not chunk:
                break
            buf += chunk
            while len(buf) >= 4:
                frame_msg_id, frame_len = struct.unpack_from("<HH", buf, 0)
                total = 4 + frame_len
                if len(buf) < total:
                    break
                frame_body = buf[4:total]
                buf = buf[total:]
                if frame_msg_id == CONSOLE_WATCHER_CB_MSG_ID:
                    frames.append(_parse_watcher_frame(frame_body))
    finally:
        sock.close()
    keys, values = [], {}
    for parsed in frames:
        if parsed["type"] == 1:
            keys.extend(parsed["keys"])
        else:
            values.update(parsed["values"])
    return {"frames": len(frames), "rootKeys": sorted(set(keys)), "values": values}
