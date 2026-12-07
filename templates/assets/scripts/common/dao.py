# -*- coding: utf-8 -*-
"""Dao companion rules (jie lu, DEMO-GAME-052).

Pure rule/decision face split from the engine scripts so python3 unit
tests can pin the gates directly (same pattern as chat.py / mall.py).
The engine scripts (base/cell/bots) only gather state and act on these
results. Keep this module importable on any Python 3 without deps.

The companion invitation gate splits by face: the DISTANCE half is
evaluated on the cell faces (positions live there, the same melee band
as the trade and body-seize flows), the REALM half is evaluated on the
base faces (both proposer and target own `realm` there, so a cell-side
check would need a bridge property that the flow does not need).
"""

# Invitation range (metres): a proposal must come from arm's reach --
# the same band as the trade/seize melee gate (DAO_RANGE mirrors
# cultivation.SEIZE_RANGE so the two social flows share one scale).
DAO_RANGE = 5.0
# Beyond the range the proposer closes on foot and re-requests on the
# next poll beat (the headless bots have no entity list to pick from).
DAO_APPROACH_SCAN = 50.0
DAO_APPROACH_VELOCITY = 4.0


def dao_allowed(proposer_realm, target_realm):
    """Companion invitation gate (DEMO-GAME-052): a cultivator may
    invite a peer-or-lower cultivator (proposer realm >= target realm).
    Returns True for the equal-realm case, so a same-stage roster can
    always pair off."""
    return int(proposer_realm) >= int(target_realm)


def dao_in_range(dx, dy, dz, max_range=DAO_RANGE):
    """True when the (dx, dy, dz) displacement is within max_range."""
    return ((dx * dx + dy * dy + dz * dz) ** 0.5) <= float(max_range)
