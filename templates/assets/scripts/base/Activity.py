# -*- coding: utf-8 -*-
import time
import KBEngine
import activities
from KBEDebug import *


# Activity (DEMO-GAME-040) base side: the persistent switch / window /
# participant ledger for one activity instance. The pure module owns all
# judgment; this class only applies the results, persists transitions with
# shouldAutoLoad and relays the banner to loaded clients (a base-only
# entity has no client of its own, so the avatar relay is the bots face).
class Activity(KBEngine.Entity):
	def __init__(self):
		KBEngine.Entity.__init__(self)
		msg = (f"Activity[{self.id}] CREATE id={self.activityId} "
		       f"state={self.state} window={self.startAt}..{self.endAt} "
		       f"participants={len(self.participants)}")
		INFO_MSG(msg)
		# Fresh boot-1 rows land durably immediately (writeToDB(None, 1)
		# registers shouldAutoLoad, so the restart leg restores them); a
		# restored row re-writes nothing here -- its CREATE line already
		# carries the persisted window/ledger for the boot-2 anchors.
		if self.startAt == 0:
			self.writeToDB(None, 1)

	def _findRow(self, activity_id):
		for e in KBEngine.entities.values():
			if getattr(e, "className", "") == "Activity" and e.activityId == activity_id:
				return e
		return None

	def _banner(self, text):
		"""ALL_CLIENTS property face plus the loaded-avatar relay for the
		bots clients (a base entity has no own client entitycall)."""
		self.bannerText = text
		for e in KBEngine.entities.values():
			if getattr(e, "className", "") != "Avatar":
				continue
			client = getattr(e, "client", None)
			if client is not None:
				client.onActivityAnnouncement(self.activityId, text)

	def _domain_now(self):
		"""DEMO-GAME-070: the domain clock lives on the Server row; the
		process clock is only the fallback while that row is absent."""
		server = KBEngine.globalData.get("demoServer")
		if server is not None:
			return server.server_now()
		return int(time.time())

	def setWindow(self, on):
		"""Arm/disarm the window. Off settles first (the participant
		ledger is paid then cleared) so the close reward lands once."""
		now = self._domain_now()
		if on:
			self.state = activities.ACT_STATE_ON
			self.startAt = now
			self.endAt = now + activities.ACT_WINDOW_SECS
			text = activities.banner(self.activityId, True, activities.ACT_MULTIPLIER)
		else:
			self.settle()
			self.state = activities.ACT_STATE_OFF
			text = activities.banner(self.activityId, False, 1)
		self._banner(text)
		self.writeToDB(None, 1)
		msg = (f"Activity[{self.id}] SET id={self.activityId} on={int(on)} "
		       f"window={self.startAt}..{self.endAt} text={text}")
		INFO_MSG(msg)

	def join(self, dbid, name):
		"""Participant ledger append while the window is live (idempotent)."""
		now = self._domain_now()
		if not activities.joinable(self.activityId, self.state,
		                           self.startAt, self.endAt, now):
			INFO_MSG(f"Activity[{self.id}] JOIN DENY id={self.activityId} "
			            f"dbid={dbid} reason=not-live")
			return 0
		# DEMO-GAME-070 domain gate on top of the base window: only when
		# the base window is live may the domain bounds hide the row
		# (world level / open-server days / newcomer age).
		server = KBEngine.globalData.get("demoServer")
		if server is not None:
			descriptor = activities.activity_descriptor(
				self.activityId, self.state, self.startAt, self.endAt)
			if not activities.activity_visible(descriptor, server.server_ctx()):
				INFO_MSG(f"Activity[{self.id}] JOIN DENY id={self.activityId} "
				         f"dbid={dbid} reason=domain-hidden")
				return 0
		count = activities.add_participant(self.participants,
		                                   {"dbid": dbid, "name": str(name)})
		self.writeToDB(None, 1)
		msg = (f"Activity[{self.id}] JOIN id={self.activityId} "
		       f"dbid={dbid} count={count}")
		INFO_MSG(msg)
		return count

	def settle(self):
		"""Close-time reward: one payout per recorded participant; the
		ledger is cleared after the write so a second close pays nothing."""
		dbids = [row["dbid"] if isinstance(row, dict) else row
		         for row in self.participants]
		total = activities.reward_total(dbids)
		if total <= 0:
			return 0
		for e in KBEngine.entities.values():
			if getattr(e, "className", "") != "Avatar":
				continue
			if any((row["dbid"] if isinstance(row, dict) else row) == e.databaseID
			       for row in self.participants):
				if e.client is not None:
					e.client.onActivityReward(self.activityId, activities.ACT_REWARD_GOLD)
		self.participants = []
		self.writeToDB(None, 1)
		msg = f"Activity[{self.id}] SETTLE id={self.activityId} total={total}"
		INFO_MSG(msg)
		return total

	def reqActivitySet(self, activity_id, on):
		"""Exposed face: only the row addressed by activity_id changes.

		Note the direct-entitycall face here cannot know the caller, so
		the real ops/join path is Avatar.reqActivitySet / reqActivityJoin
		(this avatar-relayed face stays for the def contract only)."""
		if activity_id != self.activityId:
			INFO_MSG(f"Activity[{self.id}] SET DENY id={activity_id} reason=wrong-row")
			return
		self.setWindow(bool(on))

	def reqActivityJoin(self, activity_id):
		"""Exposed face without caller identity: the entitycall carries
		only the activity id, so this avatar-relayed stub joins nobody;
		the real participant hook is Avatar.reqActivityJoin."""
		INFO_MSG(f"Activity[{self.id}] JOIN DENY id={activity_id} reason=no-caller")

	def reqActivityDrill(self):
		"""Exposed face without caller identity: the acceptance drill
		stage machine (open/kill/close off the kill receipts, 040 scope)
		lives with its own batch; this stub keeps the def contract
		satisfiable so the engine def check boots the app honestly."""
		INFO_MSG(f"Activity[{self.id}] DRILL PENDING reason=no-stage-machine")
