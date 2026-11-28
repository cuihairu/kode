# -*- coding: utf-8 -*-
import KBEngine
from KBEDebug import *
from Item import Item
from cultivation import GEM_SLOTS


# Equipment (DEMO-GAME-015/048): script mirror inheritance of Parent=Item
# (same convention as Monster(Avatar): engine checkDefMethod requires methods merged from the parent def
# to be reachable on the child script class; script inheritance lets them resolve via MRO).
# Storage slots = equipment roster / equipped slots (equipSlots); gem socket cap GEM_SLOTS.
class Equipment(Item):
	def __init__(self):
		Item.__init__(self)

	def onSocketGem(self, gemInfo):
		"""
		Base method. (Equipment.def BaseMethods, internal surface forwarded by the Avatar base)
		Embed a gem: append a GEM_INFO entry within the socket cap; on success the caller recomputes the attrs composite.
		"""
		if len(self.gems) >= GEM_SLOTS:
			WARNING_MSG("Equipment[%i].onSocketGem: slots full (%i)" % (self.id, GEM_SLOTS))
			return
		self.gems.append(dict(gemInfo))
		msg = "Equipment[%i] SOCKET gem itemId=%i level=%i attrType=%i attrValue=%i slots=%i" % (
			self.id, gemInfo.get("gemId", 0), gemInfo.get("level", 0),
			gemInfo.get("attrType", 0), gemInfo.get("attrValue", 0), len(self.gems),
		)
		evidenceLog(msg)

	def onUnsocketGem(self, gemIndex):
		"""
		Base method. (Equipment.def BaseMethods, internal surface forwarded by the Avatar base)
		Remove a gem: drop the entry by index (demo scale: the gem dissolves and is not returned to the bag); on success the caller recomputes.
		"""
		if gemIndex >= len(self.gems):
			WARNING_MSG("Equipment[%i].onUnsocketGem: bad index %i" % (self.id, gemIndex))
			return
		gem = self.gems[gemIndex]
		self.gems = [g for i, g in enumerate(self.gems) if i != gemIndex]
		msg = "Equipment[%i] UNSOCKET index=%i attrType=%i attrValue=%i slots=%i" % (
			self.id, gemIndex, gem.get("attrType", 0), gem.get("attrValue", 0), len(self.gems),
		)
		evidenceLog(msg)
