# -*- coding: utf-8 -*-
"""NPC rules (DEMO-GAME-035): pure catalog + interaction checks, zero
KBEngine imports (same split as quests.py / monster_ai.py). Engine
scripts (cell/bots) only look things up and act on these results; the
pytest suite under tests/python/ pins every rule here.

An NPC is a cell-only, static presence entity (spawned from the space
spawn table, never attacks). Interaction rides the exposed cell face:
reqTalkNpc -> onTalk, reqTakeNpcOffer -> onOfferRequest. Two kinds:
"world" NPCs offer normal-class quests straight from the catalog, and
"hall" NPCs publish sect-class quests onto their sect's quest board as
the hall office (posterDbid=0 marks the official slot).
"""

NPC_WORLD = "world"
NPC_HALL = "hall"
NPC_CARAVAN = "caravan"

# npcKind (the Npc.def property) doubles as the catalog key: the spawn
# table spawns each entry with npcKind=<catalog id>.
NPCS = {
    "n-world-guide": {
        "kind": NPC_WORLD,
        "name": "world guide",
        "lines": (
            "traveler, the beast tide thins beyond the east ring",
            "the guide posts breakthrough errands for wandering cultivators",
        ),
        "offers": ("q-side-breakthrough",),
    },
    "n-caravan-dispatch": {
        "kind": NPC_CARAVAN,
        "name": "caravan dispatcher",
        "lines": (
            "escort the supply wagon along the western road",
            "raiders can destroy the cargo before it reaches the outpost",
        ),
        "offers": ("q-caravan-escort",),
    },
    "n-sect-hall": {
        "kind": NPC_HALL,
        "name": "sect hall official",
        "lines": (
            "the quest hall keeps the sect bounty board",
            "members may take what the official posts",
        ),
        "offers": ("sq-hall-beasts",),
    },
}


def npc_def(npc_id):
    """Catalog lookup; None for unknown ids (the interaction face
    refuses them)."""
    return NPCS.get(npc_id)


def talk_text(npc_id):
    """Dialogue body: the catalog lines joined with newlines (the def
    face carries one STRING arg). None for unknown ids."""
    entry = NPCS.get(npc_id)
    if entry is None:
        return None
    return "\n".join(entry["lines"])


def offer_check(npc_id, def_id):
    """Offer gate for onOfferRequest: known NPC, the definition must be
    in this NPC's offer list, the quest must exist, and the quest class
    must match the NPC kind (hall publishes sect quests, world offers
    normal quests). Returns (ok, reason)."""
    import quests

    entry = NPCS.get(npc_id)
    if entry is None:
        return (False, "unknown-npc")
    if def_id not in entry["offers"]:
        return (False, "not-offered")
    quest = quests.quest_def(def_id)
    if quest is None:
        return (False, "unknown-quest")
    expected = quests.QUEST_SECT if entry["kind"] == NPC_HALL else quests.QUEST_NORMAL
    if quest["category"] != expected:
        return (False, "wrong-class")
    return (True, "")
