# -*- coding: utf-8 -*-
from Monster import Monster


# The challenge boss runs its behavior in cell/ChallengeBoss.py.  KBEngine
# still loads the matching base module while resolving the entity definition.
class ChallengeBoss(Monster):
    pass
