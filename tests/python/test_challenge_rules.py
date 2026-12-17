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


def test_challenge_ticket_and_rewards_use_cell_authoritative_bag_channel():
    root = Path(__file__).parents[2] / "templates" / "assets" / "scripts"
    manager = (root / "base" / "ChallengeMgr.py").read_text(encoding="utf-8")
    cell_avatar = (root / "cell" / "Avatar.py").read_text(encoding="utf-8")
    avatar = (root / "base" / "Avatar.py").read_text(encoding="utf-8")
    interface = (root / "entity_defs" / "interfaces" / "ChallengeGoer.def").read_text(
        encoding="utf-8")
    assert "def _challengeRoster(self, leader):" in manager
    assert 'getattr(party, "leaderDbid", 0)' in manager
    assert '"members": [member.id for member in roster]' in manager
    assert "for member_id in state[\"members\"]:" in manager
    assert "avatar.bag.gold" not in manager
    assert 'ticket = pending["ticket"]' in manager
    assert 'avatar.cell.challengeSpendTicket(pending["mode"], pending["ticket"])' in manager
    assert "member.cell.equipGrantCost(5, reward, 0, 0)" in manager
    assert "avatar.cell.equipGrantCost(5, state[\"ticket\"], 0, 0)" in manager
    assert "def challengeSpendTicket(self, mode, amount):" in cell_avatar
    assert "self.base.onChallengeTicketDone(mode, 1 if ok else 0)" in cell_avatar
    assert "def onChallengeTicketDone(self, mode, ok):" in avatar
    assert "<challengeSpendTicket>" in interface
    assert "<onChallengeTicketDone>" in interface
