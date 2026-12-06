# -*- coding: utf-8 -*-
"""Pure-rule pins for the cultivation path face (DEMO-GAME-055).

Runs against templates/assets/scripts/common/cultivation.py via the same
sys.path shape as test_mall_rules. Covers the path table shape, the
first-choice-locks rule, the tempering economics (cost/rate/roll), the
tempering bonus with the body-path double and the combined ATTRS
contribution.
"""
import os
import sys

sys.path.insert(0, os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", "..",
    "templates", "assets", "scripts", "common"))

import cultivation  # noqa: E402


def test_path_table_shape():
    assert cultivation.PATH_NAMES == {
        1: "sword", 2: "body", 3: "demonic", 4: "formation", 5: "beast"}
    for path in cultivation.PATH_NAMES:
        flat = cultivation.PATH_ATTR_FLAT[path]
        assert set(flat) == {"maxHp", "attack", "defense", "qi"}
        assert sum(flat.values()) > 0


def test_choose_path_first_locks():
    assert cultivation.choose_path_ok(0, cultivation.PATH_SWORD)
    assert not cultivation.choose_path_ok(cultivation.PATH_SWORD,
                                          cultivation.PATH_BODY)
    # 0 is the unchosen slot, not a choosable path; 6 is undeclared.
    assert not cultivation.choose_path_ok(0, 0)
    assert not cultivation.choose_path_ok(0, 6)
    assert not cultivation.path_valid(0)
    assert cultivation.path_valid(5)


def test_temper_economics_matches_strengthen_shape():
    assert cultivation.temper_cost(0) == 100
    assert cultivation.temper_cost(2) == 300
    assert cultivation.temper_success_rate(0) == 90
    assert cultivation.temper_success_rate(5) == 40
    assert cultivation.temper_success_rate(6) == 40
    # Pinned rolls: 0 always succeeds, 99 succeeds only above rate 99.
    assert cultivation.temper_roll(0, 0)
    assert cultivation.temper_roll(0, 89)
    assert not cultivation.temper_roll(0, 90)
    assert not cultivation.temper_roll(0, 99)


def test_temper_bonus_body_path_doubles():
    plain = cultivation.temper_bonus(3, cultivation.PATH_SWORD)
    body = cultivation.temper_bonus(3, cultivation.PATH_BODY)
    assert plain == {"maxHp": 90, "attack": 0, "defense": 30, "qi": 0}
    assert body == {"maxHp": 180, "attack": 0, "defense": 60, "qi": 0}
    assert cultivation.temper_bonus(0, cultivation.PATH_BODY) == \
        cultivation.empty_bonus()


def test_path_attr_bonus_combines_flat_and_temper():
    none = cultivation.path_attr_bonus(0, 5)
    assert none == cultivation.empty_bonus()
    sword = cultivation.path_attr_bonus(cultivation.PATH_SWORD, 1)
    # Tempering contributes to every path; only body draws double.
    assert sword == {"maxHp": 30, "attack": 30, "defense": 10, "qi": 0}
    body = cultivation.path_attr_bonus(cultivation.PATH_BODY, 2)
    assert body == {"maxHp": 320, "attack": 0, "defense": 60, "qi": 0}


def test_trait_pct_face_is_per_path():
    assert cultivation.PATH_TRAIT_PCT[cultivation.PATH_DEMONIC] == \
        {"lifesteal": 10}
    assert cultivation.PATH_TRAIT_PCT[cultivation.PATH_FORMATION] == \
        {"formationEfficiency": 20}
    assert cultivation.PATH_TRAIT_PCT[cultivation.PATH_BEAST] == \
        {"petBonus": 20}
    assert cultivation.PATH_TRAIT_PCT[cultivation.PATH_SWORD] == \
        {"skillDamage": 15}
    assert cultivation.PATH_TRAIT_PCT[cultivation.PATH_BODY] == {}


def test_reincarnation_toll_and_realm_recompute():
    assert cultivation.reincarnate_experience(0) == 0
    assert cultivation.reincarnate_experience(101) == 50
    # A pool just above a threshold drops realms across rebirth:
    # 900 enters NascentSoul, the halved pool 450 sits in GoldenCore.
    assert cultivation.realm_of(900)[0] == 3
    exp, realm = cultivation.reincarnate_settlement(900)
    assert exp == 450
    assert realm == 2
    assert realm == cultivation.realm_of(exp)[0]


def test_reincarnation_constants_shape():
    # Fresh flesh body: the tempering stage restarts at zero while the
    # chosen path survives (the dao heart is not flesh).
    assert cultivation.REINCARNATE_BODY_LEVEL == 0
    assert cultivation.REINCARNATE_EXP_TOLL == 2


def test_seize_gate_shape():
    # Body seizing (DEMO-GAME-057): the realm rule is "not lower"
    # (equal realms may seize -- the strict variant deadlocks peer
    # bodies of equal cultivation).
    assert cultivation.seize_allowed(1, 0) is True
    assert cultivation.seize_allowed(2, 2) is True
    assert cultivation.seize_allowed(3, 1) is True
    assert cultivation.seize_allowed(1, 2) is False
    assert cultivation.seize_allowed(0, 0) is True


def test_seize_approach_constants():
    assert isinstance(cultivation.SEIZE_APPROACH_SCAN, float)
    assert cultivation.SEIZE_APPROACH_SCAN > cultivation.SEIZE_RANGE
    assert isinstance(cultivation.SEIZE_APPROACH_VELOCITY, float)
    assert cultivation.SEIZE_APPROACH_VELOCITY > 0.0


def test_death_settlement_max_hp():
    # Boot-6 ruling: the fresh cell inherits hp from the base mirror
    # through cellData, so the death settlement must restore full
    # health on the base face or every respawned body is born at hp 0
    # (alive but unkillable, invisible to living-target scans). The
    # constant pins Combat.def hp <Default>.
    import DemoConsts
    assert DemoConsts.DEMO_MAX_HP == 100


def test_seize_range_constant():
    # Arm's reach on the cell faces; a float so the position distance
    # idiom compares without a cast.
    assert isinstance(cultivation.SEIZE_RANGE, float)
    assert cultivation.SEIZE_RANGE > 0
