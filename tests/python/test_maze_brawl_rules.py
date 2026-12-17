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


def test_generated_maze_is_seeded_centered_and_fully_connected():
    layout = maze_brawl.generate_layout(6007)
    assert layout == maze_brawl.generate_layout(6007)
    assert len(layout) == maze_brawl.MAZE_GRID_SIZE
    assert all(len(row) == maze_brawl.MAZE_GRID_SIZE for row in layout)
    center = maze_brawl.MAZE_GRID_CENTER
    assert layout[center][center]
    open_cells = {(x, z) for z, row in enumerate(layout)
                  for x, walkable in enumerate(row) if walkable}
    pending = [next(iter(open_cells))]
    reached = set(pending)
    while pending:
        x, z = pending.pop()
        for neighbor in ((x, z - 1), (x + 1, z), (x, z + 1), (x - 1, z)):
            if neighbor in open_cells and neighbor not in reached:
                reached.add(neighbor)
                pending.append(neighbor)
    assert reached == open_cells
    assert layout != maze_brawl.generate_layout(6008)


def test_maze_waypoint_routes_around_blocked_cells_and_melee_respects_walls():
    layout = [[True for _ in range(maze_brawl.MAZE_GRID_SIZE)]
              for _ in range(maze_brawl.MAZE_GRID_SIZE)]
    center = maze_brawl.MAZE_GRID_CENTER
    layout[center][center] = False
    waypoint = maze_brawl.next_waypoint(layout, -4.0, 0.0, 4.0, 0.0)
    assert waypoint is not None
    wx = int(round(waypoint[0] / maze_brawl.MAZE_CELL_SIZE)) + center
    wz = int(round(waypoint[1] / maze_brawl.MAZE_CELL_SIZE)) + center
    assert layout[wz][wx]
    assert abs(wx - (center - 1)) + abs(wz - center) == 1
    assert not maze_brawl.can_attack(layout, -4.0, 0.0, 4.0, 0.0)
    assert maze_brawl.can_attack(layout, -4.0, 0.0, -4.0, 0.0)
