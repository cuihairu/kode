# -*- coding: utf-8 -*-
import KBEngine
from KBEDebug import *
from DemoConsts import SECT_MAX_MEMBERS


# Sect (DEMO-GAME-019) base side: roster carrier + sect channel broadcast slot.
# The bookkeeping for sect creation/join/leave is on the Avatar base (reqCreateSect etc., which edits members directly
# then writeToDB); this class only provides the capacity gate / member-ledger helpers and channel forwarding.
class Sect(KBEngine.Entity):
	def full(self):
		return len(self.members) >= SECT_MAX_MEMBERS

	def hasMember(self, dbid):
		return next((m for m in self.members if m.get("dbid") == dbid), None) is not None

	def addMember(self, info):
		self.members.append(dict(info))

	def removeMember(self, dbid):
		self.members = [m for m in self.members if m.get("dbid") != dbid]

	def broadcast(self, senderName, text):
		"""
		Sect channel: forward a message to the clients of all locally loaded members
		(A base-only entity has no ALL_CLIENTS side; broadcast is relayed through members' Avatar.client).
		"""
		for e in KBEngine.entities.values():
			if getattr(e, "className", "") != "Avatar":
				continue
			if e.databaseID != getattr(self, "leaderDbid", 0) and not self.hasMember(e.databaseID):
				continue
			if getattr(e, "sectId", 0) != self.databaseID:
				continue
			client = getattr(e, "client", None)
			if client is None:
				continue
			client.onSectChat(senderName, text)
		msg = "Sect[%i] CHAT from=%s len=%i members=%i" % (
			self.databaseID, senderName, len(text), len(self.members),
		)
		evidenceLog(msg)

	def onWriteToDB(self, *args):
		"""
		KBEngine method. DB-write registration anchor (dbid is assigned at this point, same as the Item/Pet case;
		The child table tbl_Sect_members is written alongside members ARRAY Persistent).
		"""
		msg = "Sect[%i] SAVED dbid=%i name=%s leader=%i members=%i" % (
			self.id, self.databaseID, self.name, self.leaderDbid, len(self.members),
		)
		evidenceLog(msg)
