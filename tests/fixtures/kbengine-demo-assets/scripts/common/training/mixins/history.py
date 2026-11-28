class HistoryMixin:
    def record_hit(self, target_id, damage):
        self.battleLog.append((target_id, damage))

    def onCrossDay(self):
        # Cross-day hook (dispatched via MRO traversal): archive the day's combat log
        archived = self.battleLog
        self.battleLog = []
        return len(archived)
