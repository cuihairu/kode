"""Pure rules for the individual maze brawl (DEMO-GAME-064)."""

MAZE_SPACE_KIND = 3
MAZE_SPACE_INDEX_BASE = 6000
MAZE_MAX_PLAYERS = 4
MAZE_MIN_PLAYERS = 2

# Rank-indexed gold awards: first through fourth place.
PLACEMENT_GOLD = (500, 300, 180, 100)


def placement_reward(rank):
    if isinstance(rank, bool) or not isinstance(rank, int):
        raise ValueError("rank must be an integer")
    if rank < 1 or rank > len(PLACEMENT_GOLD):
        raise ValueError("rank out of range")
    return PLACEMENT_GOLD[rank - 1]


def elimination_rank(alive_count):
    """The first eliminated of N players places Nth; survivors rank first."""
    if isinstance(alive_count, bool) or not isinstance(alive_count, int) or alive_count < 0:
        raise ValueError("alive_count must be a non-negative integer")
    return max(1, alive_count + 1)
