# -*- coding: utf-8 -*-
import KBEngine
from KBEDebug import *

import containers


class SpatialRing(KBEngine.Entity):
	"""Container tier "ring" (DEMO-GAME-038).

	4-slot item-family entity (def Parent=Item) -- the small tier, the
	drill's capacity anchor. Same persistence face as StorageBag:
	writeToDB(shouldAutoLoad) lands tbl_SpatialRing plus
	tbl_SpatialRing_contents child rows; the engine EntityAutoLoader
	restores the row at boot."""

	def __init__(self):
		KBEngine.Entity.__init__(self)
		if not getattr(self, "capacity", 0):
			self.capacity = containers.tier_capacity("ring")
		msg = (f"SpatialRing[{self.id}] created owner={self.ownerDbid} "
			   f"capacity={self.capacity} contents={len(self.contents)}")
		evidenceLog(msg)

	def onDestroy(self):
		DEBUG_MSG(f"SpatialRing[{self.id}].onDestroy dbid={self.databaseID}")
