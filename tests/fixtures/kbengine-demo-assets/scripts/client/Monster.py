# -*- coding: utf-8 -*-
from Avatar import Avatar


# Monster client-side class (entities.xml declares hasClient). Script-level
# inheritance mirrors the def-level <Parent> chain (same pattern as
# scripts/base/Monster.py). Client apps (bots) load this module once Monster
# is hasClient=true; Monster.def declares no client methods, so the stub
# only carries the class -- streamed properties (aiState) land engine-side.
class Monster(Avatar):
	pass
