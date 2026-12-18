# -*- coding: utf-8 -*-
# Role script for the Inventory component (component def method implementations live in scripts/cell/<component>.py).
import KBEngine
import cultivation
from KBEDebug import *
from DemoConsts import DEMO_BAG_CAPACITY


# Engine contract: component scripts derive from KBEngine.EntityComponent (exposed by py_entitydef.cpp);
# never KBEngine.Entity, otherwise placement-new during component creation would interpret C++ memory
# twice, tp_setattro would read overwritten fields through Entity slots, and cellapp would segfault
# (found during real-engine startup verification, DEMO-GAME-001).
class Inventory(KBEngine.EntityComponent):
	def __init__(self):
		KBEngine.EntityComponent.__init__(self)

	def onItemGained(self, itemInfo):
		DEBUG_MSG("Inventory::onItemGained: %s" % (itemInfo,))

	def addItem(self, itemId, count):
		"""Cell method (Avatar.def component surface, DEMO-GAME-013):
		Stack into the bag: pure-function core cultivation.merge_stack (same id tops up to STACK_MAX first,
		then opens a new slot, capped at DEMO_BAG_CAPACITY); overflow is dropped with a WARNING.
		Monster drops and quest grants call killer.bag.addItem(...) directly within the same cellapp.
		"""
		merged, added = cultivation.merge_stack(
			list(self.items), itemId, count, DEMO_BAG_CAPACITY, KBEngine.genUUID64
		)
		if added <= 0:
			WARNING_MSG("Inventory::addItem: bag full, drop itemId=%i count=%i" % (itemId, count))
			return 0
		self.items = merged
		msg = "Inventory addItem itemId=%i asked=%i added=%i slots=%i" % (
			itemId, count, added, len(self.items),
		)
		INFO_MSG(msg)
		self.onItemGained(cultivation.make_item_info(
			itemId, added, KBEngine.genUUID64
		))
		return added

	def takeItem(self, itemId, count):
		"""Cell method (Avatar.def component surface, DEMO-GAME-038):
		Remove up to count of itemId from the bag (the container store
		channel, the inverse of addItem). Returns the removed count; the
		Avatar cell face reports the settlement back to the base."""
		merged, removed = cultivation.take_stacks(list(self.items), itemId, count)
		if removed <= 0:
			return 0
		self.items = merged
		msg = "Inventory takeItem itemId=%i asked=%i removed=%i slots=%i" % (
			itemId, count, removed, len(self.items),
		)
		INFO_MSG(msg)
		return removed
