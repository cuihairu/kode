# -*- coding: utf-8 -*-
"""Pure route and raid rules for DEMO-GAME-063 escort caravans."""

import sys
import unittest

from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
SCRIPTS = ROOT / "templates" / "assets" / "scripts"
sys.path.insert(0, str(SCRIPTS / "common"))

import caravans


class CaravanRouteTests(unittest.TestCase):
    def test_route_has_three_checkpoints_and_expected_escort_limits(self):
        self.assertEqual(len(caravans.CARAVAN_ROUTE), 3)
        self.assertEqual(caravans.GOAL_ESCORT, 3)
        self.assertEqual(caravans.CARAVAN_ESCORT_RADIUS, 18.0)
        self.assertGreater(caravans.CARAVAN_MAX_HP, 0)
        self.assertGreater(caravans.CARAVAN_SPEED, 0)

    def test_checkpoint_progress_advances_once_and_clamps_at_route_end(self):
        self.assertEqual(caravans.progress_after_checkpoint(0, 3), 1)
        self.assertEqual(caravans.progress_after_checkpoint(1, 3), 2)
        self.assertEqual(caravans.progress_after_checkpoint(2, 3), 3)
        self.assertEqual(caravans.progress_after_checkpoint(3, 3), 3)

    def test_invalid_checkpoint_progress_resets_safely(self):
        for value in (-1, True, 1.5, "2", None):
            with self.subTest(value=value):
                self.assertEqual(caravans.progress_after_checkpoint(value, 3), 0)


class CaravanRaidTests(unittest.TestCase):
    def test_only_another_avatar_can_damage_the_caravan(self):
        self.assertTrue(caravans.can_damage(10, 11, "Avatar"))
        self.assertFalse(caravans.can_damage(10, 10, "Avatar"))
        self.assertFalse(caravans.can_damage(10, 11, "Monster"))
        self.assertFalse(caravans.can_damage(10, 11, "Npc"))


class CaravanAssetSyncTests(unittest.TestCase):
    def test_fixture_matches_template_caravan_assets(self):
        fixture = ROOT / "tests" / "fixtures" / "kbengine-demo-assets" / "scripts"
        for relative in (
            "common/caravans.py",
            "cell/Caravan.py",
            "cell/CaravanWreck.py",
            "cell/Avatar.py",
            "base/Avatar.py",
            "base/Task.py",
            "common/npcs.py",
            "common/quests.py",
        ):
            with self.subTest(path=relative):
                self.assertEqual(
                    (SCRIPTS / relative).read_bytes(),
                    (fixture / relative).read_bytes(),
                    relative,
                )

    def test_caravan_completion_uses_existing_persisted_ready_callback(self):
        source = (SCRIPTS / "cell" / "Caravan.py").read_text(encoding="utf-8")
        self.assertNotIn("onCaravanDelivered", source)
        self.assertIn("owner.base.onCaravanReady(self.taskDbid)", source)
        self.assertIn("setCaravanProgress", source)


if __name__ == "__main__":
    unittest.main()
