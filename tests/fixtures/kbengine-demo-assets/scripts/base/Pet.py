# -*- coding: utf-8 -*-
import KBEngine
from KBEDebug import *


# Pet (DEMO-GAME-017) base side: DB-write anchor + summon carrier.
# The cell side (follow/assist) lives in cell/Pet.py; the summon flow is driven by the Avatar base
# (Set ownerEntityId in the createEntityFromDB callback, then call createCellEntity).
class Pet(KBEngine.Entity):
	def __init__(self):
		KBEngine.Entity.__init__(self)

	def onWriteToDB(self, *args):
		"""
		KBEngine method. DB-write registration anchor (dbid is assigned at this point, same as Item.onWriteToDB).
		"""
		msg = "Pet[%i] SAVED dbid=%i name=%s owner=%i" % (
			self.id, self.databaseID, self.name, self.ownerDbid,
		)
		evidenceLog(msg)
