# -*- coding: utf-8 -*-
"""Server boot-singleton pins (DEMO-GAME-070).

Source-level pins for the faces the pytest tree cannot import (the base
scripts pull KBEngine): the entity registration, the persisted-row
sentinel, the Avatar registration-time stamp and the activity hook that
reads the domain clock.
"""
import os

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
SCRIPTS = os.path.join(REPO_ROOT, "templates", "assets", "scripts")


def _read(*parts):
    with open(os.path.join(SCRIPTS, *parts), encoding="utf-8") as handle:
        return handle.read()


def test_server_entity_is_registered_base_only():
    xml = _read("entities.xml")
    assert '<Server hasBase="true"></Server>' in xml


def test_server_def_pins_domain_clock_properties():
    src = _read("entity_defs", "Server.def")
    assert "<openTime>" in src
    assert "<worldLevel>" in src
    # Exactly the two domain properties persist.
    assert src.count("<Persistent> true </Persistent>") == 2


def test_avatar_def_carries_registration_time():
    src = _read("entity_defs", "Avatar.def")
    assert "<regTime>" in src
    assert "<Default> 0 </Default>" in src


def test_kbemain_boots_the_server_singleton():
    src = _read("base", "kbemain.py")
    assert 'KBEngine.createEntityLocally("Server", {})' in src


def test_server_row_sentinel_keeps_boot_one_singleton():
    src = _read("base", "Server.py")
    assert 'KBEngine.globalData["demoServer"] = self' in src
    assert "if self.openTime == 0:" in src
    assert "self.writeToDB(None, 1)" in src
    assert "def server_now" in src
    assert "def server_ctx" in src


def test_avatar_stamps_registration_time_once():
    src = _read("base", "Avatar.py")
    assert "if self.regTime == 0:" in src
    assert "self.regTime = int(time.time())" in src


def test_activity_reads_the_domain_clock():
    src = _read("base", "Activity.py")
    assert "def _domain_now" in src
    assert 'KBEngine.globalData.get("demoServer")' in src
    assert "reason=domain-hidden" in src
    assert "activity_visible" in src
