# -*- coding: utf-8 -*-
import KBEngine
import KodeHotReload
from KBEDebug import *


# Mini ARPG spawn table: (entity type, spawn point offset); the AI state machine lives in Monster (DEMO-GAME-002 extension)
DEMO_SPAWNS = (
	("Monster", (10.0, 0.0, 10.0)),
	("Monster", (-10.0, 0.0, 10.0)),
	("Monster", (0.0, 0.0, -15.0)),
	("Monster", (14.0, 0.0, -6.0)),
	("Monster", (-14.0, 0.0, -4.0)),
	("Monster", (18.0, 0.0, 2.0)),
	("Monster", (-18.0, 0.0, 0.0)),
	("Monster", (4.0, 0.0, -20.0)),
)

TIMER_ID_SPAWN = 1
# DEMO-GAME-023: monster top-up heartbeat -- killed monsters respawn at
# their table slot so the combat loop (and the bots cultivation pump that
# rides radar pushes) keeps flowing instead of stalling at last kill.
TIMER_ID_TOPUP = 2
SPAWN_TOPUP_SECS = 15.0

# DEMO-GAME-035: static NPC presences (catalog key + spawn point). NPCs
# are never destroyed, so they need no top-up slot -- one deferred spawn
# pass alongside the monster table.
NPC_SPAWNS = (
    ("n-world-guide", (6.0, 0.0, 0.0)),
    ("n-sect-hall", (-6.0, 0.0, 0.0)),
)
TIMER_ID_NPC_SPAWN = 3


class Space(KBEngine.Entity):
	def __init__(self):
		KBEngine.Entity.__init__(self)
		INFO_MSG("Space cell[%i] created in spaceID=%i, spawn deferred to timer..." % (self.id, self.spaceID))
		# Engine pitfall: nested inside a space entity's initializeScript flow (onCreateCellEntityInNewSpace
		# → initializeScript → __init__), calling KBEngine.createEntity directly segfaults
		# the cellapp (the EntityDef context state is corrupted by the nested creation); so spawning is deferred to onTimer.
		self.monsterIds = []
		self.npcIds = []
		self.addTimer(0.1, 0, TIMER_ID_SPAWN)
		self.addTimer(SPAWN_TOPUP_SECS, SPAWN_TOPUP_SECS, TIMER_ID_TOPUP)
		self.addTimer(0.1, 0, TIMER_ID_NPC_SPAWN)
		# Hot-reload receiver heartbeat: once all monsters are dead the cellapp has no Python activity and the main loop holds the GIL,
		# starving the HTTP daemon thread; the persistent Space entity provides a periodic window (KodeHotReload contract)
		KodeHotReload.ensure_heartbeat(self)

	def onTimer(self, timerID, userArg):
		"""
		KBEngine method.
		"""
		if userArg == KodeHotReload.HEARTBEAT_TIMER_ARG:
			KodeHotReload.on_entity_timer(self, timerID, userArg)
			return
		if userArg == TIMER_ID_TOPUP:
			self._topupMonsters()
			return
		if userArg == TIMER_ID_NPC_SPAWN:
			self._spawnNpcs()
			return
		if userArg != TIMER_ID_SPAWN:
			return
		spawned = []
		for entityType, offset in DEMO_SPAWNS:
			m = KBEngine.createEntity(entityType, self.spaceID, offset, (0.0, 0.0, 0.0), {})
			spawned.append(m.id if m is not None else 0)
		self.monsterIds = spawned
		INFO_MSG("Space cell[%i] spawn done: %s" % (self.id, spawned))
		msg = "Space cell[%i] spawn done: %s (spaceID=%i)" % (self.id, spawned, self.spaceID)
		evidenceLog(msg)

	def _spawnNpcs(self):
		"""Static NPC presences (DEMO-GAME-035): one deferred pass, npcKind
		rides the cellData init dict (the createEntity property face)."""
		spawned = []
		for npcKind, offset in NPC_SPAWNS:
			n = KBEngine.createEntity("Npc", self.spaceID, offset, (0.0, 0.0, 0.0),
				{"npcKind": npcKind})
			if n is not None:
				spawned.append(n.id)
			self.npcIds.append(n.id if n is not None else 0)
		msg = "Space cell[%i] npc spawn done: %s (spaceID=%i)" % (
			self.id, spawned, self.spaceID,
		)
		evidenceLog(msg)

	def _topupMonsters(self):
		"""Spawn from the spawn-table diff: a slot whose entity has been destroyed respawns at its origin point (023 combat-loop keep-alive)."""
		respawned = []
		for idx, (entityType, offset) in enumerate(DEMO_SPAWNS):
			mid = self.monsterIds[idx] if idx < len(self.monsterIds) else 0
			if mid and KBEngine.entities.get(mid) is not None:
				continue
			m = KBEngine.createEntity(entityType, self.spaceID, offset, (0.0, 0.0, 0.0), {})
			if m is not None:
				respawned.append(m.id)
			while len(self.monsterIds) <= idx:
				self.monsterIds.append(0)
			self.monsterIds[idx] = m.id if m is not None else 0
		if respawned:
			msg = "Space cell[%i] monsters respawned: %s" % (self.id, respawned)
			evidenceLog(msg)

	def onEnterSpace(self):
		"""
		KBEngine method.
		Enter the space (a space entity enters as soon as its cell is built; the hook takes no arguments)
		"""
		DEBUG_MSG("Space cell[%i].onEnterSpace: spaceID=%i" % (self.id, self.spaceID))

	def onLeaveSpace(self):
		"""
		KBEngine method.
		Leave the space (the hook takes no arguments)
		"""
		DEBUG_MSG("Space cell[%i].onLeaveSpace" % self.id)
