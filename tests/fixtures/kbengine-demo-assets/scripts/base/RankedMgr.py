# -*- coding: utf-8 -*-
import KBEngine
from KBEDebug import *
import ranked
from Spaces import spaceByIndex


class RankedMgr(KBEngine.Entity):
    """Baseapp-local 1v1 queue and match referee (DEMO-GAME-059)."""

    def __init__(self):
        KBEngine.Entity.__init__(self)
        self._queue = []
        self._nextMatch = 0
        self._matches = {}
        self._avatarMatch = {}
        self._spaceCleanup = {}
        INFO_MSG("RankedMgr[%i] created" % self.id)

    def onTimer(self, timerID, userArg):
        space_index = self._spaceCleanup.pop(userArg, 0)
        if not space_index:
            return
        space = spaceByIndex.pop(space_index, None)
        if space is not None and not space.isDestroyed:
            space.destroy()

    def _avatar(self, entityId):
        avatar = KBEngine.entities.get(entityId)
        if avatar is None or getattr(avatar, "className", "") != "Avatar":
            return None
        return avatar

    def joinQueue(self, entityId):
        avatar = self._avatar(entityId)
        if avatar is None or avatar.cell is None:
            return
        if entityId in self._avatarMatch:
            return
        if entityId in self._queue:
            return
        self._queue.append(entityId)
        INFO_MSG("RANKED QUEUE JOIN avatar=%i dbid=%i size=%i" % (
            entityId, avatar.databaseID, len(self._queue)))
        self._pairNext()

    def leaveQueue(self, entityId):
        if entityId in self._queue:
            self._queue.remove(entityId)
            INFO_MSG("RANKED QUEUE LEAVE avatar=%i" % entityId)

    def _pairNext(self):
        while len(self._queue) >= 2:
            first_id, second_id = self._queue[:2]
            first, second = self._avatar(first_id), self._avatar(second_id)
            if first is None or first.cell is None:
                self._queue.pop(0)
                continue
            if second is None or second.cell is None:
                self._queue.pop(1)
                continue
            if first_id == second_id or first.databaseID == second.databaseID:
                self._queue.pop(0)
                continue
            self._queue = self._queue[2:]
            self._startMatch(first, second)

    def _startMatch(self, first, second):
        self._nextMatch += 1
        match_id = self._nextMatch
        space_index = ranked.RANKED_SPACE_INDEX_BASE + match_id
        spaces = next((e for e in KBEngine.entities.values()
            if getattr(e, "className", "") == "Spaces"), None)
        if spaces is None or spaces.createSpace(space_index, ranked.RANKED_SPACE_KIND) is None:
            ERROR_MSG("RANKED MATCH DENY reason=no-space-manager id=%i" % match_id)
            return
        members = (first.id, second.id)
        self._matches[match_id] = {"members": members, "space": space_index, "settled": False}
        for avatar in (first, second):
            self._avatarMatch[avatar.id] = match_id
            avatar._rankedMatchId = match_id
            if avatar.client is not None:
                avatar.client.onRankedMatchFound(space_index)
            avatar._pendingSpaceIndex = space_index
            avatar._pendingSpaceTries = 0
            avatar.enterSpace(space_index)
        INFO_MSG("RANKED MATCH FOUND id=%i players=%i,%i space=%i kind=%i" % (
            match_id, first.databaseID, second.databaseID,
            space_index, ranked.RANKED_SPACE_KIND))

    def onRankedDeath(self, loserId, attackerId):
        match_id = self._avatarMatch.get(loserId, 0)
        match = self._matches.get(match_id)
        if not match or match["settled"] or loserId not in match["members"]:
            return
        winner_id = attackerId if attackerId in match["members"] and attackerId != loserId else 0
        loser = self._avatar(loserId)
        match["settled"] = True
        for entity_id, won in ((winner_id, True), (loserId, False)):
            avatar = self._avatar(entity_id)
            if avatar is None:
                continue
            old = int(getattr(avatar, "rankPoints", 0))
            avatar.rankPoints = ranked.settle(old, won)
            avatar.writeToDB()
            if avatar.client is not None:
                avatar.client.onRankedResult(1 if won else 0, avatar.rankPoints)
            avatar._rankedMatchId = 0
            self._avatarMatch.pop(entity_id, None)
            avatar._pendingSpaceIndex = 1
            avatar._pendingSpaceTries = 0
            avatar.enterSpace(1)
            INFO_MSG("RANKED RESULT match=%i dbid=%i result=%s points=%i tier=%s" % (
                match_id, avatar.databaseID, "win" if won else "loss",
                avatar.rankPoints, ranked.tier(avatar.rankPoints)))
        self._spaceCleanup[match_id] = match["space"]
        self.addTimer(3.0, 0, match_id)
        self._matches.pop(match_id, None)
        self._pairNext()
