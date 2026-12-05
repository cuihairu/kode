#!/usr/bin/env python3
"""KB-VIS-009 one-shot live probe: objectPools watermark face.

Reads, straight off the watcher tree (65502):
  - directory root/objectPools: pool child keys (never guessed — enumerated);
  - per pool <Type>: size / max / isDestroyed / memory / totalAllocs
    (watch_pools.cpp:398-456 registers the nine lib pools on every app:
    Bundle/Address/MemoryStream/TCPPacket/TCPPacketReceiver/UDPPacket/
    UDPPacketReceiver/EndPoint/Channel; watch_obj_pools.cpp:118-139 adds
    Witness/EntityRef on cellapp);
  - size >= max warning shape (pool exhausted, falls back to bare new);
  - optional --points leg: read objectPools/TraceLogs (+ objectPools/
    CellTraceLogs on cellapp) — the engine installs per-allocation-point
    watchers objectPools/<Pool>/<point> on that read (watch_pools.cpp:325-392)
    — then re-enumerates so AOI hotspot counters become visible.

Each round prints its wall time so the polling budget (2-5s beats must not
blow up on the memory leaf traversal) is measured, not assumed.

Self-contained, pure stdlib, mirrors the wire codec locked in
src/backend/kbengineProtocol.ts (same precedent as kbvis005-dbpool-probe.py).

Usage:
    python3 scripts/kbvis009-objectpools-probe.py [--out <evidence file>] \
        [--repeat 3 --gap 3] [--idle 1.5] [--points]

Exit codes: 0 = probe ran and wrote evidence (a silent face is recorded
honestly, not a crash); 2 = argument error.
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
WATCHER_QUERY_MSG_IDS = {1: 41006, 2: 41003, 3: 41004, 4: 41005, 5: 41002, 6: 41001, 10: 41008, 13: 41007}
COMPONENT_NAMES = [
    "unknown", "dbmgr", "loginapp", "baseappmgr", "cellappmgr", "cellapp",
    "baseapp", "client", "machine", "console", "logger", "bots", "watcher",
    "interfaces", "tool",
]
VALUE_SIZES = {1: 1, 2: 2, 3: 4, 4: 8, 5: 1, 6: 2, 7: 4, 8: 8, 9: 4, 10: 8, 11: 1, 13: 1, 14: 4}
POOL_LEAVES = ["size", "max", "isDestroyed", "memory", "totalAllocs"]

out_file = None


def log(line: str) -> None:
    stamped = f"[{datetime.now().strftime('%Y-%m-%d %H:%M:%S')}] {line}"
    print(stamped)
    if out_file is not None:
        with open(out_file, "a", encoding="utf-8") as handle:
            handle.write(stamped + "\n")


def read_cstring(buf: bytes, off: int):
    end = buf.index(b"\x00", off)
    return buf[off:end].decode("utf-8", "replace"), end + 1


def parse_component_info(buf: bytes) -> dict:
    off = 0
    uid = struct.unpack_from("<i", buf, off)[0]; off += 4
    username, off = read_cstring(buf, off)
    component_type = struct.unpack_from("<i", buf, off)[0]; off += 4
    component_id = struct.unpack_from("<Q", buf, off)[0]; off += 8
    off += 8  # componentIDEx
    off += 4  # globalOrderID
    off += 4  # groupOrderID
    off += 4  # genuuidSections
    intaddr = ".".join(str(b) for b in buf[off:off + 4]); off += 4
    intport = struct.unpack_from(">H", buf, off)[0]
    return {
        "name": COMPONENT_NAMES[component_type] if 0 <= component_type < len(COMPONENT_NAMES) else f"component_{component_type}",
        "componentType": component_type,
        "componentID": component_id,
        "intaddr": intaddr,
        "intport": intport,
    }


def discover_components(timeout_s: float) -> list:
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
        key = f"{info['componentType']}:{info['componentID']}"
        components[key] = info
    sock.close()
    return sorted(components.values(), key=lambda c: (c["componentType"], c["componentID"]))


def recv_frames(sock, idle_s: float) -> list:
    """Collect (msgid, body) frames until the socket stays idle for idle_s."""
    buffer = b""
    frames = []
    sock.settimeout(idle_s)
    while True:
        try:
            chunk = sock.recv(65536)
        except socket.timeout:
            break
        if not chunk:
            break
        buffer += chunk
        while len(buffer) >= 4:
            msg_id, length = struct.unpack_from("<HH", buffer, 0)
            total = 4 + length
            if len(buffer) < total:
                break
            frames.append((msg_id, buffer[4:total]))
            buffer = buffer[total:]
    return frames


def query_watcher(info: dict, path: str, idle_s: float):
    """One 65502 watcher query. Returns (values, dir_keys, responded)."""
    msg_id = WATCHER_QUERY_MSG_IDS.get(info["componentType"])
    if msg_id is None:
        return {}, [], False
    body = path.encode("utf-8") + b"\x00"
    frame = struct.pack("<HH", msg_id, len(body)) + body
    try:
        sock = socket.create_connection((info["intaddr"], info["intport"]), timeout=idle_s)
    except OSError as error:
        log(f"WATCHER {info['name']}#{info['componentID']} connect failed: {error}")
        return {}, [], False
    try:
        sock.sendall(frame)
        values = {}
        dir_keys = None
        first_frame_at = None
        sent_at = time.time()
        for frame_msg_id, frame_body in recv_frames(sock, idle_s):
            if first_frame_at is None:
                first_frame_at = time.time()
            if frame_msg_id != CONSOLE_WATCHER_CB_MSG_ID or not frame_body:
                continue
            frame_type = frame_body[0]
            try:
                if frame_type == 0:
                    off = 1
                    while off < len(frame_body):
                        try:
                            _path, off = read_cstring(frame_body, off)
                            name, off = read_cstring(frame_body, off)
                        except ValueError:
                            break
                        off += 2  # watcherId
                        value_type = frame_body[off]; off += 1
                        if value_type == 12:  # STRING
                            value, off = read_cstring(frame_body, off)
                        else:
                            size = VALUE_SIZES.get(value_type, 0)
                            if size == 0:
                                break
                            value = frame_body[off:off + size]
                            off += size
                            if value_type in (9, 10):
                                fmt = "<f" if value_type == 9 else "<d"
                                value = struct.unpack(fmt, value)[0]
                            elif value_type == 13:
                                value = bool(value[0])
                            elif value_type == 11:
                                value = value.decode("utf-8", "replace")
                            else:
                                value = int.from_bytes(value, "little", signed=value_type >= 5)
                        values[name] = value
                elif frame_type == 1:
                    off = 1
                    root_path, off = read_cstring(frame_body, off)
                    keys = []
                    while off < len(frame_body):
                        key, off = read_cstring(frame_body, off)
                        keys.append(key)
                    dir_keys = keys
            except ValueError as error:
                log(
                    f"WATCHER {info['name']}#{info['componentID']}: unparseable frame "
                    f"type={frame_type} len={len(frame_body)} err={error} "
                    f"hex={frame_body[:64].hex()}"
                )
        if first_frame_at is not None:
            values["_latencyMs"] = round((first_frame_at - sent_at) * 1000.0, 1)
        return values, (dir_keys or []), True
    finally:
        sock.close()


def probe_component_pools(info: dict, idle_s: float) -> None:
    """One round: enumerate objectPools children, read every pool's leaves."""
    tag = f"{info['name']}#{info['componentID']}"
    _v, pool_children, responded = query_watcher(info, "root/objectPools", idle_s)
    if not responded:
        log(f"{tag}: root/objectPools dir query unanswered")
        return
    log(f"{tag}: pools dir keys = {pool_children}")
    latencies = []
    for pool in pool_children:
        if pool in ("TraceLogs", "CellTraceLogs"):
            # trigger faces, not pools — reading them installs point watchers
            continue
        values, _k, ok = query_watcher(info, f"root/objectPools/{pool}", idle_s)
        if not ok:
            log(f"{tag}: objectPools/{pool} query unanswered")
            continue
        latency_ms = values.pop("_latencyMs", None)
        if latency_ms is not None:
            latencies.append(latency_ms)
        missing = [leaf for leaf in POOL_LEAVES if leaf not in values]
        extra = sorted(set(values) - set(POOL_LEAVES))
        size = values.get("size")
        maximum = values.get("max")
        warn = ""
        if isinstance(size, (int, float)) and isinstance(maximum, (int, float)) and maximum > 0:
            warn = " EXHAUSTED" if size >= maximum else ""
        log(
            f"{tag}: objectPools/{pool}: " +
            " ".join(f"{leaf}={values.get(leaf)}" for leaf in POOL_LEAVES) +
            f" latency={latency_ms}ms" +
            (f" MISSING={missing}" if missing else "") +
            (f" points={extra}" if extra else "") + warn
        )
    if latencies:
        log(f"{tag}: per-query engine latency ms: {latencies} (max {max(latencies)})")


def probe_points(info: dict, idle_s: float) -> None:
    """Trigger the per-allocation-point watchers, then re-enumerate."""
    tag = f"{info['name']}#{info['componentID']}"
    triggers = ["objectPools/TraceLogs"]
    if info["componentType"] == 5:
        triggers.append("objectPools/CellTraceLogs")
    for trigger in triggers:
        values, _k, ok = query_watcher(info, f"root/{trigger}", idle_s)
        if ok:
            values.pop("_latencyMs", None)
        log(f"{tag}: trigger {trigger} -> {values if ok else 'unanswered'}")
    _v, pool_children, responded = query_watcher(info, "root/objectPools", idle_s)
    if not responded:
        log(f"{tag}: post-trigger dir query unanswered")
        return
    for pool in pool_children:
        values, _k, ok = query_watcher(info, f"root/objectPools/{pool}", idle_s)
        if ok:
            points = {k: v for k, v in values.items() if k not in POOL_LEAVES}
            base = {leaf: values.get(leaf) for leaf in POOL_LEAVES if leaf in values}
            log(f"{tag}: objectPools/{pool}: {base} points={points}")


def main() -> int:
    global out_file
    parser = argparse.ArgumentParser(description="KB-VIS-009 objectPools probe")
    parser.add_argument("--out", default=None, help="evidence file (appended line by line)")
    parser.add_argument("--repeat", type=int, default=3, help="sampling rounds")
    parser.add_argument("--gap", type=float, default=3.0, help="seconds between rounds")
    parser.add_argument("--idle", type=float, default=1.5, help="socket idle seconds")
    parser.add_argument("--points", action="store_true", help="also trigger per-allocation-point watchers")
    args = parser.parse_args()
    if args.repeat < 1 or args.gap < 0:
        print("bad --repeat/--gap", file=sys.stderr)
        return 2
    out_file = args.out

    components = discover_components(max(args.idle, 1.2))
    for info in components:
        log(f"component {info['name']}#{info['componentID']} type={info['componentType']} at {info['intaddr']}:{info['intport']}")

    # one cellapp + one non-cellapp: the lib pool face must exist on both.
    targets = []
    cellapps = [c for c in components if c["componentType"] == 5]
    others = [c for c in components if c["componentType"] in (1, 3, 4, 6)]
    if cellapps:
        targets.append(cellapps[0])
    if others:
        targets.append(others[0])
    if not targets:
        log("no cellapp/server component discovered — is the engine up?")
        return 0

    for round_no in range(1, args.repeat + 1):
        log(f"--- round {round_no}/{args.repeat} ---")
        started = time.time()
        for info in targets:
            probe_component_pools(info, args.idle)
        elapsed_ms = (time.time() - started) * 1000.0
        log(f"round wall={elapsed_ms:.0f}ms (polling budget check: one beat is 2-5s)")
        if args.points and round_no == 1:
            for info in targets:
                probe_points(info, args.idle)
        if round_no < args.repeat:
            time.sleep(args.gap)

    log("done")
    return 0


if __name__ == "__main__":
    sys.exit(main())
