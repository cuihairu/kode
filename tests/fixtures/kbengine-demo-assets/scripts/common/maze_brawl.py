"""Pure rules and deterministic maze routing (DEMO-GAME-064)."""

import random

MAZE_SPACE_KIND = 3
MAZE_SPACE_INDEX_BASE = 6000
MAZE_MAX_PLAYERS = 4
MAZE_MIN_PLAYERS = 2

# Rank-indexed gold awards: first through fourth place.
PLACEMENT_GOLD = (500, 300, 180, 100)
MAZE_GRID_SIZE = 17
MAZE_GRID_CENTER = MAZE_GRID_SIZE // 2
MAZE_CELL_SIZE = 4.0


def placement_reward(rank):
    if isinstance(rank, bool) or not isinstance(rank, int):
        raise ValueError("rank must be an integer")
    if rank < 1 or rank > len(PLACEMENT_GOLD):
        raise ValueError("rank out of range")
    return PLACEMENT_GOLD[rank - 1]


def elimination_rank(alive_count):
    """The first eliminated of N players places Nth; survivors rank first."""
    if isinstance(alive_count, bool) or not isinstance(alive_count, int) or alive_count < 0:
        raise ValueError("alive_count must be a non-negative integer")
    return max(1, alive_count + 1)


def generate_layout(seed):
    """Return a connected 17x17 perfect maze; True cells are walkable."""
    size = MAZE_GRID_SIZE
    walkable = [[False for _ in range(size)] for _ in range(size)]
    start = (MAZE_GRID_CENTER, MAZE_GRID_CENTER)
    walkable[start[1]][start[0]] = True
    visited = {start}
    stack = [start]
    rng = random.Random(int(seed))
    while stack:
        x, z = stack[-1]
        neighbors = [(x + dx, z + dz) for dx, dz in
                     ((0, -2), (2, 0), (0, 2), (-2, 0))
                     if 0 <= x + dx < size and 0 <= z + dz < size
                     and (x + dx, z + dz) not in visited]
        if not neighbors:
            stack.pop()
            continue
        nx, nz = rng.choice(neighbors)
        walkable[(z + nz) // 2][(x + nx) // 2] = True
        walkable[nz][nx] = True
        visited.add((nx, nz))
        stack.append((nx, nz))
    return tuple(tuple(row) for row in walkable)


def _grid_position(value):
    return max(0, min(MAZE_GRID_SIZE - 1,
                      int(round(float(value) / MAZE_CELL_SIZE)) + MAZE_GRID_CENTER))


def _nearest_open(layout, start_x, start_z):
    from collections import deque

    start = (start_x, start_z)
    queue = deque([start])
    seen = {start}
    while queue:
        x, z = queue.popleft()
        if layout[z][x]:
            return (x, z)
        for dx, dz in ((0, -1), (1, 0), (0, 1), (-1, 0)):
            nx, nz = x + dx, z + dz
            if (0 <= nx < MAZE_GRID_SIZE and 0 <= nz < MAZE_GRID_SIZE
                    and (nx, nz) not in seen):
                seen.add((nx, nz))
                queue.append((nx, nz))
    return None


def next_waypoint(layout, start_x, start_z, target_x, target_z):
    """Find the next world-space cell center from start toward target."""
    from collections import deque

    start = _nearest_open(layout, _grid_position(start_x), _grid_position(start_z))
    target = _nearest_open(layout, _grid_position(target_x), _grid_position(target_z))
    if start is None or target is None:
        return None
    if start == target:
        return (float(target_x), float(target_z))
    queue = deque([start])
    previous = {start: None}
    while queue:
        x, z = queue.popleft()
        if (x, z) == target:
            break
        for dx, dz in ((0, -1), (1, 0), (0, 1), (-1, 0)):
            next_cell = (x + dx, z + dz)
            nx, nz = next_cell
            if (0 <= nx < MAZE_GRID_SIZE and 0 <= nz < MAZE_GRID_SIZE
                    and layout[nz][nx] and next_cell not in previous):
                previous[next_cell] = (x, z)
                queue.append(next_cell)
    if target not in previous:
        return None
    step = target
    while previous[step] != start:
        step = previous[step]
        if step is None:
            return None
    return ((step[0] - MAZE_GRID_CENTER) * MAZE_CELL_SIZE,
            (step[1] - MAZE_GRID_CENTER) * MAZE_CELL_SIZE)


def can_attack(layout, start_x, start_z, target_x, target_z):
    """Require a clear walkable corridor between two melee positions."""
    sx = float(start_x) / MAZE_CELL_SIZE + MAZE_GRID_CENTER
    sz = float(start_z) / MAZE_CELL_SIZE + MAZE_GRID_CENTER
    tx = float(target_x) / MAZE_CELL_SIZE + MAZE_GRID_CENTER
    tz = float(target_z) / MAZE_CELL_SIZE + MAZE_GRID_CENTER
    steps = max(1, int(max(abs(tx - sx), abs(tz - sz)) * 4))
    for index in range(steps + 1):
        ratio = index / float(steps)
        x = max(0, min(MAZE_GRID_SIZE - 1, int(round(sx + (tx - sx) * ratio))))
        z = max(0, min(MAZE_GRID_SIZE - 1, int(round(sz + (tz - sz) * ratio))))
        if not layout[z][x]:
            return False
    return True
