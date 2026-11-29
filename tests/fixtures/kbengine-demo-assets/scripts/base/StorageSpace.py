# -*- coding: utf-8 -*-
import KBEngine
from KBEDebug import *

import containers


class StorageSpace(KBEngine.Entity):
	"""Container tier "space" (DEMO-GAME-038).

	40-slot item-family entity (def Parent=Item) -- the large tier. The
	drill leaves a durable stack here so the next boot's reopen proves
	the restart replay. Same persistence face as StorageBag:
	writeToDB(shouldAutoLoad) lands tbl_StorageSpace plus
	tbl_StorageSpace_contents child rows."""

	def __init__(self):
		KBEngine.Entity.__init__(self)
		if not getattr(self, "capacity", 0):
			self.capacity = containers.tier_capacity("space")
		msg = (f"StorageSpace[{self.id}] created owner={self.ownerDbid} "
			   f"capacity={self.capacity} contents={len(self.contents)}")
		evidenceLog(msg)

	def onDestroy(self):
		DEBUG_MSG(f"StorageSpace[{self.id}].onDestroy dbid={self.databaseID}")
