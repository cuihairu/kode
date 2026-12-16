# -*- coding: utf-8 -*-
import KBEngine
from KBEDebug import *

import bounties


BOUNTY_RESULT_FAILED = 0
BOUNTY_RESULT_POSTED = 1
BOUNTY_RESULT_ACCEPTED = 2
BOUNTY_RESULT_PROGRESS = 3
BOUNTY_RESULT_READY = 4
BOUNTY_RESULT_PAID = 5


class Bounty(KBEngine.Entity):
	"""Persistent one-monster-kill contract with escrowed gold reward."""

	def __init__(self):
		KBEngine.Entity.__init__(self)

	def _avatar(self, dbid):
		for entity in KBEngine.entities.values():
			if (getattr(entity, "className", "") == "Avatar"
					and int(getattr(entity, "databaseID", 0) or 0) == int(dbid)):
				return entity
		return None

	def _result(self, dbid, result):
		avatar = self._avatar(dbid)
		if avatar is not None and avatar.client is not None:
			avatar.client.onBountyResult(result, self.databaseID)

	def pushTo(self, avatar):
		if avatar is not None and avatar.client is not None:
			avatar.client.onBountyPosted(
				self.databaseID, self.posterName, self.description,
				self.rewardGold, self.status, self.killProgress)

	def broadcastBoard(self):
		for entity in KBEngine.entities.values():
			if getattr(entity, "className", "") == "Avatar":
				self.pushTo(entity)

	def onBountyKill(self, killerDbid):
		"""Advance an accepted contract by one Monster kill."""
		if self.status != 1 or int(killerDbid) != int(self.acceptorDbid):
			return
		old_progress, old_status = self.killProgress, self.status
		self.killProgress = min(bounties.TARGET_KILLS, old_progress + 1)
		if self.killProgress >= bounties.TARGET_KILLS:
			self.status = 2

		def onSaved(success, saved):
			if not success:
				self.killProgress, self.status = old_progress, old_status
				ERROR_MSG("Bounty[%i] kill progress write failed" % self.id)
				return
			self._result(killerDbid,
				BOUNTY_RESULT_READY if self.status == 2 else BOOUNTY_RESULT_PROGRESS)
			self.broadcastBoard()
			INFO_MSG("Bounty[%i] progress=%i/%i status=%i" % (
				self.id, self.killProgress, bounties.TARGET_KILLS, self.status))

		self.writeToDB(onSaved, 1)

	def onBountyPaid(self, acceptorDbid, ok):
		"""Consume a reserved reward only after the cell confirms delivery."""
		if self.status != 3 or int(acceptorDbid) != int(self.acceptorDbid):
			return
		if not ok:
			self.status = 2
			self.writeToDB()
			self._result(acceptorDbid, BOUNTY_RESULT_FAILED)
			self.broadcastBoard()
			return
		avatar = self._avatar(acceptorDbid)
		if avatar is not None and getattr(avatar, "acceptedBountyId", 0) == self.databaseID:
			avatar.acceptedBountyId = 0
			avatar.writeToDB()
		self._result(acceptorDbid, BOUNTY_RESULT_PAID)
		self.status = 4
		self.broadcastBoard()
		INFO_MSG("Bounty[%i] paid acceptor=%i reward=%i" % (
			self.id, acceptorDbid, self.rewardGold))
		self.destroy(True)
