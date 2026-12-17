"""Challenge instances and world-boss reward rules (DEMO-GAME-065)."""
import time

CHALLENGE_MODES = {
    1: {"name": "ruins", "spaceKind": 4, "ticket": 25, "bossHp": 300, "reward": 180},
    2: {"name": "dark-realm", "spaceKind": 5, "ticket": 50, "bossHp": 600, "reward": 360},
    3: {"name": "expedition", "spaceKind": 6, "ticket": 75, "bossHp": 900, "reward": 540},
    4: {"name": "trial", "spaceKind": 7, "ticket": 100, "bossHp": 1200, "reward": 720},
}
CHALLENGE_SPACE_INDEX_BASE = 8000
WORLD_BOSS_MODE = 0
WORLD_BOSS_REWARDS = (1000, 500, 250)


def challenge_mode(mode):
    return CHALLENGE_MODES.get(mode)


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


def now():
    return time.time()
