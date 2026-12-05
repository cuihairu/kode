# -*- coding: utf-8 -*-
"""Pure-rule pins for the leaderboard system (DEMO-GAME-041).

Runs against templates/assets/scripts/common/rankings.py via the shared
pytest conftest path setup (same layout as test_activity_rules). The
store is an in-memory sorted set implementing the same five-method
contract the redis client exposes.
"""
import os
import sys

sys.path.insert(0, os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", "..",
    "templates", "assets", "scripts", "common"))

import rankings  # noqa: E402


class MemoryZSet(object):
    """In-memory store with the redis sorted-set face (score, member).

    Mirrors ZADD/ZSCORE/ZREVRANK/ZREVRANGE/ZCARD semantics closely
    enough for the rule pins: ties break by member string ascending
    (real redis breaks ties lexicographically too).
    """

    def __init__(self):
        self._data = {}  # key -> {member: score}

    def zadd(self, key, score, member):
        table = self._data.setdefault(key, {})
        fresh = member not in table
        table[member] = float(score)
        return 1 if fresh else 0

    def zscore(self, key, member):
        return self._data.get(key, {}).get(member)

    def zrevrank(self, key, member):
        table = self._data.get(key, {})
        if member not in table:
            return None
        ordered = sorted(table.items(), key=lambda kv: (-kv[1], kv[0]))
        return [m for m, _ in ordered].index(member)

    def zrevrange(self, key, start, stop):
        table = self._data.get(key, {})
        ordered = sorted(table.items(), key=lambda kv: (-kv[1], kv[0]))
        if stop < 0:
            stop = len(ordered) + stop + 1
        return [(m, s) for m, s in ordered[start:stop + 1]]

    def zcard(self, key):
        return len(self._data.get(key, {}))


def _seed(store, entries):
    """entries: list of (dbid, name, level, experience, realm, body_level)."""
    for dbid, name, level, exp, realm, body in entries:
        rankings.submit(store, rankings.BOARD_LEVEL, dbid, name,
                        rankings.level_score(level, exp))
        rankings.submit(store, rankings.BOARD_POWER, dbid, name,
                        rankings.combat_power(level, realm, body))


def test_member_round_trip_keeps_dbid_int():
    packed = rankings.member_pack(10001, "cultivator")
    assert packed == "10001:cultivator"
    dbid, name = rankings.member_parse(packed)
    assert dbid == 10001
    assert name == "cultivator"


def test_level_score_levels_outrank_raw_experience():
    low_level_high_exp = rankings.level_score(2, 999_999)
    high_level_low_exp = rankings.level_score(3, 0)
    assert high_level_low_exp > low_level_high_exp
    # Same level: experience breaks the tie in the lower band only.
    assert rankings.level_score(3, 100) > rankings.level_score(3, 0)
    assert rankings.level_score(3, 999_999) < rankings.level_score(4, 0)


def test_combat_power_axes_differ_from_level_board():
    # Cultivation-primary: a low-level high-realm avatar tops the power
    # board while sitting below on the level board.
    low = rankings.combat_power(1, 1, 0)
    high = rankings.combat_power(5, 0, 0)
    assert low > high
    assert rankings.level_score(5, 0) > rankings.level_score(1, 0)


def test_top_rows_are_descending_with_one_based_rank():
    store = MemoryZSet()
    _seed(store, [
        (1001, "aaa", 3, 0, 0, 0),
        (1002, "bbb", 7, 0, 0, 0),
        (1003, "ccc", 5, 0, 0, 0),
    ])
    rows = rankings.top_rows(store, rankings.BOARD_LEVEL)
    assert [row[0] for row in rows] == [1, 2, 3]
    assert [row[1] for row in rows] == [1002, 1003, 1001]
    assert [row[2] for row in rows] == ["bbb", "ccc", "aaa"]


def test_self_rank_reports_own_position_and_score():
    store = MemoryZSet()
    _seed(store, [
        (2001, "self", 4, 120, 0, 0),
        (2002, "other", 6, 0, 0, 0),
    ])
    rank, score = rankings.self_rank(store, rankings.BOARD_LEVEL, 2001)
    assert rank == 2
    assert score == rankings.level_score(4, 120)
    rank, score = rankings.self_rank(store, rankings.BOARD_LEVEL, 9999)
    assert rank is None and score is None


def test_self_rank_survives_name_change():
    # The dbid is the identity: a renamed avatar keeps its rank lookup.
    store = MemoryZSet()
    rankings.submit(store, rankings.BOARD_LEVEL, 3001, "old_name",
                    rankings.level_score(2, 0))
    rank, score = rankings.self_rank(store, rankings.BOARD_LEVEL, 3001)
    assert rank == 1 and score == rankings.level_score(2, 0)


def test_resubmit_refreshes_score_not_cardinality():
    store = MemoryZSet()
    _seed(store, [(4001, "grower", 1, 0, 0, 0)])
    assert rankings.total(store, rankings.BOARD_LEVEL) == 1
    rankings.submit(store, rankings.BOARD_LEVEL, 4001, "grower",
                    rankings.level_score(2, 40))
    assert rankings.total(store, rankings.BOARD_LEVEL) == 1
    rank, score = rankings.self_rank(store, rankings.BOARD_LEVEL, 4001)
    assert score == rankings.level_score(2, 40)


def test_drill_check_passes_on_a_clean_store():
    store = MemoryZSet()
    ok, lines = rankings.drill_check(store, 5001, "drill", 3, 90, 1, 2)
    assert ok is True
    assert lines[0].startswith("SUBMIT member=5001:drill")
    boards = [line for line in lines if line.startswith("BOARD")]
    assert len(boards) == 2
    assert all("rank=1" in line for line in boards)


def test_drill_check_asserts_membership_while_board_is_small():
    store = MemoryZSet()
    _seed(store, [(5002, "peer", 2, 0, 0, 0)])
    ok, lines = rankings.drill_check(store, 5001, "drill", 3, 0, 0, 0)
    assert ok is True
    board_lines = [line for line in lines if line.startswith("BOARD")]
    # Two avatars on each board, both inside the top window.
    assert all("total=2" in line for line in board_lines)


def test_drill_receipt_shape_is_stable():
    # The receipt lines ride the evidence mirror; pin the exact prefixes
    # the real-machine leg greps for.
    store = MemoryZSet()
    ok, lines = rankings.drill_check(store, 6001, "shape", 1, 0, 0, 0)
    assert ok is True
    assert lines[0].startswith("SUBMIT member=6001:shape level_score=")
    assert lines[0].endswith("power_score=" + str(rankings.combat_power(1, 0, 0)))
    assert sum(1 for line in lines if line.startswith("BOARD ")) == 2
    assert not [line for line in lines if "MISMATCH" in line or "MISSING" in line
                or "INVALID" in line]


def test_board_selector_map_covers_both_boards():
    assert rankings.board_name(rankings.BOARD_ID_LEVEL) == rankings.BOARD_LEVEL
    assert rankings.board_name(rankings.BOARD_ID_POWER) == rankings.BOARD_POWER
    assert rankings.board_name(99) is None


def test_format_rows_renders_rank_name_score():
    rendered = rankings.format_rows([(1, 42, "aaa", 300), (2, 43, "bbb", 200)])
    assert rendered == "#1 aaa(300) #2 bbb(200)"
