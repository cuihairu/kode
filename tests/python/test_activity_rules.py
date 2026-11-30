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
