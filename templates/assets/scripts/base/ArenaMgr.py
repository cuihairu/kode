# -*- coding: utf-8 -*-
import KBEngine
from KBEDebug import *
import arena
from arena import (
    ARENA_STATE_PENDING,
    ARENA_STATE_ACTIVE,
    ARENA_STATE_RETURNED,
    ARENA_SPACE_INDEX,
    ARENA_PICK_LIMIT,
    ARENA_POLL_SECS,
    ARENA_FAILSAFE_SECS,
)
from Spaces import spaceByIndex

# Poll timer slots (userArg ids, one repeating timer + one failsafe sweep)
TIMER_PICKUP = 1


class ArenaMgr(KBEngine.Entity):
	def __init__(self):
		KBEngine.Entity.__init__(self)
		INFO_MSG("ArenaMgr[%i] created: cross-server referee online" % self.id)
		msg = "ArenaMgr[%i] created (arena group referee)" % self.id
		evidenceLog(msg)
		# Boss arena space, created once at referee boot so the first
		# entrant never races the space setup (registration is shared
		# with Spaces via the module registry).
		self._ensureArenaSpace()
		self._entrants = {}  # dbid -> baseRef (the loaded avatar)
		self._deadlines = {}  # dbid -> failsafe poll ticks left
		self.addTimer(ARENA_POLL_SECS, ARENA_POLL_SECS, TIMER_PICKUP)

	def _ensureArenaSpace(self):
		spaces = None
		for e in KBEngine.entities.values():
			if getattr(e, "className", "") == "Spaces":
				spaces = e
				break
		if spaces is None:
			ERROR_MSG("ArenaMgr[%i]: no Spaces entity found" % self.id)
			return
		if spaceByIndex.get(ARENA_SPACE_INDEX) is not None:
			return
		spaces.createSpace(ARENA_SPACE_INDEX, arena.ARENA_SPACE_KIND)
		msg = "ArenaMgr[%i] arena space requested (index=%i kind=%i)" % (
			self.id, ARENA_SPACE_INDEX, arena.ARENA_SPACE_KIND,
		)
		evidenceLog(msg)

	def onTimer(self, timerID, userArg):
		"""KBEngine method. (pickup sweep + failsafe sweep)"""
		if userArg != TIMER_PICKUP:
			return
		self._failsafeSweep()
		if len(self._entrants) >= ARENA_PICK_LIMIT:
			return
		self._pickupPending()

	def _pickupPending(self):
		# The mailbox is the shared database itself: PENDING rows sit in
		# tbl_Avatar.sm_arenaState. Reading through
		# executeRawDatabaseCommand is the engine-native admin face; the
		# actual entity move stays inside the engine custody arbitration.
		sql = ("SELECT id FROM tbl_Avatar WHERE sm_arenaState=%i "
			   "ORDER BY id LIMIT %i" % (ARENA_STATE_PENDING, ARENA_PICK_LIMIT))
		KBEngine.executeRawDatabaseCommand(sql, self._onPickupRows)

	def _onPickupRows(self, result, affectedRows, insertId, errorMsg):
		if result is None:
			ERROR_MSG(f"ArenaMgr[{self.id}] pickup query failed: {errorMsg}")
			return
		for row in result:
			dbid = int(row[0])
			if dbid in self._entrants:
				continue
			msg = f"ArenaMgr[{self.id}] PICKUP dbid={dbid} -> createEntityFromDBID"
			evidenceLog(msg)
			KBEngine.createEntityFromDBID("Avatar", dbid, self._onEntrantLoaded)

	def _onEntrantLoaded(self, baseRef, dbid, wasActive):
		"""createEntityFromDBID completion (baseapp.cpp:1106 signature).

		baseRef None = arbitration refused (someone else holds the dbid
		online) -- honest evidence, retried on the next sweep."""
		if baseRef is None:
			msg = f"ArenaMgr[{self.id}] PICKUP dbid={dbid} DENIED (custody held elsewhere)"
			evidenceLog(msg)
			return
		baseRef.arenaState = ARENA_STATE_ACTIVE
		baseRef._arenaInArena = True
		self._entrants[dbid] = baseRef
		self._deadlines[dbid] = int(ARENA_FAILSAFE_SECS / ARENA_POLL_SECS)
		# Custody lock: the shouldAutoLoad=1 write registers the
		# kbe_entitylog row under THIS group's uid before the DB row ever
		# reads ACTIVE, so the home custodian's one-shot probe always
		# finds the lock in place (no load-the-custodied-avatar race).
		baseRef.writeToDB(baseRef._onArenaCustodyPersisted, 1)
		baseRef.enterSpace(ARENA_SPACE_INDEX)
		msg = (f"ArenaMgr[{self.id}] ENTRANT dbid={dbid} name={baseRef.name} "
			   f"loaded -> arena space {ARENA_SPACE_INDEX} (custody held here)")
		evidenceLog(msg)

	def entrantReturned(self, dbid):
		"""Called by Avatar.onArenaKill after the round settles: the
		entity persisted and destroyed itself, drop the bookkeeping."""
		self._entrants.pop(dbid, None)
		self._deadlines.pop(dbid, None)
		msg = f"ArenaMgr[{self.id}] ROUND CLOSED dbid={dbid}"
		evidenceLog(msg)

	def _failsafeSweep(self):
		"""Fight drive + force-return sweep.

		Drive: the cell only pings once at onEnterSpace, so the referee
		re-pings every entrant here -- each push re-stamps aiTargetId and
		fires the base arena hook (reqGoto + reqAttack), which is how the
		radar-driven boss round actually starts and continues.

		Failsafe: force-return any entrant stuck past the deadline (death
		loop, radar silence): persist RETURNED + destroy so the home
		reload frees the custody."""
		for dbid in list(self._deadlines.keys()):
			ref = self._entrants.get(dbid)
			if ref is not None and not ref.isDestroyed and ref.cell is not None:
				try:
					ref.cell.reqRadarPing()
				except Exception as ex:
					msg = f"ArenaMgr[{self.id}] radar drive dbid={dbid} EXC {ex!r}"
					evidenceLog(msg)
			self._deadlines[dbid] -= 1
			ref = self._entrants.get(dbid)
			if ref is None or ref.isDestroyed:
				self._entrants.pop(dbid, None)
				self._deadlines.pop(dbid, None)
				continue
			if self._deadlines[dbid] > 0:
				continue
			msg = f"ArenaMgr[{self.id}] FAILSAFE force-return dbid={dbid}"
			evidenceLog(msg)
			ref.arenaState = ARENA_STATE_RETURNED
			ref._arenaInArena = False
			ref.writeToDB(ref._onArenaPersisted)
			self.entrantReturned(dbid)

	def onDestroy(self):
		DEBUG_MSG("ArenaMgr[%i].onDestroy" % self.id)
