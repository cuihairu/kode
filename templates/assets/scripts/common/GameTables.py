# -*- coding: utf-8 -*-
"""Generated game tables (DEMO-GAME-068). DO NOT hand-edit.

Source of truth: templates/assets/config_tables/*.xlsx. Regenerate with:
    python3 scripts/export_game_tables.py
"""

# global.xlsx, sheet "global"
GAME_GLOBAL = [
    {'key': 'attackRange', 'value': 3.5, 'note': 'Avatar attack range'},
    {'key': 'avatarDamage', 'value': 15, 'note': 'Avatar damage per attack'},
    {'key': 'attackCooldown', 'value': 1.5, 'note': 'Attack cooldown seconds'},
    {'key': 'levelUpStep', 'value': 50, 'note': 'Experience per level'},
    {'key': 'respawnDelay', 'value': 5, 'note': 'Respawn delay seconds'},
    {'key': 'spawnProtectSeconds', 'value': 10, 'note': 'Spawn protection seconds'},
    {'key': 'goldPerKill', 'value': 10, 'note': 'Gold per monster kill'},
    {'key': 'xpPerKill', 'value': 30, 'note': 'Experience per monster kill'},
    {'key': 'dropItemId', 'value': 1, 'note': 'Item dropped per kill'},
    {'key': 'dropItemCount', 'value': 1, 'note': 'Stack count per kill'},
]

# items.xlsx, sheet "items"
GAME_ITEMS = {
    1: {'itemId': 1, 'name': 'monsterMaterial', 'quality': 1, 'stackMax': 99, 'price': 5},
    2: {'itemId': 2, 'name': 'herb', 'quality': 1, 'stackMax': 99, 'price': 8},
    3: {'itemId': 3, 'name': 'ore', 'quality': 1, 'stackMax': 99, 'price': 8},
    10: {'itemId': 10, 'name': 'hpPotion', 'quality': 2, 'stackMax': 20, 'price': 30},
    11: {'itemId': 11, 'name': 'mpPotion', 'quality': 2, 'stackMax': 20, 'price': 30},
    100: {'itemId': 100, 'name': 'sword', 'quality': 3, 'stackMax': 1, 'price': 200},
    101: {'itemId': 101, 'name': 'armor', 'quality': 3, 'stackMax': 1, 'price': 220},
    3001: {'itemId': 3001, 'name': 'talisman', 'quality': 4, 'stackMax': 10, 'price': 500},
}

# monsters.xlsx, sheet "monsters"
GAME_MONSTERS = {
    1001: {'monsterId': 1001, 'name': 'wildBoar', 'level': 1, 'hp': 60, 'attack': 6, 'defense': 2, 'goldReward': 10, 'xpReward': 30},
    1002: {'monsterId': 1002, 'name': 'grayWolf', 'level': 2, 'hp': 90, 'attack': 9, 'defense': 3, 'goldReward': 14, 'xpReward': 42},
    1003: {'monsterId': 1003, 'name': 'rockGolem', 'level': 3, 'hp': 160, 'attack': 12, 'defense': 8, 'goldReward': 20, 'xpReward': 60},
    1004: {'monsterId': 1004, 'name': 'bossOgre', 'level': 5, 'hp': 400, 'attack': 20, 'defense': 10, 'goldReward': 80, 'xpReward': 240},
}

# mercenaries.xlsx, sheet "mercenaries"
GAME_MERCENARIES = {
    1: {'mercId': 1, 'name': 'swordsman', 'quality': 2, 'hp': 120, 'attack': 10, 'hireCost': 100},
    2: {'mercId': 2, 'name': 'archer', 'quality': 2, 'hp': 90, 'attack': 12, 'hireCost': 120},
    3: {'mercId': 3, 'name': 'guardian', 'quality': 3, 'hp': 200, 'attack': 8, 'hireCost': 180},
}

# titles.xlsx, sheet "titles"
GAME_TITLES = {
    1: {'titleId': 1, 'name': 'firstBlood', 'attrKey': 'attack', 'attrValue': 2},
    2: {'titleId': 2, 'name': 'veteran', 'attrKey': 'hp', 'attrValue': 20},
    3: {'titleId': 3, 'name': 'slayer', 'attrKey': 'attack', 'attrValue': 5},
}

# mall.xlsx, sheet "mall"
GAME_MALL_GOODS = [
    {'goodsId': 1, 'itemId': 10, 'price': 10, 'currency': 'gold', 'sort': 1},
    {'goodsId': 2, 'itemId': 11, 'price': 10, 'currency': 'gold', 'sort': 2},
    {'goodsId': 3, 'itemId': 100, 'price': 150, 'currency': 'gold', 'sort': 3},
    {'goodsId': 4, 'itemId': 3001, 'price': 400, 'currency': 'gold', 'sort': 4},
]

