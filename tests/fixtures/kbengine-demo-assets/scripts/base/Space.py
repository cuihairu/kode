# -*- coding: utf-8 -*-
import KBEngine
from KBEDebug import *


class Space(KBEngine.Entity):
	def __init__(self):
		KBEngine.Entity.__init__(self)
		INFO_MSG("Space[%i] created (index=%s), creating cell in a new space..." % (self.id, getattr(self, "spaceIndex", 0)))
		# Create a new space on the cellapp and put this entity's cell into it;
		# Afterwards the Avatar joins the same space via createCellEntity(self.cell)
		self.createCellEntityInNewSpace(0)

	def onGetCell(self):
		"""
		KBEngine method.
		cell partially created: space is available
		"""
		INFO_MSG("Space[%i].onGetCell: space established (index=%s)" % (self.id, getattr(self, "spaceIndex", 0)))
		msg = "Space[%i].onGetCell: space established (index=%s)" % (self.id, getattr(self, "spaceIndex", 0))
		evidenceLog(msg)

	def onLoseCell(self):
		"""
		KBEngine method.
		cell partially lost
		"""
		DEBUG_MSG("Space[%i].onLoseCell" % self.id)

	def onDestroy(self):
		"""
		KBEngine method.
		"""
		DEBUG_MSG("Space[%i].onDestroy" % self.id)
