# -*- coding: utf-8 -*-
"""Leaderboard rules (DEMO-GAME-041).

Pure judgment over a sorted-set store interface; the engine shell
(base/RankMgr.py) supplies the redis-backed store, the pytest corpus
pins the rules against an in-memory store. Two boards: the level board
(level-primary, experience tiebreak) and the power board (realm is the
primary axis so the two orderings genuinely differ once cultivation
advances). Scores are plain integers -- redis sorts them numerically.

The store contract (five methods, same face on both backends):
    zadd(key, score, member) -> int
    zscore(key, member) -> float | None
    zrevrank(key, member) -> int | None   (0-based, None when absent)
    zrevrange(key, start, stop) -> [(member, score), ...] (descending)
    zcard(key) -> int
"""

# Board keys in the redis keyspace (db index comes from the connection
# config, so the keys stay namespace-free).
BOARD_LEVEL = "kode:demo:rank:level"
BOARD_POWER = "kode:demo:rank:power"

# Board selector ids riding the wire (RankGoer.def UINT8 args).
BOARD_ID_LEVEL = 1
BOARD_ID_POWER = 2
BOARD_BY_ID = {BOARD_ID_LEVEL: BOARD_LEVEL, BOARD_ID_POWER: BOARD_POWER}

# Rows pulled per top query (the client face renders at most this many).
TOP_N = 10

# Score assembly caps: the tiebreak part must never overflow its digit
# band, or a high experience would outrank a higher level.
_EXP_BAND = 1_000_000


def member_pack(dbid, name):
    """Sorted-set member for an avatar (dbid is the stable identity)."""
    return f"{dbid}:{name}"


def member_parse(member):
    """Inverse of member_pack; dbid keeps int type after the round trip."""
    dbid, _, name = member.partition(":")
    return int(dbid), name


def level_score(level, experience):
    """Level-primary score with the experience tiebreak in a lower band."""
    return level * _EXP_BAND + min(int(experience), _EXP_BAND - 1)


def combat_power(level, realm, body_level):
    """Demo combat power: realm primary, level mid band, body cap top.

    Cultivation (DEMO-GAME-011) advances realm/bodyLevel on axes
    independent of level, so this ordering legitimately diverges from
    the level board once avatars cultivate."""
    return realm * 100_000 + level * 1_000 + body_level * 10


def submit(store, board, dbid, name, score):
    """Place (or refresh) one avatar on a board; returns the store ack."""
    return store.zadd(board, score, member_pack(dbid, name))


def total(store, board):
    return store.zcard(board)


def top_rows(store, board, n=TOP_N):
    """Top-n as (rank1based, dbid, name, score) tuples."""
    rows = []
    for rank, (member, score) in enumerate(store.zrevrange(board, 0, n - 1)):
        dbid, name = member_parse(member)
        rows.append((rank + 1, dbid, name, int(score)))
    return rows


def self_rank(store, board, dbid):
    """(rank1based | None, score | None) for one avatar on a board."""
    member = member_pack(dbid, "")
    found = None
    for candidate, _ in store.zrevrange(board, 0, -1):
        if member_parse(candidate)[0] == dbid:
            found = candidate
            break
    if found is None:
        return None, None
    rank = store.zrevrank(board, found)
    score = store.zscore(board, found)
    return (rank + 1) if rank is not None else None, \
        int(score) if score is not None else None


def format_rows(rows):
    """One-line top render for the client/bots face: '#1 name(score)'."""
    return " ".join(f"#{rank} {name}({score})" for rank, _d, name, score in rows)


def board_name(board_id):
    """Selector id -> board key (None for unknown ids)."""
    return BOARD_BY_ID.get(board_id)


def drill_check(store, dbid, name, level, experience, realm, body_level):
    """Full acceptance drill against a store (pure, pytest-pinned).

    Submit the caller to both boards, then assert per board: the score
    stored under the member matches the submitted one, the rank sits in
    1..total, and -- while the board still fits one top query -- the
    member shows up in the rendered rows. Returns (ok, lines); each
    line rides the evidence mirror as one receipt.
    """
    lines = []
    ok = True
    ls = level_score(level, experience)
    ps = combat_power(level, realm, body_level)
    submit(store, BOARD_LEVEL, dbid, name, ls)
    submit(store, BOARD_POWER, dbid, name, ps)
    lines.append(f"SUBMIT member={member_pack(dbid, name)} "
                 f"level_score={ls} power_score={ps}")
    for board, expect in ((BOARD_LEVEL, ls), (BOARD_POWER, ps)):
        member = member_pack(dbid, name)
        got = store.zscore(board, member)
        if got is None or int(got) != expect:
            ok = False
            lines.append(f"SCORE MISMATCH board={board} expect={expect} got={got}")
            continue
        rank = store.zrevrank(board, member)
        cnt = total(store, board)
        if rank is None or rank < 0 or rank + 1 > cnt:
            ok = False
            lines.append(f"RANK INVALID board={board} rank={rank} total={cnt}")
            continue
        rows = top_rows(store, board, TOP_N)
        lines.append(f"BOARD board={board} total={cnt} rank={rank + 1} "
                     f"top=[{format_rows(rows)}]")
        if cnt <= TOP_N and all(row[1] != dbid for row in rows):
            ok = False
            lines.append(f"MEMBER MISSING board={board} total={cnt}")
    return ok, lines
