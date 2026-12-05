#!/usr/bin/env python3
"""KB-VIS-003 one-shot live probe: component load cross-check.

For every cellapp/baseapp the probe reads the `load` watcher value (the same
root value the Server Monitoring panel samples) and the per-app load rows
from the manager's queryAppsLoads (50001 baseappmgr / 50002 cellappmgr,
receipt 65503 CONSOLE_PROFILECB_MSGID). Both faces read the same engine-side
smoothed load (entity_app getLoad), so healthy reads must agree within float
noise (<0.01, the todo row's acceptance bound).

Self-contained, pure stdlib, mirrors the wire codec locked in
src/backend/kbengineProtocol.ts (same precedent as kbvis001-watcher-probe.py):
  - component discovery: UDP to machine broadcast port 20086, msg id 4;
  - watcher query: TCP intaddr:intport, frame uint16LE msgid + uint16LE len +
    cstring path, reply 65502 (type 0 values keyed by trailing name 'load');
  - queryAppsLoads: TCP intaddr:intport, empty body, reply 65503 rows —
    cellappmgr: uint64 id + float load + int32 numEntities + uint32 flags;
    baseappmgr: uint64 id + float load + int32 numEntitys + int32 numEntities
    + int32 numProxices + uint32 flags (cellappmgr.cpp:537-557 vs
    baseappmgr.cpp:807-825).

Usage:
    python3 scripts/kbvis003-loads-probe.py [--out <evidence file>] \
        [--repeat 3 --gap 2] [--idle 1.5]

Exit codes: 0 = probe ran and wrote evidence (a missing manager face is
recorded honestly, not a crash); 2 = argument error.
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
CONSOLE_PROFILE_CB_MSG_ID = 65503
BASEAPPMGR_QUERY_APPS_LOADS_MSG_ID = 50001
CELLAPPMGR_QUERY_APPS_LOADS_MSG_ID = 50002
WATCHER_QUERY_MSG_IDS = {1: 41006, 2: 41003, 3: 41004, 4: 41005, 5: 41002, 6: 41001, 10: 41008, 13: 41007}
COMPONENT_NAMES = [
    "unknown", "dbmgr", "loginapp", "baseappmgr", "cellappmgr", "cellapp",
    "baseapp", "client", "machine", "console", "logger", "bots", "watcher",
    "interfaces", "tool",
]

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


def query_watcher_load(info: dict, idle_s: float):
    """The app's root `load` watcher value (None when the watcher is silent)."""
    msg_id = WATCHER_QUERY_MSG_IDS.get(info["componentType"])
    if msg_id is None:
        return None
    # Engine watcher trees mount values under `root` (measured live
    # 2026-12-05: the empty path answers with an EMPTY value frame plus a
    # directory whose only key is 'root'; the load FLOAT rides path 'root').
    body = b"root\x00"
    frame = struct.pack("<HH", msg_id, len(body)) + body
    try:
        sock = socket.create_connection((info["intaddr"], info["intport"]), timeout=idle_s)
    except OSError as error:
        log(f"WATCHER {info['name']}#{info['componentID']} connect failed: {error}")
        return None
    try:
        sock.sendall(frame)
        for frame_msg_id, frame_body in recv_frames(sock, idle_s):
            if frame_msg_id != CONSOLE_WATCHER_CB_MSG_ID or not frame_body:
                continue
            if frame_body[0] != 0:
                continue
            off = 1
            while off < len(frame_body):
                try:
                    _path, off = read_cstring(frame_body, off)
                    name, off = read_cstring(frame_body, off)
                except ValueError:
                    break
                off += 2  # watcherId
                value_type = frame_body[off]; off += 1
                if name == "load" and value_type == 9:  # FLOAT
                    return struct.unpack_from("<f", frame_body, off)[0]
                if value_type == 12:  # STRING
                    _, off = read_cstring(frame_body, off)
                else:
                    size = {1: 1, 2: 2, 3: 4, 4: 8, 5: 1, 6: 2, 7: 4, 8: 8, 9: 4, 10: 8, 13: 1, 14: 4}.get(value_type, 0)
                    if size == 0:
                        break
                    off += size
        return None
    finally:
        sock.close()


def query_apps_loads(mgr: dict, idle_s: float):
    """One queryAppsLoads round against a manager; returns parsed rows ([] on silence)."""
    msg_id = BASEAPPMGR_QUERY_APPS_LOADS_MSG_ID if mgr["componentType"] == 3 else CELLAPPMGR_QUERY_APPS_LOADS_MSG_ID
    frame = struct.pack("<HH", msg_id, 0)
    try:
        sock = socket.create_connection((mgr["intaddr"], mgr["intport"]), timeout=idle_s)
    except OSError as error:
        log(f"APPSLOADS {mgr['name']}#{mgr['componentID']} connect failed: {error}")
        return None
    try:
        sock.sendall(frame)
        for frame_msg_id, frame_body in recv_frames(sock, idle_s):
            if frame_msg_id != CONSOLE_PROFILE_CB_MSG_ID:
                continue
            rows = []
            row_size = 28 if mgr["componentType"] == 3 else 20
            off = 0
            while off + row_size <= len(frame_body):
                component_id = struct.unpack_from("<Q", frame_body, off)[0]
                load = struct.unpack_from("<f", frame_body, off + 8)[0]
                if mgr["componentType"] == 3:
                    num_entitys, num_entities, num_proxices = struct.unpack_from("<iii", frame_body, off + 12)
                    flags = struct.unpack_from("<I", frame_body, off + 24)[0]
                    rows.append({"componentID": component_id, "load": load, "numEntities": num_entities,
                                 "numBases": num_entitys, "numProxices": num_proxices, "flags": flags})
                else:
                    num_entities = struct.unpack_from("<i", frame_body, off + 12)[0]
                    flags = struct.unpack_from("<I", frame_body, off + 16)[0]
                    rows.append({"componentID": component_id, "load": load, "numEntities": num_entities,
                                 "numBases": None, "numProxices": None, "flags": flags})
                off += row_size
            return rows
        return []
    finally:
        sock.close()


def main() -> int:
    global out_file
    parser = argparse.ArgumentParser(description="KB-VIS-003 load cross-check probe")
    parser.add_argument("--out", default=None, help="evidence file (appended line by line)")
    parser.add_argument("--repeat", type=int, default=3, help="sampling rounds")
    parser.add_argument("--gap", type=float, default=2.0, help="seconds between rounds")
    parser.add_argument("--idle", type=float, default=1.5, help="socket idle seconds")
    args = parser.parse_args()
    if args.repeat < 1 or args.gap < 0:
        print("bad --repeat/--gap", file=sys.stderr)
        return 2
    out_file = args.out

    components = discover_components(max(args.idle, 1.2))
    log(f"discovered {len(components)} components")
    apps = [c for c in components if c["componentType"] in (5, 6)]
    cellappmgrs = [c for c in components if c["componentType"] == 4]
    baseappmgrs = [c for c in components if c["componentType"] == 3]
    for info in components:
        log(f"  component {info['name']}#{info['componentID']} type={info['componentType']} at {info['intaddr']}:{info['intport']}")
    if not apps:
        log("no cellapp/baseapp discovered — nothing to compare; is the engine up?")
        return 0

    failures = 0
    for round_no in range(1, args.repeat + 1):
        log(f"--- round {round_no}/{args.repeat} ---")
        for mgr in cellappmgrs + baseappmgrs:
            rows = query_apps_loads(mgr, args.idle)
            if rows is None:
                failures += 1
                log(f"APPSLOADS {mgr['name']}#{mgr['componentID']}: no receipt (connect failed)")
                continue
            if not rows:
                log(f"APPSLOADS {mgr['name']}#{mgr['componentID']}: receipt empty (no managed apps)")
                continue
            for row in rows:
                log(f"APPSLOADS {mgr['name']}#{mgr['componentID']}: app#{row['componentID']} load={row['load']:.4f} n={row['numEntities']} flags={row['flags']}")
        for app in apps:
            load = query_watcher_load(app, args.idle)
            if load is None:
                log(f"WATCHER {app['name']}#{app['componentID']}: no load value (watcher silent)")
                failures += 1
                continue
            log(f"WATCHER {app['name']}#{app['componentID']}: load={load:.4f}")
            # cross-check against the manager rows gathered this round
            mgr_rows = None
            for mgr in cellappmgrs + baseappmgrs:
                rows = query_apps_loads(mgr, args.idle)
                if rows:
                    match = [r for r in rows if r["componentID"] == app["componentID"]]
                    if match:
                        mgr_rows = match[0]
                        break
            if mgr_rows is None:
                log(f"CROSSCHECK {app['name']}#{app['componentID']}: no manager row (mgr face missing or app unknown)")
                continue
            delta = abs(mgr_rows["load"] - load)
            verdict = "PASS" if delta < 0.01 else "FAIL"
            if verdict == "FAIL":
                failures += 1
            log(f"CROSSCHECK {app['name']}#{app['componentID']}: watcher={load:.4f} mgr={mgr_rows['load']:.4f} delta={delta:.4f} -> {verdict}")
        if round_no < args.repeat:
            time.sleep(args.gap)

    log(f"done: {failures} hard failure(s) (connect fails / watcher silent / FAIL verdicts)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
