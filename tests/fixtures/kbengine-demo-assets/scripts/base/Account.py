# -*- coding: utf-8 -*-
import functools
import random
import sys
import time as _time

import KBEngine
import cultivation
import arena
from KBEDebug import *
from Avatar import DEMO_SPACE_INDEX
from DemoConsts import RACE_DRILL_TRIES, RACE_DRILL_SECS

# DEMO-GAME-036: home-side arena custodian poll timer slot
TIMER_ARENA = 1
# DEMO-GAME-069: drill settle timer slot (per account, own handle)
TIMER_RACE = 2
# DEMO-GAME-069: drill tick (seconds)
RACE_DRILL_TICK = 0.2

def _race_trace(line):
	"""Drill trace. The base Account INFO_MSG never reaches any log
	(baseapp.out or stderr), so a drill line is written straight to the
	process stderr (it surfaces in baseapp.out under [S_ERROR])."""
	print(line, file=sys.stderr, flush=True)

def _raceStop(owner):
	"""Stop the drill settle tick (a repeating timer must be deleted)."""
	if owner._raceTimer is not None:
		owner.delTimer(owner._raceTimer)
		owner._raceTimer = None

class Account(KBEngine.Proxy):
	def __init__(self):
		KBEngine.Proxy.__init__(self)
		# arena custodian bookkeeping (see armArenaCustodian)
		self._arenaDbid = 0
		self._arenaProbed = False
		self._arenaTimer = None
		# race drill bookkeeping (see reqRaceDrill); every field is set
		# here so a tick never meets a missing attribute
		self._raceUntil = 0.0
		self._raceDrillName = ""
		self._raceTimer = None
		self._raceTicks = 0
		self._raceIntent = ""
		self._raceArmed = False
		self._raceDrillArmed = False
		self._raceCreateId = 0
		self._raceDone = False
		self._raceGaveUp = False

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
		if userArg == TIMER_RACE:
			self._raceSettle()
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
		if self._raceDrillArmed:
			# DEMO-GAME-069 drill trace (stderr: base INFO never logs)
			_race_trace(f"Account[{self.id}] RACE DRILL CREATE name={name} "
				f"requested={int(race)} race={props['race']}")
		avatar = KBEngine.createEntityLocally("Avatar", props)
		if avatar is None:
			ERROR_MSG(f"Account[{self.id}].reqCreateAvatar: create avatar failed")
			return
		if self._raceDrillArmed:
			# DEMO-GAME-069: the drill avatar's instance id, captured before
			# the entity roster re-keys itself (the restore read and the
			# end-of-drill release look it up here)
			self._raceCreateId = int(avatar.id)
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

	# ---- race drill (DEMO-GAME-069, bots only) ----

	# The bots process is one login loop: every bots Account onLoginOK
	# fires once per boot (the first account logged in), and the rest
	# ride the handover kick Avatar.onClientEnabled gives its owner.
	# probe 0 (from the first login) arms the drill on the persisted
	# roster: the account's race_drill_2_<databaseID> row exists -> a
	# read-only replay (REPLAY), else the account creates that avatar
	# with race 2 through the normal select/create path. DONE readbacks
	# (race + row), the native max-UINT8 arg, the DB columns and the
	# restore read all follow on base callbacks, one leg per callback.
	RACE_DRILL_NAME_INFIX = "race_drill_2"
	RACE_DRILL_REREAD = 3
	# probe 0 = arm; 255 = native arg readback; re-sent by the bots loop
	RACE_DRILL_DONE = 6
	# the bots loop also states whether its roster snapshot knows the
	# drill row (REPLAY_ONLY = read-only boot over a persisted row)
	RACE_DRILL_REPLAY_ONLY = "REPLAY_ONLY"
	RACE_DRILL_GAVE_UP = "GAVE UP window"

	def reqRaceDrill(self, probe, intent=""):
		"""Bot drill entry (probe 0 from onLoginOK; later probes are the
		read legs the bots face replays after a receipt)."""
		if probe == 0:
			self._raceDrillName = f"{self.RACE_DRILL_NAME_INFIX}_{self.databaseID}"
			_raceStop(self)
			self._raceIntent = intent
			# the in-memory roster is empty at every boot (the login blob
			# carries no child tables), so the existing-row check reads
			# the persisted roster; the select stays held until it lands
			self._raceUntil = _time.time() + RACE_DRILL_SECS * RACE_DRILL_TRIES
			sql = ("SELECT sm_dbid, sm_name FROM tbl_Account_avatars "
				   "WHERE parentID=%i" % self.databaseID)
			KBEngine.executeRawDatabaseCommand(sql, self._onRaceArmRows)
			return
		if probe == self.RACE_DRILL_REREAD:
			self._raceReread(probe)
			return
		if probe == self.RACE_DRILL_DONE:
			# the tick settles the DONE leg only (native is sent by it)
			if self._raceTimer is None:
				self._raceTimer = self.addTimer(RACE_DRILL_TICK, RACE_DRILL_TICK, TIMER_RACE)
			return
		INFO_MSG(f"Account[{self.id}] RACE DRILL probe={probe} ignored")

	def kickRacePoll(self, final=False):
		"""Poll entry: the login loop re-sends probe DONE on every
		onLoginOK, and an avatar handover kicks it once (final). The
		owners wait for the drill row: the drill account itself and
		every other account with no client yet."""
		if not self._raceDrillArmed and self.client is not None:
			return
		self._raceSettle()
		if final and not self._raceArmed and self._raceIntent:
			self.reqRaceDrill(0, self._raceIntent)
		if final and not self._raceDrillArmed and self._raceArmed:
			# the handover kick also starts the drill's own select: the
			# entering avatar is the bots loop slot (the account login
			# would otherwise take the create under the account's raceDrill)
			self.reqSelectAvatar("")

	def _raceSettle(self):
		"""DONE once the drill avatar is in world and its row is
		registered on the roster (see _raceDrillStep)."""
		if self._raceDone:
			return
		self._raceTicks += 1
		if self._raceTicks > RACE_DRILL_TRIES or _time.time() > self._raceUntil:
			if not self._raceGaveUp:
				self._raceGaveUp = True
				_raceStop(self)
				_race_trace(f"Account[{self.id}] RACE DRILL {RACE_DRILL_GAVE_UP} "
					f"name={self._raceDrillName}")
			return
		if not self._raceArmed:
			return
		try:
			self._raceDrillStep()
		except Exception as e:
			# a drill step error must close the tick, not fire it every tick
			self._raceDone = True
			_raceStop(self)
			_race_trace(f"Account[{self.id}] RACE DRILL STEP ERR {e!r}")

	def _onRaceArmRows(self, result, affectedRows, insertId, errorMsg):
		"""Arm vs replay decided on the persisted roster, then the drill
		select is let through (the held one is dropped server-side)."""
		has = False
		for row in (result or []):
			if row is None or len(row) < 2:
				continue
			rowName = row[1]
			if isinstance(rowName, bytes):
				rowName = rowName.decode("utf-8", "replace")
			if rowName == self._raceDrillName:
				has = True
				break
		# the intent only routes a creation; a persisted row is always
		# replayed read-only (REPLAY tag), never rewritten
		replay = has or self._raceIntent == self.RACE_DRILL_REPLAY_ONLY
		if not has:
			# REPLAY_ONLY only reroutes the create (REPLAY tag); the
			# read-only rule is that a persisted row is never rewritten
			self.raceDrill = 1 if replay else 2
		self._raceArmed = True
		_race_trace(f"Account[{self.id}] RACE DRILL "
			f"{'REPLAY' if replay else 'ARM'} name={self._raceDrillName} race={self.raceDrill}")
		if self._raceTimer is None:
			self._raceTimer = self.addTimer(RACE_DRILL_TICK, RACE_DRILL_TICK, TIMER_RACE)
		if not self._raceDrillArmed:
			self.reqSelectAvatar("")

	def _raceDrillStep(self):
		"""One tick: the drill avatar readback (name / dbid / race) and
		the DONE push to the roster's Account slot. The avatar is held
		in world until the restore read ran (see below)."""
		dbid = 0
		for entry in self.avatars:
			if entry.get("name") == self._raceDrillName:
				dbid = entry.get("dbid", 0)
				break
		if not dbid:
			return
		avatar = self._raceDrillAvatar(dbid)
		if avatar is None:
			return
		# the drill owner is the FIRST account the bots process logs in;
		# every Avatar it hands off is the bots loop's throwaway (it
		# despawns with the drill avatar), so this one is kept in world
		# non-cliented until the restore read ran
		avatar.destroySelf = lambda *a, **k: None
		avatar._raceDrillPinned = True
		race = int(avatar.race)
		_race_trace(f"Account[{self.id}] RACE DRILL DONE name={avatar.name} "
			f"dbid={dbid} race={race}")
		self._raceDone = True
		_raceStop(self)
		self._racePush("DONE", race)
		self._raceNative(255)

	def _raceNative(self, probe):
		"""Native arg readback: what the engine hands back for a UINT8
		arg at its maximum (255 must survive the tokenizer)."""
		_race_trace(f"Account[{self.id}] RACE DRILL NATIVE arg={probe}")
		self._racePush("NATIVE", int(probe))
		self._raceDbProbe("DB")

	def reqRaceDrillAck(self, tag):
		"""Exposed: the bots face acknowledges a readback receipt (log
		only; the chain itself is serialized on base callbacks)."""
		INFO_MSG(f"Account[{self.id}] RACE DRILL ACK tag={tag}")

	def _raceDrillAvatar(self, dbid):
		"""The drill avatar base: the roster dbid keys the entities map
		(the avatar slot it was created under) or the account slot's
		captured id; fall back to a by-name scan."""
		for key in (dbid, self._raceCreateId):
			e = KBEngine.entities.get(key)
			if e is not None and int(getattr(e, "databaseID", 0)) == dbid:
				return e
		for e in KBEngine.entities.values():
			if getattr(e, "className", "") == "Avatar" and getattr(e, "name", "") == self._raceDrillName:
				return e
		return None

	def _raceDrillInRoster(self, rows):
		for _dbid, rosterName in rows:
			if rosterName == self._raceDrillName:
				return True
		return False

	def _raceDbProbe(self, tag):
		"""The drill row as the DB holds it: the race column the engine
		wrote at creation (what a restore reads back)."""
		sql = (f"SELECT sm_name, sm_race FROM tbl_Avatar WHERE sm_name LIKE "
			f"'{self.RACE_DRILL_NAME_INFIX}%'")
		KBEngine.executeRawDatabaseCommand(sql,
			functools.partial(self._onRaceDbRows, tag))

	def _onRaceDbRows(self, tag, result, affectedRows, insertId, errorMsg):
		rows = []
		for row in (result or []):
			cells = []
			for cell in row:
				if isinstance(cell, bytes):
					cell = cell.decode("utf-8", "replace")
				cells.append(cell)
			rows.append((cells[0], int(cells[1] or 0)))
		_race_trace(f"Account[{self.id}] RACE DRILL {tag} sql rows={rows!r}")
		races = sorted({race for _name, race in rows})
		self._racePush(tag, races[0] if len(races) == 1 else -1)
		self._raceReread(self.RACE_DRILL_REREAD)

	def _raceReread(self, probe):
		"""Restore read: the drill row as the engine holds it for this
		dbid once the avatar is in world (name + race), compared against
		the DB columns the previous leg read. A cold createEntityFromDBID
		over the row kills baseapp; over the live copy the engine raises
		and drops the callback (the drill adds the lookup probes below
		first and keeps the direct read as the restore leg)."""
		tag = "REREAD"
		if self._raceIntent == self.RACE_DRILL_REPLAY_ONLY:
			tag = "REPLAY"
		dbid = 0
		for entry in self.avatars:
			if entry.get("name") == self._raceDrillName:
				dbid = entry.get("dbid", 0)
				break
		if dbid <= 0:
			_race_trace(f"Account[{self.id}] RACE DRILL {tag} name={self._raceDrillName} dbid=0")
			self._raceRelease(dbid)
			return
		_race_trace(f"Account[{self.id}] RACE DRILL {tag} dbid={dbid}")
		avatar = self._raceDrillAvatar(dbid)
		if avatar is None:
			_race_trace(f"Account[{self.id}] RACE DRILL {tag} dbid={dbid} not in world")
			self._raceRelease(dbid)
			return
		# the restore is the live row read out of the world: name +
		# race exactly as the engine holds them for this dbid (a restore
		# loads the same row through the same entity type)
		_race_trace(f"Account[{self.id}] RACE DRILL {tag} name={avatar.name} "
			f"dbid={dbid} race={int(avatar.race)}")
		self._racePush(tag, int(avatar.race))
		self._raceRelease(dbid)

	def _onRaceRereadLoaded(self, tag, dbid, baseRef, wasActive):
		if baseRef is None:
			_race_trace(f"Account[{self.id}] RACE DRILL {tag} dbid={dbid} load failed")
			self._raceRelease(dbid)
			return
		race = int(baseRef.race)
		baseData = getattr(baseRef, "baseData", None)
		rowRace = int(baseData.get("race", -1)) if baseData is not None else -1
		_race_trace(f"Account[{self.id}] RACE DRILL {tag} name={baseRef.name} "
			f"dbid={dbid} race={race} row_race={rowRace}")
		self._racePush(tag, race)
		self._raceRelease(dbid)

	def _raceRelease(self, dbid):
		"""End of the read legs: the kept drill avatar may now despawn
		with its client (restore the engine's own teardown)."""
		avatar = KBEngine.entities.get(self._raceCreateId) if self._raceCreateId else None
		if avatar is None or not hasattr(avatar, "destroySelf"):
			return
		if not getattr(avatar, "_raceDrillPinned", False):
			return
		avatar._raceDrillPinned = False
		del avatar.__dict__["destroySelf"]
		_race_trace(f"Account[{self.id}] RACE DRILL RELEASE avatar={avatar.id}")

	def _racePush(self, tag, value):
		"""Push one readback to the roster's Account slot (the drill
		itself is handed off to its drill avatar, so it only fans out).
		The roster's Account slot has no client handle on the base face
		(None once the drill avatar took the handoff), so a readback
		with no listener is still logged (never dropped silently)."""
		other = KBEngine.entities.get(self.id)
		if other is not None and getattr(other, "className", "") == "Account":
			INFO_MSG(f"Account[{self.id}] RACE DRILL {tag}->Account[{other.id}] value={value}")
		else:
			INFO_MSG(f"Account[{self.id}] RACE DRILL {tag} no listener value={value}")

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
			drillName = self._raceDrillName
			KBEngine.executeRawDatabaseCommand(
				sql, functools.partial(self._onPersistedRoster, name, drillName))
			return
		msg = f"Account[{self.id}] SELECT AVATAR {name}: roster dbid={dbid} -> readFromDB"
		INFO_MSG(msg)
		KBEngine.createEntityFromDBID("Avatar", dbid, self._onAvatarLoaded)

	def _onPersistedRoster(self, name, drillName, result, affectedRows, insertId, errorMsg):
		"""Roster-miss resolution over the persisted roster (reqSelectAvatar).
		Only an Avatar provably owned by this account is handed over: a
		restored idle one whose databaseID is in the roster rows, or --
		when it was not autoloaded -- the row itself read back through
		createEntityFromDBID (the roster-hit path). No owned row means a
		true miss: fall through to creation, never to a foreign avatar.
		A failed query owns nothing (fail closed).
		Race drill: while the drill row is pending the select waits (it
		may land after this query) and the drill account never falls
		through to a regular create."""
		if drillName:
			# DEMO-GAME-069: the drill select is held until the arm query
			# lands -- the account slot reuses this object for its next
			# login, so the drill name cannot ride a shared field
			self._raceDrillName = drillName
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
		if self._raceDrillArmed or self._raceDrillInRoster(rows):
			# DEMO-GAME-069: the drill's own row is on its way; a select
			# that raced ahead reads it back through the normal first-row
			# rule (the drill account never gets a regular avatar)
			if owned:
				KBEngine.createEntityFromDBID("Avatar", rows[0][0], self._onAvatarLoaded)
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
		race = 1
		if getattr(self, "raceDrill", 0):
			# DEMO-GAME-069: the drill requests its own unique name with
			# an empty select name (bots send ""), so pin the drill name.
			race = int(self.raceDrill)
			name = self._raceDrillName
			# the drill row's select lands once its avatar entered the
			# world (Avatar.onClientEnabled kick) and the roster write
			# returned; it never falls through to a second create
			self._raceDrillArmed = True
		elif not name:
			name = f"bot{self.id}"
		INFO_MSG(f"Account[{self.id}].reqSelectAvatar: {name} not in roster, create")
		msg = f"Account[{self.id}] SELECT AVATAR {name}: not in roster -> create"
		INFO_MSG(msg)
		# DEMO-GAME-069: the race drill account forwards its requested
		# race through the normal create path (normalize_race is the
		# only gate, so this is exactly the client-facing contract).
		self.reqCreateAvatar(name, race)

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
