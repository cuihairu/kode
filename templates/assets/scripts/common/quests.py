# -*- coding: utf-8 -*-
"""Quest rules (DEMO-GAME-034): pure functions + the quest catalog, zero
KBEngine imports (same split as cultivation.py / monster_ai.py). Engine
scripts (base/cell/bots) only gather state and act on these results; the
pytest suite under tests/python/ pins every rule here.

Two quest classes share one Task face: normal quests (main/daily/side,
accepted straight from the catalog) and sect quests (posted on a Sect
quest board by elder+ members, accepted from that board). The definition
table is static at demo scale; a Task entity instance carries the live
state (accept -> progress -> deliver -> reward).
"""

# ---- Quest classes / kinds ----

QUEST_NORMAL = 0   # accepted straight from the catalog (main/daily/side)
QUEST_SECT = 1     # accepted from a Sect quest board posting

KIND_MAIN = 0
KIND_DAILY = 1
KIND_SIDE = 2
KIND_WEEKLY = 3
KIND_NAMES = {
    KIND_MAIN: "main",
    KIND_DAILY: "daily",
    KIND_SIDE: "side",
}

# ---- Goal types ----

GOAL_KILL = 0      # progress += 1 per monster kill (cell kill hook)
GOAL_REALM = 1     # progress = current realm; ready when realm >= goalCount
GOAL_COLLECT = 2   # checked at deliver: bag must hold goalCount of goalParam
GOAL_ESCORT = 3    # caravan reaches all route checkpoints without being raided
GOAL_NAMES = {
    GOAL_KILL: "kill",
    GOAL_REALM: "realm",
    GOAL_COLLECT: "collect",
    GOAL_ESCORT: "escort",
}

# ---- Task states (mirrors the Task entity `state` property) ----

STATE_ACCEPTED = 0
STATE_READY = 1     # progress complete, waiting for delivery
STATE_DELIVERED = 2

# ---- Quest catalog ----
# goalParam: monster/item type id for kill/collect goals, unused for realm.
# rewards: gold / experience / a bag item stack (itemId 0 = no item reward).

QUESTS = {
    "q-main-beasts": {
        "title": "thin the beast tide",
        "category": QUEST_NORMAL,
        "kind": KIND_MAIN,
        "goalType": GOAL_KILL,
        "goalParam": 0,
        "goalCount": 5,
        "rewardGold": 50,
        "rewardExp": 100,
        "rewardItemId": 1,
        "rewardItemCount": 5,
    },
    "q-daily-slaughter": {
        "title": "daily slaughter",
        "category": QUEST_NORMAL,
        "kind": KIND_DAILY,
        "goalType": GOAL_KILL,
        "goalParam": 0,
        "goalCount": 3,
        "rewardGold": 30,
        "rewardExp": 60,
        "rewardItemId": 1,
        "rewardItemCount": 2,
    },
    "q-weekly-slaughter": {
        "title": "weekly monster hunt",
        "category": QUEST_NORMAL,
        "kind": KIND_WEEKLY,
        "goalType": GOAL_KILL,
        "goalParam": 0,
        "goalCount": 10,
        "rewardGold": 100,
        "rewardExp": 200,
        "rewardItemId": 1,
        "rewardItemCount": 5,
    },
    "q-side-breakthrough": {
        "title": "breakthrough to foundation",
        "category": QUEST_NORMAL,
        "kind": KIND_SIDE,
        "goalType": GOAL_REALM,
        "goalParam": 0,
        "goalCount": 2,
        "rewardGold": 20,
        "rewardExp": 80,
        "rewardItemId": 0,
        "rewardItemCount": 0,
    },
    # DEMO-GAME-063: the dispatcher NPC starts a persistent Task and
    # cell-side Caravan; delivery is automatic, a raid removes the task.
    "q-caravan-escort": {
        "title": "escort the supply caravan",
        "category": QUEST_NORMAL,
        "kind": KIND_SIDE,
        "goalType": GOAL_ESCORT,
        "goalParam": 0,
        "goalCount": 3,
        "rewardGold": 120,
        "rewardExp": 80,
        "rewardItemId": 1,
        "rewardItemCount": 3,
    },
    "sq-blood-pact": {
        "title": "sect blood pact",
        "category": QUEST_SECT,
        "kind": KIND_MAIN,
        "goalType": GOAL_KILL,
        "goalParam": 0,
        "goalCount": 4,
        "rewardGold": 40,
        "rewardExp": 80,
        "rewardItemId": 1,
        "rewardItemCount": 3,
    },
    # DEMO-GAME-035: published by the sect quest-hall NPC (the hall
    # office slot on the board, posterDbid=0).
    "sq-hall-beasts": {
        "title": "hall beasts bounty",
        "category": QUEST_SECT,
        "kind": KIND_DAILY,
        "goalType": GOAL_KILL,
        "goalParam": 0,
        "goalCount": 2,
        "rewardGold": 25,
        "rewardExp": 50,
        "rewardItemId": 1,
        "rewardItemCount": 1,
    },
}


def quest_def(def_id):
    """Catalog lookup; None for unknown ids (the guard rejects them)."""
    return QUESTS.get(def_id)


def can_accept(active_def_ids, def_id):
    """Accept gate: known definition + no same-id task still active.

    Delivered tasks are gone (the Task entity tears down), so a daily can
    be taken again afterwards; the duplicate guard only blocks concurrent
    instances. Returns (ok, reason).
    """
    if quest_def(def_id) is None:
        return (False, "unknown-quest")
    if def_id in active_def_ids:
        return (False, "already-active")
    return (True, "")


def progress_on_kill(goal_type):
    """Kill-hook delta: only kill-goal quests advance on a kill."""
    return 1 if goal_type == GOAL_KILL else 0


def quest_ready(goal_type, progress, goal_count):
    """Ready check for increment/absolute goals (collect is deliver-time)."""
    if goal_type == GOAL_COLLECT:
        return False
    return progress >= goal_count


def deliver_check(goal_type, bag_stacks, goal_param, goal_count):
    """Deliver gate. Collect goals consume goalCount of goalParam from the
    bag (partial stacks stay, missing amount refuses); other goals pass
    untouched. Returns (ok, reason, remaining_bag_stacks)."""
    if goal_type != GOAL_COLLECT:
        return (True, "", list(bag_stacks))
    kept = []
    found = 0
    for slot in bag_stacks:
        cur_id = slot.get("itemId")
        cur_count = slot.get("count", 0)
        if cur_id != goal_param or found >= goal_count:
            kept.append(dict(slot))
            continue
        take = min(goal_count - found, cur_count)
        left = cur_count - take
        found += take
        if left > 0:
            kept.append({"itemId": cur_id, "count": left})
    if found < goal_count:
        return (False, "missing-items", list(bag_stacks))
    return (True, "", kept)


def reward_summary(entry):
    """Reward payload shape pushed to the client on delivery."""
    return {
        "gold": entry["rewardGold"],
        "exp": entry["rewardExp"],
        "itemId": entry["rewardItemId"],
        "itemCount": entry["rewardItemCount"],
    }


def daily_claim_allowed(last_claim_day, today):
	"""One daily-kind Task claim per local day bucket."""
	return int(last_claim_day) != int(today)


def periodic_claim_allowed(last_bucket, current_bucket):
	"""A periodic task can be accepted only once in its bucket."""
	return int(last_bucket) != int(current_bucket)
