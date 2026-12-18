# -*- coding: utf-8 -*-
"""Behavioral tests for solo and Party challenge orchestration."""

import importlib.util
import sys
import types
from pathlib import Path

import pytest


ROOT = Path(__file__).resolve().parents[2]
SCRIPTS = ROOT / "templates" / "assets" / "scripts"
sys.path.insert(0, str(SCRIPTS / "common"))
import challenges


class FakeClient:
    def __init__(self):
        self.results = []
        self.started = []

    def onChallengeResult(self, *args):
        self.results.append(args)

    def onChallengeStarted(self, *args):
        self.started.append(args)


class FakeAvatar:
    className = "Avatar"

    def __init__(self, entity_id, dbid, gold, mgr):
        self.id = entity_id
        self.databaseID = dbid
        self.name = "avatar-%s" % entity_id
        self._partyId = 90
        self.challengeClears = []
        self.client = FakeClient()
        self.entered = []
        self.writes = 0
        self.write_successes = []
        self.grants = []
        self.pendingChallengeRefundId = 0
        self.challengeRefundSequence = 0
        self.pendingChallengeRefundGold = 0
        self._challengeRefundInFlight = 0
        self._challengeRefundIntentSaved = 0
        self._challengeRefundCellReadyForPayout = 0
        self.challenge_refunds = []
        self.challengeAttemptDay = 0
        self.challengeAttemptCounts = []
        self.challengeRewardSequence = 0
        self.pendingChallengeRewardId = 0
        self.pendingChallengeRewardGold = 0
        self._challengeRewardIntentSaved = 0
        self._challengeRewardSaveInFlight = 0
        self._challengeRewardInFlight = 0
        self._challengeRewardCellReadyForPayout = 0
        self.challenge_rewards = []
        self.last_challenge_reward_id = 0
        self.mgr = mgr
        self.cell = self
        self.bag = types.SimpleNamespace(gold=gold)

    def challengeSpendTicket(self, mode, amount):
        ok = self.bag.gold >= amount
        if ok:
            self.bag.gold -= amount
        self.mgr.onChallengeTicketDone(self.id, mode, 1 if ok else 0)

    def equipGrantCost(self, _tag, gold, _item_id, _count):
        self.bag.gold += gold
        self.grants.append(gold)

    def _tryPendingChallengeRefund(self):
        receipt = self.pendingChallengeRefundId
        if (receipt and self.cell is not None
                and self._challengeRefundIntentSaved == receipt
                and self._challengeRefundInFlight != receipt):
            self._challengeRefundCellReadyForPayout = 1
            self._challengeRefundInFlight = receipt
            self.cell.challengeRefund(receipt, self.pendingChallengeRefundGold)

    def challengeRefund(self, receipt, amount):
        self.challenge_refunds.append((receipt, amount))
        self.bag.gold += amount
        self.onChallengeRefundDone(receipt, 1)

    def onChallengeRefundDone(self, receipt, ok):
        if ok and receipt == self.pendingChallengeRefundId:
            self.pendingChallengeRefundId = 0
            self.pendingChallengeRefundGold = 0
            self._challengeRefundInFlight = 0
            self._challengeRefundCellReadyForPayout = 0

    def _tryPendingChallengeReward(self):
        receipt = self.pendingChallengeRewardId
        self._challengeRewardCellReadyForPayout = 1
        if (receipt and self.cell is not None
                and self._challengeRewardIntentSaved == receipt
                and self._challengeRewardInFlight != receipt):
            self._challengeRewardInFlight = receipt
            self.cell.challengeRewardGrant(receipt, self.pendingChallengeRewardGold)

    def challengeRewardGrant(self, receipt, amount):
        self.challenge_rewards.append((receipt, amount))
        if receipt > self.last_challenge_reward_id:
            self.bag.gold += amount
            self.last_challenge_reward_id = receipt
        self.onChallengeRewardDone(receipt, 1)

    def onChallengeRewardDone(self, receipt, ok):
        if ok and receipt == self.pendingChallengeRewardId:
            self.pendingChallengeRewardId = 0
            self.pendingChallengeRewardGold = 0
            self._challengeRewardIntentSaved = 0
            self._challengeRewardInFlight = 0

    def writeToDB(self, callback=None, *_args):
        self.writes += 1
        if callback is not None:
            success = self.write_successes.pop(0) if self.write_successes else True
            callback(success, self)

    def enterSpace(self, space_index):
        self.entered.append(space_index)
        if space_index == 1 and self.cell is not None:
            self._tryPendingChallengeRefund()
            self._tryPendingChallengeReward()

    def _claimWorldBossReward(self):
        self.world_boss_claim_requested = True


class FakeParty:
    className = "Party"

    def __init__(self, leader_dbid, avatars):
        self.leaderDbid = leader_dbid
        self.members = [{"dbid": avatar.databaseID} for avatar in avatars]
        self.by_dbid = {avatar.databaseID: avatar for avatar in avatars}

    def _memberAvatar(self, dbid):
        return self.by_dbid.get(dbid)


class FakeSpaceRegistry:
    className = "Spaces"

    def __init__(self):
        self.created = []

    def createSpace(self, *args):
        self.created.append(args)
        if getattr(self, "fail", False):
            return None
        return types.SimpleNamespace(isDestroyed=False)


def make_manager(monkeypatch, gold=(100, 100)):
    fake_engine = types.ModuleType("KBEngine")

    class Entity:
        def __init__(self):
            self.id = 500
            self._timer = 0

        def addTimer(self, *_args):
            self._timer += 1
            return self._timer

        def delTimer(self, _timer_id):
            pass

    fake_engine.Entity = Entity
    fake_engine.entities = {}
    fake_engine.globalData = {}
    monkeypatch.setitem(sys.modules, "KBEngine", fake_engine)
    fake_debug = types.ModuleType("KBEDebug")
    fake_debug.INFO_MSG = lambda *_args: None
    fake_debug.DEBUG_MSG = lambda *_args: None
    fake_debug.ERROR_MSG = lambda *_args: None
    monkeypatch.setitem(sys.modules, "KBEDebug", fake_debug)
    monkeypatch.setitem(sys.modules, "challenges", challenges)
    space_registry = types.ModuleType("Spaces")
    space_registry.spaceByIndex = {}
    monkeypatch.setitem(sys.modules, "Spaces", space_registry)

    module_name = "test_challenge_mgr_under_test"
    spec = importlib.util.spec_from_file_location(
        module_name, SCRIPTS / "base" / "ChallengeMgr.py")
    module = importlib.util.module_from_spec(spec)
    monkeypatch.setitem(sys.modules, module_name, module)
    spec.loader.exec_module(module)
    manager = module.ChallengeMgr()
    avatars = [FakeAvatar(i + 1, i + 101, balance, manager)
               for i, balance in enumerate(gold)]
    party = FakeParty(avatars[0].databaseID, avatars)
    spaces = FakeSpaceRegistry()
    fake_engine.entities.update({avatar.id: avatar for avatar in avatars})
    fake_engine.entities.update({90: party, 91: spaces})
    return manager, avatars, spaces


def test_party_challenge_charges_each_member_enters_together_and_settles(monkeypatch):
    manager, avatars, spaces = make_manager(monkeypatch)

    manager.startChallenge(avatars[0].id, 1)

    state = manager._active[avatars[0].id]
    assert manager._active[avatars[1].id] is state
    assert [avatar.bag.gold for avatar in avatars] == [75, 75]
    assert [avatar.writes for avatar in avatars] == [2, 2]
    assert len(spaces.created) == 1
    manager.onChallengeSpaceReady(avatars[0].id, state["space"])
    assert [avatar.entered for avatar in avatars] == [[state["space"]], [state["space"]]]
    assert not state["entered"]
    assert all(not avatar.client.started for avatar in avatars)
    for avatar in avatars:
        manager.onChallengeAvatarEntered(avatar.id, state["space"])
    assert state["entered"]
    assert all(avatar.client.started == [(1, state["space"])] for avatar in avatars)

    manager.completeChallenge(avatars[1].id, 1)

    assert all(1 in avatar.challengeClears for avatar in avatars)
    assert all(avatar.challenge_rewards for avatar in avatars)
    assert all(avatar.entered[-1] == 1 for avatar in avatars)
    assert all(avatar.id not in manager._active for avatar in avatars)


def test_party_challenge_refunds_prior_ticket_when_a_later_member_cannot_pay(monkeypatch):
    manager, avatars, _spaces = make_manager(monkeypatch, gold=(100, 10))

    manager.startChallenge(avatars[0].id, 1)

    assert [avatar.bag.gold for avatar in avatars] == [100, 10]
    assert not manager._active
    assert not manager._pendingStarts
    assert all(avatar.client.results == [(1, 0, 0, 0)] for avatar in avatars)
    assert avatars[0].challenge_refunds == [(1, 25)]
    assert avatars[0].bag.gold == 100


def test_challenge_waits_for_cell_entry_and_retries_members_without_a_cell(monkeypatch):
    manager, avatars, spaces = make_manager(monkeypatch)
    manager.startChallenge(avatars[0].id, 1)
    state = manager._active[avatars[0].id]
    avatars[1].cell = None
    manager.onChallengeSpaceReady(avatars[0].id, state["space"])

    assert len(spaces.created) == 1
    assert avatars[1].entered == [state["space"]]
    assert not state["entered"]
    assert state["readyToken"] in manager._readyTimeouts
    assert not avatars[0].client.started

    avatars[1].cell = avatars[1]
    for avatar in avatars:
        manager.onChallengeAvatarEntered(avatar.id, state["space"])

    assert state["entered"]
    assert state["readyToken"] not in manager._readyTimeouts
    assert all(avatar.client.started == [(1, state["space"])] for avatar in avatars)


def test_challenge_start_timeout_returns_an_entered_avatar_and_stranded_member(monkeypatch):
    manager, avatars, _spaces = make_manager(monkeypatch)
    manager.startChallenge(avatars[0].id, 1)
    state = manager._active[avatars[0].id]
    manager.onChallengeSpaceReady(avatars[0].id, state["space"])
    manager.onChallengeAvatarEntered(avatars[0].id, state["space"])
    avatars[1].cell = None

    manager._failChallenge(avatars[0].id, refund=True)

    assert avatars[0].entered[-1] == 1
    assert avatars[1].entered[-1] == 1
    assert not avatars[0].pendingChallengeRefundId
    assert avatars[0].challenge_refunds
    assert avatars[1].pendingChallengeRefundId
    assert not manager._active


def test_challenge_refund_waits_for_cell_recovery_and_is_receipted(monkeypatch):
    manager, avatars, _spaces = make_manager(monkeypatch)
    manager.startChallenge(avatars[0].id, 1)
    state = manager._active[avatars[0].id]
    avatars[1].cell = None

    manager._failChallenge(avatars[0].id, refund=True)

    stranded = avatars[1]
    assert stranded.pendingChallengeRefundId > 0
    assert stranded.pendingChallengeRefundGold == state["ticket"]
    assert not stranded.challenge_refunds
    assert stranded.entered[-1] == 1

    stranded.cell = stranded
    stranded._tryPendingChallengeRefund()
    assert len(stranded.challenge_refunds) == 1
    assert stranded.bag.gold == 100
    assert stranded.pendingChallengeRefundId == 0


def test_challenge_attempts_are_limited_per_mode_and_reset_by_server_day(monkeypatch):
    manager, avatars, _spaces = make_manager(monkeypatch, gold=(500,))
    avatar = avatars[0]
    avatar._partyId = 0

    for _ in range(challenges.CHALLENGE_DAILY_ATTEMPTS):
        manager.startChallenge(avatar.id, 1)
        state = manager._active[avatar.id]
        manager.onChallengeSpaceReady(avatar.id, state["space"])
        manager.onChallengeAvatarEntered(avatar.id, state["space"])
        manager.completeChallenge(avatar.id, 1)

    assert avatar.challengeAttemptCounts == [3, 0, 0, 0]
    before = avatar.bag.gold
    manager.startChallenge(avatar.id, 1)
    assert avatar.bag.gold == before
    assert avatar.client.results[-1] == (1, 0, 0, 0)

    avatar.challengeAttemptDay -= 1
    manager.startChallenge(avatar.id, 1)
    assert avatar.challengeAttemptDay == manager._active[avatar.id]["attemptDay"]
    assert avatar.challengeAttemptCounts == [1, 0, 0, 0]


def test_challenge_space_creation_failure_rolls_back_attempt_and_ticket(monkeypatch):
    manager, avatars, spaces = make_manager(monkeypatch, gold=(100,))
    avatars[0]._partyId = 0
    spaces.fail = True

    manager.startChallenge(avatars[0].id, 1)

    avatar = avatars[0]
    assert avatar.bag.gold == 100
    assert avatar.challengeAttemptDay == 0
    assert avatar.challengeAttemptCounts == []
    assert not manager._pendingStarts
    assert avatar.client.results == [(1, 0, 0, 0)]


def test_challenge_attempt_rollback_retries_failed_database_save(monkeypatch):
    manager, avatars, spaces = make_manager(monkeypatch)
    avatars[0]._partyId = 0
    avatars[0].write_successes = [True, True, False, True]
    spaces.fail = True

    manager.startChallenge(avatars[0].id, 1)

    avatar = avatars[0]
    assert avatar.challengeAttemptDay == 0
    assert avatar.challengeAttemptCounts == []
    assert avatar.bag.gold == 75
    assert avatar.client.results == []
    assert len(manager._attemptRollbacks) == 1

    token = next(iter(manager._attemptRollbacks))
    manager.onTimer(0, token)

    assert avatar.bag.gold == 100
    assert avatar.client.results == [(1, 0, 0, 0)]
    assert not manager._attemptRollbacks


def test_challenge_reward_waits_for_cell_recovery_and_is_receipted(monkeypatch):
    manager, avatars, _spaces = make_manager(monkeypatch, gold=(100,))
    avatar = avatars[0]
    avatar._partyId = 0
    manager.startChallenge(avatar.id, 1)
    state = manager._active[avatar.id]
    manager.onChallengeSpaceReady(avatar.id, state["space"])
    manager.onChallengeAvatarEntered(avatar.id, state["space"])
    avatar.cell = None

    manager.completeChallenge(avatar.id, 1)

    receipt = avatar.pendingChallengeRewardId
    reward = avatar.pendingChallengeRewardGold
    assert receipt > 0
    assert reward > 0
    assert not avatar.challenge_rewards

    avatar.cell = avatar
    avatar._tryPendingChallengeReward()
    assert avatar.bag.gold == 75 + reward
    assert avatar.pendingChallengeRewardId == 0
    avatar.challengeRewardGrant(receipt, reward)
    assert avatar.bag.gold == 75 + reward


def test_world_boss_aggregates_shards_then_publishes_independent_rewards(monkeypatch):
    manager, avatars, _spaces = make_manager(monkeypatch)
    manager.onWorldBossDamage(avatars[0].databaseID, 40)
    manager.onWorldBossDamage(avatars[1].databaseID, 20)

    manager.onWorldBossDefeated()
    assert "demoWorldBossRound" not in sys.modules["KBEngine"].globalData
    manager.onTimer(0, 40000)

    data = sys.modules["KBEngine"].globalData
    assert data["demoWorldBossRound"] == 1
    assert data[challenges.world_boss_reward_key(avatars[0].databaseID)] == {
        "rank": 1, "gold": 1000, "damage": 40, "receiptId": 1}
    assert data[challenges.world_boss_reward_key(avatars[1].databaseID)] == {
        "rank": 2, "gold": 500, "damage": 20, "receiptId": 1}
    assert not any(key.startswith(challenges.WORLD_BOSS_DAMAGE_PREFIX) for key in data)
    assert all(getattr(avatar, "world_boss_claim_requested", False) for avatar in avatars)


def test_only_party_leader_can_start_group_challenge(monkeypatch):
    manager, avatars, spaces = make_manager(monkeypatch)

    manager.startChallenge(avatars[1].id, 1)

    assert not manager._active
    assert not spaces.created
    assert all(avatar.bag.gold == 100 for avatar in avatars)
