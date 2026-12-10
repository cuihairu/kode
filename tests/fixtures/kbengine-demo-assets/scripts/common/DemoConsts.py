# -*- coding: utf-8 -*-
"""Mini ARPG combat constants (DEMO-GAME-003): shared by the base/cell script faces; placed in common to avoid cross-directory imports."""

# Avatar attack profile
DEMO_ATTACK_RANGE = 3.5      # Attack range (Monster melee 2 < 3.5, so a stationary Avatar can still fight back)
DEMO_AVATAR_DAMAGE = 15      # Avatar damage per attack
DEMO_ATTACK_COOLDOWN = 1.5   # Attack cooldown (seconds)
DEMO_LEVEL_UP_STEP = 50      # Level up every 50 experience points

# Avatar death respawn
DEMO_RESPAWN_DELAY = 5.0     # Delay before respawning at full health at the spawn point after falling (seconds)

# Fresh-body full health (DEMO-GAME-057 boot-6/7 ruling): the death cycle
# carries the dying hp=0 into the next cell through engine cellData
# replication, and the base face owns no hp descriptor -- a base-side write
# is a flat attribute the collector never reads (boot-7 telnet proof: base
# mirror 100, cells 0). The cell face owns the property, so the fresh Avatar
# cell resets its own hp to this in __init__; without it every post-death
# body enters the world at hp 0: alive but unkillable (receiveDamage
# early-returns) and invisible to every living-target scan (hp > 0).
# Matches Combat.def hp <Default>.
DEMO_MAX_HP = 100

# Spawn protection (DEMO-GAME-029): the monster spawn ring starts 10 units from
# the origin, so a fresh (or just respawned, still AFK) Avatar is inside several
# monsters' aggro radius and gets farmed to death before the client even sees
# its own enter-world push. Grant DEMO_SPAWN_PROTECT_SECONDS of damage
# immunity after each cell entry; the guard expires on the timestamp so bots
# that walk out to fight are unaffected.
DEMO_SPAWN_PROTECT_SECONDS = 10.0

# Kill reward (Monster dies -> killer)
DEMO_GOLD_PER_KILL = 10      # Gold (Inventory component gold)
DEMO_XP_PER_KILL = 30        # Experience (base entity experience)

# bots headless player movement (DEMO-GAME-004)
DEMO_BOTS_MOVE_VELOCITY = 4.0  # bots speed when walking to a target (client-authoritative displacement, synced to the server automatically)

# Cultivation combat (DEMO-GAME-009/012): five-element affinity damage.
CULTIVATION_OVERCOME_RATIO = 1.5   # damage multiplier when own element overcomes the target's
CULTIVATION_GENERATED_RATIO = 0.5  # damage multiplier against the element own element generates
CULTIVATION_SPELL_DAMAGE = 10      # base spell damage before element affinity ratios
CULTIVATION_SPELL_COOLDOWN = 2.0   # spell cooldown in seconds

# Pet follow (DEMO-GAME-009/017)
PET_FOLLOW_DISTANCE = 5.0          # pet keeps this distance from the owner
PET_TELEPORT_DISTANCE = 20.0       # pet teleports to the owner when farther than this

# Talisman (DEMO-GAME-009/016)
TALISMAN_BASE_POWER = 20           # base effect strength of a talisman
TALISMAN_DURATION_SECS = 30.0      # active duration of a talisman effect in seconds

# Formation (DEMO-GAME-009/018)
FORMATION_MAX_MEMBERS = 5          # max members sharing one formation
FORMATION_RADIUS = 10.0            # members must stay within this radius of the anchor
FORMATION_BUFF_RATIO = 0.1         # per-member damage buff ratio while in formation

# Sect map space reservation (DEMO-GAME-020): sect instanced maps get
# spaceIndex = SECT_SPACE_INDEX_BASE + sectDbid (created lazily on demand)
SECT_SPACE_INDEX_BASE = 1000

# Sect (DEMO-GAME-009/019/033)
SECT_MAX_MEMBERS = 100             # roster cap of one sect
SECT_CREATE_COST_GOLD = 500        # gold required to found a sect
SECT_DONATE_EXP_RATIO = 0.1        # ratio of donated experience kept as sect funds

# Sect quest board (DEMO-GAME-034)
SECT_BOARD_MAX = 10                # posted-definition cap of one board

# Quest acceptance drill (DEMO-GAME-034): base-side poll cadence
QUEST_DRILL_POLL_SECS = 2.0        # poll tick while legs are in flight
QUEST_DRILL_TRIES = 300            # cap before the honest GAVE UP line

# Race drill (DEMO-GAME-069): account-side settle tick while the drill
# avatar's row, DB column and restore read are read back
RACE_DRILL_SECS = 1.0              # poll tick
RACE_DRILL_TRIES = 120             # cap before the honest GAVE UP line

# NPC interaction (DEMO-GAME-035)
NPC_TALK_RANGE = 5.0               # max distance for reqTalkNpc / reqTakeNpcOffer
NPC_WALK_SPEED = 2.0               # reqWalkToNpc velocity (server-side walk)

# Bag stacking / monster drops (DEMO-GAME-013)
DEMO_BAG_CAPACITY = 20             # slot cap of the Inventory bag
DEMO_DROP_ITEM_ID = 1              # item dropped per monster kill (monster material)
DEMO_DROP_ITEM_COUNT = 1           # stack count added per kill

# Talisman AOE (DEMO-GAME-016)
DEMO_TALISMAN_RADIUS = 6.0        # blast radius around the caster

# Demo talisman forge recipe (DEMO-GAME-023 bot loop)
DEMO_TALISMAN_ITEM_ID = 3001      # catalog id of the forged talisman
DEMO_TALISMAN_CHARGES = 3         # uses before the talisman self-destructs
DEMO_TALISMAN_POWER = 40          # AOE damage per use

# Pet follow / assist (DEMO-GAME-017)
DEMO_PET_DAMAGE = 8           # pet assist hit damage (no wu xing multiplier)
DEMO_PET_FOLLOW_DIST = 4.0    # start following when farther than this
DEMO_PET_ASSIST_RANGE = 5.0   # pet picks owner-adjacent monsters within this
DEMO_PET_VELOCITY = 5.0       # pet move velocity

# Chat channels (DEMO-GAME-044): six-channel codes riding CHAT_MSG.channel.
DEMO_CHAT_WORLD = 0      # everyone online
DEMO_CHAT_SECT = 1       # sect members only
DEMO_CHAT_PRIVATE = 2    # point to point; content carries "@name " prefix
DEMO_CHAT_PARTY = 3      # party members only
DEMO_CHAT_SYSTEM = 4     # server-originated system notices (senderDbid=0)
DEMO_CHAT_MARQUEE = 5    # scrolling banner; server-originated, event reuse
DEMO_CHAT_MAX_LEN = 140         # content length cap (anti-flood)
DEMO_CHAT_MIN_INTERVAL = 1.0    # min seconds between two sends from one avatar
DEMO_CHAT_PRIVATE_PREFIX = "@"  # private target marker: "@name message body"

# Party + dungeon (DEMO-GAME-049)
PARTY_MAX_MEMBERS = 4           # roster cap of one party
PARTY_SPACE_INDEX_BASE = 2000   # dungeon spaceIndex = BASE + party entity id
PARTY_DUNGEON_POLL_SECS = 0.5   # dungeon-space cell-ready poll cadence
PARTY_DUNGEON_POLL_TRIES = 40   # cap before the honest give-up line

# Loot modes (Party.def lootMode semantics, DEMO-GAME-049)
LOOT_ROUND_ROBIN = 0    # drops rotate through the member roster
LOOT_LEADER_ASSIGN = 1  # drops land in the leader's bag
LOOT_FREE_FOR_ALL = 2   # drops stay with the killer (pre-party behavior)

# Titles (DEMO-GAME-051): id -> display name (the grant/wear tables live
# server-side in cultivation.TITLE_REALM_MILESTONES).
DEMO_TITLE_NAMES = {
    1: "Lianqi新星",     # first realm milestone
    2: "Jindan贵客",     # third realm milestone
    3: "Yuanying人杰",   # fifth realm milestone
}
