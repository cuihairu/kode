# -*- coding: utf-8 -*-
"""Activity system pure rules (DEMO-GAME-040).

Every judgment for the resident Activity entity lives here so the base
script stays thin: the two sample activities (double drop / double exp),
their on-off state and time windows, the participation ledger and the
reward settlement math. Pinned by tests/python/test_activity_rules.py.
"""

# Activity ids are stable UINT8s (persisted in tbl_Activity.sm_activityId).
ACT_DOUBLE_DROP = 1
ACT_DOUBLE_EXP = 2

ACTIVITY_IDS = (ACT_DOUBLE_DROP, ACT_DOUBLE_EXP)

# Names used in the ALL_CLIENTS banner and the evidence log.
ACTIVITY_NAMES = {
    ACT_DOUBLE_DROP: "double drop",
    ACT_DOUBLE_EXP: "double exp",
}

# State ladder: OFF is the restored default, ON is the live window.
ACT_STATE_OFF = 0
ACT_STATE_ON = 1

# Sample multiplier and the default window length (seconds).
ACT_MULTIPLIER = 2
ACT_WINDOW_SECS = 300

# Reward paid to each participant when an activity closes (per session).
ACT_REWARD_GOLD = 20

# DEMO-GAME-071 consumer face: VIP daily gift gold per tier (067 claim
# slot rides the day index; the gift number lives with the pure core so
# pytest can pin it).
VIP_DAILY_GOLD_PER_TIER = 10

# Drill pacing (bots acceptance drill, same shape as the other modules).
DRILL_POLL_SECS = 1.5
DRILL_TRIES = 50

# Drill stages, kept as strings in the evidence log for forensics.
STAGE_DROP_ON = "drop-on"
STAGE_DROP_KILL = "drop-kill"
STAGE_DROP_OFF = "drop-off"
STAGE_DROP_BASELINE = "drop-baseline"
STAGE_EXP_ON = "exp-on"
STAGE_EXP_KILL = "exp-kill"
STAGE_EXP_OFF = "exp-off"
STAGE_EXP_BASELINE = "exp-baseline"


def get_name(activity_id):
    """Stable display name or an honest '?' for an unknown id."""
    return ACTIVITY_NAMES.get(activity_id, "?")


def window_open(state, start_at, end_at, now):
    """True only for an ON activity inside its inclusive time window.

    The persisted state is necessary but not sufficient: a stale ON row
    whose window elapsed must not multiply rewards after a restart."""
    if state != ACT_STATE_ON:
        return False
    return start_at <= now <= end_at


def multiplier(activity_id, state, start_at, end_at, now):
    """Reward multiplier for one activity (1 = inactive)."""
    if activity_id not in ACTIVITY_IDS:
        return 1
    if not window_open(state, start_at, end_at, now):
        return 1
    return ACT_MULTIPLIER


def joinable(activity_id, state, start_at, end_at, now):
    """Participation gate: only a live activity accepts participants."""
    return multiplier(activity_id, state, start_at, end_at, now) > 1


# DEMO-GAME-070: domain-gate day length (seconds) and the visibility
# descriptors for the two resident rows. All-zero bounds mean "visible
# for everyone once the domain clock exists" (the 040 bots drill joins
# both rows freely); the pure core accepts any descriptor so pytest
# pins every boundary case.
SECONDS_PER_DAY = 86400

# DEMO-GAME-071: periodic reset clock. The day boundary is local midnight
# expressed as a FIXED utc offset in seconds (KBE_DEMO_TZ_OFFSET hours,
# default +8 for the demo fleet); the week boundary is local Monday
# midnight, anchored on the epoch Monday 1970-01-05 (ts 4 * 86400).
# DST is NOT handled by design: the offset is constant, so a DST shift
# moves local midnight by an hour until the offset is corrected
# (documented, not implemented).
DEFAULT_TZ_OFFSET_SECONDS = 8 * 3600
SECONDS_PER_WEEK = 7 * SECONDS_PER_DAY
WEEK_EPOCH = 4 * SECONDS_PER_DAY

ACTIVITY_VISIBILITY = {
    ACT_DOUBLE_DROP: {"minWorldLevel": 0, "openServerDay": 0,
                      "closeServerDay": 0, "regAgeDays": 0},
    ACT_DOUBLE_EXP: {"minWorldLevel": 1, "openServerDay": 0,
                     "closeServerDay": 0, "regAgeDays": 0},
}


def activity_descriptor(activity_id, state, start_at, end_at):
    """One row's full activity_visible descriptor: visibility bounds from
    the resident table, window/state from the persisted row."""
    descriptor = dict(ACTIVITY_VISIBILITY.get(activity_id, {}))
    descriptor.update({"activityId": activity_id, "state": state,
                       "startAt": start_at, "endAt": end_at})
    return descriptor


def activity_visible(activity, ctx):
    """Domain gate (DEMO-GAME-070): may one activity show/join for this
    player? Every clock value arrives explicit in ctx so pytest pins the
    boundaries; nothing here reads the process clock.

    activity: {"activityId", "state", "startAt", "endAt"} plus the
    visibility bounds {"minWorldLevel", "openServerDay", "closeServerDay",
    "regAgeDays"} (0 = no gate).
    ctx: {"now", "openTime", "worldLevel", "regTime"} (the Server row's
    server_ctx shape).

    Fail-closed rules:
    - openTime == 0 -> the domain clock is not ready; nothing shows.
    - worldLevel below minWorldLevel -> hidden.
    - now before openTime + openServerDay days -> hidden (inclusive at
      the boundary); now at/after openTime + closeServerDay days ->
      hidden (exclusive window end).
    - regAgeDays set and now - regTime beyond limit days -> hidden
      (newcomer-only); regTime == 0 reads as a veteran row (predating
      the field) and falls back to openTime.
    - on top of the domain bounds the base window must be live.
    """
    open_time = int(ctx.get("openTime", 0))
    if open_time <= 0:
        return False
    now = int(ctx.get("now", 0))
    if int(activity.get("minWorldLevel", 0)) > int(ctx.get("worldLevel", 0)):
        return False
    open_server_day = int(activity.get("openServerDay", 0))
    if open_server_day > 0 and now < open_time + open_server_day * SECONDS_PER_DAY:
        return False
    close_server_day = int(activity.get("closeServerDay", 0))
    if close_server_day > 0 and now >= open_time + close_server_day * SECONDS_PER_DAY:
        return False
    reg_age_days = int(activity.get("regAgeDays", 0))
    if reg_age_days > 0:
        reg_time = int(ctx.get("regTime", 0)) or open_time
        if now - reg_time > reg_age_days * SECONDS_PER_DAY:
            return False
    return window_open(int(activity.get("state", ACT_STATE_OFF)),
                       int(activity.get("startAt", 0)),
                       int(activity.get("endAt", 0)),
                       now)


def day_index(ts, tz_offset_seconds=DEFAULT_TZ_OFFSET_SECONDS):
    """Local day number (DEMO-GAME-071): floor((ts + tz) / 86400).

    The boundary lands at local midnight; the same second always maps
    to the same day (pure, no process clock). Python floor division
    keeps pre-epoch seconds on the correct side of the boundary."""
    return (int(ts) + int(tz_offset_seconds)) // SECONDS_PER_DAY


def week_index(ts, tz_offset_seconds=DEFAULT_TZ_OFFSET_SECONDS):
    """Local week number (DEMO-GAME-071), weeks starting Monday:
    anchored on the epoch Monday 1970-01-05, offset-shifted like
    day_index so the boundary is local Monday midnight."""
    shifted = int(ts) + int(tz_offset_seconds)
    return (shifted - WEEK_EPOCH) // SECONDS_PER_WEEK


def reset_events(now, last_day_index, last_week_index,
                 tz_offset_seconds=DEFAULT_TZ_OFFSET_SECONDS):
    """Edge-trigger face (DEMO-GAME-071): which periodic resets fire for
    the given cached indexes. Pure so pytest pins exactly-once semantics;
    the caller must adopt the returned indexes in the same breath it
    acts on the flags (a missed adoption would re-fire every tick)."""
    day = day_index(now, tz_offset_seconds)
    week = week_index(now, tz_offset_seconds)
    return {
        "day": day != int(last_day_index),
        "week": week != int(last_week_index),
        "dayIndex": day,
        "weekIndex": week,
    }


def add_participant(participants, dbid):
    """Idempotent ledger append; returns the new participant count.

    The persisted ledger is an ARRAY of ACTIVITY_MEMBER rows; pure-rule
    pins also use scalar dbids, so both shapes are accepted here."""
    for row in participants:
        if row == dbid or (isinstance(row, dict) and row.get("dbid") == dbid):
            return len(participants)
    participants.append(dbid)
    return len(participants)


def reward_total(participants, reward_gold=ACT_REWARD_GOLD):
    """Settlement math: each recorded participant gets the same reward."""
    return len(participants) * reward_gold


def banner(activity_id, on, multiplier_value):
    """ALL_CLIENTS announcement text (one line, ASCII for the log face)."""
    name = get_name(activity_id)
    if on:
        return f"[activity] {name} ON x{multiplier_value}"
    return f"[activity] {name} OFF x1"


def extend_expiry(current_day, today, duration_days):
    """Extend an entitlement from today or its still-live expiry."""
    current_day, today, duration_days = int(current_day), int(today), int(duration_days)
    if duration_days <= 0:
        raise ValueError("duration_days must be positive")
    return max(current_day, today) + duration_days
