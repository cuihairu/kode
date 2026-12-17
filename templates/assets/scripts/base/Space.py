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
		INFO_MSG(msg)
		# DEMO-GAME-036: arena spaces (spaceKind=2) swap the world spawn
		# roster for the boss table. The call must land before the cell's
		# deferred spawn timer (0.1s) reads the flag.
		if (getattr(self, "spaceKind", 0) == 0 and getattr(self, "spaceIndex", 0) == 1
				and self.cell is not None):
			self.cell.setupWorldBoss()
		if 4 <= getattr(self, "spaceKind", 0) <= 7 and self.cell is not None:
			self.cell.setupChallenge(self.challengeOwnerId, self.challengeMode, self.challengeBossHp)
			owner = KBEngine.entities.get(self.challengeOwnerId)
			if owner is not None and getattr(owner, "className", "") == "Avatar":
				owner.onChallengeSpaceReady(self.spaceIndex)
		if getattr(self, "spaceKind", 0) == 3 and self.cell is not None:
			self.cell.setupMaze(self.spaceIndex)
			INFO_MSG("Space[%i].onGetCell: maze kind -> cell setupMaze" % self.id)
		if getattr(self, "spaceKind", 0) == 2 and self.cell is not None:
			self.cell.setupArena()
			msg = f"Space[{self.id}].onGetCell: arena kind -> cell setupArena"
			INFO_MSG(msg)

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
