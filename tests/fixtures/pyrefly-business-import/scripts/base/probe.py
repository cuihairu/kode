from Avatar import Avatar
from config.GameTables import GAME_ITEMS


def item_price(item_id: int):
    return GAME_ITEMS[item_id]['price']


def avatar_ids(avatar: Avatar):
    return avatar.inferred_ids()
