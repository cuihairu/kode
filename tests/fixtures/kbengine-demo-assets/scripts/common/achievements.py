"""Achievement catalogue and event rules (DEMO-GAME-066)."""
ACHIEVEMENTS = {
    1: {"key": "realm-1", "name": "踏入修行", "event": "realm", "target": 1, "gold": 50, "titleId": 1},
    2: {"key": "realm-3", "name": "筑基有成", "event": "realm", "target": 3, "gold": 100, "titleId": 2},
    3: {"key": "kills-10", "name": "初试锋芒", "event": "kills", "target": 10, "gold": 80},
    4: {"key": "kills-100", "name": "百战修士", "event": "kills", "target": 100, "gold": 300},
    5: {"key": "challenge-1", "name": "试炼初胜", "event": "challenge", "target": 1, "gold": 100},
    6: {"key": "challenge-4", "name": "四境通关", "event": "challenge", "target": 4, "gold": 400},
    7: {"key": "title-1", "name": "名号初显", "event": "title", "target": 1, "gold": 50},
    8: {"key": "friend-1", "name": "初结仙缘", "event": "friends", "target": 1, "gold": 50},
    9: {"key": "sect-1", "name": "加入宗门", "event": "sect", "target": 1, "gold": 50},
}


def unlocked(owned_ids, event, value):
    owned = set(int(item) for item in (owned_ids or []))
    return [item_id for item_id, row in sorted(ACHIEVEMENTS.items())
            if item_id not in owned and row["event"] == event and int(value) >= row["target"]]


def catalogue(owned_ids, realm, kills, challenge_clears, titles,
              friends=0, has_sect=0):
    owned = set(int(item) for item in (owned_ids or []))
    event_values = {
        "realm": int(realm),
        "kills": int(kills),
        "challenge": len(challenge_clears or []),
        "title": len(titles or []),
        "friends": int(friends),
        "sect": int(bool(has_sect)),
    }
    return [{"id": item_id, "name": row["name"], "unlocked": item_id in owned,
             "progress": min(row["target"], max(0, event_values[row["event"]])),
             "target": row["target"], "gold": row["gold"],
             "titleId": row.get("titleId", 0)}
            for item_id, row in sorted(ACHIEVEMENTS.items())]
