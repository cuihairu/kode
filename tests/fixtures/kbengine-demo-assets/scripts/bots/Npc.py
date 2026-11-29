# -*- coding: utf-8 -*-
# Npc client-side entity in the bots process (headless players): the
# static presence streams into the AOI view once the CELL_AND_OTHER_CLIENTS
# property opens the view gate (the 029 ruling -- a client face alone is
# not enough). Bots has no remote-entity enumeration, so the base-side
# entry scan relay (NpcTalker.onNpcSeen) is the discovery face; the
# client entity itself only evidences the stream (interaction rides the
# own-cell exposed face with the NPC id as the argument).
import KBEngine
from KBEDebug import *


class Npc(KBEngine.Entity):
	def __init__(self):
		KBEngine.Entity.__init__(self)
		msg = f"bots Npc[{self.id}] client entity created kind={getattr(self, 'npcKind', '')}"
		evidenceLog(msg)
