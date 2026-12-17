from pathlib import Path

ROOT = Path(__file__).parents[2] / 'templates' / 'assets' / 'scripts'


def test_achievement_rewards_use_cell_authoritative_gold_channel():
    avatar = (ROOT / 'base' / 'Avatar.py').read_text(encoding='utf-8')
    event = avatar.split('def _achievementEvent(self, event, value):', 1)[1].split('\n\tdef ', 1)[0]
    assert 'self.bag.gold' not in event
    assert 'self.cell.equipGrantCost(EQUIP_TAG_VIP_GOLD, row["gold"], 0, 0)' in event
    assert 'if self.cell is None:' in event
    assert 'self.titleList = list(self.titleList) + [title_id]' in event
    assert 'if new_title:' in event
    assert 'self.client.onTitleGained(title_id)' in event


def test_friend_and_sect_events_are_wired_to_achievement_catalogue():
    avatar = (ROOT / 'base' / 'Avatar.py').read_text(encoding='utf-8')
    assert 'self._achievementEvent("friends", len(self.friendList))' in avatar
    assert 'self._achievementEvent("sect", 1)' in avatar


def test_achievement_book_snapshot_includes_social_state():
    avatar = (ROOT / 'base' / 'Avatar.py').read_text(encoding='utf-8')
    assert 'len(getattr(self, "friendList", []) or [])' in avatar
    assert '1 if getattr(self, "sectId", 0) else 0' in avatar


def test_client_renders_each_achievement_with_progress_and_reward():
    client = (ROOT / 'client' / 'Avatar.py').read_text(encoding='utf-8')
    callback = client.split('def onAchievementBook(self, rows):', 1)[1].split('\n\tdef ', 1)[0]
    assert 'for row in rows:' in callback
    assert 'row["progress"], row["target"], row["gold"], row["titleId"]' in callback
    assert 'state, row["name"]' in callback
