# -*- coding: utf-8 -*-
import KBEngine
import cultivation
from KBEDebug import *


# Formation (DEMO-GAME-018) cell side: static formation heartbeat.
# gather (spirit-gathering formation): heals cultivators inside the ring each tick (value = FORMATION_TYPES[1]);
# bind (spirit-binding formation): passive formation; its slow factor is consumed by Monster think scanning (not touched here).
# Healing has no cap here: attrs lives on the BASE side (maxHp on the base), cell only applies small heals.
TIMER_RING = 1


class Formation(KBEngine.Entity):
	def __init__(self):
		KBEngine.Entity.__init__(self)
		self.addTimer(1.0, 1.0, TIMER_RING)

	def onTimer(self, timerID, userArg):
		"""
		KBEngine method. (formation heartbeat: gather healing ring)
		"""
		if userArg != TIMER_RING:
			return
		kind = getattr(self, "kind", "gather")
		spec = cultivation.FORMATION_TYPES.get(kind)
		if spec is None or kind != "gather":
			return
		radius, heal = spec
		healed = []
		# entitiesInRange matches by utype: Monster hits same-family entities via <Parent> Avatar,
		# so className filtering is mandatory (real-device case: same-family entities picking each other and killing one another).
		for e in self.entitiesInRange(radius, "Avatar"):
			if getattr(e, "className", "") != "Avatar":
				continue
			if getattr(e, "hp", 0) <= 0:
				continue
			e.hp = e.hp + heal
			healed.append(e.id)
		if healed:
			msg = "Formation[%i] GATHER ring heal hp+%i targets=%s radius=%.1f" % (
				self.id, heal, healed, radius,
			)
			evidenceLog(msg)
