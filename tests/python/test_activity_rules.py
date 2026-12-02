# -*- coding: utf-8 -*-
"""Pure-rule pins for the activity system (DEMO-GAME-040).

Runs against templates/assets/scripts/common/activities.py via the shared
pytest conftest path setup (same layout as test_skill_rules /
test_quest_rules).
"""
import os
import sys

sys.path.insert(0, os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", "..",
    "templates", "assets", "scripts", "common"))

import activities  # noqa: E402


def test_two_sample_activities_registered():
    assert sorted(activities.ACTIVITY_IDS) == [
        activities.ACT_DOUBLE_DROP, activities.ACT_DOUBLE_EXP]


def test_state_ladder_is_stable():
    assert activities.ACT_STATE_OFF == 0
    assert activities.ACT_STATE_ON == 1


def test_multiplier_is_two_when_live_and_one_otherwise():
    assert activities.multiplier(activities.ACT_DOUBLE_DROP,
                                 activities.ACT_STATE_ON, 100, 200, 150) == 2
    assert activities.multiplier(activities.ACT_DOUBLE_DROP,
                                 activities.ACT_STATE_ON, 100, 200, 250) == 1
    assert activities.multiplier(activities.ACT_DOUBLE_DROP,
                                 activities.ACT_STATE_OFF, 100, 200, 150) == 1


def test_unknown_activity_never_multiplies():
    assert activities.multiplier(99, activities.ACT_STATE_ON, 0, 9999, 5) == 1


def test_window_boundaries_are_inclusive():
    assert activities.window_open(activities.ACT_STATE_ON, 100, 200, 100) is True
    assert activities.window_open(activities.ACT_STATE_ON, 100, 200, 200) is True
    assert activities.window_open(activities.ACT_STATE_ON, 100, 200, 201) is False


def test_joinable_only_while_live():
    assert activities.joinable(activities.ACT_DOUBLE_EXP,
                               activities.ACT_STATE_ON, 0, 100, 50) is True
    assert activities.joinable(activities.ACT_DOUBLE_EXP,
                               activities.ACT_STATE_OFF, 0, 100, 50) is False


def test_add_participant_is_idempotent():
    roster = []
    assert activities.add_participant(roster, 7) == 1
    assert activities.add_participant(roster, 7) == 1
    assert activities.add_participant(roster, 8) == 2


def test_add_participant_dedupes_persisted_member_rows():
    roster = [{"dbid": 7, "name": "a"}]
    assert activities.add_participant(roster, {"dbid": 7, "name": "a"}) == 1
    assert activities.add_participant(roster, {"dbid": 8, "name": "b"}) == 2
    assert roster[1]["dbid"] == 8


def test_reward_total_math():
    assert activities.reward_total([1, 2, 3]) == 3 * activities.ACT_REWARD_GOLD
    assert activities.reward_total([]) == 0


def test_banner_text_shape():
    on = activities.banner(activities.ACT_DOUBLE_DROP, True, 2)
    assert "double drop" in on and "x2" in on
    off = activities.banner(activities.ACT_DOUBLE_EXP, False, 1)
    assert "double exp" in off and "x1" in off


# ---------------------------------------------------------------------------
# DEMO-GAME-070: domain gate (activity_visible), Server row ctx face.
# ---------------------------------------------------------------------------

DAY = activities.SECONDS_PER_DAY


def _live_descriptor(activity_id=activities.ACT_DOUBLE_DROP, start=1000,
                     end=None):
    if end is None:
        end = start + 300
    return activities.activity_descriptor(
        activity_id, activities.ACT_STATE_ON, start, end)


def _ctx(**overrides):
    ctx = {"now": 1100, "openTime": 1000, "worldLevel": 1, "regTime": 0}
    ctx.update(overrides)
    return ctx


def test_domain_gate_fails_closed_without_domain_clock():
    """openTime == 0: the domain row is not ready, nothing shows."""
    assert activities.activity_visible(_live_descriptor(), _ctx(openTime=0)) is False
    assert activities.activity_visible(
        _live_descriptor(), _ctx(openTime=0, now=10 ** 9)) is False


def test_domain_gate_world_level_floor():
    descriptor = _live_descriptor(activities.ACT_DOUBLE_EXP)
    assert activities.activity_visible(descriptor, _ctx(worldLevel=0)) is False
    assert activities.activity_visible(descriptor, _ctx(worldLevel=1)) is True
    assert activities.activity_visible(descriptor, _ctx(worldLevel=9)) is True


def test_domain_gate_open_server_day_inclusive():
    descriptor = _live_descriptor(end=10 ** 9)
    descriptor["openServerDay"] = 2
    assert activities.activity_visible(
        descriptor, _ctx(now=1000 + 2 * DAY - 1)) is False
    assert activities.activity_visible(
        descriptor, _ctx(now=1000 + 2 * DAY)) is True


def test_domain_gate_close_server_day_exclusive():
    descriptor = _live_descriptor(end=10 ** 9)
    descriptor["closeServerDay"] = 7
    assert activities.activity_visible(
        descriptor, _ctx(now=1000 + 7 * DAY - 1)) is True
    assert activities.activity_visible(
        descriptor, _ctx(now=1000 + 7 * DAY)) is False


def test_domain_gate_reg_age_days_is_newcomer_only():
    descriptor = _live_descriptor(end=10 ** 9)
    descriptor["regAgeDays"] = 7
    # Inside the newcomer window; exactly at the boundary is still visible.
    assert activities.activity_visible(
        descriptor, _ctx(regTime=1100 - 7 * DAY)) is True
    assert activities.activity_visible(
        descriptor, _ctx(regTime=1100 - 7 * DAY - 1)) is False
    # regTime == 0 reads as a veteran row predating the field (falls back
    # to the open time, so no veteran is ever locked out).
    assert activities.activity_visible(descriptor, _ctx(regTime=0)) is True


def test_domain_gate_still_requires_a_live_window():
    descriptor = activities.activity_descriptor(
        activities.ACT_DOUBLE_DROP, activities.ACT_STATE_OFF, 1000, 1300)
    assert activities.activity_visible(descriptor, _ctx()) is False


def test_resident_descriptors_keep_drill_rows_open_at_default_level():
    """The 040 bots drill joins both rows freely: at the default world
    level (1) every resident descriptor passes the domain gate."""
    for activity_id in activities.ACTIVITY_IDS:
        descriptor = activities.activity_descriptor(
            activity_id, activities.ACT_STATE_ON, 1000, 1300)
        assert activities.activity_visible(descriptor, _ctx()) is True, activity_id


def test_activity_descriptor_merges_bounds_and_row():
    descriptor = activities.activity_descriptor(activities.ACT_DOUBLE_EXP, 1, 2, 3)
    assert descriptor["minWorldLevel"] == 1
    assert descriptor["openServerDay"] == 0
    assert descriptor["closeServerDay"] == 0
    assert descriptor["regAgeDays"] == 0
    assert descriptor["activityId"] == activities.ACT_DOUBLE_EXP
    assert descriptor["state"] == 1
    assert descriptor["startAt"] == 2
    assert descriptor["endAt"] == 3
