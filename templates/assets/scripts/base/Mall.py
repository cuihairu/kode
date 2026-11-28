# -*- coding: utf-8 -*-
import KBEngine
from KBEDebug import *


# Mall (DEMO-GAME-046 def side): a resident base-only shop entity.
# The engine imports scripts/base/<Entity>.py by entity name (a missing file means
# ModuleNotFoundError breaks baseapp loading, case 022 on a real machine);
# The purchase bookkeeping reqMallBuy lands in the 046 implementation batch.
class Mall(KBEngine.Entity):
	def __init__(self):
		KBEngine.Entity.__init__(self)
		INFO_MSG("Mall[%i] created (goodsRevision=%i)" % (
			self.id, getattr(self, "goodsRevision", 0)))
