# -*- coding: utf-8 -*-
"""Cultivation MMO demo rules (pure functions, zero KBEngine imports).

DEMO-GAME-008: rule/decision surface split from engine scripts so python3
unit tests can exercise the full rule set directly (same pattern as
monster_ai.py). Engine scripts (base/cell) only gather state and act on
these results. Keep this module importable on any Python 3 without deps.
"""

import math
import uuid

# ---- Realms (cultivation stages) ----

REALM_NAMES = ("QiRefining", "Foundation", "GoldenCore", "NascentSoul", "SpiritTransform")

# Cumulative experience required to ENTER realm i (index 0 starts at 0).
REALM_EXP = (0, 100, 300, 900, 2700)

MAX_REALM = len(REALM_NAMES) - 1

# Experience gained per practice call (reqPractice on the base side).
PRACTICE_EXP_GAIN = 20


def realm_of(experience):
    """Map cumulative experience -> (realm_index, gained_in_realm, next_need).

    next_need is the experience still required for the next breakthrough,
    or None at the final realm.
    """
    realm = 0
    for i in range(MAX_REALM, -1, -1):
        if experience >= REALM_EXP[i]:
            realm = i
            break
    if realm >= MAX_REALM:
        return (realm, experience - REALM_EXP[realm], None)
    return (realm, experience - REALM_EXP[realm], REALM_EXP[realm + 1] - experience)


def exp_to_breakthrough(experience):
    """Experience still required for the next realm (0 at final realm)."""
    next_need = realm_of(experience)[2]
    return 0 if next_need is None else next_need


# ---- Five spirit roots (wu xing) ----

ROOT_NONE = 0
ROOT_METAL = 1
ROOT_WOOD = 2
ROOT_WATER = 3
ROOT_FIRE = 4
ROOT_EARTH = 5

ROOT_NAMES = {
    ROOT_NONE: "none",
    ROOT_METAL: "metal",
    ROOT_WOOD: "wood",
    ROOT_WATER: "water",
    ROOT_FIRE: "fire",
    ROOT_EARTH: "earth",
}

# Dict keys in ROOT_KEYS[i] correspond to root index i + 1.
ROOT_KEYS = ("metal", "wood", "water", "fire", "earth")

# Generating cycle (xiang sheng): metal->water->wood->fire->earth->metal.
GENERATES = {ROOT_METAL: ROOT_WATER, ROOT_WATER: ROOT_WOOD, ROOT_WOOD: ROOT_FIRE,
             ROOT_FIRE: ROOT_EARTH, ROOT_EARTH: ROOT_METAL}
# Overcoming cycle (xiang ke): metal->wood->earth->water->fire->metal.
OVERCOMES = {ROOT_METAL: ROOT_WOOD, ROOT_WOOD: ROOT_EARTH, ROOT_EARTH: ROOT_WATER,
             ROOT_WATER: ROOT_FIRE, ROOT_FIRE: ROOT_METAL}

# Damage multipliers applied on the cell attack path (DEMO-GAME-012).
AFFINITY_OVERCOME = 1.5    # attacker's root overcomes the defender's
AFFINITY_GENERATE = 1.1    # attacker's root generates the defender's
AFFINITY_OVERCOME_BY = 0.8  # attacker's root is overcome by the defender's
AFFINITY_NEUTRAL = 1.0


def affinity(attacker_root, defender_root):
    """Damage multiplier of attacker root vs defender root (pure wu xing)."""
    if attacker_root == ROOT_NONE or defender_root == ROOT_NONE:
        return AFFINITY_NEUTRAL
    if OVERCOMES.get(attacker_root) == defender_root:
        return AFFINITY_OVERCOME
    if OVERCOMES.get(defender_root) == attacker_root:
        return AFFINITY_OVERCOME_BY
    if GENERATES.get(attacker_root) == defender_root:
        return AFFINITY_GENERATE
    return AFFINITY_NEUTRAL


def roll_spirit_roots(rng):
    """Roll five spirit-root values (ints) summing to 100, dominant 40-60.

    rng is a random.Random-like object (randrange). Returns a dict keyed by
    ROOT_KEYS so engine scripts can store it straight into a FIXED_DICT
    property. The dominant root is picked uniformly; its share is 40-60 and
    the remainder is spread over the other four roots.
    """
    dominant = rng.randrange(0, 5)
    dominant_share = 40 + rng.randrange(0, 21)
    rest = 100 - dominant_share
    values = [0, 0, 0, 0, 0]
    values[dominant] = dominant_share
    # Spread the remainder round-robin from a random starting offset so the
    # split is not always front-loaded.
    order = [(dominant + 1 + k) % 5 for k in range(4)]
    base = rest // 4
    leftover = rest - base * 4
    for k, idx in enumerate(order):
        values[idx] = base + (1 if k < leftover else 0)
    return {ROOT_KEYS[i]: values[i] for i in range(5)}


def dominant_root(roots):
    """Dominant root index from a roots dict (ties resolve to lower index)."""
    best_key, best_value = None, -1
    for key in ROOT_KEYS:
        value = roots.get(key, 0)
        if value > best_value:
            best_key, best_value = key, value
    return ROOT_KEYS.index(best_key) + 1 if best_key is not None else ROOT_NONE


def creation_props(name, rng):
    """Avatar creation props for Account.reqCreateAvatar (DEMO-GAME-009).

    The engine applies each key of the props dict to the matching entity
    property, so "spiritRoots" here lands straight on the SPIRIT_ROOTS
    FIXED_DICT property declared in Avatar.def.
    """
    return {"name": name, "spiritRoots": roll_spirit_roots(rng)}


# ---- Item stacking ----

STACK_MAX = 99


def _new_item_uuid(uuid_factory=None):
    value = int(uuid_factory()) if uuid_factory is not None else uuid.uuid4().int & 0xFFFFFFFFFFFFFFFF
    return value or 1


def make_item_info(item_id, count, uuid_factory=None):
    """Build an engine-compatible ITEM_INFO record with its required uuid."""
    return {
        "uuid": _new_item_uuid(uuid_factory),
        "itemId": int(item_id),
        "count": int(count),
    }


def normalize_item_info(slot, uuid_factory=None):
    copied = dict(slot)
    try:
        item_uuid = int(copied.get("uuid", 0))
    except (TypeError, ValueError):
        item_uuid = 0
    if item_uuid <= 0:
        copied["uuid"] = _new_item_uuid(uuid_factory)
    return copied


def merge_stack(stacks, item_id, count, capacity, uuid_factory=None):
    """Merge count of item_id into a stack list; returns (stacks, added).

    stacks is a list of ITEM_INFO FIXED_DICTs (uuid, itemId, count).
    Existing same-id stacks fill to STACK_MAX first, then a new slot opens
    if capacity allows. Overflow beyond capacity/STACK_MAX is dropped and
    reported through `added`.
    """
    added = 0
    result = [normalize_item_info(s, uuid_factory) for s in stacks]
    for slot in result:
        if added >= count:
            break
        if slot.get("itemId") == item_id and slot.get("count", 0) < STACK_MAX:
            take = min(count - added, STACK_MAX - slot["count"])
            slot["count"] += take
            added += take
    while added < count and len(result) < capacity:
        take = min(count - added, STACK_MAX)
        result.append(make_item_info(item_id, take, uuid_factory))
        added += take
    return (result, added)


def take_stacks(stacks, item_id, count, uuid_factory=None):
    """Remove up to count of item_id from a stack list; returns (stacks,
    removed).

    The inverse of merge_stack (DEMO-GAME-038 container store channel):
    fills from the first matching stack onward, empty stacks disappear,
    later slots are kept as-is once the ask is covered."""
    removed = 0
    result = []
    for raw_slot in stacks:
        slot = normalize_item_info(raw_slot, uuid_factory)
        have = slot.get("itemId")
        if have == item_id and removed < count:
            take = min(count - removed, slot.get("count", 0))
            left = slot.get("count", 0) - take
            removed += take
            if left > 0:
                remaining = dict(slot)
                remaining["count"] = left
                result.append(remaining)
        else:
            result.append(dict(slot))
    return (result, removed)


# ---- Equip rules ----

EQUIP_SLOTS = ("weapon", "armor", "accessory")


def can_equip(slot, item_slot, realm, realm_req):
    """Equip gate: slot match + realm requirement. Returns (ok, reason)."""
    if item_slot not in EQUIP_SLOTS:
        return (False, "unknown-item-slot")
    if slot != item_slot:
        return (False, "slot-mismatch")
    if realm < realm_req:
        return (False, "realm-too-low")
    return (True, "")


# ---- Talisman ----

def consume_talisman(charges):
    """Use one charge; returns (remaining, destroyed)."""
    remaining = max(0, charges - 1)
    return (remaining, remaining == 0)


# ---- Formations ----

# type -> (radius, effect param): heal per tick for "gather",
# movement slow factor for "bind".
FORMATION_TYPES = {
    "gather": (8.0, 5),
    "bind": (10.0, 0.5),
}

FORMATION_DURATION = 30.0


def formation_expired(elapsed, duration=None):
    """True once the formation lifetime is spent (None duration = default)."""
    return elapsed >= (FORMATION_DURATION if duration is None else duration)


# ---- Pet follow ----

PET_FOLLOW_DIST = 4.0


def pet_follow_point(owner_pos, pet_pos):
    """Return the owner position tuple when the pet should catch up, else None.

    Positions are (x, y, z) tuples. Keeps the pet from jittering once inside
    the follow radius.
    """
    dist = math.sqrt(sum((a - b) ** 2 for a, b in zip(owner_pos, pet_pos)))
    if dist > PET_FOLLOW_DIST:
        return tuple(owner_pos)
    return None


# ---- Races (DEMO-GAME-069) ----

RACE_HUMAN = 1  # ren zu
RACE_YAO = 2    # yao zu
RACES = (RACE_HUMAN, RACE_YAO)


def normalize_race(race):
    """Clamp to an open race; anything but yao falls back to human."""
    return RACE_YAO if race == RACE_YAO else RACE_HUMAN


def remove_stack(stacks, item_id, count):
    """Remove count of item_id from a stack list; returns (stacks, removed).

    Mirror of merge_stack for outgoing flows (depot deposit, mailing
    attachments, trade offers). Empty stacks are dropped; `removed` reports
    how much was actually available (caller decides refund semantics).
    """
    removed = 0
    result = []
    for slot in stacks:
        cur_id = slot.get("itemId")
        cur_count = slot.get("count", 0)
        if cur_id != item_id or removed >= count:
            result.append(dict(slot))
            continue
        take = min(count - removed, cur_count)
        left = cur_count - take
        removed += take
        if left > 0:
            result.append({"itemId": cur_id, "count": left})
    return (result, removed)


# ---- Equipment synthesis (DEMO-GAME-015/048) ----

# ATTRS field order: maxHp, attack, defense, qi.
ATTR_TYPE_MAXHP = 0
ATTR_TYPE_ATTACK = 1
ATTR_TYPE_DEFENSE = 2
ATTR_TYPE_QI = 3

# itemId -> catalog entry (forge table; names resolve client-side).
EQUIP_CATALOG = {
    101: {"slot": "weapon", "realmReq": 0,
          "bonus": {"maxHp": 0, "attack": 10, "defense": 0, "qi": 0}},
    102: {"slot": "armor", "realmReq": 0,
          "bonus": {"maxHp": 50, "attack": 0, "defense": 5, "qi": 0}},
    103: {"slot": "accessory", "realmReq": 2,
          "bonus": {"maxHp": 20, "attack": 3, "defense": 2, "qi": 10}},
}

# Per strengthen level additive step (015).
STRENGTHEN_STEP = {"maxHp": 20, "attack": 5, "defense": 3, "qi": 2}

# Gem socket cap per equipment (048).
GEM_SLOTS = 3

# itemId -> gem entry (socket table; one bag unit per socket).
GEM_CATALOG = {
    50: {"level": 1, "attrType": ATTR_TYPE_ATTACK, "attrValue": 8},
    51: {"level": 1, "attrType": ATTR_TYPE_MAXHP, "attrValue": 40},
    52: {"level": 2, "attrType": ATTR_TYPE_DEFENSE, "attrValue": 6},
}


def empty_bonus():
    # Zero ATTRS dict (shape of the FIXED_DICT property).
    return {"maxHp": 0, "attack": 0, "defense": 0, "qi": 0}


def add_bonus(base, extra):
    # ATTRS + ATTRS (pure, returns a new dict).
    keys = ("maxHp", "attack", "defense", "qi")
    return {key: base.get(key, 0) + extra.get(key, 0) for key in keys}


def strengthen_bonus(strengthen):
    # ATTRS delta for a strengthen level (linear per STRENGTHEN_STEP).
    return {key: STRENGTHEN_STEP[key] * strengthen
            for key in ("maxHp", "attack", "defense", "qi")}


def gem_bonus(gems):
    # Sum GEM_INFO attrValue into ATTRS by attrType (048).
    keys = ("maxHp", "attack", "defense", "qi")
    total = empty_bonus()
    for gem in gems:
        idx = gem.get("attrType", ATTR_TYPE_MAXHP)
        if 0 <= idx < len(keys):
            total[keys[idx]] += gem.get("attrValue", 0)
    return total


def synthesize_bonus(base_bonus, strengthen, gems=()):
    # Final ATTRS = catalog bonus + strengthen step + gem sum (015/048).
    return add_bonus(add_bonus(dict(base_bonus), strengthen_bonus(strengthen)),
                     gem_bonus(gems))


# ---- Strengthen attempt economics (DEMO-GAME-058) ----

# Gold per attempt scales with the level being attempted (level+1 steps).
STRENGTHEN_GOLD_BASE = 200

# Success rate floor: the roll never gets hopeless at demo scale.
STRENGTHEN_RATE_FLOOR = 40


def strengthen_cost(current_level):
    # Gold charged per attempt, before the roll (0 stays consumed on fail).
    return STRENGTHEN_GOLD_BASE * (current_level + 1)


def strengthen_success_rate(current_level):
    # Percent chance at a given level; decays toward the floor.
    rate = 90 - 10 * current_level
    return rate if rate > STRENGTHEN_RATE_FLOOR else STRENGTHEN_RATE_FLOOR


def strengthen_roll(current_level, roll):
    # Pure predicate for one attempt: roll in [0, 100), rate from
    # strengthen_success_rate. Drills pin outcomes by feeding the roll.
    return roll < strengthen_success_rate(current_level)


# ---- Cultivation paths (DEMO-GAME-055) ----

# Path ids as declared on the Cultivation.def path property comment:
# 0 = none chosen yet, then the five paths a cultivator may commit to.
PATH_NONE = 0
PATH_SWORD = 1
PATH_BODY = 2
PATH_DEMONIC = 3
PATH_FORMATION = 4
PATH_BEAST = 5

# Display names for evidence lines and deny reasons (client UI labels
# live in DemoConsts; this table is the server-side truth).
PATH_NAMES = {
    PATH_SWORD: "sword",
    PATH_BODY: "body",
    PATH_DEMONIC: "demonic",
    PATH_FORMATION: "formation",
    PATH_BEAST: "beast",
}

# ATTRS-facing trait flat parts (added once at path choice, scaled by
# nothing): sword=sword-skill attack edge, body=flesh hp/defense,
# demonic=qi edge, formation=defensive formation footing, beast=vitality
# shared with the beast companion.
PATH_ATTR_FLAT = {
    PATH_SWORD: {"maxHp": 0, "attack": 30, "defense": 0, "qi": 0},
    PATH_BODY: {"maxHp": 200, "attack": 0, "defense": 20, "qi": 0},
    PATH_DEMONIC: {"maxHp": 0, "attack": 10, "defense": 0, "qi": 50},
    PATH_FORMATION: {"maxHp": 50, "attack": 0, "defense": 10, "qi": 20},
    PATH_BEAST: {"maxHp": 100, "attack": 5, "defense": 5, "qi": 0},
}

# Non-ATTRS trait face, consumed by each path's own main face (combat
# and system integration stays with those batches). Percent integers.
PATH_TRAIT_PCT = {
    PATH_SWORD: {"skillDamage": 15},
    PATH_BODY: {},
    PATH_DEMONIC: {"lifesteal": 10},
    PATH_FORMATION: {"formationEfficiency": 20},
    PATH_BEAST: {"petBonus": 20},
}

# Flesh tempering: ATTRS per body level. The body path doubles the
# tempering contribution (its core mechanic per the todo row).
TEMPER_HP_PER_LEVEL = 30
TEMPER_DEF_PER_LEVEL = 10


def path_valid(path):
    # Only the five declared paths are choosable (0 is the unchosen slot).
    return path in PATH_NAMES


def choose_path_ok(current_path, new_path):
    # First choice locks: the demo batch rule (re-choosing is a deny).
    return current_path == PATH_NONE and path_valid(new_path)


def temper_cost(body_level):
    # Gold charged per temper attempt, before the roll (058 shape).
    return 100 * (body_level + 1)


def temper_success_rate(body_level):
    # Percent chance at a given tempering stage; floor keeps it hopeful.
    rate = 90 - 10 * body_level
    return rate if rate > 40 else 40


def temper_roll(body_level, roll):
    # Pure predicate: roll in [0, 100); drills pin outcomes by the roll.
    return roll < temper_success_rate(body_level)


def temper_bonus(body_level, path):
    # ATTRS contributed by the flesh-tempering stage alone (no flat
    # part); body cultivators draw double from tempering.
    scale = 2 if path == PATH_BODY else 1
    level = body_level if body_level > 0 else 0
    return {"maxHp": TEMPER_HP_PER_LEVEL * level * scale,
            "attack": 0,
            "defense": TEMPER_DEF_PER_LEVEL * level * scale,
            "qi": 0}


def path_attr_bonus(path, body_level):
    # ATTRS contribution of the whole path face (flat trait + tempering
    # stage); unchosen path contributes the zero dict.
    if not path_valid(path):
        return empty_bonus()
    return add_bonus(dict(PATH_ATTR_FLAT[path]), temper_bonus(body_level, path))


# ---- Reincarnation / samsara (DEMO-GAME-056) ----

# Settlement shape: the run counter itself lives on the def property
# (Persistent); the pool pays the samsara toll, the realm is recomputed
# from the shrunk pool, and the cultivator gets a fresh flesh body
# (tempering stage back to zero). The chosen path survives -- the dao
# heart is not flesh.
REINCARNATE_EXP_TOLL = 2
REINCARNATE_BODY_LEVEL = 0


def reincarnate_experience(experience):
    # Experience surviving rebirth: half, floored (integer pool).
    return experience // REINCARNATE_EXP_TOLL


def reincarnate_settlement(experience):
    # (experience, realm) after rebirth: apply the toll, then recompute
    # the realm from the shrunk pool with the shared realm rules. A pool
    # sitting just above a threshold drops realms across rebirth.
    new_exp = reincarnate_experience(experience)
    return new_exp, realm_of(new_exp)[0]


# ---- Title milestones (DEMO-GAME-051) ----

# realm -> title granted on first reaching it (server-side grant table;
# display names live client-side in DemoConsts.DEMO_TITLE_NAMES).
TITLE_REALM_MILESTONES = {
    1: 1,
    3: 2,
    5: 3,
}


def title_for_realm(realm):
    # Highest title unlocked at this realm (0 = none new).
    best = 0
    for realmReq, titleId in TITLE_REALM_MILESTONES.items():
        if realm >= realmReq and titleId > best:
            best = titleId
    return best


# Acceptance drill cadence for the equip/title stage machines
# (DEMO-GAME-073/051): base timers poll on this beat and give up after
# this many tries (same contract as the other drill families).
DRILL_POLL_SECS = 2.0
DRILL_TRIES = 15


# ---- Sect ranks / permissions / departments (DEMO-GAME-033) ----

RANK_LEADER = 0     # zong zhu (sect master)
RANK_ELDER = 1      # zhang lao (elder)
RANK_INNER = 2      # nei men (inner disciple)
RANK_OUTER = 3      # wai men (outer disciple)
RANK_PROBATION = 4  # ji ming (probationary/name-only member)
RANK_NAMES = {
    RANK_LEADER: "leader",
    RANK_ELDER: "elder",
    RANK_INNER: "inner",
    RANK_OUTER: "outer",
    RANK_PROBATION: "probation",
}

DEPT_NONE = 0
DEPT_COMBAT = 1     # zhan dou tang (combat hall)
DEPT_PILL = 2       # dan yao tang (pill hall)
DEPT_QUEST = 3      # ren wu tang (quest hall)
DEPT_NAMES = {
    DEPT_COMBAT: "combat",
    DEPT_PILL: "pill",
    DEPT_QUEST: "quest",
}

# Permissions judged by rank (033 permission matrix). The leader seat is
# reached by leader transfer only (reqLeaveSect), never by promote.
PERM_INVITE = "invite"
PERM_KICK = "kick"
PERM_PROMOTE = "promote"
PERM_ASSIGN_QUEST = "assign-quest"
PERM_OPEN_MAP = "open-map"

PERMISSIONS = {
    RANK_LEADER: frozenset((PERM_INVITE, PERM_KICK, PERM_PROMOTE,
                            PERM_ASSIGN_QUEST, PERM_OPEN_MAP)),
    RANK_ELDER: frozenset((PERM_INVITE, PERM_KICK,
                           PERM_ASSIGN_QUEST, PERM_OPEN_MAP)),
    RANK_INNER: frozenset((PERM_INVITE, PERM_OPEN_MAP)),
    RANK_OUTER: frozenset((PERM_OPEN_MAP,)),
    RANK_PROBATION: frozenset(),
}


def normalize_rank(rank):
    """Clamp an unknown rank value onto the ladder (bottom is safest)."""
    return rank if rank in RANK_NAMES else RANK_PROBATION


def normalize_dept(dept):
    """Clamp an unknown dept value to DEPT_NONE."""
    return dept if dept in DEPT_NAMES else DEPT_NONE


def sect_has_permission(rank, perm):
    """Permission-matrix lookup (the single guard used by every Sect action)."""
    return perm in PERMISSIONS.get(normalize_rank(rank), frozenset())


def sect_promote_target(target_rank):
    """Rank after a promote, or None when blocked.

    One step up the ladder; elder is the promote ceiling because the leader
    seat transfers only via reqLeaveSect.
    """
    target_rank = normalize_rank(target_rank)
    if target_rank <= RANK_ELDER:
        return None
    return target_rank - 1


def sect_demote_target(target_rank):
    """Rank after a demote, or None when blocked (probation is the floor)."""
    target_rank = normalize_rank(target_rank)
    if target_rank >= RANK_PROBATION:
        return None
    return target_rank + 1


def sect_can_kick(actor_rank, target_rank):
    """Kick gate: perm + strictly-lower target (elders stop at their own rank)."""
    if not sect_has_permission(actor_rank, PERM_KICK):
        return (False, "denied")
    if normalize_rank(target_rank) <= normalize_rank(actor_rank):
        return (False, "rank-too-high")
    return (True, "")


def sect_can_assign_dept(actor_rank, target_rank):
    """Dept-assignment gate: same shape as the kick gate (elder+ onto lower)."""
    if not sect_has_permission(actor_rank, PERM_ASSIGN_QUEST):
        return (False, "denied")
    if normalize_rank(target_rank) <= normalize_rank(actor_rank):
        return (False, "rank-too-high")
    return (True, "")


def sect_is_dept_leader(member):
    """Hall-leader check: dept heads are elders holding the dept (tang zhu =
    elder concurrently, 033 ruling). Members dict is a MEMBER_INFO shape."""
    return (member.get("rank") == RANK_ELDER
            and member.get("dept", DEPT_NONE) != DEPT_NONE)


# ---- Body seizing (DEMO-GAME-057) ----

# Gate shape: a seizing soul overpowers a living body within arm's
# reach. The realm rule is "not lower" (equal realms may seize) -- the
# strict variant deadlocks peer bodies of equal cultivation. Only live
# bodies are targets: since the samsara flow (056) destroys the cell at
# death, the dead have no cell face to reach at all.
SEIZE_RANGE = 5.0
# The drill challengers spawn spread across the space; the auto-pick
# scan may see a body beyond arm's reach, in which case the challenger
# closes on foot (engine moveToPoint, the Pet/Monster AI path) and
# re-requests on the next beat. The seizure itself still only fires
# from within SEIZE_RANGE.
SEIZE_APPROACH_SCAN = 50.0
SEIZE_APPROACH_VELOCITY = 4.0


def seize_allowed(attacker_realm, victim_realm):
    # Realm gate: the attacker's cultivation must not be below the
    # victim's (equal allowed).
    return attacker_realm >= victim_realm
