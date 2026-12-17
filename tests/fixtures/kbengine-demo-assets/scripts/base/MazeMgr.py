# -*- coding: utf-8 -*-
import KBEngine
from KBEDebug import *
import maze_brawl
from Spaces import spaceByIndex

TIMER_CLEANUP_BASE = 10000


class MazeMgr(KBEngine.Entity):
    """Baseapp-local individual maze brawl queue and referee."""

    def __init__(self):
        KBEngine.Entity.__init__(self)
        self._queue = []
        self._nextMatch = 0
        self._matches = {}
        self._avatarMatch = {}
        self._spaceCleanup = {}
        INFO_MSG("MazeMgr[%i] created" % self.id)

    def _avatar(self, entityId):
        avatar = KBEngine.entities.get(entityId)
        if avatar is None or getattr(avatar, "className", "") != "Avatar":
            return None
        return avatar

    def joinQueue(self, entityId):
        avatar = self._avatar(entityId)
        if avatar is None or avatar.cell is None or entityId in self._avatarMatch or entityId in self._queue:
            return
        self._queue.append(entityId)
        INFO_MSG("MAZE QUEUE JOIN avatar=%i dbid=%i size=%i" % (entityId, avatar.databaseID, len(self._queue)))
        self._pairNext()

    def leaveQueue(self, entityId):
        if entityId in self._queue:
            self._queue.remove(entityId)
            INFO_MSG("MAZE QUEUE LEAVE avatar=%i" % entityId)

    def _pairNext(self):
        while len(self._queue) >= maze_brawl.MAZE_MIN_PLAYERS:
            group = self._queue[:maze_brawl.MAZE_MAX_PLAYERS]
            avatars = [self._avatar(entity_id) for entity_id in group]
            valid = [(entity_id, avatar) for entity_id, avatar in zip(group, avatars)
                     if avatar is not None and avatar.cell is not None]
            self._queue = self._queue[len(group):]
            if len(valid) >= maze_brawl.MAZE_MIN_PLAYERS:
                if not self._startMatch(valid):
                    return
            else:
                for entity_id, _avatar in valid:
                    if entity_id not in self._queue:
                        self._queue.append(entity_id)
                return

    def _startMatch(self, entrants):
        self._nextMatch += 1
        match_id = self._nextMatch
        space_index = maze_brawl.MAZE_SPACE_INDEX_BASE + match_id
        spaces = next((entity for entity in KBEngine.entities.values()
                       if getattr(entity, "className", "") == "Spaces"), None)
        space = spaces.createSpace(space_index, maze_brawl.MAZE_SPACE_KIND) if spaces else None
        if space is None:
            ERROR_MSG("MAZE MATCH DENY reason=no-space id=%i" % match_id)
            self._queue = [entity_id for entity_id, _avatar in entrants] + self._queue
            return False
        members = [avatar.id for _, avatar in entrants]
        self._matches[match_id] = {"members": members, "alive": list(members),
                                   "placements": [], "returned": set(), "space": space_index}
        for _entity_id, avatar in entrants:
            self._avatarMatch[avatar.id] = match_id
            avatar._mazeMatchId = match_id
            avatar._mazeSpaceIndex = space_index
            avatar._pendingSpaceIndex = space_index
            avatar._pendingSpaceTries = 0
            avatar.enterSpace(space_index)
            if avatar.client is not None:
                avatar.client.onMazeMatchFound(space_index, len(members))
        INFO_MSG("MAZE MATCH FOUND id=%i players=%i space=%i kind=%i" % (
            match_id, len(members), space_index, maze_brawl.MAZE_SPACE_KIND))
        return True

    def onMazeDeath(self, loserId, attackerId):
        match_id = self._avatarMatch.get(loserId, 0)
        match = self._matches.get(match_id)
        if not match or loserId not in match["alive"]:
            return
        match["alive"].remove(loserId)
        match["placements"].append(loserId)
        loser = self._avatar(loserId)
        if loser is not None:
            loser._mazeMatchId = 0
            loser._mazeSpaceIndex = 0
        INFO_MSG("MAZE ELIMINATED match=%i dbid=%i alive=%i" % (
            match_id, getattr(loser, "databaseID", 0), len(match["alive"])))
        if len(match["alive"]) <= 1:
            if match["alive"]:
                match["placements"].append(match["alive"].pop())
            self._settle(match_id, match)
        elif loser is not None:
            if loser.cell is not None:
                loser.destroyCellEntity()
            self._returnToWorld(loser)
            match["returned"].add(loserId)

    def _returnToWorld(self, avatar):
        if avatar.isDestroyed:
            return
        avatar._pendingSpaceIndex = 1
        avatar._pendingSpaceTries = 0
        avatar.enterSpace(1)

    def _settle(self, match_id, match):
        # placements records the elimination order (earliest first); rank
        # order is its reverse so the final survivor receives first place.
        for rank, entity_id in enumerate(reversed(match["placements"]), 1):
            avatar = self._avatar(entity_id)
            self._avatarMatch.pop(entity_id, None)
            if avatar is None:
                continue
            avatar._mazeMatchId = 0
            avatar._mazeSpaceIndex = 0
            reward = maze_brawl.placement_reward(rank)
            if avatar.cell is not None:
                avatar.cell.equipGrantCost(5, reward, 0, 0)
                avatar.writeToDB()
            else:
                ERROR_MSG("MAZE REWARD DEFERRED match=%i dbid=%i gold=%i reason=no-cell" % (
                    match_id, avatar.databaseID, reward))
            if avatar.client is not None:
                avatar.client.onMazeResult(rank, reward)
            if entity_id not in match["returned"]:
                self._returnToWorld(avatar)
            INFO_MSG("MAZE RESULT match=%i dbid=%i rank=%i gold=+%i" % (
                match_id, avatar.databaseID, rank, reward))
        self._spaceCleanup[match_id] = match["space"]
        self.addTimer(3.0, 0.0, TIMER_CLEANUP_BASE + match_id)
        self._matches.pop(match_id, None)
        self._pairNext()

    def onTimer(self, timerID, userArg):
        match_id = userArg - TIMER_CLEANUP_BASE
        space_index = self._spaceCleanup.pop(match_id, 0)
        if not space_index:
            return
        space = spaceByIndex.pop(space_index, None)
        if space is not None and not space.isDestroyed:
            space.destroy()
