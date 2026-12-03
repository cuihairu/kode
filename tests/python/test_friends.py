# -*- coding: utf-8 -*-
"""Friends roster pins (DEMO-GAME-045).

The roster is a BASE_AND_CLIENT Persistent property, so the acceptance
anchors are the persisted rows (mutual add, restart survival) plus the
online-bit hooks on login/logout. The base faces are source-level pins.
"""

import os

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))


def _read(*parts):
    with open(os.path.join(REPO_ROOT, "templates", "assets", "scripts", *parts),
              encoding="utf-8") as handle:
        return handle.read()


def test_friend_list_property_is_client_visible_and_persistent():
    src = _read("entity_defs", "interfaces", "Social.def")
    block = src.split("<friendList>", 1)[1].split("</friendList>", 1)[0]
    assert "ARRAY" in block
    assert "FRIEND_INFO" in block
    assert "<Flags> BASE_AND_CLIENT </Flags>" in block
    assert "<Persistent> true </Persistent>" in block


def test_friend_info_carries_the_online_bit():
    src = _read("entity_defs", "types.xml")
    block = src.split("<FRIEND_INFO>", 1)[1].split("</FRIEND_INFO>", 1)[0]
    for key in ("dbid", "name", "realm", "online"):
        assert "<%s>" % key in block, key


def test_add_and_del_faces_are_exposed_and_mutual():
    src = _read("entity_defs", "interfaces", "Social.def")
    for name in ("<reqAddFriend>", "<reqDelFriend>"):
        block = src.split(name, 1)[1].split("</reqAddFriend>", 1)[0] if name == "<reqAddFriend>" \
            else src.split(name, 1)[1].split("</reqDelFriend>", 1)[0]
        assert "<Exposed> true </Exposed>" in block
        assert "<Arg> STRING </Arg>" in block

    base = _read("base", "Avatar.py")
    assert "def reqAddFriend" in base
    assert "def reqDelFriend" in base
    # Mutual: both rosters gain the row and both persist.
    assert base.count("self.writeToDB()\n\t\ttarget.writeToDB()") >= 2


def test_online_bits_hook_into_client_lifecycle():
    src = _read("base", "Avatar.py")
    assert "def _friendOnlineBit" in src
    assert "def _friendRosterRefreshOnLogin" in src
    assert "self._friendRosterRefreshOnLogin()" in src
    assert "self._friendOnlineBit(1)" in src
    assert "self._friendOnlineBit(0)" in src


def test_friend_drill_anchors_mutual_add_and_restart_row():
    src = _read("base", "Avatar.py")
    assert "def reqFriendDrill" in src
    assert "def _friendDrillStep" in src
    assert "FRIEND DRILL DONE mutual" in src
    assert "FRIEND DRILL GAVE UP" in src
    def_src = _read("entity_defs", "interfaces", "Social.def")
    block = def_src.split("<reqFriendDrill>", 1)[1].split("</reqFriendDrill>", 1)[0]
    assert "<Exposed> true </Exposed>" in block


def test_bots_and_client_have_no_friend_push_face_needed():
    """The roster rides property sync (BASE_AND_CLIENT); no push method
    exists on the face, so the mirror files must not invent one."""
    for side in ("bots", "client"):
        src = _read(side, "Avatar.py")
        assert "onFriendUpdate" not in src
