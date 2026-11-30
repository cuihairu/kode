# -*- coding: utf-8 -*-
from KBEDebug import *


class Activity(object):
	"""Client-side Activity (DEMO-GAME-040): ALL_CLIENTS banner property
	mirror; the bots client entity records it on entry for the anchors."""
	def onEnterWorld(self):
		print(f"Activity.onEnterWorld: id={self.activityId} banner={self.bannerText}")
