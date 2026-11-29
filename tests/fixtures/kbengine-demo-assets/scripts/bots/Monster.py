# -*- coding: utf-8 -*-
import KBEngine

from Avatar import Avatar

# Bots-side entity class (headless client app). The bots component resolves
# client-face entity modules from scripts/bots/ only (Resmgr
# getPyUserComponentScriptsPath(BOTS_TYPE)); base/cell/client are not on its
# sys.path. Monster gained a client face in DEMO-GAME-029 (entities.xml
# hasClient + aiState OTHER_CLIENTS), so the bots process now needs this
# module. Script-level inheritance mirrors the def-level <Parent> chain
# (same pattern as scripts/base/Monster.py): checkDefMethod walks the
# merged Avatar client methods (onBodySeized etc.) onto Monster too.
# Monster.def declares no client methods of its own -- streamed properties
# (aiState) land engine-side.
class Monster(Avatar):
	pass
