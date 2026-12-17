# -*- coding: utf-8 -*-
import KBEngine
import KodeHotReload
from KBEDebug import *


# Space registry (module level): inside the baseapp, Account.reqCreateAvatar uses it to fetch the Space base entity.
# Entities in the same baseapp process share this module; it lives as long as the process.
spaceByIndex = {}
__reload_preserve__ = ("spaceByIndex",)


class Spaces(KBEngine.Entity):
	def __init__(self):
		KBEngine.Entity.__init__(self)
		INFO_MSG("Spaces[%i] created, building demo spaces..." % self.id)
		msg = "Spaces[%i] created (baseapp)" % self.id
		INFO_MSG(msg)
		# Mini ARPG: a single world space (index 1); add more indexes here when extending to multiple spaces.
		# DEMO-GAME-020 instance slot: sect maps are keyed by spaceIndex=1000+sectDbid
		# (SECT_SPACE_INDEX_BASE), created lazily; the persistent world space is not pre-built.
		self.createSpace(1)
		# Hot-reload receiver heartbeat: an idle baseapp main loop holds the GIL and starves the HTTP daemon thread;
		# a persistent entity timer gives the main loop a periodic Python window (contract in KodeHotReload)
		KodeHotReload.ensure_heartbeat(self)

	def onTimer(self, timerID, userArg):
		"""
		KBEngine method. (hot-reload receiver heartbeat delegate, see KodeHotReload.ensure_heartbeat)
		"""
		KodeHotReload.on_entity_timer(self, timerID, userArg)

	def createSpace(self, spaceIndex, spaceKind=0, partyId=0,
			challengeOwnerId=0, challengeMode=0, challengeBossHp=0):
		"""
		KBEngine method.
		Create a space: build the Space base entity locally; its __init__ calls createCellEntityInNewSpace
		to open a new space on a cellapp; once the space is ready it is registered in the module registry.
		spaceKind rides the def property (0=world, 1=dungeon, 2=arena); partyId
		owning party entity id (dungeon instances only, 0 = none); the
		base tells its cell through setupArena (Space.def CellMethods).
		"""
		space = KBEngine.createEntityLocally("Space", {
			"spaceIndex": spaceIndex, "spaceKind": spaceKind, "partyId": partyId,
			"challengeOwnerId": challengeOwnerId, "challengeMode": challengeMode,
			"challengeBossHp": challengeBossHp,
		})
		if space is None:
			ERROR_MSG("Spaces[%i].createSpace: create Space(%i) failed" % (self.id, spaceIndex))
			return None
		spaceByIndex[spaceIndex] = space
		INFO_MSG("Spaces[%i].createSpace: index=%i -> Space[%i] registered" % (self.id, spaceIndex, space.id))
		return space

	def onDestroy(self):
		"""
		KBEngine method.
		"""
		DEBUG_MSG("Spaces[%i].onDestroy" % self.id)
		KodeHotReload.stop_heartbeat(self)
		spaceByIndex.clear()
