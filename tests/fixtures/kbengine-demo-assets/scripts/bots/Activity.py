# -*- coding: utf-8 -*-
import KBEngine
from KBEDebug import *


class Activity(KBEngine.Entity):
	"""Client-side Activity (DEMO-GAME-040): the resident activity entity
	syncs its bannerText through the ALL_CLIENTS property face; onEnterWorld
	records the current banner for the acceptance anchors."""
	def onEnterWorld(self):
		msg = (f"bots Activity[{self.id}] onEnterWorld id={self.activityId} "
		       f"state={self.state} banner={self.bannerText!r}")
		INFO_MSG(msg)
