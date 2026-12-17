# -*- coding: utf-8 -*-
import KBEngine
from KBEDebug import *
from Monster import Monster


class ChallengeBoss(Monster):
    """Reusable mode boss; mode 0 is the rotating world boss."""

    def receiveDamage(self, damage, attackerId):
        if int(self.hp) <= 0:
            return
        damage = max(1, int(damage))
        lethal = int(self.hp) <= damage
        attacker = KBEngine.entities.get(attackerId)
        is_avatar = attacker is not None and getattr(attacker, "className", "") == "Avatar"
        base = getattr(attacker, "base", None) if is_avatar else None
        if self.bossMode == 0 and base is not None:
            base.onWorldBossDamage(damage)
            if lethal:
                base.onWorldBossDefeated()
        elif lethal and base is not None:
            base.onChallengeBossKilled(self.bossMode)
        Monster.receiveDamage(self, damage, attackerId)
