#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""FLOW-024 verified-source collector: CPython sys.monitoring (PEP 669, 3.12+).

Usage:
    python3 scripts/trace/monitoring_capture.py --out session.json --max-events 100000 workload.py

Window = the full duration of the target module's main() (loading the module itself is not collected). Event surface (measured locally 2026-11-14
Measured on 3.14.4, see the FLOW-022 report appendix):
  - PY_START/PY_RETURN/PY_UNWIND -> call/return (UNWIND = exception-driven return, noted);
  - RAISE/EXCEPTION_HANDLED -> exception location and propagation (measured: setprofile on 3.14
    Python frames **do not emit** exception events; sys.monitoring is the real source of exception locations);
  - Frame = code object: file/co_firstlineno (def declaration line, 1-based, stable source anchor)/
    co_name; class name takes the qualified prefix of co_qualname (null if not derivable); file uses the collected
    cwd-based (under cwd = relative path, portable artifacts).

Honest boundary: entity identity is not observable in a pure-Python workload = always null; offset -> line via co_lines;
Exceptions are grouped by exception object id; the first RAISE is the location, propagated = caught after cross-frame unwinding.
Target engine 3.7.3 has no sys.monitoring (3.12+ only), so collection uses settrace/setprofile
The mixed case is a FLOW-025 decision; this script does not pretend to support it.

Bounded: stop when max-events is reached and record the overflow as drops(buffer-full). Emitting JSON means
Input shape of the trace protocol (traceEventModel) import side. This script is the minimal collection side; controlled switches
/ The full product entry for start/end discard counting is FLOW-025.
"""

import argparse
import importlib.util
import json
import os
import sys
import threading
import time
from sys import monitoring


def load_module(path):
    spec = importlib.util.spec_from_file_location("trace_workload", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def normalize_path(path):
    """Collect frame file paths uniformly relative to cwd: under cwd = relative path (portable artifacts),
    Outside cwd = absolute path. No guessing or renaming, only re-expression. """
    try:
        if os.path.commonpath([os.getcwd(), os.path.abspath(path)]) == os.getcwd():
            return os.path.relpath(os.path.abspath(path), os.getcwd())
    except ValueError:
        pass
    return os.path.abspath(path)


def qualname_class(code):
    qual = getattr(code, "co_qualname", None)
    if not qual or "." not in qual:
        return None
    head, _, tail = qual.rpartition(".")
    if head.endswith(".<locals>") or head == "":
        return None
    return head


def line_at(code, offset):
    for start, end, lineno in code.co_lines():
        if start <= offset < end:
            return lineno
    return code.co_firstlineno


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", required=True)
    parser.add_argument("--max-events", type=int, default=100000)
    parser.add_argument("workload")
    args = parser.parse_args()

    # Tool slot 0 is reserved by default; 1..5 are first come, first served
    # (0-5 are all legal; a probe using 6 would hit the cap).
    tool_id = None
    for candidate in (5, 4, 3, 2, 1):
        try:
            monitoring.use_tool_id(candidate, "kode-trace")
            tool_id = candidate
            break
        except ValueError:
            continue
    if tool_id is None:
        sys.exit("no free sys.monitoring tool id (0-5 all taken)")

    started_epoch_ms = int(time.time() * 1000)
    t0 = time.monotonic_ns()
    events = []
    drops = []
    call_stack = []  # [seq, ...] Python calls only (same thread; workload is single-threaded)
    open_exc = None  # exception being unwound: {'event', 'crossed_frames': int, 'ident': id}
    overflowed = 0

    def now_ms():
        return (time.monotonic_ns() - t0) / 1e6

    def full():
        return len(events) >= args.max_events

    def on_start(code, offset):
        nonlocal open_exc, overflowed
        if full():
            overflowed += 1
            return
        if open_exc is not None and call_stack:
            open_exc["event"]["propagated"] = open_exc["crossed_frames"] > 0
            open_exc = None
        seq = len(events)
        events.append({
            "kind": "call",
            "timestamp": now_ms(),
            "processId": "py-1",
            "threadId": threading.current_thread().name,
            "entityId": None,
            "frame": {
                "file": normalize_path(code.co_filename),
                "line": code.co_firstlineno,
                "function": code.co_name,
                "className": qualname_class(code),
            },
            "parentSeq": call_stack[-1] if call_stack else None,
        })
        call_stack.append(seq)

    def on_return(code, offset, retval, unwound):
        nonlocal overflowed
        if call_stack:
            call_stack.pop()
        if full():
            overflowed += 1
            return
        if unwound and open_exc is not None:
            open_exc["crossed_frames"] += 1
        events.append({
            "kind": "return",
            "timestamp": now_ms(),
            "processId": "py-1",
            "threadId": threading.current_thread().name,
            "entityId": None,
            "unwound": bool(unwound),
        })

    def py_return(code, offset, retval):
        on_return(code, offset, retval, False)

    def py_unwind(code, offset, exc):
        on_return(code, offset, exc, True)

    def on_raise(code, offset, exc):
        nonlocal open_exc, overflowed
        if open_exc is None:
            if full():
                overflowed += 1
                return
            event = {
                "kind": "exception",
                "timestamp": now_ms(),
                "processId": "py-1",
                "threadId": threading.current_thread().name,
                "entityId": None,
                "atSeq": call_stack[-1] if call_stack else None,
                "exceptionType": type(exc).__name__ if exc is not None else None,
                "message": str(exc) if exc is not None else None,
                "propagated": None,
            }
            events.append(event)
            open_exc = {"event": event, "crossed_frames": 0, "ident": id(exc)}

    def on_handled(code, offset, exc):
        nonlocal open_exc
        if open_exc is not None:
            open_exc["event"]["propagated"] = open_exc["crossed_frames"] > 0
            open_exc = None

    ev = monitoring.events
    monitoring.register_callback(tool_id, ev.PY_START, on_start)
    monitoring.register_callback(tool_id, ev.PY_RETURN, py_return)
    monitoring.register_callback(tool_id, ev.PY_UNWIND, py_unwind)
    monitoring.register_callback(tool_id, ev.RAISE, on_raise)
    monitoring.register_callback(tool_id, ev.EXCEPTION_HANDLED, on_handled)

    module = load_module(args.workload)
    monitoring.set_events(tool_id, ev.PY_START | ev.PY_RETURN | ev.PY_UNWIND | ev.RAISE | ev.EXCEPTION_HANDLED)
    try:
        module.main()
    finally:
        monitoring.set_events(tool_id, 0)
        for name in ("PY_START", "PY_RETURN", "PY_UNWIND", "RAISE", "EXCEPTION_HANDLED"):
            monitoring.register_callback(tool_id, getattr(ev, name), None)
        monitoring.free_tool_id(tool_id)
        if open_exc is not None:
            open_exc["event"]["propagated"] = open_exc["crossed_frames"] > 0

    if overflowed:
        drops.append({
            "timestamp": now_ms(),
            "processId": None,
            "reason": "buffer-full",
            "count": overflowed,
            "note": "max-events=%d 打满(FLOW-025 有界缓冲口径)" % args.max_events,
        })

    payload = {
        "meta": {
            "collector": "sys-monitoring",
            "monitoringToolId": tool_id,
            "pythonVersion": sys.version.split()[0],
            "interpreter": sys.executable,
            "windowNote": "workload main() 全程(装载不采集;sys.monitoring PY_START/PY_RETURN/PY_UNWIND/RAISE/EXCEPTION_HANDLED)",
            "clock": "process-mono",
            "startedAtEpochMs": started_epoch_ms,
        },
        "processes": [{
            "processId": "py-1",
            "role": "unknown",
            "name": sys.argv[0],
            "enginePythonVersion": None,
        }],
        "threads": [{
            "threadId": "MainThread",
            "processId": "py-1",
            "name": "MainThread",
        }],
        "events": events,
        "drops": drops,
    }
    with open(args.out, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, ensure_ascii=False, indent=1)
    sys.stderr.write(
        "captured %d events (%d calls, %d returns, %d exceptions), drops %d\n"
        % (
            len(events),
            sum(1 for e in events if e["kind"] == "call"),
            sum(1 for e in events if e["kind"] == "return"),
            sum(1 for e in events if e["kind"] == "exception"),
            len(drops),
        )
    )


if __name__ == "__main__":
    main()
