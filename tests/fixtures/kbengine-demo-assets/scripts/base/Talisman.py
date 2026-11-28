# -*- coding: utf-8 -*-
import KBEngine
from KBEDebug import *
from Item import Item


# Talisman (DEMO-GAME-016): script-level mirror inheritance with Parent=Item.
# The consumption side is on the Avatar base (consume_talisman is the pure-function core); this class only carries
# charges/power persistence and the exhaustion self-destruct anchor.
class Talisman(Item):
	def __init__(self):
		Item.__init__(self)
