#!/usr/bin/env python3
"""KB-VIS-007 live probe: space carrying topology + SpaceViewer 100ms feed.

Two legs, both against the real engine processes:

  1. querySpaces (msg 50003 -> cellappmgr, receipt 65503
     CONSOLE_PROFILECB_MSGID): dumps every cellapp's spaces with their cell
     ids (cellappmgr.cpp:559-604 wire shape). This is the independent
     cross-check face for the monitoring panel's "Space carrying topology"
     section: probe numbers and panel numbers must agree.

  2. --viewer SECS --space ID: opens the SpaceViewer subscriptions over
     kept-open TCP channels — mgr 50004 (int8 del + uint32 spaceID,
     cellappmgr.cpp:631-643) and cellapp 50005 (int8 del + uint32 spaceID +
     uint32 cellID, cellapp.cpp:2335-2348) — then counts 65503 push frames
     for SECS seconds. The engine pushes on a 100ms timer
     (cellappmgr/space_viewer.cpp addTimer(1000000/10)); the measured
     inter-frame cadence is the acceptance number. The cellapp push body
     (cellapp/space_viewer.cpp sendStream) is
     int32 ctype + uint64 cid + int32 type + payload: type 0 = module table
     (uint32 count, {uint16 utype = ENTITY_SCRIPT_UID entitydef/common.h:82,
     cstring name}), type 1 = delta rows {int32 entityID = ENTITY_ID
     platform.h:342, int8 alive, alive ? uint16 utype + float x y z +
     float roll pitch yaw}.

  3. --dungeon: instead of a fixed space, waits for a second (dungeon)
     space to appear in querySpaces (--wait SECS) and prints the space set
     twice, so the cell-count change (0 -> 1 once the dungeon cell spawns)
     lands in the log.

Self-contained, pure stdlib, mirrors the wire codec locked in
src/backend/kbengineProtocol.ts (same precedent as kbvis003-loads-probe.py).

Usage:
    python3 scripts/kbvis007-spaces-probe.py [--out <evidence file>] \
        [--viewer SECS --space ID] [--wait SECS]

Exit codes: 0 = probe ran and wrote evidence (missing faces are recorded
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
CONSOLE_PROFILE_CB_MSG_ID = 65503
CELLAPPMGR_QUERY_SPACES_MSG_ID = 50003
CELLAPPMGR_SET_SPACE_VIEWER_MSG_ID = 50004
CELLAPP_SET_SPACE_VIEWER_MSG_ID = 50005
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


def wrap(message_id: int, body: bytes) -> bytes:
    return struct.pack("<HH", message_id, len(body)) + body


def query_spaces(manager: dict, idle_s: float = 1.0) -> list:
    """querySpaces receipt: one {cellappID, spaces:[...]} row per cellapp.

    Wire shape (cellappmgr.cpp:559-604, mirrored by parseSpaceFrame in
    kbengineProtocol.ts): int32 componentType + uint64 componentID, then per
    cellapp uint64 cellappID + uint32 spaceCount + per space uint32 spaceID +
    cstring geomapping + cstring module + uint32 cellCount + cells.
    """
    sock = socket.create_connection((manager["intaddr"], manager["intport"]), timeout=idle_s)
    try:
        sock.sendall(wrap(CELLAPPMGR_QUERY_SPACES_MSG_ID, b""))
        for msg_id, body in recv_frames(sock, idle_s):
            if msg_id != CONSOLE_PROFILE_CB_MSG_ID or not body:
                continue
            off = 0
            ctype = struct.unpack_from("<i", body, off)[0]; off += 4
            cid = struct.unpack_from("<Q", body, off)[0]; off += 8
            rows = []
            while off < len(body):
                cellapp_id = struct.unpack_from("<Q", body, off)[0]; off += 8
                space_count = struct.unpack_from("<I", body, off)[0]; off += 4
                spaces = []
                for _ in range(space_count):
                    if off >= len(body):
                        break
                    space_id = struct.unpack_from("<I", body, off)[0]; off += 4
                    geo, off = read_cstring(body, off)
                    module, off = read_cstring(body, off)
                    cell_count = struct.unpack_from("<I", body, off)[0]; off += 4
                    cells = []
                    for _ in range(cell_count):
                        cells.append(struct.unpack_from("<I", body, off)[0]); off += 4
                    spaces.append({"spaceID": space_id, "geo": geo, "module": module, "cells": cells})
                rows.append({"cellappID": cellapp_id, "spaces": spaces})
            log(f"QUERYSPACES ctype={ctype} cid={cid} rows={len(rows)}")
            return rows
    finally:
        sock.close()
    log("QUERYSPACES no receipt")
    return []


def describe_spaces(rows: list) -> str:
    parts = []
    for row in rows:
        cells_total = sum(len(space["cells"]) for space in row["spaces"])
        detail = "; ".join(
            f"space={space['spaceID']} cells={len(space['cells'])} {space['cells']} module={space['module']}"
            for space in row["spaces"]
        ) or "no spaces"
        parts.append(f"cellapp={row['cellappID']} spaces={len(row['spaces'])} cells={cells_total} [{detail}]")
    return " | ".join(parts) if parts else "no cellapps"


def subscribe_body(del_: bool, space_id: int, cell_id: int | None) -> bytes:
    body = struct.pack("<bI", 1 if del_ else 0, space_id & 0xFFFFFFFF)
    if cell_id is not None:
        body += struct.pack("<I", cell_id & 0xFFFFFFFF)
    return body


def sample_viewer_feeds(manager: dict, cellapp: dict, space_id: int, seconds: float, idle_s: float = 0.35) -> None:
    """Open both subscriptions, count frames, decode the payload samples."""
    feeds = []
    try:
        mgr_sock = socket.create_connection((manager["intaddr"], manager["intport"]), timeout=2)
        mgr_sock.sendall(wrap(CELLAPPMGR_SET_SPACE_VIEWER_MSG_ID, subscribe_body(False, space_id, None)))
        feeds.append(("mgr", mgr_sock))
        cellapp_sock = socket.create_connection((cellapp["intaddr"], cellapp["intport"]), timeout=2)
        cellapp_sock.sendall(wrap(CELLAPP_SET_SPACE_VIEWER_MSG_ID, subscribe_body(False, space_id, 0)))
        feeds.append(("cellapp", cellapp_sock))
    except OSError as error:
        log(f"VIEWER subscribe failed: {error}")
        for _name, sock in feeds:
            sock.close()
        return

    buffers = {"mgr": b"", "cellapp": b""}
    arrivals = {"mgr": [], "cellapp": []}
    modules = {}
    alive = {}
    destroyed = 0
    first_pos = {}
    moved = 0
    deadline = time.time() + seconds
    while time.time() < deadline:
        for name, sock in feeds:
            sock.settimeout(0.05)
            try:
                chunk = sock.recv(65536)
            except socket.timeout:
                continue
            except OSError:
                break
            if not chunk:
                break
            buffers[name] += chunk
            while len(buffers[name]) >= 4:
                msg_id, length = struct.unpack_from("<HH", buffers[name], 0)
                total = 4 + length
                if len(buffers[name]) < total:
                    break
                body = buffers[name][4:total]
                buffers[name] = buffers[name][total:]
                if msg_id != CONSOLE_PROFILE_CB_MSG_ID:
                    continue
                now = time.monotonic()
                arrivals[name].append(now)
                off = 0
                ctype = struct.unpack_from("<i", body, off)[0]; off += 4
                cid = struct.unpack_from("<Q", body, off)[0]; off += 8
                if name == "mgr":
                    while off < len(body):
                        cellapp_id = struct.unpack_from("<Q", body, off)[0]; off += 8
                        space = struct.unpack_from("<I", body, off)[0]; off += 4
                        _geo, off = read_cstring(body, off)
                        _module, off = read_cstring(body, off)
                        cell_count = struct.unpack_from("<I", body, off)[0]; off += 4
                        cells = [struct.unpack_from("<I", body, off)[0] for _ in range(cell_count)]
                        off += 4 * cell_count
                        log(f"MGR FRAME ctype={ctype} cid={cid} cellapp={cellapp_id} space={space} cells={cells}")
                else:
                    ftype = struct.unpack_from("<i", body, off)[0]; off += 4
                    if ftype == 0:
                        count = struct.unpack_from("<I", body, off)[0]; off += 4
                        pairs = []
                        for _ in range(count):
                            utype = struct.unpack_from("<H", body, off)[0]; off += 2
                            mod_name, off = read_cstring(body, off)
                            pairs.append(f"{mod_name}:{utype}")
                            modules[utype] = mod_name
                        log(f"CELLAPP INIT ctype={ctype} cid={cid} modules=[{','.join(pairs)}]")
                    elif ftype == 1:
                        rows = []
                        while off < len(body):
                            entity_id = struct.unpack_from("<i", body, off)[0]; off += 4
                            is_alive = body[off]; off += 1
                            if not is_alive:
                                destroyed += 1
                                alive.pop(entity_id, None)
                                rows.append(f"{entity_id}:destroy")
                                continue
                            utype = struct.unpack_from("<H", body, off)[0]; off += 2
                            pos = struct.unpack_from("<fff", body, off); off += 12
                            off += 12  # roll pitch yaw
                            prev = alive.get(entity_id)
                            if prev is not None and prev != pos:
                                moved += 1
                            alive[entity_id] = pos
                            if entity_id not in first_pos:
                                first_pos[entity_id] = pos
                                rows.append(f"{entity_id}:born({modules.get(utype, utype)} {pos[0]:.1f},{pos[1]:.1f},{pos[2]:.1f})")
                        if rows:
                            log(f"CELLAPP DELTA ctype={ctype} cid={cid} rows[{len(rows)}]={','.join(rows[:6])}")

    for name in ("mgr", "cellapp"):
        stamps = arrivals[name]
        if len(stamps) >= 3:
            gaps = [b - a for a, b in zip(stamps, stamps[1:])]
            log(f"VIEWER {name} frames={len(stamps)} window={seconds:.0f}s cadence avg={1000 * sum(gaps) / len(gaps):.0f}ms "
                f"min={1000 * min(gaps):.0f}ms max={1000 * max(gaps):.0f}ms")
        else:
            log(f"VIEWER {name} frames={len(stamps)} (too few for cadence)")
    log(f"VIEWER entities alive={len(alive)} moved={moved} destroyed={destroyed} modules={modules}")

    # Unsubscribe on the SAME socket (del=true, spaceID ignored by the engine:
    # spaceViews_.erase(addr), cellappmgr/space_viewer.cpp updateSpaceViewer).
    for name, sock in feeds:
        try:
            message_id = CELLAPPMGR_SET_SPACE_VIEWER_MSG_ID if name == "mgr" else CELLAPP_SET_SPACE_VIEWER_MSG_ID
            sock.sendall(wrap(message_id, subscribe_body(True, 0, 0 if name == "cellapp" else None)))
        except OSError:
            pass
        sock.close()


def main() -> int:
    parser = argparse.ArgumentParser(description="KB-VIS-007 spaces probe")
    parser.add_argument("--out", default=None, help="append evidence lines to this file")
    parser.add_argument("--viewer", type=float, default=0.0, help="seconds to sample the SpaceViewer feeds")
    parser.add_argument("--space", type=int, default=1, help="space id for the viewer leg (default 1, world)")
    parser.add_argument("--wait", type=float, default=0.0, help="seconds to wait for a second space before sampling")
    args = parser.parse_args()
    global out_file
    out_file = args.out

    components = discover_components(1.2)
    manager = next((c for c in components if c["componentType"] == 4), None)
    cellapp = next((c for c in components if c["componentType"] == 5), None)
    if manager is None:
        log("cellappmgr not discovered; nothing to query")
        return 0
    log(f"discovered: {', '.join(c['name'] + '#' + str(c['componentID']) for c in components)}")

    rows = query_spaces(manager)
    log(f"SPACES T0: {describe_spaces(rows)}")

    if args.wait > 0:
        deadline = time.time() + args.wait
        while time.time() < deadline:
            time.sleep(2.0)
            rows = query_spaces(manager)
            space_ids = [space["spaceID"] for row in rows for space in row["spaces"]]
            log(f"SPACES POLL: {describe_spaces(rows)}")
            if len(space_ids) >= 2:
                break

    if args.viewer > 0 and cellapp is not None:
        sample_viewer_feeds(manager, cellapp, args.space, args.viewer)
    elif args.viewer > 0:
        log("VIEWER skipped: no cellapp discovered")
    return 0


if __name__ == "__main__":
    sys.exit(main())
