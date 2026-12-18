# -*- coding: utf-8 -*-
import functools
import os
import random
import time

import KBEngine
import cultivation
import achievements
import quests
import mall
import dao
import rides as ride_rules
from KBEDebug import *

import Evidence
import KBEDebug


def INFO_MSG(*args):
	# Real-machine evidence mirror (drill acceptance legs): the engine
	# INFO stream is not observable on this build, so every INFO line
	# on this face also appends to $KBE_DEMO_EVIDENCE
	# (common/Evidence.py). Degrades to plain INFO when unset.
	Evidence.log(" ".join(str(a) for a in args))
	KBEDebug.INFO_MSG(*args)
from Spaces import spaceByIndex


# Mini ARPG: character spawn configuration (single world space).
DEMO_SPACE_INDEX = 1


# Bag spend/grant channel tags (DEMO-GAME-073): sent with the cell
# equipSpendCost/equipGrantCost call and echoed back by onEquipCostDone
# so the base knows which continuation to settle.
EQUIP_TAG_DEPOSIT = 1
EQUIP_TAG_WITHDRAW = 2
EQUIP_TAG_SOCKET = 3
EQUIP_TAG_STRENGTHEN = 4
EQUIP_TAG_VIP_GOLD = 5
EQUIP_TAG_TEMPER = 6
EQUIP_TAG_MONTHLY_CARD = 7
EQUIP_TAG_FIRST_RECHARGE = 8
EQUIP_TAG_MONTHLY_REWARD = 9
MONTHLY_CARD_DAILY_GOLD = 20
FIRST_RECHARGE_GOLD = 500
MONTHLY_CARD_COST = 500
MONTHLY_CARD_DAYS = 30
MONTHLY_CARD_VIP_LEVEL = 1


# Mini ARPG combat constants: see common/DemoConsts.py (shared by base/cell).
from DemoConsts import DEMO_BAG_CAPACITY, DEMO_RESPAWN_DELAY, DEMO_TALISMAN_RADIUS
from DemoConsts import DEMO_TALISMAN_ITEM_ID, DEMO_TALISMAN_CHARGES, DEMO_TALISMAN_POWER
from DemoConsts import DEMO_DROP_ITEM_ID
from config.GameTables import GAME_GLOBAL, GAME_MERCENARIES
from DemoConsts import QUEST_DRILL_POLL_SECS, QUEST_DRILL_TRIES
import npcs
import arena
import mail
import containers
import skills
import activities
import rankings
import chat
import party_core
import bounties
import ranked
import caravans
from containers import (
	CONTAINER_OP_OPENED, CONTAINER_OP_STORED, CONTAINER_OP_TAKEN,
)
from containers import DRILL_POLL_SECS as CONTAINER_DRILL_POLL_SECS
from containers import DRILL_TRIES as CONTAINER_DRILL_TRIES
from containers import DRILL_SEED_COUNT as CONTAINER_DRILL_SEED_COUNT
from mail import DRILL_MAIL_POLL_SECS, DRILL_MAIL_TRIES
from mail import DRILL_MAIL_SEED_COUNT
from mail import MAIL_OP_SENT, MAIL_OP_CLAIMED, MAIL_OP_DELETED
from skills import DRILL_POLL_SECS as SKILL_DRILL_POLL_SECS
from skills import DRILL_TRIES as SKILL_DRILL_TRIES
from cultivation import DRILL_POLL_SECS as EQUIP_DRILL_POLL_SECS
# The equip stage machine walks 14 beats (0-13), the wait legs can spend
# two polls each: 15 (the generic drill budget) starves it mid-tail.
EQUIP_DRILL_TRIES = 30
BOUNTY_RESULT_FAILED = 0
BOUNTY_RESULT_POSTED = 1
BOUNTY_RESULT_ACCEPTED = 2
BOUNTY_RESULT_PROGRESS = 3
BOUNTY_RESULT_READY = 4
BOUNTY_RESULT_PAID = 5
from activities import DRILL_POLL_SECS as ACTIVITY_DRILL_POLL_SECS
from activities import DRILL_TRIES as ACTIVITY_DRILL_TRIES
from Spaces import spaceByIndex

TIMER_RESPAWN = 1
TIMER_FORMATION_PLACE = 2
TIMER_JOIN_SECT_BY_NAME = 3
TIMER_RANK_DRILL = 4
TIMER_QUEST_DRILL = 5
TIMER_NPC_DRILL = 6
TIMER_MAIL_DRILL = 7
TIMER_CONTAINER_DRILL = 8
TIMER_SKILL_DRILL = 9
TIMER_ACTIVITY_DRILL = 10
TIMER_CHAT_DRILL = 11
TIMER_FRIEND_DRILL = 12
TIMER_PARTY_DRILL = 13
TIMER_EQUIP_DRILL = 14
TIMER_TITLE_DRILL = 15
TIMER_FASHION_DRILL = 16
TIMER_MALL_DRILL = 17
TIMER_PATH_DRILL = 18
# Reincarnation (DEMO-GAME-056): unconfirmed-soul fallback settle timer
# (a client that never confirms drifts back on the old auto-respawn
# cadence) + the acceptance drill stage machine.
TIMER_REINCARNATE = 19
TIMER_REINC_DRILL = 20
# Body seizing (DEMO-GAME-057): acceptance drill stage machine (one 1s
# beat: refusal probe -> auto-seize -> receipts -> DONE).
TIMER_SEIZE_DRILL = 21
SEIZE_DRILL_POLL_SECS = 1.0
# Dao companion (DEMO-GAME-052): acceptance drill stage machine (one 2s
# beat: refusal probe -> leader proposal -> accept pair -> DONE).
TIMER_DAO_DRILL = 22
TIMER_DAO_BIND_TIMEOUT = 23
DAO_DRILL_POLL_SECS = 2.0
DAO_PROPOSAL_TTL_SECS = 30.0
DAO_BIND_TIMEOUT_SECS = 15.0
# Deferred space entry retry (held-cell teardown finished while the target
# space was momentarily not ready; 2026-12-03 boot finding: the dungeon
# relay raced the registry and members sat in pending limbo forever).
TIMER_PENDING_SPACE = 14
TIMER_WORLD_BOSS_REWARD = 24
TIMER_CHALLENGE_SETTLEMENT_RETRY = 25

# Social drill poll cadence (DEMO-GAME-044/045/049): same shape as the
# quest/mail drill pollers (leg ticks + honest give-up cap).
SOCIAL_DRILL_POLL_SECS = 2.0
SOCIAL_DRILL_TRIES = 150

# Path drill (DEMO-GAME-055): temper three stages with pinned success
# rolls, then one pinned failure arm, then the DONE line. Gold is funded
# on the beat right before each attempt (the mall fund-on-the-beat
# lesson: parallel drills drain gold continuously). The cadence is 1s:
# party-member bots enter the leader's dungeon ~30s in and the
# documented pending-space limbo leaves them cell-less forever (2026-
# 12-03 finding) -- the whole chain must fit inside the world window.
PATH_DRILL_POLL_SECS = 1.0
PATH_DRILL_PATH_ID = 1
PATH_DRILL_TEMPERS = 3
PATH_DRILL_SEED_GOLD = 1000

# Reincarnation drill (DEMO-GAME-056): kill beats hammer the cell with
# one lethal receiveDamage per beat (the 10s spawn guard swallows the
# early ones) until the death lands; DONE is emitted off the run counter
# alone. Beats wait for the 055 path drill to disarm first so the
# final DB row shape stays deterministic (tempered body, then the fresh
# body of rebirth).
REINC_DRILL_POLL_SECS = 1.0
REINC_DRILL_DAMAGE = 10000

# Fashion face (DEMO-GAME-053/054): the APPEARANCE FIXED_DICT slot keys in
# wire order (types.xml), and the sample look the fashion drill paints on.
APPEARANCE_FIELDS = ("faceId", "hairId", "hairColorId", "eyeColorId", "bodyId")
FASHION_DRILL_APPEARANCE = {
	"faceId": 2,
	"hairId": 3,
	"hairColorId": 1,
	"eyeColorId": 4,
	"bodyId": 2,
}

# Mall face (DEMO-GAME-047): the drill buys good 1 (affordable after the
# seed), probes the deny path with good 2 (priced far above the seed) and
# pins the stock before/after off the Mall shelf receipts.
MALL_DRILL_GOOD_A = 1
MALL_DRILL_GOOD_B = 2
MALL_DRILL_SEED_GOLD = 1000

# The bots drill takes the sect leg from the board; the leader posts this
# catalog definition first (see _runQuestDrill).
DRILL_NORMAL_QUEST = "q-daily-slaughter"
DRILL_SECT_QUEST = "sq-blood-pact"
# NPC drill legs (DEMO-GAME-035): the world guide offers the side quest
# straight off its catalog; the hall official publishes the hall bounty
# onto the sect board (posterDbid=0).
DRILL_NPC_WORLD_QUEST = "q-side-breakthrough"
DRILL_NPC_HALL_QUEST = "sq-hall-beasts"


class Avatar(KBEngine.Proxy):
	def __init__(self):
		KBEngine.Proxy.__init__(self)
		self.lastAttackAt = 0.0
		self._pendingFormations = []
		self._pendingJoinSectName = None
		# DEMO-GAME-070: registration time for the activity domain gate
		# (activities.activity_visible regAgeDays). Stamped once here;
		# restored rows keep their persisted stamp (regTime == 0 is the
		# sentinel, and rows predating the field read as 0 too, which the
		# pure core treats as a veteran account).
		if self.regTime == 0:
			self.regTime = int(time.time())
		INFO_MSG("Avatar[%i] created, name=%s" % (self.id, self.name))
		# DEMO-GAME-029 engine ruling: the cell must be created AFTER the client
		# is handed over (Account.giveClientTo). The cell-create message carries
		# hasClient = (clientEntityCall != NULL) at send time (baseapp.cpp
		# createCellEntity), and the cellapp only attaches the witness when that
		# flag is true (cellapp.cpp onCreateCellEntityFromBaseapp). The engine's
		# late-bind compensation (Proxy::onGiveClientTo -> onGetWitness) cannot
		# rescue a create already in flight: the base-side cellEntityCall is only
		# assigned when onGetCell returns, so the compensation no-ops. A cell
		# created here would enter the world forever invisible to the client
		# (no 507/509/initSpaceData/AOI) until a respawn recreated it. So
		# __init__ only records state; the caller hands the client over and then
		# calls enterSpace().
		msg = "Avatar[%i] created, name=%s (cell deferred until client handover)" % (self.id, self.name)
		INFO_MSG(msg)

	def reqPractice(self):
		"""
		Exposed. (Avatar.def BaseMethods, cultivation campaign DEMO-GAME-011)
		Practice: experience +PRACTICE_EXP_GAIN; past the threshold the realm breaks
		through (realm+1) and writeToDB persists the truth table. Realm rules live in
		the cultivation pure-function core (pinned by unit tests); this layer only
		collects and executes.
		"""
		before = self.realm
		activity = self._findActivity(activities.ACT_DOUBLE_EXP)
		multiplier = activities.multiplier(
			activities.ACT_DOUBLE_EXP,
			activity.state if activity is not None else activities.ACT_STATE_OFF,
			activity.startAt if activity is not None else 0,
			activity.endAt if activity is not None else 0,
			int(time.time()))
		practice_gain = cultivation.PRACTICE_EXP_GAIN * multiplier
		self.experience += practice_gain
		new_realm, _gained, _need = cultivation.realm_of(self.experience)
		if new_realm != before:
			self.realm = new_realm
			self.writeToDB()
			msg = "Avatar[%i] REALM UP %s->%s exp=%i gain=%i multiplier=%i (writeToDB)" % (
				self.id, cultivation.REALM_NAMES[before], cultivation.REALM_NAMES[new_realm], self.experience,
				practice_gain, multiplier,
			)
			INFO_MSG(msg)
			# DEMO-GAME-034: realm-goal quests snapshot the new realm
			self.questAddRealm(new_realm)
			self._achievementEvent("realm", new_realm)
			if self.client is not None:
				self.client.onRealmUp(new_realm)
			# DEMO-GAME-051: realm milestone titles grant on the first
			# crossing (id table in cultivation, display names client-side
			# in DemoConsts); onTitleGained is the receipt push.
			titleId = cultivation.title_for_realm(new_realm)
			if titleId > 0 and titleId not in self.titleList:
				self.titleList.append(titleId)
				self.writeToDB()
				self._achievementEvent("title", len(self.titleList))
				if self.client is not None:
					self.client.onTitleGained(titleId)
				INFO_MSG("Avatar[%i] TITLE GAIN id=%i realm=%i owned=%s" % (
					self.id, titleId, new_realm, list(self.titleList)))
		else:
			DEBUG_MSG("Avatar[%i].reqPractice exp=%i gain=%i multiplier=%i realm=%s" % (
				self.id, self.experience, practice_gain, multiplier,
				cultivation.REALM_NAMES[new_realm]))

	def enterSpace(self, spaceIndex):
		"""
		KBEngine method.
		Join a space: create this entity's cell in the target space (the argument is the
		spatial base entity's cellEntityCall; the engine requires an EntityCall of
		type CELL).
		"""
		space = spaceByIndex.get(spaceIndex)
		if space is None or space.cell is None:
			ERROR_MSG("Avatar[%i].enterSpace: space(%i) not ready" % (self.id, spaceIndex))
			# Deferred entry self-heals: a momentary not-ready race must not
			# strand the pending index; retry on a one-second beat instead of
			# sitting in pending limbo (bounded, honest give-up).
			if getattr(self, "_pendingSpaceIndex", 0) == spaceIndex:
				self._pendingSpaceTries = getattr(self, "_pendingSpaceTries", 0) + 1
				if self._pendingSpaceTries <= 15:
					self.addTimer(1.0, 0, TIMER_PENDING_SPACE)
				else:
					ERROR_MSG("Avatar[%i].enterSpace: pending entry to space(%i) gave up" % (self.id, spaceIndex))
					self._pendingSpaceIndex = 0
					self._pendingSpaceTries = 0
			return
		if getattr(self, "_pendingSpaceIndex", 0) == spaceIndex:
			self._pendingSpaceIndex = 0
			self._pendingSpaceTries = 0
		if self.cell is not None:
			# One cell per base entity: createCellEntity on a held cell faults
			# the engine assert ("has a cell!"). Tear the current cell down
			# first and finish the entry from the TIMER_PENDING_SPACE watchdog
			# (2026-12-03 boot finding: dungeon entry raced the world cell,
			# 6 asserts; destroyCellEntity is async, and the corpus
			# logout-face onLoseCell below owns teardown semantics -- a
			# same-class continuation here would be shadowed by
			# last-def-wins, so re-entry is timer-driven (the corpus
			# respawn idiom).
			self._pendingSpaceIndex = spaceIndex
			self._pendingSpaceTries = 0
			self.addTimer(0.5, 0, TIMER_PENDING_SPACE)
			self.destroyCellEntity()
			return
		# Five-element combat (DEMO-GAME-012): spiritRoots is BASE_AND_CLIENT, invisible
		# on the cell face; the dominant root converts to a UINT8 bridge property, set
		# on the base side before createCellEntity so it rides cellData into the cell
		# (the engine collects cell-visible initial values when building cellData).
		self.dominantRoot = cultivation.dominant_root(self.spiritRoots)
		# 023 live-machine ruling: assigning a CELL_PUBLIC property directly on the base
		# side yields a flat Python attribute with no engine descriptor, so it never
		# enters the cellData stream (022: root=0 vs 0 came from the same source);
		# the only real channel is the entity's cellData dict (assembled at
		# createCellData construction time).
		self.cellData["dominantRoot"] = self.dominantRoot
		# Body seizing (DEMO-GAME-057): realm bridge onto the cell face
		# (seizeRealm is CELL_PUBLIC, same channel as dominantRoot) --
		# the victim cell evaluates the realm gate there.
		self.cellData["seizeRealm"] = self.realm
		msg = "Avatar[%i] enterSpace dominantRoot=%i (%s)" % (
			self.id, self.dominantRoot,
			cultivation.ROOT_KEYS[self.dominantRoot - 1] if self.dominantRoot else "none",
		)
		INFO_MSG(msg)
		self.createCellEntity(space.cell)

	def onAvatarDead(self, attackerId=0):
		"""
		KBEngine method. (Avatar.def BaseMethods, cell-side death settlement callback)
		Death is no longer an in-place revival (DEMO-GAME-056): the body
		is gone -- destroy the cell (destroyCellEntity is a base-face API;
		cellapp scripts have no such method) and push the client into the
		samsara flow. A confirming client settles immediately via
		reqReincarnate; an unconfirmed soul drifts back after
		DEMO_RESPAWN_DELAY (the cadence the old auto-respawn used, so
		arena entrants keep their round pace either way).
		"""
		if getattr(self, "_challengeMode", 0):
			mgr = self._findChallengeMgr()
			if mgr is not None:
				mgr.failChallenge(self.id)
		maze_match_id = getattr(self, "_mazeMatchId", 0)
		if maze_match_id:
			mgr = self._findMazeMgr()
			if mgr is not None:
				mgr.onMazeDeath(self.id, attackerId)
			return
		match_id = getattr(self, "_rankedMatchId", 0)
		if match_id:
			mgr = self._findRankedMgr()
			if mgr is not None:
				mgr.onRankedDeath(self.id, attackerId)
			return
		if self.cell is not None:
			self.destroyCellEntity()
		run = self.reincarnations + 1
		self._reincarnateRun = run
		msg = "Avatar[%i] REINCARNATE START run=%i (samsara flow, awaiting reqReincarnate)" % (
			self.id, run)
		INFO_MSG(msg)
		if self.client is not None:
			self.client.onReincarnateStart(run)
		self.addTimer(DEMO_RESPAWN_DELAY, 0, TIMER_REINCARNATE)

	def _settleReincarnate(self, confirmed):
		"""Apply the samsara settlement (DEMO-GAME-056): toll the
		experience pool, recompute the realm, reroll the spirit roots and
		reset the flesh body -- then bump the persistent run counter,
		persist, and respawn through the shared arena-aware arm. The
		chosen path survives rebirth; _recomputeAttrs re-derives its
		trait bonus against the reset body level."""
		run = getattr(self, "_reincarnateRun", 0)
		if run == 0:
			return
		self._reincarnateRun = 0
		run = self.reincarnations + 1
		oldExp = self.experience
		newExp, newRealm = cultivation.reincarnate_settlement(oldExp)
		self.experience = newExp
		self.realm = newRealm
		self.spiritRoots = cultivation.roll_spirit_roots(random.Random())
		self.bodyLevel = cultivation.REINCARNATE_BODY_LEVEL
		# A body seizure ends when the victim reincarnates (the def
		# carrier documents the lifecycle): the fresh flesh body carries
		# its own soul again.
		self.seizedByDbid = 0
		self.reincarnations = run
		self._recomputeAttrs("reincarnate run=%i" % run)
		self.writeToDB()
		roots = cultivation.dominant_root(self.spiritRoots)
		msg = "Avatar[%i] REINCARNATE SETTLE run=%i confirmed=%i exp %i->%i realm->%i " \
			"bodyLevel->0 dominantRoot->%i reincarnations->%i (writeToDB)" % (
				self.id, run, 1 if confirmed else 0, oldExp, newExp, newRealm,
				roots, self.reincarnations)
		INFO_MSG(msg)
		self.addTimer(0.5, 0, TIMER_RESPAWN)

	def onTimer(self, timerID, userArg):
		"""
		KBEngine method. (base timer: respawn callback)
		"""
		if userArg == TIMER_WORLD_BOSS_REWARD:
			self._claimWorldBossReward()
			return
		if userArg == TIMER_CHALLENGE_SETTLEMENT_RETRY:
			self._challengeSettlementRetryTimer = None
			self._tryPendingChallengeRefund()
			self._tryPendingChallengeReward()
			return
		if userArg == TIMER_FORMATION_PLACE:
			self._flushPendingFormations()
			return
		if userArg == TIMER_JOIN_SECT_BY_NAME:
			self._retryJoinSectByName()
			return
		if userArg == TIMER_RANK_DRILL:
			self._rankDrillPoll()
			return
		if userArg == TIMER_QUEST_DRILL:
			self._questDrillPoll()
			return
		if userArg == TIMER_NPC_DRILL:
			self._npcDrillPoll()
			return
		if userArg == TIMER_MAIL_DRILL:
			self._mailDrillPoll()
			return
		if userArg == TIMER_CONTAINER_DRILL:
			self._containerDrillStep()
			return
		if userArg == TIMER_SKILL_DRILL:
			self._skillDrillStep()
			return
		if userArg == TIMER_ACTIVITY_DRILL:
			self._activityDrillStep()
			return
		if userArg == TIMER_CHAT_DRILL:
			self._chatDrillStep()
			return
		if userArg == TIMER_FRIEND_DRILL:
			self._friendDrillStep()
			return
		if userArg == TIMER_PARTY_DRILL:
			self._partyDrillStep()
			return
		if userArg == TIMER_EQUIP_DRILL:
			self._equipDrillStep()
			return
		if userArg == TIMER_TITLE_DRILL:
			self._titleDrillStep()
			return
		if userArg == TIMER_FASHION_DRILL:
			self._fashionDrillStep()
			return
		if userArg == TIMER_MALL_DRILL:
			self._mallDrillStep()
			return
		if userArg == TIMER_PATH_DRILL:
			self._pathDrillStep()
			return
		if userArg == TIMER_REINCARNATE:
			# Unconfirmed soul: the client never answered the samsara
			# push -- settle without consent so the cultivator still
			# comes back (evidence marks confirmed=0).
			self._settleReincarnate(False)
			return
		if userArg == TIMER_REINC_DRILL:
			self._reincDrillStep()
			return
		if userArg == TIMER_SEIZE_DRILL:
			self._seizeDrillStep()
			return
		if userArg == TIMER_DAO_DRILL:
			self._daoDrillStep()
			return
		if userArg == TIMER_DAO_BIND_TIMEOUT:
			self._daoBindTimeoutStep(timerID)
			return
		if userArg == TIMER_PENDING_SPACE:
			# Deferred-entry watchdog: re-entry must not depend on onLoseCell
			# (the corpus logout-face handler owns it and never continues a
			# pending entry). destroyCellEntity is async across apps -- if
			# the cell is still dying, re-arm on a half-second beat instead
			# of re-entering enterSpace (which would defer again and
			# re-destroy).
			pending = getattr(self, "_pendingSpaceIndex", 0)
			if not pending:
				return
			if self.cell is not None:
				self._pendingSpaceTries = getattr(self, "_pendingSpaceTries", 0) + 1
				if self._pendingSpaceTries <= 15:
					self.addTimer(0.5, 0, TIMER_PENDING_SPACE)
				else:
					ERROR_MSG("Avatar[%i] pending entry to space(%i) gave up (cell never torn down)" % (
						self.id, pending))
					self._pendingSpaceIndex = 0
					self._pendingSpaceTries = 0
				return
			self.enterSpace(pending)
			return
		if userArg != TIMER_RESPAWN:
			return
		# DEMO-GAME-036: arena entrants respawn inside the arena space --
		# respawning into the home world space would leak the custodied
		# avatar out of the round (its base lives on the arena group now).
		target = arena.ARENA_SPACE_INDEX if self.arenaState == arena.ARENA_STATE_ACTIVE else DEMO_SPACE_INDEX
		msg = "Avatar[%i] RESPAWN -> enterSpace(%i) (fresh cell, full hp)" % (self.id, target)
		INFO_MSG(msg)
		self.enterSpace(target)

	def _flushPendingFormations(self):
		"""Deferred placement queue (Space spawn convention: cell creation is never
		nested inside a creation flow). 023 live-machine ruling: kind is a
		CELL_PUBLIC face, so the base side has no descriptor and reads go through
		the local queue tuples."""
		pending, self._pendingFormations = self._pendingFormations, []
		space = spaceByIndex.get(DEMO_SPACE_INDEX)
		for f, kind in pending:
			if f is None or f.isDestroyed:
				continue
			if space is None or space.cell is None:
				ERROR_MSG("Avatar[%i].reqPlaceFormation: space not ready" % self.id)
				continue
			f.createCellEntity(space.cell)
			msg = "Avatar[%i] PLACE FORMATION kind=%s id=%i owner=%i at (%.1f,%.1f)" % (
				self.id, kind, f.id, self.databaseID,
				f.cellData["position"][0], f.cellData["position"][2],
			)
			INFO_MSG(msg)
			if self.client is not None:
				self.client.onFormationPlaced(kind, f.id)

	def reqPlaceFormation(self, kind, x, z):
		"""
		Exposed.(DEMO-GAME-018: place a formation ring at the caster's feet;
		gather heals, bind slows) Spawn position rides cellData["position"]
		(BASEAPP streams cell position from cellData, entity_macro.h).
		023 live-machine ruling: the base side has no self.position (position lives on
		the cell avatar); the cast point is passed in by the client with the call
		(mirrored position).
		"""
		if kind not in cultivation.FORMATION_TYPES:
			kind = "gather"
		f = KBEngine.createEntityLocally("Formation", {
			"kind": kind,
			"ownerId": self.databaseID,
			"ownerEntityId": self.id,
		})
		if f is None:
			ERROR_MSG("Avatar[%i].reqPlaceFormation: create Formation failed" % self.id)
			return
		f.cellData["position"] = (x, 0.0, z)
		# kind rides the cellData channel into the cell (the read face for Monster
		# slow / ring heal).
		f.cellData["kind"] = kind
		self._pendingFormations.append((f, kind))
		self.addTimer(0.1, 0, TIMER_FORMATION_PLACE)
	# ---- Sect (DEMO-GAME-019) ----

	def _findSect(self, sectDbid):
		return next((e for e in KBEngine.entities.values()
			if getattr(e, "className", "") == "Sect" and e.databaseID == sectDbid), None)

	def _memberInfo(self, rank=cultivation.RANK_PROBATION, dept=cultivation.DEPT_NONE):
		# MEMBER_INFO shape (types.xml). Rank defaults to probation: only the
		# founder enters as leader (reqCreateSect), everyone else joins at the
		# ladder bottom (033).
		return {
			"dbid": self.databaseID,
			"name": self.name,
			"realm": self.realm,
			"rank": rank,
			"dept": dept,
		}

	def reqCreateSect(self, name):
		"""
		Exposed. (DEMO-GAME-019 found a sect: unique sect name -> create a Sect entity
		-> write to DB -> register in the roster). The sect-creation gold gate
		(SECT_CREATE_COST_GOLD) closes out with the economy batch; the demo charges
		zero for now.
		"""
		name = (name or "").strip()
		if not name:
			DEBUG_MSG("Avatar[%i].reqCreateSect: empty name" % self.id)
			return
		if getattr(self, "sectId", 0):
			DEBUG_MSG("Avatar[%i].reqCreateSect: already in sect %i" % (self.id, self.sectId))
			return
		if self._findSectByName(name) is not None:
			DEBUG_MSG("Avatar[%i].reqCreateSect: name taken %s" % (self.id, name))
			return
		# DEMO-GAME-020 globalData face: cross-process unique-name registry
		# (KBEngine.globalData is a dbmgr-synced map, globaldata_client.cpp
		# broadcasts writes to every baseapp/cellapp).
		sectKey = "sectname:" + name
		if KBEngine.globalData.get(sectKey) is not None:
			DEBUG_MSG("Avatar[%i].reqCreateSect: globalData name taken %s" % (self.id, name))
			return
		def onSaved(success, sect):
			if not success or sect is None:
				ERROR_MSG("Avatar[%i].reqCreateSect: writeToDB failed name=%s" % (self.id, name))
				return
			sect.members = [self._memberInfo(rank=cultivation.RANK_LEADER)]
			self.sectId = sect.databaseID
			self.sectName = sect.name
			# DEMO-GAME-023: publish the unique-name registry key the
			# checks above read (reqJoinSectByName consumer); until this
			# write the key only existed in reqLeaveSect's delete path.
			KBEngine.globalData["sectname:" + name] = sect.databaseID
			msg = "Avatar[%i] SECT FOUNDED dbid=%i name=%s leader=%i" % (
				self.id, sect.databaseID, sect.name, self.databaseID)
			INFO_MSG(msg)
			sect.writeToDB()
		sect = KBEngine.createEntityLocally("Sect", {
			"name": name,
			"leaderDbid": self.databaseID,
			"members": [],
		})
		if sect is None:
			ERROR_MSG("Avatar[%i].reqCreateSect: create Sect failed" % self.id)
			return
		sect.writeToDB(onSaved)

	def _findSectByName(self, name):
		return next((e for e in KBEngine.entities.values()
			if getattr(e, "className", "") == "Sect" and e.name == name), None)

	def reqJoinSect(self, sectDbid):
		"""
		Exposed. (DEMO-GAME-019 join a sect: by dbid, reuse the locally loaded entity,
		otherwise createEntityFromDB).
		"""
		if getattr(self, "sectId", 0):
			DEBUG_MSG("Avatar[%i].reqJoinSect: already in sect %i" % (self.id, self.sectId))
			return

		def join(sect):
			if sect is None:
				ERROR_MSG("Avatar[%i].reqJoinSect: sect %i not found" % (self.id, sectDbid))
				return
			if sect.full() or sect.hasMember(self.databaseID):
				DEBUG_MSG("Avatar[%i].reqJoinSect: sect full or already member" % self.id)
				return
			sect.addMember(self._memberInfo(rank=cultivation.RANK_PROBATION))
			self.sectId = sect.databaseID
			self.sectName = sect.name
			sect.writeToDB()
			msg = "Avatar[%i] SECT JOIN dbid=%i name=%s members=%i" % (
				self.id, sect.databaseID, sect.name, len(sect.members))
			INFO_MSG(msg)
			self._achievementEvent("sect", 1)

		sect = self._findSect(sectDbid)
		if sect is not None:
			join(sect)
			return

		def onLoaded(success, sect):
			join(sect if success else None)
		KBEngine.createEntityFromDB(sectDbid, onLoaded)

	def reqJoinSectByName(self, name):
		"""
		Exposed. (DEMO-GAME-023 join a sect by name: globalData sectname registry ->
		dbid). Sect writes are async, so a later login may arrive before the registry
		key; on a miss, fall back to a short base-timer retry.
		"""
		name = (name or "").strip()
		if not name:
			return
		dbid = KBEngine.globalData.get("sectname:" + name)
		if dbid:
			self.reqJoinSect(dbid)
			return
		if self._pendingJoinSectName == name:
			return
		self._pendingJoinSectName = name
		msg = "Avatar[%i] JOIN SECT BY NAME wait registry=%s" % (self.id, name)
		INFO_MSG(msg)
		self.addTimer(2.0, 0, TIMER_JOIN_SECT_BY_NAME)

	def _retryJoinSectByName(self):
		"""TIMER_JOIN_SECT_BY_NAME callback: join once the registry key has arrived,
		otherwise wait another round."""
		name = self._pendingJoinSectName
		if name is None:
			return
		dbid = KBEngine.globalData.get("sectname:" + name)
		if dbid:
			self._pendingJoinSectName = None
			self.reqJoinSect(dbid)
			return
		self._joinSectRetries = getattr(self, "_joinSectRetries", 0) + 1
		if self._joinSectRetries <= 3:
			self.addTimer(2.0, 0, TIMER_JOIN_SECT_BY_NAME)
			return
		# join-or-found (023 live-machine ruling: bot names carry a dynamic client id,
		# so the fixed-name founder check is always false): if the registry key never
		# shows up, found the sect ourselves. The unique-name + globalData gate
		# guarantees the first arriver wins outright; later arrivals join through the
		# normal registry key.
		msg = "Avatar[%i] JOIN SECT BY NAME gave up=%s -> found" % (self.id, name)
		INFO_MSG(msg)
		self._pendingJoinSectName = None
		self.reqCreateSect(name)

	def reqLeaveSect(self):
		"""
		Exposed. (DEMO-GAME-019 leave a sect: the leader stepping out passes leadership;
		an empty sect disbands and its record is deleted).
		"""
		sectDbid = getattr(self, "sectId", 0)
		if not sectDbid:
			DEBUG_MSG("Avatar[%i].reqLeaveSect: no sect" % self.id)
			return
		sect = self._findSect(sectDbid)
		if sect is None:
			ERROR_MSG("Avatar[%i].reqLeaveSect: sect %i not loaded" % (self.id, sectDbid))
			return
		sect.removeMember(self.databaseID)
		self.sectId = 0
		self.sectName = ""
		if not len(sect.members):
			sectName = sect.name
			sectKey = "sectname:" + sectName
			if KBEngine.globalData.get(sectKey) is not None:
				del KBEngine.globalData[sectKey]
				msg = "Avatar[%i] SECT GLOBALDATA RELEASE %s" % (self.id, sectKey)
				INFO_MSG(msg)
			sect.destroy(True)
			msg = "Avatar[%i] SECT DISBAND dbid=%i name=%s (empty)" % (
				self.id, sectDbid, sectName)
			INFO_MSG(msg)
			return
		if sect.leaderDbid == self.databaseID:
			sect.leaderDbid = sect.members[0]["dbid"]
			msg = "Sect[%i] LEADER TRANSFER -> %i" % (sectDbid, sect.leaderDbid)
			INFO_MSG(msg)
		sect.writeToDB()
		msg = "Avatar[%i] SECT LEAVE dbid=%i members=%i" % (
			self.id, sectDbid, len(sect.members))
		INFO_MSG(msg)

	def reqSectChat(self, text):
		"""
		Exposed. (DEMO-GAME-019 sect channel: broadcast through the Sect base face to
		all loaded members).
		"""
		sectDbid = getattr(self, "sectId", 0)
		if not sectDbid:
			return
		sect = self._findSect(sectDbid)
		if sect is None:
			return
		sect.broadcast(self.name, text)

	# ---- Sect rank management (DEMO-GAME-033) ----
	# Thin wrappers: locate the sect, delegate to the guarded Sect methods
	# (all judgment lives in the cultivation permission matrix + the Sect
	# guards; DENY and SUCCESS both land in the evidence log).

	def _sectForRankAction(self):
		sectDbid = getattr(self, "sectId", 0)
		if not sectDbid:
			return None
		return self._findSect(sectDbid)

	def reqSectPromote(self, targetDbid):
		"""Exposed. Promote a roster member one step (leader-only on the guard)."""
		sect = self._sectForRankAction()
		if sect is not None:
			sect.promote(self.databaseID, targetDbid)

	def reqSectDemote(self, targetDbid):
		"""Exposed. Demote a roster member one step (leader-only on the guard)."""
		sect = self._sectForRankAction()
		if sect is not None:
			sect.demote(self.databaseID, targetDbid)

	def reqSectKick(self, targetDbid):
		"""Exposed. Kick a roster member (elder+, strictly lower rank)."""
		sect = self._sectForRankAction()
		if sect is not None:
			sect.kick(self.databaseID, targetDbid)

	def reqSectInvite(self, targetDbid):
		"""Exposed. Invite an online Avatar into the sect (elder+)."""
		sect = self._sectForRankAction()
		if sect is not None:
			sect.invite(self.databaseID, targetDbid)

	def reqSectSetDept(self, targetDbid, dept):
		"""Exposed. Assign a department to a roster member (elder+, lower rank)."""
		sect = self._sectForRankAction()
		if sect is not None:
			sect.setDept(self.databaseID, targetDbid, dept)

	def reqSectRankDrill(self):
		"""
		Exposed. (DEMO-GAME-033 acceptance drill) Founder-only canned sequence
		over the real roster: unauthorized promote attempts must be rejected,
		the authorized promote/dept/demote ladder must land, kick removes a
		probation member. Waits for a second member to join (poll timer), one
		shot per Avatar. Non-leaders are rejected right here.
		"""
		if getattr(self, "_rankDrillDone", False):
			return
		sect = self._sectForRankAction()
		if sect is None:
			return
		actor = sect._findMember(self.databaseID)
		if actor is None or actor.get("rank") != cultivation.RANK_LEADER:
			msg = "Avatar[%i] RANK DRILL DENY (not leader) dbid=%i" % (
				self.id, self.databaseID)
			INFO_MSG(msg)
			return
		self._rankDrillDone = True
		self._rankDrillTries = 0
		msg = "Avatar[%i] RANK DRILL START sect=%i" % (self.id, sect.databaseID)
		INFO_MSG(msg)
		self.addTimer(2.0, 0, TIMER_RANK_DRILL)

	def _rankDrillPoll(self):
		"""TIMER_RANK_DRILL: wait for a second roster member, then run."""
		sect = self._sectForRankAction()
		if sect is None:
			return
		if len(sect.members) < 2:
			self._rankDrillTries += 1
			if self._rankDrillTries <= 10:
				self.addTimer(2.0, 0, TIMER_RANK_DRILL)
				return
			msg = "Avatar[%i] RANK DRILL GAVE UP (roster stayed single)" % self.id
			INFO_MSG(msg)
			return
		self._runRankDrill(sect)

	def _runRankDrill(self, sect):
		"""The canned 033 sequence; every step goes through the guarded Sect
		methods so the evidence lines come from the production guard path."""
		leaderDbid = self.databaseID
		member = next((m for m in sect.members if m.get("dbid") != leaderDbid), None)
		if member is None:
			INFO_MSG("Avatar[%i] RANK DRILL SKIP (no member)" % self.id)
			return
		mDbid = member.get("dbid")
		# Leg 1: the unauthorized attempts (the 033 anchor) -- a probation
		# member may not promote anyone, not even themselves.
		sect.promote(mDbid, leaderDbid)
		sect.promote(mDbid, mDbid)
		# Leg 2: the authorized ladder, probation -> elder (3 promotes).
		sect.promote(leaderDbid, mDbid)
		sect.promote(leaderDbid, mDbid)
		sect.promote(leaderDbid, mDbid)
		# Leg 3: dept assignment -- elder + dept = hall head (deptLeader=yes).
		sect.setDept(leaderDbid, mDbid, cultivation.DEPT_COMBAT)
		# Leg 4: demote back down the ladder (elder -> probation, 3 demotes).
		sect.demote(leaderDbid, mDbid)
		sect.demote(leaderDbid, mDbid)
		sect.demote(leaderDbid, mDbid)
		# Leg 5: kick a different probation member when one exists.
		kickDbid = next((m.get("dbid") for m in sect.members
			if m.get("dbid") not in (leaderDbid, mDbid)), None)
		if kickDbid is not None:
			sect.kick(leaderDbid, kickDbid)
		else:
			INFO_MSG("Avatar[%i] RANK DRILL SKIP KICK (no third member)" % self.id)
		# Leg 6: invite of an already-sected target (the leader) -- perm passes,
		# target check rejects; deterministic without a sect-less bystander.
		sect.invite(leaderDbid, leaderDbid)
		INFO_MSG("Avatar[%i] RANK DRILL DONE sect=%i" % (self.id, sect.databaseID))

	# ---- Quests (DEMO-GAME-034) ----
	# Both quest classes share this face: normal quests accept straight
	# from the catalog (quests.QUESTS, main/daily/side kinds), sect quests
	# accept from the own sect's board (Sect.postQuest, PERM_ASSIGN_QUEST
	# gate). Live state lives on Task entities; this face gates, relays
	# progress and settles delivery (rewards -> bag gold / experience /
	# bag stack).

	def _ownTasks(self):
		"""Live Task instances owned by this Avatar (linear scan, demo scale)."""
		return [e for e in KBEngine.entities.values()
			if getattr(e, "className", "") == "Task"
			and e.ownerDbid == self.databaseID
			and e.state != quests.STATE_DELIVERED]

	def _findTask(self, taskDbid):
		return next((e for e in self._ownTasks() if e.databaseID == taskDbid), None)

	def _activeTaskByDef(self, defId):
		return next((e for e in self._ownTasks() if e.defId == defId), None)

	def _acceptQuest(self, defId, category, assignerDbid, posterDbid):
		"""Shared accept path (catalog + board): duplicate guard -> Task
		entity -> writeToDB (shouldAutoLoad so active tasks restore on
		boot) -> roster backfill + client push. Realm-goal quests snapshot
		the current realm right after the write registers."""
		entry = quests.quest_def(defId)
		ok, reason = quests.can_accept(self._activeQuestDefs(), defId)
		if not ok:
			msg = f"Avatar[{self.id}] QUEST DENY def={defId} reason={reason}"
			INFO_MSG(msg)
			return
		periodic_bucket = None
		periodic_property = None
		previous_periodic_bucket = None
		if entry["kind"] in (quests.KIND_DAILY, quests.KIND_WEEKLY):
			if entry["kind"] == quests.KIND_DAILY:
				periodic_bucket = activities.day_index(int(time.time()))
				periodic_property = "dailyQuestDay"
			else:
				periodic_bucket = activities.week_index(int(time.time()))
				periodic_property = "weeklyQuestWeek"
			previous_periodic_bucket = int(getattr(self, periodic_property, 0))
			if not quests.periodic_claim_allowed(previous_periodic_bucket, periodic_bucket):
				INFO_MSG(f"Avatar[{self.id}] QUEST DENY def={defId} reason=periodic-already-claimed bucket={periodic_bucket}")
				return
			# Reserve before the async Task DB write; delivery rewards have a
			# one-way cell grant and must never be repeatable in this bucket.
			setattr(self, periodic_property, periodic_bucket)
			self.writeToDB()
		init_progress = self.realm if entry["goalType"] == quests.GOAL_REALM else 0
		task = KBEngine.createEntityLocally("Task", {
			"defId": defId,
			"category": category,
			"kind": entry["kind"],
			"goalType": entry["goalType"],
			"goalParam": entry["goalParam"],
			"goalCount": entry["goalCount"],
			"progress": init_progress,
			"state": quests.STATE_ACCEPTED,
			"ownerDbid": self.databaseID,
			"assignerDbid": assignerDbid,
			"posterDbid": posterDbid,
			"rewardGold": entry["rewardGold"],
			"rewardExp": entry["rewardExp"],
			"rewardItemId": entry["rewardItemId"],
			"rewardItemCount": entry["rewardItemCount"],
		})
		if task is None:
			if periodic_property is not None:
				setattr(self, periodic_property, previous_periodic_bucket)
				self.writeToDB()
			ERROR_MSG(f"Avatar[{self.id}].reqAcceptQuest: create Task failed def={defId}")
			return

		def onSaved(success, _task):
			if not success:
				if periodic_property is not None and int(getattr(self, periodic_property)) == periodic_bucket:
					setattr(self, periodic_property, previous_periodic_bucket)
					self.writeToDB()
				ERROR_MSG(f"Avatar[{self.id}].reqAcceptQuest: writeToDB failed def={defId}")
				return
			self.tasks = list(self.tasks) + [task.databaseID]
			msg = (f"Avatar[{self.id}] QUEST ACCEPT task={task.databaseID} def={defId} "
				f"category={category} active={len(self.tasks)}")
			INFO_MSG(msg)
			if self.client is not None:
				self.client.onTaskAccepted(task.databaseID, defId)
			if entry["goalType"] == quests.GOAL_ESCORT:
				if self.cell is None:
					self.onCaravanSpawned(task.databaseID, 0)
				else:
					self.cell.startCaravan(task.databaseID, task.progress)
				return
			# realm-goal quests may already satisfy their gate at accept
			task.setProgress(self.realm)
		task.writeToDB(onSaved, 1)

	def _activeQuestDefs(self):
		return [e.defId for e in self._ownTasks()]

	def reqAcceptQuest(self, defId):
		"""Exposed (QuestTaker.def). Accept a normal quest from the catalog."""
		entry = quests.quest_def(defId)
		if entry is None or entry["category"] != quests.QUEST_NORMAL:
			msg = f"Avatar[{self.id}] QUEST DENY def={defId} reason=unknown-quest"
			INFO_MSG(msg)
			return
		self._acceptQuest(defId, quests.QUEST_NORMAL, 0, 0)

	def reqAcceptSectQuest(self, defId):
		"""Exposed (QuestTaker.def). Accept a sect quest from the own
		sect's board; the posting must exist."""
		sectDbid = getattr(self, "sectId", 0)
		if not sectDbid:
			msg = f"Avatar[{self.id}] QUEST DENY def={defId} reason=no-sect"
			INFO_MSG(msg)
			return
		sect = self._sectForRankAction()
		if sect is None:
			msg = f"Avatar[{self.id}] QUEST DENY def={defId} reason=sect-not-loaded"
			INFO_MSG(msg)
			return
		entry = quests.quest_def(defId)
		board = next((e for e in sect.questBoard if e.get("defId") == defId), None)
		if entry is None or entry["category"] != quests.QUEST_SECT or board is None:
			msg = f"Avatar[{self.id}] QUEST DENY def={defId} reason=not-on-board"
			INFO_MSG(msg)
			return
		self._acceptQuest(defId, quests.QUEST_SECT, sect.databaseID, board.get("posterDbid", 0))

	def reqSectPostQuest(self, defId):
		"""Exposed (QuestTaker.def). Post a catalog definition onto the
		sect board (Sect.postQuest judges the permission)."""
		sect = self._sectForRankAction()
		if sect is None:
			msg = f"Avatar[{self.id}] QUEST DENY def={defId} reason=no-sect"
			INFO_MSG(msg)
			return
		sect.postQuest(self.databaseID, defId)

	def reqDeliverTask(self, taskDbid):
		"""Exposed (QuestTaker.def). Deliver a ready task: the summary
		push carries the reward numbers (the reward-to-account anchor)."""
		task = self._findTask(taskDbid)
		if task is None:
			msg = f"Avatar[{self.id}] QUEST DENY task={taskDbid} reason=not-found"
			INFO_MSG(msg)
			return
		if task.goalType == quests.GOAL_ESCORT and task.state == quests.STATE_READY:
			self.onCaravanReady(task.databaseID)
			return
		if task.state != quests.STATE_READY:
			msg = (f"Avatar[{self.id}] QUEST DENY task={task.databaseID} def={task.defId} "
				f"reason=not-ready progress={task.progress}/{task.goalCount}")
			INFO_MSG(msg)
			return
		self._deliverTask(task)

	def _deliverTask(self, task):
		"""Delivery settlement (ready kill/realm goals): experience lands
		on the base (cellAddExperience), gold + the item stack forward to
		the cell (the bag flags are CELL_PUBLIC — no base-side descriptor,
		023 ruling), the Task row is removed and the summary reaches the
		client. Collect-goal tasks never reach READY (deliver_check stays
		the pytest-pinned pure face for the item-goal batch)."""
		if task.goalType == quests.GOAL_COLLECT:
			msg = (f"Avatar[{self.id}] QUEST DENY task={task.databaseID} def={task.defId} "
				f"reason=collect-goal-not-wired")
			INFO_MSG(msg)
			return
		taskDbid = task.databaseID
		defId = task.defId
		rewardGold, rewardExp = task.rewardGold, task.rewardExp
		rewardItemId, rewardItemCount = task.rewardItemId, task.rewardItemCount
		if task.rewardExp > 0:
			self.cellAddExperience(task.rewardExp)
		if self.cell is not None:
			self.cell.onQuestDeliver(rewardGold, rewardItemId, rewardItemCount)
		else:
			msg = (f"Avatar[{self.id}] QUEST GRANT SKIP (no cell) gold={rewardGold} "
				f"item={rewardItemId}x{rewardItemCount}")
			INFO_MSG(msg)
		task.markDelivered()
		self.tasks = [t for t in self.tasks if t != taskDbid]
		msg = (f"Avatar[{self.id}] QUEST DELIVERED task={taskDbid} def={defId} "
			f"gold+={rewardGold} exp+={rewardExp} item={rewardItemId}x{rewardItemCount} "
			f"active={len(self.tasks)}")
		INFO_MSG(msg)
		if self.client is not None:
			self.client.onTaskDelivered(taskDbid, rewardGold, rewardExp, rewardItemId, rewardItemCount)

	def _restoreCaravanTasks(self):
		"""Recreate active cell wagons from durable Task checkpoints."""
		if self.cell is None:
			return
		for task in self._ownTasks():
			if task.goalType != quests.GOAL_ESCORT:
				continue
			if task.state == quests.STATE_READY:
				self.onCaravanReady(task.databaseID)
			elif task.state == quests.STATE_ACCEPTED:
				self.cell.startCaravan(task.databaseID, task.progress)

	def onCaravanSpawned(self, taskDbid, ok):
		task = self._findTask(taskDbid)
		if task is None or task.goalType != quests.GOAL_ESCORT:
			return
		if ok:
			INFO_MSG("Avatar[%i] CARAVAN START task=%i checkpoint=%i/%i" % (
				self.id, taskDbid, task.progress, task.goalCount))
			return
		self.tasks = [row for row in self.tasks if row != taskDbid]
		task.destroy(True)
		if self.client is not None:
			self.client.onCaravanResult(0, taskDbid)
		INFO_MSG("Avatar[%i] CARAVAN DENY task=%i reason=not-at-dispatch" % (
			self.id, taskDbid))

	def onCaravanProgress(self, taskDbid, progress):
		task = self._findTask(taskDbid)
		if task is None or task.goalType != quests.GOAL_ESCORT:
			return
		task.setCaravanProgress(progress)
		if self.client is not None and task.state == quests.STATE_ACCEPTED:
			self.client.onTaskProgress(taskDbid, task.progress, task.goalCount)
		INFO_MSG("Avatar[%i] CARAVAN CHECKPOINT task=%i progress=%i/%i" % (
			self.id, taskDbid, task.progress, task.goalCount))

	def onCaravanReady(self, taskDbid):
		task = self._findTask(taskDbid)
		if (task is None or task.goalType != quests.GOAL_ESCORT
				or task.state != quests.STATE_READY):
			return
		if self.cell is not None:
			delivery_pending = getattr(self, "_caravanDeliveryPending", set())
			if taskDbid in delivery_pending:
				return
			delivery_pending.add(taskDbid)
			self._caravanDeliveryPending = delivery_pending
			if self.client is not None:
				self.client.onCaravanResult(1, taskDbid)
			self._deliverTask(task)
		INFO_MSG("Avatar[%i] CARAVAN DELIVERED task=%i" % (self.id, taskDbid))

	def onCaravanLost(self, taskDbid, raiderDbid):
		task = self._findTask(taskDbid)
		if task is None or task.goalType != quests.GOAL_ESCORT:
			return
		self.tasks = [row for row in self.tasks if row != taskDbid]
		task.destroy(True)
		if self.client is not None:
			self.client.onCaravanResult(0, taskDbid)
		INFO_MSG("Avatar[%i] CARAVAN LOST task=%i raider=%i cargo=dropped" % (
			self.id, taskDbid, raiderDbid))

	def onCaravanRaided(self, taskDbid, ownerDbid):
		INFO_MSG("Avatar[%i] CARAVAN RAID task=%i owner=%i" % (
			self.id, taskDbid, ownerDbid))
		if self.client is not None:
			self.client.onCaravanResult(2, taskDbid)

	def questAddKill(self):
		"""KBEngine BaseMethod (QuestTaker.def). Kill hook from the cell
		settlement (Monster.receiveDamage): every own kill-goal task gets
		+1 and the client sees the progress heartbeat."""
		self.killCount = min(0xFFFFFFFF, int(getattr(self, "killCount", 0)) + 1)
		self.writeToDB()
		self._achievementEvent("kills", self.killCount)
		for task in self._ownTasks():
			if quests.progress_on_kill(task.goalType) <= 0:
				continue
			if task.state != quests.STATE_ACCEPTED:
				continue
			task.addProgress(1)
			if self.client is not None:
				self.client.onTaskProgress(task.databaseID, task.progress, task.goalCount)

	def questAddRealm(self, realm):
		"""Realm hook (reqPractice breakthrough): realm-goal tasks snapshot
		the new realm."""
		for task in self._ownTasks():
			if task.goalType != quests.GOAL_REALM:
				continue
			task.setProgress(realm)
			if self.client is not None:
				self.client.onTaskProgress(task.databaseID, task.progress, task.goalCount)

	def reqQuestDrill(self):
		"""
		Exposed (QuestTaker.def). Acceptance drill over the real loops
		(bots trigger it on the level-up cadence): the normal leg takes
		the catalog daily quest, the sect leg posts (leader side,
		idempotent DENY once posted) and takes the board quest; kills flow
		in from the live combat loop and delivery settles on the poll
		timer. A finished run is one-shot; a GAVE UP run restarts on the
		next trigger (kill cadence is the slow path — 034 real-machine
		judgment: 120 s starved the legs, kills land every 15-30 s).
		"""
		if getattr(self, "_questDrillStarted", False):
			if not getattr(self, "_questDrillDone", False):
				return  # still in flight
			if not getattr(self, "_questDrillGaveUp", False):
				return  # completed run stays closed
			msg = f"Avatar[{self.id}] QUEST DRILL RETRY (after gave up)"
			INFO_MSG(msg)
		self._questDrillStarted = True
		self._questDrillDone = False
		self._questDrillGaveUp = False
		self._questDrillTries = 0
		self._questNormalDone = False
		self._questSectDone = False
		sected = "yes" if getattr(self, "sectId", 0) else "no"
		msg = f"Avatar[{self.id}] QUEST DRILL START sect={sected}"
		INFO_MSG(msg)
		# leader side of the sect leg: put the board quest up (every bot
		# runs the same line; non-elders get the DENY evidence instead)
		sect = self._sectForRankAction()
		if sect is not None:
			sect.postQuest(self.databaseID, DRILL_SECT_QUEST)
		self._questDrillStep()

	def _questDrillPoll(self):
		"""TIMER_QUEST_DRILL: drive both legs one more tick."""
		self._questDrillStep()

	def _questDrillStep(self):
		"""One poll tick: accept/deliver each leg; re-arm the timer until
		both legs land or the tries run out (honest GAVE UP)."""
		if not self._questNormalDone:
			task = self._activeTaskByDef(DRILL_NORMAL_QUEST)
			if task is None:
				self.reqAcceptQuest(DRILL_NORMAL_QUEST)
			elif task.state == quests.STATE_READY:
				self._deliverTask(task)
				self._questNormalDone = True
		if not self._questSectDone:
			task = self._activeTaskByDef(DRILL_SECT_QUEST)
			if task is None:
				self.reqAcceptSectQuest(DRILL_SECT_QUEST)
			elif task.state == quests.STATE_READY:
				self._deliverTask(task)
				self._questSectDone = True
		if self._questNormalDone and self._questSectDone:
			self._questDrillDone = True
			msg = f"Avatar[{self.id}] QUEST DRILL DONE normal=ok sect=ok"
			INFO_MSG(msg)
			return
		self._questDrillTries += 1
		if self._questDrillTries <= QUEST_DRILL_TRIES:
			self.addTimer(QUEST_DRILL_POLL_SECS, 0, TIMER_QUEST_DRILL)
			return
		self._questDrillDone = True
		self._questDrillGaveUp = True
		msg = (f"Avatar[{self.id}] QUEST DRILL GAVE UP "
			f"normal={self._questNormalDone} sect={self._questSectDone}")
		INFO_MSG(msg)

	# ---- NPC interaction relays + drill (NpcTalker.def, DEMO-GAME-035) ----

	def onNpcSeen(self, npcId, kind):
		"""Base method (NpcTalker.def): first-entry scan relay from the
		cell. Registers the NPC roster (base has no cellapp enumeration)
		and mirrors the push to the client -- bots fire the exposed talk
		face once per seen NPC."""
		if not hasattr(self, "_npcIds"):
			self._npcIds = {}
		self._npcIds[kind] = npcId
		msg = f"Avatar[{self.id}] NPC SEEN npc={npcId} kind={kind}"
		INFO_MSG(msg)
		if self.client is not None:
			self.client.onNpcSeen(npcId, kind)

	def onNpcTalk(self, npcId, text):
		"""Base method (NpcTalker.def): dialogue relay from the cell;
		evidence line + client push. The reply carries only the NPC cell
		id, so the drill talk flags match it back against the roster."""
		msg = f"Avatar[{self.id}] NPC TALK npc={npcId} text={text}"
		INFO_MSG(msg)
		ids = getattr(self, "_npcIds", {})
		if ids.get(npcs.NPC_WORLD) == npcId:
			self._npcTalkWorld = True
		if ids.get(npcs.NPC_HALL) == npcId:
			self._npcTalkHall = True
		if self.client is not None:
			self.client.onNpcTalk(npcId, text)

	def onNpcOffer(self, npcId, defId, ok, reason):
		"""Base method (NpcTalker.def): offer settlement relay. World
		offers accept straight off the catalog (the NPC face is the
		assigner); hall offers publish onto the own sect board as the
		hall office (posterDbid=0), then members take the quest from the
		board through the existing reqAcceptSectQuest face."""
		if not ok:
			msg = f"Avatar[{self.id}] NPC OFFER DENY def={defId} reason={reason}"
			INFO_MSG(msg)
			return
		entry = quests.quest_def(defId)
		if entry is None:
			msg = f"Avatar[{self.id}] NPC OFFER DENY def={defId} reason=unknown-quest"
			INFO_MSG(msg)
			return
		if entry["category"] == quests.QUEST_SECT:
			sect = self._sectForRankAction()
			if sect is None:
				msg = f"Avatar[{self.id}] NPC OFFER DENY def={defId} reason=no-sect"
				INFO_MSG(msg)
				return
			self._npcHallOffered = True
			sect.postNpcQuest(defId)
			return
		msg = f"Avatar[{self.id}] NPC OFFER ACCEPT def={defId} npc={npcId}"
		INFO_MSG(msg)
		self._npcWorldOffered = True
		self._acceptQuest(defId, quests.QUEST_NORMAL, npcId, 0)

	def reqNpcDrill(self):
		"""Exposed (NpcTalker.def). NPC drill over the real loops (bots
		level-cadence trigger, same shape as the 034 quest drill): talk
		both NPCs, take the world offer (realm-goal delivery rides the
		poll), post + take + deliver the hall bounty. One-shot per
		completed run; GAVE UP restarts on the next trigger."""
		if getattr(self, "_npcDrillStarted", False):
			if not getattr(self, "_npcDrillDone", False):
				return  # still in flight
			if not getattr(self, "_npcDrillGaveUp", False):
				return  # completed run stays closed
			msg = f"Avatar[{self.id}] NPC DRILL RETRY (after gave up)"
			INFO_MSG(msg)
		self._npcDrillStarted = True
		self._npcDrillDone = False
		self._npcDrillGaveUp = False
		self._npcDrillTries = 0
		self._npcTalkWorld = False
		self._npcTalkHall = False
		self._npcWorldOffered = False
		self._npcHallOffered = False
		self._npcWorldDone = False
		self._npcHallDone = False
		msg = f"Avatar[{self.id}] NPC DRILL START"
		INFO_MSG(msg)
		self._npcDrillStep()

	def _npcCellId(self, kind):
		"""NPC cell entity id by catalog kind (from the onNpcSeen relay)."""
		ids = getattr(self, "_npcIds", {})
		return ids.get(kind, 0)

	def _npcDrillPoll(self):
		"""TIMER_NPC_DRILL: drive the legs one more tick."""
		self._npcDrillStep()

	def _npcDrillStep(self):
		"""One poll tick: talk -> offer -> board -> accept -> deliver;
		re-arm until both legs land or the tries run out (honest GAVE
		UP, the 034 cadence judgment)."""
		if not self._npcTalkWorld and self.cell is not None:
			npcId = self._npcCellId(npcs.NPC_WORLD)
			if npcId:
				self.cell.reqTalkNpc(npcId)
		if not self._npcTalkHall and self.cell is not None:
			npcId = self._npcCellId(npcs.NPC_HALL)
			if npcId:
				self.cell.reqTalkNpc(npcId)
		# talk replies set the flags from the relay kind: the relay knows
		# only the NPC cell id, so match it back against the roster.
		if not self._npcWorldDone:
			task = self._activeTaskByDef(DRILL_NPC_WORLD_QUEST)
			if task is None:
				if self._npcTalkWorld and not self._npcWorldOffered and self.cell is not None:
					npcId = self._npcCellId(npcs.NPC_WORLD)
					if npcId:
						self._npcWorldOffered = True  # one-shot fire; reply settles the accept
						self.cell.reqTakeNpcOffer(npcId, DRILL_NPC_WORLD_QUEST)
			elif task.state == quests.STATE_READY:
				self._deliverTask(task)
				self._npcWorldDone = True
		if not self._npcHallDone:
			task = self._activeTaskByDef(DRILL_NPC_HALL_QUEST)
			if task is None:
				if self._npcTalkHall and not self._npcHallOffered and self.cell is not None:
					npcId = self._npcCellId(npcs.NPC_HALL)
					if npcId:
						self._npcHallOffered = True
						self.cell.reqTakeNpcOffer(npcId, DRILL_NPC_HALL_QUEST)
				# the NPC offer only posts the bounty to the board; the
				# member still takes it through the normal board face
				# (post lands async: deny until then, retry next tick —
				# same cadence as the 034 sect leg)
				self.reqAcceptSectQuest(DRILL_NPC_HALL_QUEST)
			elif task.state == quests.STATE_READY:
				self._deliverTask(task)
				self._npcHallDone = True
		if self._npcWorldDone and self._npcHallDone:
			self._npcDrillDone = True
			msg = f"Avatar[{self.id}] NPC DRILL DONE world=ok hall=ok"
			INFO_MSG(msg)
			return
		self._npcDrillTries += 1
		if self._npcDrillTries <= QUEST_DRILL_TRIES:
			self.addTimer(QUEST_DRILL_POLL_SECS, 0, TIMER_NPC_DRILL)
			return
		self._npcDrillDone = True
		self._npcDrillGaveUp = True
		msg = (f"Avatar[{self.id}] NPC DRILL GAVE UP "
			f"world={self._npcWorldDone} hall={self._npcHallDone}")
		INFO_MSG(msg)

	# ---- cross-server arena (ArenaGoer.def, DEMO-GAME-036) ----

	# ---- Mailbox (MailUser.def, DEMO-GAME-037) ----
	# The mailbox is the database itself: a mail is a Mail entity whose
	# only job is landing one tbl_Mail row (writeToDB then destroy --
	# deleteFromDB defaults to False, the row outlives the entity). The
	# recipient never loads a Mail entity; every face below is a thin
	# base over executeRawDatabaseCommand row checks, and both item legs
	# ride the real cell bag (Inventory addItem/takeItem, the
	# monster-drop channel): an outgoing mail only carries stacks that
	# LEFT the sender's bag (2026-12-01 review fix -- they used to be
	# minted into the row), and a claim flips the row CLAIMED through a
	# conditional UPDATE before anything is granted.

	def _pushMailResult(self, op, mailDbid, ok, reason):
		if self.client is not None:
			self.client.onMailResult(op, mailDbid, 1 if ok else 0, reason)

	def reqSendMail(self, recipientName, title, body, attachItemId, attachCount):
		"""
		Exposed. (MailUser.def, DEMO-GAME-037) Validate through
		common/mail.validate_send, gate the recipient name
		(common/mail.normalize_recipient -- the lookup literal is built
		escaped by common/mail.recipient_lookup_sql), resolve the
		recipient dbid by avatar name (tbl_Avatar.sm_name -- the 034
		DB-roster anchor), then land the Mail row (createEntityLocally ->
		writeToDB -> destroy-keep-row). attachItemId=0 sends a plain
		letter. With attachments the stacks must leave the sender's bag
		first: cell.mailTakeItems moves them out (all-or-nothing) and
		onMailItemsTaken creates the row with exactly what was taken; a
		short bag denies no-bag and nothing is created.
		"""
		atts = [(attachItemId, attachCount)] if attachItemId else []
		ok, reason = mail.validate_send(title, body, atts)
		if not ok:
			msg = f"Avatar[{self.id}] MAIL SEND DENY reason={reason}"
			INFO_MSG(msg)
			self._pushMailResult(MAIL_OP_SENT, 0, False, reason)
			return
		recipient, reason = mail.normalize_recipient(recipientName)
		if not recipient:
			msg = f"Avatar[{self.id}] MAIL SEND DENY reason={reason}"
			INFO_MSG(msg)
			self._pushMailResult(MAIL_OP_SENT, 0, False, reason)
			return
		if atts and self.cell is None:
			msg = f"Avatar[{self.id}] MAIL SEND DENY reason=no-cell to={recipient}"
			INFO_MSG(msg)
			self._pushMailResult(MAIL_OP_SENT, 0, False, "no-cell")
			return
		payload = {
			"recipientName": recipient,
			"title": title.strip(),
			"body": body.strip(),
			"attachments": atts,
		}
		# the payload rides the callback (functools.partial is a plain
		# callable for the engine: baseapp.cpp executeRawDatabaseCommand
		# only checks PyCallable_Check), no shared per-entity slot
		KBEngine.executeRawDatabaseCommand(
			mail.recipient_lookup_sql(recipient),
			functools.partial(self._onMailRecipientRow, payload))

	def _onMailRecipientRow(self, payload, result, affectedRows, insertId, errorMsg):
		if result is None:
			ERROR_MSG(f"Avatar[{self.id}] mail recipient query failed: {errorMsg}")
			self._pushMailResult(MAIL_OP_SENT, 0, False, "no-recipient")
			return
		if not result:
			msg = (f"Avatar[{self.id}] MAIL SEND DENY reason=no-recipient "
				   f"name={payload['recipientName']}")
			INFO_MSG(msg)
			self._pushMailResult(MAIL_OP_SENT, 0, False, "no-recipient")
			return
		payload["recipientDbid"] = int(result[0][0])
		if not payload["attachments"]:
			self._createMail(payload)
			return
		if self.cell is None:
			msg = (f"Avatar[{self.id}] MAIL SEND DENY reason=no-cell "
				   f"to={payload['recipientName']}")
			INFO_MSG(msg)
			self._pushMailResult(MAIL_OP_SENT, 0, False, "no-cell")
			return
		# the cell receipt only carries the token (fixed def signature),
		# so the pending send hangs on a per-entity token table
		token = getattr(self, "_mailSendToken", 0) + 1
		self._mailSendToken = token
		sends = getattr(self, "_mailSends", None)
		if sends is None:
			sends = self._mailSends = {}
		sends[token] = payload
		msg = (f"Avatar[{self.id}] MAIL TAKE ASK token={token} "
			   f"to={payload['recipientName']} items={payload['attachments']}")
		INFO_MSG(msg)
		self.cell.mailTakeItems(token, [
			cultivation.make_item_info(itemId, count, KBEngine.genUUID64)
			for itemId, count in payload["attachments"]
		])

	def onMailItemsTaken(self, token, ok):
		"""
		KBEngine method. (MailUser.def BaseMethods; cell/Avatar.py
		mailTakeItems calls it) Receipt of the outgoing take: ok=1 lands
		the Mail row with exactly the stacks that left the bag, ok=0 is
		the no-bag deny (nothing created, the bag kept its stacks). A
		token without a pending send is stale (cell lost meanwhile) and
		is dropped.
		"""
		payload = getattr(self, "_mailSends", {}).pop(int(token), None)
		if payload is None:
			msg = f"Avatar[{self.id}] MAIL TAKE receipt token={token} stale (no pending send)"
			WARNING_MSG(msg)
			return
		if not ok:
			msg = (f"Avatar[{self.id}] MAIL SEND DENY reason=no-bag "
				   f"to={payload['recipientName']} items={payload['attachments']}")
			INFO_MSG(msg)
			self._pushMailResult(MAIL_OP_SENT, 0, False, "no-bag")
			return
		msg = (f"Avatar[{self.id}] MAIL TAKE OK token={token} "
			   f"to={payload['recipientName']} items={payload['attachments']}")
		INFO_MSG(msg)
		self._createMail(payload)

	def _createMail(self, payload):
		props = {
			"senderDbid": self.databaseID,
			"senderName": self.name,
			"recipientDbid": payload["recipientDbid"],
			"recipientName": payload["recipientName"],
			"title": payload["title"],
			"body": payload["body"],
			"attachments": [
				cultivation.make_item_info(itemId, count, KBEngine.genUUID64)
				for itemId, count in payload["attachments"]
			],
			"mailState": mail.MAIL_STATE_UNREAD,
		}
		m = KBEngine.createEntityLocally("Mail", props)
		if m is None:
			ERROR_MSG(f"Avatar[{self.id}] Mail create failed")
			self._mailRefundTaken(props["attachments"])
			self._pushMailResult(MAIL_OP_SENT, 0, False, "send-failed")
			return
		m.writeToDB(self._onMailSaved)

	def _mailRefundTaken(self, attachments):
		"""Put the stacks back when a send fails AFTER the cell take
		landed (Mail create / writeToDB failure): the claim grant face
		re-adds them, and its onMailItemsGranted(0) receipt finds no
		claim in flight, so the claim face logs it and ignores it."""
		if not attachments:
			return
		if self.cell is None:
			msg = f"Avatar[{self.id}] MAIL SEND REFUND skipped: no cell (stacks lost) items={attachments}"
			ERROR_MSG(msg)
			return
		props = [cultivation.make_item_info(
			int(a["itemId"]), int(a["count"]), KBEngine.genUUID64
		)
				 for a in attachments]
		msg = f"Avatar[{self.id}] MAIL SEND REFUND items={props}"
		INFO_MSG(msg)
		self.cell.mailGrantItems(0, props)

	def _onMailSaved(self, success, m):
		"""writeToDB completion: the row is durable (destroy keeps it --
		deleteFromDB defaults to False). A failed write refunds the
		attachments the cell already took (the row never landed)."""
		if not success or m is None:
			ERROR_MSG(f"Avatar[{self.id}] mail writeToDB FAILED")
			if m is not None:
				self._mailRefundTaken(getattr(m, "attachments", None))
				if not m.isDestroyed:
					m.destroy()
			self._pushMailResult(MAIL_OP_SENT, 0, False, "send-failed")
			return
		msg = (f"Avatar[{self.id}] MAIL SENT dbid={m.databaseID} "
			   f"to={m.recipientName} attach={list(m.attachments)}")
		INFO_MSG(msg)
		self._pushMailResult(MAIL_OP_SENT, m.databaseID, True, "sent")
		self._mailSavedCount = getattr(self, "_mailSavedCount", 0) + 1
		m.destroy()
		self._mailDrillStep()

	def reqMailFetch(self):
		"""
		Exposed. (MailUser.def) Login pull / drill poll: dump every own
		mail row as headers + the summary count.
		"""
		sql = ("SELECT id, sm_senderName, sm_title, sm_mailState FROM tbl_Mail "
			   "WHERE sm_recipientDbid=%i ORDER BY id" % self.databaseID)
		KBEngine.executeRawDatabaseCommand(sql, self._onMailRows)

	def _onMailRows(self, result, affectedRows, insertId, errorMsg):
		if result is None:
			ERROR_MSG(f"Avatar[{self.id}] mail fetch failed: {errorMsg}")
			return
		headers = [h for h in (mail.header_of_row(r) for r in result) if h]
		self._mailRows = headers
		self._mailAttachIds = set()
		if headers:
			ids = ",".join(str(h[0]) for h in headers)
			sql = ("SELECT DISTINCT parentID FROM tbl_Mail_attachments "
				   f"WHERE parentID IN ({ids})")
			KBEngine.executeRawDatabaseCommand(sql, self._onMailAttachRows)
			return
		self._pushMailHeaders()

	def _onMailAttachRows(self, result, affectedRows, insertId, errorMsg):
		if result:
			self._mailAttachIds = {int(r[0]) for r in result}
		self._pushMailHeaders()

	def _pushMailHeaders(self):
		headers = getattr(self, "_mailRows", [])
		attachIds = getattr(self, "_mailAttachIds", set())
		unread = sum(1 for h in headers if h[3] == mail.MAIL_STATE_UNREAD)
		for mailDbid, sender, title, state in headers:
			if self.client is not None:
				self.client.onMailHeader(mailDbid, sender, title, state,
					1 if mailDbid in attachIds else 0)
		msg = f"Avatar[{self.id}] MAIL FETCH total={len(headers)} unread={unread}"
		INFO_MSG(msg)
		if self.client is not None:
			self.client.onMailList(len(headers), unread)
		self._mailDrillStep()

	def reqClaimMail(self, mailDbid):
		"""
		Exposed. (MailUser.def) Owner + state gate over the row check,
		then the row flips CLAIMED through ONE conditional UPDATE whose
		affected rows are checked BEFORE the grant (2026-12-01 review fix:
		the grant used to come first, so two claims racing on one row both
		granted). The guard is PER ROW: a second claim of a row whose
		claim is already in flight (lookup pending or row reserved) denies
		busy synchronously, claims of other rows proceed (2026-12-01
		real-machine finding: an avatar-wide guard denied the drill's real
		claim behind the bogus not-found probe whenever that probe's
		lookup came back late, and the drill gave up at its claim stage).
		The dbid rides the callback chain (functools.partial), never a
		shared slot.
		"""
		mailDbid = int(mailDbid)
		if self._claimHeld(mailDbid):
			msg = f"Avatar[{self.id}] MAIL CLAIM DENY dbid={mailDbid} reason=busy"
			INFO_MSG(msg)
			self._pushMailResult(MAIL_OP_CLAIMED, mailDbid, False, "busy")
			return
		self._claimLookups().add(mailDbid)
		sql = ("SELECT sm_recipientDbid, sm_mailState FROM tbl_Mail "
			   f"WHERE id={mailDbid} LIMIT 1")
		KBEngine.executeRawDatabaseCommand(
			sql, functools.partial(self._onClaimRow, mailDbid))

	def _claimLookups(self):
		"""Rows with a claim lookup in flight (nothing reserved yet)."""
		lookups = getattr(self, "_claimLookupRows", None)
		if lookups is None:
			lookups = self._claimLookupRows = set()
		return lookups

	def _claimReserved(self):
		"""Rows this avatar reserved CLAIMED, grant not landed yet."""
		reserved = getattr(self, "_claimReservedRows", None)
		if reserved is None:
			reserved = self._claimReservedRows = set()
		return reserved

	def _claimHeld(self, mailDbid):
		"""True while a claim of this row is in flight."""
		return (mailDbid in self._claimLookups()
			or mailDbid in self._claimReserved())

	def _denyClaim(self, mailDbid, reason):
		"""Every claim exit path lands here: the row leaves the in-flight
		sets and the deny reaches the client."""
		self._claimLookups().discard(mailDbid)
		self._claimReserved().discard(mailDbid)
		msg = f"Avatar[{self.id}] MAIL CLAIM DENY dbid={mailDbid} reason={reason}"
		INFO_MSG(msg)
		self._pushMailResult(MAIL_OP_CLAIMED, mailDbid, False, reason)

	def _onClaimRow(self, mailDbid, result, affectedRows, insertId, errorMsg):
		if result is None or not result:
			self._denyClaim(mailDbid, "not-found")
			return
		owner, state = int(result[0][0]), int(result[0][1])
		ok, reason = mail.can_claim(state, owner, self.databaseID)
		if not ok:
			self._denyClaim(mailDbid, reason)
			return
		if self.cell is None:
			# refused before the reserve: nothing to revert
			self._denyClaim(mailDbid, "no-cell")
			return
		KBEngine.executeRawDatabaseCommand(
			mail.claim_reserve_sql(mailDbid, self.databaseID),
			functools.partial(self._onClaimReserved, mailDbid))

	def _onClaimReserved(self, mailDbid, result, affectedRows, insertId, errorMsg):
		# UPDATE: result is None, affectedRows is mysql_affected_rows
		# (baseapp.cpp onExecuteRawDatabaseCommandCB, nfields == 0).
		if errorMsg or int(affectedRows or 0) != 1:
			# the conditional flip touched nothing: another claim (or a
			# delete) won the row: grant nothing
			self._denyClaim(mailDbid, "claim-failed")
			return
		self._claimLookups().discard(mailDbid)
		self._claimReserved().add(mailDbid)
		sql = f"SELECT sm_itemId, sm_count FROM tbl_Mail_attachments WHERE parentID={mailDbid}"
		KBEngine.executeRawDatabaseCommand(
			sql, functools.partial(self._onClaimAttRows, mailDbid))

	def _onClaimAttRows(self, mailDbid, result, affectedRows, insertId, errorMsg):
		# Cell loss released the reservation while the attachment rows
		# were in flight: the row is UNREAD again and the client was
		# already answered no-cell at the loss, so this lookup is dead --
		# a grant now would land in whatever cell exists and leave a
		# claimable row behind (a second claim would grant twice).
		if mailDbid not in self._claimReserved():
			msg = (f"Avatar[{self.id}] MAIL CLAIM lookup dropped dbid={mailDbid} "
				   f"(reservation released while the rows were in flight)")
			WARNING_MSG(msg)
			return
		if self.cell is None:
			self._releaseClaim(mailDbid, "no-cell")
			return
		atts = mail.attachments_of_rows(result)
		if not atts:
			self._releaseClaim(mailDbid, "bad-attach")
			return
		props = [cultivation.make_item_info(itemId, count, KBEngine.genUUID64)
			 for itemId, count in atts]
		msg = f"Avatar[{self.id}] MAIL CLAIM dbid={mailDbid} -> cell grant {props}"
		INFO_MSG(msg)
		self.cell.mailGrantItems(mailDbid, props)

	def _releaseClaim(self, mailDbid, reason):
		"""The reservation stands but the grant cannot happen: flip the
		row back to UNREAD (conditional on CLAIMED, same owner) so the
		mail stays claimable, then deny. A row cell loss already released
		only denies (these callbacks landed after the release)."""
		if mailDbid in self._claimReserved():
			KBEngine.executeRawDatabaseCommand(
				mail.claim_release_sql(mailDbid, self.databaseID), self._onClaimReleased)
		self._denyClaim(mailDbid, reason)

	def _onClaimReleased(self, result, affectedRows, insertId, errorMsg):
		msg = f"Avatar[{self.id}] MAIL CLAIM RELEASED rows={affectedRows} err={errorMsg}"
		INFO_MSG(msg)

	def _mailOnCellLost(self):
		"""Cell loss strands every mail leg waiting on a cell receipt
		(2026-12-01 review fix): pending outgoing takes deny no-cell (the
		take message died with the cell, the bag went with it too), and
		every CLAIMED reservation whose grant never landed reverts to
		UNREAD so the mail stays claimable -- and its pending claim is
		answered no-cell right here (the grant receipt that would have
		answered it died with the cell). Lookups still in flight deny
		no-cell when their rows arrive; attachment rows arriving after a
		release find no reservation and drop."""
		sends = getattr(self, "_mailSends", None)
		if sends:
			for token in sorted(sends):
				payload = sends.pop(token)
				msg = (f"Avatar[{self.id}] MAIL SEND DENY reason=no-cell token={token} "
					   f"to={payload['recipientName']} (cell lost)")
				INFO_MSG(msg)
				self._pushMailResult(MAIL_OP_SENT, 0, False, "no-cell")
		reserved = self._claimReserved()
		for dbid in sorted(reserved):
			msg = (f"Avatar[{self.id}] MAIL CLAIM RELEASED dbid={dbid} "
				   f"(cell lost before the grant)")
			INFO_MSG(msg)
			KBEngine.executeRawDatabaseCommand(
				mail.claim_release_sql(dbid, self.databaseID),
				self._onClaimReleased)
			# every claim exit path answers the client (sorted() iterates a
			# copy, so the deny may drop the row from the set here)
			self._denyClaim(dbid, "no-cell")
		reserved.clear()

	def onMailItemsGranted(self, mailDbid, ok):
		"""
		KBEngine method. (MailUser.def BaseMethods; cell/Avatar.py calls
		it after the bag grant) Receipt of the claim grant: ok=1 means
		every attachment landed in the bag -- the row was already flipped
		CLAIMED by the conditional reserve, so this face only reports the
		success. ok=0 means the cell refused the grant whole (bag full /
		bad entry, the bag was not touched): the reservation reverts to
		UNREAD through _releaseClaim so the mail stays claimable, and the
		no-bag deny reaches the client. A dbid with no reservation is not
		a claim (the send-failure refund rides the same grant face with
		dbid=0) and is ignored; a refused refund is only warned about (the
		bag is cell-side, nothing base can put back). The granted dbid is
		remembered so the drill deletes the row it actually claimed.
		"""
		if mailDbid not in self._claimReserved():
			if not ok:
				msg = (f"Avatar[{self.id}] MAIL GRANT REFUSED dbid={mailDbid} "
					   f"(no claim in flight, stacks lost)")
				WARNING_MSG(msg)
			else:
				msg = f"Avatar[{self.id}] MAIL GRANT receipt dbid={mailDbid} (no claim in flight, ignored)"
				INFO_MSG(msg)
			return
		if not ok:
			self._releaseClaim(mailDbid, "no-bag")
			return
		self._claimReserved().discard(mailDbid)
		msg = f"Avatar[{self.id}] MAIL CLAIMED dbid={mailDbid} (bag grant landed, row reserved CLAIMED)"
		INFO_MSG(msg)
		self._pushMailResult(MAIL_OP_CLAIMED, mailDbid, True, "claimed")
		self._mailClaimed = True
		self._mailClaimedDbid = mailDbid
		self._mailDrillStep()

	def reqDeleteMail(self, mailDbid):
		"""
		Exposed. (MailUser.def) Owner-gated row removal: the mail row and
		its attachment child rows go together (the engine does not
		cascade manual deletes). The dbid rides the callback chain, so
		concurrent deletes of different rows never cross.
		"""
		mailDbid = int(mailDbid)
		sql = f"SELECT sm_recipientDbid FROM tbl_Mail WHERE id={mailDbid} LIMIT 1"
		KBEngine.executeRawDatabaseCommand(
			sql, functools.partial(self._onDeleteRow, mailDbid))

	def _onDeleteRow(self, mailDbid, result, affectedRows, insertId, errorMsg):
		if result is None or not result:
			msg = f"Avatar[{self.id}] MAIL DELETE DENY dbid={mailDbid} reason=not-found"
			INFO_MSG(msg)
			self._pushMailResult(MAIL_OP_DELETED, mailDbid, False, "not-found")
			return
		ok, reason = mail.can_delete(int(result[0][0]), self.databaseID)
		if not ok:
			msg = f"Avatar[{self.id}] MAIL DELETE DENY dbid={mailDbid} reason={reason}"
			INFO_MSG(msg)
			self._pushMailResult(MAIL_OP_DELETED, mailDbid, False, reason)
			return
		sql = (f"DELETE FROM tbl_Mail WHERE id={mailDbid} "
			   f"AND sm_recipientDbid={self.databaseID}")
		KBEngine.executeRawDatabaseCommand(
			sql, functools.partial(self._onMailDeleted, mailDbid))

	def _onMailDeleted(self, mailDbid, result, affectedRows, insertId, errorMsg):
		sql = f"DELETE FROM tbl_Mail_attachments WHERE parentID={mailDbid}"
		KBEngine.executeRawDatabaseCommand(
			sql, functools.partial(self._onMailDeletedChildren, mailDbid))
		msg = f"Avatar[{self.id}] MAIL DELETED dbid={mailDbid} rows={affectedRows}"
		INFO_MSG(msg)
		self._pushMailResult(MAIL_OP_DELETED, mailDbid, True, "deleted")
		self._mailDeleted = True
		self._mailDeletedDbid = mailDbid
		self._mailDrillStep()

	def _onMailDeletedChildren(self, mailDbid, result, affectedRows, insertId, errorMsg):
		msg = f"Avatar[{self.id}] MAIL ATTACH ROWS CLEARED dbid={mailDbid} rows={affectedRows}"
		INFO_MSG(msg)

	def reqMailDrill(self):
		"""
		Exposed. (MailUser.def) Mailbox acceptance drill (bots trigger;
		one-shot like the 034/035 drills): bogus-claim deny anchor ->
		send self-mail with one attachment -> fetch (unread capture) ->
		claim (real bag grant) -> delete -> verify the row is gone.
		A finished run stays closed; a GAVE UP run restarts on the next
		trigger.
		"""
		if getattr(self, "_mailDrillStarted", False):
			if not getattr(self, "_mailDrillDone", False):
				return  # still in flight
			if not getattr(self, "_mailDrillGaveUp", False):
				return  # completed run stays closed
			msg = f"Avatar[{self.id}] MAIL DRILL RETRY (after gave up)"
			INFO_MSG(msg)
		self._mailDrillStarted = True
		self._mailDrillDone = False
		self._mailDrillGaveUp = False
		self._mailDrillTries = 0
		self._mailDrillStage = "send"
		self._mailSavedCount = 0
		self._mailClaimed = False
		self._mailClaimedDbid = 0
		self._mailDeleted = False
		self._mailDeletedDbid = 0
		self._mailDrillDbid = 0
		msg = f"Avatar[{self.id}] MAIL DRILL START self={self.name}"
		INFO_MSG(msg)
		# honest-deny anchor: a row that never exists must come back
		# not-found (claim-face gate proof, free with the drill)
		self.reqClaimMail(4242424242)
		# 2026-12-01 review fix: the send face takes the attachments OUT
		# of the real bag now, so the drill funds its own two attached
		# sends first through the existing drill seed face (DEMO-GAME-038
		# containerSeedItems, the same live-bag addItem channel the
		# container drill uses). Ordered on the same base->cell channel,
		# the two takes behind it find the stacks. Without a cell the
		# sends deny no-cell below and the drill gives up honestly.
		if self.cell is not None:
			self.cell.containerSeedItems(DEMO_DROP_ITEM_ID, DRILL_MAIL_SEED_COUNT)
		# mail A: the drill target -- claimed then deleted (the row goes
		# away, proving the delete face on the real table)
		self.reqSendMail(self.name, f"drill-{self.name}", "mail drill body",
			DEMO_DROP_ITEM_ID, 1)
		# mail B: the plain letter that STAYS -- the durable tbl_Mail +
		# tbl_Mail_attachments rows the acceptance queries after the run,
			# and the unread header the next boot's login pull replays.
		self.reqSendMail(self.name, f"letter-{self.name}", "letter stays in the box",
			DEMO_DROP_ITEM_ID, 1)
		self._mailDrillStep()

	def _mailDrillStep(self):
		"""Poll tick + async receipt advance: walk the staged legs,
		re-arm the timer while a leg is still in flight, honest GAVE UP
		after the tries run out."""
		if not getattr(self, "_mailDrillStarted", False) or self._mailDrillDone:
			return
		advanced = False
		stage = self._mailDrillStage
		if stage == "send" and self._mailSavedCount >= 2:
			self._mailDrillStage = "fetch"
			self.reqMailFetch()
			advanced = True
		elif stage == "fetch":
			# the drill claims ITS OWN mail, found by title: the two sends'
			# rows land in arbitrary id order (the recipient lookups come
			# back from the dbmgr thread pool in any order, so the letter can
			# carry the lower id). 2026-12-01 real-machine finding: picking
			# the first UNREAD row by id deleted the letter and left the
			# drill mail behind on 2 of 10 bots.
			drillTitle = f"drill-{self.name}"
			for dbid, _sender, title, state in getattr(self, "_mailRows", []):
				if state == mail.MAIL_STATE_UNREAD and title == drillTitle:
					self._mailDrillDbid = dbid
					self._mailDrillStage = "claim"
					msg = f"Avatar[{self.id}] MAIL DRILL target dbid={dbid}"
					INFO_MSG(msg)
					self.reqClaimMail(dbid)
					advanced = True
					break
			if not advanced and getattr(self, "_mailRows", None):
				# rows visible but all claimed: state-write lag, refetch
				self.reqMailFetch()
				advanced = True
		elif stage == "claim" and getattr(self, "_mailClaimedDbid", 0) == self._mailDrillDbid:
			self._mailDrillStage = "delete"
			self.reqDeleteMail(self._mailDrillDbid)
			advanced = True
		elif stage == "delete" and getattr(self, "_mailDeletedDbid", 0) == self._mailDrillDbid:
			self._mailDrillStage = "verify"
			self._mailRows = []
			self.reqMailFetch()
			advanced = True
		elif stage == "verify":
			rows = getattr(self, "_mailRows", [])
			if all(h[0] != self._mailDrillDbid for h in rows):
				self._mailDrillDone = True
				left = ", ".join(f"{h[0]}:{h[2]}" for h in rows)
				msg = (f"Avatar[{self.id}] MAIL DRILL DONE "
					   f"send/fetch/claim/delete/verify all landed "
					   f"(box left: {left or 'empty'})")
				INFO_MSG(msg)
				return
			# claim-state write may lag one tick: refetch
			self.reqMailFetch()
			advanced = True
		if advanced:
			return
		self._mailDrillTries += 1
		if self._mailDrillTries <= DRILL_MAIL_TRIES:
			self.addTimer(DRILL_MAIL_POLL_SECS, 0, TIMER_MAIL_DRILL)
			return
		self._mailDrillDone = True
		self._mailDrillGaveUp = True
		msg = f"Avatar[{self.id}] MAIL DRILL GAVE UP stage={self._mailDrillStage}"
		INFO_MSG(msg)

	def _mailDrillPoll(self):
		"""TIMER_MAIL_DRILL: one more staged tick."""
		self._mailDrillStep()

	# ------------------------------------------------------------------
	# Containers (DEMO-GAME-038, ContainerKeeper.def): three item-family
	# tiers hang off the container bar (containerBar dbids, Avatar.def).
	# The base gates the container side over the shared rules
	# (common/containers.py), the cell leg moves the stacks between the
	# live bag and the container row (the bag flags are CELL_PUBLIC,
	# 023 ruling: the base side has no descriptor), and every settlement
	# writeToDBs the row (shouldAutoLoad restores it at boot -- the
	# restart replay face).
	# ------------------------------------------------------------------

	def _findContainer(self, tier):
		"""Live scan for the tier's container row (the same shape the
		034 task roster uses: EntityAutoLoader-restored entities carry
		className + ownerDbid)."""
		entityName = containers.TIER_ENTITY.get(tier, "")
		if not entityName:
			return None
		for e in KBEngine.entities.values():
			if (getattr(e, "className", "") == entityName
					and e.ownerDbid == self.databaseID):
				return e
		return None

	def _ensureContainer(self, tier, callback):
		"""Resolve the tier's container row, creating it on first use:
		createEntityLocally -> writeToDB(onSaved, 1) registers the
		shouldAutoLoad row AND backfills databaseID in the callback (028
		ruling: dbid comes back with the write callback); the bar keeps
		the dbid so the next boot resolves the same row."""
		box = self._findContainer(tier)
		if box is not None:
			callback(box)
			return
		if tier not in containers.TIER_ENTITY:
			callback(None)
			return
		box = KBEngine.createEntityLocally(containers.TIER_ENTITY[tier], {
			"ownerDbid": self.databaseID,
			"capacity": containers.tier_capacity(tier),
			"contents": [],
		})
		if box is None:
			ERROR_MSG(f"Avatar[{self.id}]._ensureContainer: create failed tier={tier}")
			callback(None)
			return

		def onSaved(success, saved):
			if not success:
				ERROR_MSG(f"Avatar[{self.id}]._ensureContainer: writeToDB failed tier={tier}")
				callback(None)
				return
			self._syncContainerBar()
			msg = (f"Avatar[{self.id}] CONTAINER NEW tier={tier} "
				f"dbid={saved.databaseID} capacity={saved.capacity}")
			INFO_MSG(msg)
			if getattr(self, "_containerDrillStarted", False) and not self._containerDrillDone:
				self._containerNewCount += 1
			callback(saved)
		box.writeToDB(onSaved, 1)

	def _syncContainerBar(self):
		"""Rebuild the bar from the live container rows (the ownership
		resolution truth is the ownerDbid+className scan, not the bar).
		Rebuilt at every onSaved: the three near-simultaneous create
		callbacks cannot race a read-modify-write append (038 live
		finding: last-write-wins collapsed the bar to one element).
		Duplicate dbids are kept on purpose -- each tier table numbers
		its own rows, so ring/bag/space of one avatar can share a numeric
		dbid and the bar lists one entry per owned tier."""
		dbids = []
		for tier in containers.CONTAINER_TIERS:
			box = self._findContainer(tier)
			if box is not None and box.databaseID:
				dbids.append(box.databaseID)
		if list(self.containerBar) != dbids:
			self.containerBar = dbids

	def _containerDeny(self, op, tier, reason):
		"""One deny path: evidence line + client receipt + the drill's
		last-reason tracker."""
		self._containerLastDeny = (op, tier, reason)
		msg = (f"Avatar[{self.id}] CONTAINER DENY op={op} tier={tier} "
			f"reason={reason}")
		INFO_MSG(msg)
		if self.client is not None:
			self.client.onContainerResult(op, tier, 0, reason)

	def _containerSeed(self):
		"""Fund the drill's store legs once (idempotent): cell side adds
		the stacks to the real bag through the addItem channel. Retried
		from the store stages while the cell has not settled yet."""
		if getattr(self, "_containerSeeded", False):
			return True
		if getattr(self, "cell", None) is None:
			return False
		self._containerSeeded = True
		self.cell.containerSeedItems(DEMO_DROP_ITEM_ID, CONTAINER_DRILL_SEED_COUNT)
		return True

	def _containerSummary(self, box):
		"""Compact per-slot summary for the open push (and the drill
		evidence): "0:itemId x count" per slot."""
		return ", ".join(
			f"{i}:{s.get('itemId')} x{s.get('count')}"
			for i, s in enumerate(box.contents))

	def reqContainerList(self):
		"""Exposed. (ContainerKeeper.def) Summarize the bar: one receipt
		per owned tier container (missing tiers report none honestly)."""
		for tier in containers.CONTAINER_TIERS:
			box = self._findContainer(tier)
			if box is None:
				self._containerDeny(CONTAINER_OP_OPENED, tier, "no-container")
				continue
			msg = (f"Avatar[{self.id}] CONTAINER BAR tier={tier} "
				f"dbid={box.databaseID} slots={len(box.contents)}/{box.capacity} "
				f"[{self._containerSummary(box)}]")
			INFO_MSG(msg)
			if self.client is not None:
				self.client.onContainerOpened(
					tier, box.capacity, len(box.contents),
					self._containerSummary(box))

	def reqContainerOpen(self, tier):
		"""Exposed. (ContainerKeeper.def) Open a tier container: resolve
		(or lazily create) the row and push its contents summary."""
		self._ensureContainer(tier, lambda box: self._pushContainerOpen(tier, box))

	def _pushContainerOpen(self, tier, box):
		if box is None:
			self._containerDeny(CONTAINER_OP_OPENED, tier, "unknown-tier")
			return
		msg = (f"Avatar[{self.id}] CONTAINER OPEN tier={tier} "
			f"dbid={box.databaseID} capacity={box.capacity} "
			f"slots={len(box.contents)}/{box.capacity} "
			f"[{self._containerSummary(box)}]")
		INFO_MSG(msg)
		if (tier == "space" and getattr(self, "_containerDrillStarted", False)
				and not self._containerDrillDone
				and self._containerDrillStage == "replay"):
			# the drill's replay snapshot: slots seen BEFORE this
			# session's put (autoload restored them from the row)
			self._containerReplaySlots = len(box.contents)
		if self.client is not None:
			self.client.onContainerOpened(
				tier, box.capacity, len(box.contents),
				self._containerSummary(box))

	def reqContainerPut(self, tier, itemId, count):
		"""Exposed. (ContainerKeeper.def) Store bag stacks into a tier
		container. The base gates the container side first (can_store:
		unknown-tier / bad-item / bad-count / capacity-full), then the
		cell leg takes the stacks out of the live bag -- the gate runs
		BEFORE the bag touch so a container-side deny never has to give
		stacks back."""
		box = self._findContainer(tier)
		if box is None:
			self._containerDeny(CONTAINER_OP_STORED, tier, "no-container")
			return
		ok, reason = containers.can_store(tier, list(box.contents), itemId, count)
		if not ok:
			self._containerDeny(CONTAINER_OP_STORED, tier, reason)
			return
		if getattr(self, "cell", None) is None:
			self._containerDeny(CONTAINER_OP_STORED, tier, "no-cell")
			return
		self.cell.containerTakeFromBag(tier, itemId, count)

	def onBagItemsTaken(self, tier, itemId, count):
		"""(ContainerKeeper.def BaseMethods) Cell settlement after the bag
		take: count=0 marks the no-bag deny (nothing left the bag);
		otherwise merge into the row and writeToDB it."""
		if count <= 0:
			self._containerDeny(CONTAINER_OP_STORED, tier, "no-bag")
			return
		box = self._findContainer(tier)
		if box is None:
			self._containerDeny(CONTAINER_OP_STORED, tier, "no-container")
			return
		box.contents = containers.store_merge(
			tier, list(box.contents), itemId, count, KBEngine.genUUID64)

		def onSaved(success, saved):
			if not success:
				ERROR_MSG(f"Avatar[{self.id}].onBagItemsTaken: writeToDB failed tier={tier}")
				return
			msg = (f"Avatar[{self.id}] CONTAINER STORED tier={tier} "
				f"itemId={itemId} count={count} "
				f"slots={len(saved.contents)}/{saved.capacity} "
				f"dbid={saved.databaseID}")
			INFO_MSG(msg)
			if getattr(self, "_containerDrillStarted", False) and not self._containerDrillDone:
				self._containerStoredCount += 1
			if self.client is not None:
				self.client.onContainerResult(CONTAINER_OP_STORED, tier, 1, "")
		box.writeToDB(onSaved, 1)

	def reqContainerTake(self, tier, slot, count):
		"""Exposed. (ContainerKeeper.def) Take stacks back out of a tier
		container. The base gates the contents face (can_take), then the
		grant rides the real cell bag (Inventory.addItem, the monster-
		drop channel); onContainerItemsGranted removes the stack from
		the row afterwards."""
		box = self._findContainer(tier)
		if box is None:
			self._containerDeny(CONTAINER_OP_TAKEN, tier, "no-container")
			return
		ok, reason = containers.can_take(tier, list(box.contents), slot, count)
		if not ok:
			self._containerDeny(CONTAINER_OP_TAKEN, tier, reason)
			return
		if getattr(self, "cell", None) is None:
			self._containerDeny(CONTAINER_OP_TAKEN, tier, "no-cell")
			return
		stack = box.contents[slot]
		self.cell.containerGrantItems(tier, stack.get("itemId", 0), count)

	def onContainerItemsGranted(self, tier, itemId, count):
		"""(ContainerKeeper.def BaseMethods) Cell settlement after the bag
		grant: find the slot that covered the take, split it off the row,
		writeToDB it."""
		box = self._findContainer(tier)
		if box is None:
			self._containerDeny(CONTAINER_OP_TAKEN, tier, "no-container")
			return
		slot = next((i for i, s in enumerate(box.contents)
			if s.get("itemId") == itemId and s.get("count", 0) >= count), None)
		if slot is None:
			self._containerDeny(CONTAINER_OP_TAKEN, tier, "not-enough")
			return
		box.contents, removed = containers.take_split(box.contents, slot, count)

		def onSaved(success, saved):
			if not success:
				ERROR_MSG(f"Avatar[{self.id}].onContainerItemsGranted: writeToDB failed tier={tier}")
				return
			msg = (f"Avatar[{self.id}] CONTAINER TAKEN tier={tier} "
				f"itemId={itemId} count={removed} "
				f"slots={len(saved.contents)}/{saved.capacity} "
				f"dbid={saved.databaseID}")
			INFO_MSG(msg)
			if getattr(self, "_containerDrillStarted", False) and not self._containerDrillDone:
				self._containerTakenCount += 1
			if self.client is not None:
				self.client.onContainerResult(CONTAINER_OP_TAKEN, tier, 1, "")
		box.writeToDB(onSaved, 1)

	def reqContainerDrill(self):
		"""
		Exposed. (ContainerKeeper.def) Container acceptance drill (bots
		trigger, one-shot per session from the login-pull window, 037
		ruling): acquire all three tiers -> capacity cap difference
		anchor (a count over the ring total denies bad-count at the base
		gate while the same count passes the bag gate to the honest
		no-bag cell deny) -> store/take round trip on the ring -> open
		the space for the restart replay (the stack stored last session
		must be there before this session's put).
		A finished run stays closed; a GAVE UP run restarts on the next
		trigger.
		"""
		if getattr(self, "_containerDrillStarted", False):
			if not getattr(self, "_containerDrillDone", False):
				return  # still in flight
			if not getattr(self, "_containerDrillGaveUp", False):
				return  # completed run stays closed
			msg = f"Avatar[{self.id}] CONTAINER DRILL RETRY (after gave up)"
			INFO_MSG(msg)
		self._containerDrillStarted = True
		self._containerDrillDone = False
		self._containerDrillGaveUp = False
		self._containerDrillTries = 0
		self._containerDrillStage = "ensure"
		self._containerEnsured = 0
		self._containerEnsuredFired = False
		self._containerNewCount = 0
		self._containerStoredCount = 0
		self._containerTakenCount = 0
		self._containerLastDeny = None
		self._containerSeeded = False
		self._containerRingCapAnchored = False
		self._containerBagCapProbed = False
		self._containerReplaySlots = -1
		msg = f"Avatar[{self.id}] CONTAINER DRILL START self={self.name}"
		INFO_MSG(msg)
		self._containerDrillStep()

	def _containerDrillStep(self):
		"""Poll tick + async receipt advance: walk the staged legs,
		re-arm the timer while a leg is still in flight, honest GAVE UP
		after the tries run out."""
		if not getattr(self, "_containerDrillStarted", False) or self._containerDrillDone:
			return
		advanced = False
		stage = self._containerDrillStage
		if stage == "ensure" and not self._containerEnsuredFired:
			# fire each tier's ensure ONCE: first session creates the rows
			# (CONTAINER NEW receipts), later sessions resolve the
			# autoload-restored rows without one -- so the drill counts
			# resolve callbacks, not creations
			self._containerEnsuredFired = True

			def counted(box):
				if box is not None:
					self._containerEnsured += 1
			self._ensureContainer("ring", counted)
			self._ensureContainer("bag", counted)
			self._ensureContainer("space", counted)
			advanced = True
		elif stage == "ensure" and self._containerEnsured >= 3:
			# all three tiers resolved; the bar has their dbids
			self._containerDrillStage = "ringcap"
			msg = (f"Avatar[{self.id}] CONTAINER DRILL bar ready "
				f"dbids={list(self.containerBar)}")
			INFO_MSG(msg)
			# fund the store legs through the real bag channel (bots have
			# no kills on a fresh boot; the mail claim grants only one
			# stack and the space put alone asks for two)
			self._containerSeed()
			# capacity cap difference anchor, ring side: one count over
			# the ring total (4 slots x STACK_MAX) must die at the base
			# gate with bad-count -- before the bag is ever touched
			over = containers.tier_capacity("ring") * 99 + 1
			self.reqContainerPut("ring", DEMO_DROP_ITEM_ID, over)
			advanced = True
		elif stage == "ringcap" and not self._containerRingCapAnchored:
			# ring side of the cap anchor: the over-total put must die at
			# the base gate with bad-count (before the bag is ever touched)
			deny = self._containerLastDeny
			self._containerLastDeny = None
			if deny and deny[0] == CONTAINER_OP_STORED and deny[1] == "ring" \
					and deny[2] == "bad-count":
				self._containerRingCapAnchored = True
				msg = (f"Avatar[{self.id}] CONTAINER DRILL ring cap deny "
					f"anchored (bad-count over ring total)")
				INFO_MSG(msg)
				# the same count through the bag gate: it must pass the
				# base gate (bag total is 12 x STACK_MAX) and land the
				# honest no-bag cell deny -- proving the caps differ
				# without needing a rich bag
				over = containers.tier_capacity("ring") * 99 + 1
				self.reqContainerPut("bag", DEMO_DROP_ITEM_ID, over)
				advanced = True
			else:
				# probe still in flight or an unexpected deny (e.g.
				# no-cell while the avatar is still settling): re-probe
				over = containers.tier_capacity("ring") * 99 + 1
				self.reqContainerPut("ring", DEMO_DROP_ITEM_ID, over)
				advanced = True
		elif stage == "ringcap" and self._containerRingCapAnchored:
			# bag side of the cap anchor: the deny must come back with
			# tier=bag (the base gate PASSED the same count) and the
			# honest no-bag cell deny
			deny = self._containerLastDeny
			if deny and deny[0] == CONTAINER_OP_STORED and deny[1] == "bag":
				self._containerLastDeny = None
				self._containerBagCapProbed = True
				msg = (f"Avatar[{self.id}] CONTAINER DRILL bag cap probe "
					f"deny={deny[2]} (bag gate passed the base face)")
				INFO_MSG(msg)
				self._containerDrillStage = "replay"
				# the restart replay face: open the space BEFORE this
				# session's put -- the stack stored last session must
				# already be there (session one honestly replays empty)
				self.reqContainerOpen("space")
				advanced = True
			else:
				# the probe is still in flight (the cell leg has not
				# answered yet): re-arm the poll
				advanced = False
		elif stage == "replay" and self._containerReplaySlots >= 0:
			replayed = self._containerReplaySlots
			msg = (f"Avatar[{self.id}] CONTAINER DRILL space replay "
				f"slots={replayed} (rows from previous boots)"
				if replayed > 0 else
				f"Avatar[{self.id}] CONTAINER DRILL space replay "
				"slots=0 (first boot: nothing to replay yet)")
			INFO_MSG(msg)
			self._containerDrillStage = "space"
			self.reqContainerPut("space", DEMO_DROP_ITEM_ID, 2)
			advanced = True
		elif stage == "space" and self._containerStoredCount >= 1:
			self._containerStoredCount = 0
			self._containerDrillStage = "ringstore"
			self.reqContainerPut("ring", DEMO_DROP_ITEM_ID, 1)
			advanced = True
		elif stage == "space" and not self._containerSeeded:
			# the bar-ready seed found no cell yet: retry here and re-fire
			# the put (the first one died on the empty-bag deny)
			if self._containerSeed():
				self.reqContainerPut("space", DEMO_DROP_ITEM_ID, 2)
				advanced = True
		elif stage == "ringstore" and self._containerStoredCount >= 1:
			self._containerDrillStage = "ringtake"
			self.reqContainerTake("ring", 0, 1)
			advanced = True
		elif stage == "ringtake" and self._containerTakenCount >= 1:
			self._containerDrillStage = "verify"
			self.reqContainerOpen("ring")
			advanced = True
		elif stage == "verify":
			box = self._findContainer("ring")
			if box is not None and len(box.contents) == 0:
				space = self._findContainer("space")
				msg = (f"Avatar[{self.id}] CONTAINER DRILL DONE "
					f"ring cap={containers.tier_capacity('ring')} "
					f"bag cap={containers.tier_capacity('bag')} "
					f"space cap={containers.tier_capacity('space')} "
					f"ring empty after round trip "
					f"(space holds: "
					f"{self._containerSummary(space) if space else '?'})")
				INFO_MSG(msg)
				self._containerDrillDone = True
				return
			# the open push may lag one tick: reopen
			self.reqContainerOpen("ring")
			advanced = True
		# every tick re-arms while the drill is unfinished: an advancing
		# leg still needs the next tick to observe its receipt (the first
		# tick is the START call itself, so the arm must happen here too)
		self._containerDrillTries += 1
		if self._containerDrillTries <= CONTAINER_DRILL_TRIES:
			self.addTimer(CONTAINER_DRILL_POLL_SECS, 0, TIMER_CONTAINER_DRILL)
			return
		self._containerDrillDone = True
		self._containerDrillGaveUp = True
		msg = (f"Avatar[{self.id}] CONTAINER DRILL GAVE UP "
			f"stage={self._containerDrillStage} "
			f"lastDeny={self._containerLastDeny}")
		INFO_MSG(msg)

	def _containerDrillPoll(self):
		"""TIMER_CONTAINER_DRILL: one more staged tick."""
		self._containerDrillStep()

	def reqArenaEnter(self):
		"""
		Exposed. (ArenaGoer.def BaseMethods, DEMO-GAME-036 cross-server round)
		Gate (common/arena.can_enter) -> persist arenaState=PENDING ->
		destroy the base: the tbl_Avatar row stays (custody free) with the
		mailbox set; the arena service group's referee picks the row up and
		loads this avatar via createEntityFromDBID (the engine
		kbe_entitylog serverGroupID arbitration is the actual cross-server
		lock). The home account custodian reloads the avatar once the
		round lands RETURNED.
		"""
		if not arena.can_enter(self.level, self.arenaState):
			msg = (f"Avatar[{self.id}] reqArenaEnter DENY level={self.level} "
				   f"state={self.arenaState}")
			INFO_MSG(msg)
			return
		# The client entity would die together with this base entity at
		# destroy (and Account.onClientDeath would then destroy the
		# custodian account itself, killing the homecoming poll). Park
		# the client on the owner account instead: the login session
		# survives the custody transfer and the homecoming re-attaches it
		# (engine-native cross-server shape: the client rides its own
		# group's account while the avatar fights on the other group).
		acct = self._findOwnerAccount()
		if acct is not None and self.client is not None:
			self.giveClientTo(acct)
			msg = (f"Avatar[{self.id}] ARENA CLIENT PARKED -> Account[{acct.id}] "
				   f"(session survives the custody transfer)")
			INFO_MSG(msg)
		self.arenaState = arena.ARENA_STATE_PENDING
		msg = (f"Avatar[{self.id}] ARENA ENTER dbid={self.databaseID} "
			   f"-> state=PENDING, persist then destroy (custody released "
			   f"for the arena group)")
		INFO_MSG(msg)
		self.writeToDB(self._onArenaPersisted)

	def _onArenaCustodyPersisted(self, success, entityRef):
		"""
		writeToDB completion for the custody lock write (ArenaMgr persists
		the entrant ACTIVE with shouldAutoLoad=1): a shouldAutoLoad write
		carries writeEntityLog on the dbmgr side, so it (re-)registers the
		kbe_entitylog row under THIS group's uid -- that row is exactly
		the engine arbitration lock the home custodian's probe must hit.
		"""
		msg = (f"Avatar[{self.id}] ARENA CUSTODY LOCK persisted "
			   f"success={success} state={self.arenaState}")
		INFO_MSG(msg)

	def _findOwnerAccount(self):
		"""The Account proxy owning this avatar (roster dbid match)."""
		dbid = self.databaseID
		for e in KBEngine.entities.values():
			if (getattr(e, "className", "") == "Account"
					and not e.isDestroyed
					and any(entry.get("dbid") == dbid
							for entry in getattr(e, "avatars", []))):
				return e
		return None

	def _onArenaPersisted(self, success, entityRef):
		"""
		writeToDB completion (engine marshals (success, entity),
		baseapp/entity.cpp onWriteToDBCallback). Destroy only after the
		write lands so the mailbox row is guaranteed on disk before the
		custody frees.
		"""
		if not success:
			ERROR_MSG(f"Avatar[{self.id}] arena persist FAILED: staying alive")
			return
		msg = (f"Avatar[{self.id}] ARENA PERSISTED state={self.arenaState} "
			   f"-> destroy (offline; arena group may load the dbid)")
		INFO_MSG(msg)
		# The engine refuses a base destroy while the cell lives ("has
		# cell, please destroyCellEntity() first") -- drop the cell and
		# let onLoseCell finish the entity (client is already parked on
		# the account, so onLoseCell destroys unconditionally here).
		self._arenaDestroyPending = True
		if self.cell is not None:
			self.destroyCellEntity()
			return
		self.destroy()

	def onArenaKill(self):
		"""
		KBEngine method. (ArenaGoer.def BaseMethods; cell/Monster.py kill
		settlement calls killer.base.onArenaKill on every Avatar kill)
		While the entrant is custodied in the arena space this settles the
		round: wins+1 / RETURNED / persist / destroy; the home account
		custodian then reloads the avatar. Kills outside the arena round
		(state gate) are honest no-ops.
		"""
		if self.arenaState != arena.ARENA_STATE_ACTIVE:
			return
		if not getattr(self, "_arenaInArena", False):
			return
		self.arenaWins += 1
		self.arenaState = arena.ARENA_STATE_RETURNED
		self._arenaInArena = False
		mgr = self._findArenaMgr()
		if mgr is not None:
			mgr.entrantReturned(self.databaseID)
		msg = (f"Avatar[{self.id}] ARENA ROUND WON wins={self.arenaWins} "
			   f"-> RETURNED, persist then destroy (home custodian reloads)")
		INFO_MSG(msg)
		self.writeToDB(self._onArenaPersisted)

	def _findArenaMgr(self):
		"""Base entities of this baseapp process are enumerable; the
		referee is a singleton created by kbemain.onBaseAppReady."""
		for e in KBEngine.entities.values():
			if getattr(e, "className", "") == "ArenaMgr":
				return e
		return None

	def cellAddExperience(self, xp):
		"""
		KBEngine method. (Avatar.def BaseMethods, cell-side kill settlement callback)
		Accumulate experience and check level-up (the base holds experience/level, so
		cell death and destruction lose nothing); crossing a multiple of the
		levelUpStep config value (GameTables, config_tables/global.xlsx) raises the
		level by 1 and notifies the client via onLevelUp.
		DEMO-GAME-040: a doubled payout while the double-exp window is live
		marks the drill's exp anchor (the Monster settlement already
		multiplied the amount on the cell side).
		"""
		if getattr(self, "_activityDrillStarted", False) and not getattr(self, "_activityDrillDone", False):
			if xp > GAME_GLOBAL["xpPerKill"]:
				self._activityExpReceiptSeen = True
		self.experience += xp
		newLevel = self.experience // GAME_GLOBAL["levelUpStep"] + 1
		if newLevel != self.level:
			self.level = newLevel
			msg = "Avatar[%i] LEVEL UP -> %i (experience=%i)" % (self.id, newLevel, self.experience)
			INFO_MSG(msg)
			if self.client is not None:
				self.client.onLevelUp(newLevel)
			# DEMO-GAME-041: level-up climbs the level board (passive
			# submit; kill -> xp -> level-up -> board). Best-effort: the
			# drill does its own explicit submit, this hook keeps real
			# gameplay on the board without a client action.
			self.reqRankSubmit()
			# DEMO-GAME-036: single-shot cross-server arena drill, fired
			# base-side (no client dependency). The round tears the avatar
			# down -- custody moves to the arena group -- so it must fire
			# after the client notification and only from the gate.
			# Opt-in (KBE_DEMO_ARENA_DRILL=1, arena acceptance legs only):
			# the custody transfer DESTROYS the avatar, so a level-up on
			# any other leg silently killed every slow drill mid-flight
			# (2026-12-04 equip-drill leg finding).
			if (os.environ.get("KBE_DEMO_ARENA_DRILL") == "1"
					and arena.can_enter(self.level, self.arenaState)):
				self.reqArenaEnter()

	def onGetCell(self):
		"""
		KBEngine method.
		The cell part was created successfully.
		"""
		DEBUG_MSG("Avatar[%i].onGetCell" % self.id)
		# DEMO-GAME-040: a freshly created cell must learn the live
		# activity multipliers before its first kill settles.
		self._pushActivityMult()
		if getattr(self, "_mazeMatchId", 0) and getattr(self, "_mazeSpaceIndex", 0):
			self.cell.setupMazePlayer(self._mazeSpaceIndex)
		self._syncRideCellSpeed()
		self._restoreBountyAcceptance()
		self._restoreMercenary()
		self._restoreCaravanTasks()
		self._achievementEvent("realm", self.realm)
		self._achievementEvent("kills", getattr(self, "killCount", 0))
		self._achievementEvent("challenge", len(getattr(self, "challengeClears", []) or []))
		self._achievementEvent("title", len(getattr(self, "titleList", []) or []))
		self._achievementEvent("friends", len(getattr(self, "friendList", []) or []))
		self._achievementEvent("sect", 1 if getattr(self, "sectId", 0) else 0)
		challenge_space = int(getattr(self, "_challengeSpace", 0) or 0)
		if getattr(self, "_challengeMode", 0) and challenge_space:
			mgr = self._findChallengeMgr()
			if mgr is not None:
				mgr.onChallengeAvatarEntered(self.id, challenge_space)
		self._tryPendingChallengeRefund()
		self._tryPendingChallengeReward()

	def _tryPendingChallengeRefund(self):
		"""Retry a persisted challenge refund whenever the Avatar has a Cell."""
		receipt_id = int(getattr(self, "pendingChallengeRefundId", 0) or 0)
		amount = int(getattr(self, "pendingChallengeRefundGold", 0) or 0)
		if receipt_id <= 0 or amount <= 0 or self.cell is None:
			return
		if (getattr(self, "_challengeRefundRequiresWorld", 0)
				and getattr(self, "_pendingSpaceIndex", 0)):
			return
		self._challengeRefundCellReadyForPayout = 1
		if getattr(self, "_challengeRefundIntentSaved", 0) != receipt_id:
			if getattr(self, "_challengeRefundSaveInFlight", 0) == receipt_id:
				return
			self._challengeRefundSaveInFlight = receipt_id

			def onIntentSaved(success, _avatar):
				self._challengeRefundSaveInFlight = 0
				if success:
					self._challengeRefundIntentSaved = receipt_id
					self._tryPendingChallengeRefund()
				else:
					ERROR_MSG("CHALLENGE REFUND INTENT SAVE FAILED dbid=%i receipt=%i" % (
						self.databaseID, receipt_id))
					self._scheduleChallengeSettlementRetry()

			self.writeToDB(onIntentSaved, 1)
			return
		if getattr(self, "_challengeRefundInFlight", 0) == receipt_id:
			return
		self._challengeRefundInFlight = receipt_id
		self.cell.challengeRefund(receipt_id, amount)

	def _scheduleChallengeSettlementRetry(self):
		if getattr(self, "_challengeSettlementRetryTimer", None) is not None:
			return
		self._challengeSettlementRetryTimer = self.addTimer(
			5.0, 0, TIMER_CHALLENGE_SETTLEMENT_RETRY)

	def onChallengeRefundDone(self, receiptId, ok):
		"""Cell receipt acknowledgment for a persisted challenge refund."""
		receipt_id = int(receiptId)
		if receipt_id != int(getattr(self, "pendingChallengeRefundId", 0) or 0):
			return
		self._challengeRefundInFlight = 0
		self._challengeRefundCellReadyForPayout = 0
		if not ok:
			ERROR_MSG("CHALLENGE REFUND APPLY FAILED dbid=%i receipt=%i" % (
				self.databaseID, receipt_id))
			self._scheduleChallengeSettlementRetry()
			return
		self.pendingChallengeRefundId = 0
		self.pendingChallengeRefundGold = 0
		self._challengeRefundIntentSaved = 0
		self._challengeRefundRequiresWorld = 0
		self.writeToDB()
		INFO_MSG("CHALLENGE REFUND SETTLED dbid=%i receipt=%i" % (
			self.databaseID, receipt_id))

	def _tryPendingChallengeReward(self):
		"""Retry a persisted challenge reward whenever the Avatar has a Cell."""
		receipt_id = int(getattr(self, "pendingChallengeRewardId", 0) or 0)
		amount = int(getattr(self, "pendingChallengeRewardGold", 0) or 0)
		if receipt_id <= 0 or amount <= 0 or self.cell is None:
			return
		self._challengeRewardCellReadyForPayout = 1
		if getattr(self, "_challengeRewardIntentSaved", 0) != receipt_id:
			if getattr(self, "_challengeRewardSaveInFlight", 0) == receipt_id:
				return
			self._challengeRewardSaveInFlight = receipt_id

			def onIntentSaved(success, _avatar):
				self._challengeRewardSaveInFlight = 0
				if success:
					self._challengeRewardIntentSaved = receipt_id
					self._tryPendingChallengeReward()
				else:
					ERROR_MSG("CHALLENGE REWARD INTENT SAVE FAILED dbid=%i receipt=%i" % (
						self.databaseID, receipt_id))
					self._scheduleChallengeSettlementRetry()

			self.writeToDB(onIntentSaved, 1)
			return
		if getattr(self, "_challengeRewardInFlight", 0) == receipt_id:
			return
		self._challengeRewardInFlight = receipt_id
		self.cell.challengeRewardGrant(receipt_id, amount)

	def onChallengeRewardDone(self, receiptId, ok):
		"""Cell receipt acknowledgment for a persisted challenge reward."""
		receipt_id = int(receiptId)
		if receipt_id != int(getattr(self, "pendingChallengeRewardId", 0) or 0):
			return
		self._challengeRewardInFlight = 0
		if not ok:
			ERROR_MSG("CHALLENGE REWARD APPLY FAILED dbid=%i receipt=%i" % (
				self.databaseID, receipt_id))
			self._scheduleChallengeSettlementRetry()
			return
		self.pendingChallengeRewardId = 0
		self.pendingChallengeRewardGold = 0
		self._challengeRewardIntentSaved = 0
		self._challengeRewardCellReadyForPayout = 0
		self.writeToDB()
		INFO_MSG("CHALLENGE REWARD SETTLED dbid=%i receipt=%i" % (
			self.databaseID, receipt_id))

	def onLoseCell(self):
		"""
		KBEngine method.
		The cell part was lost: if the client is gone, destroy the entity itself
		(onClientDeath destroys only the cell, then finishes here). The
		arena persist path (DEMO-GAME-036) sets _arenaDestroyPending and
		ends here even with a client still attached (defensive; the
		client is normally parked on the account before this fires).
		"""
		DEBUG_MSG("Avatar[%i].onLoseCell" % self.id)
		# mail legs waiting on a cell receipt are stranded (see _mailOnCellLost)
		self._mailOnCellLost()
		if self.client is None or getattr(self, "_arenaDestroyPending", False):
			self.destroy()

	def onClientEnabled(self):
		"""
		KBEngine method.
		The client has been handed over to this entity (after Account.giveClientTo).
		"""
		INFO_MSG("Avatar[%i].onClientEnabled: client=%s" % (self.id, self.client))
		self._claimWorldBossReward()
		if getattr(self, "_worldBossRewardTimer", None) is None:
			self._worldBossRewardTimer = self.addTimer(5.0, 5.0, TIMER_WORLD_BOSS_REWARD)
		msg = "Avatar[%i].onClientEnabled: client handed over (giveClientTo done)" % self.id
		INFO_MSG(msg)
		# DEMO-GAME-050: old rows (and new characters) get a persistent
		# starter flying-sword roster exactly once. Never replace a non-empty
		# roster on reconnect.
		if not getattr(self, "rides", None):
			self.rides = ride_rules.starter_rides()
			self.writeToDB()
			INFO_MSG("Avatar[%i] RIDE ROSTER seeded count=%i" % (self.id, len(self.rides)))
		# DEMO-GAME-037 login pull: unread mail headers ride every
		# client handover (the mailbox is the database; the base is
		# the reader -- no live Mail entity is ever loaded).
		self.reqMailFetch()
		# DEMO-GAME-061: resend the durable live bounty board on login.
		for bounty in KBEngine.entities.values():
			if (getattr(bounty, "className", "") == "Bounty"
					and getattr(bounty, "status", 4) not in (4, 5)):
				bounty.pushTo(self)
		self._restoreBountyAcceptance()
		self._restoreMercenary()
		self._restoreCaravanTasks()
		self._achievementEvent("realm", self.realm)
		self._achievementEvent("kills", getattr(self, "killCount", 0))
		self._achievementEvent("challenge", len(getattr(self, "challengeClears", []) or []))
		self._achievementEvent("title", len(getattr(self, "titleList", []) or []))
		self._achievementEvent("friends", len(getattr(self, "friendList", []) or []))
		self._achievementEvent("sect", 1 if getattr(self, "sectId", 0) else 0)
		# DEMO-GAME-045 friend face: my login flips the online bit in every
		# loaded friend's roster and refreshes my own rows against live
		# client handles (a crashed boot leaves stale persisted bits).
		self._friendRosterRefreshOnLogin()
		self._friendOnlineBit(1)
		# DEMO-GAME-069 race drill: the capture client is the login loop
		# (its Account.onLoginOK is the only dispatched hook), so the
		# owner account keeps the drill row selectable through the
		# handover and the drill avatar's own handover is the enter
		# marker that drives the DONE leg.
		owner = getattr(self, "account", None)
		if owner is not None and getattr(owner, "className", "") == "Account":
			owner.kickRacePoll(final=True)

	def onRadarPush(self, x, z, attackerId):
		"""
		Cell method. (Avatar.def BaseMethods, cell radar push relay: the cell-side
		self.client depends on the witness chain and is always None on real bot runs,
		so when hit, the attacker's position is forwarded by this base face to the
		client's onMonsterNear; bots use it to path toward the enemy)
		"""
		msg = "Avatar[%i].onRadarPush attacker=%i client=%s" % (
			self.id, attackerId, "set" if self.client is not None else "NONE",
		)
		INFO_MSG(msg)
		if self.client is not None:
			self.client.onMonsterNear(x, z, attackerId)
		# DEMO-GAME-036: an arena entrant has no client here (it stayed on
		# the home group), so the base drives the boss fight itself: walk
		# toward the boss and swing -- reqAttack re-checks range and
		# cooldown, out-of-range swings are honest no-ops, the next radar
		# sweep retries closer.
		if self.arenaState == arena.ARENA_STATE_ACTIVE and getattr(self, "_arenaInArena", False):
			if self.cell is not None:
				# reqGoto is zero-arg: reqRadarPing just stamped aiTargetId,
				# the cell walks toward it server-authoritatively.
				self.cell.reqGoto()
				self.cell.reqAttack(attackerId)

	def onClientDeath(self):
		"""
		KBEngine method.
		Client disconnected: while the character still holds a cell, destroy the cell
		first (the engine requires no cell before destroy, otherwise
		"has cell, please destroyCellEntity() first"), then destroy the entity itself
		in onLoseCell.
		"""
		# Disconnection must not strand the other participant in an invite
		# or offer phase. A confirmed in-flight settlement owns its outcome.
		trade = self._activeTrade(getattr(self, "tradeId", 0))
		if trade is not None:
			trade.onTradeCancel(self.databaseID)
		# DEMO-GAME-045 friend face: my logout clears the online bit in
		# every loaded friend's roster copy of me.
		self._friendOnlineBit(0)
		if self.cell is not None:
			self.destroyCellEntity()
			return
		self.destroy()

	def reqCastSkill(self, skillId):
		"""
		Exposed. (Combat.def, DEMO-GAME-039) The learned gate lives here
		(skillSlots is a BASE property); the mana/cooldown gates live on
		the cell face where the mana property lives (castSkill).
		"""
		ok, reason = skills.can_cast_base(self.skillSlots, skillId)
		if not ok:
			msg = (f"Avatar[{self.id}] SKILL DENY skill={skillId} "
				f"reason={reason}")
			INFO_MSG(msg)
			return
		if getattr(self, "cell", None) is None:
			msg = f"Avatar[{self.id}] SKILL DENY skill={skillId} reason=no-cell"
			INFO_MSG(msg)
			return
		self.cell.castSkill(skillId)

	def reqLearnSkill(self, skillId):
		"""
		Exposed. (Combat.def, DEMO-GAME-039) Learn gate = in table / not
		yet learned / slot room (pure can_learn); one skill occupies one
		skillSlots entry (persisted via writeToDB -- the SKILL_SLOT
		serializer streams each entry as len + uint32 items). The passive
		grants its effect at learn time on the cell face.
		"""
		ok, reason = skills.can_learn(self.skillSlots, skillId)
		if not ok:
			msg = (f"Avatar[{self.id}] SKILL LEARN DENY skill={skillId} "
				f"reason={reason}")
			INFO_MSG(msg)
			return
		skill = skills.get_skill(skillId)
		updated = list(self.skillSlots) + [skills.slot_of(skillId)]
		self.skillSlots = updated

		def onSaved(success, saved):
			if not success:
				ERROR_MSG(f"Avatar[{self.id}].reqLearnSkill: writeToDB failed skill={skillId}")
				self.skillSlots = list(self.skillSlots)[:-1]
				return
			msg = (f"Avatar[{self.id}] SKILL LEARN skill={skillId} "
				f"name={skill['name']} slots={len(saved.skillSlots)}")
			INFO_MSG(msg)
			if getattr(self, "_skillDrillStarted", False) and not self._skillDrillDone:
				self._skillLearnCount += 1
		self.writeToDB(onSaved)
		if not skill["active"] and getattr(self, "cell", None) is not None:
			self.cell.applyPassiveSkill(skillId)

	def onSkillEvent(self, kind, skillId, payload):
		"""(Combat.def BaseMethods) Cell settlement relay for casts
		(DEMO-GAME-039): hit / aoe / buff / deny / mana receipts drive
		the acceptance drill counters."""
		if not getattr(self, "_skillDrillStarted", False) or self._skillDrillDone:
			return
		if kind == skills.SKILL_EV_HIT or kind == skills.SKILL_EV_AOE:
			self._skillHitSeen = True
		elif kind == skills.SKILL_EV_BUFF:
			self._skillBuffSeen = True
		elif kind == skills.SKILL_EV_MANA:
			self._skillManaCount += 1
		elif kind == skills.SKILL_EV_DENY:
			if payload > 0:
				self._skillCooldownSeen = True
			else:
				self._skillLastDeny = f"skill={skillId} payload={payload}"

	def reqSkillDrill(self):
		"""Exposed. (Combat.def) Skill acceptance drill (bots trigger,
		one-shot per session from the login-pull window, 037 ruling):
		learn flame lance -> cast it at a closing monster (hit + mana
		deduction anchors) -> immediate recast (cooldown interception
		anchor) -> learn stone guard -> cast it (buff anchor).
		A finished run stays closed; a GAVE UP run restarts on the next
		trigger."""
		if getattr(self, "_skillDrillStarted", False):
			if not getattr(self, "_skillDrillDone", False):
				return  # still in flight
			if not getattr(self, "_skillDrillGaveUp", False):
				return  # completed run stays closed
			msg = f"Avatar[{self.id}] SKILL DRILL RETRY (after gave up)"
			INFO_MSG(msg)
		self._skillDrillStarted = True
		self._skillDrillDone = False
		self._skillDrillGaveUp = False
		self._skillDrillTries = 0
		self._skillDrillStage = "learn1"
		self._skillLearnCount = 0
		self._skillHitSeen = False
		self._skillCooldownSeen = False
		self._skillManaCount = 0
		self._skillBuffSeen = False
		self._skillLastDeny = None
		# Restore forensics (DEMO-GAME-039 reboot leg): the length plus the
		# element shape of skillSlots at drill start -- empty means the
		# login read did not repopulate the array from its child table.
		shapes = [type(s).__name__ for s in self.skillSlots]
		msg = (f"Avatar[{self.id}] SKILL DRILL START self={self.name} "
			f"slots={len(self.skillSlots)} shapes={shapes}")
		INFO_MSG(msg)
		# The first tick is the START call itself (038 drill tail rule).
		self._skillDrillStep()

	def _skillDrillStep(self):
		"""Stage machine for the skill drill (see reqSkillDrill); every
		tick re-arms while unfinished -- an advancing leg still needs the
		next tick to observe its receipt (038 ruling)."""
		if not getattr(self, "_skillDrillStarted", False) or self._skillDrillDone:
			return
		stage = self._skillDrillStage
		if stage == "learn1":
			# the slot face is the truth: a reboot restores skillSlots and
			# the leg advances without a fresh LEARN receipt (the replay
			# DONE is itself the persistence anchor)
			if self._skillLearnCount >= 1 or skills.is_learned(self.skillSlots, 1):
				self._skillDrillStage = "cast1"
			else:
				self.reqLearnSkill(1)
		elif stage == "cast1":
			if self._skillHitSeen:
				self._skillDrillStage = "recast"
			else:
				self.reqCastSkill(1)
		elif stage == "recast":
			if self._skillCooldownSeen:
				self._skillDrillStage = "learn3"
			else:
				# flame lance cooldown is 8 s and the poll beats at 1.5 s,
				# so this recast lands inside the interception window (a
				# cast that slips past it just restarts the 8 s clock and
				# the next beat denies).
				self.reqCastSkill(1)
		elif stage == "learn3":
			if self._skillLearnCount >= 2 or skills.is_learned(self.skillSlots, 3):
				self._skillDrillStage = "cast3"
			else:
				self.reqLearnSkill(3)
		elif stage == "cast3":
			if self._skillBuffSeen:
				self._skillDrillDone = True
				msg = (f"Avatar[{self.id}] SKILL DRILL DONE "
					f"hit={int(self._skillHitSeen)} "
					f"cooldown={int(self._skillCooldownSeen)} "
					f"mana={self._skillManaCount} "
					f"buff={int(self._skillBuffSeen)} "
					f"slots={len(self.skillSlots)}")
				INFO_MSG(msg)
				return
			self.reqCastSkill(3)
		# Re-arm while unfinished (038 drill tail rule: the START call is
		# the first tick, so the arm must happen here too).
		self._skillDrillTries += 1
		if self._skillDrillTries <= SKILL_DRILL_TRIES:
			self.addTimer(SKILL_DRILL_POLL_SECS, 0, TIMER_SKILL_DRILL)
			return
		self._skillDrillGaveUp = True
		msg = (f"Avatar[{self.id}] SKILL DRILL GAVE UP stage={stage} "
			f"tries={self._skillDrillTries} lastDeny={self._skillLastDeny}")
		INFO_MSG(msg)

	# ---- Activity system (DEMO-GAME-040) ----

	def _findActivity(self, activity_id):
		for e in KBEngine.entities.values():
			if getattr(e, "className", "") == "Activity" and e.activityId == activity_id:
				return e
		return None

	def _pushActivityMult(self):
		"""Send the live multipliers to the cell avatar (the Monster
		death settlement reads them there); the relay is idempotent."""
		cell = getattr(self, "cell", None)
		if cell is None:
			return
		drop_entity = self._findActivity(activities.ACT_DOUBLE_DROP)
		exp_entity = self._findActivity(activities.ACT_DOUBLE_EXP)
		now = time.time()
		drop_mult = activities.multiplier(
			activities.ACT_DOUBLE_DROP,
			drop_entity.state if drop_entity else activities.ACT_STATE_OFF,
			drop_entity.startAt if drop_entity else 0,
			drop_entity.endAt if drop_entity else 0, now) if drop_entity else 1
		exp_mult = activities.multiplier(
			activities.ACT_DOUBLE_EXP,
			exp_entity.state if exp_entity else activities.ACT_STATE_OFF,
			exp_entity.startAt if exp_entity else 0,
			exp_entity.endAt if exp_entity else 0, now) if exp_entity else 1
		cell.activityMultChanged(drop_mult, exp_mult)

	def onActivityDrop(self, drop_mult, drop_count):
		"""KBEngine method.(ActivityGoer.def BaseMethods) Cell kill receipt;
		drives the acceptance drill's doubled-drop anchor."""
		if not getattr(self, "_activityDrillStarted", False) or self._activityDrillDone:
			return
		msg = (f"Avatar[{self.id}] ACTIVITY DROP RECEIPT mult={drop_mult} "
		       f"count={drop_count}")
		INFO_MSG(msg)
		if drop_mult > 1:
			self._activityDoubleDropSeen = True
		else:
			self._activityBaselineDropSeen = True

	def reqActivitySet(self, activity_id, on):
		"""Exposed ops face: route to the resident row, then push the new
		live multipliers to this avatar's cell self."""
		row = self._findActivity(activity_id)
		if row is None:
			INFO_MSG(f"Avatar[{self.id}] ACTIVITY SET DENY id={activity_id} reason=no-row")
			return
		row.setWindow(bool(on))
		self._pushActivityMult()

	def reqActivityJoin(self, activity_id):
		"""Exposed participant hook: record this avatar in the ledger."""
		row = self._findActivity(activity_id)
		if row is None:
			return
		row.join(self.databaseID, self.name)

	def reqActivityDrill(self):
		"""Exposed acceptance drill (bots trigger, one-shot per session from
		the login-pull window, same shape as the 037/038/039 drills):
		open the double-drop window -> kill a monster (doubled drop) ->
		close it -> baseline kill -> open double exp -> kill -> close ->
		baseline kill. Every leg is asserted through receipts, not timers."""
		if getattr(self, "_activityDrillStarted", False):
			if not getattr(self, "_activityDrillDone", False):
				return  # still in flight
			if not getattr(self, "_activityDrillGaveUp", False):
				return  # completed run stays closed
			msg = f"Avatar[{self.id}] ACTIVITY DRILL RETRY (after gave up)"
			INFO_MSG(msg)
		self._activityDrillStarted = True
		self._activityDrillDone = False
		self._activityDrillGaveUp = False
		self._activityDrillTries = 0
		self._activityDrillStage = activities.STAGE_DROP_ON
		self._activityDoubleDropSeen = False
		self._activityBaselineDropSeen = False
		self._activityExpReceiptSeen = False
		self._activityLastDeny = None
		msg = f"Avatar[{self.id}] ACTIVITY DRILL START self={self.name}"
		INFO_MSG(msg)
		# The first tick is the START call itself (038 drill tail rule).
		self._activityDrillStep()

	def _activityDrillStep(self):
		"""Stage machine for the activity drill (see reqActivityDrill);
		every tick re-arms while unfinished (038 ruling: an advancing leg
		needs the next tick to observe its receipt)."""
		if not getattr(self, "_activityDrillStarted", False) or self._activityDrillDone:
			return
		stage = self._activityDrillStage
		if stage == activities.STAGE_DROP_ON:
			if self._activityDoubleDropSeen:
				self._activityDrillStage = activities.STAGE_DROP_OFF
			else:
				self.reqActivitySet(activities.ACT_DOUBLE_DROP, 1)
				self.reqActivityJoin(activities.ACT_DOUBLE_DROP)
		elif stage == activities.STAGE_DROP_OFF:
			self.reqActivitySet(activities.ACT_DOUBLE_DROP, 0)
			self._activityDrillStage = activities.STAGE_DROP_BASELINE
		elif stage == activities.STAGE_DROP_BASELINE:
			if self._activityBaselineDropSeen:
				self._activityDrillStage = activities.STAGE_EXP_ON
		elif stage == activities.STAGE_EXP_ON:
			if self._activityExpReceiptSeen:
				self._activityDrillStage = activities.STAGE_EXP_OFF
			else:
				self.reqActivitySet(activities.ACT_DOUBLE_EXP, 1)
				self.reqActivityJoin(activities.ACT_DOUBLE_EXP)
		elif stage == activities.STAGE_EXP_OFF:
			self.reqActivitySet(activities.ACT_DOUBLE_EXP, 0)
			self._activityDrillStage = activities.STAGE_EXP_BASELINE
		elif stage == activities.STAGE_EXP_BASELINE:
			self._activityDrillDone = True
			msg = (f"Avatar[{self.id}] ACTIVITY DRILL DONE "
			       f"double_drop={int(self._activityDoubleDropSeen)} "
			       f"baseline={int(self._activityBaselineDropSeen)} "
			       f"exp_on={int(self._activityExpReceiptSeen)}")
			INFO_MSG(msg)
			return
		# Re-arm while unfinished (038 drill tail rule).
		self._activityDrillTries += 1
		if self._activityDrillTries <= ACTIVITY_DRILL_TRIES:
			self.addTimer(ACTIVITY_DRILL_POLL_SECS, 0, TIMER_ACTIVITY_DRILL)
			return
		self._activityDrillGaveUp = True
		msg = (f"Avatar[{self.id}] ACTIVITY DRILL GAVE UP stage={stage} "
		       f"tries={self._activityDrillTries}")
		INFO_MSG(msg)

	# ------------------------------------------------------------------
	# Ranking face (DEMO-GAME-041, RankGoer.def): the avatar is the only
	# face that knows who is asking (exposed methods on the RankMgr
	# singleton carry no caller identity, the 040 lesson), so every
	# service call starts here and the replies come back through the
	# non-exposed onRank*Data / onRankDrillReceipt relays.

	def _findRankMgr(self):
		"""First resident RankMgr on this baseapp (None when the home
		group has not created one or redis is not provisioned)."""
		for e in KBEngine.entities.values():
			if getattr(e, "className", "") == "RankMgr":
				return e
		return None

	def reqRankSubmit(self):
		"""Exposed: place this avatar on both boards from its live
		state (level board: level+experience; power board:
		realm+level+bodyLevel)."""
		mgr = self._findRankMgr()
		if mgr is None:
			INFO_MSG(f"Avatar[{self.id}] RANK SUBMIT DENY reason=no-rankmgr")
			return
		mgr.rankSubmit(self.id, self.databaseID, self.name,
		               self.level, self.experience, self.realm, self.bodyLevel)
		INFO_MSG(f"Avatar[{self.id}] RANK SUBMIT dbid={self.databaseID} "
		         f"level={self.level} exp={self.experience} realm={self.realm}")

	def reqRankQuery(self, board_id):
		"""Exposed top-n query (board selector 1=level 2=power)."""
		mgr = self._findRankMgr()
		if mgr is None:
			INFO_MSG(f"Avatar[{self.id}] RANK QUERY DENY reason=no-rankmgr")
			return
		mgr.rankTop(self.id, board_id)

	def reqRankSelf(self, board_id):
		"""Exposed self-rank query (0 comes back when not on board)."""
		mgr = self._findRankMgr()
		if mgr is None:
			INFO_MSG(f"Avatar[{self.id}] RANK SELF DENY reason=no-rankmgr")
			return
		mgr.rankSelf(self.id, board_id, self.databaseID)

	def reqRankDrill(self):
		"""Exposed acceptance drill (bots trigger, one-shot per session
		from the login-pull window, same shape as the 040 activity
		drill): submit -> top -> self on both boards, asserted inside
		rankings.drill_check against the real redis boards."""
		if getattr(self, "_rankDrillStarted", False):
			return  # synchronous drill: one pass, no re-arm needed
		self._rankDrillStarted = True
		mgr = self._findRankMgr()
		if mgr is None:
			INFO_MSG(f"Avatar[{self.id}] RANK DRILL DENY reason=no-rankmgr")
			self._rankDrillDone = True
			return
		msg = f"Avatar[{self.id}] RANK DRILL START self={self.name} redisOk={mgr.redisOk}"
		INFO_MSG(msg)
		mgr.rankDrill(self.id, self.databaseID, self.name,
		              self.level, self.experience, self.realm, self.bodyLevel)
		# The query faces ride the same window: the top rows and the
		# self rank push the client face (bots log the onRankBoard /
		# onRankSelf receipts, the rank-display leg of the ticket).
		mgr.rankTop(self.id, rankings.BOARD_ID_LEVEL)
		mgr.rankSelf(self.id, rankings.BOARD_ID_LEVEL, self.databaseID)

	def onRankBoardData(self, board_id, total_rows, rows):
		"""RankMgr -> avatar relay: top rows; pushes the client face
		(bots log it as board evidence)."""
		board = rankings.board_name(board_id)
		msg = (f"Avatar[{self.id}] RANK BOARD board={board} total={total_rows} "
		       f"rows=[{rows}]")
		INFO_MSG(msg)
		if self.client is not None:
			self.client.onRankBoard(board_id, total_rows, rows)

	def onRankSelfData(self, board_id, rank, total_rows, score):
		"""RankMgr -> avatar relay: self rank; pushes the client face."""
		board = rankings.board_name(board_id)
		msg = (f"Avatar[{self.id}] RANK SELF board={board} rank={rank} "
		       f"total={total_rows} score={score}")
		INFO_MSG(msg)
		if self.client is not None:
			self.client.onRankSelf(board_id, rank, total_rows, score)

	def onRankDrillReceipt(self, seq, ok, line):
		"""RankMgr -> avatar relay: one drill receipt line per call; the
		final line (seq=0) carries the verdict. INFO_MSG mirrors into
		$KBE_DEMO_EVIDENCE, so every assertion lands in the drill log."""
		tag = "RANK DRILL RECEIPT" if seq else "RANK DRILL"
		INFO_MSG(f"Avatar[{self.id}] {tag} {line}")
		if seq == 0:
			self._rankDrillDone = True
			INFO_MSG(f"Avatar[{self.id}] RANK DRILL DONE ok={ok}")

	def reqDepotDeposit(self, itemId, count):
		"""
		Exposed. (DEMO-GAME-060 deposit equipment into storage; bag spend
		rides the cell channel, DEMO-GAME-073 -- the bag component flags
		are CELL_PUBLIC, so the baseapp has no bag descriptor and the
		deduct happens on the cell side). All-or-nothing: the cell leg
		takes the whole stack or denies; the Item entity (the fourth
		base-only entity form) + tbl_Item row materialize in
		onEquipCostDone, with the dbid backfilled in the writeToDB
		callback.
		"""
		if count <= 0:
			DEBUG_MSG("Avatar[%i].reqDepotDeposit: bad count=%i" % (self.id, count))
			return
		if self.cell is None:
			DEBUG_MSG("Avatar[%i].reqDepotDeposit: no cell (not in space)" % self.id)
			return
		self._pendingDepositRequest = (itemId, count)
		self.cell.equipSpendCost(EQUIP_TAG_DEPOSIT, 0, itemId, count)

	def reqDepotWithdraw(self, itemDbid):
		"""
		Exposed. (DEMO-GAME-060 withdraw equipment from storage).
		Roster entry -> find the local Item entity (linear scan, fine at
		demo scale) -> the stack lands back in the bag through the cell
		grant channel (all-or-nothing: bag room is simulated on the cell
		first, DEMO-GAME-073); deleteFromDB + destroy and the roster drop
		settle in onEquipCostDone.
		"""
		idx = next((i for i, slot in enumerate(self.equipDepot)
			if slot.get("dbid") == itemDbid), None)
		if idx is None:
			DEBUG_MSG("Avatar[%i].reqDepotWithdraw: dbid=%i not in depot" % (self.id, itemDbid))
			return
		item = self._findOwnedItem(itemDbid, "Item")
		if item is None:
			DEBUG_MSG("Avatar[%i].reqDepotWithdraw: Item entity dbid=%i not local" % (self.id, itemDbid))
			return
		if self.cell is None:
			DEBUG_MSG("Avatar[%i].reqDepotWithdraw: no cell (not in space)" % self.id)
			return
		self._pendingWithdrawDbid = itemDbid
		self.cell.equipGrantCost(EQUIP_TAG_WITHDRAW, 0, item.itemId, item.count)

	def _findOwnedEquip(self, equipDbid):
		"""Find the locally owned equipment entity (linear scan, fine at demo scale; same
		approach as reqDepotWithdraw)."""
		return next((e for e in KBEngine.entities.values()
			if getattr(e, "databaseID", 0) == equipDbid
			and getattr(e, "ownerDbid", 0) == self.databaseID
			and getattr(e, "className", "") == "Equipment"), None)

	def _recomputeAttrs(self, why):
		"""
		attrs synthesis (DEMO-GAME-015/048): base catalog bonus + strengthen level +
		gem sums; recompute locally by walking the equipped-slot entities; the
		live-machine anchor measures the before/after delta (015 anchor = change from
		unequipped to equipped). DEMO-GAME-055 adds the cultivation path face:
		flat trait + flesh-tempering stage (body path doubles tempering).
		"""
		before = dict(self.attrs)
		total = cultivation.empty_bonus()
		for slot in self.equipSlots:
			equip = self._findOwnedEquip(slot.get("dbid", 0))
			if equip is None:
				continue
			total = cultivation.add_bonus(total, cultivation.synthesize_bonus(
				equip.bonus, equip.strengthen, equip.gems))
		total = cultivation.add_bonus(total, cultivation.path_attr_bonus(
			self.path, self.bodyLevel))
		self.attrs = total
		msg = "Avatar[%i] ATTRS SYNTH (%s) maxHp %i->%i attack %i->%i defense %i->%i qi %i->%i" % (
			self.id, why,
			before.get("maxHp", 0), total["maxHp"], before.get("attack", 0), total["attack"],
			before.get("defense", 0), total["defense"], before.get("qi", 0), total["qi"],
		)
		INFO_MSG(msg)

	def reqForgeEquip(self, itemId, slot):
		"""
		Exposed. (DEMO-GAME-015 forge: catalog table -> Equipment entity -> equipment
		storage roster). itemId comes from cultivation.EQUIP_CATALOG; the write
		callback backfills the dbid into the roster (same timing ruling as
		reqDepotDeposit).
		"""
		entry = cultivation.EQUIP_CATALOG.get(itemId)
		if entry is None or entry["slot"] != slot:
			DEBUG_MSG("Avatar[%i].reqForgeEquip: unknown itemId=%i slot=%s" % (self.id, itemId, slot))
			return
		def onSaved(success, equip):
			if not success or equip is None:
				ERROR_MSG("Avatar[%i].reqForgeEquip: writeToDB failed itemId=%i" % (self.id, itemId))
				return
			self.equipDepot.append({"dbid": equip.databaseID, "strengthen": 0})
			msg = "Avatar[%i] FORGE Equipment dbid=%i itemId=%i slot=%s -> depot=%i" % (
				self.id, equip.databaseID, itemId, slot, len(self.equipDepot))
			INFO_MSG(msg)
		equip = KBEngine.createEntityLocally("Equipment", {
			"itemId": itemId,
			"itemType": 2,
			"count": 1,
			"ownerDbid": self.databaseID,
			"slot": slot,
			"realmReq": entry["realmReq"],
			"bonus": dict(entry["bonus"]),
		})
		if equip is None:
			ERROR_MSG("Avatar[%i].reqForgeEquip: create Equipment failed" % self.id)
			return
		equip.writeToDB(onSaved)

	def reqEquipWear(self, equipDbid, slot):
		"""
		Exposed. (DEMO-GAME-015 wear: roster -> equipped slot, slot plus the realm gate
		can_equip).
		"""
		idx = next((i for i, s0 in enumerate(self.equipDepot)
			if s0.get("dbid") == equipDbid), None)
		if idx is None:
			DEBUG_MSG("Avatar[%i].reqEquipWear: dbid=%i not in depot" % (self.id, equipDbid))
			return
		equip = self._findOwnedEquip(equipDbid)
		if equip is None:
			DEBUG_MSG("Avatar[%i].reqEquipWear: entity dbid=%i not local" % (self.id, equipDbid))
			return
		ok, reason = cultivation.can_equip(slot, equip.slot, self.realm, equip.realmReq)
		if not ok:
			DEBUG_MSG("Avatar[%i].reqEquipWear: refused (%s)" % (self.id, reason))
			return
		# Same-slot replacement: the old piece goes back to the storage roster.
		cur = next((s0 for s0 in self.equipSlots
			if self._findOwnedEquip(s0.get("dbid", 0)) is not None
			and self._findOwnedEquip(s0.get("dbid", 0)).slot == slot), None)
		if cur is not None:
			self.equipSlots = [s0 for s0 in self.equipSlots if s0 is not cur]
			self.equipDepot.append(cur)
		self.equipDepot = [s0 for i, s0 in enumerate(self.equipDepot) if i != idx]
		self.equipSlots.append({"dbid": equipDbid, "strengthen": equip.strengthen})
		self._recomputeAttrs("wear %s dbid=%i" % (slot, equipDbid))

	def _slotOf(self, slotEntry):
		equip = self._findOwnedEquip(slotEntry.get("dbid", 0))
		return equip.slot if equip is not None else ""

	def reqEquipUnwear(self, slot):
		"""
		Exposed. (DEMO-GAME-015 unwear: equipped slot -> roster).
		"""
		target = None
		for s0 in self.equipSlots:
			equip = self._findOwnedEquip(s0.get("dbid", 0))
			if equip is not None and equip.slot == slot:
				target = s0
				break
		if target is None:
			DEBUG_MSG("Avatar[%i].reqEquipUnwear: nothing in slot=%s" % (self.id, slot))
			return
		self.equipSlots = [s0 for s0 in self.equipSlots if s0 is not target]
		self.equipDepot.append(target)
		self._recomputeAttrs("unwear %s" % slot)

	def reqSocketGem(self, equipDbid, gemItemId):
		"""
		Exposed. (DEMO-GAME-048 socket a gem: deduct one gem from the bag
		-> equipment gem socket). The catalog/cap/entity guards run on the
		base first, then the gem leaves the bag through the cell channel
		(DEMO-GAME-073, all-or-nothing); the socket itself + the tbl_ row
		settle in onEquipCostDone.
		"""
		entry = cultivation.GEM_CATALOG.get(gemItemId)
		if entry is None:
			DEBUG_MSG("Avatar[%i].reqSocketGem: unknown gem itemId=%i" % (self.id, gemItemId))
			return
		equip = self._findOwnedEquip(equipDbid)
		if equip is None:
			DEBUG_MSG("Avatar[%i].reqSocketGem: equipment dbid=%i not local" % (self.id, equipDbid))
			return
		if len(equip.gems) >= cultivation.GEM_SLOTS:
			DEBUG_MSG("Avatar[%i].reqSocketGem: slots full on dbid=%i (%i)" % (
				self.id, equipDbid, cultivation.GEM_SLOTS))
			return
		if self.cell is None:
			DEBUG_MSG("Avatar[%i].reqSocketGem: no cell (not in space)" % self.id)
			return
		self._pendingSocketEquipDbid = equipDbid
		self._pendingSocketGemInfo = {
			"gemId": gemItemId,
			"level": entry["level"],
			"attrType": entry["attrType"],
			"attrValue": entry["attrValue"],
		}
		self.cell.equipSpendCost(EQUIP_TAG_SOCKET, 0, gemItemId, 1)

	def reqUnsocketGem(self, equipDbid, gemIndex):
		"""
		Exposed. (DEMO-GAME-048 unsocket a gem: the gem dissolves at demo
		scale; the tbl_ row is rewritten so the removal survives restart).
		"""
		equip = self._findOwnedEquip(equipDbid)
		if equip is None:
			DEBUG_MSG("Avatar[%i].reqUnsocketGem: equipment dbid=%i not local" % (self.id, equipDbid))
			return
		equip.onUnsocketGem(gemIndex)
		equip.writeToDB()
		self._recomputeAttrs("unsocket gem idx=%i" % gemIndex)

	def onEquipCostDone(self, tag, ok):
		"""
		KBEngine method. (Equip.def BaseMethods, DEMO-GAME-073 settlement)
		The cell bag channel answered: ok = all-or-nothing outcome. Each
		tag carries its own continuation; ops are player-paced and the
		drills run one family at a time, so the single pending slot per
		flow is the demo-scale contract.
		"""
		if tag == EQUIP_TAG_DEPOSIT:
			self._settleDeposit(ok)
		elif tag == EQUIP_TAG_WITHDRAW:
			self._settleWithdraw(ok)
		elif tag == EQUIP_TAG_SOCKET:
			self._settleSocket(ok)
		elif tag == EQUIP_TAG_STRENGTHEN:
			self._settleStrengthen(ok)
		elif tag == EQUIP_TAG_MONTHLY_CARD:
			self._monthlyCardPending = False
			if ok:
				today = activities.day_index(int(time.time()))
				self.monthlyCardUntil = max(today, int(self.monthlyCardUntil)) + MONTHLY_CARD_DAYS
				self.vipLevel = max(int(self.vipLevel), MONTHLY_CARD_VIP_LEVEL)
				self.writeToDB()
			if self.client is not None:
				self.client.onMonthlyCardResult(1 if ok else 0, self.monthlyCardUntil)
			INFO_MSG("Avatar[%i] MONTHLY CARD SETTLE ok=%i until=%i vip=%i" % (
				self.id, 1 if ok else 0, self.monthlyCardUntil, self.vipLevel))
		elif tag == EQUIP_TAG_MONTHLY_REWARD:
			self._monthlyRewardPending = False
			if not ok:
				self.monthlyClaimDay = 0
				self.writeToDB()
			if self.client is not None:
				self.client.onMonthlyRewardResult(1 if ok else 0, MONTHLY_CARD_DAILY_GOLD)
			INFO_MSG("Avatar[%i] MONTHLY REWARD SETTLE ok=%i day=%i gold=%i" % (
				self.id, 1 if ok else 0, self.monthlyClaimDay, MONTHLY_CARD_DAILY_GOLD))
		elif tag == EQUIP_TAG_FIRST_RECHARGE:
			self._firstRechargePending = False
			if ok:
				self.firstRechargeDone = 1
				self.vipLevel = max(int(self.vipLevel), 1)
				self.writeToDB()
			if self.client is not None:
				self.client.onFirstRechargeResult(1 if ok else 0, FIRST_RECHARGE_GOLD)
			INFO_MSG("Avatar[%i] FIRST RECHARGE SETTLE ok=%i done=%i gold=%i" % (
				self.id, 1 if ok else 0, self.firstRechargeDone, FIRST_RECHARGE_GOLD))
		elif tag == EQUIP_TAG_VIP_GOLD:
			# Grant leg of the VIP daily gift (gold has no cap, ok is
			# always 1); nothing further to settle.
			return
		elif tag == EQUIP_TAG_TEMPER:
			self._settleTemper(ok)

	def _settleDeposit(self, ok):
		"""Deposit continuation: the stack left the bag, materialize the
		Item entity + tbl_Item row + roster entry (dbid backfilled in the
		write callback). A failed cell leg means nothing left the bag."""
		itemId, count = self._pendingDepositRequest
		if not ok:
			DEBUG_MSG("Avatar[%i].deposit denied itemId=%i count=%i (bag)" % (
				self.id, itemId, count))
			return

		def onSaved(success, item):
			if not success or item is None:
				ERROR_MSG("Avatar[%i].reqDepotDeposit: writeToDB failed, refund itemId=%i count=%i" % (
					self.id, itemId, count))
				if self.cell is not None:
					self.cell.equipGrantCost(EQUIP_TAG_DEPOSIT, 0, itemId, count)
				return
			self.equipDepot.append({"dbid": item.databaseID, "strengthen": 0})
			self.writeToDB()
			msg = "Avatar[%i] DEPOSIT itemId=%i count=%i -> Item dbid=%i depot=%i" % (
				self.id, itemId, count, item.databaseID, len(self.equipDepot))
			INFO_MSG(msg)

		item = KBEngine.createEntityLocally("Item", {
			"itemId": itemId,
			"itemType": 1,
			"count": count,
			"ownerDbid": self.databaseID,
		})
		if item is None:
			ERROR_MSG("Avatar[%i].reqDepotDeposit: create Item failed" % self.id)
			return
		item.writeToDB(onSaved)

	def _settleWithdraw(self, ok):
		"""Withdraw continuation: the stack landed in the bag, tear the
		Item entity down and drop the roster entry. Denied = bag room was
		short, the depot entry stays untouched."""
		itemDbid = getattr(self, "_pendingWithdrawDbid", 0)
		if not ok:
			DEBUG_MSG("Avatar[%i].reqDepotWithdraw: bag full, keep dbid=%i in depot" % (
				self.id, itemDbid))
			return
		idx = next((i for i, slot in enumerate(self.equipDepot)
			if slot.get("dbid") == itemDbid), None)
		if idx is None:
			return
		item = self._findOwnedItem(itemDbid, "Item")
		if item is None:
			return
		self.equipDepot = [sl for i, sl in enumerate(self.equipDepot) if i != idx]
		self.writeToDB()
		# destroy(deleteFromDB=True) drops the tbl_Item row with the entity
		# (Task.py idiom); there is no standalone deleteFromDB on entities.
		item.destroy(True)
		msg = "Avatar[%i] WITHDRAW Item dbid=%i itemId=%i count=%i -> bag (depot=%i)" % (
			self.id, itemDbid, item.itemId, item.count, len(self.equipDepot))
		INFO_MSG(msg)

	def _settleSocket(self, ok):
		"""Socket continuation: the gem left the bag, apply it on the
		equipment + rewrite the tbl_ row + recompute attrs. Denied = no
		gem in the bag, nothing happened."""
		gemInfo = getattr(self, "_pendingSocketGemInfo", None)
		if not ok or not gemInfo:
			DEBUG_MSG("Avatar[%i].reqSocketGem: no gem itemId=%s in bag" % (
				self.id, (gemInfo or {}).get("gemId", 0)))
			return
		equip = self._findOwnedEquip(getattr(self, "_pendingSocketEquipDbid", 0))
		if equip is None:
			# Entity vanished between the request and the settlement:
			# hand the gem back (the cell grant is all-or-nothing).
			if self.cell is not None:
				self.cell.equipGrantCost(EQUIP_TAG_SOCKET, 0, gemInfo["gemId"], 1)
			return
		equip.onSocketGem(gemInfo)
		equip.writeToDB()
		self._recomputeAttrs("socket gem %i" % gemInfo["gemId"])

	def _findOwnedItem(self, itemDbid, className):
		"""Find the locally owned Item-family entity (shared by Equipment/Talisman; linear
		scan)."""
		return next((e for e in KBEngine.entities.values()
			if getattr(e, "databaseID", 0) == itemDbid
			and getattr(e, "ownerDbid", 0) == self.databaseID
			and getattr(e, "className", "") == className), None)

	def reqUseTalisman(self, talismanDbid):
		"""
		Exposed. (DEMO-GAME-016 use a talisman: base consumes charges -> cell AOE).
		The consume_talisman pure function decides depletion; when depleted,
		destroy(deleteFromDB=True) self-destructs with its row (the 016
		line ruling places the row drop after the final charges write);
		otherwise charges -1 and radius+power are
		forwarded to the cell's useTalismanBlast (area monsters take it via
		receiveDamage).
		"""
		talisman = self._findOwnedItem(talismanDbid, "Talisman")
		if talisman is None:
			DEBUG_MSG("Avatar[%i].reqUseTalisman: dbid=%i not local" % (self.id, talismanDbid))
			return
		remaining, destroyed = cultivation.consume_talisman(talisman.charges)
		if destroyed:
			# destroy(deleteFromDB=True) drops the row with the entity
			# (Task.py idiom; no standalone deleteFromDB exists).
			talisman.destroy(True)
			msg = "Avatar[%i] TALISMAN dbid=%i DEPLETED -> destroyed" % (self.id, talismanDbid)
			INFO_MSG(msg)
			power = 0
		else:
			talisman.charges = remaining
			power = talisman.power
			msg = "Avatar[%i] TALISMAN dbid=%i use -> charges=%i power=%i" % (
				self.id, talismanDbid, remaining, power)
			INFO_MSG(msg)
		if self.cell is not None and power > 0:
			self.cell.useTalismanBlast(int(DEMO_TALISMAN_RADIUS), power)

	def reqForgeTalisman(self):
		"""
		Exposed. (DEMO-GAME-023 forge a talisman: create a Talisman entity + write to
		DB, push the dbid back to the client). Async dbid backfill ruling (same as
		017): the client continues with reqUseTalisman via onTalismanGained(dbid);
		bots use exactly this chain for their closed loop.
		"""
		talisman = KBEngine.createEntityLocally("Talisman", {
			"itemId": DEMO_TALISMAN_ITEM_ID,
			"itemType": 3,
			"count": 1,
			"ownerDbid": self.databaseID,
			"charges": DEMO_TALISMAN_CHARGES,
			"power": DEMO_TALISMAN_POWER,
		})
		if talisman is None:
			ERROR_MSG("Avatar[%i].reqForgeTalisman: create Talisman failed" % self.id)
			return

		def onSaved(success, _talisman):
			if not success:
				ERROR_MSG("Avatar[%i].reqForgeTalisman: writeToDB failed" % self.id)
				return
			msg = "Avatar[%i] FORGE TALISMAN dbid=%i charges=%i power=%i" % (
				self.id, talisman.databaseID, talisman.charges, talisman.power)
			INFO_MSG(msg)
			if self.client is not None:
				self.client.onTalismanGained(talisman.databaseID)
		talisman.writeToDB(onSaved)

	# ---- Pet (DEMO-GAME-017) ----

	def reqAdoptPet(self, name):
		"""
		Exposed. (DEMO-GAME-017 adopt: create a Pet entity + write to DB + roster
		registration). The dbid callback backfills the roster entry (same timing
		ruling as Equipment/Item).
		"""
		def onSaved(success, pet):
			if not success or pet is None:
				ERROR_MSG("Avatar[%i].reqAdoptPet: writeToDB failed name=%s" % (self.id, name))
				return
			self.petList.append({"dbid": pet.databaseID, "name": name, "realm": pet.realm})
			msg = "Avatar[%i] ADOPT PET dbid=%i name=%s roster=%i" % (
				self.id, pet.databaseID, name, len(self.petList))
			INFO_MSG(msg)
			if self.client is not None:
				self.client.onPetAdopted(pet.databaseID)
		pet = KBEngine.createEntityLocally("Pet", {
			"name": name,
			"realm": 1,
			"ownerDbid": self.databaseID,
		})
		if pet is None:
			ERROR_MSG("Avatar[%i].reqAdoptPet: create Pet failed" % self.id)
			return
		pet.writeToDB(onSaved)

	def reqSummonPet(self, petDbid):
		"""
		Exposed. (DEMO-GAME-017 summon: createEntityFromDB -> cell lands beside the
		owner).
		"""
		if next((p for p in self.petList if p.get("dbid") == petDbid), None) is None:
			DEBUG_MSG("Avatar[%i].reqSummonPet: dbid=%i not in roster" % (self.id, petDbid))
			return
		space = spaceByIndex.get(DEMO_SPACE_INDEX)
		if space is None or space.cell is None:
			ERROR_MSG("Avatar[%i].reqSummonPet: space not ready" % self.id)
			return

		def summon(pet):
			# ownerEntityId is CELL_PUBLIC: set it on the base side before createCellEntity
			# so it rides cellData into the cell (same ruling as dominantRoot).
			# A direct CELL_PUBLIC assignment is the dead flat-Python-attribute channel
			# (023 ruling); ownerEntityId reaches the cell only through the cellData
			# dict (read by Pet._owner).
			pet.cellData["ownerEntityId"] = self.id
			pet.createCellEntity(space.cell)
			msg = "Avatar[%i] SUMMON PET dbid=%i name=%s -> cell space=%i" % (
				self.id, petDbid, pet.name, DEMO_SPACE_INDEX)
			INFO_MSG(msg)

		loaded = next((e for e in KBEngine.entities.values()
			if getattr(e, "className", "") == "Pet" and e.databaseID == petDbid), None)
		if loaded is not None:
			summon(loaded)
			return

		def onLoaded(success, pet):
			if not success or pet is None:
				ERROR_MSG("Avatar[%i].reqSummonPet: load dbid=%i failed" % (self.id, petDbid))
				return
			summon(pet)
		KBEngine.createEntityFromDB(petDbid, onLoaded)

	def reqRecallPet(self):
		"""
		Exposed. (DEMO-GAME-017 recall: destroy the cell; the base persists awaiting
		the next summon).
		"""
		pet = next((e for e in KBEngine.entities.values()
			if getattr(e, "ownerEntityId", 0) == self.id
			and getattr(e, "className", "") == "Pet"), None)
		if pet is None or pet.cell is None:
			DEBUG_MSG("Avatar[%i].reqRecallPet: no summoned pet" % self.id)
			return
		pet.destroyCellEntity()
		msg = "Avatar[%i] RECALL PET dbid=%i name=%s" % (self.id, pet.databaseID, pet.name)
		INFO_MSG(msg)

	def reqAcceptBounty(self, a1):
		"""Avatar base Base face declared in Avatar.def; implementation lands
		with its own DEMO-GAME batch (engine checkDefMethod needs
		the name and signature to exist)."""
		if (isinstance(a1, bool) or not isinstance(a1, int) or a1 <= 0
				or getattr(self, "acceptedBountyId", 0)
				or getattr(self, "_bountyAcceptPending", 0)):
			self._pushBountyResult(BOUNTY_RESULT_FAILED,
				a1 if isinstance(a1, int) and not isinstance(a1, bool) else 0)
			return
		bounty = self._bountyByDbid(a1)
		if bounty is None:
			self._pushBountyResult(BOUNTY_RESULT_FAILED, a1)
			return
		ok, _reason = bounties.can_accept(
			bounty.status, bounty.posterDbid, self.databaseID,
			getattr(self, "acceptedBountyId", 0),
			getattr(bounty, "_acceptPending", False))
		if not ok or self.databaseID == 0:
			self._pushBountyResult(BOUNTY_RESULT_FAILED, a1)
			return
		# Baseapp callbacks are serialized, so this entity-local lock closes
		# the race between different Avatar entities before the DB write.
		bounty._acceptPending = True
		old = (bounty.status, bounty.acceptorDbid, bounty.acceptorName)
		bounty.status = 1
		bounty.acceptorDbid = self.databaseID
		bounty.acceptorName = self.name
		self._bountyAcceptPending = a1

		def onSaved(success, saved):
			bounty._acceptPending = False
			if self._bountyAcceptPending != a1:
				return
			self._bountyAcceptPending = 0
			if not success:
				bounty.status, bounty.acceptorDbid, bounty.acceptorName = old
				bounty.writeToDB()
				self._pushBountyResult(BOUNTY_RESULT_FAILED, a1)
				return
			self.acceptedBountyId = saved.databaseID
			self.writeToDB()
			bounty.broadcastBoard()
			self._pushBountyResult(BOUNTY_RESULT_ACCEPTED, saved.databaseID)
			INFO_MSG("Avatar[%i] BOUNTY ACCEPT dbid=%i" % (self.id, saved.databaseID))

		bounty.writeToDB(onSaved, 1)

	def reqAddFriend(self, a1):
		"""Exposed. (DEMO-GAME-045 add a friend by name; the roster is
		mutual at demo scale -- both sides gain the row in one action and
		both rows persist, so the restart anchor reads the DB copy.)"""
		name = (a1 or "").strip()
		if not name or name == self.name:
			INFO_MSG(f"Avatar[{self.id}] FRIEND ADD DENY reason=bad-name name={name!r}")
			return
		target = self._avatarByName(name)
		if target is None:
			INFO_MSG(f"Avatar[{self.id}] FRIEND ADD DENY reason=target-offline name={name}")
			return
		if party_core.find_member(self.friendList, target.databaseID) is not None:
			INFO_MSG(f"Avatar[{self.id}] FRIEND ADD DENY reason=already-friend name={name}")
			return
		if self.databaseID == 0 or target.databaseID == 0:
			# Rows are dbid-keyed and persistent; a row written before the
			# fresh-avatar writeToDB landed would carry dbid 0 forever
			# (2026-12-03 boot finding). The friend drill re-sends on its
			# next beat, so a deny here self-heals.
			INFO_MSG(f"Avatar[{self.id}] FRIEND ADD DENY reason=no-database-id name={name}")
			return
		# Fresh list rows in both rosters (engine arrays sync by whole-row
		# assignment; online=1 because a loaded+client target is the only
		# addable face at demo scale).
		self.friendList = list(self.friendList) + [{
			"dbid": target.databaseID, "name": target.name,
			"realm": target.realm, "online": 1,
		}]
		target.friendList = list(target.friendList) + [{
			"dbid": self.databaseID, "name": self.name,
			"realm": self.realm, "online": 1,
		}]
		self.writeToDB()
		target.writeToDB()
		msg = (f"Avatar[{self.id}] FRIEND ADD a={self.name} b={target.name} "
			f"rosters={len(self.friendList)}/{len(target.friendList)}")
		INFO_MSG(msg)
		self._achievementEvent("friends", len(self.friendList))
		if getattr(target, "cell", None) is not None:
			target._achievementEvent("friends", len(target.friendList))


	def reqChatMessage(self, channel, content):
		"""Exposed. (DEMO-GAME-044 six-channel chat face; routing plans in
		chat.channel_targets, the anti-flood judgment in chat.gate_send.)"""
		content = (content or "").strip()
		now = time.time()
		ok, reason = chat.gate_send(now, getattr(self, "_lastChatAt", 0.0), content)
		if not ok:
			self._chatDenyCount = getattr(self, "_chatDenyCount", 0) + 1
			INFO_MSG(f"Avatar[{self.id}] CHAT DENY reason={reason} ch={channel}")
			return
		plan = chat.channel_targets(channel)
		if plan in ("server-only", "unknown"):
			self._chatDenyCount = getattr(self, "_chatDenyCount", 0) + 1
			INFO_MSG(f"Avatar[{self.id}] CHAT DENY reason={plan} ch={channel}")
			return
		target_name = None
		if plan == "private":
			target_name, content = chat.parse_private_target(content)
			if target_name is None:
				self._chatDenyCount = getattr(self, "_chatDenyCount", 0) + 1
				INFO_MSG("Avatar[%i] CHAT DENY reason=no-target ch=2" % self.id)
				return
		self._lastChatAt = now
		self._chatSentCount = getattr(self, "_chatSentCount", 0) + 1
		msg = chat.build_msg(channel, self.databaseID, self.name, content)
		targets = self._chatTargets(plan, target_name)
		for target in targets:
			self._deliverChat(target, msg)
		msg_line = (f"CHAT SEND ch={channel} from={self.name} "
			f"to={len(targets)} len={len(content)}")
		INFO_MSG(msg_line)

	def _chatTargets(self, plan, target_name):
		"""Receiver set per routing plan (base relay: a base-only world has
		no ALL_CLIENTS face, every channel rides Avatar.client)."""
		out = []
		if plan == "world":
			for e in KBEngine.entities.values():
				if getattr(e, "className", "") == "Avatar" and getattr(e, "client", None) is not None:
					out.append(e)
		elif plan == "sect":
			sectDbid = getattr(self, "sectId", 0)
			sect = self._findSect(sectDbid) if sectDbid else None
			if sect is None:
				return out
			for m in sect.members:
				member = self._avatarByDbid(m.get("dbid", 0))
				if member is not None and getattr(member, "client", None) is not None:
					out.append(member)
		elif plan == "party":
			party = self._partyEntity()
			if party is None:
				return out
			for m in party.members:
				member = self._avatarByDbid(m.get("dbid", 0))
				if member is not None and getattr(member, "client", None) is not None:
					out.append(member)
		elif plan == "private":
			target = self._avatarByName(target_name or "")
			if target is not None:
				out.append(target)
		return out

	def _deliverChat(self, target, msg):
		"""One receiver hop: the base-side receive counter is the
		telnet-readable delivery ledger (per-avatar, per-channel below)."""
		target._chatRecvCount = getattr(target, "_chatRecvCount", 0) + 1
		bucket = "ch%d" % msg["channel"]
		key = "_chatRecv" + bucket
		setattr(target, key, getattr(target, key, 0) + 1)
		client = getattr(target, "client", None)
		if client is not None:
			client.onChatMessage(msg)

	def broadcast_server_msg(self, channel, content):
		"""Server-originated push (DEMO-GAME-044 system/marquee face):
		senderDbid=0 so client UI tells engine notices from player chat."""
		msg = chat.broadcast_server_msg(channel, content)
		count = 0
		for e in KBEngine.entities.values():
			if getattr(e, "className", "") != "Avatar":
				continue
			if getattr(e, "client", None) is None:
				continue
			self._deliverChat(e, msg)
			count += 1
		INFO_MSG(f"CHAT SERVER push ch={channel} to={count} len={len(content)}")

	def reqChoosePath(self, a1):
		"""Exposed. (Cultivation.def BaseMethods; DEMO-GAME-055 path face.)
		First choice locks (pure rule cultivation.choose_path_ok): a
		re-choose or an undeclared id is a deny, nothing is written. On
		success the path property lands (BASE_AND_CLIENT, so the client
		sees the slot), persistence rides writeToDB and the trait ATTRS
		flow through _recomputeAttrs (the evidence delta is the
		attribute-effect anchor)."""
		path = int(a1)
		if not cultivation.choose_path_ok(self.path, path):
			INFO_MSG(f"Avatar[{self.id}] PATH CHOOSE DENY reason="
			         f"{'already-chosen' if self.path else 'bad-path'} "
			         f"current={self.path} asked={path}")
			return
		self.path = path
		self.writeToDB()
		self._recomputeAttrs(f"path chosen={cultivation.PATH_NAMES[path]}")
		pct = cultivation.PATH_TRAIT_PCT[path]
		INFO_MSG(f"Avatar[{self.id}] PATH CHOSEN path={path} "
		         f"name={cultivation.PATH_NAMES[path]} trait={pct}")

	def reqClaimFirstRecharge(self):
		"""Claim the one-time demo first-recharge grant through the cell bag."""
		if self.firstRechargeDone or getattr(self, "_firstRechargePending", False):
			INFO_MSG("Avatar[%i] FIRST RECHARGE DENY reason=already-claimed-or-pending" % self.id)
			return
		if self.cell is None:
			INFO_MSG("Avatar[%i] FIRST RECHARGE DENY reason=no-cell" % self.id)
			return
		self._firstRechargePending = True
		self.cell.equipGrantCost(EQUIP_TAG_FIRST_RECHARGE, FIRST_RECHARGE_GOLD, 0, 0)

	def reqBuyMonthlyCard(self):
		"""Buy 30 days of card by charging the authoritative cell bag."""
		if self.cell is None or getattr(self, "_monthlyCardPending", False):
			INFO_MSG("Avatar[%i] MONTHLY CARD DENY reason=no-cell-or-pending" % self.id)
			return
		self._monthlyCardPending = True
		self.cell.equipSpendCost(EQUIP_TAG_MONTHLY_CARD, MONTHLY_CARD_COST, 0, 0)

	def reqClaimMonthlyCardReward(self):
		"""Claim the monthly-card daily grant once per local day."""
		today = activities.day_index(int(time.time()))
		if int(self.monthlyCardUntil) < today:
			INFO_MSG("Avatar[%i] MONTHLY REWARD DENY reason=expired day=%i until=%i" % (
				self.id, today, self.monthlyCardUntil))
			return
		if int(self.monthlyClaimDay) == today or getattr(self, "_monthlyRewardPending", False):
			INFO_MSG("Avatar[%i] MONTHLY REWARD DENY reason=already-claimed-or-pending day=%i" % (
				self.id, today))
			return
		if self.cell is None:
			INFO_MSG("Avatar[%i] MONTHLY REWARD DENY reason=no-cell" % self.id)
			return
		self.monthlyClaimDay = today
		self._monthlyRewardPending = True
		self.writeToDB()
		self.cell.equipGrantCost(EQUIP_TAG_MONTHLY_REWARD, MONTHLY_CARD_DAILY_GOLD, 0, 0)

	def reqClaimVipReward(self):
		"""Exposed. (OpsVip.def BaseMethods; claim face of DEMO-GAME-067
		landed with DEMO-GAME-071 as its reset consumer.)

		VIP daily gift: one claim per local day. The claim slot is the
		local day index from the pure core (activities.day_index), so it
		self-resets at the day boundary without waiting for the
		onDayReset push; the push refreshes UI, the slot guards payout."""
		today = activities.day_index(int(time.time()))
		if self.vipClaimDay == today:
			INFO_MSG(f"Avatar[{self.id}] VIP CLAIM DENY reason=already-claimed "
			         f"day={today}")
			return
		if self.vipLevel <= 0:
			INFO_MSG(f"Avatar[{self.id}] VIP CLAIM DENY reason=no-vip "
			         f"day={today}")
			return
		if self.cell is None:
			INFO_MSG(f"Avatar[{self.id}] VIP CLAIM DENY reason=no-cell")
			return
		gold = activities.VIP_DAILY_GOLD_PER_TIER * int(self.vipLevel)
		self.vipClaimDay = today
		# The bag is cell-authoritative (DEMO-GAME-073): gold lands
		# through the cell grant channel, not a direct base write.
		self.cell.equipGrantCost(EQUIP_TAG_VIP_GOLD, gold, 0, 0)
		self.writeToDB(None, 1)
		INFO_MSG(f"Avatar[{self.id}] VIP CLAIM gold={gold} day={today} "
		         f"level={self.vipLevel}")

	def reqCreateParty(self):
		"""Exposed. (DEMO-GAME-049 found a party: transient base-only
		Party entity, self as leader; join-or-found -- later arrivals go
		through invites, so no unique-name gate is needed.)"""
		if self._partyEntity() is not None:
			INFO_MSG(f"Avatar[{self.id}] PARTY CREATE DENY reason=already-in-party")
			return
		if self.databaseID == 0:
			# Server-side invariant (2026-12-03 boot finding): party rows are
			# dbid-keyed, a founder without its databaseID would seed leader
			# and member rows with 0.
			INFO_MSG(f"Avatar[{self.id}] PARTY CREATE DENY reason=no-database-id")
			return
		party = KBEngine.createEntityLocally("Party", {
			"leaderDbid": self.databaseID,
			"leaderName": self.name,
			"members": [party_core.member_info(
				self.databaseID, self.name, self.realm, party_core.ROLE_LEADER)],
		})
		if party is None:
			ERROR_MSG(f"Avatar[{self.id}] PARTY CREATE failed (entity not created)")
			return
		self._partyId = party.id
		msg = f"Avatar[{self.id}] PARTY CREATE id={party.id} leader={self.name}"
		INFO_MSG(msg)

	def reqDelFriend(self, a1):
		"""Exposed. (DEMO-GAME-045 remove a friend by name; both roster
		copies drop the row and both persist.)"""
		name = (a1 or "").strip()
		target = self._avatarByName(name)
		if target is None:
			INFO_MSG(f"Avatar[{self.id}] FRIEND DEL DENY reason=target-offline name={name}")
			return
		kept = [r for r in self.friendList if r.get("dbid") != target.databaseID]
		if len(kept) == len(self.friendList):
			INFO_MSG(f"Avatar[{self.id}] FRIEND DEL DENY reason=not-friend name={name}")
			return
		self.friendList = kept
		target.friendList = [r for r in target.friendList
			if r.get("dbid") != self.databaseID]
		self.writeToDB()
		target.writeToDB()
		msg = (f"Avatar[{self.id}] FRIEND DEL a={self.name} b={target.name} "
			f"rosters={len(self.friendList)}/{len(target.friendList)}")
		INFO_MSG(msg)

	def _friendOnlineBit(self, bit):
		"""DEMO-GAME-045 login/logout hook: flip my online bit in every
		loaded friend's roster copy of me (their list, my row)."""
		for entry in self.friendList:
			friend = self._avatarByDbid(entry.get("dbid", 0))
			if friend is None:
				continue
			rows = [dict(r) for r in friend.friendList]
			changed = False
			for row in rows:
				if row.get("dbid") == self.databaseID and row.get("online") != bit:
					row["online"] = bit
					changed = True
			if not changed:
				continue
			friend.friendList = rows
			friend.writeToDB()
			msg = f"FRIEND ONLINE bit={bit} me={self.name} friend={friend.name}"
			INFO_MSG(msg)

	def _friendRosterRefreshOnLogin(self):
		"""DEMO-GAME-045: refresh my roster's online bits against the live
		client handles (a crashed boot leaves stale persisted bits)."""
		rows = [dict(r) for r in self.friendList]
		for row in rows:
			friend = self._avatarByDbid(row.get("dbid", 0))
			live = friend is not None and getattr(friend, "client", None) is not None
			row["online"] = 1 if live else 0
		self.friendList = rows

	def reqDismissMerc(self, a1):
		"""Dismiss an owned mercenary and recall it if currently summoned."""
		merc_id = int(a1)
		if not any(int(row.get("mercId", 0)) == merc_id for row in self.mercList):
			INFO_MSG("Avatar[%i] MERC DISMISS DENY merc=%i reason=not-hired" % (
				self.id, merc_id))
			return
		if int(getattr(self, "hiredMercId", 0)) == merc_id:
			if self.cell is not None:
				self.cell.dismissMerc(merc_id)
			self.hiredMercId = 0
		self.mercList = [row for row in self.mercList
			if int(row.get("mercId", 0)) != merc_id]
		self.writeToDB()
		INFO_MSG("Avatar[%i] MERC DISMISSED merc=%i roster=%i" % (
			self.id, merc_id, len(self.mercList)))

	def reqHireMerc(self, a1):
		"""Durably reserve a hire, then debit gold with an idempotent token."""
		merc_id = int(a1)
		merc = GAME_MERCENARIES.get(merc_id)
		if merc is None or self.cell is None:
			INFO_MSG("Avatar[%i] MERC HIRE DENY merc=%i reason=unknown-or-no-cell" % (
				self.id, merc_id))
			return
		if (any(int(row.get("mercId", 0)) == merc_id for row in self.mercList)
				or getattr(self, "pendingMercHireId", 0)
				or getattr(self, "_mercHireWritePending", 0)):
			INFO_MSG("Avatar[%i] MERC HIRE DENY merc=%i reason=already-owned-or-pending" % (
				self.id, merc_id))
			return
		token = int(getattr(self, "mercHireSeq", 0)) + 1
		if token > 0xFFFFFFFFFFFFFFFF:
			token = 1
		self.mercHireSeq = token
		self.pendingMercHireId = merc_id
		self.pendingMercHireToken = token
		self._mercHireWritePending = token

		def onReserved(success, _avatar):
			self._mercHireWritePending = 0
			if not success:
				self.pendingMercHireId = 0
				self.pendingMercHireToken = 0
				INFO_MSG("Avatar[%i] MERC HIRE FAIL merc=%i reason=reserve-save" % (
					self.id, merc_id))
				return
			self._resumeMercHire()

		self.writeToDB(onReserved, 1)

	def _resumeMercHire(self):
		merc_id = int(getattr(self, "pendingMercHireId", 0))
		token = int(getattr(self, "pendingMercHireToken", 0))
		merc = GAME_MERCENARIES.get(merc_id)
		if not merc_id or not token or merc is None or self.cell is None:
			return
		if getattr(self, "_mercHireWritePending", 0) or getattr(self, "_mercHireCostPending", 0):
			return
		self._mercHireCostPending = token
		self.cell.mercHireCost(token, int(merc["hireCost"]))

	def onMercHireCostDone(self, token, ok):
		if (token != getattr(self, "pendingMercHireToken", 0)
				or token != getattr(self, "_mercHireCostPending", 0)):
			return
		self._mercHireCostPending = 0
		merc_id = int(self.pendingMercHireId)
		merc = GAME_MERCENARIES.get(merc_id)
		if not ok or merc is None:
			self.pendingMercHireId = 0
			self.pendingMercHireToken = 0
			self.writeToDB()
			INFO_MSG("Avatar[%i] MERC HIRE DENY merc=%i reason=gold" % (
				self.id, merc_id))
			return
		self.mercList = list(self.mercList) + [{
			"mercId": merc_id, "name": merc["name"], "realm": merc["realm"],
		}]
		self.pendingMercHireId = 0
		self.pendingMercHireToken = 0

		def onRosterSaved(success, _avatar):
			if not success:
				INFO_MSG("Avatar[%i] MERC HIRE RECOVER merc=%i token=%i" % (
					self.id, merc_id, token))
				return
			INFO_MSG("Avatar[%i] MERC HIRED id=%i name=%s cost=%i roster=%i" % (
				self.id, merc_id, merc["name"], merc["hireCost"], len(self.mercList)))

		self.writeToDB(onRosterSaved, 1)

	def _restoreMercenary(self):
		"""Resume an interrupted hire or respawn the persisted active merc."""
		if self.cell is None:
			return
		if getattr(self, "pendingMercHireId", 0):
			self._resumeMercHire()
		merc_id = int(getattr(self, "hiredMercId", 0))
		if merc_id and any(int(row.get("mercId", 0)) == merc_id for row in self.mercList):
			self.cell.summonMerc(merc_id)

	def reqSummonMerc(self):
		"""Summon the first owned mercenary; its id is persisted for reconnects."""
		if self.cell is None:
			return
		if self.hiredMercId:
			INFO_MSG("Avatar[%i] MERC SUMMON DENY reason=already-active id=%i" % (
				self.id, self.hiredMercId))
			return
		if not self.mercList:
			INFO_MSG("Avatar[%i] MERC SUMMON DENY reason=empty-roster" % self.id)
			return
		self.cell.summonMerc(int(self.mercList[0].get("mercId", 0)))

	def onMercSummoned(self, mercId, ok):
		if not ok:
			return
		self.hiredMercId = mercId
		self.writeToDB()
		INFO_MSG("Avatar[%i] MERC SUMMONED id=%i" % (self.id, mercId))

	def _achievementEvent(self, event, value):
		# Bag is CELL_PUBLIC (DEMO-GAME-073); BaseApp cannot mutate it.
		# Retry cumulative milestones when a fresh cell becomes available.
		if self.cell is None:
			return
		owned = list(getattr(self, "achList", []) or [])
		for achievement_id in achievements.unlocked(owned, event, value):
			row = achievements.ACHIEVEMENTS[achievement_id]
			owned.append(achievement_id)
			self.achList = owned
			title_id = int(row.get("titleId", 0))
			new_title = title_id > 0 and title_id not in self.titleList
			if new_title:
				self.titleList = list(self.titleList) + [title_id]
			self.writeToDB()
			self.cell.equipGrantCost(EQUIP_TAG_VIP_GOLD, row["gold"], 0, 0)
			if self.client is not None:
				self.client.onAchievementUnlocked(achievement_id)
				if new_title:
					self.client.onTitleGained(title_id)
			INFO_MSG("Avatar[%i] ACHIEVEMENT UNLOCK id=%i event=%s reward=%i" % (
				self.id, achievement_id, event, row["gold"]))

	def reqGetAchievementBook(self):
		if self.client is not None:
			self.client.onAchievementBook(achievements.catalogue(
				getattr(self, "achList", []), self.realm, getattr(self, "killCount", 0),
				getattr(self, "challengeClears", []), self.titleList,
				len(getattr(self, "friendList", []) or []),
				1 if getattr(self, "sectId", 0) else 0))

	def _findChallengeMgr(self):
		return next((e for e in KBEngine.entities.values()
			if getattr(e, "className", "") == "ChallengeMgr"), None)

	def reqStartChallenge(self, mode):
		mgr = self._findChallengeMgr()
		if mgr is not None:
			mgr.startChallenge(self.id, int(mode))

	def onChallengeSpaceReady(self, spaceIndex):
		mgr = self._findChallengeMgr()
		if mgr is not None:
			mgr.onChallengeSpaceReady(self.id, spaceIndex)

	def onChallengeTicketDone(self, mode, ok):
		mgr = self._findChallengeMgr()
		if mgr is not None:
			mgr.onChallengeTicketDone(self.id, mode, ok)

	def onChallengeBossKilled(self, mode):
		mgr = self._findChallengeMgr()
		if mgr is not None:
			mgr.completeChallenge(self.id, mode)

	def onWorldBossDamage(self, damage):
		mgr = self._findChallengeMgr()
		if mgr is not None:
			mgr.onWorldBossDamage(self.databaseID, damage)

	def onWorldBossDefeated(self):
		mgr = self._findChallengeMgr()
		if mgr is not None:
			mgr.onWorldBossDefeated()

	def onWorldBossRewardDone(self, receiptId, ok):
		pending = getattr(self, "_worldBossClaimPending", 0)
		if not pending or int(pending) != int(receiptId):
			return
		key = str(int(self.databaseID))
		reward_key = challenges.world_boss_reward_key(self.databaseID)
		receipt = KBEngine.globalData.get(reward_key)
		if receipt is None or int(receipt.get("receiptId", 0)) < int(receiptId):
			self._worldBossClaimPending = 0
			self._worldBossClaimDetails = None
			return
		if not ok:
			self._worldBossClaimPending = 0
			self._worldBossClaimDetails = None
			ERROR_MSG("Avatar[%i] WORLD BOSS CELL GRANT failed receipt=%i" % (
				self.id, receiptId))
			return
		claim = getattr(self, "_worldBossClaimDetails", None)
		if claim is None or int(claim["receiptId"]) != int(receiptId):
			self._worldBossClaimPending = 0
			self._worldBossClaimDetails = None
			return
		old_receipt = int(getattr(self, "worldBossReceiptId", 0))
		self.worldBossReceiptId = max(old_receipt, int(receiptId))

		def onSaved(success, _avatar):
			self._worldBossClaimPending = 0
			self._worldBossClaimDetails = None
			if not success:
				self.worldBossReceiptId = old_receipt
				ERROR_MSG("Avatar[%i] WORLD BOSS receipt save failed receipt=%i" % (
					self.id, receiptId))
				return
			current = KBEngine.globalData.get(reward_key)
			updated = challenges.consume_world_boss_claim(
				{key: current} if current is not None else {},
				self.databaseID, receiptId, claim["gold"])
			if key in updated:
				KBEngine.globalData[reward_key] = updated[key]
			elif reward_key in KBEngine.globalData:
				del KBEngine.globalData[reward_key]
			if self.client is not None:
				self.client.onChallengeResult(0, int(claim["rank"]), int(claim["gold"]), 0)
			INFO_MSG("Avatar[%i] WORLD BOSS REWARD rank=%i damage=%i gold=%i receipt=%i" % (
				self.id, claim["rank"], claim["damage"], claim["gold"], receiptId))

		self.writeToDB(onSaved, 1)

	def _claimWorldBossReward(self):
		if not getattr(self, "databaseID", 0):
			return
		if self.cell is None or getattr(self, "_worldBossClaimPending", 0):
			return
		key = str(int(self.databaseID))
		reward_key = challenges.world_boss_reward_key(self.databaseID)
		receipt = KBEngine.globalData.get(reward_key)
		if receipt is None:
			return
		receipt_id = int(receipt.get("receiptId", 0))
		if receipt_id <= int(getattr(self, "worldBossReceiptId", 0)):
			# The DB receipt proves an earlier write completed before a crash;
			# only then is it safe to remove this globalData replay row.
			del KBEngine.globalData[reward_key]
			return
		self._worldBossClaimDetails = {
			"receiptId": receipt_id,
			"gold": int(receipt["gold"]),
			"rank": int(receipt["rank"]),
			"damage": int(receipt["damage"]),
		}
		self._worldBossClaimPending = receipt_id
		self.cell.worldBossGrant(receipt_id, int(receipt["gold"]))

	def _findMazeMgr(self):
		return next((e for e in KBEngine.entities.values()
			if getattr(e, "className", "") == "MazeMgr"), None)

	def reqJoinMazeQueue(self):
		mgr = self._findMazeMgr()
		if mgr is None:
			INFO_MSG("Avatar[%i] MAZE QUEUE DENY reason=no-manager" % self.id)
			return
		mgr.joinQueue(self.id)

	def reqLeaveMazeQueue(self):
		mgr = self._findMazeMgr()
		if mgr is not None:
			mgr.leaveQueue(self.id)

	def _findRankedMgr(self):
		return next((e for e in KBEngine.entities.values()
			if getattr(e, "className", "") == "RankedMgr"), None)

	def reqJoinRankedQueue(self):
		"""Join the local 1v1 queue; the manager pairs two live avatars."""
		mgr = self._findRankedMgr()
		if mgr is None or self.cell is None or getattr(self, "_rankedMatchId", 0):
			INFO_MSG("Avatar[%i] RANKED QUEUE DENY reason=unavailable-or-in-match" % self.id)
			return
		mgr.joinQueue(self.id)

	def reqLeaveRankedQueue(self):
		"""Leave the local queue before a match is formed."""
		mgr = self._findRankedMgr()
		if mgr is not None:
			mgr.leaveQueue(self.id)

	def reqPartyInvite(self, a1):
		"""Exposed. (DEMO-GAME-049 leader invites a loaded avatar by entity
		id; the invitee answers through reqPartyReply.)"""
		party = self._partyEntity()
		if party is None:
			INFO_MSG(f"Avatar[{self.id}] PARTY INVITE DENY reason=no-party")
			return
		if not party_core.is_leader(party.members, self.databaseID):
			INFO_MSG(f"Avatar[{self.id}] PARTY INVITE DENY reason=not-leader")
			return
		target = KBEngine.entities.get(a1)
		if target is None or getattr(target, "className", "") != "Avatar":
			INFO_MSG(f"Avatar[{self.id}] PARTY INVITE DENY reason=target-offline id={a1}")
			return
		if target.databaseID == self.databaseID:
			INFO_MSG(f"Avatar[{self.id}] PARTY INVITE DENY reason=self")
			return
		if party_core.find_member(party.members, target.databaseID) is not None:
			INFO_MSG(f"Avatar[{self.id}] PARTY INVITE DENY reason=already-member name={target.name}")
			return
		if party_core.room_left(party.members) <= 0:
			INFO_MSG(f"Avatar[{self.id}] PARTY INVITE DENY reason=party-full")
			return
		if getattr(target, "client", None) is None:
			INFO_MSG(f"Avatar[{self.id}] PARTY INVITE DENY reason=target-no-client name={target.name}")
			return
		target._pendingPartyInvite = (party.id, self.databaseID, self.name)
		target._partyInviteRecv = getattr(target, "_partyInviteRecv", 0) + 1
		target.client.onPartyInvite(self.databaseID, self.name, party.id)
		msg = f"Avatar[{self.id}] PARTY INVITE from={self.name} to={target.name} party={party.id}"
		INFO_MSG(msg)

	def reqPartyLeave(self):
		"""Exposed. (DEMO-GAME-049 step out; the Party face handles the
		leadership pass / disband.)"""
		party = self._partyEntity()
		if party is None:
			INFO_MSG(f"Avatar[{self.id}] PARTY LEAVE DENY reason=no-party")
			return
		self._partyId = 0
		self._pendingPartyInvite = None
		party.onPartyLeave(self.databaseID)

	def reqPartyReply(self, a1, a2):
		"""Exposed. (DEMO-GAME-049 invitee outcome; the pending invite is
		base-side session state and never persisted.)"""
		partyId, ok = a1, a2
		invite = getattr(self, "_pendingPartyInvite", None)
		party = KBEngine.entities.get(partyId) if partyId else None
		if party is None or getattr(party, "className", "") != "Party":
			INFO_MSG(f"Avatar[{self.id}] PARTY REPLY DENY reason=no-party id={partyId}")
			return
		if invite is None or invite[0] != partyId:
			INFO_MSG(f"Avatar[{self.id}] PARTY REPLY DENY reason=no-invite id={partyId}")
			return
		self._pendingPartyInvite = None
		party.onPartyReply(self.databaseID, ok)
		if ok:
			self._partyId = partyId
			INFO_MSG(f"Avatar[{self.id}] PARTY JOINED id={partyId} name={self.name}")

	def reqPartyStart(self):
		"""Exposed. (DEMO-GAME-049 leader kicks off the per-member consent
		vote; the leader's own click counts as their yes.)"""
		party = self._partyEntity()
		if party is None:
			INFO_MSG(f"Avatar[{self.id}] PARTY START DENY reason=no-party")
			return
		if party.state != party_core.STATE_FORMING:
			INFO_MSG(f"Avatar[{self.id}] PARTY START DENY reason=state-{party.state}")
			return
		if not party_core.is_leader(party.members, self.databaseID):
			INFO_MSG(f"Avatar[{self.id}] PARTY START DENY reason=not-leader")
			return
		party.state = party_core.STATE_VOTING
		party._votes = {self.databaseID: True}
		pending = []
		for m in party.members:
			m["ready"] = 0
			if m.get("dbid") == self.databaseID:
				continue
			member = self._avatarByDbid(m.get("dbid", 0))
			if member is None or getattr(member, "client", None) is None:
				continue
			member._partyVoteRecv = getattr(member, "_partyVoteRecv", 0) + 1
			member.client.onPartyStartVote(party.id)
			pending.append(m.get("dbid"))
		party.members = list(party.members)
		msg = f"Avatar[{self.id}] PARTY START vote open party={party.id} pending={pending}"
		INFO_MSG(msg)

	def reqPartyStartReply(self, a1, a2):
		"""Exposed. (DEMO-GAME-049 per-member consent beat.)"""
		party = KBEngine.entities.get(a1) if a1 else None
		if party is None or getattr(party, "className", "") != "Party":
			INFO_MSG(f"Avatar[{self.id}] VOTE REPLY DENY reason=no-party id={a1}")
			return
		party.onPartyStartVoteReply(self.databaseID, a2)

	def reqPostBounty(self, a1, a2):
		"""Persist a pending bounty before touching the poster's gold."""
		ok, normalized = bounties.validate_post(a1, a2)
		pending_for_poster = any(
			getattr(entity, "className", "") == "Bounty"
			and int(getattr(entity, "posterDbid", 0) or 0) == int(self.databaseID)
			and getattr(entity, "status", 0) == 5
			for entity in KBEngine.entities.values())
		if (not ok or self.cell is None or self.databaseID == 0
				or getattr(self, "_bountyPending", None) or pending_for_poster):
			INFO_MSG("Avatar[%i] BOUNTY POST DENY reason=%s" % (
				self.id, normalized if not ok else "busy-or-no-cell"))
			self._pushBountyResult(BOUNTY_RESULT_FAILED, 0)
			return
		bounty = KBEngine.createEntityLocally("Bounty", {
			"posterDbid": self.databaseID, "posterName": self.name,
			"description": normalized, "rewardGold": a2, "status": 5,
			"acceptorDbid": 0, "acceptorName": "", "killProgress": 0,
		})
		if bounty is None:
			self._pushBountyResult(BOUNTY_RESULT_FAILED, 0)
			return
		self._bountyPending = int(bounty.id)

		def onSaved(success, saved):
			if getattr(self, "_bountyPending", 0) != int(bounty.id):
				return
			if not success:
				self._bountyPending = 0
				self._pushBountyResult(BOUNTY_RESULT_FAILED, 0)
				return
			if self.cell is None:
				return
			self.cell.bountyEscrow(saved.databaseID, saved.rewardGold)

		bounty.writeToDB(onSaved, 1)

	def _pushBountyResult(self, result, bountyDbid):
		if self.client is not None:
			self.client.onBountyResult(result, bountyDbid)

	def _bountyByDbid(self, bountyDbid):
		return next((entity for entity in KBEngine.entities.values()
			if getattr(entity, "className", "") == "Bounty"
			and int(getattr(entity, "databaseID", 0) or 0) == int(bountyDbid)), None)

	def _restoreBountyAcceptance(self):
		"""Repair acceptance index and resume pending durable escrow/payout."""
		if (self.cell is not None
				and not getattr(self, "_bountyEscrowWritePending", 0)):
			pending = [entity for entity in KBEngine.entities.values()
				if getattr(entity, "className", "") == "Bounty"
				and int(getattr(entity, "posterDbid", 0) or 0) == int(self.databaseID)
				and getattr(entity, "status", 0) == 5]
			if len(pending) == 1:
				self._bountyEscrowPending = int(pending[0].databaseID)
				self.cell.bountyEscrow(pending[0].databaseID, pending[0].rewardGold)
		owned = [entity for entity in KBEngine.entities.values()
			if getattr(entity, "className", "") == "Bounty"
			and int(getattr(entity, "acceptorDbid", 0) or 0) == int(self.databaseID)
			and getattr(entity, "status", 0) in (1, 2, 3)]
		if len(owned) == 1:
			bounty_id = int(owned[0].databaseID)
			if getattr(self, "acceptedBountyId", 0) != bounty_id:
				self.acceptedBountyId = bounty_id
				self.writeToDB()
			if owned[0].status == 3:
				self._resumeBountyPayout(owned[0])
		elif len(owned) > 1:
			WARNING_MSG("Avatar[%i] BOUNTY RECOVERY ambiguous count=%i" % (
				self.id, len(owned)))
		elif getattr(self, "acceptedBountyId", 0):
			self.acceptedBountyId = 0
			self.writeToDB()

	def onBountyEscrowDone(self, bountyDbid, ok):
		bounty = self._bountyByDbid(bountyDbid)
		if bounty is None or bounty.status != 5 or int(bounty.posterDbid) != int(self.databaseID):
			return
		if not ok:
			self._bountyEscrowPending = 0
			bounty.status = 4
			bounty.writeToDB()
			self._pushBountyResult(BOUNTY_RESULT_FAILED, bountyDbid)
			return
		if getattr(self, "_bountyEscrowWritePending", 0) == bountyDbid:
			return
		self._bountyEscrowPending = bountyDbid
		self._bountyEscrowWritePending = bountyDbid

		def onAvatarSaved(success, saved):
			self._bountyEscrowWritePending = 0
			if not success:
				return
			bounty.status = 0

			def onBountySaved(bounty_success, saved_bounty):
				self._bountyEscrowPending = 0
				if not bounty_success:
					return
				saved_bounty.broadcastBoard()
				self._pushBountyResult(BOUNTY_RESULT_POSTED, saved_bounty.databaseID)

			bounty.writeToDB(onBountySaved, 1)

		self.writeToDB(onAvatarSaved, 1)

	def onBountyKill(self):
		bountyDbid = int(getattr(self, "acceptedBountyId", 0) or 0)
		bounty = self._bountyByDbid(bountyDbid) if bountyDbid else None
		if (bounty is not None and bounty.status == 1
				and int(bounty.acceptorDbid) == int(self.databaseID)):
			bounty.onBountyKill(self.databaseID)

	def _resumeBountyPayout(self, bounty):
		if self.cell is None or getattr(self, "_bountyPayoutPending", 0):
			return
		bountyDbid = int(bounty.databaseID)
		self._bountyPayoutPending = bountyDbid
		last_credit = getattr(getattr(self, "bag", None), "lastBountyCreditId", 0)
		if last_credit == bountyDbid:
			self.onBountyPaid(bountyDbid, 1)
		else:
			self.cell.bountyPay(bountyDbid, bounty.rewardGold)

	def onBountyPaid(self, bountyDbid, ok):
		bounty = self._bountyByDbid(bountyDbid)
		if (bounty is None or bounty.status != 3
				or int(bounty.acceptorDbid) != int(self.databaseID)):
			return
		if not ok:
			self._bountyPayoutPending = 0
			bounty.onBountyPaid(self.databaseID, 0)
			return
		if getattr(self, "_bountyWritePending", 0) == bountyDbid:
			return
		self._bountyPayoutPending = bountyDbid
		self._bountyWritePending = bountyDbid

		def onSaved(success, saved):
			self._bountyPayoutPending = 0
			self._bountyWritePending = 0
			bounty.onBountyPaid(self.databaseID, 1 if success else 0)

		self.writeToDB(onSaved, 1)

	def reqReincarnate(self):
		"""Exposed. (Cultivation.def BaseMethods, DEMO-GAME-056) Client
		consent step of the samsara flow: applies the keep/lose
		settlement, bumps the persistent run counter and respawns a fresh
		body through the shared respawn arm. Only a dead soul may confirm
		-- a live caller is denied with nothing written."""
		if getattr(self, "_reincarnateRun", 0) == 0:
			INFO_MSG("Avatar[%i] reqReincarnate DENY reason=not-dead" % self.id)
			return
		self._settleReincarnate(True)

	def _syncRideCellSpeed(self):
		"""Restore the persisted mount speed whenever the cell is created."""
		if self.cell is None:
			return
		state = ride_rules.mount_state(getattr(self, "rides", ()), getattr(self, "ridingId", 0))
		speed = state[1] if state is not None else 0
		self.cell.setFlySpeed(speed)

	def reqRideOff(self):
		"""Exposed. (Ride.def BaseMethods) Return to walking and persist it."""
		if not getattr(self, "ridingId", 0):
			return
		self.ridingId = 0
		self._syncRideCellSpeed()
		self.writeToDB()
		INFO_MSG("Avatar[%i] RIDE OFF (writeToDB)" % self.id)

	def reqRideOn(self, a1):
		"""Exposed. (Ride.def BaseMethods) Mount only an owned catalog ride."""
		state = ride_rules.mount_state(getattr(self, "rides", ()), a1)
		if state is None:
			INFO_MSG("Avatar[%i] RIDE ON DENY rideId=%s reason=not-owned-or-invalid" % (self.id, a1))
			return
		ride_id, speed = state
		if getattr(self, "ridingId", 0) == ride_id:
			self._syncRideCellSpeed()
			return
		self.ridingId = ride_id
		self._syncRideCellSpeed()
		self.writeToDB()
		INFO_MSG("Avatar[%i] RIDE ON rideId=%i speed=%i (writeToDB)" % (self.id, ride_id, speed))

	def reqSetAppearance(self, a1):
		"""Exposed. (Fashion.def, DEMO-GAME-053) Paint the character look
		(face/hair/hairColor/eye/body slots; creation-time customization
		and the salon re-set share this entry). The FIXED_DICT payload is
		validated slot by slot -- a malformed shape is denied with nothing
		written; the validated payload is stored as-is (the engine coerces
		it into the def FIXED_DICT). appearance is BASE_AND_CLIENT
		+Persistent (the base-side drill setter must see the slots it
		writes; ALL_CLIENTS would make them cell-owned and invisible
		here, a 2026-12-06 real-machine finding), so the set reaches the
		owning client and survives restart through the tbl_Avatar row on
		writeToDB."""
		for key in APPEARANCE_FIELDS:
			try:
				value = a1[key]
			except (KeyError, TypeError, IndexError):
				value = None
			if isinstance(value, bool) or not isinstance(value, int) or not 0 <= value <= 255:
				DEBUG_MSG(f"Avatar[{self.id}].reqSetAppearance: bad slot {key}={value!r}")
				return
		self.appearance = a1
		self.writeToDB()
		INFO_MSG(f"Avatar[{self.id}] APPEARANCE SET face={a1['faceId']} "
			f"hair={a1['hairId']} hairColor={a1['hairColorId']} "
			f"eye={a1['eyeColorId']} body={a1['bodyId']}")

	def reqSetLootMode(self, a1):
		"""Exposed. (DEMO-GAME-049 leader-only loot rule change; the Party
		face guards the seat and re-arms the dungeon cell.)"""
		party = self._partyEntity()
		if party is None:
			INFO_MSG(f"Avatar[{self.id}] LOOT SET DENY reason=no-party")
			return
		party.onLootModeSet(self.databaseID, a1)

	# ---- Party helpers (DEMO-GAME-049) ----

	def _avatarByName(self, name):
		"""Loaded Avatar base by display name (the demo roster address)."""
		return next((e for e in KBEngine.entities.values()
			if getattr(e, "className", "") == "Avatar" and e.name == name), None)

	def _avatarByDbid(self, dbid):
		return next((e for e in KBEngine.entities.values()
			if getattr(e, "className", "") == "Avatar" and e.databaseID == dbid), None)

	def _partyEntity(self):
		"""My Party entity (None when ungrouped): the party id is base-side
		session state, so a destroyed Party must never leak a stale id."""
		pid = getattr(self, "_partyId", 0)
		if not pid:
			return None
		e = KBEngine.entities.get(pid)
		if e is not None and getattr(e, "className", "") == "Party":
			return e
		return None

	def _enterDungeon(self, spaceIndex):
		"""Party relay (dungeon cell ready): move my cell into the instance."""
		self._dungeonSpaceIndex = spaceIndex
		INFO_MSG(f"Avatar[{self.id}] DUNGEON ENTER spaceIndex={spaceIndex} name={self.name}")
		self.enterSpace(spaceIndex)

	def _leaveDungeonToWorld(self):
		idx = getattr(self, "_dungeonSpaceIndex", 0)
		if not idx:
			return
		self._dungeonSpaceIndex = 0
		INFO_MSG(f"Avatar[{self.id}] DUNGEON EXIT -> world space {DEMO_SPACE_INDEX}")
		self.enterSpace(DEMO_SPACE_INDEX)

	# ---- Acceptance drills (DEMO-GAME-044/045/049) ----
	# Same shape as the quest/mail/activity drills: the bots face fires a
	# one-shot Exposed entry, the base runs stage machines on poll timers,
	# every leg lands an evidence line and the state stays telnet-readable
	# (_chatRecv*/_partyRosterRecv counters, friendList rows, the Party
	# entity itself).

	def _drillOtherAvatar(self):
		"""Deterministic drill partner: the lowest-dbid other avatar (None
		on a solo boot)."""
		others = [e for e in KBEngine.entities.values()
			if getattr(e, "className", "") == "Avatar"
			and e.databaseID != self.databaseID]
		if not others:
			return None
		return min(others, key=lambda e: e.databaseID)

	def _drillLeader(self):
		"""Deterministic broadcast leader: lowest dbid among loaded avatars
		(so exactly one bot sends the server-origin legs)."""
		avatars = [e for e in KBEngine.entities.values()
			if getattr(e, "className", "") == "Avatar"]
		if not avatars:
			return None
		return min(avatars, key=lambda e: e.databaseID)

	def reqChatDrill(self):
		"""Exposed. (DEMO-GAME-044 acceptance: the opening legs --
		world/private/system/sect plus the leader's server-origin pushes --
		fire from the first poll beat with a real databaseID; the party leg
		polls for the party. 2026-12-03 real-machine finding: the mail-pull
		window can beat the fresh-avatar writeToDB on a clean database, so
		firing here ran with databaseID 0 (system-look-alike sender dbid)
		and one AttributeError killed every later leg behind the one-shot
		guard. Starters only arm the timer; poll beats do the work.)"""
		self._chatDrillTries = 0
		self._chatDrillTimerId = self.addTimer(SOCIAL_DRILL_POLL_SECS, SOCIAL_DRILL_POLL_SECS, TIMER_CHAT_DRILL)

	def _chatDrillStep(self):
		"""Poll beat: skip beats until databaseID is real, fire the opening
		legs on the first live beat, then the party-channel leg waits for
		the party drill to form a roster (cap = honest give-up)."""
		if self.databaseID == 0:
			return
		self._chatDrillTries = getattr(self, "_chatDrillTries", 0) + 1
		if self._chatDrillTries == 1:
			self.reqChatMessage(chat.DEMO_CHAT_WORLD, "chat-drill world from %s" % self.name)
			if self._drillLeader() is not None and self._drillLeader().databaseID == self.databaseID:
				self.broadcast_server_msg(chat.DEMO_CHAT_SYSTEM,
					"chat-drill system notice (server origin)")
				self.broadcast_server_msg(chat.DEMO_CHAT_MARQUEE,
					"chat-drill marquee banner (server origin)")
		if self._chatDrillTries == 2:
			# One send per beat: the anti-flood gate (min interval) would
			# deny same-tick follow-ups, so the private leg takes its own
			# beat (2026-12-03 boot finding: deny counters ate the leg).
			other = self._drillOtherAvatar()
			if other is not None:
				self.reqChatMessage(chat.DEMO_CHAT_PRIVATE,
					"@%s chat-drill private from %s" % (other.name, self.name))
			else:
				INFO_MSG(f"Avatar[{self.id}] CHAT DRILL solo boot, no private leg")
		if self._chatDrillTries == 3:
			self.reqChatMessage(chat.DEMO_CHAT_SYSTEM, "chat-drill forbidden-origin")
			if getattr(self, "sectId", 0):
				self.reqChatMessage(chat.DEMO_CHAT_SECT, "chat-drill sect from %s" % self.name)
		party = self._partyEntity()
		if party is not None:
			self.delTimer(self._chatDrillTimerId)
			self.reqChatMessage(chat.DEMO_CHAT_PARTY, "chat-drill party from %s" % self.name)
			msg = f"Avatar[{self.id}] CHAT DRILL DONE (party leg sent)"
			INFO_MSG(msg)
			return
		if self._chatDrillTries >= SOCIAL_DRILL_TRIES:
			self.delTimer(self._chatDrillTimerId)
			INFO_MSG(f"Avatar[{self.id}] CHAT DRILL party leg GAVE UP (no party formed)")

	def reqEquipDrill(self):
		"""Exposed. (DEMO-GAME-073/060/058/048 acceptance: one leg per
		poll beat, because every leg rides the base->cell->base settlement
		channel and the pending slots are single (player-paced ops).
		Starters only arm the timer; poll beats do the work -- a
		fresh-avatar writeToDB race cannot fire the legs with databaseID 0
		(the 2026-12-03 chat-drill finding).)"""
		self._equipDrillTries = 0
		self._equipDrillBeat = 0
		self._equipDrillTimerId = self.addTimer(EQUIP_DRILL_POLL_SECS, EQUIP_DRILL_POLL_SECS, TIMER_EQUIP_DRILL)

	def _equipDrillStep(self):
		"""Poll beat stage machine: seed -> deposit -> withdraw -> forge ->
		wear -> strengthen (pinned success and failure arms) -> socket the
		cap -> over-cap deny proof -> unsocket. Every leg lands an evidence
		line; state reads (roster lengths, gem counts) are the in-band
		proofs, not just the request logs."""
		if self.databaseID == 0 or self.cell is None:
			return
		self._equipDrillTries = getattr(self, "_equipDrillTries", 0) + 1
		if self._equipDrillTries > EQUIP_DRILL_TRIES:
			self.delTimer(self._equipDrillTimerId)
			INFO_MSG(f"Avatar[{self.id}] EQUIP DRILL GAVE UP beat={getattr(self, '_equipDrillBeat', 0)}")
			return
		beat = getattr(self, "_equipDrillBeat", 0)
		if beat == 0:
			# Fund the legs: materials for deposit, gems for the socket
			# cap + over-cap deny (GEM_SLOTS + 1 seeded, 3 fit, 4th is
			# refused by the cap guard).
			self.cell.equipSeedItems(DEMO_DROP_ITEM_ID, 4)
			self.cell.equipSeedItems(50, cultivation.GEM_SLOTS + 1)
			# Fund the strengthen legs: the two pinned attempts cost
			# 200 + 400 gold and the starter bag holds 10 (strengthen
			# DENYs on cost without this; the VIP tag's settlement arm
			# is a no-op so the grant round-trip is silent).
			self.cell.equipGrantCost(EQUIP_TAG_VIP_GOLD, 1000, 0, 0)
			INFO_MSG(f"Avatar[{self.id}] EQUIP DRILL seeded materials=4 gems={cultivation.GEM_SLOTS + 1} gold=1000")
			self._equipDrillBeat = 1
			return
		if beat == 1:
			self.reqDepotDeposit(DEMO_DROP_ITEM_ID, 2)
			self._equipDrillBeat = 2
			return
		if beat == 2:
			# Wait for the deposit settlement to land (async round trip);
			# the roster row is the proof.
			if len(self.equipDepot) == 0:
				return
			self.reqDepotWithdraw(self.equipDepot[0].get("dbid", 0))
			self._equipDrillBeat = 3
			return
		if beat == 3:
			if len(self.equipDepot) != 0:
				return
			self.reqForgeEquip(101, "weapon")
			self._equipDrillBeat = 4
			return
		if beat == 4:
			# The depot row is backfilled by reqForgeEquip's writeToDB
			# callback (databaseID stays 0 until the first write lands),
			# so the forged dbid can only be captured from the roster
			# once the row exists -- never synchronously from the call.
			row = next((s for s in self.equipDepot if s.get("dbid", 0)), None)
			if row is None:
				return
			self._equipDrillForgedDbid = row.get("dbid", 0)
			# Wear the forged piece (synchronous roster move; the
			# strengthen legs below need it living in equipSlots).
			self.reqEquipWear(self._equipDrillForgedDbid, "weapon")
			self._equipDrillBeat = 5
			return
		if beat == 5:
			worn = next((s for s in self.equipSlots
				if s.get("dbid", 0) == getattr(self, "_equipDrillForgedDbid", 0)), None)
			if worn is None:
				return
			self._equipDrillWornDbid = worn.get("dbid", 0)
			# Pin the success arm (roll 0 < any rate) -- the drill must not
			# flake on the production roll.
			self._strengthenPinnedRoll = 0
			self.reqStrengthenEquip(self._equipDrillWornDbid)
			self._equipDrillBeat = 6
			return
		if beat == 6:
			worn = next((s for s in self.equipSlots
				if s.get("dbid", 0) == getattr(self, "_equipDrillWornDbid", 0)), None)
			level = worn.get("strengthen", 0) if worn else 0
			if level < 1:
				return
			INFO_MSG(f"Avatar[{self.id}] EQUIP DRILL strengthen success arm done level={level}")
			# Failure arm: pin the roll above the level-1 rate; the level
			# staying put + the STRENGTHEN FAIL line are the receipts.
			self._strengthenPinnedRoll = 99
			self.reqStrengthenEquip(self._equipDrillWornDbid)
			self._equipDrillBeat = 7
			return
		if beat == 7:
			# Give the failure settlement a beat to land, then clear the
			# pin (no re-fire: the pending slot is single).
			worn = next((s for s in self.equipSlots
				if s.get("dbid", 0) == getattr(self, "_equipDrillWornDbid", 0)), None)
			level = worn.get("strengthen", 0) if worn else 0
			INFO_MSG(f"Avatar[{self.id}] EQUIP DRILL strengthen fail arm done level={level} (unchanged)")
			self._strengthenPinnedRoll = None
			self.reqSocketGem(self._equipDrillWornDbid, 50)
			self._equipDrillBeat = 8
			return
		if beat in (8, 9, 10):
			equip = self._findOwnedEquip(self._equipDrillWornDbid)
			if equip is None or len(equip.gems) < beat - 7:
				return
			if beat < 10:
				self.reqSocketGem(self._equipDrillWornDbid, 50)
				self._equipDrillBeat = beat + 1
			else:
				INFO_MSG(f"Avatar[{self.id}] EQUIP DRILL socket cap filled gems={len(equip.gems)}")
				self._equipDrillBeat = 11
			return
		if beat == 11:
			# Over-cap proof: the 4th socket must be refused by the base
			# cap guard (synchronous, no cell round trip), the count stays.
			equip = self._findOwnedEquip(self._equipDrillWornDbid)
			if equip is None:
				return
			before = len(equip.gems)
			self.reqSocketGem(self._equipDrillWornDbid, 50)
			if len(equip.gems) == before == cultivation.GEM_SLOTS:
				INFO_MSG(f"Avatar[{self.id}] EQUIP DRILL over-cap denied gems={len(equip.gems)} cap={cultivation.GEM_SLOTS}")
				self._equipDrillBeat = 12
			return
		if beat == 12:
			equip = self._findOwnedEquip(self._equipDrillWornDbid)
			if equip is None or len(equip.gems) != cultivation.GEM_SLOTS:
				return
			self.reqUnsocketGem(self._equipDrillWornDbid, 0)
			self._equipDrillBeat = 13
			return
		if beat == 13:
			equip = self._findOwnedEquip(self._equipDrillWornDbid)
			if equip is None or len(equip.gems) != cultivation.GEM_SLOTS - 1:
				return
			self.delTimer(self._equipDrillTimerId)
			INFO_MSG(f"Avatar[{self.id}] EQUIP DRILL DONE gems={len(equip.gems)} "
				f"depot={len(self.equipDepot)} slots={len(self.equipSlots)}")

	def reqTitleDrill(self):
		"""Exposed. (DEMO-GAME-051 acceptance: practice to the first realm
		milestone, the grant push + wear + persistence anchors run from
		the receipts; same starter/beat split as the other drills.)"""
		self._titleDrillTries = 0
		self._titleDrillTimerId = self.addTimer(EQUIP_DRILL_POLL_SECS, EQUIP_DRILL_POLL_SECS, TIMER_TITLE_DRILL)

	def _titleDrillStep(self):
		"""Poll beat: reqPractice each beat until the milestone title
		lands (5 beats to realm 1 at 20 exp per practice), then wear it
		and settle."""
		if self.databaseID == 0:
			return
		self._titleDrillTries = getattr(self, "_titleDrillTries", 0) + 1
		if self._titleDrillTries > EQUIP_DRILL_TRIES:
			self.delTimer(self._titleDrillTimerId)
			INFO_MSG(f"Avatar[{self.id}] TITLE DRILL GAVE UP realm={self.realm} owned={list(self.titleList)}")
			return
		if 1 not in self.titleList:
			self.reqPractice()
			return
		if self.curTitle != 1:
			self.reqWearTitle(1)
			return
		self.delTimer(self._titleDrillTimerId)
		INFO_MSG(f"Avatar[{self.id}] TITLE DRILL DONE worn={self.curTitle} owned={list(self.titleList)}")

	def reqFashionDrill(self):
		"""Exposed. (DEMO-GAME-053/054 acceptance: grant -> appearance set
		-> wear -> not-owned deny, all anchors on one base stage machine;
		same starter/beat split as the other drills.)"""
		if getattr(self, "_fashionDrillStarted", False):
			return
		self._fashionDrillStarted = True
		INFO_MSG(f"Avatar[{self.id}] FASHION DRILL ARMED owned={list(self.costumeList)}")
		self._fashionDrillTries = 0
		self._fashionDrillTimerId = self.addTimer(SOCIAL_DRILL_POLL_SECS, SOCIAL_DRILL_POLL_SECS, TIMER_FASHION_DRILL)

	def _appearanceMatches(self, sample):
		"""Field-by-field compare: an engine PyFixedDict against a plain
		dict has no guaranteed __eq__, so the drill compares slot by slot."""
		return all(self.appearance[key] == value for key, value in sample.items())

	def _appearanceText(self):
		"""One-line look summary for the drill evidence marker."""
		return "/".join(f"{key}={self.appearance[key]}" for key in APPEARANCE_FIELDS)

	def _fashionDrillStep(self):
		"""Poll beat: grant costume 1, paint the sample look, wear it, then
		run the not-owned deny probe. On a replayed (restarted) boot the
		persisted wardrobe skips the grant/set/wear arms straight to the
		deny probe -- DONE with no COSTUME GAIN/WEAR or APPEARANCE SET
		before it is itself the persistence anchor."""
		if self.databaseID == 0:
			return
		self._fashionDrillTries = getattr(self, "_fashionDrillTries", 0) + 1
		if self._fashionDrillTries > SOCIAL_DRILL_TRIES:
			self.delTimer(self._fashionDrillTimerId)
			INFO_MSG(f"Avatar[{self.id}] FASHION DRILL GAVE UP owned={list(self.costumeList)}")
			return
		if 1 not in self.costumeList:
			self.grantCostume(1)
			return
		if not self._appearanceMatches(FASHION_DRILL_APPEARANCE):
			self.reqSetAppearance(dict(FASHION_DRILL_APPEARANCE))
			return
		if self.curCostume != 1:
			self.reqWearCostume(1)
			return
		self.reqWearCostume(7)
		if self.curCostume == 1:
			self.delTimer(self._fashionDrillTimerId)
			INFO_MSG(f"Avatar[{self.id}] FASHION DRILL DONE worn={self.curCostume} "
				f"owned={list(self.costumeList)} appearance={self._appearanceText()}")

	# ------------------------------------------------------------------
	# Mall face (DEMO-GAME-047): purchase bookkeeping + acceptance drill.
	# The catalog rows and stock live on the resident Mall entity (rank
	# singleton convention: exposed service methods carry no caller
	# identity, so every ask routes through _findMall and the replies
	# come back through the non-exposed onMallStockInfo / onMallBuyDone
	# relays). Gold and the bag are cell-authoritative (the bag component
	# flags are CELL_PUBLIC, 023 ruling) -- the spend itself settles in
	# the cell mallBuy face, this side only validates, routes and pushes
	# the receipt.
	# ------------------------------------------------------------------

	def _findMall(self):
		"""First resident Mall on this baseapp (None when the home group
		has not created one)."""
		for e in KBEngine.entities.values():
			if getattr(e, "className", "") == "Mall":
				return e
		return None

	def reqBuyGoods(self, goodsId):
		"""Exposed. (DEMO-GAME-047 buy a shelf row.) Unknown ids deny
		straight off the pure catalog; a known one books at most one
		in-flight purchase (the cell round trip is async) and forwards
		price/item to the cell face, which owns the gold deduct + bag
		grant and settles back through onMallBuyDone."""
		goods = mall.get_goods(goodsId)
		if goods is None:
			INFO_MSG(f"Avatar[{self.id}] MALL BUY DENY goodsId={goodsId} "
				f"reason=unknown-goods")
			if self.client is not None:
				self.client.onBuyResult(0, goodsId)
			return
		if getattr(self, "_mallPendingGoodsId", None) is not None:
			INFO_MSG(f"Avatar[{self.id}] MALL BUY DENY goodsId={goodsId} "
				f"reason=busy pending={self._mallPendingGoodsId}")
			return
		if self.cell is None:
			INFO_MSG(f"Avatar[{self.id}] MALL BUY SKIP goodsId={goodsId} "
				f"reason=no-cell")
			return
		self._mallPendingGoodsId = goodsId
		INFO_MSG(f"Avatar[{self.id}] MALL BUY goodsId={goodsId} "
			f"price={goods['price']} itemId={goods['itemId']}")
		self.cell.mallBuy(goodsId, goods["price"], goods["itemId"], 1)

	def reqMallGoods(self, goodsId):
		"""Exposed. (DEMO-GAME-047 shelf probe: one row's price+stock off
		the resident Mall, replied through onMallGoods.)"""
		mall_entity = self._findMall()
		if mall_entity is None:
			INFO_MSG(f"Avatar[{self.id}] MALL ASK SKIP goodsId={goodsId} "
				f"reason=no-mall")
			return
		mall_entity.mallAskStock(self.id, goodsId)

	def onMallStockInfo(self, goodsId, price, stock):
		"""Mall entity relay (Mall.mallAskStock): route the row to the
		client and record the drill's before/after stock bookends."""
		if self.client is not None:
			self.client.onMallGoods(goodsId, price, stock)
		if getattr(self, "_mallStockBefore", None) is None:
			self._mallStockBefore = stock
			INFO_MSG(f"Avatar[{self.id}] MALL STOCK BEFORE goodsId={goodsId} "
				f"price={price} stock={stock}")
		elif getattr(self, "_mallStockAfter", None) is None:
			self._mallStockAfter = stock
			INFO_MSG(f"Avatar[{self.id}] MALL STOCK AFTER goodsId={goodsId} "
				f"price={price} stock={stock}")

	def onMallBuyDone(self, goodsId, ok):
		"""Cell settle relay (mallBuy): a paid purchase decrements the
		Mall shelf, then the client receipt fires. A settle whose goodsId
		no longer matches the booked one is stale (a fresh drill cycle
		re-armed meanwhile) and only logs."""
		if getattr(self, "_mallPendingGoodsId", None) != goodsId:
			INFO_MSG(f"Avatar[{self.id}] MALL SETTLE STALE goodsId={goodsId} "
				f"ok={ok} pending={getattr(self, '_mallPendingGoodsId', None)}")
			return
		self._mallPendingGoodsId = None
		if ok:
			mall_entity = self._findMall()
			if mall_entity is not None:
				mall_entity.mallConsume(self.id, goodsId)
			else:
				INFO_MSG(f"Avatar[{self.id}] MALL CONSUME SKIP goodsId={goodsId} "
					f"reason=no-mall")
		if self.client is not None:
			self.client.onBuyResult(1 if ok else 0, goodsId)
		# Drill bookkeeping: a paid good-A buy closes the buy stage; a
		# denied good-A buy stays open (the stage re-arms funding and
		# retries). The good-B probe records whatever happened -- deny
		# (0) is the expected anchor, an unexpected success shows as
		# deny=1 in the DONE line honestly.
		if goodsId == MALL_DRILL_GOOD_A and ok:
			self._mallBuyResult = 1
		elif goodsId == MALL_DRILL_GOOD_A:
			INFO_MSG(f"Avatar[{self.id}] MALL BUY RETRY goodsId={goodsId} "
				f"reason=buy-denied")
		elif goodsId == MALL_DRILL_GOOD_B:
			self._mallDenyResult = 1 if ok else 0
		INFO_MSG(f"Avatar[{self.id}] MALL BUY DONE goodsId={goodsId} ok={ok}")

	def reqMallDrill(self):
		"""Exposed. (DEMO-GAME-047 acceptance: seed -> stock before ->
		buy -> deny probe -> stock after, all anchors on one base stage
		machine; armed from the bots onEnterWorld -- the mail window
		never fires on a DB_RESET boot, a 2026-12-06 real-machine
		finding.)"""
		INFO_MSG(f"Avatar[{self.id}] MALL DRILL ARMED")
		self._mallDrillTries = 0
		self._mallStockBefore = None
		self._mallBuyResult = None
		self._mallDenyResult = None
		self._mallStockAfter = None
		self._mallSeedDone = False
		self._mallBuyArmed = False
		self._mallPendingGoodsId = None
		self._mallDrillTimerId = self.addTimer(SOCIAL_DRILL_POLL_SECS, SOCIAL_DRILL_POLL_SECS, TIMER_MALL_DRILL)

	def _mallDrillStep(self):
		"""Poll beat: one action per beat, each gated on its record still
		being missing so late receipts never double-fire. The Mall shelf
		is process-resident (rank-mgr convention): every boot re-seeds the
		rows, so a replayed boot shows a fresh MALL SEEDED and re-runs the
		same chain off the re-seeded gold -- the honest persistence scope
		is the def comment on Mall.goods."""
		if self.databaseID == 0:
			return
		self._mallDrillTries += 1
		if self._mallDrillTries > SOCIAL_DRILL_TRIES:
			self.delTimer(self._mallDrillTimerId)
			INFO_MSG(f"Avatar[{self.id}] MALL DRILL GAVE UP "
				f"buy={self._mallBuyResult} deny={self._mallDenyResult} "
				f"stockBefore={self._mallStockBefore} stockAfter={self._mallStockAfter}")
			return
		if not self._mallSeedDone:
			self._mallSeedDone = True
			if self.cell is not None:
				self.cell.mallSeedGold(MALL_DRILL_SEED_GOLD)
			return
		if self._mallStockBefore is None:
			self.reqMallGoods(MALL_DRILL_GOOD_A)
			return
		if self._mallBuyResult is None:
			# Fund on the beat right before each attempt: parallel
			# drills (equip ladder) drain gold continuously, so a seed
			# sent beats earlier is spent elsewhere before the buy
			# lands (2026-12-06 leg finding: seeded 1000, buy saw
			# have=60). A deny re-arms and retries next beat.
			if not self._mallBuyArmed:
				self._mallBuyArmed = True
				if self.cell is not None:
					self.cell.mallSeedGold(MALL_DRILL_SEED_GOLD)
				return
			self._mallBuyArmed = False
			self.reqBuyGoods(MALL_DRILL_GOOD_A)
			return
		if self._mallDenyResult is None:
			self.reqBuyGoods(MALL_DRILL_GOOD_B)
			return
		if self._mallStockAfter is None:
			self.reqMallGoods(MALL_DRILL_GOOD_A)
			return
		self.delTimer(self._mallDrillTimerId)
		INFO_MSG(f"Avatar[{self.id}] MALL DRILL DONE buy={self._mallBuyResult} "
			f"deny={self._mallDenyResult} seed={MALL_DRILL_SEED_GOLD} "
			f"stockBefore={self._mallStockBefore} stockAfter={self._mallStockAfter}")

	def reqFriendDrill(self):
		"""Exposed. (DEMO-GAME-045 acceptance: mutual add with the
		deterministic partner; the roster persists for the restart leg --
		a re-run on the restarted boot earns the already-friend DENY, which
		is itself in-band proof the roster survived. The add fires from the
		first poll beat with a real databaseID: the mail window can beat
		the fresh-avatar writeToDB, and roster rows must carry real dbids.)"""
		self._friendDrillTries = 0
		self._friendDrillTimerId = self.addTimer(SOCIAL_DRILL_POLL_SECS, SOCIAL_DRILL_POLL_SECS, TIMER_FRIEND_DRILL)

	def _friendDrillStep(self):
		"""Poll beat: skip beats until databaseID is real; (re-)send the add
		while the mutual row is missing (a DENY for a partner whose dbid
		was still landing self-heals on the next beat); done once both
		rosters carry the mutual rows (telnet reads the same state; this
		line is the in-band receipt)."""
		if self.databaseID == 0:
			return
		self._friendDrillTries = getattr(self, "_friendDrillTries", 0) + 1
		other = self._drillOtherAvatar()
		if other is None:
			self.delTimer(self._friendDrillTimerId)
			INFO_MSG(f"Avatar[{self.id}] FRIEND DRILL GAVE UP (solo boot)")
			return
		if party_core.find_member(self.friendList, other.databaseID) is None:
			self.reqAddFriend(other.name)
			if self._friendDrillTries >= SOCIAL_DRILL_TRIES:
				self.delTimer(self._friendDrillTimerId)
				INFO_MSG(f"Avatar[{self.id}] FRIEND DRILL GAVE UP (rows never landed)")
			return
		self.delTimer(self._friendDrillTimerId)
		msg = (f"Avatar[{self.id}] FRIEND DRILL DONE mutual "
			f"a={self.name} b={other.name} rows={len(self.friendList)}")
		INFO_MSG(msg)

	def reqPartyDrill(self):
		"""Exposed. (DEMO-GAME-049 acceptance: the deterministic leader
		(min dbid) founds from the first poll beat with a real databaseID;
		everyone else polls for their invite -- two bots firing the drill
		in the same tick window would otherwise both createEntityLocally a
		Party (real-machine race shape: N drills -> N parties; the 12-03
		boot also founded dbid-0 parties when the mail window beat the
		fresh-avatar writeToDB, and a 0 field elects everyone). A founder
		fallback fires at the half-tries mark for solo/odd boots.)"""
		party = self._partyEntity()
		if party is not None:
			INFO_MSG(f"Avatar[{self.id}] PARTY DRILL already grouped id={party.id}")
			return
		self._partyDrillTries = 0
		self._partyDrillTimerId = self.addTimer(SOCIAL_DRILL_POLL_SECS, SOCIAL_DRILL_POLL_SECS, TIMER_PARTY_DRILL)

	def _partyDrillStep(self):
		"""Poll beat: skip beats until databaseID is real (the election is
		min-dbid and a 0 field would elect everyone); the leader founds on
		the first live beat, then invites one ungrouped avatar per tick;
		once the roster settles (full or no candidates), loot rule -> party
		chat -> start vote. Non-leaders wait for their invite (the bots
		face auto-accepts), founding their own party past half-tries."""
		if self.databaseID == 0:
			return
		self._partyDrillTries = getattr(self, "_partyDrillTries", 0) + 1
		party = self._partyEntity()
		if party is None:
			leader = self._drillLeader()
			elected = leader is not None and leader.databaseID == self.databaseID
			if elected and self._partyDrillTries == 1:
				self.reqCreateParty()
				return
			if not elected and self._partyDrillTries >= SOCIAL_DRILL_TRIES // 2:
				# Elected leader absent or stuck: fall back to founding.
				INFO_MSG(f"Avatar[{self.id}] PARTY DRILL founder fallback")
				self.reqCreateParty()
				return
			if self._partyDrillTries >= SOCIAL_DRILL_TRIES:
				self.delTimer(self._partyDrillTimerId)
				INFO_MSG(f"Avatar[{self.id}] PARTY DRILL GAVE UP (never joined)")
			return
		if not party_core.is_leader(party.members, self.databaseID):
			self.delTimer(self._partyDrillTimerId)
			INFO_MSG(f"Avatar[{self.id}] PARTY DRILL DONE (member seat, party={party.id})")
			return
		if party.state != party_core.STATE_FORMING:
			self.delTimer(self._partyDrillTimerId)
			INFO_MSG(f"Avatar[{self.id}] PARTY DRILL DONE (state={party.state})")
			return
		candidate = next((e for e in KBEngine.entities.values()
			if getattr(e, "className", "") == "Avatar"
			and getattr(e, "client", None) is not None
			and getattr(e, "_partyId", 0) == 0
			and party_core.find_member(party.members, e.databaseID) is None
			and getattr(e, "_pendingPartyInvite", None) is None), None)
		if candidate is not None and party_core.room_left(party.members) > 0:
			self.reqPartyInvite(candidate.id)
			return
		# Roster settled (solo party or all candidates grouped): loot rule
		# -> party chat -> unanimous start vote.
		self.delTimer(self._partyDrillTimerId)
		self.reqSetLootMode(party_core.LOOT_ROUND_ROBIN)
		self.reqChatMessage(chat.DEMO_CHAT_PARTY, "party-drill chat from %s" % self.name)
		self.reqPartyStart()
		msg = (f"Avatar[{self.id}] PARTY DRILL vote open party={party.id} "
			f"members={len(party.members)}")
		INFO_MSG(msg)

	def reqStrengthenEquip(self, equipDbid):
		"""Exposed. (DEMO-GAME-058 strengthen an equipment attempt.)
		The cost rides the cell bag channel (DEMO-GAME-073); the roll
		comes from the cultivation pure core (drills pin the roll through
		_strengthenPinnedRoll, production rolls uniformly). Success grows
		Equipment.strengthen, mirrors the roster entries, rewrites the
		tbl_ row, recomputes attrs and pushes onStrengthenResult(1, dbid);
		failure consumes the cost and pushes (0, dbid)."""
		equip = self._findOwnedEquip(equipDbid)
		if equip is None:
			DEBUG_MSG("Avatar[%i].reqStrengthenEquip: dbid=%i not local" % (self.id, equipDbid))
			return
		if self.cell is None:
			DEBUG_MSG("Avatar[%i].reqStrengthenEquip: no cell (not in space)" % self.id)
			return
		cost = cultivation.strengthen_cost(equip.strengthen)
		self._pendingStrengthenDbid = equipDbid
		self._pendingStrengthenCost = cost
		self._pendingStrengthenRate = cultivation.strengthen_success_rate(equip.strengthen)
		self.cell.equipSpendCost(EQUIP_TAG_STRENGTHEN, cost, 0, 0)

	def _settleStrengthen(self, ok):
		"""Strengthen continuation: the cost left the bag, roll and apply
		(see reqStrengthenEquip). Denied = the cost was short, nothing
		consumed; the receipt still lands so the client is never left
		waiting."""
		equipDbid = getattr(self, "_pendingStrengthenDbid", 0)
		if not ok:
			INFO_MSG("Avatar[%i] STRENGTHEN DENY dbid=%i reason=cost" % (self.id, equipDbid))
			if self.client is not None:
				self.client.onStrengthenResult(0, equipDbid)
			return
		equip = self._findOwnedEquip(equipDbid)
		if equip is None:
			# Entity vanished after the cost was paid: refund honestly.
			ERROR_MSG("Avatar[%i] STRENGTHEN dbid=%i vanished after cost, refunding" % (
				self.id, equipDbid))
			if self.cell is not None:
				self.cell.equipGrantCost(EQUIP_TAG_STRENGTHEN,
					getattr(self, "_pendingStrengthenCost", 0), 0, 0)
			return
		pinned = getattr(self, "_strengthenPinnedRoll", None)
		roll = pinned if pinned is not None else random.randint(0, 99)
		if cultivation.strengthen_roll(equip.strengthen, roll):
			equip.strengthen += 1
			equip.writeToDB()
			self._syncEquipRosterStrengthen(equipDbid, equip.strengthen)
			self.writeToDB()
			self._recomputeAttrs("strengthen dbid=%i level=%i" % (equipDbid, equip.strengthen))
			INFO_MSG("Avatar[%i] STRENGTHEN OK dbid=%i level=%i roll=%i rate=%i" % (
				self.id, equipDbid, equip.strengthen, roll,
				getattr(self, "_pendingStrengthenRate", 0)))
			if self.client is not None:
				self.client.onStrengthenResult(1, equipDbid)
		else:
			INFO_MSG("Avatar[%i] STRENGTHEN FAIL dbid=%i level=%i roll=%i rate=%i (cost consumed)" % (
				self.id, equipDbid, equip.strengthen, roll,
				getattr(self, "_pendingStrengthenRate", 0)))
			if self.client is not None:
				self.client.onStrengthenResult(0, equipDbid)

	def _syncEquipRosterStrengthen(self, equipDbid, strengthen):
		"""Mirror the equipment entity's strengthen level into both roster
		arrays (ARRAY<FIXED_DICT> entries rebuild by reassignment, the
		wear/unwear idiom; equipSlots is BASE_AND_CLIENT so worn levels
		sync to the client)."""
		def sync(roster):
			return [
				{"dbid": entry.get("dbid", 0),
				 "strengthen": strengthen if entry.get("dbid", 0) == equipDbid
				 else entry.get("strengthen", 0)}
				for entry in roster
			]
		self.equipSlots = sync(self.equipSlots)
		self.equipDepot = sync(self.equipDepot)


	def reqTemperBody(self):
		"""Exposed. (Cultivation.def BaseMethods; DEMO-GAME-055 tempering
		face.) Flesh strengthening entry: cost + roll on the base, the
		gold leg rides the cell bag channel (DEMO-GAME-073, tag 6). A
		chosen path is required (tempering is a cultivator's practice,
		the pure rule pins it). Success grows bodyLevel and reruns the
		attrs synthesis (tempering contribution doubles on the body
		path); failure consumes the cost. Production rolls uniformly,
		drills pin the roll through _temperPinnedRoll (058 shape)."""
		if self.path == 0:
			INFO_MSG(f"Avatar[{self.id}] TEMPER DENY reason=no-path "
			         f"bodyLevel={self.bodyLevel}")
			return
		if self.cell is None:
			DEBUG_MSG("Avatar[%i].reqTemperBody: no cell (not in space)" % self.id)
			return
		cost = cultivation.temper_cost(self.bodyLevel)
		self._pendingTemperCost = cost
		self._pendingTemperRate = cultivation.temper_success_rate(self.bodyLevel)
		self.cell.equipSpendCost(EQUIP_TAG_TEMPER, cost, 0, 0)

	def _settleTemper(self, ok):
		"""Tempering continuation (see reqTemperBody): the cost left the
		bag, roll and apply. Denied = the cost was short, nothing
		consumed. The receipt writes the drill bookkeeping slot (the mall
		lesson: a receipt face that forgets its record leaves the stage
		machine polling to the give-up cap)."""
		self._temperInFlight = False
		if not ok:
			INFO_MSG(f"Avatar[{self.id}] TEMPER DENY reason=cost "
			         f"bodyLevel={self.bodyLevel}")
			self._temperSettled = {"ok": 0, "level": self.bodyLevel}
			return
		pinned = getattr(self, "_temperPinnedRoll", None)
		roll = pinned if pinned is not None else random.randint(0, 99)
		self._temperPinnedRoll = None
		rate = getattr(self, "_pendingTemperRate", 0)
		if cultivation.temper_roll(self.bodyLevel, roll):
			self.bodyLevel += 1
			self.writeToDB()
			self._recomputeAttrs(f"temper bodyLevel={self.bodyLevel}")
			INFO_MSG(f"Avatar[{self.id}] TEMPER OK level={self.bodyLevel} "
			         f"roll={roll} rate={rate}")
			self._temperSettled = {"ok": 1, "level": self.bodyLevel,
			                       "roll": roll, "rate": rate}
		else:
			INFO_MSG(f"Avatar[{self.id}] TEMPER FAIL level={self.bodyLevel} "
			         f"roll={roll} rate={rate} (cost consumed)")
			self._temperSettled = {"ok": 0, "level": self.bodyLevel,
			                       "roll": roll, "rate": rate}

	def reqPathDrill(self):
		"""Exposed. (Cultivation.def BaseMethods, DEMO-GAME-055 acceptance:
		choose sword -> trait ATTRS anchor -> temper x3 pinned OK ->
		one pinned FAIL arm -> DONE, all on one base stage machine; armed
		from the bots onEnterWorld -- the mail window never fires on a
		DB_RESET boot, a 2026-12-06 real-machine finding.)"""
		INFO_MSG(f"Avatar[{self.id}] PATH DRILL ARMED path={self.path} "
		         f"bodyLevel={self.bodyLevel}")
		self._pathDrillTries = 0
		self._pathTemperDone = 0
		self._pathTemperArmed = False
		self._pathFailArmed = False
		self._pathFailDone = 0
		self._pathAttrsSeen = None
		self._temperSettled = None
		self._temperInFlight = False
		self._pathDrillTimerId = self.addTimer(
			PATH_DRILL_POLL_SECS, PATH_DRILL_POLL_SECS, TIMER_PATH_DRILL)

	def _pathDrillStep(self):
		"""Poll beat: one action per beat, each gated on its record still
		being missing so late receipts never double-fire. Gold is funded
		on the beat right before each temper attempt (the mall lesson:
		parallel drills drain the bag continuously)."""
		if self.databaseID == 0:
			return
		self._pathDrillTries += 1
		if self._pathDrillTries > SOCIAL_DRILL_TRIES:
			self.delTimer(self._pathDrillTimerId)
			self._pathDrillTimerId = None
			INFO_MSG(f"Avatar[{self.id}] PATH DRILL GAVE UP path={self.path} "
				f"bodyLevel={self.bodyLevel} tempers={self._pathTemperDone} "
				f"failArm={self._pathFailArmed}")
			return
		if self.path == 0:
			self.reqChoosePath(PATH_DRILL_PATH_ID)
			return
		if self._pathAttrsSeen is None:
			# Path chosen: the ATTRS SYNTH line above is the
			# attribute-effect anchor; snapshot the settled attrs so the
			# DONE line carries the numbers.
			self._pathAttrsSeen = dict(self.attrs)
			return
		if self._temperSettled is not None:
			settled = self._temperSettled
			self._temperSettled = None
			if settled.get("ok"):
				self._pathTemperDone += 1
			elif "roll" in settled and self._pathFailArmed:
				# The receipt carries a roll only when the attempt really
				# rolled; a bare ok=0 is a cost deny -- re-arm instead of
				# crediting the failure arm (honest bookkeeping).
				self._pathFailDone = 1
			else:
				self._pathTemperArmed = False
				self._pathFailArmed = False
				return
		if (self._pathTemperDone >= PATH_DRILL_TEMPERS
				and self._pathFailDone == 1):
			# Everything landed: the DONE line is pure evidence (no cell
			# needed) -- the party-dungeon limbo bots finish their whole
			# chain in the world window and must still close out even
			# once they sit cell-less.
			self.delTimer(self._pathDrillTimerId)
			self._pathDrillTimerId = None
			INFO_MSG(f"Avatar[{self.id}] PATH DRILL DONE path={self.path} "
				f"name={cultivation.PATH_NAMES.get(self.path, '?')} "
				f"bodyLevel={self.bodyLevel} tempers={self._pathTemperDone} "
				f"failArm={self._pathFailDone} "
				f"attrs={self._pathAttrsSeen}")
			return
		if self.cell is None:
			# A pending temper receipt dies with the cell (cell teardown
			# kills in-flight cell calls). Cell-less means the receipt can
			# never arrive: clear the slot so the machine re-requests
			# after re-entry. Everything bookkeeping-only ran above.
			self._temperInFlight = False
			return
		if self._temperInFlight:
			# A temper request is out there; wait for its receipt before
			# funding or firing another (one pending slot per flow).
			return
		if self._pathTemperDone < PATH_DRILL_TEMPERS:
			if not self._pathTemperArmed:
				self._pathTemperArmed = True
				self.cell.equipGrantCost(EQUIP_TAG_VIP_GOLD,
					PATH_DRILL_SEED_GOLD, 0, 0)
				return
			self._pathTemperArmed = False
			# Pin the roll to a success (0 < rate); literal ints, not
			# module constants -- the Rust flow engine does not resolve
			# module-constant value types and the Rust<->TS self-attr
			# parity test then splits (058 uses literals for the same
			# reason).
			self._temperPinnedRoll = 0
			self._temperInFlight = True
			self.reqTemperBody()
			return
		if getattr(self, "_pathFailDone", 0) == 0:
			if not self._pathFailArmed:
				self._pathFailArmed = True
				self.cell.equipGrantCost(EQUIP_TAG_VIP_GOLD,
					PATH_DRILL_SEED_GOLD, 0, 0)
				return
			# Failure arm: pin the roll above every rate (99 never passes).
			self._temperPinnedRoll = 99
			self._temperInFlight = True
			self.reqTemperBody()
			return

	def reqReincarnateDrill(self):
		"""Exposed. (Cultivation.def BaseMethods, DEMO-GAME-056 acceptance:
		kill beats hammer the cell with one lethal receiveDamage per beat
		until death lands -> the samsara push -> the bots confirm ->
		settlement -> DONE, all on one base stage machine; armed from the
		bots onEnterWorld, the only window that fires on a DB_RESET boot.)"""
		INFO_MSG(f"Avatar[{self.id}] REINC DRILL ARMED "
		         f"reincarnations={self.reincarnations} bodyLevel={self.bodyLevel}")
		self._reincDrillTries = 0
		self._reincDrillRun = self.reincarnations
		self._reincDrillTimerId = self.addTimer(
			REINC_DRILL_POLL_SECS, REINC_DRILL_POLL_SECS, TIMER_REINC_DRILL)

	def _reincDrillStep(self):
		"""Poll beat: kill while alive, otherwise watch the run counter.
		The counter alone closes the drill (DONE is pure evidence and is
		emitted before any cell gate -- the dungeon-limbo lesson)."""
		if self.databaseID == 0:
			return
		self._reincDrillTries += 1
		if self._reincDrillTries > SOCIAL_DRILL_TRIES:
			self.delTimer(self._reincDrillTimerId)
			self._reincDrillTimerId = None
			INFO_MSG(f"Avatar[{self.id}] REINC DRILL GAVE UP "
				f"reincarnations={self.reincarnations} "
				f"run-before={self._reincDrillRun} cell={self.cell is not None}")
			return
		if self.reincarnations > self._reincDrillRun:
			self.delTimer(self._reincDrillTimerId)
			self._reincDrillTimerId = None
			INFO_MSG(f"Avatar[{self.id}] REINC DRILL DONE "
				f"run={self.reincarnations} exp={self.experience} "
				f"realm={self.realm} bodyLevel={self.bodyLevel}")
			return
		# Wait for the 055 path drill to disarm so the final DB row shape
		# stays deterministic (tempered body first, fresh body after).
		if getattr(self, "_pathDrillTimerId", None) is not None:
			return
		if self.cell is not None:
			self.cell.receiveDamage(REINC_DRILL_DAMAGE, self.id)

	def reqSeizeBodyDrill(self):
		"""Exposed. (Cultivation.def BaseMethods, DEMO-GAME-057 acceptance:
		one self-target refusal probe -> auto-pick seize attempts until
		one lands -> verdict receipts -> DONE, all on one base stage
		machine; armed from the bots onEnterWorld, the only window that
		fires on a DB_RESET boot.)"""
		INFO_MSG(f"Avatar[{self.id}] SEIZE DRILL ARMED realm={self.realm} "
		         f"dbid={self.databaseID}")
		self._seizeDrillTries = 0
		self._seizeRefusalProbed = False
		self._seizeRefusedSeen = False
		self._seizeOkSeen = False
		self._seizeDrillTimerId = self.addTimer(
			SEIZE_DRILL_POLL_SECS, SEIZE_DRILL_POLL_SECS, TIMER_SEIZE_DRILL)

	def _seizeDrillStep(self):
		"""Poll beat: after the 055/056 drills disarm (their kill beats
		would fight this flow), fire one self-target refusal probe, then
		auto-seize attempts. The counter alone closes the drill (DONE is
		pure evidence and is emitted before any cell gate -- the
		dungeon-limbo lesson); a successful seize leaves this base
		bodiless by design (the soul migrated, the old body died)."""
		if self.databaseID == 0:
			return
		if self._seizeRefusedSeen and self._seizeOkSeen:
			self.delTimer(self._seizeDrillTimerId)
			self._seizeDrillTimerId = None
			INFO_MSG(f"Avatar[{self.id}] SEIZE DRILL DONE "
				f"refused={self._seizeRefusedSeen} ok={self._seizeOkSeen} "
				f"seizedByDbid={self.seizedByDbid} cell={self.cell is not None}")
			return
		# Wait for the earlier drills to disarm so the kill beats never
		# fight this flow (the inter-drill ordering lesson). Waiting is
		# free: the tries budget only counts live attempts, otherwise
		# the cap expires behind these gates long before the 055/056
		# kill grinds finish (the 2026-12-06 leg-A finding -- all ten
		# drills gave up while still gated).
		if getattr(self, "_pathDrillTimerId", None) is not None:
			return
		if getattr(self, "_reincDrillTimerId", None) is not None:
			return
		if self.cell is None:
			return
		self._seizeDrillTries += 1
		if self._seizeDrillTries > SOCIAL_DRILL_TRIES:
			self.delTimer(self._seizeDrillTimerId)
			self._seizeDrillTimerId = None
			INFO_MSG(f"Avatar[{self.id}] SEIZE DRILL GAVE UP "
				f"refused={self._seizeRefusedSeen} ok={self._seizeOkSeen} "
				f"cell={self.cell is not None}")
			return
		if not self._seizeRefusalProbed:
			# Deterministic refusal anchor: seizing one's own body is
			# refused on the cell gates and the refusal receipt (0)
			# answers back through onSeizeVerdict.
			self._seizeRefusalProbed = True
			self.cell.reqSeizeBody(self.id)
			return
		self.cell.reqSeizeBodyRelay(0, self.databaseID, self.name, self.realm)

	def onSeizeBodyGated(self, targetId):
		"""(Cultivation.def BaseMethods, DEMO-GAME-057) The cell distance
		gate passed on the frozen client entry (reqSeizeBody): hand the
		chosen target back down with this base's identity (bases own
		dbid/name/realm; the cell face carries none of them)."""
		if self.cell is None:
			return
		self.cell.reqSeizeBodyRelay(targetId, self.databaseID, self.name,
			self.realm)

	def onSeizeVictim(self, attackerEntityId, attackerDbid, attackerName):
		"""(Cultivation.def BaseMethods, DEMO-GAME-057) The victim cell
		gates passed: only this face owns seizedByDbid, so the apply
		lives here. An occupied body refuses; a live one is marked and
		the verdict hops back through the victim cell (the base face
		cannot reach other bases)."""
		if self.seizedByDbid != 0:
			if self.cell is not None:
				self.cell.seizeVerdictRelay(attackerEntityId, 0)
			return
		self.seizedByDbid = attackerDbid
		msg = "Avatar[%i] BODY SEIZED by dbid=%i name=%s (soul migration)" % (
			self.id, attackerDbid, attackerName)
		INFO_MSG(msg)
		if self.client is not None:
			self.client.onBodySeized(attackerDbid, attackerName)
		if self.cell is not None:
			self.cell.seizeVerdictRelay(attackerEntityId, 1)

	def onSeizeVerdict(self, verdict):
		"""(Cultivation.def BaseMethods, DEMO-GAME-057) The challenge
		verdict answers back to the challenger base: push the receipt,
		and on success kill the old body. The kill is a direct cell
		teardown, not a death -- receiveDamage never fires, so
		onAvatarDead (the samsara flow) is never entered: body seizing
		dodges rebirth. No respawn timer follows; the base stays
		bodiless because the soul now lives in the seized body."""
		if verdict == 1:
			self._seizeOkSeen = True
			INFO_MSG("Avatar[%i] SEIZE OK (soul migrated; old body dies, "
				"samsara bypassed)" % self.id)
			if self.client is not None:
				self.client.onSeizeResult(1)
			if self.cell is not None:
				self.destroyCellEntity()
		else:
			self._seizeRefusedSeen = True
			INFO_MSG("Avatar[%i] SEIZE REFUSED (gate on the target face)" % self.id)
			if self.client is not None:
				self.client.onSeizeResult(0)

	# ------------------------------------------------------------------
	# Dao companion (DEMO-GAME-052): a proposal travels cell (distance)
	# -> proposer base (realm + already-bound gates) -> victim base (owns
	# the pending proposal state) -> victim cell (victim-side gates). Only
	# the bases own partnerDbid/partnerName and the pending proposal, so
	# the binding itself happens here. Bases may call bases directly
	# (self.base is the base on this face); the cell relays are only for
	# the cell-side distance/victim gates.
	# ------------------------------------------------------------------

	def _daoLog(self, line):
		"""One evidence line for the dao flow (INFO plus the mirror)."""
		INFO_MSG(f"Avatar[{self.id}] {line}")
		Evidence.log(f"DAO {line}")

	def _clearDaoPending(self, proposalId=None):
		current = int(getattr(self, "pendingProposalId", 0) or 0)
		if proposalId is not None and current != int(proposalId):
			return False
		self.pendingProposerDbid = 0
		self.pendingProposerName = ""
		self.pendingProposalId = 0
		self._daoPendingAt = 0.0
		return True

	def _daoCallDbid(self, dbid, methodName, args, callback=None):
		"""Call a declared base method on the active Avatar owning dbid.
		createEntityFromDBID returns a remote EntityCall when another baseapp
		owns the live entity; its properties must never be read here."""
		def onLoaded(baseRef, loadedDbid, wasActive):
			if baseRef is None:
				if callback is not None:
					callback(False)
				return
			if not wasActive:
				baseRef.destroy()
				if callback is not None:
					callback(False)
				return
			getattr(baseRef, methodName)(*args)
			if callback is not None:
				callback(True)
		KBEngine.createEntityFromDBID("Avatar", int(dbid), onLoaded)

	def _daoClearOutgoing(self, proposalId):
		if int(getattr(self, "_daoOutgoingToken", 0) or 0) != int(proposalId):
			return False
		self._daoOutgoingToken = 0
		self._daoOutgoingAt = 0.0
		return True

	def _daoNewProposalId(self):
		if (int(getattr(self, "partnerDbid", 0) or 0) != 0
				or self.cell is None or getattr(self, "_daoBindTxn", None) is not None):
			return 0
		current = int(getattr(self, "_daoOutgoingToken", 0) or 0)
		if current and time.time() - getattr(self, "_daoOutgoingAt", 0.0) < DAO_PROPOSAL_TTL_SECS:
			self._daoLog(f"PROPOSAL DENY dbid={self.databaseID} reason=pending "
				f"proposalId={current}")
			return 0
		self._daoOutgoingToken = 0
		proposalId = int(KBEngine.genUUID64())
		if proposalId == 0:
			self._daoLog(f"PROPOSAL DENY dbid={self.databaseID} reason=no-token")
			return 0
		self._daoOutgoingToken = proposalId
		self._daoOutgoingAt = time.time()
		return proposalId

	def onDaoProposalRequest(self, targetId):
		"""Client cell entry: mint the token before the first range check."""
		proposalId = self._daoNewProposalId()
		if proposalId:
			self.cell.reqDaoProposalGate(int(targetId), proposalId)

	def _daoStartProposal(self, targetId):
		proposalId = self._daoNewProposalId()
		if proposalId:
			self.cell.reqDaoProposalRelay(targetId, int(self.databaseID),
				str(self.name), int(getattr(self, "realm", 0) or 0), proposalId)

	def _daoArmBindTimeout(self):
		oldTimer = getattr(self, "_daoBindTimerId", None)
		if oldTimer is not None:
			self.delTimer(oldTimer)
		self._daoBindTimerId = self.addTimer(
			DAO_BIND_TIMEOUT_SECS, 0, TIMER_DAO_BIND_TIMEOUT)

	def _daoClearBindTxn(self, proposalId):
		txn = getattr(self, "_daoBindTxn", None)
		if txn is None or int(txn.get("token", 0)) != int(proposalId):
			return None
		timerId = getattr(self, "_daoBindTimerId", None)
		if timerId is not None:
			self.delTimer(timerId)
		self._daoBindTimerId = None
		self._daoBindTxn = None
		return txn

	def _daoReplyClient(self, proposalId, verdict):
		client = getattr(self, "client", None)
		if client is not None:
			client.onDaoPartnerReply(int(proposalId), int(verdict))

	def _daoAbortLocal(self, proposalId, reason, notifyPeer=True,
			reportPeer=True):
		txn = getattr(self, "_daoBindTxn", None)
		if txn is None or int(txn.get("token", 0)) != int(proposalId):
			return
		peerDbid = int(txn.get("peerDbid", 0))
		if int(getattr(self, "partnerDbid", 0) or 0) == peerDbid:
			self.partnerDbid = 0
			self.partnerName = ""
			self.writeToDB()
		self._daoClearBindTxn(proposalId)
		self._clearDaoPending(proposalId)
		self._daoClearOutgoing(proposalId)
		self._daoLog(f"BIND ABORT dbid={self.databaseID} proposalId={proposalId} "
			f"reason={reason}")
		self._daoReplyClient(proposalId, 0)
		if peerDbid and notifyPeer:
			self._daoCallDbid(peerDbid, "onDaoBindAbort",
				(int(proposalId), int(self.databaseID)))
		elif peerDbid and reportPeer:
			self._daoCallDbid(peerDbid, "onDaoVerdict",
				(int(proposalId), 0))

	def reqDaoPartnerReply(self, proposalId, a1):
		"""Accept or decline only the exact pending proposal shown to the
		client. The token prevents a delayed reply from answering a newer one."""
		proposalId = int(proposalId)
		verdict = int(a1)
		pendingId = int(getattr(self, "pendingProposalId", 0) or 0)
		proposerDbid = int(getattr(self, "pendingProposerDbid", 0) or 0)
		if proposalId == 0 or proposalId != pendingId or proposerDbid == 0:
			self._daoLog(f"REPLY DENY dbid={self.databaseID} reason=stale "
				f"proposalId={proposalId} pendingId={pendingId}")
			return
		if time.time() - getattr(self, "_daoPendingAt", 0.0) > DAO_PROPOSAL_TTL_SECS:
			self._clearDaoPending(proposalId)
			self._daoReplyClient(proposalId, 0)
			self._daoCallDbid(proposerDbid, "onDaoVerdict", (proposalId, 0))
			self._daoLog(f"REPLY DENY dbid={self.databaseID} reason=expired "
				f"proposalId={proposalId}")
			return
		if verdict != 1:
			self._clearDaoPending(proposalId)
			self._daoLog(f"DECLINE dbid={self.databaseID} proposerDbid={proposerDbid} "
				f"proposalId={proposalId}")
			self._daoReplyClient(proposalId, 0)
			self._daoCallDbid(proposerDbid, "onDaoVerdict", (proposalId, 0))
			return
		if (int(getattr(self, "partnerDbid", 0) or 0) != 0
				or getattr(self, "_daoBindTxn", None) is not None):
			self._clearDaoPending(proposalId)
			self._daoReplyClient(proposalId, 0)
			self._daoCallDbid(proposerDbid, "onDaoVerdict", (proposalId, 0))
			self._daoLog(f"REPLY DENY dbid={self.databaseID} reason=reserved-or-bound "
				f"proposalId={proposalId}")
			return
		self._daoPendingPhase = "preparing"
		self._daoBindTxn = {
			"token": proposalId, "peerDbid": proposerDbid,
			"peerName": str(getattr(self, "pendingProposerName", "") or ""),
			"phase": "preparing",
		}
		self._daoArmBindTimeout()
		self._daoCallDbid(proposerDbid, "onDaoBindPrepare",
			(proposalId, int(self.databaseID), str(self.name)),
			lambda ok: self._daoPrepareLookupDone(proposalId, ok))

	def _daoPrepareLookupDone(self, proposalId, ok):
		txn = getattr(self, "_daoBindTxn", None)
		if not ok and txn is not None and int(txn.get("token", 0)) == int(proposalId):
			self._daoAbortLocal(proposalId, "proposer-offline", False, False)

	def onDaoProposalGated(self, targetId, proposalId):
		"""Proposer base: after the cell range gate, relay the selected
		cell entity id and correlated token through the victim cell."""
		if int(getattr(self, "partnerDbid", 0) or 0) != 0:
			self._daoLog(f"PROPOSAL DENY dbid={self.databaseID} "
				f"reason=already-bound partnerDbid={self.partnerDbid}")
			return
		if self.cell is None:
			self._daoLog(f"PROPOSAL DENY dbid={self.databaseID} reason=bodiless")
			return
		self.cell.reqDaoProposalRelay(int(targetId), int(self.databaseID),
			str(self.name), int(getattr(self, "realm", 0) or 0), int(proposalId))

	def onDaoIncomingRefusal(self, proposerDbid, proposalId):
		"""Victim cell refusals route back by stable DBID, even when the
		proposer body belongs to another cellapp."""
		self._daoCallDbid(int(proposerDbid), "onDaoVerdict",
			(int(proposalId), 0))

	def onDaoProposalVictim(self, proposerEntityId, proposerDbid, proposerName,
			proposerRealm, proposalId):
		"""Victim base owns transient pending proposal state and its realm
		gate. A second pending proposal cannot replace the first client's token."""
		proposalId = int(proposalId)
		if (int(getattr(self, "partnerDbid", 0) or 0) != 0
				or getattr(self, "_daoBindTxn", None) is not None):
			self._daoCallDbid(int(proposerDbid), "onDaoVerdict",
				(int(proposalId), 0))
			self._daoLog(f"PROPOSAL DENY dbid={self.databaseID} reason=already-bound-or-reserved "
				f"proposerDbid={proposerDbid} proposalId={proposalId}")
			return
		pendingId = int(getattr(self, "pendingProposalId", 0) or 0)
		if pendingId:
			if pendingId != proposalId:
				self._daoCallDbid(int(proposerDbid), "onDaoVerdict",
					(int(proposalId), 0))
				self._daoLog(f"PROPOSAL DENY dbid={self.databaseID} reason=pending "
					f"proposalId={proposalId} pendingId={pendingId}")
			return
		if not dao.dao_allowed(int(proposerRealm),
				int(getattr(self, "realm", 0) or 0)):
			self._daoCallDbid(int(proposerDbid), "onDaoVerdict",
				(int(proposalId), 0))
			self._daoLog(f"PROPOSAL DENY dbid={self.databaseID} reason=realm "
				f"proposerRealm={proposerRealm} mine={self.realm} proposalId={proposalId}")
			return
		self.pendingProposerDbid = int(proposerDbid)
		self.pendingProposerName = str(proposerName)
		self.pendingProposalId = proposalId
		self._daoPendingAt = time.time()
		client = getattr(self, "client", None)
		if client is not None:
			client.onDaoProposal(proposalId, int(proposerDbid), str(proposerName))
		self._daoLog(f"PROPOSAL dbid={self.databaseID} name={self.name} "
			f"proposerDbid={proposerDbid} proposerName={proposerName} "
			f"proposalId={proposalId}")

	def onDaoBindPrepare(self, proposalId, peerDbid, peerName):
		"""Proposer-side reservation; this method runs on the baseapp that
		owns its outgoing proposal."""
		proposalId, peerDbid = int(proposalId), int(peerDbid)
		valid = (int(getattr(self, "_daoOutgoingToken", 0) or 0) == proposalId
			and time.time() - getattr(self, "_daoOutgoingAt", 0.0) <= DAO_PROPOSAL_TTL_SECS
			and int(getattr(self, "partnerDbid", 0) or 0) == 0
			and getattr(self, "_daoBindTxn", None) is None)
		if valid:
			self._daoBindTxn = {
				"token": proposalId, "peerDbid": peerDbid,
				"peerName": str(peerName), "phase": "prepared",
			}
			self._daoArmBindTimeout()
		self._daoCallDbid(peerDbid, "onDaoBindPrepared",
			(proposalId, int(self.databaseID), 1 if valid else 0),
			lambda ok: self._daoPrepareReplyLookupDone(proposalId, valid, ok))

	def _daoPrepareReplyLookupDone(self, proposalId, valid, ok):
		if not ok and valid:
			self._daoAbortLocal(proposalId, "recipient-offline", False, False)

	def onDaoBindPrepared(self, proposalId, proposerDbid, accepted):
		"""Recipient continues only when the proposer reserved this exact
		proposal; duplicate or delayed acknowledgements are ignored."""
		txn = getattr(self, "_daoBindTxn", None)
		if (txn is None or int(txn.get("token", 0)) != int(proposalId)
				or txn.get("phase") != "preparing"
				or int(txn.get("peerDbid", 0)) != int(proposerDbid)):
			return
		if int(accepted) != 1:
			self._daoAbortLocal(proposalId, "proposer-reserved-or-bound", False, True)
			return
		txn["phase"] = "committing"
		self._daoArmBindTimeout()
		self._daoCallDbid(proposerDbid, "onDaoBindCommit",
			(int(proposalId), int(self.databaseID), str(self.name)),
			lambda ok: self._daoCommitLookupDone(proposalId, ok))

	def _daoCommitLookupDone(self, proposalId, ok):
		txn = getattr(self, "_daoBindTxn", None)
		if not ok and txn is not None and int(txn.get("token", 0)) == int(proposalId):
			self._daoAbortLocal(proposalId, "proposer-commit-unreachable", True, False)

	def onDaoBindCommit(self, proposalId, peerDbid, peerName):
		"""Proposer commits its own side only after both bases reserved."""
		txn = getattr(self, "_daoBindTxn", None)
		if (txn is None or int(txn.get("token", 0)) != int(proposalId)
				or txn.get("phase") != "prepared"
				or int(txn.get("peerDbid", 0)) != int(peerDbid)
				or int(getattr(self, "_daoOutgoingToken", 0) or 0) != int(proposalId)):
			return
		txn["phase"] = "writing"
		self._daoArmBindTimeout()
		self.partnerDbid = int(peerDbid)
		self.partnerName = str(peerName)
		def onSaved(success, _entity):
			current = getattr(self, "_daoBindTxn", None)
			if current is None or int(current.get("token", 0)) != int(proposalId):
				return
			if not success:
				self.partnerDbid = 0
				self.partnerName = ""
				self.writeToDB()
				self._daoCallDbid(peerDbid, "onDaoBindCommitted",
					(int(proposalId), int(self.databaseID), 0))
				self._daoAbortLocal(proposalId, "proposer-write-failed", False, False)
				return
			current["phase"] = "awaiting-peer"
			self._daoArmBindTimeout()
			self._daoCallDbid(peerDbid, "onDaoBindCommitted",
				(int(proposalId), int(self.databaseID), 1))
			self._daoLog(f"BIND PREPARED dbid={self.databaseID} peerDbid={peerDbid} "
				f"proposalId={proposalId}")
		self.writeToDB(onSaved)

	def onDaoBindCommitted(self, proposalId, proposerDbid, success):
		"""Recipient writes its side only after the proposer's durable write
		callback succeeds, then sends the final outcome back."""
		txn = getattr(self, "_daoBindTxn", None)
		if (txn is None or int(txn.get("token", 0)) != int(proposalId)
				or txn.get("phase") != "committing"
				or int(txn.get("peerDbid", 0)) != int(proposerDbid)):
			return
		if int(success) != 1:
			self._daoAbortLocal(proposalId, "proposer-write-failed", False, False)
			return
		txn["phase"] = "writing"
		self._daoArmBindTimeout()
		self.partnerDbid = int(proposerDbid)
		self.partnerName = str(txn.get("peerName", ""))
		def onSaved(saved, _entity):
			current = getattr(self, "_daoBindTxn", None)
			if current is None or int(current.get("token", 0)) != int(proposalId):
				return
			if not saved:
				self.partnerDbid = 0
				self.partnerName = ""
				self.writeToDB()
				self._daoAbortLocal(proposalId, "recipient-write-failed", True, False)
				return
			self._daoClearBindTxn(proposalId)
			self._clearDaoPending(proposalId)
			self._daoReplyClient(proposalId, 1)
			self._daoLog(f"BIND dbid={self.databaseID} name={self.name} "
				f"partnerDbid={proposerDbid} proposalId={proposalId}")
			self._daoCallDbid(proposerDbid, "onDaoBindFinished",
				(int(proposalId), int(self.databaseID), 1))
		self.writeToDB(onSaved)

	def onDaoBindFinished(self, proposalId, recipientDbid, success):
		"""Final proposer receipt; only a matching in-flight transaction can
		complete or compensate its own persistent half."""
		txn = getattr(self, "_daoBindTxn", None)
		if (txn is None or int(txn.get("token", 0)) != int(proposalId)
				or txn.get("phase") != "awaiting-peer"
				or int(txn.get("peerDbid", 0)) != int(recipientDbid)):
			return
		if int(success) == 1:
			self._daoClearBindTxn(proposalId)
			self._daoClearOutgoing(proposalId)
			self._daoBoundSeen = True
			self._daoLog(f"BIND OK proposerDbid={self.databaseID} "
				f"proposalId={proposalId}")
			self._daoReplyClient(proposalId, 1)
			return
		if int(getattr(self, "partnerDbid", 0) or 0) == int(recipientDbid):
			self.partnerDbid = 0
			self.partnerName = ""
			self.writeToDB()
		self._daoClearBindTxn(proposalId)
		self._daoClearOutgoing(proposalId)
		self._daoRefusedSeen = True
		self._daoReplyClient(proposalId, 0)

	def onDaoBindAbort(self, proposalId, peerDbid):
		"""Remote participant aborted a matching transient bind reservation."""
		txn = getattr(self, "_daoBindTxn", None)
		if (txn is None or int(txn.get("token", 0)) != int(proposalId)
				or int(txn.get("peerDbid", 0)) != int(peerDbid)):
			return
		if int(getattr(self, "partnerDbid", 0) or 0) == int(peerDbid):
			self.partnerDbid = 0
			self.partnerName = ""
			self.writeToDB()
		self._daoClearBindTxn(proposalId)
		self._clearDaoPending(proposalId)
		self._daoClearOutgoing(proposalId)
		self._daoReplyClient(proposalId, 0)

	def _daoBindTimeoutStep(self, timerId):
		if timerId != getattr(self, "_daoBindTimerId", None):
			return
		txn = getattr(self, "_daoBindTxn", None)
		if txn is None:
			self._daoBindTimerId = None
			return
		if txn.get("phase") == "awaiting-peer":
			self._daoLog(f"BIND WAIT dbid={self.databaseID} "
				f"proposalId={txn['token']} reason=peer-receipt")
			self._daoArmBindTimeout()
			return
		self._daoAbortLocal(txn["token"], "timeout", True, False)

	def onDaoVerdict(self, proposalId, verdict):
		"""Correlated proposer receipt for a decline or a cell/base gate."""
		proposalId, verdict = int(proposalId), int(verdict)
		if int(getattr(self, "_daoOutgoingToken", 0) or 0) != proposalId:
			return
		self._daoClearOutgoing(proposalId)
		if verdict == 1:
			self._daoBoundSeen = True
			self._daoLog(f"BIND OK proposerDbid={self.databaseID} proposalId={proposalId}")
		else:
			self._daoRefusedSeen = True
			self._daoLog(f"REFUSED proposerDbid={self.databaseID} proposalId={proposalId}")
		self._daoReplyClient(proposalId, verdict)

	# ---- Dao companion acceptance drill (DEMO-GAME-052) ----

	def reqDaoPartnerDrill(self):
		"""One-shot acceptance drill; repeated bot callbacks leave the
		existing timer and stage state intact."""
		if getattr(self, "_daoDrillTimerId", None) is not None:
			return
		self._daoDrillTries = 0
		self._daoProbeDone = False
		self._daoRefusedSeen = False
		self._daoBoundSeen = False
		self._daoDrillTimerId = self.addTimer(
			DAO_DRILL_POLL_SECS, DAO_DRILL_POLL_SECS, TIMER_DAO_DRILL)
		self._daoLog(f"DRILL ARMED account={self.id} dbid={self.databaseID}")

	def _daoDrillStep(self):
		"""One poll beat: refusal probe, leader proposal, then the DONE
		lines land BEFORE any cell gate (pure forensics, no cell needed).
		Tries increment only after every wait gate (waiting is free)."""
		if int(getattr(self, "databaseID", 0)) == 0:
			return
		if not self._daoProbeDone:
			self._daoProbeDone = True
			if self.cell is not None:
				self.cell.reqDaoProposal(int(self.id))
		if int(getattr(self, "partnerDbid", 0) or 0) != 0:
			self._daoLog(f"DRILL DONE account={self.id} "
				f"dbid={self.databaseID} partnerDbid={self.partnerDbid} "
				f"partnerName={self.partnerName} already=1")
			self.delTimer(self._daoDrillTimerId)
			self._daoDrillTimerId = None
			return
		if self._daoBoundSeen:
			self._daoLog(f"DRILL DONE account={self.id} "
				f"dbid={self.databaseID} partnerDbid={self.partnerDbid} "
				f"partnerName={self.partnerName} bind=1")
			self.delTimer(self._daoDrillTimerId)
			self._daoDrillTimerId = None
			return
		if self._daoLeader():
			# No wait on the earlier stage machines: their kill beats are
			# safe here (a bodiless proposer has no cell gate, the victim
			# side refuses a seized body, and a bound proposer is skipped
			# by _daoLeader), while waiting deadlocks pairing -- the 056
			# dungeon-limbo base keeps its seize timer armed forever, so a
			# leader gated on "seize disarmed" proposes never.
			# The free target is picked HERE (only the base sees
			# partnerDbid -- it is BASE_AND_CLIENT, not visible on the
			# cell), and its cell entity id rides down; the cell cannot
			# auto-pick without seeing who is already bound.
			if self.cell is not None:
				targetId = self._daoFreeTarget()
				if targetId != 0:
					self._daoStartProposal(targetId)
			self._daoDrillTries += 1
		if self._daoDrillTries >= SOCIAL_DRILL_TRIES:
			self._daoLog(f"DRILL GAVE UP account={self.id} "
				f"dbid={self.databaseID} tries={self._daoDrillTries} "
				f"partnerDbid={getattr(self, 'partnerDbid', 0)} "
				f"refusedSeen={self._daoRefusedSeen}")
			self.delTimer(self._daoDrillTimerId)
			self._daoDrillTimerId = None

	def _daoFreeTarget(self):
		"""Cell entity id of the lowest-dbid free OTHER Avatar that owns a
		cell (0 when the roster has no free peer left). Only the base
		knows partnerDbid, so the pick happens here; the cell matches the
		id from entitiesInRange."""
		cand = [e for e in KBEngine.entities.values()
			if getattr(e, "className", "") == "Avatar"
			and int(getattr(e, "databaseID", 0)) != 0
			and int(getattr(e, "partnerDbid", 0) or 0) == 0
			and e is not self
			and getattr(e, "cell", None) is not None]
		if not cand:
			return 0
		t = min(cand, key=lambda e: int(e.databaseID))
		return int(t.cell.id)

	def _daoLeader(self):
		"""Sequential pairing: the proposer is the lowest-dbid free Avatar
		that still owns a cell, so each beat pairs one more couple off until
		the roster is exhausted. A bodiless base (a dungeon-limbo or
		soul-migrated body) cannot propose -- it has no cell gate -- so it
		is skipped rather than stalling the queue behind it."""
		free = [e for e in KBEngine.entities.values()
			if getattr(e, "className", "") == "Avatar"
			and int(getattr(e, "databaseID", 0)) != 0
			and int(getattr(e, "partnerDbid", 0) or 0) == 0
			and getattr(e, "cell", None) is not None]
		if not free:
			return False
		return min(free, key=lambda e: int(e.databaseID)) is self

	def reqTradeCancel(self, a1):
		trade = self._activeTrade(a1)
		if trade is not None:
			trade.onTradeCancel(self.databaseID)

	def reqTradeConfirm(self, a1):
		trade = self._activeTrade(a1)
		if trade is not None:
			trade.onTradeConfirm(self.databaseID)

	def reqTradeLock(self, a1):
		trade = self._activeTrade(a1)
		if trade is not None:
			trade.onTradeLock(self.databaseID)

	def reqTradeReply(self, a1, a2):
		trade = self._activeTrade(a1)
		if trade is not None:
			trade.onTradeReply(self.databaseID, a2)

	def reqTradeSetOffer(self, a1, a2):
		trade = self._activeTrade(a1)
		if trade is not None:
			trade.onTradeSetOffer(self.databaseID, a2)

	def _activeTrade(self, tradeId):
		"""Resolve only the session linked to this Avatar and its dbid."""
		if isinstance(tradeId, bool) or not isinstance(tradeId, int) or tradeId <= 0:
			return None
		trade = KBEngine.entities.get(tradeId)
		if (trade is None or getattr(trade, "className", "") != "Trade"
				or getattr(self, "tradeId", 0) != tradeId
				or int(self.databaseID) not in
					(int(getattr(trade, "initiatorDbid", 0)),
					 int(getattr(trade, "acceptorDbid", 0)))):
			return None
		return trade

	def onTradeInviteRequested(self, targetEntityId, targetName):
		"""Cell distance-gated invite relay; create a transient session."""
		if (getattr(self, "tradeId", 0) or getattr(self, "cell", None) is None
				or self.client is None
				or int(getattr(self, "databaseID", 0) or 0) <= 0):
			return
		target = KBEngine.entities.get(targetEntityId)
		if (target is None or getattr(target, "className", "") != "Avatar"
				or target is self or getattr(target, "tradeId", 0)
				or getattr(target, "cell", None) is None
				or target.client is None
				or int(getattr(target, "databaseID", 0) or 0) <= 0):
			return
		trade = KBEngine.createEntityLocally("Trade", {
			"initiatorDbid": self.databaseID,
			"initiatorName": self.name,
			"acceptorDbid": target.databaseID,
			"acceptorName": targetName,
			"initiatorOffers": [],
			"acceptorOffers": [],
		})
		if trade is None:
			WARNING_MSG("Avatar[%i] TRADE INVITE failed to create session" % self.id)
			return
		self.tradeId = trade.id
		target.tradeId = trade.id
		trade._notify(1, self.databaseID)
		if target.client is not None:
			target.client.onTradeInvite(trade.id, self.name, self.databaseID)
		INFO_MSG("Avatar[%i] TRADE INVITE id=%i target=%i" % (
			self.id, trade.id, target.databaseID))

	def onTradeSettled(self, tradeId, ok):
		"""Cell transaction receipt forwarded to the transient coordinator."""
		trade = self._activeTrade(tradeId)
		if trade is not None:
			trade.onTradeSettled(self.databaseID, ok)

	def reqTurnInBounty(self, a1):
		"""Avatar base Base face declared in Avatar.def; implementation lands
		with its own DEMO-GAME batch (engine checkDefMethod needs
		the name and signature to exist)."""
		if (isinstance(a1, bool) or not isinstance(a1, int)
				or a1 <= 0 or a1 != getattr(self, "acceptedBountyId", 0)):
			self._pushBountyResult(BOUNTY_RESULT_FAILED,
				a1 if isinstance(a1, int) and not isinstance(a1, bool) else 0)
			return
		bounty = self._bountyByDbid(a1)
		if (bounty is None or bounty.status != 2
				or int(bounty.acceptorDbid) != int(self.databaseID)
				or self.cell is None):
			self._pushBountyResult(BOUNTY_RESULT_FAILED, a1)
			return
		bounty.status = 3  # durable claim reservation before crediting gold
		self._bountyPayoutPending = a1

		def onReserved(success, saved):
			if not success:
				self._bountyPayoutPending = 0
				bounty.status = 2
				bounty.writeToDB()
				self._pushBountyResult(BOUNTY_RESULT_FAILED, a1)
				return
			saved.broadcastBoard()
			self.cell.bountyPay(saved.databaseID, saved.rewardGold)

		bounty.writeToDB(onReserved, 1)

	def reqWearCostume(self, costumeId):
		"""Exposed. (Fashion.def, DEMO-GAME-054) Wear one owned costume
		(0 = take off). costumeList is BASE+Persistent ownership;
		curCostume is BASE_AND_CLIENT+Persistent (ALL_CLIENTS would make
		the slot cell-owned and invisible to this base-side setter, a
		2026-12-06 real-machine finding) so the owning client sees the
		worn one and both survive restart through the tbl_Avatar row on
		writeToDB."""
		if costumeId != 0 and costumeId not in self.costumeList:
			DEBUG_MSG(f"Avatar[{self.id}].reqWearCostume: costume {costumeId} "
				f"not owned (list={list(self.costumeList)})")
			return
		self.curCostume = costumeId
		self.writeToDB()
		INFO_MSG(f"Avatar[{self.id}] COSTUME WEAR id={costumeId} "
			f"owned={list(self.costumeList)}")

	def grantCostume(self, costumeId):
		"""Server-side acquisition face (DEMO-GAME-054): add one costume
		to the wardrobe and push the receipt. Already-owned ids are a
		no-op (the push only fires on first gain); shop/activity sources
		hook here in their own batches."""
		if costumeId in self.costumeList:
			return
		self.costumeList.append(costumeId)
		self.writeToDB()
		if self.client is not None:
			self.client.onCostumeGained(costumeId)
		INFO_MSG(f"Avatar[{self.id}] COSTUME GAIN id={costumeId} "
			f"owned={list(self.costumeList)}")

	def reqWearTitle(self, titleId):
		"""Exposed. (DEMO-GAME-051 wear a title.) 0 clears the displayed
		title; any other value must be an owned titleList entry. curTitle
		is BASE_AND_CLIENT+Persistent, so the wear reaches the client and
		survives restart through the tbl_ row on writeToDB."""
		if titleId != 0 and titleId not in self.titleList:
			DEBUG_MSG("Avatar[%i].reqWearTitle: title %i not owned (list=%s)" % (
				self.id, titleId, list(self.titleList)))
			return
		self.curTitle = titleId
		self.writeToDB()
		INFO_MSG("Avatar[%i] TITLE WEAR id=%i owned=%s" % (
			self.id, titleId, list(self.titleList)))
