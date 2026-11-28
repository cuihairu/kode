# -*- coding: utf-8 -*-
import KBEngine
from KBEDebug import *


# Item entity (DEMO-GAME-014): base-only persistence, the fourth entity form.
# Creation paths: equipment inventory insertion (060) / mail attachment (037); creation immediately writes to tbl_Item via writeToDB,
# Only attach the entry to the owner's roster after the DB-write callback fills in dbid (the engine assigns dbid in dbmgr during
# DB-write registration; reading dbid at entity creation always yields 0).
class Item(KBEngine.Entity):
	def __init__(self):
		KBEngine.Entity.__init__(self)

	def onWriteToDB(self, *args):
		"""
		KBEngine method. DB-write success registration; leave an anchor for grepping on a real machine (dbid is assigned at this point).
		"""
		msg = "Item[%i] SAVED dbid=%i itemId=%i count=%i owner=%i" % (
			self.id, self.databaseID, self.itemId, self.count, self.ownerDbid,
		)
		evidenceLog(msg)
