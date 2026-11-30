# -*- coding: utf-8 -*-
"""Pure skill-table rules (DEMO-GAME-039). These pins lock the demo skill
table shape, the five-element damage formula, the slot consumption face
and the cast/learn gates -- the engine faces consume exactly these."""

import os
import sys

sys.path.insert(0, os.path.join(
    os.path.dirname(__file__), "..", "..", "templates", "assets", "scripts", "common"))
# slot_of lazily imports the SKILL_SLOT implementedBy module; the engine
# puts scripts/user_type on sys.path, the pytest lane does it explicitly
# and stubs the KBDebug log names SKILL_SLOT_DATA imports at module load.
sys.path.insert(0, os.path.join(
    os.path.dirname(__file__), "..", "..", "templates", "assets", "scripts", "user_type"))

import types  # noqa: E402

_kbdebug = types.ModuleType("KBEDebug")
for _name in ("DEBUG_MSG", "INFO_MSG", "WARNING_MSG", "ERROR_MSG"):
    setattr(_kbdebug, _name, lambda *args, **kwargs: None)
sys.modules.setdefault("KBEngine", types.ModuleType("KBEngine"))
sys.modules.setdefault("KBEDebug", _kbdebug)

import cultivation  # noqa: E402
import skills  # noqa: E402
import SKILL_SLOT_DATA  # noqa: E402


def test_table_has_four_skills_with_distinct_targets():
    assert sorted(skills.SKILLS.keys()) == [1, 2, 3, 4]
    targets = sorted(s["target"] for s in skills.SKILLS.values())
    assert targets == ["aoe", "passive", "self", "single"]


def test_active_flags_match_target_kinds():
    for skill_id, skill in skills.SKILLS.items():
        assert skill["active"] == (skill["target"] != "passive")
        assert isinstance(skill_id, int)


def test_flame_lance_profile():
    s = skills.get_skill(skills.SKILL_FLAME_LANCE)
    assert s["name"] == "flame lance"
    assert s["mpCost"] == 10
    assert s["cooldown"] == 8.0
    assert s["power"] == 25
    assert s["element"] == cultivation.ROOT_FIRE


def test_frost_novae_profile():
    s = skills.get_skill(skills.SKILL_FROST_NOVAE)
    assert s["target"] == "aoe"
    assert s["mpCost"] == 14
    assert s["cooldown"] == 12.0
    assert s["element"] == cultivation.ROOT_WATER


def test_stone_guard_profile():
    s = skills.get_skill(skills.SKILL_STONE_GUARD)
    assert s["target"] == "self"
    assert s["mpCost"] == 8
    assert s["element"] == cultivation.ROOT_EARTH


def test_qi_mantle_is_passive():
    s = skills.get_skill(skills.SKILL_QI_MANTLE)
    assert s["active"] is False
    assert s["mpCost"] == 0
    assert s["element"] == cultivation.ROOT_METAL


def test_get_skill_honest_miss():
    assert skills.get_skill(0) is None
    assert skills.get_skill(99) is None


def test_damage_fire_vs_all_roots():
    """flame lance (fire, 25): overcome metal 1.5 -> 37; controlled by
    water 0.8 -> 20; generates earth 1.1 -> 27; neutral none/wood -> 25."""
    s = skills.SKILLS[skills.SKILL_FLAME_LANCE]
    assert skills.skill_damage(s, cultivation.ROOT_NONE) == 25
    assert skills.skill_damage(s, cultivation.ROOT_METAL) == 37
    assert skills.skill_damage(s, cultivation.ROOT_WATER) == 20
    assert skills.skill_damage(s, cultivation.ROOT_EARTH) == 27
    assert skills.skill_damage(s, cultivation.ROOT_WOOD) == 25


def test_damage_water_vs_fire_controlled():
    """frost novae (water, 18): water overcomes fire -> 27; fire
    overcomes water the other way -> 14 (0.8x)."""
    s = skills.SKILLS[skills.SKILL_FROST_NOVAE]
    assert skills.skill_damage(s, cultivation.ROOT_FIRE) == 27
    assert skills.skill_damage(s, cultivation.ROOT_WATER) == 18


def test_damage_floor_is_one():
    s = {"power": 1, "element": cultivation.ROOT_NONE}
    assert skills.skill_damage(s, cultivation.ROOT_NONE) == 1


def test_slot_of_is_real_impl_object():
    """The live storage form is the SKILL_SLOT implementation object: a
    raw list fails the engine set-gate ("can't set Avatar.skillSlots to
    list"), a raw dict passes the gate but persists the def default
    (getDictFromObj AttributeErrors on it)."""
    slot = skills.slot_of(3)
    assert isinstance(slot, SKILL_SLOT_DATA.weapon_skill_slot_list)
    assert slot.asDict() == {"slot_list": [3], "count": 1}
    # each call yields a fresh instance (no shared-state aliasing)
    assert skills.slot_of(1) is not slot


def test_known_skill_ids_all_storage_shapes():
    """The impl object (fresh assignment AND DB restore both land there)
    is the live shape; dict/list/tuple stay defensively readable."""
    slots = [
        skills.slot_of(1),
        {"slot_list": [2], "count": 1},
        [3],
        (4,),
    ]
    assert skills.known_skill_ids(slots) == [1, 2, 3, 4]


def test_is_learned():
    assert skills.is_learned([[1]], 1) is True
    assert skills.is_learned([[1]], 2) is False
    assert skills.is_learned([], 1) is False


def test_can_learn_gates():
    ok, reason = skills.can_learn([], skills.SKILL_FLAME_LANCE)
    assert (ok, reason) == (True, "")
    ok, reason = skills.can_learn([[1]], skills.SKILL_FLAME_LANCE)
    assert (ok, reason) == (False, "already-learned")
    ok, reason = skills.can_learn([], 99)
    assert (ok, reason) == (False, "unknown-skill")


def test_can_learn_slots_full():
    # fill with out-of-table ids so only the capacity gate fires
    full = [[100 + i] for i in range(skills.MAX_SKILL_SLOTS)]
    ok, reason = skills.can_learn(full, skills.SKILL_FLAME_LANCE)
    assert (ok, reason) == (False, "slots-full")
    assert skills.MAX_SKILL_SLOTS == 6


def test_can_cast_base_gates():
    ok, reason = skills.can_cast_base([[1]], skills.SKILL_FLAME_LANCE)
    assert (ok, reason) == (True, "")
    ok, reason = skills.can_cast_base([], skills.SKILL_FLAME_LANCE)
    assert (ok, reason) == (False, "not-learned")
    ok, reason = skills.can_cast_base([[1]], 99)
    assert (ok, reason) == (False, "unknown-skill")
    # a learned passive passes the base gate; the cell face denies it
    ok, _ = skills.can_cast_base([[4]], skills.SKILL_QI_MANTLE)
    assert ok is True


def test_event_kind_codes_unique():
    kinds = [skills.SKILL_EV_HIT, skills.SKILL_EV_AOE, skills.SKILL_EV_BUFF,
             skills.SKILL_EV_DENY, skills.SKILL_EV_MANA]
    assert sorted(kinds) == [1, 2, 3, 4, 5]


def test_effect_constants_positive():
    assert skills.DEMO_SKILL_RANGE == 8.0
    assert skills.DEMO_SKILL_AOE_RADIUS == 5.0
    assert skills.DEMO_SKILL_BUFF_SECONDS == 15.0
    assert skills.DEMO_SKILL_BUFF_DIVISOR == 2
    assert skills.DEMO_SKILL_PASSIVE_REDUCTION == 5
    assert skills.DRILL_POLL_SECS == 1.5
    assert skills.DRILL_TRIES == 40
