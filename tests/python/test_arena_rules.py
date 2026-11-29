# -*- coding: utf-8 -*-
"""Pure-rule pin for the cross-server arena face (DEMO-GAME-036).

Runs against templates/assets/scripts/common/arena.py via the shared
pytest conftest path setup (same layout as test_quests_rules /
test_npc_rules).
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(
    os.path.dirname(os.path.abspath(__file__)),
    "..", "..", "templates", "assets", "scripts", "common"))
import arena  # noqa: E402


class ArenaStateTests(unittest.TestCase):
    def test_state_ladder_is_stable(self):
        # The UINT8 values are persisted in tbl_Avatar.sm_arenaState and
        # shared by two independent service groups: renumbering would
        # corrupt in-flight rounds across a rolling update.
        self.assertEqual(arena.ARENA_STATE_NONE, 0)
        self.assertEqual(arena.ARENA_STATE_PENDING, 1)
        self.assertEqual(arena.ARENA_STATE_ACTIVE, 2)
        self.assertEqual(arena.ARENA_STATE_RETURNED, 3)

    def test_space_ids_are_stable(self):
        self.assertEqual(arena.ARENA_SPACE_INDEX, 3000)
        self.assertEqual(arena.ARENA_SPACE_KIND, 2)


class ArenaEntryTests(unittest.TestCase):
    def test_level_gate_blocks_under_leveled(self):
        self.assertFalse(arena.can_enter(arena.ARENA_MIN_LEVEL - 1,
                                         arena.ARENA_STATE_NONE))

    def test_level_gate_passes_at_threshold(self):
        self.assertTrue(arena.can_enter(arena.ARENA_MIN_LEVEL,
                                        arena.ARENA_STATE_NONE))

    def test_single_shot_terminal_blocks_reentry(self):
        for state in (arena.ARENA_STATE_PENDING, arena.ARENA_STATE_ACTIVE,
                      arena.ARENA_STATE_RETURNED):
            self.assertFalse(arena.can_enter(arena.ARENA_MIN_LEVEL, state))

    def test_returned_is_terminal(self):
        self.assertTrue(arena.is_terminal(arena.ARENA_STATE_RETURNED))
        for state in (arena.ARENA_STATE_NONE, arena.ARENA_STATE_PENDING,
                      arena.ARENA_STATE_ACTIVE):
            self.assertFalse(arena.is_terminal(state))


class ArenaHomeLoadTests(unittest.TestCase):
    def test_home_loads_only_after_return(self):
        # PENDING must not trigger a home load even though the custody is
        # technically free: loading would cancel the pending entry.
        self.assertFalse(arena.home_may_load(arena.ARENA_STATE_PENDING))
        self.assertFalse(arena.home_may_load(arena.ARENA_STATE_ACTIVE))
        self.assertFalse(arena.home_may_load(arena.ARENA_STATE_NONE))
        self.assertTrue(arena.home_may_load(arena.ARENA_STATE_RETURNED))


if __name__ == "__main__":
    unittest.main()
