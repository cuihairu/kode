# -*- coding: utf-8 -*-
"""Pure-rule pins for the mall catalog (DEMO-GAME-047).

Runs against templates/assets/scripts/common/mall.py via the same
sys.path shape as test_rankings. Covers the seed shape, the lookup face
and the all-or-nothing stock decrement (unknown id / empty stock fail
without touching the rows).
"""
import os
import sys

sys.path.insert(0, os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", "..",
    "templates", "assets", "scripts", "common"))

import mall  # noqa: E402


def test_catalog_shape():
    rows = mall.catalog()
    assert [row["goodsId"] for row in rows] == sorted(
        row["goodsId"] for row in rows)
    for row in rows:
        assert set(row) == {"goodsId", "itemId", "price", "stock"}
        assert row["price"] > 0
        assert row["stock"] > 0


def test_seed_rows_are_independent_copies():
    seeded = mall.seed_rows()
    seeded[0]["stock"] = 0
    assert mall.find_row(mall.catalog(), 1)["stock"] == (
        mall.GOODS[1]["stock"])


def test_get_goods_unknown_is_none():
    assert mall.get_goods(99999) is None
    assert mall.get_goods(1) is mall.GOODS[1]


def test_find_row_in_entity_rows():
    rows = mall.seed_rows()
    assert mall.find_row(rows, 2)["price"] == mall.GOODS[2]["price"]
    assert mall.find_row(rows, 4242) is None


def test_decrement_ok():
    rows = mall.seed_rows()
    new_rows, new_stock, ok = mall.with_stock_decremented(rows, 1)
    assert ok is True
    before = mall.GOODS[1]["stock"]
    assert new_stock == before - 1
    assert mall.find_row(rows, 1)["stock"] == before          # untouched
    assert mall.find_row(new_rows, 1)["stock"] == before - 1


def test_decrement_empty_stock_denies():
    rows = mall.seed_rows()
    rows = [dict(row) for row in rows]
    mall.find_row(rows, 1)["stock"] = 0
    new_rows, new_stock, ok = mall.with_stock_decremented(rows, 1)
    assert ok is False
    assert new_stock == 0
    assert mall.find_row(new_rows, 1)["stock"] == 0


def test_decrement_unknown_goods_denies():
    rows = mall.seed_rows()
    new_rows, new_stock, ok = mall.with_stock_decremented(rows, 777)
    assert ok is False
    assert new_rows == rows
    assert new_stock == 0
