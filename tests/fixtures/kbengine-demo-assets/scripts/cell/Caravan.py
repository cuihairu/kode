# -*- coding: utf-8 -*-
import KBEngine
from KBEDebug import *
import caravans

TIMER_ROUTE = 1


class Caravan(KBEngine.Entity):
    """Attackable cell-side supply wagon for a persistent escort Task."""

    def __init__(self):
        KBEngine.Entity.__init__(self)
        self.addTimer(caravans.CARAVAN_TICK_SECS, caravans.CARAVAN_TICK_SECS, TIMER_ROUTE)

    def _owner(self):
        owner = KBEngine.entities.get(self.ownerEntityId)
        return owner if getattr(owner, "className", "") == "Avatar" else None

    def _lose(self, raiderDbid=0):
        owner = self._owner()
        if owner is not None and owner.base is not None:
            owner.base.onCaravanLost(self.taskDbid, raiderDbid)
        KBEngine.createEntity("CaravanWreck", self.spaceID,
            (self.position.x, self.position.y, self.position.z),
            (0.0, 0.0, 0.0), {"taskDbid": self.taskDbid,
            "ownerDbid": int(owner.base.databaseID) if owner is not None and getattr(owner, "base", None) is not None else 0,
            "raiderDbid": raiderDbid})
        INFO_MSG("CARAVAN WRECK task=%i raider=%i cargo=dropped" % (
            self.taskDbid, raiderDbid))
        self.destroy()

    def receiveDamage(self, damage, attackerId):
        attacker = KBEngine.entities.get(attackerId)
        if (attacker is None or not caravans.can_damage(
                self.ownerEntityId, attackerId,
                getattr(attacker, "className", "")) or self.hp <= 0):
            return
        self.hp = max(0, self.hp - max(1, int(damage)))
        INFO_MSG("CARAVAN HIT task=%i attacker=%i hp=%i" % (
            self.taskDbid, attackerId, self.hp))
        if self.hp:
            return
        owner = self._owner()
        owner_dbid = int(owner.base.databaseID) if owner is not None and owner.base is not None else 0
        raider_dbid = int(attacker.base.databaseID) if getattr(attacker, "base", None) is not None else 0
        self._lose(raider_dbid)
        if getattr(attacker, "base", None) is not None:
            attacker.base.onCaravanRaided(self.taskDbid, owner_dbid)

    def onTimer(self, timerID, userArg):
        if userArg != TIMER_ROUTE:
            return
        owner = self._owner()
        if owner is None or getattr(owner, "base", None) is None:
            self._missingOwnerTicks = getattr(self, "_missingOwnerTicks", 0) + 1
            if self._missingOwnerTicks >= 20:
                self._lose()
            return
        self._missingOwnerTicks = 0
        if owner.spaceID != self.spaceID:
            self._lose()
            return
        if self.progress >= len(caravans.CARAVAN_ROUTE):
            owner.base.onCaravanReady(self.taskDbid)
            self.destroy()
            return
        waypoint = caravans.CARAVAN_ROUTE[self.progress]
        dx = waypoint[0] - self.position.x
        dy = waypoint[1] - self.position.y
        dz = waypoint[2] - self.position.z
        distance = (dx * dx + dy * dy + dz * dz) ** 0.5
        if distance <= caravans.CARAVAN_REACH_RADIUS:
            escort_dx = owner.position.x - self.position.x
            escort_dy = owner.position.y - self.position.y
            escort_dz = owner.position.z - self.position.z
            escort_distance = (escort_dx * escort_dx + escort_dy * escort_dy
                + escort_dz * escort_dz) ** 0.5
            if escort_distance > caravans.CARAVAN_ESCORT_RADIUS:
                INFO_MSG("CARAVAN WAIT ESCORT task=%i distance=%.1f" % (
                    self.taskDbid, escort_distance))
                return
            self.progress = caravans.progress_after_checkpoint(
                self.progress, len(caravans.CARAVAN_ROUTE))
            owner.base.onCaravanProgress(self.taskDbid, self.progress)
            INFO_MSG("CARAVAN CHECKPOINT task=%i progress=%i/%i" % (
                self.taskDbid, self.progress, len(caravans.CARAVAN_ROUTE)))
            if self.progress >= len(caravans.CARAVAN_ROUTE):
                # setCaravanProgress persists READY and delivers from its
                # successful DB callback. Do not settle before that write.
                self.destroy()
                return
            waypoint = caravans.CARAVAN_ROUTE[self.progress]
        self.moveToPoint(waypoint, caravans.CARAVAN_SPEED, 0.0,
            None, True, False)
