# -*- coding: utf-8 -*-
"""Cross-server arena pure rule face (DEMO-GAME-036).

The arena is a separate service group (own uid / cid set / run dir /
client ports) sharing the same MySQL database via the engine shareDB
mode. The cross-group channel is the engine-native entity custody
arbitration: a persistent `arenaState` column on tbl_Avatar is the
mailbox, the arena group loads pending avatars through
createEntityFromDBID (kbe_entitylog serverGroupID arbitration keeps the
same dbid online on exactly one group at a time), and the home group
only reloads once the state reaches RETURNED. This module holds the
state machine and gates so the entity scripts stay thin; pinned by
tests/python/test_arena_rules.py.
"""

# Avatar.arenaState (UINT8 BASE+Persistent on tbl_Avatar.sm_arenaState)
ARENA_STATE_NONE = 0      # never entered (single-shot drill gate)
ARENA_STATE_PENDING = 1   # persisted offline, waiting for arena pickup
ARENA_STATE_ACTIVE = 2    # custody held by the arena group, fighting
ARENA_STATE_RETURNED = 3  # round over, waiting for the home reload

# Arena space (own kind so the spawn table skips the world roster)
ARENA_SPACE_INDEX = 3000
ARENA_SPACE_KIND = 2      # Space.spaceKind: 0=world, 1=dungeon, 2=arena

# Entry gate: single shot per avatar per DB lifetime, level-gated so the
# bots drill fires at the same cadence as the other drills.
ARENA_MIN_LEVEL = 5

# Custody timing
ARENA_POLL_SECS = 2.0         # arena pickup / home return poll cadence
ARENA_FAILSAFE_SECS = 120.0   # force-return deadline per entrant
ARENA_PICK_LIMIT = 4          # max concurrent entrants per pickup sweep


def can_enter(level, state):
	"""Entry gate: level reached and the avatar never ran the round."""
	if state != ARENA_STATE_NONE:
		return False
	return level >= ARENA_MIN_LEVEL


def is_terminal(state):
	"""RETURNED is the single-shot terminal state (drill never refires)."""
	return state == ARENA_STATE_RETURNED


def home_may_load(state):
	"""The home account may reload the avatar only after the round ends.

	PENDING must NOT trigger a home load: the custody is free then, but
	loading would cancel the pending arena entry."""
	return state == ARENA_STATE_RETURNED
