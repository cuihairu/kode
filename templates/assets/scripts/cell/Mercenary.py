# -*- coding: utf-8 -*-
import KBEngine
from KBEDebug import *
from DemoConsts import DEMO_PET_ASSIST_RANGE, DEMO_PET_FOLLOW_DIST, DEMO_PET_VELOCITY

TIMER_THINK = 1


class Mercenary(KBEngine.Entity):
    """Cell-only hired ally: follow its owner and attack nearby Monsters."""

    def __init__(self):
        KBEngine.Entity.__init__(self)
        self.addTimer(0.5, 0.5, TIMER_THINK)

    def onTimer(self, timerID, userArg):
        if userArg != TIMER_THINK:
            return
        owner = KBEngine.entities.get(self.ownerEntityId)
        if owner is None or getattr(owner, "className", "") != "Avatar":
            self.destroy()
            return
        if owner.spaceID != self.spaceID:
            self.destroy()
            return
        dx = owner.position.x - self.position.x
        dy = owner.position.y - self.position.y
        dz = owner.position.z - self.position.z
        distance = (dx * dx + dy * dy + dz * dz) ** 0.5
        if distance > DEMO_PET_FOLLOW_DIST:
            self.moveToPoint(owner.position, DEMO_PET_VELOCITY, 0.0,
                None, True, False)
            return
        best, best_distance = None, None
        for target in self.entitiesInRange(DEMO_PET_ASSIST_RANGE, "Monster"):
            if getattr(target, "hp", 0) <= 0:
                continue
            ox = target.position.x - self.position.x
            oy = target.position.y - self.position.y
            oz = target.position.z - self.position.z
            current = (ox * ox + oy * oy + oz * oz) ** 0.5
            if best_distance is None or current < best_distance:
                best, best_distance = target, current
        if best is not None:
            best.receiveDamage(self.attack, self.ownerEntityId)
            INFO_MSG("Mercenary[%i] ASSIST merc=%i target=%i dmg=%i owner=%i" % (
                self.id, self.mercId, best.id, self.attack, self.ownerEntityId))
