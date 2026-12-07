# -*- coding: utf-8 -*-
"""Dao companion pins (DEMO-GAME-052).

The pure core (common/dao.py) is pytest-imported: the invitation realm
gate and the distance gate plus the shared constant shape. The live
faces (base/cell/bots/client) pull KBEngine, so the pytest tree pins
the face textually where needed.
"""

import os
import sys

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
COMMON_DIR = os.path.join(REPO_ROOT, "templates", "assets", "scripts", "common")
sys.path.insert(0, COMMON_DIR)

import dao  # noqa: E402


def test_dao_allowed_realms():
    # A cultivator may invite a peer-or-lower cultivator.
    assert dao.dao_allowed(3, 3) is True
    assert dao.dao_allowed(4, 2) is True
    assert dao.dao_allowed(1, 0) is True
    assert dao.dao_allowed(2, 4) is False
    assert dao.dao_allowed(0, 1) is False


def test_dao_in_range_band():
    assert dao.dao_in_range(0.0, 0.0, 0.0) is True
    assert dao.dao_in_range(3.0, 4.0, 0.0) is True          # exactly 5m
    assert dao.dao_in_range(3.0, 4.1, 0.0) is False
    assert dao.dao_in_range(0.0, 0.0, 5.01) is False
    # An explicit wider band is honored (the approach scan).
    assert dao.dao_in_range(0.0, 0.0, 49.0, dao.DAO_APPROACH_SCAN) is True
    assert dao.dao_in_range(0.0, 0.0, 51.0, dao.DAO_APPROACH_SCAN) is False


def test_dao_constants_shape():
    assert dao.DAO_RANGE == 5.0
    assert dao.DAO_APPROACH_SCAN == 50.0
    assert dao.DAO_APPROACH_VELOCITY == 4.0
    assert dao.DAO_RANGE < dao.DAO_APPROACH_SCAN
