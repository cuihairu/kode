# -*- coding: utf-8 -*-
"""Chat six-channel pins (DEMO-GAME-044).

The pure core (common/chat.py) is pytest-imported: message assembly,
private "@name " addressing, the anti-flood gate and the routing plan
per channel. The live faces (base router, bots/client handlers, drill
legs) are source-level pins -- those scripts pull KBEngine, so the
pytest tree pins the face textually.
"""

import os
import sys

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
COMMON_DIR = os.path.join(REPO_ROOT, "templates", "assets", "scripts", "common")
sys.path.insert(0, COMMON_DIR)

import chat  # noqa: E402
import DemoConsts  # noqa: E402


def _read(*parts):
    with open(os.path.join(REPO_ROOT, "templates", "assets", "scripts", *parts),
              encoding="utf-8") as handle:
        return handle.read()


def test_six_channel_codes_are_stable():
    assert DemoConsts.DEMO_CHAT_WORLD == 0
    assert DemoConsts.DEMO_CHAT_SECT == 1
    assert DemoConsts.DEMO_CHAT_PRIVATE == 2
    assert DemoConsts.DEMO_CHAT_PARTY == 3
    assert DemoConsts.DEMO_CHAT_SYSTEM == 4
    assert DemoConsts.DEMO_CHAT_MARQUEE == 5


def test_build_msg_matches_chat_msg_shape():
    msg = chat.build_msg(3, 42, "XiaoMing", "hi")
    assert msg == {"channel": 3, "senderDbid": 42,
                   "senderName": "XiaoMing", "content": "hi"}


def test_private_parse_splits_name_and_body():
    assert chat.parse_private_target("@XiaoMing hello there") == (
        "XiaoMing", "hello there")
    assert chat.parse_private_target("@XiaoMing") == ("XiaoMing", "")
    # No marker / bare marker / whitespace name: no target, body intact.
    assert chat.parse_private_target("hello") == (None, "hello")
    assert chat.parse_private_target("@") == (None, "@")
    assert chat.parse_private_target("@  hi") == (None, "@  hi")


def test_gate_rejects_long_and_rapid_sends():
    ok, reason = chat.gate_send(10.0, 0.0, "x" * DemoConsts.DEMO_CHAT_MAX_LEN)
    assert ok and reason == ""
    ok, reason = chat.gate_send(10.0, 0.0, "x" * (DemoConsts.DEMO_CHAT_MAX_LEN + 1))
    assert not ok and reason == "too-long"
    ok, reason = chat.gate_send(10.0, 9.5, "hi")
    assert not ok and reason == "rate-limited"
    # Exactly one interval elapsed passes (>= boundary), well past it too.
    ok, reason = chat.gate_send(11.0, 10.0, "hi")
    assert ok and reason == ""
    ok, reason = chat.gate_send(12.0, 10.5, "hi")
    assert ok and reason == ""


def test_routing_plans_per_channel():
    assert chat.channel_targets(0) == "world"
    assert chat.channel_targets(1) == "sect"
    assert chat.channel_targets(2) == "private"
    assert chat.channel_targets(3) == "party"
    assert chat.channel_targets(4) == "server-only"
    assert chat.channel_targets(5) == "server-only"
    assert chat.channel_targets(9) == "unknown"


def test_server_origin_carries_zero_sender():
    msg = chat.broadcast_server_msg(DemoConsts.DEMO_CHAT_MARQUEE, "banner")
    assert msg["senderDbid"] == 0
    assert msg["senderName"] == ""
    assert msg["channel"] == DemoConsts.DEMO_CHAT_MARQUEE


def test_base_router_face_is_wired():
    src = _read("base", "Avatar.py")
    assert "def reqChatMessage" in src
    assert "chat.gate_send(" in src
    assert "chat.parse_private_target(" in src
    assert "chat.channel_targets(" in src
    assert "def _deliverChat" in src
    assert "client.onChatMessage(msg)" in src
    assert "def broadcast_server_msg" in src
    # Deny legs land in a telnet-readable counter (evidence face).
    assert "_chatDenyCount" in src


def test_bots_and_client_handlers_read_the_msg_dict():
    bots = _read("bots", "Avatar.py")
    assert "def onChatMessage" in bots
    assert "msg.get('channel')" in bots
    client = _read("client", "Avatar.py")
    assert 'msg.get("channel")' in client
    assert 'msg.get("senderName") or "SERVER"' in client


def test_drill_legs_cover_all_channel_faces():
    src = _read("base", "Avatar.py")
    assert "def reqChatDrill" in src
    assert "DEMO_CHAT_WORLD" in src
    assert "DEMO_CHAT_PRIVATE" in src
    assert "DEMO_CHAT_SECT" in src
    assert "DEMO_CHAT_PARTY" in src
    assert "DEMO_CHAT_SYSTEM" in src
    assert "DEMO_CHAT_MARQUEE" in src
    # The forbidden-origin leg expects the deny counter to move.
    assert "chat-drill forbidden-origin" in src


def test_chat_module_reexports_all_six_channel_codes():
    # 2026-12-03 real-machine finding: the drill legs address channel codes
    # through the chat module face, but chat.py only re-exported three of
    # the six codes -- AttributeError killed the world leg first and the
    # one-shot guard buried every later leg. Pin the whole re-export face.
    for name in ("DEMO_CHAT_WORLD", "DEMO_CHAT_SECT", "DEMO_CHAT_PRIVATE",
                 "DEMO_CHAT_PARTY", "DEMO_CHAT_SYSTEM", "DEMO_CHAT_MARQUEE"):
        assert getattr(chat, name) == getattr(DemoConsts, name)


def test_drill_fires_from_poll_beat_with_real_database_id():
    # 2026-12-03 real-machine finding: the mail-pull window can beat the
    # fresh-avatar writeToDB on a clean database; drills fired with
    # databaseID 0 (system-look-alike sender, dbid-0 roster rows, dbid-0
    # leader election electing everyone). Starters only arm the timer and
    # poll beats skip until the id is real.
    src = _read("base", "Avatar.py")
    for step in ("_chatDrillStep", "_friendDrillStep", "_partyDrillStep"):
        body = src.split(f"def {step}")[1].split("\tdef ")[0]
        assert "if self.databaseID == 0:" in body, step
        assert body.index("if self.databaseID == 0:") < body.index("= getattr(self")
    # Server-side invariants: no dbid-0 rows can land at all.
    assert "PARTY CREATE DENY reason=no-database-id" in src
    assert "FRIEND ADD DENY reason=no-database-id" in src
