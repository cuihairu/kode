"""Attribute read/write on entity scripts (parity corpus)."""
class Hero:
    def __init__(self):
        self.hp = 100

    def hurt(self, n):
        self.hp -= n
        return self.hp
