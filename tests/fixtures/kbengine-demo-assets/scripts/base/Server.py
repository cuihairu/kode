# -*- coding: utf-8 -*-
import time

import KBEngine
from KBEDebug import *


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

	def onDestroy(self):
		"""KBEngine method. Pop the globalData slot only while it still
		points at this instance (a restored row may race an old one out)."""
		if KBEngine.globalData.get("demoServer") is self:
			del KBEngine.globalData["demoServer"]
