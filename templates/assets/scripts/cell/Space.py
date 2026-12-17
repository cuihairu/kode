# -*- coding: utf-8 -*-
import KBEngine
import KodeHotReload
import party_core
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
    ("n-caravan-dispatch", (6.0, 0.0, 4.0)),
    ("n-sect-hall", (-6.0, 0.0, 0.0)),
)
TIMER_ID_NPC_SPAWN = 3

# DEMO-GAME-036: arena spaces (spaceKind=2, set via setupArena) swap the
# world roster for a single boss placed just inside attack range so the
# custodied entrant (radar-driven reqGoto + reqAttack) engages within the
# first sweep. The top-up timer respawns the boss slot for the next
# entrant round.
TIMER_ID_SPAWN_ARENA = 4
ARENA_SPAWNS = (
    ("Monster", (3.0, 0.0, 2.0)),
)


class Space(KBEngine.Entity):
	def __init__(self):
		KBEngine.Entity.__init__(self)
		INFO_MSG("Space cell[%i] created in spaceID=%i, spawn deferred to timer..." % (self.id, self.spaceID))
		# Engine pitfall: nested inside a space entity's initializeScript flow (onCreateCellEntityInNewSpace
		# → initializeScript → __init__), calling KBEngine.createEntity directly segfaults
		# the cellapp (the EntityDef context state is corrupted by the nested creation); so spawning is deferred to onTimer.
		self.monsterIds = []
		self.npcIds = []
		self.isArena = False
		self.isMaze = False
		# DEMO-GAME-049: dungeon loot rule (None = not a dungeon; armed by
		# setupDungeon before the first member enters).
		self.dungeonLoot = None
		self.addTimer(0.1, 0, TIMER_ID_SPAWN)
		self.addTimer(SPAWN_TOPUP_SECS, SPAWN_TOPUP_SECS, TIMER_ID_TOPUP)
		self.addTimer(0.1, 0, TIMER_ID_NPC_SPAWN)
		# Hot-reload receiver heartbeat: once all monsters are dead the cellapp has no Python activity and the main loop holds the GIL,
		# starving the HTTP daemon thread; the persistent Space entity provides a periodic window (KodeHotReload contract)
		KodeHotReload.ensure_heartbeat(self)

	def setupMaze(self):
		"""Disable world mobs and NPCs for a player-only brawl instance."""
		self.isMaze = True
		INFO_MSG("Space cell[%i] setupMaze: player-only roster armed (spaceID=%i)" % (
			self.id, self.spaceID))

	def setupArena(self):
		"""Base->cell (Space.def CellMethods, DEMO-GAME-036): mark this
		space as the arena so the deferred spawns use the boss table.
		Lands before TIMER_ID_SPAWN (0.1s), so the swap is race-free."""
		self.isArena = True
		msg = f"Space cell[{self.id}] setupArena: boss roster armed (spaceID={self.spaceID})"
		INFO_MSG(msg)

	def setupDungeon(self, lootMode, leaderEntityId, memberEntityIds):
		"""Base->cell (Space.def CellMethods, DEMO-GAME-049): arm the
		loot rule the drop router applies to every kill in this space.
		Entity ids are baseapp ids (cell mirrors share the id)."""
		self.dungeonLoot = {
			"lootMode": int(lootMode),
			"leaderEntityId": int(leaderEntityId),
			"memberEntityIds": [int(i) for i in memberEntityIds],
			"cursor": 0,
		}
		msg = (f"Space cell[{self.id}] setupDungeon: lootMode={lootMode} "
			f"leader={leaderEntityId} members={len(memberEntityIds)} (spaceID={self.spaceID})")
		INFO_MSG(msg)

	def takeDungeonLoot(self, killerEntityId):
		"""Drop-router consumer (DEMO-GAME-049): who receives this kill's
		loot. Returns the receiver cell entity or None when this space is
		not a dungeon (world kills keep the killer). The cursor advances
		only on a rotating mode so the roster order cycles per kill."""
		loot = getattr(self, "dungeonLoot", None)
		if not loot:
			return None
		receiverId, newCursor = party_core.loot_receiver(
			loot["lootMode"], killerEntityId, loot["leaderEntityId"],
			loot["memberEntityIds"], loot["cursor"])
		loot["cursor"] = newCursor
		receiver = KBEngine.entities.get(receiverId)
		if receiver is None:
			# Receiver left the instance mid-rotation: the drop must not
			# void, so it falls back to the killer.
			receiver = KBEngine.entities.get(killerEntityId)
		msg = (f"Space cell[{self.id}] LOOT ROUTE killer={killerEntityId} "
			f"-> receiver={receiverId} mode={loot['lootMode']}")
		INFO_MSG(msg)
		return receiver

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
			if self.isArena or self.isMaze:
				return
			self._spawnNpcs()
			return
		if userArg != TIMER_ID_SPAWN:
			return
		spawned = []
		roster = ARENA_SPAWNS if self.isArena else (() if self.isMaze else DEMO_SPAWNS)
		tag = "arena-boss" if self.isArena else ("maze-brawl" if self.isMaze else "world")
		for entityType, offset in roster:
			m = KBEngine.createEntity(entityType, self.spaceID, offset, (0.0, 0.0, 0.0), {})
			spawned.append(m.id if m is not None else 0)
		self.monsterIds = spawned
		INFO_MSG("Space cell[%i] spawn done: %s" % (self.id, spawned))
		msg = f"Space cell[{self.id}] spawn done: {spawned} ({tag}) (spaceID={self.spaceID})"
		INFO_MSG(msg)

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
		INFO_MSG(msg)

	def _topupMonsters(self):
		"""Spawn from the spawn-table diff: a slot whose entity has been destroyed respawns at its origin point (023 combat-loop keep-alive)."""
		respawned = []
		roster = ARENA_SPAWNS if self.isArena else (() if self.isMaze else DEMO_SPAWNS)
		for idx, (entityType, offset) in enumerate(roster):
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
			INFO_MSG(msg)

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
