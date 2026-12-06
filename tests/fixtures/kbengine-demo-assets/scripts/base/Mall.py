# -*- coding: utf-8 -*-
import KBEngine
import mall
from KBEDebug import *

import Evidence
import KBEDebug


def INFO_MSG(*args):
	# Real-machine evidence mirror (same shape as the avatar faces): the
	# engine INFO stream is not observable on this build, so every INFO
	# line here also appends to $KBE_DEMO_EVIDENCE. Degrades to plain
	# INFO when unset.
	Evidence.log(" ".join(str(a) for a in args))
	KBEDebug.INFO_MSG(*args)


# Mall (DEMO-GAME-047): resident base-only shop entity, the RankMgr
# singleton convention (kbemain createEntityLocally + _localSingleton
# guard). The engine imports scripts/base/<Entity>.py by entity name (a
# missing file means ModuleNotFoundError breaks baseapp loading, case 022
# on a real machine). On the first construction (goodsRevision 0) the
# pure catalog in common/mall.py seeds the persistent goods ARRAY; every
# later boot reuses the seeded rows in-process. The purchase bookkeeping
# lives on the avatar side (reqBuyGoods -> cell mallBuy); this entity
# only answers stock queries and applies the paid decrement.
class Mall(KBEngine.Entity):
	def __init__(self):
		KBEngine.Entity.__init__(self)
		if self.goodsRevision == 0:
			self.goods = mall.seed_rows()
			self.goodsRevision = 1
			INFO_MSG(f"Mall[{self.id}] MALL SEEDED rows={len(self.goods)} "
				f"revision={self.goodsRevision}")
		else:
			INFO_MSG(f"Mall[{self.id}] created rows={len(self.goods)} "
				f"revision={self.goodsRevision}")

	def mallAskStock(self, callerId, goodsId):
		"""Mall base face (Shopper.def flow): reply one catalog row to the
		asking avatar; unknown ids answer stock=0 price=0 so the drill
		never stalls on a missing shelf row."""
		row = mall.find_row(self.goods, goodsId)
		price = row.get("price", 0) if row else 0
		stock = row.get("stock", 0) if row else 0
		caller = KBEngine.entities.get(callerId)
		if caller is not None and hasattr(caller, "onMallStockInfo"):
			caller.onMallStockInfo(goodsId, price, stock)
		INFO_MSG(f"Mall[{self.id}] MALL ASK goodsId={goodsId} price={price} "
			f"stock={stock} caller={callerId}")

	def mallConsume(self, callerId, goodsId):
		"""Mall base face: apply one paid decrement (pure rules) and bump
		goodsRevision so the shelf change is observable client-side."""
		new_rows, new_stock, ok = mall.with_stock_decremented(self.goods, goodsId)
		if not ok:
			INFO_MSG(f"Mall[{self.id}] MALL CONSUME DENY goodsId={goodsId} "
				f"caller={callerId}")
			return
		self.goods = new_rows
		self.goodsRevision += 1
		INFO_MSG(f"Mall[{self.id}] MALL STOCK goodsId={goodsId} stock={new_stock} "
			f"revision={self.goodsRevision} caller={callerId}")
