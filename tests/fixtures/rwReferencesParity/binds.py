"""Import bindings, iteration targets and parameters (parity corpus)."""
from entities import hp as life

total = 0
for hp in waves:
    total = total + hp
row = [hp for hp in waves]


def damage(hp, amount=0):
    return hp - amount
