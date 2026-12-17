# -*- coding: utf-8 -*-
import KBEngine
from KBEDebug import *


class CaravanWreck(KBEngine.Entity):
    """Visible dropped cargo marker left when raiders destroy a caravan."""

    def __init__(self):
        KBEngine.Entity.__init__(self)
        INFO_MSG("CARAVAN CARGO DROP task=%i owner=%i raider=%i" % (
            self.taskDbid, self.ownerDbid, self.raiderDbid))
