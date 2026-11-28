# -*- coding: utf-8 -*-
"""Mini ARPG monster AI decisions (pure functions, zero KBEngine import).

DEMO-GAME-002: decision plane and execution plane separated -- this module only does "given a situation -> next state + action",
and can be run directly by python3 unit tests (vitest spawn); Monster(cell) only collects situation and executes actions.
State transition table:
    IDLE   --see Avatar--> CHASE/ATTACK (IDLE also falls back to WANDER roaming)
    WANDER --see Avatar--> CHASE/ATTACK; otherwise keep roaming
    CHASE  --target lost / out of chase view / beyond leash--> RETURN; enter attack range --> ATTACK
    ATTACK --target lost / beyond leash--> RETURN; target pulls away --> CHASE; cooldown ready --> strike
    RETURN --see Avatar again--> CHASE/ATTACK; at home --> IDLE
"""
import math

# aiState encoding (Monster.def aiState UINT8, CELL_PUBLIC for client observation)
AI_IDLE = 0
AI_WANDER = 1
AI_CHASE = 2
AI_ATTACK = 3
AI_RETURN = 4

AI_STATE_NAMES = {
    AI_IDLE: "IDLE",
    AI_WANDER: "WANDER",
    AI_CHASE: "CHASE",
    AI_ATTACK: "ATTACK",
    AI_RETURN: "RETURN",
}

# Situation thresholds (grid = engine units, same scale as spawn-point offsets)
AGGRO_RANGE = 12.0       # Aggro pickup radius (entitiesInRange precisely matches Avatar utype)
ATTACK_RANGE = 2.0       # Distance for entering melee attack
ATTACK_DROP_RANGE = ATTACK_RANGE * 1.5   # In attack state, target pulling away drops back to chase (hysteresis)
LEASH_RANGE = 30.0       # Beyond this distance from home, forced disengage and return
HOME_EPSILON = 0.5       # Home arrival tolerance
WANDER_RADIUS = 8.0      # Roaming radius around home point

MOVE_VELOCITY = 3.0       # Roaming/return speed
CHASE_VELOCITY = 5.0      # Chase speed
ATTACK_PERIOD = 2.0       # Melee attack cooldown (seconds)
DEMO_DAMAGE = 25          # Single melee damage (Avatar hp 100 -> 4 hits to down, death/respawn visible)

ACTIONS = ("idle", "wander", "chase", "attack", "return", "hold")


def dist(a, b):
    """Euclidean distance between two points (a/b are (x,y,z) triples)."""
    return math.sqrt(
        (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2
    )


def choose_wander_point(home, radius, rng):
    """Random roaming point within radius around home (XZ plane, height inherited from home). rng=random instance."""
    angle = rng.uniform(0.0, math.pi * 2.0)
    r = rng.uniform(radius * 0.3, radius)
    return (
        home[0] + math.cos(angle) * r,
        home[1],
        home[2] + math.sin(angle) * r,
    )


def _engage(target_dist):
    """See target: within attack range -> ATTACK directly, otherwise CHASE."""
    if target_dist <= ATTACK_RANGE:
        return (AI_ATTACK, "attack")
    return (AI_CHASE, "chase")


def decide(state, target_dist, dist_home, since_attack):
    """Pure decision: current state + situation -> (next state, action).

    state: AI_* constant; target_dist: distance to nearest living Avatar (None when no target);
    dist_home: distance to home; since_attack: seconds since last strike.
    action is in ACTIONS and is executed by the execution plane (Monster.think).
    """
    # Leash veto: in any state, seeing home out of bounds returns home
    if dist_home > LEASH_RANGE and state != AI_RETURN:
        return (AI_RETURN, "return")

    seen = target_dist is not None and target_dist <= AGGRO_RANGE

    if state == AI_IDLE:
        if seen:
            return _engage(target_dist)
        return (AI_WANDER, "wander")

    if state == AI_WANDER:
        if seen:
            return _engage(target_dist)
        return (AI_WANDER, "wander")

    if state == AI_CHASE:
        if target_dist is None:
            return (AI_RETURN, "return")
        if dist_home > LEASH_RANGE:
            return (AI_RETURN, "return")
        if target_dist <= ATTACK_RANGE:
            return (AI_ATTACK, "attack")
        return (AI_CHASE, "chase")

    if state == AI_ATTACK:
        if target_dist is None:
            return (AI_RETURN, "return")
        if dist_home > LEASH_RANGE:
            return (AI_RETURN, "return")
        if target_dist > ATTACK_DROP_RANGE:
            return (AI_CHASE, "chase")
        if since_attack >= ATTACK_PERIOD:
            return (AI_ATTACK, "attack")
        return (AI_ATTACK, "hold")

    if state == AI_RETURN:
        if seen:
            return _engage(target_dist)
        if dist_home <= HOME_EPSILON:
            return (AI_IDLE, "idle")
        return (AI_RETURN, "return")

    # Unknown state backstop: return to IDLE
    return (AI_IDLE, "idle")
