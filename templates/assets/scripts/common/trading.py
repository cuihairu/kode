"""Pure item offer validation and all-or-nothing bag exchange rules.

DEMO-GAME-046 keeps inventory mutation in the cell process. This module
computes the complete replacement bags before either bag is changed.
"""

import cultivation

MAX_TRADE_OFFER_TYPES = 32
MAX_TRADE_ITEM_COUNT = 65535


def normalize_offers(offers):
	"""Return canonical item stacks, or None for malformed/oversized offers."""
	if not isinstance(offers, (list, tuple)) or len(offers) > MAX_TRADE_OFFER_TYPES:
		return None
	counts = {}
	for offer in offers:
		if not isinstance(offer, dict):
			return None
		item_id = offer.get("itemId")
		count = offer.get("count")
		if (isinstance(item_id, bool) or not isinstance(item_id, int) or item_id <= 0
				or isinstance(count, bool) or not isinstance(count, int)
				or count <= 0 or count > MAX_TRADE_ITEM_COUNT):
			return None
		total = counts.get(item_id, 0) + count
		if total > MAX_TRADE_ITEM_COUNT:
			return None
		counts[item_id] = total
	return [{"itemId": item_id, "count": counts[item_id]}
		for item_id in sorted(counts)]


def _copy_inventory(items, capacity, uuid_factory=None):
	if (isinstance(capacity, bool) or not isinstance(capacity, int)
			or capacity <= 0 or not isinstance(items, (list, tuple))
			or len(items) > capacity):
		return None
	result = []
	for slot in items:
		if not isinstance(slot, dict):
			return None
		item_id = slot.get("itemId")
		count = slot.get("count")
		if (isinstance(item_id, bool) or not isinstance(item_id, int) or item_id <= 0
				or isinstance(count, bool) or not isinstance(count, int)
				or count <= 0 or count > cultivation.STACK_MAX):
			return None
		result.append(cultivation.normalize_item_info(slot, uuid_factory))
	return result


def plan_exchange(initiator_items, acceptor_items,
		initiator_offers, acceptor_offers, capacity, uuid_factory=None):
	"""Plan both final bags without mutating inputs; None means reject all."""
	left_offers = normalize_offers(initiator_offers)
	right_offers = normalize_offers(acceptor_offers)
	left = _copy_inventory(initiator_items, capacity, uuid_factory)
	right = _copy_inventory(acceptor_items, capacity, uuid_factory)
	if (left_offers is None or right_offers is None
			or left is None or right is None):
		return None
	for offer in left_offers:
		left, removed = cultivation.take_stacks(
			left, offer["itemId"], offer["count"], uuid_factory)
		if removed != offer["count"]:
			return None
	for offer in right_offers:
		right, removed = cultivation.take_stacks(
			right, offer["itemId"], offer["count"], uuid_factory)
		if removed != offer["count"]:
			return None
	for offer in right_offers:
		left, added = cultivation.merge_stack(
			left, offer["itemId"], offer["count"], capacity, uuid_factory)
		if added != offer["count"]:
			return None
	for offer in left_offers:
		right, added = cultivation.merge_stack(
			right, offer["itemId"], offer["count"], capacity, uuid_factory)
		if added != offer["count"]:
			return None
	return left, right
