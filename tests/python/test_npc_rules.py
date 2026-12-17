# -*- coding: utf-8 -*-
"""NPC rules (DEMO-GAME-035): pins the pure-function face in
templates/assets/scripts/common/npcs.py — catalog shape, dialogue body,
offer gates (kind/class match, offered list)."""

import os
import sys

sys.path.insert(0, os.path.join(
    os.path.dirname(__file__), "..", "..", "templates", "assets", "scripts", "common"))

import unittest

import npcs
import quests


class NpcCatalogTests(unittest.TestCase):
    def test_world_hall_and_caravan_presences_present(self):
        self.assertEqual(len(npcs.NPCS), 3)
        self.assertIn("n-world-guide", npcs.NPCS)
        self.assertIn("n-sect-hall", npcs.NPCS)
        self.assertIn("n-caravan-dispatch", npcs.NPCS)

    def test_kinds_match_the_two_classes(self):
        self.assertEqual(npcs.npc_def("n-world-guide")["kind"], npcs.NPC_WORLD)
        self.assertEqual(npcs.npc_def("n-sect-hall")["kind"], npcs.NPC_HALL)
        self.assertEqual(npcs.npc_def("n-caravan-dispatch")["kind"], npcs.NPC_CARAVAN)

    def test_unknown_npc_is_none(self):
        self.assertIsNone(npcs.npc_def("n-nope"))

    def test_every_entry_has_full_shape(self):
        for npc_id, entry in npcs.NPCS.items():
            self.assertIn("kind", entry, f"{npc_id} missing kind")
            self.assertIn("name", entry, f"{npc_id} missing name")
            self.assertTrue(entry["lines"], f"{npc_id} has no dialogue lines")
            self.assertTrue(entry["offers"], f"{npc_id} offers nothing")


class TalkTextTests(unittest.TestCase):
    def test_text_joins_lines_with_newlines(self):
        text = npcs.talk_text("n-world-guide")
        self.assertEqual(text, "\n".join(npcs.npc_def("n-world-guide")["lines"]))

    def test_unknown_npc_talk_is_none(self):
        self.assertIsNone(npcs.talk_text("n-nope"))


class OfferCheckTests(unittest.TestCase):
    def test_world_offers_its_normal_quest(self):
        ok, reason = npcs.offer_check("n-world-guide", "q-side-breakthrough")
        self.assertTrue(ok)
        self.assertEqual(reason, "")

    def test_caravan_dispatch_offers_escort_task(self):
        self.assertEqual(
            npcs.offer_check("n-caravan-dispatch", "q-caravan-escort"), (True, ""))

    def test_hall_offers_its_sect_quest(self):
        ok, reason = npcs.offer_check("n-sect-hall", "sq-hall-beasts")
        self.assertTrue(ok)
        self.assertEqual(reason, "")

    def test_unknown_npc_refuses(self):
        ok, reason = npcs.offer_check("n-nope", "q-side-breakthrough")
        self.assertFalse(ok)
        self.assertEqual(reason, "unknown-npc")

    def test_not_offered_refuses(self):
        ok, reason = npcs.offer_check("n-world-guide", "sq-blood-pact")
        self.assertFalse(ok)
        self.assertEqual(reason, "not-offered")

    def test_non_offered_normal_quest_refuses_before_class_gate(self):
        # the hall only offers its own bounty; a normal quest is refused
        # by the offer-list gate (wrong-class sits behind it as the
        # wiring-bug guard, see the invariant test below)
        ok, reason = npcs.offer_check("n-sect-hall", "q-daily-slaughter")
        self.assertFalse(ok)
        self.assertEqual(reason, "not-offered")

    def test_offered_defs_match_quest_classes(self):
        # catalog wiring invariant: every world offer is normal-class,
        # every hall offer is sect-class
        for npc_id, entry in npcs.NPCS.items():
            for def_id in entry["offers"]:
                quest = quests.quest_def(def_id)
                self.assertIsNotNone(quest, f"{npc_id} offers unknown {def_id}")
                if entry["kind"] == npcs.NPC_HALL:
                    self.assertEqual(quest["category"], quests.QUEST_SECT)
                else:
                    self.assertEqual(quest["category"], quests.QUEST_NORMAL)


if __name__ == "__main__":
    unittest.main()
