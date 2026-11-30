# -*- coding: utf-8 -*-
"""Skill table and pure cast rules (DEMO-GAME-039): shared by the base/cell
script faces; placed in common to avoid cross-directory imports.

Skill ids are stable ints (the client passes them to reqCastSkill /
reqLearnSkill). The damage formula rides the cultivation five-element
affinity: the skill's own element multiplies against the defender's
dominant root (controlling 1.5 / generating 1.1 / controlled 0.8 /
neutral 1.0) -- the same table the melee path (DEMO-GAME-012) uses.
"""

import cultivation

# One learned skill occupies one skillSlots entry (storage shape: a raw
# uint32 list -- the SKILL_SLOT implementedBy serializer streams it as
# len + items); the ladder caps at six occupied slots.
MAX_SKILL_SLOTS = 6

SKILL_FLAME_LANCE = 1    # active, single target, fire
SKILL_FROST_NOVAE = 2    # active, aoe, water
SKILL_STONE_GUARD = 3    # active, self buff, earth
SKILL_QI_MANTLE = 4      # passive, metal

# target: "single" hits the nearest living Monster in DEMO_SKILL_RANGE;
# "aoe" hits every living Monster in DEMO_SKILL_AOE_RADIUS; "self" is
# the damage-reduction buff; "passive" is granted at learn time.
SKILLS = {
    SKILL_FLAME_LANCE: {
        "name": "flame lance",
        "active": True,
        "target": "single",
        "mpCost": 10,
        "cooldown": 8.0,
        "power": 25,
        "element": cultivation.ROOT_FIRE,
    },
    SKILL_FROST_NOVAE: {
        "name": "frost novae",
        "active": True,
        "target": "aoe",
        "mpCost": 14,
        "cooldown": 12.0,
        "power": 18,
        "element": cultivation.ROOT_WATER,
    },
    SKILL_STONE_GUARD: {
        "name": "stone guard",
        "active": True,
        "target": "self",
        "mpCost": 8,
        "cooldown": 20.0,
        "power": 0,
        "element": cultivation.ROOT_EARTH,
    },
    SKILL_QI_MANTLE: {
        "name": "qi mantle",
        "active": False,
        "target": "passive",
        "mpCost": 0,
        "cooldown": 0.0,
        "power": 0,
        "element": cultivation.ROOT_METAL,
    },
}

# Cast reach / effect constants (cell face).
DEMO_SKILL_RANGE = 8.0          # single-target reach
DEMO_SKILL_AOE_RADIUS = 5.0     # aoe radius centered on the caster
DEMO_SKILL_BUFF_SECONDS = 15.0  # stone guard duration
DEMO_SKILL_BUFF_DIVISOR = 2     # stone guard halves incoming damage
DEMO_SKILL_PASSIVE_REDUCTION = 5  # qi mantle flat damage reduction

# onSkillEvent kind codes (cell -> base relay; flat UINT8 so the drill
# counters can switch on them).
SKILL_EV_HIT = 1
SKILL_EV_AOE = 2
SKILL_EV_BUFF = 3
SKILL_EV_DENY = 4
SKILL_EV_MANA = 5

# Drill pacing (bots acceptance drill, same shape as the container drill).
# 40 tries x 1.5 s = 60 s: the single-target leg retries until a monster
# closes inside DEMO_SKILL_RANGE (the spawn ring starts 10 units out).
DRILL_POLL_SECS = 1.5
DRILL_TRIES = 40


def get_skill(skill_id):
    """Table row or None (honest miss)."""
    return SKILLS.get(skill_id)


def skill_damage(skill, defender_root):
    """Skill damage after the five-element affinity of the skill's own
    element against the defender's dominant root (floor 1)."""
    mult = cultivation.affinity(skill["element"], defender_root)
    return max(1, int(skill["power"] * mult))


def slot_of(skill_id):
    """One learned skill = one skillSlots entry. The storage form is the
    real SKILL_SLOT implementation object (lazy import: scripts/user_type
    is on the engine sys.path but not on the pytest path) -- the engine
    set-gate runs the implementedBy isSameType, so a raw list fails the
    whole assignment with "can't set Avatar.skillSlots to list"; a raw
    dict passes the gate but the persist path calls the impl's
    getDictFromObj, which AttributeErrors and falls back to the def
    default, silently dropping the slot. Both found live
    (DEMO-GAME-039)."""
    from SKILL_SLOT_DATA import weapon_skill_slot_list_inst
    return weapon_skill_slot_list_inst.createObjFromDict(
        {"slot_list": [skill_id], "count": 1})


def _slot_items(slot):
    """Skill ids carried by one skillSlots element. The live shapes are
    the implementation object (fresh assignment and DB restore both land
    there) and its dict projection; raw list/dict stay defensively
    readable."""
    if isinstance(slot, dict):
        return list(slot.get("slot_list", []))
    if isinstance(slot, (list, tuple)):
        return list(slot)
    data = slot.asDict() if hasattr(slot, "asDict") else {}
    return list(data.get("slot_list", []))


def known_skill_ids(skill_slots):
    """Learned ids scanned out of the skillSlots array (the consumption
    face the cast gate reads)."""
    ids = []
    for slot in skill_slots:
        for item in _slot_items(slot):
            if item not in ids:
                ids.append(item)
    return ids


def is_learned(skill_slots, skill_id):
    """True when the skill already occupies a slot."""
    return skill_id in known_skill_ids(skill_slots)


def can_learn(skill_slots, skill_id):
    """(ok, reason) for learning a skill.

    reasons: unknown-skill / already-learned / slots-full."""
    skill = SKILLS.get(skill_id)
    if skill is None:
        return False, "unknown-skill"
    if is_learned(skill_slots, skill_id):
        return False, "already-learned"
    if len(skill_slots) >= MAX_SKILL_SLOTS:
        return False, "slots-full"
    return True, ""


def can_cast_base(skill_slots, skill_id):
    """(ok, reason) for the base-face half of the cast gate (DEMO-GAME-039):
    the skill must be in the table and already learned (the slot face is
    the base truth; the mana/cooldown half lives on the cell face).

    reasons: unknown-skill / not-learned."""
    if skill_id not in SKILLS:
        return False, "unknown-skill"
    if not is_learned(skill_slots, skill_id):
        return False, "not-learned"
    return True, ""
