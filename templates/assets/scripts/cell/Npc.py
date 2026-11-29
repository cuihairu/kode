# -*- coding: utf-8 -*-
import KBEngine
import npcs
from KBEDebug import *


# Npc (DEMO-GAME-035): cell-only static presence entity. No AI timers,
# no combat face -- it never attacks and never moves. Dialogue and quest
# offers are judged by the pure catalog in common/npcs.py; replies go
# back to the caller's Avatar cell via direct same-process entity calls
# (the established receiveDamage pattern -- the demo runs a single
# cellapp). npcKind carries the catalog key (spawn table sets it).
class Npc(KBEngine.Entity):
	def __init__(self):
		KBEngine.Entity.__init__(self)
		msg = "Npc[%i] created kind=%s pos=(%.1f,%.1f,%.1f)" % (
			self.id, getattr(self, "npcKind", ""),
			self.position.x, self.position.y, self.position.z,
		)
		evidenceLog(msg)

	def onTalk(self, callerId):
		"""
		KBEngine method.(Npc.def CellMethods, DEMO-GAME-035 dialogue face)
		Catalog lookup -> reply the text body onto the caller's Avatar cell
		(NpcTalker.onNpcTalkReply), which relays through the Avatar base to
		the client (cell -> base -> client: the bots-process push chain).
		"""
		text = npcs.talk_text(getattr(self, "npcKind", ""))
		caller = KBEngine.entities.get(callerId)
		if text is None or caller is None:
			DEBUG_MSG("Npc[%i].onTalk: unknown kind or caller gone (%i)" % (self.id, callerId))
			return
		msg = "Npc[%i] TALK caller=Avatar[%i] kind=%s" % (self.id, callerId, self.npcKind)
		evidenceLog(msg)
		caller.onNpcTalkReply(self.id, text)

	def onOfferRequest(self, callerId, defId):
		"""
		KBEngine method.(Npc.def CellMethods, DEMO-GAME-035 quest offer face)
		Catalog gate (npcs.offer_check: known NPC + offered def + quest
		class matches the kind) -> reply onto the caller's Avatar cell;
		the base side settles world offers (direct accept) and hall offers
		(sect board post).
		"""
		ok, reason = npcs.offer_check(getattr(self, "npcKind", ""), defId)
		caller = KBEngine.entities.get(callerId)
		if caller is None:
			DEBUG_MSG("Npc[%i].onOfferRequest: caller gone (%i)" % (self.id, callerId))
			return
		msg = "Npc[%i] OFFER caller=Avatar[%i] def=%s ok=%i reason=%s" % (
			self.id, callerId, defId, 1 if ok else 0, reason,
		)
		evidenceLog(msg)
		caller.onNpcOfferReply(self.id, defId, 1 if ok else 0, reason)
