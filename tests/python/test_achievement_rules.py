from pathlib import Path
import sys
sys.path.insert(0, str(Path(__file__).parents[2] / "templates" / "assets" / "scripts" / "common"))
import achievements

def test_unlocks_are_idempotent_and_catalogue_shows_progress():
    assert achievements.unlocked([], "realm", 3) == [1, 2]
    assert achievements.unlocked([1], "realm", 3) == [2]
    book = achievements.catalogue([1, 3], 3, 10, [1], [1], 2, 1)
    assert book[0]["unlocked"] and not book[1]["unlocked"]
    assert book[0]["progress"] == book[0]["target"] == 1
    assert book[1]["progress"] == book[1]["target"] == 3
    assert book[2]["progress"] == book[2]["target"] == 10
    assert book[7]["progress"] == book[7]["target"] == 1
    assert book[8]["progress"] == book[8]["target"] == 1
    assert len(book) == len(achievements.ACHIEVEMENTS)


def test_catalogue_reports_partial_and_empty_progress():
    book = achievements.catalogue([], 0, 4, [], [], 0, 0)
    assert book[0]["progress"] == 0
    assert book[2]["progress"] == 4
    assert book[7]["progress"] == 0
    assert book[8]["progress"] == 0


def test_social_milestones_unlock_friend_and_sect_achievements():
    assert achievements.unlocked([], "friends", 1) == [8]
    assert achievements.unlocked([], "sect", 1) == [9]
