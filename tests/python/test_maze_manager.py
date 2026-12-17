# -*- coding: utf-8 -*-
"""Behavioral DEMO-GAME-064 match settlement tests."""

import importlib.util
import sys
import types
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCRIPTS = ROOT / "templates" / "assets" / "scripts"
sys.path.insert(0, str(SCRIPTS / "common"))
import maze_brawl


class FakeClient:
    def __init__(self):
        self.results = []

    def onMazeResult(self, *args):
        self.results.append(args)


class FakeAvatar:
    className = "Avatar"

    def __init__(self, entity_id):
        self.id = entity_id
        self.databaseID = entity_id + 100
        self.client = FakeClient()
        self.cell = self
        self.isDestroyed = False
        self.bag = types.SimpleNamespace(gold=0)
        self.grants = []
        self.destroyed_cell = False
        self.entered = []
        self.writes = 0

    def equipGrantCost(self, _tag, gold, _item_id, _count):
        self.bag.gold += gold
        self.grants.append(gold)

    def destroyCellEntity(self):
        self.destroyed_cell = True
        self.cell = None

    def enterSpace(self, space_index):
        self.entered.append(space_index)

    def writeToDB(self):
        self.writes += 1


def load_maze_mgr(monkeypatch, avatars):
    fake_engine = types.ModuleType("KBEngine")

    class Entity:
        def __init__(self):
            self.id = 500
            self.timer_args = []

        def addTimer(self, _initial, _repeat, user_arg):
            self.timer_args.append(user_arg)
            return len(self.timer_args)

    fake_engine.Entity = Entity
    fake_engine.entities = {avatar.id: avatar for avatar in avatars}
    monkeypatch.setitem(sys.modules, "KBEngine", fake_engine)
    fake_debug = types.ModuleType("KBEDebug")
    fake_debug.INFO_MSG = lambda *_args: None
    fake_debug.DEBUG_MSG = lambda *_args: None
    fake_debug.ERROR_MSG = lambda *_args: None
    monkeypatch.setitem(sys.modules, "KBEDebug", fake_debug)
    monkeypatch.setitem(sys.modules, "maze_brawl", maze_brawl)
    spaces = types.ModuleType("Spaces")
    spaces.spaceByIndex = {}
    monkeypatch.setitem(sys.modules, "Spaces", spaces)

    name = "test_maze_mgr_under_test"
    spec = importlib.util.spec_from_file_location(name, SCRIPTS / "base" / "MazeMgr.py")
    module = importlib.util.module_from_spec(spec)
    monkeypatch.setitem(sys.modules, name, module)
    spec.loader.exec_module(module)
    return module.MazeMgr()


def test_last_elimination_keeps_cell_for_reward_and_ranks_survivor_first(monkeypatch):
    avatars = [FakeAvatar(entity_id) for entity_id in range(1, 5)]
    mgr = load_maze_mgr(monkeypatch, avatars)
    mgr._matches[7] = {
        "members": [1, 2, 3, 4],
        "alive": [4, 3],
        "placements": [1, 2],
        "returned": {1, 2},
        "space": 6007,
    }
    for avatar in avatars:
        mgr._avatarMatch[avatar.id] = 7

    mgr.onMazeDeath(3, attackerId=4)

    assert [avatar.client.results for avatar in avatars] == [
        [(4, 100)], [(3, 180)], [(2, 300)], [(1, 500)]]
    assert [avatar.bag.gold for avatar in avatars] == [100, 180, 300, 500]
    assert all(avatar.grants == [avatar.bag.gold] for avatar in avatars)
    assert not avatars[2].destroyed_cell
    assert all(avatar.writes == 1 for avatar in avatars)
    assert 7 not in mgr._matches


def test_wiring_does_not_write_cell_public_gold_from_baseapp():
    source = (SCRIPTS / "base" / "MazeMgr.py").read_text(encoding="utf-8")
    assert "avatar.bag.gold" not in source
    assert "avatar.cell.equipGrantCost(5, reward, 0, 0)" in source
    assert "avatar.writeToDB()" in source
    assert "reversed(match[\"placements\"])" in source


def test_maze_space_generates_layout_and_avatar_routes_around_walls():
    space = (SCRIPTS / "cell" / "Space.py").read_text(encoding="utf-8")
    base_space = (SCRIPTS / "base" / "Space.py").read_text(encoding="utf-8")
    avatar = (SCRIPTS / "cell" / "Avatar.py").read_text(encoding="utf-8")
    assert "self.mazeLayout = maze_brawl.generate_layout(seed)" in space
    assert "self.cell.setupMaze(self.spaceIndex)" in base_space
    assert "maze_brawl.next_waypoint(" in avatar
    assert "maze_brawl.can_attack(" in avatar
