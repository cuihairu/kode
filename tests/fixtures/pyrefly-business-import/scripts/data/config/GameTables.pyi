from typing import TypedDict


class Item(TypedDict):
    itemId: int
    price: int


GAME_ITEMS: dict[int, Item]
