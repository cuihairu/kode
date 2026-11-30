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
