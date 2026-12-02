# -*- coding: utf-8 -*-
import functools
import random

import KBEngine
import cultivation
import arena
from KBEDebug import *
from Avatar import DEMO_SPACE_INDEX

# DEMO-GAME-036: home-side arena custodian poll timer slot
TIMER_ARENA = 1

class Account(KBEngine.Proxy):
	def __init__(self):
		KBEngine.Proxy.__init__(self)
		# arena custodian bookkeeping (see armArenaCustodian)
		self._arenaDbid = 0
		self._arenaProbed = False
		self._arenaTimer = None

	def onTimer(self, id, userArg):
		"""
		KBEngine method.
		Called when a timer added via addTimer expires.
		@param id      : the id returned by addTimer
		@param userArg : the user data passed to addTimer
		"""
		if userArg == TIMER_ARENA:
			self._arenaPoll()
			return
		DEBUG_MSG(id, userArg)

	def onClientEnabled(self):
		"""
		KBEngine method.
		The entity is now active and its client-side counterpart exists;
		its cell part can be created here.
		"""
		INFO_MSG(f"account[{self.id}] entities enable. entityCall:{self.client}")
		# notify the client: account ready (client/Account.onLoginOK)
		self.client.onLoginOK()

	def onLogOnAttempt(self, ip, port, password):
		"""
		KBEngine method.
		Called when a client login attempt is rejected.
		"""
		# Log the attempt, never the credential: every arg reaches the log verbatim
		# through KBEDebug.printMsg.
		INFO_MSG(ip, port)
		return KBEngine.LOG_ON_ACCEPT

	def onClientDeath(self):
		"""
		KBEngine method.
		The client-side counterpart entity was destroyed.
		"""
		DEBUG_MSG(f"Account[{self.id}].onClientDeath:")
		# DEMO-GAME-036: while an arena round is in flight this account
		# is the home-side custodian -- it must survive client loss and
		# keep polling so the avatar can come home (the client normally
		# parks here through the round; this covers abnormal loss).
		if self._arenaDbid:
			msg = (f"Account[{self.id}] client lost while arena round in "
				   f"flight (dbid={self._arenaDbid}) -- custodian stays armed")
			INFO_MSG(msg)
			return
		self.destroy()

	def reqCreateAvatar(self, name, race):
		"""
		exposed.
		Client asks to create an avatar: build an Avatar locally (Proxy,
		its __init__ enters the space and creates the cell), then hand the
		client over to the avatar. Creation rolls five random spirit roots
		into props (DEMO-GAME-009; the engine routes props keys onto the
		matching entity properties). Race (DEMO-GAME-069): 1 = human,
		2 = yao, out-of-range values are normalized by normalize_race.
		"""
		props = cultivation.creation_props(name, random.Random())
		props["race"] = cultivation.normalize_race(race)
		INFO_MSG(f"Account[{self.id}].reqCreateAvatar: {name} race={props['race']} spiritRoots={props['spiritRoots']}")
		msg = f"Account[{self.id}].reqCreateAvatar: {name} race={props['race']} spiritRoots={props['spiritRoots']}"
		INFO_MSG(msg)
		avatar = KBEngine.createEntityLocally("Avatar", props)
		if avatar is None:
			ERROR_MSG(f"Account[{self.id}].reqCreateAvatar: create avatar failed")
			return
		# DEMO-GAME-029 ordering: hand the client over BEFORE the cell exists,
		# so the cell-create message carries hasClient=true and the cellapp
		# attaches the witness (507/509/initSpaceData/AOI stream). Avatar
		# __init__ deliberately no longer enters the space.
		self.giveClientTo(avatar)
		if not avatar.isDestroyed:
			avatar.enterSpace(DEMO_SPACE_INDEX)
		# DEMO-GAME-024: persist the avatar row now (databaseID is only
		# assigned after the async write completes), register it on the
		# account roster for in-boot re-select, and mark the row
		# shouldAutoLoad=1 so the engine EntityAutoLoader restores it at
		# the next boot (the login blob in tbl_accountinfos only carries
		# the registration snapshot -- child-table properties written by
		# writeToDB never reach the login path, 024 real-machine finding,
		# so autoload is the engine-native restore channel).
		avatar.writeToDB(self._onNewAvatarSaved, 1)

	def _onNewAvatarSaved(self, success, avatar):
		"""DEMO-GAME-024: roster write-back after the avatar row lands."""
		if not success or avatar is None:
			ERROR_MSG(f"Account[{self.id}] avatar save failed, roster skipped")
			return
		self.avatars = [e for e in self.avatars if e.get("name") != avatar.name]
		self.avatars.append({"name": avatar.name, "dbid": avatar.databaseID})
		self.writeToDB()
		msg = f"Account[{self.id}] AVATAR ROSTER REGISTERED name={avatar.name} dbid={avatar.databaseID}"
		INFO_MSG(msg)
		self.armArenaCustodian(avatar.databaseID)

	# ---- arena custodian (DEMO-GAME-036, ArenaGoer round trip) ----

	def armArenaCustodian(self, dbid):
		"""Watch the avatar row while the cross-server round is in
		flight. The poll no-ops while the avatar entity lives here; once
		it departs (arena custody), a one-shot probe load records the
		engine arbitration DENY, and on RETURNED the avatar is reloaded
		home with the round result."""
		if not dbid or self._arenaDbid == dbid:
			return
		self._arenaDbid = dbid
		self._arenaProbed = False
		if self._arenaTimer is None:
			self._arenaTimer = self.addTimer(arena.ARENA_POLL_SECS, arena.ARENA_POLL_SECS, TIMER_ARENA)
		msg = f"Account[{self.id}] ARENA CUSTODIAN armed dbid={dbid}"
		INFO_MSG(msg)

	def _arenaPoll(self):
		if not self._arenaDbid:
			return
		# local presence wins: while the avatar entity lives here the
		# round has not started (pre-arena session).
		for e in KBEngine.entities.values():
			if (getattr(e, "className", "") == "Avatar"
					and not e.isDestroyed and e.databaseID == self._arenaDbid):
				return
		sql = "SELECT sm_arenaState FROM tbl_Avatar WHERE id=%i" % self._arenaDbid
		KBEngine.executeRawDatabaseCommand(sql, self._onArenaStateRow)

	def _onArenaStateRow(self, result, affectedRows, insertId, errorMsg):
		"""executeRawDatabaseCommand callback (baseapp.cpp:3470 marshals
		(result, affectedRows, insertId, errorMsg)); cells are bytes."""
		if self._arenaDbid == 0 or result is None or not result:
			return
		state = int(result[0][0] or 0)
		if state == arena.ARENA_STATE_ACTIVE and not self._arenaProbed:
			# one-shot arbitration probe: the arena group holds the dbid,
			# the engine must refuse this home load (kbe_entitylog
			# serverGroupID check, dbmgr/dbtasks.cpp DBTaskLookUpEntityByDBID).
			self._arenaProbed = True
			msg = (f"Account[{self.id}] ARENA PROBE dbid={self._arenaDbid} "
				   f"state=ACTIVE -> expect arbitration DENY")
			INFO_MSG(msg)
			KBEngine.createEntityFromDBID("Avatar", self._arenaDbid, self._onArenaProbe)
			return
		if arena.home_may_load(state):
			msg = (f"Account[{self.id}] ARENA RETURN dbid={self._arenaDbid} "
				   f"state=RETURNED -> reload home")
			INFO_MSG(msg)
			KBEngine.createEntityFromDBID("Avatar", self._arenaDbid, self._onArenaReload)

	def _onArenaProbe(self, baseRef, dbid, wasActive):
		if baseRef is None:
			msg = (f"Account[{self.id}] ARENA CUSTODY DENIED dbid={dbid} "
				   f"(online at another server group -- entitylog arbitration)")
			INFO_MSG(msg)
			return
		# ACTIVE implies custody elsewhere, so a successful probe is an
		# anomaly (arena group died mid-round without settling): close the
		# round here -- RETURNED + persist -- so the row cannot wedge the
		# single-shot gate on later boots, then hand the avatar over.
		msg = f"Account[{self.id}] ARENA PROBE unexpectedly loaded dbid={dbid} -> close as RETURNED"
		INFO_MSG(msg)
		baseRef.arenaState = arena.ARENA_STATE_RETURNED
		baseRef._arenaInArena = False
		baseRef.writeToDB()
		self._handoverHome(baseRef)
		self._arenaDbid = 0
		if self._arenaTimer is not None:
			self.delTimer(self._arenaTimer)
			self._arenaTimer = None

	def _onArenaReload(self, baseRef, dbid, wasActive):
		if baseRef is None:
			ERROR_MSG(f"Account[{self.id}] arena reload failed dbid={dbid}")
			msg = f"Account[{self.id}] ARENA RELOAD dbid={dbid} FAILED"
			INFO_MSG(msg)
			return
		msg = (f"Account[{self.id}] ARENA HOMECOMING dbid={dbid} "
			   f"name={baseRef.name} wins={baseRef.arenaWins} "
			   f"state={baseRef.arenaState}")
		INFO_MSG(msg)
		self._handoverHome(baseRef)
		self._arenaDbid = 0
		if self._arenaTimer is not None:
			self.delTimer(self._arenaTimer)
			self._arenaTimer = None

	def _handoverHome(self, avatar):
		"""DEMO-GAME-029 ordering: client first, cell second."""
		self.giveClientTo(avatar)
		if avatar.cell is None and not avatar.isDestroyed:
			avatar.enterSpace(DEMO_SPACE_INDEX)

	def reqSelectAvatar(self, name):
		"""
		exposed.(DEMO-GAME-024 DB persistence round trip)
		Select an avatar by name: a roster hit reads the avatar back from
		the DB via createEntityFromDBID (the read half of the
		writeToDB/readFromDB round trip), a miss resolves against the
		persisted roster first (ownership proof, _onPersistedRoster) and
		only a true miss falls through to reqCreateAvatar. Empty name =
		select the first roster entry
		(024 real-machine findings: stable naming proved impossible --
		bots client entity ids drift every boot (id bases flip with the
		app start order) and accountName is empty via getattr on both
		the bots client entity and the base-side Proxy; a fixed --cid
		only stabilizes the ACCOUNT, and the roster hangs on the account
		row -- the roster itself is the stable mapping, the avatar name
		is just a display face and takes no part in addressing).
		"""
		dbid = 0
		if not name and len(self.avatars) > 0:
			name = self.avatars[0].get("name", "")
			dbid = self.avatars[0].get("dbid", 0)
		else:
			for entry in self.avatars:
				if entry.get("name") == name:
					dbid = entry.get("dbid", 0)
					break
		if not dbid:
			# Roster miss. First try the autoload channel: avatars written
			# with shouldAutoLoad=1 are restored into KBEngine.entities by
			# the engine EntityAutoLoader at boot (base entity, no client
			# attached). 2026-12-01 review fix: the in-memory roster is
			# empty at every boot (the login blob carries no child
			# tables), and this branch used to hand the login the FIRST
			# idle Avatar in the world -- any account could adopt any
			# avatar. Ownership is now proven against the PERSISTED roster
			# (tbl_Account_avatars child rows, parentID = this account
			# row id = Account.databaseID, set by the engine at login:
			# baseapp.cpp onQueryAccountCBFromDbmgr pEntity->dbid); those
			# rows are written only by _onNewAvatarSaved on the owning
			# account. The requested name rides the callback.
			sql = ("SELECT sm_dbid, sm_name FROM tbl_Account_avatars "
				   "WHERE parentID=%i" % self.databaseID)
			KBEngine.executeRawDatabaseCommand(
				sql, functools.partial(self._onPersistedRoster, name))
			return
		msg = f"Account[{self.id}] SELECT AVATAR {name}: roster dbid={dbid} -> readFromDB"
		INFO_MSG(msg)
		KBEngine.createEntityFromDBID("Avatar", dbid, self._onAvatarLoaded)

	def _onPersistedRoster(self, name, result, affectedRows, insertId, errorMsg):
		"""Roster-miss resolution over the persisted roster (reqSelectAvatar).
		Only an Avatar provably owned by this account is handed over: a
		restored idle one whose databaseID is in the roster rows, or --
		when it was not autoloaded -- the row itself read back through
		createEntityFromDBID (the roster-hit path). No owned row means a
		true miss: fall through to creation, never to a foreign avatar.
		A failed query owns nothing (fail closed)."""
		rows = []
		if result:
			for row in result:
				if row is None or len(row) < 2:
					continue
				# row cells arrive as bytes (DEMO-GAME-022 finding)
				rosterName = row[1]
				if isinstance(rosterName, bytes):
					rosterName = rosterName.decode("utf-8", "replace")
				try:
					rows.append((int(row[0] or 0), rosterName))
				except (TypeError, ValueError):
					continue
		owned = {dbid for dbid, _name in rows if dbid > 0}
		restored = [e for e in KBEngine.entities.values()
			if getattr(e, "className", "") == "Avatar" and e.client is None
			and getattr(e, "databaseID", 0) in owned]
		if len(restored) > 0:
			avatar = restored[0]
			# DEMO-GAME-029 ordering: client handover first, cell second —
			# the cellapp attaches the witness only when the cell-create
			# message carries hasClient=true. Autoloaded avatars sit
			# cell-less until selected (their boot-time __init__ no longer
			# enters the space), so the cell is created here, after the
			# handover.
			self.giveClientTo(avatar)
			if avatar.cell is None and not avatar.isDestroyed:
				avatar.enterSpace(DEMO_SPACE_INDEX)
			msg = (f"Account[{self.id}] REBOUND RESTORED AVATAR id={avatar.id} "
				f"name={avatar.name} dbid={avatar.databaseID} realm={avatar.realm} "
				f"exp={avatar.experience} sectId={avatar.sectId}")
			INFO_MSG(msg)
			INFO_MSG(f"Account[{self.id}] rebind restored avatar {avatar.name}")
			return
		if owned:
			# owned row, avatar not in the world: read it back (the
			# roster-hit path) -- the requested name, or the first row
			# for an empty name (the roster rule)
			target = None
			for dbid, rosterName in rows:
				if dbid > 0 and (rosterName == name or not name):
					target = (dbid, rosterName)
					break
			if target is not None:
				msg = (f"Account[{self.id}] SELECT AVATAR {target[1]}: "
					f"persisted roster dbid={target[0]} -> readFromDB")
				INFO_MSG(msg)
				KBEngine.createEntityFromDBID("Avatar", target[0], self._onAvatarLoaded)
				return
		if not name:
			name = f"bot{self.id}"
		INFO_MSG(f"Account[{self.id}].reqSelectAvatar: {name} not in roster, create")
		msg = f"Account[{self.id}] SELECT AVATAR {name}: not in roster -> create"
		INFO_MSG(msg)
		self.reqCreateAvatar(name, 1)

	def _onAvatarLoaded(self, baseRef, dbid, wasActive):
		"""
		DEMO-GAME-024: createEntityFromDBID completion callback
		(engine signature baseapp.cpp:1106; baseRef=None on failure).
		The avatar read back carries every persisted property (realm /
		experience / spirit roots / sect); handing the client over
		resumes play.
		"""
		if baseRef is None:
			ERROR_MSG(f"Account[{self.id}] avatar dbid={dbid} load failed")
			msg = f"Account[{self.id}] AVATAR READ FROM DB dbid={dbid} FAILED"
			INFO_MSG(msg)
			return
		msg = (f"Account[{self.id}] AVATAR READ FROM DB dbid={dbid} name={baseRef.name} "
			f"realm={baseRef.realm} exp={baseRef.experience} sectId={baseRef.sectId}")
		INFO_MSG(msg)
		INFO_MSG(f"Account[{self.id}] avatar read from DB: {baseRef.name} (dbid={dbid})")
		# DEMO-GAME-029 ordering: hand the client over first, then create the
		# cell (createEntityFromDBID restored the base entity cell-less; the
		# witness attaches only for hasClient=true cell creations).
		self.giveClientTo(baseRef)
		if baseRef.cell is None and not baseRef.isDestroyed:
			baseRef.enterSpace(DEMO_SPACE_INDEX)
