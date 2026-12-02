#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""One-off seed generator for the demo config-table sources (DEMO-GAME-068).

The committed templates/assets/config_tables/*.xlsx files ARE the source of
truth for scripts/export_game_tables.py. This script only documents how the
seed workbooks were produced; re-running it overwrites the workbooks with the
same seed rows. Hand edits go into the xlsx files directly (openpyxl or a
spreadsheet app), not here.
"""

import os

import openpyxl

ROOT = os.path.join(os.path.dirname(__file__), "..", "templates", "assets", "config_tables")

# Numeric core the first migrated consumption faces read (DEMO-GAME-068):
# kill settlement (Monster.py) and the level-up step (Avatar.cellAddExperience).
# Values match the legacy DemoConsts face one-for-one, so the migration is
# behavior-preserving by construction.
GLOBAL_ROWS = [
    ("attackRange", 3.5, "Avatar attack range"),
    ("avatarDamage", 15, "Avatar damage per attack"),
    ("attackCooldown", 1.5, "Attack cooldown seconds"),
    ("levelUpStep", 50, "Experience per level"),
    ("respawnDelay", 5.0, "Respawn delay seconds"),
    ("spawnProtectSeconds", 10.0, "Spawn protection seconds"),
    ("goldPerKill", 10, "Gold per monster kill"),
    ("xpPerKill", 30, "Experience per monster kill"),
    ("dropItemId", 1, "Item dropped per kill"),
    ("dropItemCount", 1, "Stack count per kill"),
]

ITEM_ROWS = [
    (1, "monsterMaterial", 1, 99, 5),
    (2, "herb", 1, 99, 8),
    (3, "ore", 1, 99, 8),
    (10, "hpPotion", 2, 20, 30),
    (11, "mpPotion", 2, 20, 30),
    (100, "sword", 3, 1, 200),
    (101, "armor", 3, 1, 220),
    (3001, "talisman", 4, 10, 500),
]

MONSTER_ROWS = [
    (1001, "wildBoar", 1, 60, 6, 2, 10, 30),
    (1002, "grayWolf", 2, 90, 9, 3, 14, 42),
    (1003, "rockGolem", 3, 160, 12, 8, 20, 60),
    (1004, "bossOgre", 5, 400, 20, 10, 80, 240),
]

MERCENARY_ROWS = [
    (1, "swordsman", 2, 120, 10, 100),
    (2, "archer", 2, 90, 12, 120),
    (3, "guardian", 3, 200, 8, 180),
]

TITLE_ROWS = [
    (1, "firstBlood", "attack", 2),
    (2, "veteran", "hp", 20),
    (3, "slayer", "attack", 5),
]

MALL_ROWS = [
    (1, 10, 10, "gold", 1),
    (2, 11, 10, "gold", 2),
    (3, 100, 150, "gold", 3),
    (4, 3001, 400, "gold", 4),
]


def write_sheet(rows, headers, sheet_name):
    book = openpyxl.Workbook()
    sheet = book.active
    sheet.title = sheet_name
    sheet.append(headers)
    for row in rows:
        sheet.append(list(row))
    return book


def main():
    os.makedirs(ROOT, exist_ok=True)
    targets = [
        ("global.xlsx", "global", ("key", "value", "note"), GLOBAL_ROWS),
        ("items.xlsx", "items", ("itemId", "name", "quality", "stackMax", "price"), ITEM_ROWS),
        (
            "monsters.xlsx",
            "monsters",
            ("monsterId", "name", "level", "hp", "attack", "defense", "goldReward", "xpReward"),
            MONSTER_ROWS,
        ),
        ("mercenaries.xlsx", "mercenaries", ("mercId", "name", "quality", "hp", "attack", "hireCost"), MERCENARY_ROWS),
        ("titles.xlsx", "titles", ("titleId", "name", "attrKey", "attrValue"), TITLE_ROWS),
        ("mall.xlsx", "mall", ("goodsId", "itemId", "price", "currency", "sort"), MALL_ROWS),
    ]
    for file_name, sheet_name, headers, rows in targets:
        book = write_sheet(rows, headers, sheet_name)
        book.save(os.path.join(ROOT, file_name))
        print("wrote %s (%d rows)" % (file_name, len(rows)))


if __name__ == "__main__":
    main()
