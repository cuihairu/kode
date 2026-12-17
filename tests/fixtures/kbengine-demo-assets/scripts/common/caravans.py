"""Courier route and rules for DEMO-GAME-063 escort tasks."""

GOAL_ESCORT = 3
CARAVAN_MAX_HP = 300
CARAVAN_SPEED = 3.0
CARAVAN_TICK_SECS = 0.5
CARAVAN_REACH_RADIUS = 1.25
CARAVAN_ESCORT_RADIUS = 18.0
CARAVAN_ROUTE = (
    (0.0, 0.0, 6.0),
    (-6.0, 0.0, 0.0),
    (-12.0, 0.0, -6.0),
)


def progress_after_checkpoint(progress, route_length):
    if isinstance(progress, bool) or not isinstance(progress, int) or progress < 0:
        return 0
    return min(progress + 1, route_length)


def can_damage(owner_entity_id, attacker_entity_id, attacker_class):
    return attacker_class == "Avatar" and attacker_entity_id != owner_entity_id
