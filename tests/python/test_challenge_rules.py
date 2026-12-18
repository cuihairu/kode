from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).parents[2] / "templates" / "assets" / "scripts" / "common"))

import challenges
import pytest


def test_four_challenge_modes_scale_space_ticket_hp_and_reward():
    modes = [challenges.challenge_mode(mode) for mode in range(1, 5)]
    assert [mode["spaceKind"] for mode in modes] == [4, 5, 6, 7]
    assert [mode["ticket"] for mode in modes] == [25, 50, 75, 100]
    assert [mode["bossHp"] for mode in modes] == [300, 600, 900, 1200]
    assert [mode["reward"] for mode in modes] == [180, 360, 540, 720]
    assert challenges.challenge_mode(0) is None
    assert challenges.challenge_mode(True) is None


def test_daily_challenge_attempts_are_per_mode_and_day():
    assert challenges.CHALLENGE_DAILY_ATTEMPTS == 3
    assert challenges.challenge_daily_counts(10, 9, [3, 2]) == [0, 0, 0, 0]
    assert challenges.challenge_daily_counts(10, 10, [3, 2]) == [3, 2, 0, 0]
    assert not challenges.challenge_attempt_available(1, 10, 10, [3, 0, 0, 0])
    assert challenges.challenge_attempt_available(2, 10, 10, [3, 0, 0, 0])
    assert challenges.challenge_record_attempt(2, 10, 10, [3, 0, 0, 0]) == [3, 1, 0, 0]
    assert challenges.challenge_record_attempt(1, 10, 10, [3, 0, 0, 0]) is None


def test_clear_grade_and_first_clear_bonus():
    assert [challenges.challenge_rank(seconds) for seconds in (60, 61, 180, 181)] == [1, 2, 2, 3]
    assert challenges.challenge_reward(1, 30, True) == 460
    assert challenges.challenge_reward(1, 30, False) == 280
    with pytest.raises(ValueError):
        challenges.challenge_reward(5, 30, True)


def test_world_boss_damage_board_is_stable_for_ties():
    assert challenges.world_boss_ranking({"8": 20, "3": 20, "5": 60}) == [
        (5, 60), (3, 20), (8, 20)]
    assert challenges.WORLD_BOSS_REWARDS == (1000, 500, 250)


def test_world_boss_damage_shards_merge_without_key_collisions():
    shared = {
        challenges.world_boss_damage_key(4, 100): {"8": 10, "3": 5},
        challenges.world_boss_damage_key(4, 200): {"8": 7, "5": 9},
        challenges.world_boss_damage_key(3, 100): {"8": 99},
    }
    assert challenges.world_boss_damage_totals(shared, 4) == {
        "8": 17, "3": 5, "5": 9}
    assert challenges.world_boss_reward_key(8) != challenges.world_boss_reward_key(3)


def test_world_boss_reward_accumulates_by_player_key():
    assert challenges.merge_world_boss_reward(
        {"gold": 25, "damage": 100, "receiptId": 1}, 2, 500, 40, 2) == {
        "rank": 2, "gold": 525, "damage": 140, "receiptId": 2}


def test_world_boss_claim_consumes_its_receipt():
    rewards = {"42": {"receiptId": 7, "gold": 100, "rank": 1}}
    assert challenges.consume_world_boss_claim(rewards, 42, 7, 100) == {}
    assert rewards["42"]["gold"] == 100


def test_world_boss_claim_preserves_gold_added_by_an_inflight_newer_round():
    rewards = {"42": {"receiptId": 8, "gold": 150, "rank": 2, "damage": 90}}
    assert challenges.consume_world_boss_claim(rewards, 42, 7, 100) == {
        "42": {"receiptId": 8, "gold": 50, "rank": 2, "damage": 90}}


def test_challenge_ticket_and_rewards_use_cell_authoritative_bag_channel():
    root = Path(__file__).parents[2] / "templates" / "assets" / "scripts"
    manager = (root / "base" / "ChallengeMgr.py").read_text(encoding="utf-8")
    cell_avatar = (root / "cell" / "Avatar.py").read_text(encoding="utf-8")
    avatar = (root / "base" / "Avatar.py").read_text(encoding="utf-8")
    interface = (root / "entity_defs" / "interfaces" / "ChallengeGoer.def").read_text(
        encoding="utf-8")
    inventory = (root / "entity_defs" / "components" / "Inventory.def").read_text(
        encoding="utf-8")
    challenge_refund = manager.split("def _queueChallengeRefund", 1)[1].split(
        "def _returnToWorld", 1)[0]
    refund_callback = avatar.split("def onChallengeRefundDone", 1)[1].split(
        "def onLoseCell", 1)[0]
    on_get_cell = avatar.split("def onGetCell", 1)[1].split(
        "def _tryPendingChallengeRefund", 1)[0]
    world_boss_claim = avatar.split("def onWorldBossRewardDone", 1)[1].split(
        "def _findMazeMgr", 1)[0]
    monthly_card_buy = avatar.split("def reqBuyMonthlyCard", 1)[1].split(
        "def reqClaimMonthlyCardReward", 1)[0]
    assert "def _challengeRoster(self, leader):" in manager
    assert 'getattr(party, "leaderDbid", 0)' in manager
    assert '"members": [member.id for member in roster]' in manager
    assert "for member_id in state[\"members\"]:" in manager
    assert "avatar.bag.gold" not in manager
    assert 'ticket = pending["ticket"]' in manager
    assert 'avatar.cell.challengeSpendTicket(pending["mode"], pending["ticket"])' in manager
    assert "def challengeSpendTicket(self, mode, amount):" in cell_avatar
    assert "self.base.onChallengeTicketDone(mode, 1 if ok else 0)" in cell_avatar
    assert "def onChallengeTicketDone(self, mode, ok):" in avatar
    assert "self.cell.worldBossGrant(receipt_id" in world_boss_claim
    assert "self.bag.gold" not in world_boss_claim
    assert "self.bag.gold" not in monthly_card_buy
    assert "def worldBossGrant(self, receiptId, amount):" in cell_avatar
    assert "lastWorldBossReceiptId" in cell_avatar
    assert "lastWorldBossReceiptId" in inventory
    assert "world_boss_damage_key(round_id, self.id)" in manager
    assert "world_boss_damage_totals(KBEngine.globalData, round_id)" in manager
    assert "WORLD_BOSS_SETTLE_DELAY" in manager
    assert "world_boss_reward_key(dbid)" in manager
    assert "demoWorldBossRewards" not in manager
    assert "challenges.world_boss_reward_key(self.databaseID)" in avatar
    assert "demoWorldBossRewards" not in avatar
    assert "def challengeRefund(self, receiptId, amount):" in cell_avatar
    assert "lastChallengeRefundId" in cell_avatar
    assert "lastChallengeRefundId" in inventory
    assert "avatar.pendingChallengeRefundId = receipt_id" in challenge_refund
    assert "avatar.writeToDB(onIntentSaved, 1)" in challenge_refund
    assert "waitForWorld=True" in manager
    assert "self._tryPendingChallengeRefund()" in on_get_cell
    assert "self.cell.challengeRefund(receipt_id, amount)" in avatar
    assert "self.pendingChallengeRefundId = 0" in refund_callback
    assert "<challengeRefund>" in interface
    assert "<onChallengeRefundDone>" in interface
    assert "<challengeRewardGrant>" in interface
    assert "<onChallengeRewardDone>" in interface
    assert "challenge_attempt_available" in manager
    assert "challengeAttemptCounts = updated" in manager
    assert "_rollbackChallengeAttempts" in manager
    assert "challengeAttemptDay" in interface
    assert "challengeAttemptCounts" in interface
    complete = manager.split("def completeChallenge", 1)[1].split(
        "def failChallenge", 1)[0]
    assert "pendingChallengeRewardId = receipt_id" in complete
    assert "avatar._tryPendingChallengeReward()" in complete
    assert "member.cell.equipGrantCost" not in complete
    assert "lastChallengeRewardId" in cell_avatar
    assert "lastChallengeRewardId" in inventory
    assert "self.cell.challengeRewardGrant(receipt_id, amount)" in avatar
    assert "<challengeSpendTicket>" in interface
    assert "<worldBossGrant>" in interface
    assert "<onChallengeTicketDone>" in interface
    assert "<onWorldBossRewardDone>" in interface


def test_challenge_boss_has_the_base_module_required_by_entity_loading():
    root = Path(__file__).parents[2] / "templates" / "assets" / "scripts"
    base_boss = (root / "base" / "ChallengeBoss.py").read_text(encoding="utf-8")
    cell_boss = (root / "cell" / "ChallengeBoss.py").read_text(encoding="utf-8")
    definition = (root / "entity_defs" / "ChallengeBoss.def").read_text(encoding="utf-8")
    assert "class ChallengeBoss(Monster):" in base_boss
    assert "class ChallengeBoss(Monster):" in cell_boss
    assert "<Parent> Monster </Parent>" in definition


def test_challenge_manager_base_method_matches_its_def_arity():
    root = Path(__file__).parents[2] / "templates" / "assets" / "scripts"
    manager = (root / "base" / "ChallengeMgr.py").read_text(encoding="utf-8")
    definition = (root / "entity_defs" / "ChallengeMgr.def").read_text(encoding="utf-8")
    assert "<failChallenge><Arg> UINT32 </Arg></failChallenge>" in definition
    assert "def failChallenge(self, entityId):" in manager
    assert "def _failChallenge(self, entityId, refund):" in manager


def test_challenge_entry_waits_for_each_avatar_cell_callback():
    root = Path(__file__).parents[2] / "templates" / "assets" / "scripts"
    manager = (root / "base" / "ChallengeMgr.py").read_text(encoding="utf-8")
    avatar = (root / "base" / "Avatar.py").read_text(encoding="utf-8")
    space_ready = manager.split("def onChallengeSpaceReady", 1)[1].split(
        "def onChallengeAvatarEntered", 1)[0]
    entered = manager.split("def onChallengeAvatarEntered", 1)[1].split(
        "def completeChallenge", 1)[0]
    on_get_cell = avatar.split("def onGetCell", 1)[1].split(
        "def onLoseCell", 1)[0]
    assert "member.enterSpace(spaceIndex)" in space_ready
    assert "member.cell is None" not in space_ready
    assert 'state["entered"] = True' not in space_ready
    assert 'len(entered) != len(state["members"])' in entered
    assert "mgr.onChallengeAvatarEntered(self.id, challenge_space)" in on_get_cell
