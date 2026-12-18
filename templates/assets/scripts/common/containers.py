# -*- coding: utf-8 -*-
"""Container item family pure rule face (DEMO-GAME-038).

Three container tiers, each an item-family entity (def Parent=Item):
StorageBag / SpatialRing / StorageSpace. A container is capacity plus
contents ARRAY<ITEM_INFO>: storing merges stacks (cultivation.merge_stack,
STACK_MAX 99) up to the tier capacity in slots; taking pops stacks back
out. Persistence rides the engine writeToDB face onto each tier's own
table (tbl_StorageBag / tbl_SpatialRing / tbl_StorageSpace, plus one
tbl_*_contents child row per ARRAY element -- the engine nested ARRAY
child-table shape proven live in 035/037). This module holds the tier
catalog and the store/take gates so the entity scripts stay thin;
pinned by tests/python/test_container_rules.py.
"""

from cultivation import STACK_MAX, merge_stack

# tier key -> capacity in slots (demo scale; the tiers differ so the
# acceptance face can pin the ordering and the capacity deny anchor)
CONTAINER_TIERS = {
    "bag": 12,    # StorageBag
    "ring": 4,    # SpatialRing -- the small one: drill capacity-deny anchor
    "space": 40,  # StorageSpace
}

# def entity name per tier (the exposed face takes flat keys, the base
# side resolves kind -> def for createEntityLocally)
TIER_ENTITY = {
    "bag": "StorageBag",
    "ring": "SpatialRing",
    "space": "StorageSpace",
}

# table name per tier (dbmgr creates them at boot from the defs; named
# here so the acceptance face can assert the rows directly)
TIER_TABLE = {
    "bag": "tbl_StorageBag",
    "ring": "tbl_SpatialRing",
    "space": "tbl_StorageSpace",
}

# Drill pacing (bots acceptance drill, same shape as the mail drill)
DRILL_POLL_SECS = 1.5
DRILL_TRIES = 30
# stacks the drill seeds into the live bag (space put 2 + ring round trip 1 + slack)
DRILL_SEED_COUNT = 4

# onContainerResult op codes (client push; flat UINT8 so bots can count)
CONTAINER_OP_OPENED = 1
CONTAINER_OP_STORED = 2
CONTAINER_OP_TAKEN = 3
CONTAINER_OP_DENIED = 4


def tier_capacity(tier):
    """Capacity in slots for a tier key; 0 for unknown tiers."""
    return CONTAINER_TIERS.get(tier, 0)


def can_store(tier, contents, item_id, count):
    """(ok, reason) for storing count of item_id into a tier container.

    reasons: unknown-tier / bad-item / bad-count / capacity-full.
    The merge preview reuses the bag rules: existing same-id stacks fill
    to STACK_MAX first, then free slots open up to the tier capacity."""
    capacity = tier_capacity(tier)
    if capacity <= 0:
        return False, "unknown-tier"
    if not isinstance(item_id, int) or item_id <= 0:
        return False, "bad-item"
    if not isinstance(count, int) or not (1 <= count <= STACK_MAX * capacity):
        return False, "bad-count"
    _, added = merge_stack(contents, item_id, count, capacity)
    if added < count:
        return False, "capacity-full"
    return True, ""


def store_merge(tier, contents, item_id, count, uuid_factory=None):
    """Merged contents after storing; caller passed can_store first."""
    capacity = tier_capacity(tier)
    merged, _ = merge_stack(contents, item_id, count, capacity, uuid_factory)
    return merged


def can_take(tier, contents, slot, count):
    """(ok, reason) for taking count from contents[slot].

    reasons: unknown-tier / bad-slot / bad-count / not-enough."""
    if tier_capacity(tier) <= 0:
        return False, "unknown-tier"
    if not isinstance(slot, int) or not (0 <= slot < len(contents)):
        return False, "bad-slot"
    if not isinstance(count, int) or not (1 <= count <= STACK_MAX):
        return False, "bad-count"
    if count > contents[slot].get("count", 0):
        return False, "not-enough"
    return True, ""


def take_split(contents, slot, count):
    """Remove count from contents[slot]; returns (contents, removed).

    removed is the ITEM_INFO dict actually removed (count capped at the
    stack); the slot disappears when it empties so the ARRAY stays the
    engine truth."""
    removed_info = dict(contents[slot])
    removed = min(count, removed_info.get("count", 0))
    removed_info["count"] = removed
    result = [dict(s) for i, s in enumerate(contents) if i != slot]
    if removed_info["count"] < contents[slot].get("count", 0):
        left = dict(contents[slot])
        left["count"] = left.get("count", 0) - removed
        result.insert(slot, left)
    return result, removed_info
