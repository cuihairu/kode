# -*- coding: utf-8 -*-
import KBEngine
import cultivation
from KBEDebug import *
from DemoConsts import (
    DEMO_PET_ASSIST_RANGE,
    DEMO_PET_DAMAGE,
    DEMO_PET_FOLLOW_DIST,
    DEMO_PET_VELOCITY,
)


# Pet (DEMO-GAME-017) cell side: follow (walk toward the pet_follow_point when the owner is out of range)
# pet_follow_point target) + assist (pick the nearest living Monster near the owner and attack;
# Damage records attacker=ownerEntityId, and kill rewards go to the owner via the existing path).
TIMER_THINK = 1


class Pet(KBEngine.Entity):
	TIMER_PET_THINK = 1

	def __init__(self):
		KBEngine.Entity.__init__(self)
		self.addTimer(0.5, 0.5, self.TIMER_PET_THINK)

	def _owner(self):
		return KBEngine.entities.get(getattr(self, "ownerEntityId", 0))

	def onTimer(self, timerID, userArg):
		"""
		KBEngine method. (pet heartbeat: follow + assist)
		"""
		if userArg != self.TIMER_PET_THINK:
			return
		owner = self._owner()
		if owner is None:
			return
		ownerPos = (owner.position.x, owner.position.y, owner.position.z)
		myPos = (self.position.x, self.position.y, self.position.z)
		distOwner = ((ownerPos[0] - myPos[0]) ** 2
			+ (ownerPos[1] - myPos[1]) ** 2
			+ (ownerPos[2] - myPos[2]) ** 2) ** 0.5
		if distOwner > DEMO_PET_FOLLOW_DIST:
			point = cultivation.pet_follow_point(ownerPos, myPos)
			self.moveToPoint(point, DEMO_PET_VELOCITY, 0.0, None, True, False)
			return
		# Assist: nearest living Monster within the owner's radius (records attacker=owner, rewards go to the owner)
		best, bestDist = None, None
		for e in self.entitiesInRange(DEMO_PET_ASSIST_RANGE, "Monster"):
			if getattr(e, "className", "") != "Monster":
				continue
			if getattr(e, "hp", 0) <= 0:
				continue
			dx = self.position.x - e.position.x
			dz = self.position.z - e.position.z
			d = (dx * dx + dz * dz) ** 0.5
			if bestDist is None or d < bestDist:
				best, bestDist = e, d
		if best is not None:
			best.receiveDamage(DEMO_PET_DAMAGE, self.ownerEntityId)
			msg = "Pet[%i] ASSIST hit Monster[%i] dmg=%i for owner=%i" % (
				self.id, best.id, DEMO_PET_DAMAGE, self.ownerEntityId,
			)
			evidenceLog(msg)
