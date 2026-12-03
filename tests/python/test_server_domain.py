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


def test_kbemain_boot_is_restore_or_create_guarded():
    """2026-12-03 real-machine finding: an unconditional create stacked a
    second tbl_Server row (and a second pair of Activity rows) on every
    restart -- the engine autoloads shouldAutoLoad rows before
    onBaseAppReady, so the create path only runs when nothing restored."""
    src = _read("base", "kbemain.py")
    assert 'def _localSingleton(' in src
    assert '_localSingleton("Server")' in src
    assert "if _svr is None:" in src
    assert 'Server singleton restored' in src
    assert '_localSingleton("Activity", "activityId", _activityId)' in src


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


def test_server_row_carries_the_periodic_tick():
    """DEMO-GAME-071: the reset tick lives on the Server row."""
    src = _read("base", "Server.py")
    assert "TIMER_RESET_CHECK" in src
    assert "activities.reset_events" in src
    assert "activities.day_index" in src
    assert "activities.week_index" in src
    assert "def _broadcastReset" in src
    assert "onDayReset" in src and "onWeekReset" in src
    # Boot seeds the caches from the live clock (no replayed reset).
    assert "self._lastDayIndex" in src and "self._lastWeekIndex" in src


def test_periodic_reset_client_face_is_declared():
    src = _read("entity_defs", "interfaces", "ActivityGoer.def")
    assert "<onDayReset>" in src
    assert "<onWeekReset>" in src


def test_vip_claim_slot_is_persisted():
    src = _read("entity_defs", "interfaces", "OpsVip.def")
    assert "<vipClaimDay>" in src


def test_avatar_claim_gate_rides_the_day_index():
    """DEMO-GAME-071 consumer face: the VIP daily claim compares the
    persisted slot against the pure-core day index."""
    src = _read("base", "Avatar.py")
    assert "today = activities.day_index(int(time.time()))" in src
    assert "reason=already-claimed" in src
    assert "reason=no-vip" in src
    assert "activities.VIP_DAILY_GOLD_PER_TIER" in src


def test_reset_relay_handlers_exist_on_both_client_faces():
    for side in ("bots", "client"):
        src = _read(side, "Avatar.py")
        assert "def onDayReset" in src, side
        assert "def onWeekReset" in src, side
