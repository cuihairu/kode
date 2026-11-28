# -*- coding: utf-8 -*-
import KBEngine
import cultivation
from KBEDebug import *


# Formation (DEMO-GAME-018) base side: self-destructs when its duration expires. Cell placement is driven by
# the Avatar base with a delay (TIMER_FORMATION_PLACE, following the Space slot-creation convention).
# 023 real-device case: destroy() on an entity with a cell is rejected by the engine ("has a cell, please
# destroyCellEntity() first"); destroy the cell first, then delay one tick before destroying the base half.
TIMER_ID_EXPIRE = 1
TIMER_ID_DESTROY = 2


class Formation(KBEngine.Entity):
	def __init__(self):
		KBEngine.Entity.__init__(self)
		self.addTimer(cultivation.FORMATION_DURATION, 0, TIMER_ID_EXPIRE)

	def onTimer(self, timerID, userArg):
		"""
		KBEngine method. (formation expiry: rule core cultivation.formation_expired)
		"""
		if userArg == TIMER_ID_EXPIRE:
			# kind travels over the cellData channel (CELL_PUBLIC attributes have no base-side descriptor).
			kind = "?"
			try:
				kind = self.cellData.get("kind", "?")
			except AttributeError:
				pass
			msg = "Formation[%i] EXPIRE kind=%s owner=%i (lifetime %.1fs)" % (
				self.id, kind, getattr(self, "ownerId", 0),
				cultivation.FORMATION_DURATION,
			)
			evidenceLog(msg)
			if self.cell is not None:
				self.destroyCellEntity()
				self.addTimer(0.5, 0, TIMER_ID_DESTROY)
				return
			self.destroy()
			return
		if userArg == TIMER_ID_DESTROY:
			if self.cell is None:
				self.destroy()

	def onDestroy(self):
		"""
		KBEngine method.
		"""
		DEBUG_MSG("Formation[%i].onDestroy" % self.id)
