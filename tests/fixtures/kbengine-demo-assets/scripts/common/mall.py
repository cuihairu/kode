# -*- coding: utf-8 -*-
"""Pure mall catalog rules (DEMO-GAME-047).

The goods table is the single source of truth the Mall entity seeds its
persistent goods ARRAY from (goodsRevision 0 -> seed -> 1) and every
purchase validates against. Stock mutations stay pure here so the
pytest lane can pin them without an engine; the entity only applies
the returned rows.
"""

# goodsId -> catalog row. itemId reuses the shared item space (1=monster
# material stack, 3001=talisman); price is bag gold; stock is the per-boot
# seed value the Mall entity starts its persistent ARRAY with.
GOODS = {
	1: {"goodsId": 1, "itemId": 1, "price": 600, "stock": 5},
	2: {"goodsId": 2, "itemId": 3001, "price": 5000, "stock": 3},
}


def get_goods(goodsId):
	"""Catalog lookup, None when the id is unknown."""
	return GOODS.get(goodsId)


def catalog():
	"""goodsId-ordered catalog rows (stable for seeding and receipts)."""
	return [GOODS[goodsId] for goodsId in sorted(GOODS)]


def seed_rows():
	"""Fresh stock rows for the Mall entity seed: new dicts so the entity
	owns its mutable copies (the catalog itself stays immutable)."""
	return [dict(row) for row in catalog()]


def find_row(rows, goodsId):
	"""Stock row lookup inside an entity goods ARRAY, None when missing."""
	for row in rows:
		if row.get("goodsId") == goodsId:
			return row
	return None


def with_stock_decremented(rows, goodsId):
	"""Pure decrement: returns (new_rows, new_stock, ok). Unknown ids and
	empty stock both fail with ok=False and the rows untouched."""
	row = find_row(rows, goodsId)
	if row is None or row.get("stock", 0) <= 0:
		return list(rows), 0, False
	new_rows = [dict(other) for other in rows]
	for other in new_rows:
		if other.get("goodsId") == goodsId:
			other["stock"] -= 1
			new_stock = other["stock"]
			break
	return new_rows, new_stock, True
