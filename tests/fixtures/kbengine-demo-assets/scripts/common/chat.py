# -*- coding: utf-8 -*-
"""Chat pure core (DEMO-GAME-044).

Channel routing judgment that needs no live entity scan lives here so
pytest can pin it: message assembly, the private-channel "@name "
addressing parse, and the anti-flood gate (length cap + per-avatar
minimum interval). The base-face router (Avatar.reqChatMessage) scans
KBEngine.entities and relays through each target's client handle; the
system / marquee channels are server-originated only (senderDbid=0), so
client sends on those channels are denied before assembly.
"""

from DemoConsts import (
    DEMO_CHAT_MARQUEE,
    DEMO_CHAT_MAX_LEN,
    DEMO_CHAT_MIN_INTERVAL,
    DEMO_CHAT_PARTY,
    DEMO_CHAT_PRIVATE_PREFIX,
    DEMO_CHAT_PRIVATE,
    DEMO_CHAT_SECT,
    DEMO_CHAT_SYSTEM,
    DEMO_CHAT_WORLD,
)

# Channels a client may originate. System (4) and marquee (5) are pushed
# by the server (broadcast_server_msg); a client send on them is a flood
# face, not a conversation.
CLIENT_CHANNELS = (0, 1, 2, 3)


def build_msg(channel, sender_dbid, sender_name, content):
    """CHAT_MSG shape (types.xml): the one dict every channel pushes."""
    return {
        "channel": int(channel),
        "senderDbid": int(sender_dbid),
        "senderName": sender_name,
        "content": content,
    }


def parse_private_target(content):
    """Split the private-channel addressing prefix.

    "@XiaoMing hello" -> ("XiaoMing", "hello"); anything without the
    marker or an empty name -> (None, original content) so the router
    can deny with a concrete reason instead of broadcasting to nobody.
    """
    if not content.startswith(DEMO_CHAT_PRIVATE_PREFIX):
        return (None, content)
    body = content[len(DEMO_CHAT_PRIVATE_PREFIX):]
    parts = body.split(" ", 1)
    name = parts[0].strip()
    if not name:
        return (None, content)
    rest = parts[1] if len(parts) > 1 else ""
    return (name, rest)


def gate_send(now, last_sent_at, content):
    """Anti-flood judgment: (ok, reason).

    Length cap first (constant-time reject), then the per-avatar minimum
    interval (0 or missing last_sent_at means first send of the session).
    """
    if len(content) > DEMO_CHAT_MAX_LEN:
        return (False, "too-long")
    if last_sent_at and now - last_sent_at < DEMO_CHAT_MIN_INTERVAL:
        return (False, "rate-limited")
    return (True, "")


def channel_targets(channel):
    """Routing plan for a channel: which receiver set the router builds.

    "world" = every online avatar, "sect" = sect roster, "party" = party
    roster, "private" = the parsed target, "server-only" = client sends
    denied (system / marquee originate on the server).
    """
    if channel == 0:
        return "world"
    if channel == 1:
        return "sect"
    if channel == 2:
        return "private"
    if channel == 3:
        return "party"
    if channel in (DEMO_CHAT_SYSTEM, DEMO_CHAT_MARQUEE):
        return "server-only"
    return "unknown"


def broadcast_server_msg(channel, content):
    """Server-originated CHAT_MSG (system / marquee): senderDbid=0 per the
    044 contract, so client UI can tell engine notices from player chat."""
    return build_msg(channel, 0, "", content)
