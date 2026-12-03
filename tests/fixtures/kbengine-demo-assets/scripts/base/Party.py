# -*- coding: utf-8 -*-
import KBEngine
import party_core
from KBEDebug import *
from DemoConsts import (
    LOOT_FREE_FOR_ALL,
    LOOT_LEADER_ASSIGN,
    LOOT_ROUND_ROBIN,
    PARTY_DUNGEON_POLL_SECS,
    PARTY_DUNGEON_POLL_TRIES,
    PARTY_SPACE_INDEX_BASE,
)
from Spaces import spaceByIndex

TIMER_DUNGEON_READY = 1


class Party(KBEngine.Entity):
	"""Party + dungeon session (DEMO-GAME-049): base-only, NOT persistent.

	One transient entity per party (members ride PARTY_INFO rows). The
	dungeon is a dedicated Space instance (spaceKind=1) created per party
	once the start vote is unanimous, so restarts dissolve parties by
	design. Loot rule = party property (lootMode); the cell applies it to
	every dungeon kill (party_core.loot_receiver).

	All judgment that does not need a live scan lives in party_core
	(roster helpers, vote tally, loot routing) and is pytest-pinned.
	"""

	def __init__(self):
		KBEngine.Entity.__init__(self)
		self.state = party_core.STATE_FORMING
		self.lootMode = LOOT_ROUND_ROBIN
		self.dungeonSpaceId = 0
		self._votes = {}
		self._pollTries = 0
		msg = (f"Party[{self.id}] created leader={self.leaderDbid} "
			f"name={self.leaderName} loot={self.lootMode}")
		INFO_MSG(msg)

	# ---- roster helpers ----

	def _memberAvatar(self, dbid):
		"""Locally loaded Avatar base of a roster member (None = offline)."""
		for e in KBEngine.entities.values():
			if getattr(e, "className", "") != "Avatar":
				continue
			if e.databaseID == dbid:
				return e
		return None

	def _memberEntityIds(self):
		"""Roster baseapp entity ids (cell mirrors share the id): the
		setupDungeon + loot-router receiver keys."""
		ids = []
		for m in self.members:
			avatar = self._memberAvatar(m.get("dbid", 0))
			if avatar is not None:
				ids.append(avatar.id)
		return ids

	def _pushRoster(self):
		"""Broadcast the roster to every member's client (base relay: a
		base-only entity has no ALL_CLIENTS side). The base-side receive
		counter is the telnet-readable delivery ledger."""
		for m in self.members:
			avatar = self._memberAvatar(m.get("dbid", 0))
			if avatar is None or getattr(avatar, "client", None) is None:
				continue
			avatar._partyRosterRecv = getattr(avatar, "_partyRosterRecv", 0) + 1
			avatar.client.onPartyRoster(self.members)
		msg = (f"Party[{self.id}] ROSTER push members="
			f"{[(m['dbid'], m.get('role')) for m in self.members]}")
		INFO_MSG(msg)

	def _deny(self, action, actorDbid, reason):
		msg = f"Party[{self.id}] {action} DENY actor={actorDbid} reason={reason}"
		INFO_MSG(msg)

	# ---- invite / join / leave ----

	def onPartyReply(self, dbid, ok):
		"""Base method (Party.def): invitee outcome relayed by its Avatar
		(reqPartyReply). A accept adds the member and re-broadcasts."""
		if self.state != party_core.STATE_FORMING:
			self._deny("REPLY", dbid, "party-not-forming")
			return
		avatar = self._memberAvatar(dbid)
		if avatar is None:
			self._deny("REPLY", dbid, "invitee-offline")
			return
		if not ok:
			self._deny("REPLY", dbid, "declined")
			return
		if party_core.find_member(self.members, dbid) is not None:
			self._deny("REPLY", dbid, "already-member")
			return
		if party_core.room_left(self.members) <= 0:
			self._deny("REPLY", dbid, "party-full")
			return
		self.members.append(party_core.member_info(
			dbid, avatar.name, avatar.realm, party_core.ROLE_MEMBER))
		msg = f"Party[{self.id}] JOIN dbid={dbid} name={avatar.name} members={len(self.members)}"
		INFO_MSG(msg)
		self._pushRoster()

	def onPartyLeave(self, dbid):
		"""Base method (Party.def): member steps out; the leader passes the
		seat, an empty roster disbands the party (and its dungeon)."""
		entry = party_core.find_member(self.members, dbid)
		if entry is None:
			self._deny("LEAVE", dbid, "not-in-roster")
			return
		was_leader = entry.get("role") == party_core.ROLE_LEADER
		successor = party_core.next_leader_after_leave(self.members, dbid)
		self.members = [m for m in self.members if m.get("dbid") != dbid]
		msg = f"Party[{self.id}] LEAVE dbid={dbid} leader={was_leader} members={len(self.members)}"
		INFO_MSG(msg)
		if successor is None:
			self._disband()
			return
		if was_leader:
			succeed = party_core.find_member(self.members, successor)
			if succeed is not None:
				succeed["role"] = party_core.ROLE_LEADER
				self.leaderDbid = successor
				self.leaderName = succeed.get("name", "")
				INFO_MSG(f"Party[{self.id}] LEADER PASS dbid={successor} name={self.leaderName}")
		leaver = self._memberAvatar(dbid)
		if self.state == party_core.STATE_DUNGEON and leaver is not None:
			leaver._leaveDungeonToWorld()
		self._pushRoster()

	def _disband(self):
		"""Empty roster: dissolve the party and its dungeon instance."""
		if self.state == party_core.STATE_DUNGEON:
			idx = PARTY_SPACE_INDEX_BASE + self.id
			space = spaceByIndex.pop(idx, None)
			if space is not None and not space.isDestroyed:
				space.destroy()
		msg = f"Party[{self.id}] DISBAND (empty roster)"
		INFO_MSG(msg)
		self.destroy()

	# ---- start vote ----

	def onPartyStartVoteReply(self, dbid, ok):
		"""Base method (Party.def): per-member consent beat; the dungeon
		opens only on a unanimous yes (party_core.vote_tally)."""
		if self.state != party_core.STATE_VOTING:
			self._deny("VOTE", dbid, "not-voting")
			return
		if party_core.find_member(self.members, dbid) is None:
			self._deny("VOTE", dbid, "not-in-roster")
			return
		self._votes[dbid] = bool(ok)
		entry = party_core.find_member(self.members, dbid)
		entry["ready"] = 1 if ok else 0
		msg = f"Party[{self.id}] VOTE dbid={dbid} ok={int(ok)}"
		INFO_MSG(msg)
		unanimous, pending, declined = party_core.vote_tally(
			[m["dbid"] for m in self.members], self._votes)
		if declined:
			self.state = party_core.STATE_FORMING
			self._votes = {}
			for m in self.members:
				m["ready"] = 1
			INFO_MSG(f"Party[{self.id}] START VOTE failed declined={declined}")
			self._pushRoster()
			return
		if unanimous:
			self._startDungeon()
		else:
			INFO_MSG(f"Party[{self.id}] START VOTE waiting pending={pending}")

	# ---- loot mode ----

	def onLootModeSet(self, dbid, mode):
		"""Base method (Party.def): leader-only loot rule change; the cell
		reads the mode when it arms the dungeon (setupDungeon), so a
		mid-run change only reaches the next pull."""
		if not party_core.is_leader(self.members, dbid):
			self._deny("LOOT", dbid, "not-leader")
			return
		if mode not in (LOOT_ROUND_ROBIN, LOOT_LEADER_ASSIGN, LOOT_FREE_FOR_ALL):
			self._deny("LOOT", dbid, f"bad-mode-{mode}")
			return
		self.lootMode = mode
		space = spaceByIndex.get(PARTY_SPACE_INDEX_BASE + self.id)
		if (self.state == party_core.STATE_DUNGEON and space is not None
				and space.cell is not None):
			space.cell.setupDungeon(self.lootMode, self._leaderEntityId(),
				self._memberEntityIds())
		msg = f"Party[{self.id}] LOOT MODE {party_core.LOOT_MODE_NAMES.get(mode, mode)} (leader={dbid})"
		INFO_MSG(msg)

	# ---- dungeon start ----

	def _leaderEntityId(self):
		leader = self._memberAvatar(self.leaderDbid)
		return leader.id if leader is not None else 0

	def _startDungeon(self):
		"""Unanimous vote: create the dungeon Space instance and wait for
		its cell before members enter (a cell-less space cannot be joined;
		the poll timer is the join gate)."""
		self.state = party_core.STATE_DUNGEON
		spaceIndex = PARTY_SPACE_INDEX_BASE + self.id
		spaces = None
		for e in KBEngine.entities.values():
			if getattr(e, "className", "") == "Spaces":
				spaces = e
				break
		if spaces is None:
			ERROR_MSG(f"Party[{self.id}] START: no Spaces entity found")
			return
		space = spaces.createSpace(spaceIndex, 1, self.id)
		if space is None:
			ERROR_MSG(f"Party[{self.id}] START: createSpace({spaceIndex}) failed")
			return
		self.dungeonSpaceId = space.id
		self._pollTries = 0
		msg = (f"Party[{self.id}] DUNGEON REQUEST spaceIndex={spaceIndex} "
			f"loot={party_core.LOOT_MODE_NAMES.get(self.lootMode, self.lootMode)}")
		INFO_MSG(msg)
		self.addTimer(PARTY_DUNGEON_POLL_SECS, PARTY_DUNGEON_POLL_SECS, TIMER_DUNGEON_READY)

	def onTimer(self, timerID, userArg):
		"""KBEngine method (dungeon cell-ready poll)."""
		if userArg != TIMER_DUNGEON_READY:
			return
		spaceIndex = PARTY_SPACE_INDEX_BASE + self.id
		space = spaceByIndex.get(spaceIndex)
		self._pollTries += 1
		if space is None or space.cell is None:
			if self._pollTries <= PARTY_DUNGEON_POLL_TRIES:
				return
			ERROR_MSG(f"Party[{self.id}] DUNGEON READY gave up (space not established)")
			self.delTimer(timerID)
			return
		self.delTimer(timerID)
		space.cell.setupDungeon(self.lootMode, self._leaderEntityId(),
			self._memberEntityIds())
		for m in self.members:
			avatar = self._memberAvatar(m.get("dbid", 0))
			if avatar is None:
				continue
			if avatar.isDestroyed:
				# Bots log off as their drills conclude; a member whose base
				# was destroyed mid-relay must be skipped (2026-12-03 boot
				# finding: calling into a destroyed avatar faults the engine
				# assert "Avatar: N is destroyed!").
				continue
			avatar._enterDungeon(spaceIndex)
			if getattr(avatar, "client", None) is not None:
				avatar._dungeonReadyRecv = getattr(avatar, "_dungeonReadyRecv", 0) + 1
				avatar.client.onDungeonReady(spaceIndex)
		msg = (f"Party[{self.id}] DUNGEON READY spaceIndex={spaceIndex} "
			f"members={len(self.members)} loot={party_core.LOOT_MODE_NAMES.get(self.lootMode, self.lootMode)}")
		INFO_MSG(msg)

	def onDestroy(self):
		DEBUG_MSG(f"Party[{self.id}] onDestroy")