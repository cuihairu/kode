# -*- coding: utf-8 -*-
import KBEngine
import quests
from KBEDebug import *


# Task (DEMO-GAME-034) base side: the live quest instance. All judgment
# (gates, rewards math) lives in the pure quest module; this class only
# carries state and lands every transition in the evidence log.
class Task(KBEngine.Entity):
	def __init__(self):
		KBEngine.Entity.__init__(self)
		msg = (f"Task[{self.id}] CREATE def={self.defId} category={self.category} "
			f"owner={self.ownerDbid} assigner={self.assignerDbid} goal={quests.GOAL_NAMES.get(self.goalType, '?')}"
			f"x{self.goalCount} progress={self.progress} state={self.state}")
		INFO_MSG(msg)

	def addProgress(self, delta):
		"""Increment hook (kill goals). Progress past goalCount clamps."""
		if self.state != quests.STATE_ACCEPTED:
			return
		if quests.progress_on_kill(self.goalType) <= 0:
			return
		self.progress = min(self.progress + delta, self.goalCount)
		self._syncProgress()

	def setProgress(self, value):
		"""Absolute snapshot (realm goals: progress = current realm)."""
		if self.state != quests.STATE_ACCEPTED:
			return
		if self.goalType != quests.GOAL_REALM:
			return
		self.progress = max(self.progress, value)
		self._syncProgress()

	def _syncProgress(self):
		ready = quests.quest_ready(self.goalType, self.progress, self.goalCount)
		if ready:
			self.state = quests.STATE_READY
		self.writeToDB(None, 1)
		msg = (f"Task[{self.id}] PROGRESS def={self.defId} owner={self.ownerDbid} "
			f"progress={self.progress}/{self.goalCount} state={self.state}")
		INFO_MSG(msg)

	def setCaravanProgress(self, progress):
		"""Persist caravan checkpoints; READY means automatic delivery may settle."""
		if (self.goalType != quests.GOAL_ESCORT
				or self.state != quests.STATE_ACCEPTED):
			return
		self.progress = min(max(int(progress), self.progress), self.goalCount)
		if quests.quest_ready(self.goalType, self.progress, self.goalCount):
			self.state = quests.STATE_READY

		def onSaved(success, _task):
			if not success or self.state != quests.STATE_READY:
				return
			owner = next((entity for entity in KBEngine.entities.values()
					if getattr(entity, "className", "") == "Avatar"
					and int(getattr(entity, "databaseID", 0) or 0) == int(self.ownerDbid)), None)
			if owner is not None:
				owner.onCaravanReady(self.databaseID)

		self.writeToDB(onSaved, 1)

	def markDelivered(self):
		"""Delivery settlement: row removed (history lives in the evidence
		log and the client push), entity tears down. Engine delete face
		(baseapp/entity.cpp:625) is the destroy() keyword form
		destroy(deleteFromDB=True) -- there is no standalone deleteFromDB
		method on base entities; the delete branch wins and skips the
		final write path."""
		self.state = quests.STATE_DELIVERED
		msg = (f"Task[{self.id}] DELIVERED def={self.defId} owner={self.ownerDbid} "
			f"progress={self.progress}/{self.goalCount}")
		INFO_MSG(msg)
		self.destroy(True)
