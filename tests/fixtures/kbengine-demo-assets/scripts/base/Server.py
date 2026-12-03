# -*- coding: utf-8 -*-
import os
import time

import activities
import KBEngine
from KBEDebug import *


# Periodic reset tick timer id (DEMO-GAME-071): only one timer on this
# entity; the userArg gate keeps foreign timers out.
TIMER_RESET_CHECK = 1

# Tick pacing: how often the Server row re-evaluates the day/week
# indexes (KBE_DEMO_RESET_TICK_SECS override for drills).
RESET_TICK_SECS = float(os.environ.get("KBE_DEMO_RESET_TICK_SECS") or 30)

# Timezone for the local day/week boundary (KBE_DEMO_TZ_OFFSET hours,
# default +8); DST is not handled (noted in activities.py).
TZ_OFFSET_SECONDS = int(float(os.environ.get("KBE_DEMO_TZ_OFFSET") or 8) * 3600)


# Server (DEMO-GAME-070): the boot singleton that owns the domain clock
# face (open server time / world level). Created by kbemain.onBaseAppReady
# next to Spaces. The first boot stamps openTime once (openTime == 0
# sentinel) and writeToDB(None, 1) registers shouldAutoLoad so the restart
# leg restores the same row; a restored row re-stamps nothing. Every
# domain-time judgment (activity windows/joins, the day-week reset tick
# of DEMO-GAME-071) reads the clock only through this row.
class Server(KBEngine.Entity):
	def __init__(self):
		KBEngine.Entity.__init__(self)
		# Publish into globalData (dbmgr-synced map): every base script
		# reaches the domain clock without entitycall plumbing.
		KBEngine.globalData["demoServer"] = self
		if self.openTime == 0:
			self.openTime = int(time.time())
			self.writeToDB(None, 1)
			msg = (f"Server[{self.id}] OPEN TIME stamped openTime={self.openTime} "
			       f"worldLevel={self.worldLevel}")
			INFO_MSG(msg)
		else:
			msg = (f"Server[{self.id}] RESTORED openTime={self.openTime} "
			       f"worldLevel={self.worldLevel}")
			INFO_MSG(msg)
		# DEMO-GAME-071: caches seed from the live clock so a boot (or a
		# restart) never replays a reset for time that elapsed before it.
		now = self.server_now()
		self._lastDayIndex = activities.day_index(now, TZ_OFFSET_SECONDS)
		self._lastWeekIndex = activities.week_index(now, TZ_OFFSET_SECONDS)
		self.addTimer(RESET_TICK_SECS, RESET_TICK_SECS, TIMER_RESET_CHECK)

	def server_now(self):
		"""Domain wall clock: physical server time (seconds)."""
		return int(time.time())

	def server_ctx(self, reg_time=0):
		"""Judgment context for activities.activity_visible (DEMO-GAME-070).

		The pure core takes explicit clock values so pytest can pin the
		boundary cases; this face only packages the live domain row."""
		return {
			"now": self.server_now(),
			"openTime": int(self.openTime),
			"worldLevel": int(self.worldLevel),
			"regTime": int(reg_time or 0),
		}

	def onTimer(self, timerID, userArg):
		"""KBEngine method. Periodic reset check (DEMO-GAME-071): compare
		the live day/week indexes with the caches and broadcast the
		edge. Both flags are decided by the pure core in one call; the
		caches adopt the returned indexes in the same breath."""
		if userArg != TIMER_RESET_CHECK:
			return
		events = activities.reset_events(self.server_now(), self._lastDayIndex,
		                                 self._lastWeekIndex, TZ_OFFSET_SECONDS)
		if events["day"]:
			self._lastDayIndex = events["dayIndex"]
			self._broadcastReset("onDayReset", events["dayIndex"])
		if events["week"]:
			self._lastWeekIndex = events["weekIndex"]
			self._broadcastReset("onWeekReset", events["weekIndex"])

	def _broadcastReset(self, method, index_value):
		"""Loaded-avatar relay (a base entity has no own client
		entitycall; same shape as Activity._banner)."""
		count = 0
		for e in KBEngine.entities.values():
			if getattr(e, "className", "") != "Avatar":
				continue
			client = getattr(e, "client", None)
			if client is not None:
				getattr(client, method)(index_value)
				count += 1
		msg = f"Server[{self.id}] {method} index={index_value} relayed={count}"
		INFO_MSG(msg)

	def onDestroy(self):
		"""KBEngine method. Pop the globalData slot only while it still
		points at this instance (a restored row may race an old one out)."""
		if KBEngine.globalData.get("demoServer") is self:
			del KBEngine.globalData["demoServer"]
