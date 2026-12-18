# -*- coding: utf-8 -*-
import KBEngine
from KBEDebug import *
import activities
import challenges
from Spaces import spaceByIndex

TIMER_CHALLENGE_CLEANUP_BASE = 20000
TIMER_CHALLENGE_READY_BASE = 30000
TIMER_WORLD_BOSS_SETTLE = 40000
TIMER_CHALLENGE_ATTEMPT_ROLLBACK_BASE = 50000
WORLD_BOSS_SETTLE_DELAY = 0.25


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
        self._nextAttemptRollback = 0
        self._attemptRollbacks = {}
        self._worldBossSettlePending = False
        self._worldBossSettleRound = 0
        INFO_MSG("ChallengeMgr[%i] created" % self.id)

    def _avatar(self, entityId):
        avatar = KBEngine.entities.get(entityId)
        return avatar if avatar is not None and getattr(avatar, "className", "") == "Avatar" else None

    def _challengeRoster(self, leader):
        """Snapshot an online Party roster; only its leader may launch."""
        party_id = getattr(leader, "_partyId", 0)
        party = KBEngine.entities.get(party_id) if party_id else None
        if party is None or getattr(party, "className", "") != "Party":
            return [leader]
        if int(getattr(party, "leaderDbid", 0)) != int(leader.databaseID):
            return None
        roster = []
        for row in list(getattr(party, "members", []) or []):
            member = party._memberAvatar(row.get("dbid", 0))
            if member is None or member.cell is None:
                return None
            roster.append(member)
        if leader not in roster or not roster:
            return None
        return roster

    def startChallenge(self, entityId, mode):
        avatar = self._avatar(entityId)
        config = challenges.challenge_mode(mode)
        roster = self._challengeRoster(avatar) if avatar is not None else None
        if (avatar is None or config is None or roster is None
                or any(member.id in self._active or member.id in self._pendingStarts
                       or getattr(member, "pendingChallengeRefundId", 0)
                       for member in roster)
                or (roster is not None and any(not challenges.challenge_attempt_available(
                    mode, activities.day_index(int(challenges.now())),
                    getattr(member, "challengeAttemptDay", 0),
                    getattr(member, "challengeAttemptCounts", []))
                    for member in roster))):
            if avatar is not None and avatar.client is not None:
                avatar.client.onChallengeResult(max(0, int(mode)), 0, 0, 0)
            return
        ticket = int(config["ticket"])
        pending = {"leader": entityId, "members": [member.id for member in roster],
                   "mode": mode, "config": config, "ticket": ticket,
                   "paid": [], "nextTicket": 0,
                   "attemptDay": activities.day_index(int(challenges.now()))}
        for member in roster:
            self._pendingStarts[member.id] = pending
        self._chargeNextMember(pending)

    def _chargeNextMember(self, pending):
        index = pending["nextTicket"]
        if index >= len(pending["members"]):
            self._reserveChallengeAttempts(pending)
            return
        avatar = self._avatar(pending["members"][index])
        if avatar is None or avatar.cell is None:
            self._failPendingChallenge(pending)
            return
        avatar.cell.challengeSpendTicket(pending["mode"], pending["ticket"])

    def _failPendingChallenge(self, pending):
        for entity_id in pending["members"]:
            self._pendingStarts.pop(entity_id, None)
        for entity_id in pending["paid"]:
            avatar = self._avatar(entity_id)
            if avatar is not None:
                self._queueChallengeRefund(avatar, pending["ticket"], 0)
        for entity_id in pending["members"]:
            avatar = self._avatar(entity_id)
            if avatar is not None and avatar.client is not None:
                avatar.client.onChallengeResult(pending["mode"], 0, 0, 0)

    def onChallengeTicketDone(self, entityId, mode, ok):
        """Cell-authoritative ticket debit callback (bag is CELL_PUBLIC)."""
        pending = self._pendingStarts.get(entityId)
        if (pending is None or pending["mode"] != mode
                or pending["members"][pending["nextTicket"]] != entityId):
            return
        if not ok:
            INFO_MSG("CHALLENGE DENY entity=%i mode=%i reason=insufficient-ticket" % (
                entityId, mode))
            self._failPendingChallenge(pending)
            return
        avatar = self._avatar(entityId)
        if avatar is None:
            self._failPendingChallenge(pending)
            return

        def onTicketSaved(success, _avatar):
            self.onChallengeTicketSaved(entityId, mode, success)

        avatar.writeToDB(onTicketSaved, 1)

    def onChallengeTicketSaved(self, entityId, mode, success):
        pending = self._pendingStarts.get(entityId)
        if (pending is None or pending["mode"] != mode
                or pending["members"][pending["nextTicket"]] != entityId):
            return
        if not success:
            pending["paid"].append(entityId)
            self._failPendingChallenge(pending)
            return
        pending["paid"].append(entityId)
        pending["nextTicket"] += 1
        self._chargeNextMember(pending)

    def _createChallengeSpace(self, pending):
        entityId = pending["leader"]
        avatar = self._avatar(entityId)
        if avatar is None:
            self._rollbackChallengeAttempts(pending, lambda: self._failPendingChallenge(pending))
            return
        mode = pending["mode"]
        config = pending["config"]
        ticket = pending["ticket"]
        spaces = next((entity for entity in KBEngine.entities.values()
                       if getattr(entity, "className", "") == "Spaces"), None)
        self._nextInstance += 1
        space_index = challenges.CHALLENGE_SPACE_INDEX_BASE + self._nextInstance
        space = spaces.createSpace(space_index, config["spaceKind"], 0,
                                   avatar.id, mode, config["bossHp"]) if spaces else None
        if space is None:
            self._rollbackChallengeAttempts(pending, lambda: self._failPendingChallenge(pending))
            return
        for member_id in pending["members"]:
            self._pendingStarts.pop(member_id, None)
        state = {"mode": mode, "space": space_index,
                 "started": challenges.now(), "ticket": ticket,
                 "members": list(pending["members"]),
                 "attemptDay": pending["attemptDay"],
                 "entered": False, "enteredMembers": [],
                 "spaceReady": False, "readyToken": 0}
        for member_id in state["members"]:
            self._active[member_id] = state
        self._nextReadyTimeout += 1
        token = TIMER_CHALLENGE_READY_BASE + self._nextReadyTimeout
        state["readyToken"] = token
        self._readyTimeouts[token] = entityId
        state["readyTimerId"] = self.addTimer(30.0, 0.0, token)
        for member_id in state["members"]:
            member = self._avatar(member_id)
            if member is not None:
                member._challengeMode = mode
                member._challengeSpace = space_index
                INFO_MSG("CHALLENGE ENTER REQUEST dbid=%i mode=%i space=%i ticket=%i" % (
                    member.databaseID, mode, space_index, ticket))

    def _reserveChallengeAttempts(self, pending):
        snapshots = {}
        pending["attemptSnapshots"] = snapshots
        members = []
        for member_id in pending["members"]:
            avatar = self._avatar(member_id)
            if avatar is None:
                self._rollbackChallengeAttempts(
                    pending, lambda: self._failPendingChallenge(pending))
                return
            old_day = int(getattr(avatar, "challengeAttemptDay", 0) or 0)
            old_counts = list(getattr(avatar, "challengeAttemptCounts", []) or [])
            updated = challenges.challenge_record_attempt(
                pending["mode"], pending["attemptDay"], old_day, old_counts)
            if updated is None:
                self._rollbackChallengeAttempts(pending, lambda: self._failPendingChallenge(pending))
                return
            snapshots[member_id] = (old_day, old_counts)
            avatar.challengeAttemptDay = pending["attemptDay"]
            avatar.challengeAttemptCounts = updated
            members.append(avatar)
        pending["attemptSnapshots"] = snapshots
        pending["attemptSaveRemaining"] = len(members)
        pending["attemptSaveFailed"] = False
        for avatar in members:
            def onAttemptSaved(success, _avatar, entity_id=avatar.id):
                if not success:
                    pending["attemptSaveFailed"] = True
                pending["attemptSaveRemaining"] -= 1
                if pending["attemptSaveRemaining"]:
                    return
                if pending["attemptSaveFailed"]:
                    self._rollbackChallengeAttempts(
                        pending, lambda: self._failPendingChallenge(pending))
                else:
                    self._createChallengeSpace(pending)

            avatar.writeToDB(onAttemptSaved, 1)

    def _rollbackChallengeAttempts(self, pending, callback):
        snapshots = pending.get("attemptSnapshots", {})
        if not snapshots:
            callback()
            return
        if pending.get("attemptRollbackInFlight"):
            return
        pending["attemptRollbackCallback"] = callback
        pending["attemptRollbackFailed"] = False
        remaining = [0]
        for member_id, (old_day, old_counts) in snapshots.items():
            avatar = self._avatar(member_id)
            if avatar is None:
                pending["attemptRollbackFailed"] = True
                continue
            avatar.challengeAttemptDay = old_day
            avatar.challengeAttemptCounts = old_counts
            remaining[0] += 1
        if pending["attemptRollbackFailed"]:
            self._scheduleAttemptRollback(pending)
            return
        if not remaining[0]:
            self._finishAttemptRollback(pending)
            return
        pending["attemptRollbackInFlight"] = True

        def onRollbackSaved(success, _avatar):
            if not success:
                pending["attemptRollbackFailed"] = True
            remaining[0] -= 1
            if not remaining[0]:
                pending["attemptRollbackInFlight"] = False
                if pending["attemptRollbackFailed"]:
                    ERROR_MSG("CHALLENGE ATTEMPT ROLLBACK SAVE FAILED; retrying")
                    self._scheduleAttemptRollback(pending)
                else:
                    self._finishAttemptRollback(pending)

        for member_id in snapshots:
            avatar = self._avatar(member_id)
            if avatar is not None:
                avatar.writeToDB(onRollbackSaved, 1)

    def _scheduleAttemptRollback(self, pending):
        if pending.get("attemptRollbackTimer") is not None:
            return
        self._nextAttemptRollback += 1
        token = TIMER_CHALLENGE_ATTEMPT_ROLLBACK_BASE + self._nextAttemptRollback
        pending["attemptRollbackTimer"] = token
        self._attemptRollbacks[token] = pending
        pending["attemptRollbackTimerId"] = self.addTimer(5.0, 0.0, token)

    def _finishAttemptRollback(self, pending):
        pending["attemptSnapshots"] = {}
        callback = pending.pop("attemptRollbackCallback", None)
        pending.pop("attemptRollbackInFlight", None)
        pending.pop("attemptRollbackFailed", None)
        if callback is not None:
            callback()

    def _retryAttemptRollback(self, token):
        pending = self._attemptRollbacks.pop(token, None)
        if pending is None:
            return
        pending["attemptRollbackTimer"] = None
        pending["attemptRollbackTimerId"] = None
        self._rollbackChallengeAttempts(
            pending, pending.get("attemptRollbackCallback", lambda: None))

    def onChallengeSpaceReady(self, avatarId, spaceIndex):
        avatar = self._avatar(avatarId)
        state = self._active.get(avatarId)
        if avatar is None or state is None or state["space"] != spaceIndex:
            return
        if state.get("spaceReady"):
            return
        state["spaceReady"] = True
        for member_id in state["members"]:
            member = self._avatar(member_id)
            if member is None:
                self._failChallenge(avatarId, refund=True)
                return
            member._pendingSpaceIndex = spaceIndex
            member._pendingSpaceTries = 0
            member.enterSpace(spaceIndex)

    def onChallengeAvatarEntered(self, avatarId, spaceIndex):
        """Complete the ready handshake only after every member owns its Cell."""
        state = self._active.get(avatarId)
        if (state is None or not state.get("spaceReady")
                or state["space"] != spaceIndex):
            return
        avatar = self._avatar(avatarId)
        if (avatar is None or avatar.cell is None
                or getattr(avatar, "_challengeSpace", 0) != spaceIndex):
            return
        entered = state["enteredMembers"]
        if avatarId not in entered:
            entered.append(avatarId)
        if len(entered) != len(state["members"]):
            return
        state["entered"] = True
        token = state.get("readyToken", 0)
        if token:
            self._readyTimeouts.pop(token, None)
            timer_id = state.get("readyTimerId")
            if timer_id is not None:
                self.delTimer(timer_id)
        for member_id in state["members"]:
            member = self._avatar(member_id)
            if member is not None and member.client is not None:
                member.client.onChallengeStarted(state["mode"], spaceIndex)

    def completeChallenge(self, entityId, mode):
        avatar = self._avatar(entityId)
        state = self._active.get(entityId)
        if avatar is None or state is None or state["mode"] != mode:
            return
        elapsed = max(0, int(challenges.now() - state["started"]))
        rank = challenges.challenge_rank(elapsed)
        for member_id in state["members"]:
            member = self._avatar(member_id)
            self._active.pop(member_id, None)
            if member is None:
                continue
            clears = list(getattr(member, "challengeClears", []) or [])
            first_clear = mode not in clears
            if first_clear:
                clears.append(mode)
                member.challengeClears = clears
            reward = challenges.challenge_reward(mode, elapsed, first_clear)
            member.challengeRewardSequence = int(
                getattr(member, "challengeRewardSequence", 0) or 0) + 1
            receipt_id = member.challengeRewardSequence
            member.pendingChallengeRewardId = receipt_id
            member.pendingChallengeRewardGold = reward
            member._challengeRewardCellReadyForPayout = 0
            member._challengeMode = 0
            member._challengeSpace = 0

            def onRewardIntentSaved(success, _member, avatar=member, receipt=receipt_id):
                avatar._challengeRewardSaveInFlight = 0
                if success:
                    avatar._challengeRewardIntentSaved = receipt
                    if getattr(avatar, "_challengeRewardCellReadyForPayout", 0):
                        avatar._tryPendingChallengeReward()
                else:
                    ERROR_MSG("CHALLENGE REWARD INTENT SAVE FAILED dbid=%i receipt=%i" % (
                        avatar.databaseID, receipt))

            member._challengeRewardSaveInFlight = receipt_id
            member.writeToDB(onRewardIntentSaved, 1)
            if member.client is not None:
                member.client.onChallengeResult(mode, rank, reward, 1 if first_clear else 0)
            self._returnToWorld(member)
        self._scheduleCleanup(state["space"])
        INFO_MSG("CHALLENGE CLEAR members=%i mode=%i rank=%i seconds=%i" % (
            len(state["members"]), mode, rank, elapsed))

    def failChallenge(self, entityId):
        """BaseMethod exposed to other entities; keep its .def arity exact."""
        self._failChallenge(entityId, refund=False)

    def _failChallenge(self, entityId, refund):
        state = self._active.get(entityId)
        if state is None:
            return
        for member_id in state["members"]:
            self._active.pop(member_id, None)
        token = state.get("readyToken", 0)
        if token:
            self._readyTimeouts.pop(token, None)
            timer_id = state.get("readyTimerId")
            if timer_id is not None:
                self.delTimer(timer_id)
        for member_id in state["members"]:
            avatar = self._avatar(member_id)
            if avatar is None:
                continue
            avatar._challengeMode = 0
            avatar._challengeSpace = 0
            if refund:
                self._queueChallengeRefund(
                    avatar, state["ticket"], state["space"], waitForWorld=True)
            if avatar.client is not None:
                avatar.client.onChallengeResult(state["mode"], 0, 0, 0)
            if refund:
                self._returnToWorld(avatar)
            elif (not refund and member_id != entityId
                    and member_id in state.get("enteredMembers", [])):
                self._returnToWorld(avatar)
        self._scheduleCleanup(state["space"])

    def _queueChallengeRefund(self, avatar, amount, spaceIndex, waitForWorld=False):
        """Persist a refund intent before asking the Cell to apply it.

        The Inventory receipt makes retries safe if either side restarts
        between the bag update and clearing the Base-side pending intent.
        """
        if getattr(avatar, "pendingChallengeRefundId", 0):
            return
        receipt_id = int(getattr(avatar, "challengeRefundSequence", 0) or 0) + 1
        avatar.challengeRefundSequence = receipt_id
        avatar.pendingChallengeRefundId = receipt_id
        avatar.pendingChallengeRefundGold = int(amount)
        avatar._challengeRefundRequiresWorld = 1 if waitForWorld else 0
        if waitForWorld:
            avatar._challengeRefundCellReadyForPayout = 0
        avatar._challengeRefundSaveInFlight = receipt_id

        def onIntentSaved(success, _avatar):
            avatar._challengeRefundSaveInFlight = 0
            if success:
                avatar._challengeRefundIntentSaved = receipt_id
                if (not waitForWorld
                        or getattr(avatar, "_challengeRefundCellReadyForPayout", 0)):
                    avatar._tryPendingChallengeRefund()
            else:
                ERROR_MSG("CHALLENGE REFUND INTENT SAVE FAILED dbid=%i receipt=%i" % (
                    avatar.databaseID, receipt_id))

        avatar.writeToDB(onIntentSaved, 1)
        INFO_MSG("CHALLENGE REFUND QUEUED dbid=%i space=%i receipt=%i gold=%i" % (
            avatar.databaseID, spaceIndex, receipt_id, amount))

    def _returnToWorld(self, avatar):
        avatar._pendingSpaceIndex = 1
        avatar._pendingSpaceTries = 0
        avatar.enterSpace(1)

    def onWorldBossDamage(self, dbid, damage):
        if dbid <= 0 or damage <= 0:
            return
        round_id = int(KBEngine.globalData.get("demoWorldBossRound") or 0)
        shard_key = challenges.world_boss_damage_key(round_id, self.id)
        ledger = dict(KBEngine.globalData.get(shard_key) or {})
        key = str(int(dbid))
        ledger[key] = int(ledger.get(key, 0)) + int(damage)
        KBEngine.globalData[shard_key] = ledger

    def onWorldBossDefeated(self):
        if self._worldBossSettlePending:
            return
        self._worldBossSettlePending = True
        self._worldBossSettleRound = int(KBEngine.globalData.get("demoWorldBossRound") or 0)
        self.addTimer(WORLD_BOSS_SETTLE_DELAY, 0.0, TIMER_WORLD_BOSS_SETTLE)

    def _settleWorldBossDefeated(self):
        round_id = self._worldBossSettleRound
        if int(KBEngine.globalData.get("demoWorldBossRound") or 0) != round_id:
            self._worldBossSettlePending = False
            return
        ledger = challenges.world_boss_damage_totals(KBEngine.globalData, round_id)
        ranking = challenges.world_boss_ranking(ledger)
        receipt_id = round_id + 1
        KBEngine.globalData["demoWorldBossRound"] = receipt_id
        for rank, (dbid, damage) in enumerate(ranking[:len(challenges.WORLD_BOSS_REWARDS)], 1):
            reward_key = challenges.world_boss_reward_key(dbid)
            previous = KBEngine.globalData.get(reward_key) or {}
            KBEngine.globalData[reward_key] = challenges.merge_world_boss_reward(
                previous, rank, challenges.WORLD_BOSS_REWARDS[rank - 1],
                damage, receipt_id)
        for shard_key in list(KBEngine.globalData.keys()):
            if isinstance(shard_key, str) and shard_key.startswith("%s%i:" % (
                    challenges.WORLD_BOSS_DAMAGE_PREFIX, round_id)):
                del KBEngine.globalData[shard_key]
        # Rewards are held in dbmgr-synchronized globalData until each
        # participant's owning baseapp loads the Avatar and claims it.
        for avatar in list(KBEngine.entities.values()):
            if getattr(avatar, "className", "") == "Avatar":
                avatar._claimWorldBossReward()
        self._worldBossSettlePending = False

    def _scheduleCleanup(self, spaceIndex):
        self._cleanup[spaceIndex] = spaceIndex
        self.addTimer(3.0, 0.0, TIMER_CHALLENGE_CLEANUP_BASE + spaceIndex)

    def onTimer(self, timerID, userArg):
        if userArg == TIMER_WORLD_BOSS_SETTLE:
            self._settleWorldBossDefeated()
            return
        if userArg in self._attemptRollbacks:
            self._retryAttemptRollback(userArg)
            return
        entity_id = self._readyTimeouts.pop(userArg, None)
        if entity_id is not None:
            state = self._active.get(entity_id)
            if state is not None:
                state["readyTimerId"] = None
            ERROR_MSG("CHALLENGE SPACE TIMEOUT entity=%i" % entity_id)
            self._failChallenge(entity_id, refund=True)
            return
        space_index = userArg - TIMER_CHALLENGE_CLEANUP_BASE
        if space_index not in self._cleanup:
            return
        self._cleanup.pop(space_index, None)
        space = spaceByIndex.pop(space_index, None)
        if space is not None and not space.isDestroyed:
            space.destroy()
