"""Cultivation demo rule core tests (DEMO-GAME-008). No external dependencies."""
import importlib.util
import random
from pathlib import Path
import sys
sys.dont_write_bytecode = True
import unittest

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location('kode_cultivation', str(ROOT / 'templates/assets/scripts/common/cultivation.py'))
XX = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(XX)


class RealmTests(unittest.TestCase):
    def test_realm_progression_table(self):
        self.assertEqual(XX.realm_of(0), (0, 0, 100))
        self.assertEqual(XX.realm_of(99), (0, 99, 1))
        self.assertEqual(XX.realm_of(100), (1, 0, 200))
        self.assertEqual(XX.realm_of(300), (2, 0, 600))
        self.assertEqual(XX.realm_of(900), (3, 0, 1800))
        self.assertEqual(XX.realm_of(5000), (4, 2300, None))
        self.assertEqual(XX.exp_to_breakthrough(0), 100)
        self.assertEqual(XX.exp_to_breakthrough(5000), 0)

    def test_realm_names_aligned_with_table(self):
        self.assertEqual(len(XX.REALM_NAMES), len(XX.REALM_EXP))

    def test_practice_gain_constant(self):
        # DEMO-GAME-011: reqPractice adds this much experience per call.
        # Pinned so a silent rebalance is noticed; with 20/step, five calls
        # (exp=100) enter realm 1, four calls (exp=80) still fall short.
        self.assertEqual(XX.PRACTICE_EXP_GAIN, 20)
        self.assertEqual(XX.realm_of(XX.PRACTICE_EXP_GAIN * 5)[0], 1)
        self.assertGreater(XX.exp_to_breakthrough(XX.PRACTICE_EXP_GAIN * 4), 0)


class AffinityTests(unittest.TestCase):
    def test_wuxing_cycles(self):
        # generating: metal->water->wood->fire->earth->metal
        self.assertEqual(XX.GENERATES[XX.ROOT_METAL], XX.ROOT_WATER)
        self.assertEqual(XX.GENERATES[XX.ROOT_WATER], XX.ROOT_WOOD)
        self.assertEqual(XX.GENERATES[XX.ROOT_WOOD], XX.ROOT_FIRE)
        self.assertEqual(XX.GENERATES[XX.ROOT_FIRE], XX.ROOT_EARTH)
        self.assertEqual(XX.GENERATES[XX.ROOT_EARTH], XX.ROOT_METAL)
        # overcoming: metal->wood->earth->water->fire->metal
        self.assertEqual(XX.OVERCOMES[XX.ROOT_METAL], XX.ROOT_WOOD)
        self.assertEqual(XX.OVERCOMES[XX.ROOT_WOOD], XX.ROOT_EARTH)
        self.assertEqual(XX.OVERCOMES[XX.ROOT_EARTH], XX.ROOT_WATER)
        self.assertEqual(XX.OVERCOMES[XX.ROOT_WATER], XX.ROOT_FIRE)
        self.assertEqual(XX.OVERCOMES[XX.ROOT_FIRE], XX.ROOT_METAL)

    def test_affinity_multipliers(self):
        # metal overcomes wood -> strong; wood vs metal -> weak
        self.assertEqual(XX.affinity(XX.ROOT_METAL, XX.ROOT_WOOD), 1.5)
        self.assertEqual(XX.affinity(XX.ROOT_WOOD, XX.ROOT_METAL), 0.8)
        # metal generates water -> small bonus
        self.assertEqual(XX.affinity(XX.ROOT_METAL, XX.ROOT_WATER), 1.1)
        # water vs metal: not generating, not overcoming -> neutral
        self.assertEqual(XX.affinity(XX.ROOT_WATER, XX.ROOT_METAL), 1.0)
        # same root and none root both neutral
        self.assertEqual(XX.affinity(XX.ROOT_FIRE, XX.ROOT_FIRE), 1.0)
        self.assertEqual(XX.affinity(XX.ROOT_NONE, XX.ROOT_FIRE), 1.0)
        self.assertEqual(XX.affinity(XX.ROOT_FIRE, XX.ROOT_NONE), 1.0)


class RollTests(unittest.TestCase):
    def test_roll_sums_to_100_with_dominant_range(self):
        rng = random.Random(20261128)
        for _ in range(200):
            roots = XX.roll_spirit_roots(rng)
            self.assertEqual(sum(roots.values()), 100)
            self.assertEqual(set(roots), set(XX.ROOT_KEYS))
            dominant = max(roots.values())
            self.assertTrue(40 <= dominant <= 60)

    def test_dominant_root_resolves_index_and_ties(self):
        self.assertEqual(XX.dominant_root({"metal": 50, "wood": 20, "water": 10, "fire": 10, "earth": 10}), XX.ROOT_METAL)
        # tie -> lower index wins
        self.assertEqual(XX.dominant_root({"metal": 20, "wood": 20, "water": 20, "fire": 20, "earth": 20}), XX.ROOT_METAL)


class StackTests(unittest.TestCase):
    def test_merge_into_existing_stack(self):
        stacks, added = XX.merge_stack([{"uuid": 17, "itemId": 7, "count": 90}], 7, 20, 10)
        self.assertEqual(added, 20)
        self.assertEqual([(s["itemId"], s["count"]) for s in stacks], [(7, 99), (7, 11)])
        self.assertEqual(stacks[0]["uuid"], 17)
        self.assertGreater(stacks[1]["uuid"], 0)
        self.assertNotEqual(stacks[0]["uuid"], stacks[1]["uuid"])

    def test_capacity_and_overflow(self):
        full = [{"itemId": i, "count": 99} for i in range(10)]
        stacks, added = XX.merge_stack(full, 42, 50, 10)
        self.assertEqual(added, 0)
        self.assertEqual(len(stacks), 10)
        stacks, added = XX.merge_stack([{"itemId": 1, "count": 1}], 1, 500, 8)
        # existing slot fills 1->99 (added 98), remaining 402 opens
        # ceil(402/99) = 5 new slots -> 6 slots total
        self.assertEqual(added, 500)
        self.assertEqual(len(stacks), 6)

    def test_partial_capacity(self):
        stacks, added = XX.merge_stack([], 5, 300, 3)
        self.assertEqual(added, 297)  # 3 slots * 99
        self.assertEqual(len(stacks), 3)
        self.assertTrue(all(s["uuid"] > 0 for s in stacks))
        self.assertEqual(len({s["uuid"] for s in stacks}), len(stacks))

    def test_item_info_uuid_factory_and_partial_take_preserve_stack_identity(self):
        info = XX.make_item_info(9, 5, lambda: 1234)
        self.assertEqual(info, {"uuid": 1234, "itemId": 9, "count": 5})
        stacks, removed = XX.take_stacks([info], 9, 3)
        self.assertEqual(removed, 3)
        self.assertEqual(stacks, [{"uuid": 1234, "itemId": 9, "count": 2}])


class EquipTests(unittest.TestCase):
    def test_slot_and_realm_gates(self):
        ok, reason = XX.can_equip("weapon", "weapon", 2, 1)
        self.assertTrue(ok)
        ok, reason = XX.can_equip("weapon", "armor", 2, 1)
        self.assertFalse(ok)
        self.assertEqual(reason, "slot-mismatch")
        ok, reason = XX.can_equip("weapon", "weapon", 0, 1)
        self.assertFalse(ok)
        self.assertEqual(reason, "realm-too-low")
        ok, reason = XX.can_equip("weapon", "orb", 3, 0)
        self.assertFalse(ok)
        self.assertEqual(reason, "unknown-item-slot")


class TalismanTests(unittest.TestCase):
    def test_consume_and_destroy(self):
        self.assertEqual(XX.consume_talisman(3), (2, False))
        self.assertEqual(XX.consume_talisman(1), (0, True))
        self.assertEqual(XX.consume_talisman(0), (0, True))


class FormationPetTests(unittest.TestCase):
    def test_formation_expiry(self):
        self.assertFalse(XX.formation_expired(10.0))
        self.assertTrue(XX.formation_expired(30.0))
        self.assertTrue(XX.formation_expired(5.0, duration=5.0))

    def test_formation_table_shapes(self):
        radius, heal = XX.FORMATION_TYPES["gather"]
        self.assertGreater(radius, 0)
        self.assertGreater(heal, 0)
        radius, slow = XX.FORMATION_TYPES["bind"]
        self.assertEqual(slow, 0.5)

    def test_pet_follow_point(self):
        self.assertEqual(XX.pet_follow_point((10.0, 0.0, 10.0), (0.0, 0.0, 0.0)), (10.0, 0.0, 10.0))
        self.assertIsNone(XX.pet_follow_point((1.0, 0.0, 1.0), (1.0, 0.0, 0.5)))


class CreationPropsTests(unittest.TestCase):
    # DEMO-GAME-009: Account.reqCreateAvatar injects these props; the engine
    # applies each key to the matching entity property.
    def test_creation_props_shape(self):
        props = XX.creation_props("hero", random.Random(7))
        self.assertEqual(set(props), {"name", "spiritRoots"})
        self.assertEqual(props["name"], "hero")
        roots = props["spiritRoots"]
        self.assertEqual(sum(roots.values()), 100)
        self.assertEqual(set(roots), set(XX.ROOT_KEYS))


class EquipSynthesisTests(unittest.TestCase):
    # DEMO-GAME-015/048: attrs synthesis = catalog bonus + strengthen
    # step + gem sum; gates and tables stay server-authoritative.
    def test_strengthen_linear(self):
        b = XX.strengthen_bonus(2)
        self.assertEqual(b, {"maxHp": 40, "attack": 10, "defense": 6, "qi": 4})
        self.assertEqual(XX.strengthen_bonus(0), XX.empty_bonus())

    def test_gem_bonus_by_attr_type(self):
        gems = [{"attrType": XX.ATTR_TYPE_ATTACK, "attrValue": 8},
                {"attrType": XX.ATTR_TYPE_MAXHP, "attrValue": 40},
                {"attrType": 9, "attrValue": 999}]
        b = XX.gem_bonus(gems)
        self.assertEqual(b["attack"], 8)
        self.assertEqual(b["maxHp"], 40)
        self.assertEqual(b["defense"], 0)  # out-of-range attrType ignored

    def test_synthesize_composite(self):
        base = XX.EQUIP_CATALOG[101]["bonus"]
        gems = [{"attrType": XX.ATTR_TYPE_ATTACK, "attrValue": 8}]
        b = XX.synthesize_bonus(base, 2, gems)
        self.assertEqual(b, {"maxHp": 40, "attack": 28, "defense": 6, "qi": 4})

    def test_catalog_shapes(self):
        for item_id, entry in XX.EQUIP_CATALOG.items():
            self.assertIn(entry["slot"], XX.EQUIP_SLOTS)
            self.assertGreaterEqual(entry["realmReq"], 0)
            self.assertEqual(set(entry["bonus"]), {"maxHp", "attack", "defense", "qi"})
        for entry in XX.GEM_CATALOG.values():
            self.assertTrue(0 <= entry["attrType"] <= 3)
            self.assertGreater(entry["attrValue"], 0)


class RemoveStackTests(unittest.TestCase):
    # DEMO-GAME-014: mirror of merge_stack for outgoing flows (depot
    # deposit, mail attachments, trade offers).
    def test_remove_across_stacks(self):
        stacks = [{"itemId": 1, "count": 30}, {"itemId": 2, "count": 5}, {"itemId": 1, "count": 40}]
        result, removed = XX.remove_stack(stacks, 1, 50)
        self.assertEqual(removed, 50)
        self.assertEqual(result, [{"itemId": 2, "count": 5}, {"itemId": 1, "count": 20}])

    def test_remove_insufficient_reports_actual(self):
        stacks = [{"itemId": 1, "count": 10}]
        result, removed = XX.remove_stack(stacks, 1, 99)
        self.assertEqual(removed, 10)
        self.assertEqual(result, [])

    def test_remove_missing_id_untouched(self):
        stacks = [{"itemId": 2, "count": 5}]
        result, removed = XX.remove_stack(stacks, 1, 3)
        self.assertEqual(removed, 0)
        self.assertEqual(result, [{"itemId": 2, "count": 5}])


class RaceTests(unittest.TestCase):
    # DEMO-GAME-069: only human (1) and yao (2) are open; anything else
    # normalizes to human.
    def test_normalize_race(self):
        self.assertEqual(XX.normalize_race(XX.RACE_HUMAN), XX.RACE_HUMAN)
        self.assertEqual(XX.normalize_race(XX.RACE_YAO), XX.RACE_YAO)
        self.assertEqual(XX.normalize_race(0), XX.RACE_HUMAN)
        self.assertEqual(XX.normalize_race(3), XX.RACE_HUMAN)
        self.assertEqual(XX.normalize_race(255), XX.RACE_HUMAN)
        self.assertEqual(XX.RACES, (XX.RACE_HUMAN, XX.RACE_YAO))


class DemoConstsTests(unittest.TestCase):
    def setUp(self):
        spec = importlib.util.spec_from_file_location(
            'kode_democonsts',
            str(ROOT / 'templates/assets/scripts/common/DemoConsts.py'))
        self.DC = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.DC)

    def test_cultivation_combat_constants(self):
        self.assertEqual(self.DC.CULTIVATION_OVERCOME_RATIO, 1.5)
        self.assertEqual(self.DC.CULTIVATION_GENERATED_RATIO, 0.5)
        self.assertGreater(self.DC.CULTIVATION_SPELL_DAMAGE, 0)
        self.assertGreater(self.DC.CULTIVATION_SPELL_COOLDOWN, 0)

    def test_pet_follow_constants(self):
        self.assertGreater(self.DC.PET_TELEPORT_DISTANCE, self.DC.PET_FOLLOW_DISTANCE)

    def test_talisman_constants(self):
        self.assertGreater(self.DC.TALISMAN_BASE_POWER, 0)
        self.assertGreater(self.DC.TALISMAN_DURATION_SECS, 0)

    def test_formation_constants(self):
        self.assertGreaterEqual(self.DC.FORMATION_MAX_MEMBERS, 2)
        self.assertGreater(self.DC.FORMATION_RADIUS, 0)
        self.assertGreater(self.DC.FORMATION_BUFF_RATIO, 0)

    def test_sect_constants(self):
        self.assertGreaterEqual(self.DC.SECT_MAX_MEMBERS, 2)
        self.assertGreater(self.DC.SECT_CREATE_COST_GOLD, 0)
        self.assertGreater(self.DC.SECT_DONATE_EXP_RATIO, 0)


class SectRankTests(unittest.TestCase):
    """DEMO-GAME-033: rank ladder + permission matrix + departments."""

    def test_ladder_order(self):
        self.assertEqual(XX.RANK_LEADER, 0)
        self.assertEqual(XX.RANK_ELDER, 1)
        self.assertEqual(XX.RANK_INNER, 2)
        self.assertEqual(XX.RANK_OUTER, 3)
        self.assertEqual(XX.RANK_PROBATION, 4)
        self.assertEqual(len(XX.RANK_NAMES), 5)

    def test_normalize_rank(self):
        self.assertEqual(XX.normalize_rank(XX.RANK_ELDER), XX.RANK_ELDER)
        # Unknown values fall to the ladder bottom (safest).
        self.assertEqual(XX.normalize_rank(99), XX.RANK_PROBATION)
        self.assertEqual(XX.normalize_rank(-1), XX.RANK_PROBATION)

    def test_normalize_dept(self):
        self.assertEqual(XX.normalize_dept(XX.DEPT_COMBAT), XX.DEPT_COMBAT)
        self.assertEqual(XX.normalize_dept(99), XX.DEPT_NONE)

    def test_permission_matrix(self):
        # Leader holds all five permissions.
        for perm in (XX.PERM_INVITE, XX.PERM_KICK, XX.PERM_PROMOTE,
                     XX.PERM_ASSIGN_QUEST, XX.PERM_OPEN_MAP):
            self.assertTrue(XX.sect_has_permission(XX.RANK_LEADER, perm))
        # Elder: everything but promote.
        self.assertTrue(XX.sect_has_permission(XX.RANK_ELDER, XX.PERM_INVITE))
        self.assertTrue(XX.sect_has_permission(XX.RANK_ELDER, XX.PERM_KICK))
        self.assertTrue(XX.sect_has_permission(XX.RANK_ELDER, XX.PERM_ASSIGN_QUEST))
        self.assertTrue(XX.sect_has_permission(XX.RANK_ELDER, XX.PERM_OPEN_MAP))
        self.assertFalse(XX.sect_has_permission(XX.RANK_ELDER, XX.PERM_PROMOTE))
        # Inner may invite, outer/probation may not.
        self.assertTrue(XX.sect_has_permission(XX.RANK_INNER, XX.PERM_INVITE))
        self.assertFalse(XX.sect_has_permission(XX.RANK_OUTER, XX.PERM_INVITE))
        # Probation holds nothing.
        self.assertFalse(XX.sect_has_permission(XX.RANK_PROBATION, XX.PERM_OPEN_MAP))
        # Unknown rank holds nothing.
        self.assertFalse(XX.sect_has_permission(99, XX.PERM_KICK))

    def test_promote_ladder(self):
        # Probation -> outer -> inner -> elder, elder is the promote ceiling.
        self.assertEqual(XX.sect_promote_target(XX.RANK_PROBATION), XX.RANK_OUTER)
        self.assertEqual(XX.sect_promote_target(XX.RANK_OUTER), XX.RANK_INNER)
        self.assertEqual(XX.sect_promote_target(XX.RANK_INNER), XX.RANK_ELDER)
        self.assertIsNone(XX.sect_promote_target(XX.RANK_ELDER))
        self.assertIsNone(XX.sect_promote_target(XX.RANK_LEADER))

    def test_demote_ladder(self):
        # Elder -> inner -> outer -> probation, probation is the floor.
        self.assertEqual(XX.sect_demote_target(XX.RANK_ELDER), XX.RANK_INNER)
        self.assertEqual(XX.sect_demote_target(XX.RANK_INNER), XX.RANK_OUTER)
        self.assertEqual(XX.sect_demote_target(XX.RANK_OUTER), XX.RANK_PROBATION)
        self.assertIsNone(XX.sect_demote_target(XX.RANK_PROBATION))

    def test_kick_gate(self):
        # Elder kicks strictly lower ranks.
        ok, reason = XX.sect_can_kick(XX.RANK_ELDER, XX.RANK_INNER)
        self.assertTrue(ok)
        self.assertEqual(reason, "")
        # Elder cannot kick an elder or the leader.
        ok, reason = XX.sect_can_kick(XX.RANK_ELDER, XX.RANK_ELDER)
        self.assertFalse(ok)
        self.assertEqual(reason, "rank-too-high")
        ok, reason = XX.sect_can_kick(XX.RANK_ELDER, XX.RANK_LEADER)
        self.assertFalse(ok)
        self.assertEqual(reason, "rank-too-high")
        # Inner/probation lack the kick permission.
        ok, reason = XX.sect_can_kick(XX.RANK_INNER, XX.RANK_PROBATION)
        self.assertFalse(ok)
        self.assertEqual(reason, "denied")
        ok, reason = XX.sect_can_kick(XX.RANK_PROBATION, XX.RANK_PROBATION)
        self.assertFalse(ok)

    def test_assign_dept_gate(self):
        ok, _ = XX.sect_can_assign_dept(XX.RANK_ELDER, XX.RANK_OUTER)
        self.assertTrue(ok)
        ok, reason = XX.sect_can_assign_dept(XX.RANK_ELDER, XX.RANK_ELDER)
        self.assertFalse(ok)
        self.assertEqual(reason, "rank-too-high")
        ok, reason = XX.sect_can_assign_dept(XX.RANK_INNER, XX.RANK_OUTER)
        self.assertFalse(ok)
        self.assertEqual(reason, "denied")

    def test_dept_leader_is_elder_with_dept(self):
        # Hall head = elder concurrently holding the dept (033 ruling).
        self.assertTrue(XX.sect_is_dept_leader(
            {"rank": XX.RANK_ELDER, "dept": XX.DEPT_COMBAT}))
        # A non-elder with a dept is not a hall head.
        self.assertFalse(XX.sect_is_dept_leader(
            {"rank": XX.RANK_INNER, "dept": XX.DEPT_COMBAT}))
        # An elder without a dept is not a hall head.
        self.assertFalse(XX.sect_is_dept_leader(
            {"rank": XX.RANK_ELDER, "dept": XX.DEPT_NONE}))
        self.assertFalse(XX.sect_is_dept_leader(
            {"rank": XX.RANK_ELDER}))


class StrengthenEconomicsTests(unittest.TestCase):
    def test_cost_scales_with_target_level(self):
        # 058: cost = BASE * (level+1), charged before the roll and
        # consumed on a failed roll too.
        self.assertEqual(XX.strengthen_cost(0), 200)
        self.assertEqual(XX.strengthen_cost(1), 400)
        self.assertEqual(XX.strengthen_cost(2), 600)

    def test_rate_decays_to_floor(self):
        # 90% at level 0, decaying 10/level toward the 40% floor.
        self.assertEqual(XX.strengthen_success_rate(0), 90)
        self.assertEqual(XX.strengthen_success_rate(1), 80)
        self.assertEqual(XX.strengthen_success_rate(5), 40)
        self.assertEqual(XX.strengthen_success_rate(9), 40)
        self.assertEqual(XX.strengthen_success_rate(20), 40)

    def test_roll_predicate_matches_rate(self):
        # Pure predicate: roll < rate succeeds; the drill pins arms by
        # feeding roll 0 (always success) and 99 (always failure while
        # rate <= 99... at floor 40 both 50 and 99 fail).
        self.assertTrue(XX.strengthen_roll(0, 0))
        self.assertTrue(XX.strengthen_roll(0, 89))
        self.assertFalse(XX.strengthen_roll(0, 90))
        self.assertTrue(XX.strengthen_roll(1, 79))
        self.assertFalse(XX.strengthen_roll(1, 80))
        self.assertFalse(XX.strengthen_roll(5, 40))
        self.assertFalse(XX.strengthen_roll(5, 99))


class TitleMilestoneTests(unittest.TestCase):
    def test_milestone_table_shape(self):
        # 051: realm -> title id; ids strictly positive and unique.
        ids = list(XX.TITLE_REALM_MILESTONES.values())
        self.assertTrue(all(i > 0 for i in ids))
        self.assertEqual(len(ids), len(set(ids)))

    def test_title_for_realm_is_highest_unlocked(self):
        self.assertEqual(XX.title_for_realm(0), 0)
        self.assertEqual(XX.title_for_realm(1), 1)
        self.assertEqual(XX.title_for_realm(2), 1)
        self.assertEqual(XX.title_for_realm(3), 2)
        self.assertEqual(XX.title_for_realm(5), 3)
        self.assertEqual(XX.title_for_realm(9), 3)

    def test_drill_cadence_present(self):
        # The equip/title stage machines poll on this beat (same contract
        # as the other drill families).
        self.assertGreater(XX.DRILL_POLL_SECS, 0)
        self.assertGreaterEqual(XX.DRILL_TRIES, 5)


if __name__ == '__main__':
    unittest.main()
