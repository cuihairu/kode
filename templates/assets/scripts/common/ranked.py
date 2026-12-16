"""Pure rules for ranked 1v1 matchmaking and rating settlement."""

RANKED_SPACE_KIND = 2
RANKED_SPACE_INDEX_BASE = 4000
WIN_POINTS = 25
LOSS_POINTS = 15
MAX_POINTS = 0xFFFFFFFF


def settle(points, won):
    """Apply a bounded win/loss delta and return the new UINT32 rating."""
    if isinstance(points, bool) or not isinstance(points, int) or points < 0:
        raise ValueError("points must be a non-negative integer")
    delta = WIN_POINTS if won else -LOSS_POINTS
    return min(MAX_POINTS, max(0, points + delta))


def tier(points):
    """Return a stable display tier from persisted rating points."""
    if points >= 2000:
        return "diamond"
    if points >= 1000:
        return "gold"
    if points >= 500:
        return "silver"
    return "bronze"
