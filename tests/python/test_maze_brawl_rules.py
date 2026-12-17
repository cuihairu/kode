from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).parents[2] / "templates" / "assets" / "scripts" / "common"))

import maze_brawl
import pytest


def test_individual_brawl_uses_dedicated_space_and_bounded_capacity():
    assert maze_brawl.MAZE_SPACE_KIND == 3
    assert maze_brawl.MAZE_MIN_PLAYERS == 2
    assert maze_brawl.MAZE_MAX_PLAYERS == 4


def test_placement_rewards_are_descending_and_validate_rank():
    awards = [maze_brawl.placement_reward(rank) for rank in range(1, 5)]
    assert awards == [500, 300, 180, 100]
    assert all(left > right for left, right in zip(awards, awards[1:]))
    with pytest.raises(ValueError):
        maze_brawl.placement_reward(0)
    with pytest.raises(ValueError):
        maze_brawl.placement_reward(True)


def test_elimination_rank_counts_the_survivor_first():
    assert maze_brawl.elimination_rank(3) == 4
    assert maze_brawl.elimination_rank(1) == 2
    assert maze_brawl.elimination_rank(0) == 1
