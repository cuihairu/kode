# -*- coding: utf-8 -*-
import KBEngine
import cultivation
import quests
from KBEDebug import *
from DemoConsts import SECT_MAX_MEMBERS, SECT_BOARD_MAX


# Sect (DEMO-GAME-019) base side: roster carrier + sect channel broadcast slot.
# The bookkeeping for sect creation/join/leave is on the Avatar base (reqCreateSect etc., which edits members directly
# then writeToDB); this class only provides the capacity gate / member-ledger helpers and channel forwarding.
# DEMO-GAME-033 adds the rank face: promote/demote/kick/invite/setDept all
# judged by the cultivation permission matrix (pure functions, unit-pinned);
# the roster's MEMBER_INFO.rank/dept fields are the ledger this class edits.
# DEMO-GAME-034 adds the quest board: elder+ postings (PERM_ASSIGN_QUEST,
# already in the 033 matrix), members accept into their own Task instances.
class Sect(KBEngine.Entity):
	def full(self):
		return len(self.members) >= SECT_MAX_MEMBERS

	def hasMember(self, dbid):
		return self._findMember(dbid) is not None

	def _findMember(self, dbid):
		return next((m for m in self.members if m.get("dbid") == dbid), None)

	def addMember(self, info):
		self.members.append(dict(info))

	def removeMember(self, dbid):
		self.members = [m for m in self.members if m.get("dbid") != dbid]

	def _deny(self, action, actorDbid, targetDbid, reason):
		# Every rejection lands in the evidence log: the real-machine anchor
		# for "the permission matrix rejects unauthorized actors" (033).
		msg = "Sect[%i] %s DENY actor=%i target=%s reason=%s" % (
			self.databaseID, action, actorDbid,
			"none" if targetDbid is None else str(targetDbid), reason)
		evidenceLog(msg)

	def _guard(self, action, actorDbid, targetDbid=None):
		"""Common guard head: actor on the roster + target resolvable.

		Returns (actorEntry, targetEntry-or-None) or (None, None) after a
		DENY evidence line. Permission specifics stay in each action.
		"""
		actor = self._findMember(actorDbid)
		if actor is None:
			self._deny(action, actorDbid, targetDbid, "actor-not-in-roster")
			return (None, None)
		if targetDbid is None:
			return (actor, None)
		target = self._findMember(targetDbid)
		if target is None:
			self._deny(action, actorDbid, targetDbid, "target-not-in-roster")
			return (None, None)
		return (actor, target)

	def promote(self, actorDbid, targetDbid):
		"""Leader-only, one step up (elder ceiling: leader seat = transfer)."""
		actor, target = self._guard("PROMOTE", actorDbid, targetDbid)
		if actor is None:
			return
		if actorDbid == targetDbid:
			self._deny("PROMOTE", actorDbid, targetDbid, "self")
			return
		if not cultivation.sect_has_permission(actor.get("rank"), cultivation.PERM_PROMOTE):
			self._deny("PROMOTE", actorDbid, targetDbid, "denied")
			return
		newRank = cultivation.sect_promote_target(target.get("rank"))
		if newRank is None:
			self._deny("PROMOTE", actorDbid, targetDbid, "rank-bound")
			return
		oldRank = target.get("rank")
		target["rank"] = newRank
		self.writeToDB()
		msg = "Sect[%i] PROMOTE actor=%i target=%i rank=%s->%s" % (
			self.databaseID, actorDbid, targetDbid,
			cultivation.RANK_NAMES.get(oldRank, "?"),
			cultivation.RANK_NAMES.get(newRank, "?"))
		evidenceLog(msg)

	def demote(self, actorDbid, targetDbid):
		"""Leader-only, one step down (probation floor)."""
		actor, target = self._guard("DEMOTE", actorDbid, targetDbid)
		if actor is None:
			return
		if actorDbid == targetDbid:
			self._deny("DEMOTE", actorDbid, targetDbid, "self")
			return
		if not cultivation.sect_has_permission(actor.get("rank"), cultivation.PERM_PROMOTE):
			self._deny("DEMOTE", actorDbid, targetDbid, "denied")
			return
		newRank = cultivation.sect_demote_target(target.get("rank"))
		if newRank is None:
			self._deny("DEMOTE", actorDbid, targetDbid, "rank-bound")
			return
		oldRank = target.get("rank")
		target["rank"] = newRank
		self.writeToDB()
		msg = "Sect[%i] DEMOTE actor=%i target=%i rank=%s->%s" % (
			self.databaseID, actorDbid, targetDbid,
			cultivation.RANK_NAMES.get(oldRank, "?"),
			cultivation.RANK_NAMES.get(newRank, "?"))
		evidenceLog(msg)

	def kick(self, actorDbid, targetDbid):
		"""Kick by matrix: elder+ and strictly lower target; the leader cannot
		be kicked. A loaded target Avatar has its sect face reset."""
		actor, target = self._guard("KICK", actorDbid, targetDbid)
		if actor is None:
			return
		if actorDbid == targetDbid:
			self._deny("KICK", actorDbid, targetDbid, "self (use reqLeaveSect)")
			return
		ok, reason = cultivation.sect_can_kick(actor.get("rank"), target.get("rank"))
		if not ok:
			self._deny("KICK", actorDbid, targetDbid, reason)
			return
		self.removeMember(targetDbid)
		for e in KBEngine.entities.values():
			if getattr(e, "className", "") == "Avatar" and e.databaseID == targetDbid:
				e.sectId = 0
				e.sectName = ""
				break
		self.writeToDB()
		msg = "Sect[%i] KICK actor=%i target=%i members=%i" % (
			self.databaseID, actorDbid, targetDbid, len(self.members))
		evidenceLog(msg)

	def invite(self, actorDbid, targetDbid):
		"""Invite by matrix (elder+): enroll an online sect-less Avatar as a
		probation member. The demo enrolls directly (no accept step)."""
		actor = self._findMember(actorDbid)
		if actor is None:
			self._deny("INVITE", actorDbid, targetDbid, "actor-not-in-roster")
			return
		if not cultivation.sect_has_permission(actor.get("rank"), cultivation.PERM_INVITE):
			self._deny("INVITE", actorDbid, targetDbid, "denied")
			return
		target = None
		for e in KBEngine.entities.values():
			if getattr(e, "className", "") == "Avatar" and e.databaseID == targetDbid:
				target = e
				break
		if target is None:
			self._deny("INVITE", actorDbid, targetDbid, "target-offline")
			return
		if getattr(target, "sectId", 0):
			self._deny("INVITE", actorDbid, targetDbid, "target-in-sect")
			return
		if self.full() or self.hasMember(targetDbid):
			self._deny("INVITE", actorDbid, targetDbid, "sect-full-or-member")
			return
		self.addMember(target._memberInfo())
		target.sectId = self.databaseID
		target.sectName = self.name
		self.writeToDB()
		msg = "Sect[%i] INVITE actor=%i target=%i members=%i" % (
			self.databaseID, actorDbid, targetDbid, len(self.members))
		evidenceLog(msg)

	def setDept(self, actorDbid, targetDbid, dept):
		"""Assign a department (elder+ onto strictly lower members)."""
		dept = cultivation.normalize_dept(dept)
		actor, target = self._guard("SET-DEPT", actorDbid, targetDbid)
		if actor is None:
			return
		if actorDbid == targetDbid:
			self._deny("SET-DEPT", actorDbid, targetDbid, "self")
			return
		ok, reason = cultivation.sect_can_assign_dept(actor.get("rank"), target.get("rank"))
		if not ok:
			self._deny("SET-DEPT", actorDbid, targetDbid, reason)
			return
		target["dept"] = dept
		self.writeToDB()
		deptHead = cultivation.sect_is_dept_leader(target)
		msg = "Sect[%i] SET-DEPT actor=%i target=%i dept=%s deptLeader=%s" % (
			self.databaseID, actorDbid, targetDbid,
			cultivation.DEPT_NAMES.get(dept, "none"), "yes" if deptHead else "no")
		evidenceLog(msg)

	# ---- Quest board (DEMO-GAME-034) ----

	def postQuest(self, actorDbid, defId):
		"""Post a catalog definition onto the board: elder+ by the 033
		matrix (PERM_ASSIGN_QUEST), known definition, board capacity gate.
		Posting is idempotent per definition (one slot per defId)."""
		actor = self._findMember(actorDbid)
		if actor is None:
			self._deny("QUEST-POST", actorDbid, None, "actor-not-in-roster")
			return
		if quests.quest_def(defId) is None:
			self._deny("QUEST-POST", actorDbid, None, "unknown-quest")
			return
		if not cultivation.sect_has_permission(actor.get("rank"), cultivation.PERM_ASSIGN_QUEST):
			self._deny("QUEST-POST", actorDbid, None, "denied")
			return
		if next((e for e in self.questBoard if e.get("defId") == defId), None) is not None:
			self._deny("QUEST-POST", actorDbid, None, "already-posted")
			return
		if len(self.questBoard) >= SECT_BOARD_MAX:
			self._deny("QUEST-POST", actorDbid, None, "board-full")
			return
		self.questBoard = self.questBoard + [{"defId": defId, "posterDbid": actorDbid}]
		self.writeToDB()
		msg = (f"Sect[{self.databaseID}] QUEST POST actor={actorDbid} def={defId} "
			f"board={len(self.questBoard)}")
		evidenceLog(msg)
		self._broadcastBoard()

	def postNpcQuest(self, defId):
		"""Hall-official posting (DEMO-GAME-035): the sect quest-hall NPC
		publishes its catalog quest onto the board. No roster face on
		purpose -- the NPC is the quest hall office itself, and
		posterDbid=0 marks the official slot (member posts keep their
		dbid). Guards mirror postQuest: known sect-class definition,
		board capacity, one slot per defId."""
		entry = quests.quest_def(defId)
		if entry is None or entry["category"] != quests.QUEST_SECT:
			self._deny("NPC-QUEST-POST", 0, None, "unknown-quest")
			return
		if next((e for e in self.questBoard if e.get("defId") == defId), None) is not None:
			self._deny("NPC-QUEST-POST", 0, None, "already-posted")
			return
		if len(self.questBoard) >= SECT_BOARD_MAX:
			self._deny("NPC-QUEST-POST", 0, None, "board-full")
			return
		self.questBoard = self.questBoard + [{"defId": defId, "posterDbid": 0}]
		self.writeToDB()
		msg = (f"Sect[{self.databaseID}] NPC QUEST POST def={defId} "
			f"poster=hall-official board={len(self.questBoard)}")
		evidenceLog(msg)
		self._broadcastBoard()

	def _broadcastBoard(self):
		"""Board-change push to every loaded member client (same relay
		shape as the sect chat channel)."""
		for e in KBEngine.entities.values():
			if getattr(e, "className", "") != "Avatar":
				continue
			if getattr(e, "sectId", 0) != self.databaseID:
				continue
			client = getattr(e, "client", None)
			if client is None:
				continue
			client.onQuestBoardUpdated(len(self.questBoard))

	def board_def_ids(self):
		return [e.get("defId") for e in self.questBoard]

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
