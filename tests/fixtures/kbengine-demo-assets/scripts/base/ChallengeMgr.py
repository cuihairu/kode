# -*- coding: utf-8 -*-
import KBEngine
from KBEDebug import *
import challenges
from Spaces import spaceByIndex

TIMER_CHALLENGE_CLEANUP_BASE = 20000
TIMER_CHALLENGE_READY_BASE = 30000


class ChallengeMgr(KBEngine.Entity):
    """Resident challenge entry/settlement and world-boss damage board."""

    def __init__(self):
        KBEngine.Entity.__init__(self)
        self._nextInstance = 0
        self._active = {}
        self._pendingStarts = {}
        self._worldBossDamage = {}
        self._cleanup = {}
        self._readyTimeouts = {}
        self._nextReadyTimeout = 0
        INFO_MSG("ChallengeMgr[%i] created" % self.id)

    def _avatar(self, entityId):
        avatar = KBEngine.entities.get(entityId)
        return avatar if avatar is not None and getattr(avatar, "className", "") == "Avatar" else None

    def startChallenge(self, entityId, mode):
        avatar = self._avatar(entityId)
        config = challenges.challenge_mode(mode)
        if (avatar is None or avatar.cell is None or config is None
                or entityId in self._active or entityId in self._pendingStarts):
            if avatar is not None and avatar.client is not None:
                avatar.client.onChallengeResult(max(0, int(mode)), 0, 0, 0)
            return
        ticket = int(config["ticket"])
        self._pendingStarts[entityId] = {"mode": mode, "config": config,
                                         "ticket": ticket}
        avatar.cell.challengeSpendTicket(mode, ticket)

    def onChallengeTicketDone(self, entityId, mode, ok):
        """Cell-authoritative ticket debit callback (bag is CELL_PUBLIC)."""
        avatar = self._avatar(entityId)
        pending = self._pendingStarts.get(entityId)
        if avatar is None or pending is None or pending["mode"] != mode:
            return
        self._pendingStarts.pop(entityId, None)
        if not ok:
            if avatar.client is not None:
                avatar.client.onChallengeResult(mode, 0, 0, 0)
            INFO_MSG("CHALLENGE DENY dbid=%i mode=%i reason=insufficient-ticket" % (
                avatar.databaseID, mode))
            return
        self._createChallengeSpace(avatar, mode, pending)

    def _createChallengeSpace(self, avatar, mode, pending):
        entityId = avatar.id
        config = pending["config"]
        spaces = next((entity for entity in KBEngine.entities.values()
                       if getattr(entity, "className", "") == "Spaces"), None)
        self._nextInstance += 1
        space_index = challenges.CHALLENGE_SPACE_INDEX_BASE + self._nextInstance
        space = spaces.createSpace(space_index, config["spaceKind"], 0,
                                   avatar.id, mode, config["bossHp"]) if spaces else None
        if space is None:
            if avatar.cell is not None:
                avatar.cell.equipGrantCost(5, pending["ticket"], 0, 0)
            avatar.client.onChallengeResult(mode, 0, 0, 0) if avatar.client is not None else None
            return
        self._active[entityId] = {"mode": mode, "space": space_index,
                                  "started": challenges.now(), "ticket": pending["ticket"],
                                  "entered": False, "readyToken": 0}
        self._nextReadyTimeout += 1
        token = TIMER_CHALLENGE_READY_BASE + self._nextReadyTimeout
        self._active[entityId]["readyToken"] = token
        self._readyTimeouts[token] = entityId
        self._active[entityId]["readyTimerId"] = self.addTimer(30.0, 0.0, token)
        avatar._challengeMode = mode
        avatar._challengeSpace = space_index
        INFO_MSG("CHALLENGE ENTER REQUEST dbid=%i mode=%i space=%i ticket=%i" % (
            avatar.databaseID, mode, space_index, ticket))

    def onChallengeSpaceReady(self, avatarId, spaceIndex):
        avatar = self._avatar(avatarId)
        state = self._active.get(avatarId)
        if avatar is None or state is None or state["space"] != spaceIndex:
            return
        token = state.get("readyToken", 0)
        if token:
            self._readyTimeouts.pop(token, None)
            timer_id = state.get("readyTimerId")
            if timer_id is not None:
                self.delTimer(timer_id)
        state["entered"] = True
        avatar._pendingSpaceIndex = spaceIndex
        avatar._pendingSpaceTries = 0
        avatar.enterSpace(spaceIndex)
        if avatar.client is not None:
            avatar.client.onChallengeStarted(state["mode"], spaceIndex)

    def completeChallenge(self, entityId, mode):
        avatar = self._avatar(entityId)
        state = self._active.get(entityId)
        if avatar is None or state is None or state["mode"] != mode:
            return
        elapsed = max(0, int(challenges.now() - state["started"]))
        rank = challenges.challenge_rank(elapsed)
        clears = list(getattr(avatar, "challengeClears", []) or [])
        first_clear = mode not in clears
        if first_clear:
            clears.append(mode)
            avatar.challengeClears = clears
        reward = challenges.challenge_reward(mode, elapsed, first_clear)
        if avatar.cell is not None:
            avatar.cell.equipGrantCost(5, reward, 0, 0)
        else:
            ERROR_MSG("CHALLENGE REWARD DEFERRED dbid=%i mode=%i gold=%i reason=no-cell" % (
                avatar.databaseID, mode, reward))
        avatar.writeToDB()
        self._active.pop(entityId, None)
        avatar._challengeMode = 0
        avatar._challengeSpace = 0
        if avatar.client is not None:
            avatar.client.onChallengeResult(mode, rank, reward, 1 if first_clear else 0)
        self._returnToWorld(avatar)
        self._scheduleCleanup(state["space"])
        INFO_MSG("CHALLENGE CLEAR dbid=%i mode=%i rank=%i seconds=%i reward=%i first=%i" % (
            avatar.databaseID, mode, rank, elapsed, reward, 1 if first_clear else 0))

    def failChallenge(self, entityId, refund=False):
        state = self._active.pop(entityId, None)
        if state is None:
            return
        avatar = self._avatar(entityId)
        token = state.get("readyToken", 0)
        if token:
            self._readyTimeouts.pop(token, None)
            timer_id = state.get("readyTimerId")
            if timer_id is not None:
                self.delTimer(timer_id)
        if avatar is not None:
            avatar._challengeMode = 0
            avatar._challengeSpace = 0
            if refund:
                if avatar.cell is not None:
                    avatar.cell.equipGrantCost(5, state["ticket"], 0, 0)
                else:
                    ERROR_MSG("CHALLENGE REFUND DEFERRED dbid=%i mode=%i gold=%i reason=no-cell" % (
                        avatar.databaseID, state["mode"], state["ticket"]))
            if avatar.client is not None:
                avatar.client.onChallengeResult(state["mode"], 0, 0, 0)
        self._scheduleCleanup(state["space"])

    def _returnToWorld(self, avatar):
        avatar._pendingSpaceIndex = 1
        avatar._pendingSpaceTries = 0
        avatar.enterSpace(1)

    def onWorldBossDamage(self, dbid, damage):
        if dbid <= 0 or damage <= 0:
            return
        ledger = dict(KBEngine.globalData.get("demoWorldBossDamage") or {})
        key = str(int(dbid))
        ledger[key] = int(ledger.get(key, 0)) + int(damage)
        KBEngine.globalData["demoWorldBossDamage"] = ledger

    def onWorldBossDefeated(self):
        ledger = dict(KBEngine.globalData.get("demoWorldBossDamage") or {})
        ranking = challenges.world_boss_ranking(ledger)
        rewards = dict(KBEngine.globalData.get("demoWorldBossRewards") or {})
        receipt_id = int(KBEngine.globalData.get("demoWorldBossRound") or 0) + 1
        KBEngine.globalData["demoWorldBossRound"] = receipt_id
        for rank, (dbid, damage) in enumerate(ranking[:len(challenges.WORLD_BOSS_REWARDS)], 1):
            key = str(dbid)
            previous = rewards.get(key, {})
            rewards[key] = {"rank": rank,
                            "gold": int(previous.get("gold", 0)) + challenges.WORLD_BOSS_REWARDS[rank - 1],
                            "damage": int(previous.get("damage", 0)) + damage,
                            "receiptId": receipt_id}
        KBEngine.globalData["demoWorldBossDamage"] = {}
        KBEngine.globalData["demoWorldBossRewards"] = rewards
        # Rewards are held in dbmgr-synchronized globalData until each
        # participant's owning baseapp loads the Avatar and claims it.
        for avatar in list(KBEngine.entities.values()):
            if getattr(avatar, "className", "") == "Avatar":
                avatar._claimWorldBossReward()

    def _scheduleCleanup(self, spaceIndex):
        self._cleanup[spaceIndex] = spaceIndex
        self.addTimer(3.0, 0.0, TIMER_CHALLENGE_CLEANUP_BASE + spaceIndex)

    def onTimer(self, timerID, userArg):
        entity_id = self._readyTimeouts.pop(userArg, None)
        if entity_id is not None:
            state = self._active.get(entity_id)
            if state is not None:
                state["readyTimerId"] = None
            ERROR_MSG("CHALLENGE SPACE TIMEOUT entity=%i" % entity_id)
            self.failChallenge(entity_id, refund=True)
            return
        space_index = userArg - TIMER_CHALLENGE_CLEANUP_BASE
        if space_index not in self._cleanup:
            return
        self._cleanup.pop(space_index, None)
        space = spaceByIndex.pop(space_index, None)
        if space is not None and not space.isDestroyed:
            space.destroy()
