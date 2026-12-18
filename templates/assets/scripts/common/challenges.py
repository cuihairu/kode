"""Challenge instances and world-boss reward rules (DEMO-GAME-065)."""
import time

CHALLENGE_MODES = {
    1: {"name": "ruins", "spaceKind": 4, "ticket": 25, "bossHp": 300, "reward": 180},
    2: {"name": "dark-realm", "spaceKind": 5, "ticket": 50, "bossHp": 600, "reward": 360},
    3: {"name": "expedition", "spaceKind": 6, "ticket": 75, "bossHp": 900, "reward": 540},
    4: {"name": "trial", "spaceKind": 7, "ticket": 100, "bossHp": 1200, "reward": 720},
}
CHALLENGE_SPACE_INDEX_BASE = 8000
CHALLENGE_DAILY_ATTEMPTS = 3
WORLD_BOSS_MODE = 0
WORLD_BOSS_REWARDS = (1000, 500, 250)
WORLD_BOSS_DAMAGE_PREFIX = "demoWorldBossDamage:"
WORLD_BOSS_REWARD_PREFIX = "demoWorldBossReward:"


def challenge_mode(mode):
    if isinstance(mode, bool) or not isinstance(mode, int):
        return None
    return CHALLENGE_MODES.get(mode)


def challenge_daily_counts(day, stored_day, counts):
    """Return four safe per-mode counters for the requested server day."""
    if int(day) != int(stored_day):
        return [0, 0, 0, 0]
    source = list(counts or [])
    result = []
    for index in range(len(CHALLENGE_MODES)):
        value = source[index] if index < len(source) else 0
        if isinstance(value, bool) or not isinstance(value, int):
            value = 0
        result.append(max(0, min(255, value)))
    return result


def challenge_attempt_available(mode, day, stored_day, counts):
    if challenge_mode(mode) is None:
        return False
    current = challenge_daily_counts(day, stored_day, counts)
    return current[mode - 1] < CHALLENGE_DAILY_ATTEMPTS


def challenge_record_attempt(mode, day, stored_day, counts):
    if not challenge_attempt_available(mode, day, stored_day, counts):
        return None
    updated = challenge_daily_counts(day, stored_day, counts)
    updated[mode - 1] += 1
    return updated


def challenge_rank(elapsed_seconds):
    elapsed = max(0.0, float(elapsed_seconds))
    return 1 if elapsed <= 60 else (2 if elapsed <= 180 else 3)


def challenge_reward(mode, elapsed_seconds, first_clear):
    descriptor = challenge_mode(mode)
    if descriptor is None:
        raise ValueError("unknown challenge mode")
    rank = challenge_rank(elapsed_seconds)
    bonus = (100, 50, 0)[rank - 1]
    return descriptor["reward"] + bonus + (descriptor["reward"] if first_clear else 0)


def world_boss_ranking(damage_by_dbid):
    return sorted(((int(dbid), max(0, int(damage))) for dbid, damage in damage_by_dbid.items()),
                  key=lambda row: (-row[1], row[0]))


def world_boss_damage_key(round_id, manager_id):
    return "%s%i:%i" % (WORLD_BOSS_DAMAGE_PREFIX, int(round_id), int(manager_id))


def world_boss_reward_key(dbid):
    return "%s%i" % (WORLD_BOSS_REWARD_PREFIX, int(dbid))


def world_boss_damage_totals(global_data, round_id):
    """Merge per-manager damage shards without cross-BaseApp write collisions."""
    prefix = "%s%i:" % (WORLD_BOSS_DAMAGE_PREFIX, int(round_id))
    totals = {}
    for key in list(global_data.keys()):
        if not isinstance(key, str) or not key.startswith(prefix):
            continue
        shard = global_data.get(key)
        if not isinstance(shard, dict):
            continue
        for dbid, damage in shard.items():
            try:
                numeric_dbid = int(dbid)
                numeric_damage = int(damage)
            except (TypeError, ValueError):
                continue
            if numeric_dbid > 0 and numeric_damage > 0:
                dbid_key = str(numeric_dbid)
                totals[dbid_key] = totals.get(dbid_key, 0) + numeric_damage
    return totals


def merge_world_boss_reward(previous, rank, gold, damage, receipt_id):
    previous = dict(previous or {})
    return {
        "rank": int(rank),
        "gold": int(previous.get("gold", 0)) + int(gold),
        "damage": int(previous.get("damage", 0)) + int(damage),
        "receiptId": int(receipt_id),
    }


def consume_world_boss_claim(rewards, dbid, receipt_id, claimed_gold):
    """Consume one acknowledged payout without dropping a newer round.

    globalData stores unclaimed gold cumulatively until the owning Avatar
    confirms a cell-side grant. A newer round may append to that row while
    an older grant is in flight, so subtract the acknowledged amount.
    """
    updated = dict(rewards or {})
    key = str(int(dbid))
    stored = updated.get(key)
    if stored is None:
        return updated
    stored_id = int(stored.get("receiptId", 0))
    receipt_id = int(receipt_id)
    if stored_id == receipt_id:
        updated.pop(key, None)
    elif stored_id > receipt_id:
        remaining = max(0, int(stored.get("gold", 0)) - int(claimed_gold))
        if remaining:
            new_row = dict(stored)
            new_row["gold"] = remaining
            updated[key] = new_row
        else:
            updated.pop(key, None)
    return updated


def now():
    return time.time()
