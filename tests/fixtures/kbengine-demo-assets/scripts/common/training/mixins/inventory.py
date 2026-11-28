class InventoryMixin:
    def add_coins(self, amount):
        self.coins += amount
        return self.coins

    def onCrossDay(self):
        # Cross-day hook (dispatched via MRO traversal): daily check-in supply
        return self.add_coins(100)
