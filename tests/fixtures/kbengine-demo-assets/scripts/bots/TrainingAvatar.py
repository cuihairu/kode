# -*- coding: utf-8 -*-
# Client entity for the bots-side TrainingAvatar (placeholder for the training-ground model; the real engine chain does not drive it).
import KBEngine
from KBEDebug import *


class TrainingAvatar(KBEngine.Entity):
	def __init__(self):
		KBEngine.Entity.__init__(self)

	def onBattleResult(self, code, value):
		"""
		Client method.(TrainingAvatar.def ClientMethods)
		"""
		DEBUG_MSG("bots TrainingAvatar.onBattleResult: %i %i" % (code, value))
