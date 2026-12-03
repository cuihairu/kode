# -*- coding: utf-8 -*-
"""Party / dungeon pins (DEMO-GAME-049).

The pure core (common/party_core.py) is pytest-imported: roster rows,
the room cap, leadership succession, the start-vote tally and the loot
routing judgment the cell face applies per kill. The live faces (Party
entity, cell Space, Monster settlement, Avatar party methods, drills)
are source-level pins.
"""

import os
import sys

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
COMMON_DIR = os.path.join(REPO_ROOT, "templates", "assets", "scripts", "common")
sys.path.insert(0, COMMON_DIR)

import party_core  # noqa: E402
import DemoConsts  # noqa: E402


def _read(*parts):
    with open(os.path.join(REPO_ROOT, "templates", "assets", "scripts", *parts),
              encoding="utf-8") as handle:
        return handle.read()


def test_member_info_matches_party_info_shape():
    row = party_core.member_info(7, "XiaoMing", 2, party_core.ROLE_LEADER)
    assert row == {"dbid": 7, "name": "XiaoMing", "realm": 2,
                   "role": 1, "ready": 1}


def test_room_cap_and_leader_check():
    members = [party_core.member_info(1, "a", 1, party_core.ROLE_LEADER),
               party_core.member_info(2, "b", 1)]
    assert party_core.room_left(members) == DemoConsts.PARTY_MAX_MEMBERS - 2
    assert party_core.is_leader(members, 1)
    assert not party_core.is_leader(members, 2)
    assert not party_core.is_leader(members, 99)
    full = members + [party_core.member_info(i, "c", 1)
                      for i in range(3, 3 + DemoConsts.PARTY_MAX_MEMBERS - 2)]
    assert party_core.room_left(full) == 0


def test_leadership_succession_passes_first_remaining():
    members = [party_core.member_info(1, "a", 1, party_core.ROLE_LEADER),
               party_core.member_info(2, "b", 1),
               party_core.member_info(3, "c", 1)]
    assert party_core.next_leader_after_leave(members, 1) == 2
    assert party_core.next_leader_after_leave(members, 2) == 1
    everyone = [party_core.member_info(1, "a", 1, party_core.ROLE_LEADER)]
    assert party_core.next_leader_after_leave(everyone, 1) is None


def test_vote_tally_unanimous_pending_and_declined():
    members = [1, 2, 3]
    unanimous, pending, no = party_core.vote_tally(
        members, {1: True, 2: True, 3: True})
    assert unanimous and pending == [] and no == []
    unanimous, pending, no = party_core.vote_tally(
        members, {1: True})
    assert not unanimous and pending == [2, 3] and no == []
    unanimous, pending, no = party_core.vote_tally(
        members, {1: True, 2: False})
    assert not unanimous and no == [2]


def test_loot_routing_modes():
    roster = [11, 22, 33]
    # Round robin rotates through the sorted roster and advances the cursor.
    assert party_core.loot_receiver(0, 22, 11, roster, 0) == (11, 1)
    assert party_core.loot_receiver(0, 22, 11, roster, 1) == (22, 2)
    assert party_core.loot_receiver(0, 22, 11, roster, 2) == (33, 3)
    # The cursor wraps (idx+1 re-enters modulo on the next call).
    assert party_core.loot_receiver(0, 22, 11, roster, 3) == (11, 1)
    # Leader assign funnels to the leader, cursor untouched.
    assert party_core.loot_receiver(1, 22, 11, roster, 7) == (11, 7)
    # Free for all keeps the killer.
    assert party_core.loot_receiver(2, 22, 11, roster, 7) == (22, 7)
    # Unknown mode degrades to free-for-all.
    assert party_core.loot_receiver(9, 22, 11, roster, 7) == (22, 7)
    # Empty rotation roster degrades to the killer.
    assert party_core.loot_receiver(0, 22, 11, [], 0) == (22, 0)


def test_party_entity_face_is_complete():
    src = _read("base", "Party.py")
    assert "def onPartyReply" in src
    assert "def onPartyLeave" in src
    assert "def onPartyStartVoteReply" in src
    assert "def onLootModeSet" in src
    assert "party_core.vote_tally(" in src
    assert "def _startDungeon" in src
    assert "spaces.createSpace(spaceIndex, 1, self.id)" in src
    assert "space.cell.setupDungeon(" in src
    assert "client.onPartyRoster(self.members)" in src
    assert "client.onDungeonReady(spaceIndex)" in src
    # The leadership pass edits both the seat and the roster row.
    assert 'succeed["role"] = party_core.ROLE_LEADER' in src
    assert "self.leaderDbid = successor" in src
    # Transient by design: never persisted.
    assert "writeToDB" not in src


def test_cell_dungeon_loot_face():
    src = _read("cell", "Space.py")
    assert "def setupDungeon" in src
    assert "self.dungeonLoot" in src
    assert "def takeDungeonLoot" in src
    assert "party_core.loot_receiver(" in src
    # A vanished receiver must not void the drop: fall back to the killer.
    assert "KBEngine.entities.get(killerEntityId)" in src


def test_monster_settlement_routes_loot_not_xp():
    src = _read("cell", "Monster.py")
    assert "def _lootReceiver" in src
    assert "owner.bag.gold += reward_gold" in src
    assert "owner.bag.addItem(" in src
    # Experience and the drill receipts always follow the killer.
    assert "killer.base.cellAddExperience(reward_xp * exp_mult)" in src
    assert "killer.base.questAddKill()" in src


def test_avatar_party_methods_route_through_the_party_entity():
    src = _read("base", "Avatar.py")
    for name in ("def reqCreateParty", "def reqPartyInvite", "def reqPartyReply",
                 "def reqPartyLeave", "def reqPartyStart", "def reqPartyStartReply",
                 "def reqSetLootMode", "def _partyEntity", "def _enterDungeon",
                 "def _leaveDungeonToWorld"):
        assert name in src, name
    assert 'KBEngine.createEntityLocally("Party", {' in src
    assert "client.onPartyInvite(self.databaseID, self.name, party.id)" in src
    assert "client.onPartyStartVote(party.id)" in src
    # The leader's click counts as their own consent.
    assert "party._votes = {self.databaseID: True}" in src


def test_space_def_carries_dungeon_faces():
    src = _read("entity_defs", "Space.def")
    assert "<spaceKind>" in src
    assert "<partyId>" in src
    block = src.split("<setupDungeon>", 1)[1].split("</setupDungeon>", 1)[0]
    assert "<Arg> UINT8 </Arg>" in block
    assert "<Arg> UINT32 </Arg>" in block
    assert "<Arg> PARTY_ENTITY_IDS </Arg>" in block

    types = _read("entity_defs", "types.xml")
    block = types.split("<PARTY_ENTITY_IDS>", 1)[1].split("</PARTY_ENTITY_IDS>", 1)[0]
    assert "<of> UINT32 </of>" in block


def test_party_drill_declared_and_driven():
    def_src = _read("entity_defs", "interfaces", "Partier.def")
    block = def_src.split("<reqPartyDrill>", 1)[1].split("</reqPartyDrill>", 1)[0]
    assert "<Exposed> true </Exposed>" in block

    src = _read("base", "Avatar.py")
    assert "def reqPartyDrill" in src
    assert "def _partyDrillStep" in src
    assert "self.reqSetLootMode(party_core.LOOT_ROUND_ROBIN)" in src
    assert "self.reqPartyStart()" in src

    bots = _read("bots", "Avatar.py")
    assert "self.base.reqPartyReply(partyId, 1)" in bots
    assert "self.base.reqPartyStartReply(partyId, 1)" in bots
    assert "self.base.reqPartyDrill()" in bots
    assert "self.base.reqChatDrill()" in bots
    assert "self.base.reqFriendDrill()" in bots
