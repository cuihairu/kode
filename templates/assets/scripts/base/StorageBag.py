# -*- coding: utf-8 -*-
import KBEngine
from KBEDebug import *

import containers


class StorageBag(KBEngine.Entity):
	"""Container tier "bag" (DEMO-GAME-038).

	12-slot item-family entity (def Parent=Item): the avatar creates it
	locally with the owner dbid, writeToDB(shouldAutoLoad) lands the
	tbl_StorageBag row plus one tbl_StorageBag_contents child row per
	stack, and the engine EntityAutoLoader restores the row at boot --
	the restart replay face. Store/take gating lives in the avatar's
	ContainerKeeper face over the shared rules (common/containers.py);
	this entity just carries the persisted row."""

	def __init__(self):
		KBEngine.Entity.__init__(self)
		if not getattr(self, "capacity", 0):
			self.capacity = containers.tier_capacity("bag")
		msg = (f"StorageBag[{self.id}] created owner={self.ownerDbid} "
			   f"capacity={self.capacity} contents={len(self.contents)}")
		evidenceLog(msg)

	def onDestroy(self):
		DEBUG_MSG(f"StorageBag[{self.id}].onDestroy dbid={self.databaseID}")
