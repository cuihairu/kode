#!/usr/bin/env python3
"""KB-VIS-001 one-shot live probe: queryWatcher root measurement + telnet_service port/password.

Self-contained, pure stdlib (same precedent as scripts/exec008-engine-probe.py). Mirrors the
wire codec locked in src/backend/kbengineProtocol.ts so the two faces cannot drift silently:
  - component discovery: UDP to the machine broadcast port 20086, msg id 4
    (KBE_MACHINE_BROADCAST_SEND_PORT = KBE_PORT_START + 86, kbe/src/lib/network/common.h),
    body = int32 uid + cstring username + uint16 reply port in network byte order
    (kbengineProtocol.ts writeUInt16LE(swapUint16(port)) == big-endian bytes);
  - watcher query: TCP to component intaddr:intport, frame = uint16LE msgid + uint16LE len + body,
    body = cstring path; reply frames with msgid 65502 (CONSOLE_WATCHERCB_MSGID,
    kbe/src/lib/helper/console_helper.h): type byte 0 = value tuples
    (cstring path, cstring name, uint16 id, uint8 valueType, value), type 1 = directory listing
    (cstring rootPath, then cstring keys to end of frame);
  - watcher query msgids per component type from messages_fixed_defaults.xml via
    WATCHER_QUERY_MSG_IDS (kbengineProtocol.ts:114-123).

Usage:
    python3 scripts/kbvis001-watcher-probe.py [--out <evidence file>] [--idle 1.5]

Exit codes: 0 = probe ran and wrote evidence (an empty watcher reply is a valid measurement,
not a failure); 2 = argument error. Evidence is appended line by line to --out.
"""

import argparse
import os
import socket
import struct
import sys
import time
from datetime import datetime

MACHINE_BROADCAST_PORT = 20086
MACHINE_MSG_QUERY_ALL_INTERFACES = 4
CONSOLE_WATCHER_CB_MSG_ID = 65502
# Component type -> watcher query msgid (kbengineProtocol.ts WATCHER_QUERY_MSG_IDS;
# engine basis messages_fixed_defaults.xml <Cellapp::queryWatcher> etc.)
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
WATCHER_VALUE_TYPE_STRING = 12

out_file = None


def log(line: str) -> None:
    """Timestamped evidence line: stdout + appended evidence file."""
    stamped = f"[{datetime.now().strftime('%Y-%m-%d %H:%M:%S')}] {line}"
    print(stamped)
    if out_file is not None:
        with open(out_file, "a", encoding="utf-8") as handle:
            handle.write(stamped + "\n")


def read_cstring(buf: bytes, off: int):
    """One NUL-terminated utf8 string; returns (value, next offset)."""
    end = buf.index(b"\x00", off)
    return buf[off:end].decode("utf-8", "replace"), end + 1


def parse_component_info(buf: bytes) -> dict:
    """Mirror of parseComponentInfo (kbengineProtocol.ts:380-434): all numerics
    little-endian except the two ports, which the engine stores big-endian
    (the TS side swaps via swapUint16 after a LE read == plain '>H' unpack)."""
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
    off += 4  # cpu float
    off += 4  # mem float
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


def discover_components(timeout_s: float) -> list:
    """UDP query interfaces on the machine broadcast port; dedupe by type:id:pid
    (same key rule as discoverLocalComponents, kbengineProtocol.ts:766-841)."""
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.settimeout(timeout_s)
    sock.bind(("0.0.0.0", 0))
    port = sock.getsockname()[1]
    username = (os.environ.get("USER") or os.environ.get("LOGNAME") or "unknown").encode("utf-8") + b"\x00"
    uid = os.getuid() if hasattr(os, "getuid") else -1
    body = struct.pack("<i", uid) + username + struct.pack(">H", port)
    frame = struct.pack("<HH", MACHINE_MSG_QUERY_ALL_INTERFACES, len(body)) + body
    sock.sendto(frame, ("127.0.0.1", MACHINE_BROADCAST_PORT))
    components = {}
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        try:
            data, _addr = sock.recvfrom(65536)
        except socket.timeout:
            break
        try:
            info = parse_component_info(data)
        except (ValueError, struct.error):
            continue
        key = f"{info['componentType']}:{info['componentID']}:{info['pid']}"
        components[key] = info
    sock.close()
    return sorted(components.values(), key=lambda c: (c["componentType"], c["groupOrderID"]))


def read_cstring_at(buf: bytes, off: int):
    return read_cstring(buf, off)


def parse_watcher_frame(body: bytes) -> dict:
    """Mirror of parseWatcherFrame (kbengineProtocol.ts:441-516)."""
    off = 0
    frame_type = body[off]; off += 1
    result = {"type": frame_type, "path": None, "values": {}, "keys": []}
    if frame_type == 0:
        while off < len(body):
            path, off = read_cstring_at(body, off)
            name, off = read_cstring_at(body, off)
            off += 2  # watcherId
            value_type = body[off]; off += 1
            if value_type == WATCHER_VALUE_TYPE_STRING:
                value, off = read_cstring_at(body, off)
            elif value_type in (1, 2, 5, 6):  # UINT8/UINT16/INT8/INT16
                size = {1: 1, 2: 2, 5: 1, 6: 2}[value_type]
                value = int.from_bytes(body[off:off + size], "little", signed=value_type in (5, 6))
                off += size
            elif value_type in (3, 7):  # UINT32/INT32
                value = struct.unpack_from("<i" if value_type == 7 else "<I", body, off)[0]; off += 4
            elif value_type in (4, 8):  # UINT64/INT64
                value = struct.unpack_from("<q", body, off)[0]; off += 8
            elif value_type == 9:  # FLOAT
                value = struct.unpack_from("<f", body, off)[0]; off += 4
            elif value_type == 10:  # DOUBLE
                value = struct.unpack_from("<d", body, off)[0]; off += 8
            elif value_type == 11:  # CHAR
                value = body[off:off + 1].decode("utf-8", "replace"); off += 1
            elif value_type == 13:  # BOOL
                value = body[off] != 0; off += 1
            elif value_type == 14:  # COMPONENT_TYPE
                value = struct.unpack_from("<i", body, off)[0]; off += 4
            else:
                raise ValueError(f"unsupported watcher value type {value_type} at {off - 1}")
            result["values"][f"{path}/{name}"] = value
        result["path"] = ""
    else:
        root, off = read_cstring_at(body, off)
        result["path"] = "" if root == "/" else root
        while off < len(body):
            key, off = read_cstring_at(body, off)
            result["keys"].append(key)
    return result


def query_watcher(info: dict, path: str, idle_s: float) -> dict:
    """One queryWatcher against a component; collect WATCHERCB frames until
    the socket goes idle (the engine may split the listing across frames).
    The directory root is the EMPTY path (measured 2026-12-05: '' lists '/'
    with its child keys; '/' itself lists nothing — the engine string-compares
    the query against stored path prefixes)."""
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
                    frames.append(parse_watcher_frame(frame_body))
    finally:
        sock.close()
    keys = []
    values = 0
    for parsed in frames:
        if parsed["type"] == 1:
            keys.extend(parsed["keys"])
        else:
            values += len(parsed["values"])
    return {"frames": len(frames), "rootKeys": sorted(set(keys)), "valueTuples": values}


def probe_telnet(host: str, port: int, password: str, idle_s: float) -> dict:
    """One telnet_service auth attempt. Enter is CR (telnet_handler.cpp onRecvInput
    treats only CR, or CR followed by LF/NUL, as command end); a wrong password
    re-enters the PASSWD state silently (telnet_handler.cpp processCommand), so
    'no welcome banner' is the rejection signal."""
    try:
        sock = socket.create_connection((host, port), timeout=idle_s)
        sock.settimeout(idle_s)
        banner = sock.recv(4096)
        sock.sendall(password.encode("utf-8") + b"\r\n")
        time.sleep(0.5)
        try:
            resp = sock.recv(65536)
        except socket.timeout:
            resp = b""
        sock.close()
    except OSError as exc:
        return {"verdict": "unreachable", "detail": str(exc)}
    if not banner.startswith(b"password:"):
        return {"verdict": "no-prompt", "detail": banner[:80].decode("utf-8", "replace")}
    if not resp:
        return {"verdict": "rejected-silent", "detail": "no welcome after password"}
    return {"verdict": "accepted", "detail": resp[:100].decode("utf-8", "replace")}


def main() -> int:
    global out_file
    parser = argparse.ArgumentParser(description="KB-VIS-001 queryWatcher/telnet_service live probe")
    parser.add_argument("--out", default="docs/acceptance-evidence/evidence/KB-VIS-001-probe.log")
    parser.add_argument("--idle", type=float, default=1.5, help="socket idle seconds per query")
    parser.add_argument(
        "--telnet", action="append", default=[],
        metavar="PORT:PASSWORD", help="telnet_service auth attempt, repeatable")
    args = parser.parse_args()
    out_file = args.out
    os.makedirs(os.path.dirname(out_file) or ".", exist_ok=True)
    log(f"KB-VIS-001 probe start idle={args.idle}s")

    components = discover_components(args.idle)
    log(f"discovered {len(components)} components via UDP :{MACHINE_BROADCAST_PORT}")
    for info in components:
        log(
            f"  component {info['name']}{info['groupOrderID']} type={info['componentType']} "
            f"pid={info['pid']} int={info['intaddr']}:{info['intport']}"
        )
    if not components:
        log("VERDICT discovery-empty: no engine answering on the machine broadcast port (engine not running?)")
        return 0

    telnet_ports = []
    watcher_empty = []
    for info in components:
        result = query_watcher(info, "", args.idle)
        if "skipped" in result:
            log(f"  queryWatcher {info['name']}{info['groupOrderID']}: skipped ({result['skipped']})")
            continue
        keys = result["rootKeys"]
        log(
            f"  queryWatcher {info['name']}{info['groupOrderID']} '' -> frames={result['frames']} "
            f"valueTuples={result['valueTuples']} rootSubpaths={len(keys)} keys={keys}"
        )
        if not keys and result["valueTuples"] == 0:
            watcher_empty.append(info["name"])
            log(f"  VERDICT {info['name']}: empty watcher reply at root -> ENABLE_WATCHERS not effective in this build")
        else:
            second = query_watcher(info, "/root", args.idle)
            if "skipped" not in second:
                log(
                    f"  queryWatcher {info['name']}{info['groupOrderID']} '/root' -> "
                    f"valueTuples={second['valueTuples']} childKeys={second['rootKeys']}"
                )
        if 33000 <= info["intport"] <= 33999:
            telnet_ports.append(f"{info['intaddr']}:{info['intport']}")
    if not watcher_empty:
        log("VERDICT all-components-nonempty: ENABLE_WATCHERS effective in this build; queryWatcher usable by the KB-VIS panels")
    log(f"components whose intport sits in the telnet_service band 33000..33999: {telnet_ports or 'none'}")

    for spec in args.telnet:
        port_text, _, password = spec.partition(":")
        try:
            port = int(port_text)
        except ValueError:
            log(f"  telnet {spec}: bad spec (want PORT:PASSWORD)")
            continue
        result = probe_telnet("127.0.0.1", port, password, args.idle)
        log(f"  telnet 127.0.0.1:{port} pw-len={len(password)} -> {result['verdict']} ({result.get('detail', '')!r})")
    log("KB-VIS-001 probe end")
    return 0


if __name__ == "__main__":
    sys.exit(main())
