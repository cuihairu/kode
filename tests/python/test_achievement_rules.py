from pathlib import Path
import sys
sys.path.insert(0, str(Path(__file__).parents[2] / "templates" / "assets" / "scripts" / "common"))
import achievements

def test_unlocks_are_idempotent_and_catalogue_shows_progress():
    assert achievements.unlocked([], "realm", 3) == [1, 2]
    assert achievements.unlocked([1], "realm", 3) == [2]
    book = achievements.catalogue([1, 3], 3, 10, [1], [1])
    assert book[0]["unlocked"] and not book[1]["unlocked"]
    assert len(book) == len(achievements.ACHIEVEMENTS)


def test_social_milestones_unlock_friend_and_sect_achievements():
    assert achievements.unlocked([], "friends", 1) == [8]
    assert achievements.unlocked([], "sect", 1) == [9]
