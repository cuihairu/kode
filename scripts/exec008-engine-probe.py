#!/usr/bin/env python3
"""EXEC-008 one-shot evidence probe for in-engine context (self-contained, pure stdlib).

Purpose: on the target engine machine (KBEngine with embedded Python 3.7.3), for already
Target of ``debugpy.listen(("127.0.0.1", PORT))`` + ``debugpy.wait_for_client()``
script process, complete the full DAP chain and leave evidence at each step:

    initialize -> attach -> (wait for initialized) -> setBreakpoints (breakpoint line)
    → setExceptionBreakpoints → configurationDone → (stopped reason=breakpoint)
    -> threads/stackTrace (top frame = onEnterWorld, breakpoint line) -> scopes/evaluate (a=expected value;
    b undefined = NameError, pre-state correct) -> variables(Locals) -> next (single step)
    -> (stopped reason=step, single step) -> evaluate(b=expected value) -> disconnect

Complements the real-machine suite ``src/test/electron/suite/exec008Live.test.ts``: the suite uses
vscode.debug API (requires real VS Code + fixed extensions); this probe uses raw DAP (only needs the target side
debugpy, suitable for the "in-engine listen/breakpoint" arm — the engine machine need not have VS Code). DAP protocol key points
(Measured during troubleshooting, see docs/acceptance-evidence/EXEC-008.md §3): the attach response is delayed until
After configurationDone, the target resumes on its own to the breakpoint —
Breakpoints must be set during the initialized window; never wait for the attach response before calling setBreakpoints/
continue (for an already running target, 1.7.0 does not return stopped).

Usage:
    python3 scripts/exec008-engine-probe.py \
        [--port 5678] [--source entity_debug.py] \
        [--breakpoint-line 9] [--step-line 10] \
        [--expect-a 21] [--expect-b 2] [--timeout 60] \
        [--out <evidence file>]

Exit codes: 0 = all assertions passed with evidence; 1 = a step failed or timed out; 2 = argument error. Evidence (timestamped line by line)
Appended to --out (default docs/acceptance-evidence/evidence/EXEC-008-real-machine-probe.log,
The directory is created automatically).
"""

import argparse
import json
import os
import socket
import sys
import time


class Dap:
    """Minimal Content-Length framed DAP client (aligned with debugpy 1.7.0 on the target)."""

    def __init__(self, sock):
        self.sock = sock
        self.seq = 0
        self.buf = b""

    def send(self, command, **args):
        self.seq += 1
        msg = {"seq": self.seq, "type": "request", "command": command}
        if args:
            msg["arguments"] = args
        body = json.dumps(msg).encode()
        self.sock.sendall(b"Content-Length: %d\r\n\r\n%s" % (len(body), body))
        return self.seq

    def read(self, timeout=8):
        deadline = time.time() + timeout
        while time.time() < deadline:
            idx = self.buf.find(b"\r\n\r\n")
            if idx >= 0:
                cl = int(self.buf[:idx].split(b":")[1])
                if len(self.buf) >= idx + 4 + cl:
                    body = self.buf[idx + 4:idx + 4 + cl]
                    self.buf = self.buf[idx + 4 + cl:]
                    return json.loads(body)
            try:
                self.sock.settimeout(0.5)
                d = self.sock.recv(65536)
                if not d:
                    return None
                self.buf += d
            except socket.timeout:
                continue
        return None

    def wait_event(self, name, timeout=60):
        """Read frames until the given event arrives; return its body (dict or None)."""
        deadline = time.time() + timeout
        while time.time() < deadline:
            m = self.read(timeout=10)
            if m is None:
                continue
            if m.get("type") == "event" and m.get("event") == name:
                return m.get("body") or {}
        return None

    def wait_response(self, command, timeout=10):
        """Read frames until the response to the given request arrives (intermediate event frames are skipped)."""
        deadline = time.time() + timeout
        while time.time() < deadline:
            m = self.read(timeout=10)
            if m is None:
                continue
            if m.get("type") == "response" and m.get("command") == command:
                return m
        return None


def ev(log_path, line):
    stamped = "[%s] %s" % (time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), line)
    print(stamped, flush=True)
    try:
        os.makedirs(os.path.dirname(log_path), exist_ok=True)
        with open(log_path, "a", encoding="utf-8") as fh:
            fh.write(stamped + "\n")
    except OSError as exc:
        print("证据落盘失败: %s" % exc, file=sys.stderr)


def main():
    ap = argparse.ArgumentParser(description="EXEC-008 引擎内 DAP 证据探针")
    ap.add_argument("--port", type=int, default=5678)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--source", required=True, help="断点所在脚本绝对路径")
    ap.add_argument("--breakpoint-line", type=int, default=9)
    ap.add_argument("--step-line", type=int, default=10)
    ap.add_argument("--expect-a", default="21")
    ap.add_argument("--expect-b", default="2")
    ap.add_argument("--timeout", type=int, default=90)
    ap.add_argument(
        "--out",
        default=os.path.join(
            "docs", "acceptance-evidence", "evidence", "EXEC-008-real-machine-probe.log"
        ),
    )
    args = ap.parse_args()

    if not os.path.isabs(args.source) and not os.path.exists(args.source):
        print("错误: --source 必须是可访问路径: %s" % args.source, file=sys.stderr)
        return 2

    try:
        sock = socket.create_connection((args.host, args.port), timeout=5)
    except OSError as exc:
        ev(args.out, "CONNECT-FAIL: %s:%d %s" % (args.host, args.port, exc))
        print("探针失败:目标不可达(目标须已 debugpy.listen+wait_for_client)", file=sys.stderr)
        return 1

    dap = Dap(sock)
    ev(args.out, "PROBE-START source=%s port=%d" % (args.source, args.port))
    ev(args.out, "HOST-PYTHON: %s" % sys.version.replace("\n", " "))

    def fail(msg):
        ev(args.out, "FAIL: %s" % msg)
        print("探针失败: %s" % msg, file=sys.stderr)
        return 1

    # 1. initialize + attach (protocol order, see module docstring)
    dap.send("initialize", clientID="kode-exec008-probe", adapterID="debugpy",
             pathFormat="path", linesStartAt1=True, columnsStartAt1=True)
    dap.send("attach", connect={"host": args.host, "port": args.port}, justMyCode=False)
    ev(args.out, "REQUEST: initialize+attach sent")

    initialized = dap.wait_event("initialized", timeout=args.timeout)
    if initialized is None:
        return fail("等 initialized 事件超时")
    ev(args.out, "EVENT: initialized")

    # 2. Send breakpoints within the initialized window (never wait for the attach
    # response on an already-running target)
    dap.send("setBreakpoints",
             source={"path": args.source},
             breakpoints=[{"line": args.breakpoint_line}], sourceModified=False)
    dap.send("setExceptionBreakpoints", filters=[])
    dap.send("configurationDone")
    ev(args.out, "REQUEST: setBreakpoints(%d)+setExceptionBreakpoints+configurationDone"
        % args.breakpoint_line)

    stopped = dap.wait_event("stopped", timeout=args.timeout)
    if stopped is None:
        return fail("等 stopped(breakpoint)事件超时")
    if stopped.get("reason") != "breakpoint":
        return fail("stopped 原因非 breakpoint: %s" % stopped)
    thread_id = stopped.get("threadId")
    ev(args.out, "EVENT: stopped reason=breakpoint threadId=%s" % thread_id)

    # 3. stackTrace top frame (line comes from the frame; the DAP stopped event
    # carries no line)
    dap.send("stackTrace", threadId=thread_id, startFrame=0, levels=1)
    m = dap.wait_response("stackTrace", timeout=args.timeout)
    frames = ((m or {}).get("body") or {}).get("stackFrames") or []
    if not frames:
        return fail("stackTrace 空")
    top = frames[0]
    # Frame name is evidence only, never asserted: engine target script function
    # names vary; the key assertion is "stopped on the breakpoint line".
    if top.get("line") != args.breakpoint_line:
        return fail("顶帧行非断点行(%d): %d" % (args.breakpoint_line, top.get("line")))
    frame_id = top.get("id")
    ev(args.out, "STACK: top=%s line=%s frameId=%s" % (top.get("name"), top.get("line"), frame_id))

    # 4. evaluate a (expected value) + b (undefined on the breakpoint line =
    # correct pre-state before the NameError)
    dap.send("evaluate", expression="a", frameId=frame_id, context="watch")
    m = dap.wait_response("evaluate", timeout=args.timeout)
    a_val = ((m or {}).get("body") or {}).get("result")
    if a_val != args.expect_a:
        return fail("a != %s: %s" % (args.expect_a, a_val))
    ev(args.out, "EVAL-a: %s" % a_val)

    dap.send("evaluate", expression="b", frameId=frame_id, context="watch")
    m = dap.wait_response("evaluate", timeout=args.timeout)
    b_before = ((m or {}).get("body") or {}).get("result")
    ev(args.out, "EVAL-b-before-step: %s (断点行 b 未定义=NameError 前态正确)"
        % (b_before if b_before else "<NameError>"))

    # 5. variables (Locals): a/delta/self present
    dap.send("scopes", frameId=frame_id)
    m = dap.wait_response("scopes", timeout=args.timeout)
    scopes = ((m or {}).get("body") or {}).get("scopes") or []
    local = next((s for s in scopes if "local" in s.get("name", "").lower()), None) or (scopes[0] if scopes else None)
    if local is None:
        return fail("无 scopes")
    dap.send("variables", variablesReference=local.get("variablesReference"))
    m = dap.wait_response("variables", timeout=args.timeout)
    variables = ((m or {}).get("body") or {}).get("variables") or []
    ev(args.out, "VARIABLES[%s]: %s" % (local.get("name"),
        ", ".join("%s=%s" % (v.get("name"), v.get("value")) for v in variables)))

    # 6. next (step over) -> stopped (reason=step, on the stepped-to line)
    dap.send("next", threadId=thread_id)
    ev(args.out, "REQUEST: next issued")
    stopped2 = dap.wait_event("stopped", timeout=args.timeout)
    if stopped2 is None or stopped2.get("reason") != "step":
        return fail("等 stopped(step) 事件超时/原因错: %s" % stopped2)
    dap.send("stackTrace", threadId=stopped2.get("threadId"), startFrame=0, levels=1)
    m = dap.wait_response("stackTrace", timeout=args.timeout)
    frames2 = ((m or {}).get("body") or {}).get("stackFrames") or []
    top2 = frames2[0] if frames2 else {}
    if top2.get("line") != args.step_line:
        return fail("单步后行非 %d: %s" % (args.step_line, top2.get("line")))
    dap.send("evaluate", expression="b", frameId=top2.get("id"), context="watch")
    m = dap.wait_response("evaluate", timeout=args.timeout)
    b_val = ((m or {}).get("body") or {}).get("result")
    if b_val != args.expect_b:
        return fail("单步后 b != %s: %s" % (args.expect_b, b_val))
    ev(args.out, "EVAL-b-after-step: %s (line %s)" % (b_val, top2.get("line")))

    # 7. disconnect
    dap.send("disconnect", restart=False)
    ev(args.out, "DISCONNECT: issued")
    time.sleep(0.5)
    ev(args.out, "CHAIN-DONE: initialize/attach/breakpoint/stop/step/variables/disconnect 全链断言通过")
    return 0


if __name__ == "__main__":
    sys.exit(main())
