# -*- coding: utf-8 -*-
"""Periodic reset pure-core pins (DEMO-GAME-071).

Day/week indexes and the reset edge face from
templates/assets/scripts/common/activities.py: boundary seconds, cross
day/week jumps, the fixed-offset timezone contract (DST intentionally
not handled) and the exactly-once adoption contract.
"""
import os
import sys

sys.path.insert(0, os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", "..",
    "templates", "assets", "scripts", "common"))

import activities  # noqa: E402

DAY = activities.SECONDS_PER_DAY
WEEK = activities.SECONDS_PER_WEEK
TZ = activities.DEFAULT_TZ_OFFSET_SECONDS

# Local (+8h) midnight of 1970-01-05 (the epoch Monday) in utc seconds:
# 1970-01-04 16:00:00Z. The next local midnight is one DAY later.
MONDAY_LOCAL_MIDNIGHT = activities.WEEK_EPOCH - TZ


def test_fixed_offset_contract_is_pinned():
    """The timezone is a FIXED offset (+8h default); DST is not handled
    (documented in the module): these constants are the contract."""
    assert activities.DEFAULT_TZ_OFFSET_SECONDS == 8 * 3600
    assert activities.WEEK_EPOCH == 4 * DAY
    assert activities.SECONDS_PER_WEEK == 7 * DAY


def test_day_index_boundary_is_local_midnight():
    """Exactly at local midnight belongs to the new day; one second
    before belongs to the previous one."""
    assert activities.day_index(MONDAY_LOCAL_MIDNIGHT, TZ) == 4
    assert activities.day_index(MONDAY_LOCAL_MIDNIGHT - 1, TZ) == 3
    assert activities.day_index(MONDAY_LOCAL_MIDNIGHT + DAY - 1, TZ) == 4
    assert activities.day_index(MONDAY_LOCAL_MIDNIGHT + DAY, TZ) == 5


def test_day_index_shifts_with_tz():
    """The same utc second maps to different days under different fixed
    offsets (345599 is 23:59:59Z = next day 07:59:59 local at +8)."""
    assert activities.day_index(4 * DAY - 1, 0) == 3
    assert activities.day_index(4 * DAY - 1, TZ) == 4


def test_day_index_survives_pre_epoch_seconds():
    """Python floor division keeps pre-epoch seconds on the correct
    side of the boundary (no truncation toward zero)."""
    assert activities.day_index(-1, 0) == -1
    assert activities.day_index(-TZ - 1, TZ) == -1
    assert activities.day_index(-TZ, TZ) == 0


def test_week_index_anchors_on_epoch_monday():
    """Week 0 starts at the epoch Monday local midnight; the last
    second of the previous local Sunday still belongs to week -1."""
    assert activities.week_index(MONDAY_LOCAL_MIDNIGHT, TZ) == 0
    assert activities.week_index(MONDAY_LOCAL_MIDNIGHT - 1, TZ) == -1
    assert activities.week_index(MONDAY_LOCAL_MIDNIGHT + WEEK - 1, TZ) == 0
    assert activities.week_index(MONDAY_LOCAL_MIDNIGHT + WEEK, TZ) == 1


def test_reset_events_fires_exactly_at_the_edges():
    """No drift, no event: cached == live keeps silent."""
    now = MONDAY_LOCAL_MIDNIGHT + 3 * DAY + 100
    last_day = activities.day_index(now, TZ)
    last_week = activities.week_index(now, TZ)
    assert activities.reset_events(now, last_day, last_week, TZ) == {
        "day": False, "week": False,
        "dayIndex": last_day, "weekIndex": last_week,
    }


def test_reset_events_cross_day_and_week():
    """Stepping over local midnight fires day; stepping over local
    Monday midnight fires both in one call (single decision)."""
    monday = MONDAY_LOCAL_MIDNIGHT
    # Tuesday morning, caches still from Monday: day only.
    events = activities.reset_events(monday + DAY + 60, 4, 0, TZ)
    assert events == {"day": True, "week": False,
                      "dayIndex": 5, "weekIndex": 0}
    # Next Monday morning, caches still from the previous week (the
    # tick also missed the last day boundary): both fire in one call.
    events = activities.reset_events(monday + WEEK + 60, 10, 0, TZ)
    assert events == {"day": True, "week": True,
                      "dayIndex": 11, "weekIndex": 1}


def test_reset_events_adoption_contract():
    """After adopting the returned indexes, the same now stays silent
    (a missed adoption would re-fire every tick)."""
    now = MONDAY_LOCAL_MIDNIGHT + DAY + 60
    events = activities.reset_events(now, 4, 0, TZ)
    assert events["day"] is True
    again = activities.reset_events(now, events["dayIndex"],
                                    events["weekIndex"], TZ)
    assert again["day"] is False and again["week"] is False


def test_vip_daily_gift_constant_is_pinned():
    assert activities.VIP_DAILY_GOLD_PER_TIER == 10
