# -*- coding: utf-8 -*-
"""Party / dungeon pure core (DEMO-GAME-049).

Roster bookkeeping and the loot-routing judgment that the cell face
applies per kill, both entity-scan-free so pytest pins them directly.
The live Party entity (base/Party.py) edits its roster through
member_info / find_member / vote_tally here; the cell Space holds the
dungeon loot state and asks loot_receiver who takes a drop.
"""

from DemoConsts import (
    LOOT_FREE_FOR_ALL,
    LOOT_LEADER_ASSIGN,
    LOOT_ROUND_ROBIN,
    PARTY_MAX_MEMBERS,
)

# PARTY_INFO.role codes (types.xml)
ROLE_LEADER = 1
ROLE_MEMBER = 2

# Party.def state codes: 0=forming, 1=start vote in progress,
# 2=dungeon running.
STATE_FORMING = 0
STATE_VOTING = 1
STATE_DUNGEON = 2

LOOT_MODE_NAMES = {
    LOOT_ROUND_ROBIN: "round-robin",
    LOOT_LEADER_ASSIGN: "leader-assign",
    LOOT_FREE_FOR_ALL: "free-for-all",
}


def member_info(dbid, name, realm, role=ROLE_MEMBER, ready=1):
    """PARTY_INFO shape (types.xml): one roster row."""
    return {
        "dbid": int(dbid),
        "name": name,
        "realm": int(realm),
        "role": int(role),
        "ready": int(ready),
    }


def find_member(members, dbid):
    return next((m for m in members if m.get("dbid") == dbid), None)


def room_left(members):
    """Roster cap (PARTY_MAX_MEMBERS): invites beyond it are denied."""
    return PARTY_MAX_MEMBERS - len(members)


def is_leader(members, dbid):
    entry = find_member(members, dbid)
    return entry is not None and entry.get("role") == ROLE_LEADER


def next_leader_after_leave(members, leaving_dbid):
    """Leadership succession: the leader stepping out passes the seat to
    the first remaining member; None = party is empty (disband)."""
    rest = [m for m in members if m.get("dbid") != leaving_dbid]
    if not rest:
        return None
    return rest[0]["dbid"]


def vote_tally(expected_dbids, votes):
    """Start-vote judgment: (unanimous, pending, declined).

    Unanimous means every roster member voted yes and nobody declined.
    A declined vote fails the vote outright (the leader must re-issue
    reqPartyStart); pending lists who has not answered yet.
    """
    yes = {d for d, ok in votes.items() if ok}
    no = {d for d, ok in votes.items() if not ok}
    expected = set(expected_dbids)
    unanimous = expected <= yes and not (expected & no)
    pending = sorted(expected - yes - no)
    return (unanimous, pending, sorted(no))


def loot_receiver(loot_mode, killer_entity_id, leader_entity_id,
                  member_entity_ids, cursor):
    """Drop-routing judgment for one kill: (receiver_entity_id, new_cursor).

    Runs on the cell face per dungeon kill: round-robin rotates through
    the roster (the cursor is cell-side state, advanced only when the
    mode actually rotates), leader-assign funnels to the leader, and
    free-for-all keeps the pre-party behavior (killer keeps the drop).
    Unknown modes degrade to free-for-all so a stale party can never
    void a drop.
    """
    member_entity_ids = list(member_entity_ids)
    if (loot_mode == LOOT_ROUND_ROBIN and member_entity_ids):
        ordered = sorted(member_entity_ids)
        idx = cursor % len(ordered)
        return (ordered[idx], idx + 1)
    if loot_mode == LOOT_LEADER_ASSIGN and leader_entity_id:
        return (leader_entity_id, cursor)
    return (killer_entity_id, cursor)
