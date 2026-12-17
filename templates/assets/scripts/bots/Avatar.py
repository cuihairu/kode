# -*- coding: utf-8 -*-
# Avatar client-side entity in the bots process (headless players):
# created by the bots process once the server hands the client over
# via giveClientTo.
#
# Four engine facts (all proven on the real machine):
# 1) The bots process has no KBEngine.entities module face and client
#    entities have no self.entities either (bots only registers the
#    "bots" module, bots.cpp:180; the entities descriptor lives on
#    ClientObjectBase, not the script Entity) -- the client cannot
#    enumerate targets on its own.
# 2) Client entities in the bots process have no script timer face
#    (bots.out "assertion failed: g_pApp ... at: addTimer") -- every
#    action must be callback-driven.
# 3) Cell-side self.client depends on the witness chain
#    (cellapp/entity.cpp pyGetClientEntityCall) and is always None in
#    the bots process on the real machine -- cell->client direct push
#    is a dead end; client pushes must relay through the base
#    (onRadarPush BaseMethods -> base.client).
# 4) client_lib moveToPoint (client_lib/entity.cpp:29) is accepted but
#    its 0.1s ScriptCallbacks timer never pumps in the bots process
#    (real machine: no onMoveOver/onMoveFailure after the call) --
#    client-side movement is a dead end; walking is server-authoritative:
#    reqGoto (exposed) -> cell moveToPoint, position syncs back via the
#    view.
# Hence the server radar model: ping the nearest alive monster on
# entering + push the attacker position on being hit (relayed via the
# base onMonsterNear); headless players reqGoto toward the target and
# reqAttack once close -- the full loop login -> create avatar -> move
# -> attack -> kill rewards -> level up -> death/respawn runs without
# Unity.
import KBEngine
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
from DemoConsts import DEMO_ATTACK_RANGE


class Avatar(KBEngine.Entity):
	def __init__(self):
		KBEngine.Entity.__init__(self)
		self.lastTargetId = 0
		self.aiMoving = False
		self.realmUpCount = 0
		INFO_MSG(f"bots Avatar[{self.id}] client entity created, pos={getattr(self, 'position', None)}")
		msg = f"bots Avatar[{self.id}] client entity created (entity sync), pos={getattr(self, 'position', None)}"
		INFO_MSG(msg)

	def _fightAt(self, monsterId, x, z):
		"""Radar target: reqAttack once in range (exposed cell method),
		reqGoto for server-authoritative walking when far."""
		if monsterId != self.lastTargetId:
			msg = f"bots Avatar[{self.id}] target Monster[{monsterId}] radar=({x:.1f},{z:.1f})"
			INFO_MSG(msg)
			self.lastTargetId = monsterId
			# Retarget resets walking: cell-face calls fired inside the login sync
			# window are dropped by the engine (real machine: the reqGoto sent
			# right on entering missed 10/10); the next radar push re-sends it.
			self.aiMoving = False
		# DEMO-GAME-023 combat-driven cultivation pump: radar pushes are the
		# only reliable client-side heartbeat in the bots process (real-machine
		# findings: onEnterWorld never fires, onHPChanged is a non-property
		# callback that never triggers, onLevelUp only beats on kills); each
		# push calls reqPractice, 20 exp per push crosses the REALM_EXP
		# threshold -> REALM UP. The base entitycall is None on client
		# entities created locally (training stubs), hence the guard.
		if self.base is not None:
			self.base.reqPractice()
		dist = ((self.position.x - x) ** 2 + (self.position.z - z) ** 2) ** 0.5
		if dist <= DEMO_ATTACK_RANGE:
			self.aiMoving = False
			if self.cell is not None:
				self.cell.reqAttack(monsterId)
			return
		if not self.aiMoving:
			self.aiMoving = True
			msg = (f"bots Avatar[{self.id}] move toward Monster[{monsterId}] "
				f"from ({self.position.x:.1f},{self.position.z:.1f}) dist={dist:.1f}")
			INFO_MSG(msg)
			# Engine evidence: client_lib moveToPoint is driven by a 0.1s
			# ScriptCallbacks timer that never pumps in the bots process (real
			# machine: no onMoveOver/onMoveFailure after the call); client-side
			# movement is a dead end, so walking is server-authoritative:
			# reqGoto (exposed) -> cell moves toward the radar target via
			# moveToPoint (client orders, server moves, view syncs back).
			if self.cell is not None:
				self.cell.reqGoto()

	def onMonsterNear(self, x, z, monsterId):
		"""
		Client method.(Avatar.def ClientMethods; server radar push: attacker
		position when this entity takes a hit)
		"""
		self._fightAt(monsterId, x, z)

	def onEnterWorld(self):
		"""
		KBEngine method.(client entity entered the world: gameplay loop start)
		"""
		msg = f"bots Avatar[{self.id}] onEnterWorld pos=({self.position.x:.1f},{self.position.z:.1f})"
		INFO_MSG(msg)
		# DEMO-GAME-023 bot loop kick-off: cultivation starts with the first
		# practice call; onHPChanged keeps pumping per damage tick so the
		# realm threshold is reached inside the run window.
		if self.base is not None:
			self.base.reqPractice()
			# DEMO-GAME-053/054 fashion drill: arm on every world entry --
			# fresh boots run grant -> set -> wear -> deny, replayed boots
			# (DB_RESET=0) skip straight to the deny probe off the
			# persisted wardrobe, which is itself the persistence anchor.
			# (The onMailList arm stays as a second path; the one-shot
			# guard dedupes. The mail window never fires on a DB_RESET
			# boot -- tbl_Mail exists only once a mail is written and the
			# mail drill sits at realmUpCount 4, a 2026-12-06 real-machine
			# finding.)
			self.base.reqFashionDrill()
		# DEMO-GAME-047 mall drill: same onEnterWorld arm (mail-window
		# drills never fire on a DB_RESET boot, the 2026-12-06 finding) --
		# seed -> stock before -> buy -> deny probe -> stock after, all
		# anchors on the base stage machine; onBuyResult/onMallGoods are
		# the receipts.
		if self.base is not None and not getattr(self, "_mallDrillFired", False):
			self._mallDrillFired = True
			self.base.reqMallDrill()
		# DEMO-GAME-055 path drill: same onEnterWorld arm -- choose ->
		# trait attrs anchor -> temper x3 pinned OK -> one pinned FAIL ->
		# DONE on the base stage machine; a replayed boot (DB_RESET=0)
		# skips the choose off the persisted path/bodyLevel, which is
		# itself the persistence anchor.
		if self.base is not None and not getattr(self, "_pathDrillFired", False):
			self._pathDrillFired = True
			self.base.reqPathDrill()
		# DEMO-GAME-056 reincarnation drill: same onEnterWorld arm --
		# kill beats -> death -> samsara push -> this client confirms via
		# onReincarnateStart -> settlement resets the body; the replayed
		# boot (DB_RESET=0) starts from the persisted run counter, which
		# is itself the restart-persistence anchor.
		if self.base is not None and not getattr(self, "_reincDrillFired", False):
			self._reincDrillFired = True
			self.base.reqReincarnateDrill()
		# DEMO-GAME-057 body-seize drill: same onEnterWorld arm -- a
		# self-target refusal probe then auto-pick seize attempts; the
		# drill machine waits for the 055/056 drills to disarm, and a
		# successful seize leaves this client's own entity bodiless (the
		# soul migrated into the victim), which is the success shape.
		if self.base is not None and not getattr(self, "_seizeDrillFired", False):
			self._seizeDrillFired = True
			self.base.reqSeizeBodyDrill()
		# DEMO-GAME-052 dao-companion drill: same onEnterWorld arm -- a
		# self-target refusal probe then, once the free-roster leader, a
		# proposal to the nearest peer that the victim auto-accepts (a
		# headless player has no UI to decline). The pair binds on both
		# bases' persistent partner slots and the replay boot keeps them.
		if self.base is not None and not getattr(self, "_daoDrillFired", False):
			self._daoDrillFired = True
			self.base.reqDaoPartnerDrill()

	def onMoveOver(self, controllerId, userarg):
		"""
		KBEngine method.(client moveToPoint arrived,
		client_lib/moveto_point_handler.cpp:54; strike the last radar target
		on arrival if still locked).
		"""
		self.aiMoving = False
		msg = f"bots Avatar[{self.id}] arrived ({self.position.x:.1f},{self.position.z:.1f})"
		INFO_MSG(msg)
		if self.lastTargetId and self.cell is not None:
			self.cell.reqAttack(self.lastTargetId)

	def onMoveFailure(self, controllerId, userarg):
		"""
		KBEngine method.(client move failed: target lost etc., reset walking)
		"""
		self.aiMoving = False
		msg = (f"bots Avatar[{self.id}] move FAILED "
			f"(pos={self.position.x:.1f},{self.position.z:.1f})")
		INFO_MSG(msg)

	def onLevelUp(self, newLevel):
		"""
		Client method.(Avatar.def ClientMethods)
		DEMO-GAME-023: kill cadence doubles as a practice pump beat.
		DEMO-GAME-034: every fifth level fires the quest drill trigger
		(one-shot on the base side; the poll timer drives the legs).
		"""
		msg = f"bots Avatar[{self.id}] onLevelUp level={newLevel}"
		INFO_MSG(msg)
		if self.base is not None:
			self.base.reqPractice()
			if newLevel % 5 == 0:
				self.base.reqQuestDrill()
				# DEMO-GAME-035: same cadence, the NPC drill (talk ->
				# world offer -> hall board post -> delivery).
				self.base.reqNpcDrill()

	def onRealmUp(self, realm):
		"""
		Client method.(Avatar.def ClientMethods, cultivation DEMO-GAME-011)
		DEMO-GAME-023 chain: first breakthrough places the formation;
		second fires the founder's sect chat (roster long settled by then).
		"""
		self.realmUpCount += 1
		msg = f"bots Avatar[{self.id}] onRealmUp realm={realm} count={self.realmUpCount}"
		INFO_MSG(msg)
		if self.realmUpCount == 1:
			if self.base is not None:
				self.base.reqPlaceFormation("gather", self.position.x, self.position.z)
		elif self.realmUpCount == 2 and getattr(self, "sectId", 0):
			# No fixed-name founder test (bot names carry dynamic client ids,
			# 023 real-machine finding): chat on the second breakthrough while
			# already in a sect, the broadcast reaches every member client.
			if self.base is not None:
				self.base.reqSectChat("sect-demo is open, fellow cultivators")
		elif self.realmUpCount == 3 and getattr(self, "sectId", 0):
			# DEMO-GAME-033 rank drill: every bot asks, the founder's one-shot
			# runs the canned promote/dept/demote/kick/invite sequence over the
			# real roster; non-leaders get the DENY evidence line instead.
			if self.base is not None:
				self.base.reqSectRankDrill()
		elif self.realmUpCount == 4:
			# DEMO-GAME-037 mail drill: no sect dependency, fires on the
			# pure cultivation cadence (one-shot per completed run).
			if self.base is not None:
				self.base.reqMailDrill()

	def onFormationPlaced(self, kind, formationId):
		"""
		Client method.(Avatar.def ClientMethods, DEMO-GAME-023 chain)
		After the formation receipt: adopt pet + forge talisman + join sect
		(join-or-found, see the sect branch comment below).
		"""
		msg = f"bots Avatar[{self.id}] onFormationPlaced kind={kind} fid={formationId}"
		INFO_MSG(msg)
		if self.base is None:
			return
		self.base.reqAdoptPet(f"pet-{getattr(self, 'name', self.id)}")
		self.base.reqForgeTalisman()
		# 024: sect assignment is back to the 023 join-or-found pattern (all
		# request by name, whoever exhausts retries founds, the unique-name
		# gate guarantees a single winner; explicit founder-name tests have
		# no stable name left to key on). Already in a sect (sectId restored
		# by the DB read on reboot) skips it -- the sectId round trip is
		# itself an acceptance anchor.
		if not getattr(self, "sectId", 0):
			self.base.reqJoinSectByName("sect-demo")

	def onPetAdopted(self, petDbid):
		"""
		Client method.(Avatar.def ClientMethods, DEMO-GAME-023 chain)
		Adopt receipt -> summon beside (the assist anchor is the cell-side
		Pet ASSIST INFO_MSG).
		"""
		msg = f"bots Avatar[{self.id}] onPetAdopted dbid={petDbid} -> summon"
		INFO_MSG(msg)
		if self.base is not None:
			self.base.reqSummonPet(petDbid)

	def onTalismanGained(self, talismanDbid):
		"""
		Client method.(Avatar.def ClientMethods, DEMO-GAME-023 chain)
		Forge receipt -> use at once (the AOE anchor is the cell-side
		useTalismanBlast).
		"""
		msg = f"bots Avatar[{self.id}] onTalismanGained dbid={talismanDbid} -> use"
		INFO_MSG(msg)
		if self.base is not None:
			self.base.reqUseTalisman(talismanDbid)

	def onHPChanged(self, hp):
		"""
		Client method.(Avatar.def ClientMethods)
		"""
		DEBUG_MSG(f"bots Avatar.onHPChanged: {hp}")
		if hp > 0:
			# DEMO-GAME-023: combat-driven cultivation pump (per damage tick)
			if self.base is not None:
				self.base.reqPractice()
			if not self.aiMoving and self.cell is not None:
				# strike back at the last radar target on each hit (melee range)
				self.cell.reqAttack(self.lastTargetId)

	def onSectChat(self, sender, text):
		"""Sect channel push (DEMO-GAME-019/023): real implementation for the
		stub declared above; anchor proves cross-entity roster broadcast."""
		msg = f"bots Avatar[{self.id}] SECT CHAT from={sender} text={text}"
		INFO_MSG(msg)

	def onCaravanResult(self, result, taskDbid):
		INFO_MSG("bots Avatar[%i] CARAVAN RESULT code=%i task=%i" % (
			self.id, result, taskDbid))

	def onTaskAccepted(self, taskDbid, defId):
		"""Quest push (DEMO-GAME-034): accept receipt."""
		msg = f"bots Avatar[{self.id}] TASK ACCEPTED task={taskDbid} def={defId}"
		INFO_MSG(msg)

	def onTaskProgress(self, taskDbid, progress, goal):
		"""Quest push (DEMO-GAME-034): progress heartbeat; progress==goal
		marks the task ready for delivery."""
		msg = (f"bots Avatar[{self.id}] TASK PROGRESS task={taskDbid} "
			f"progress={progress}/{goal}{' READY' if progress >= goal else ''}")
		INFO_MSG(msg)

	def onTaskDelivered(self, taskDbid, gold, exp, itemId, itemCount):
		"""Quest push (DEMO-GAME-034): delivery summary (the reward
		numbers are the reward-to-account anchor)."""
		msg = (f"bots Avatar[{self.id}] TASK DELIVERED task={taskDbid} "
			f"reward gold={gold} exp={exp} item={itemId}x{itemCount}")
		INFO_MSG(msg)

	def onQuestBoardUpdated(self, count):
		"""Quest push (DEMO-GAME-034): sect board change broadcast."""
		msg = f"bots Avatar[{self.id}] QUEST BOARD updated postings={count}"
		INFO_MSG(msg)

	def onNpcSeen(self, npcId, kind):
		"""NPC presence push (DEMO-GAME-035, NpcTalker face): fire the
		exposed talk face once per seen NPC -- bots has no remote-entity
		enumeration, so the base-side scan relay is the discovery face
		and the own-cell exposed call (NPC id as the argument, the
		reqAttack shape) is the interaction face."""
		msg = f"bots Avatar[{self.id}] NPC SEEN npc={npcId} kind={kind}"
		INFO_MSG(msg)
		if self.cell is not None:
			self.cell.reqTalkNpc(npcId)

	def onNpcTalk(self, npcId, text):
		"""NPC dialogue push (DEMO-GAME-035): the catalog text body
		relayed through the Avatar base (cell -> base -> client)."""
		msg = f"bots Avatar[{self.id}] NPC TALK npc={npcId} text={text}"
		INFO_MSG(msg)

	def onMailHeader(self, mailDbid, sender, title, state, hasAttach):
		"""Mailbox header push (DEMO-GAME-037, MailUser.def): one row per
		fetched mail; the unread row drives the drill claim leg."""
		msg = (f"bots Avatar[{self.id}] MAIL HEADER dbid={mailDbid} "
			f"from={sender} title={title} state={state} attach={hasAttach}")
		INFO_MSG(msg)

	def onMailList(self, total, unread):
		"""Mailbox summary push (DEMO-GAME-037, MailUser.def): login pull
		+ drill poll beat. The login pull is the one stable callback
		window a bots session owns (023: no bots timers, callback-driven
		only), so the mailbox drill fires right here: the avatar is
		alive, the channel is quiet (no combat burst), and client->base
		calls on one channel are processed in order -- the drill cannot
		collide with the 036 arena teardown the way level-up moments do
		(037 real-machine finding: 62 Illegal-access rejections)."""
		msg = f"bots Avatar[{self.id}] MAIL LIST total={total} unread={unread}"
		INFO_MSG(msg)
		if self.base is not None and not getattr(self, "_mailDrillFired", False):
			self._mailDrillFired = True
			self.base.reqMailDrill()
		if self.base is not None and not getattr(self, "_containerDrillFired", False):
			self._containerDrillFired = True
			self.base.reqContainerDrill()
		# DEMO-GAME-039 skill drill: same login-pull window, own one-shot
		# guard -- learn/cast/capacity anchors run on the base stage
		# machine independently of the container drill.
		if self.base is not None and not getattr(self, "_skillDrillFired", False):
			self._skillDrillFired = True
			self.base.reqSkillDrill()
		# DEMO-GAME-040 activity drill: same login-pull window, own
		# one-shot guard -- open/kill/close/baseline anchors run on the
		# base stage machine off the kill receipts.
		if self.base is not None and not getattr(self, "_activityDrillFired", False):
			self._activityDrillFired = True
			self.base.reqActivityDrill()
		# DEMO-GAME-044/045/049 social drills: same login-pull window, own
		# one-shot guards -- chat/friend fire immediately, the party drill
		# runs join-or-found and the elected leader drives invites+vote.
		if self.base is not None and not getattr(self, "_chatDrillFired", False):
			self._chatDrillFired = True
			self.base.reqChatDrill()
		if self.base is not None and not getattr(self, "_friendDrillFired", False):
			self._friendDrillFired = True
			self.base.reqFriendDrill()
		if self.base is not None and not getattr(self, "_partyDrillFired", False):
			self._partyDrillFired = True
			self.base.reqPartyDrill()
		# DEMO-GAME-073/060/058/048 equip drill: same login-pull window,
		# own one-shot guard -- deposit/withdraw/forge/wear/strengthen/
		# gem anchors run on the base stage machine off the cell channel.
		if self.base is not None and not getattr(self, "_equipDrillFired", False):
			self._equipDrillFired = True
			self.base.reqEquipDrill()
		# DEMO-GAME-051 title drill: same window, own one-shot guard --
		# practice to the realm milestone, the grant push + wear anchors
		# ride the base stage machine.
		if self.base is not None and not getattr(self, "_titleDrillFired", False):
			self._titleDrillFired = True
			self.base.reqTitleDrill()
		# DEMO-GAME-053/054 fashion drill: same window, own one-shot
		# guard -- grant/appearance/wear/deny anchors run on the base
		# stage machine; onCostumeGained is the grant receipt.
		if self.base is not None and not getattr(self, "_fashionDrillFired", False):
			self._fashionDrillFired = True
			INFO_MSG(f"bots Avatar[{self.id}] FASHION DRILL ARMED")
			self.base.reqFashionDrill()
		# DEMO-GAME-041 ranking drill: same login-pull window, own
		# one-shot guard -- submit/top/self anchors run synchronously
		# against the resident redis boards (no stage machine needed).
		if self.base is not None and not getattr(self, "_rankDrillFired", False):
			self._rankDrillFired = True
			self.base.reqRankDrill()

	def onMailResult(self, op, mailDbid, ok, reason):
		"""Mailbox settlement push (DEMO-GAME-037, MailUser.def): sent /
		claimed / deleted receipts and honest DENY reasons."""
		msg = (f"bots Avatar[{self.id}] MAIL RESULT op={op} dbid={mailDbid} "
			f"ok={ok} reason={reason}")
		INFO_MSG(msg)

	def onContainerOpened(self, tier, capacity, slots, summary):
		"""Container open push (DEMO-GAME-038, ContainerKeeper.def): the
		bots anchors read the tier, slot count and summary straight off
		this receipt (open/replay faces)."""
		msg = (f"bots Avatar[{self.id}] CONTAINER OPENED tier={tier} "
			f"capacity={capacity} slots={slots} [{summary}]")
		INFO_MSG(msg)

	def onContainerResult(self, op, tier, ok, reason):
		"""Container settlement push (DEMO-GAME-038, ContainerKeeper.def):
		opened / stored / taken receipts and honest DENY reasons."""
		msg = (f"bots Avatar[{self.id}] CONTAINER RESULT op={op} tier={tier} "
			f"ok={ok} reason={reason}")
		INFO_MSG(msg)

	def onActivityAnnouncement(self, activityId, text):
		"""Activity banner relay (DEMO-GAME-040, ActivityGoer.def)."""
		msg = (f"bots Avatar[{self.id}] ACTIVITY ANNOUNCEMENT "
		       f"id={activityId} text={text}")
		INFO_MSG(msg)

	def onActivityReward(self, activityId, gold):
		"""Activity close-time reward receipt (DEMO-GAME-040)."""
		msg = (f"bots Avatar[{self.id}] ACTIVITY REWARD "
		       f"id={activityId} gold={gold}")
		INFO_MSG(msg)

	def onDayReset(self, dayIndex):
		"""Periodic reset relay (DEMO-GAME-071, ActivityGoer.def)."""
		msg = (f"bots Avatar[{self.id}] DAY RESET day={dayIndex}")
		INFO_MSG(msg)

	def onWeekReset(self, weekIndex):
		"""Periodic reset relay (DEMO-GAME-071, ActivityGoer.def)."""
		msg = (f"bots Avatar[{self.id}] WEEK RESET week={weekIndex}")
		INFO_MSG(msg)

	def onRankBoard(self, board, total, rows):
		"""Top-n board rows (DEMO-GAME-041, RankGoer.def)."""
		msg = (f"bots Avatar[{self.id}] RANK BOARD board={board} "
		       f"total={total} rows=[{rows}]")
		INFO_MSG(msg)

	def onRankSelf(self, board, rank, total, score):
		"""Self rank receipt (DEMO-GAME-041, RankGoer.def)."""
		msg = (f"bots Avatar[{self.id}] RANK SELF board={board} rank={rank} "
		       f"total={total} score={score}")
		INFO_MSG(msg)

	def onBodySeized(self, a1, a2):
		"""Seizure push on the victim (Cultivation.def ClientMethods,
		DEMO-GAME-057): another soul took over this body (dbid + name);
		the body keeps serving until its own death, which lifts the mark
		on reincarnation."""
		msg = (f"bots Avatar[{self.id}] BODY SEIZED by dbid={a1} "
		       f"name={a2}")
		INFO_MSG(msg)

	def onBountyPosted(self, bountyDbid, posterName, description,
			rewardGold, status, killProgress):
		INFO_MSG("bots Avatar[%i] BOUNTY BOARD id=%i status=%i progress=%i/%i "
			"reward=%i poster=%s desc=%s" % (
			self.id, bountyDbid, status, killProgress, 1,
			rewardGold, posterName, description))

	def onBountyResult(self, result, bountyDbid):
		INFO_MSG("bots Avatar[%i] BOUNTY RESULT result=%i id=%i" % (
			self.id, result, bountyDbid))

	def onBuyResult(self, result, goodsId):
		"""Mall purchase receipt push (Shopper.def ClientMethods,
		DEMO-GAME-047): ok=1 gold deducted + item landed + shelf stock
		decremented; ok=0 is the deny path (reason on the base/cell
		evidence markers)."""
		msg = (f"bots Avatar[{self.id}] MALL BUY RESULT goodsId={goodsId} "
			f"result={result}")
		INFO_MSG(msg)

	def onMallGoods(self, goodsId, price, stock):
		"""Mall shelf row push (Shopper.def ClientMethods, DEMO-GAME-047):
		price+stock of one catalog row; the drill pins its stock
		before/after bookends on these receipts."""
		msg = (f"bots Avatar[{self.id}] MALL GOODS goodsId={goodsId} "
			f"price={price} stock={stock}")
		INFO_MSG(msg)

	def onChatMessage(self, msg):
		"""Chat push (DEMO-GAME-044, Social.def): the routed CHAT_MSG dict;
		senderDbid=0 marks server-originated system/marquee rows."""
		msg = (f"bots Avatar[{self.id}] CHAT ch={msg.get('channel')} "
			f"from={msg.get('senderName') or 'SERVER'} "
			f"dbid={msg.get('senderDbid')} text={msg.get('content')}")
		INFO_MSG(msg)

	def onCostumeGained(self, costumeId):
		"""Costume grant receipt push (Fashion.def ClientMethods,
		DEMO-GAME-054): the wardrobe grew; the wear leg follows from the
		fashion drill on the base stage machine."""
		msg = f"bots Avatar[{self.id}] COSTUME GAINED costumeId={costumeId}"
		INFO_MSG(msg)

	def onDaoPartnerReply(self, proposalId, verdict):
		"""Dao companion outcome receipt (Social.def ClientMethods):
		proposalId correlates the reply with the exact prompt."""
		msg = (f"bots Avatar[{self.id}] DAO REPLY ok={verdict} "
			f"proposalId={proposalId} partner={self.partnerDbid}")
		INFO_MSG(msg)

	def onDaoProposal(self, proposalId, proposerDbid, proposerName):
		"""Incoming dao companion proposal; bots echo its token when
		auto-accepting so a delayed reply cannot answer a newer prompt."""
		msg = (f"bots Avatar[{self.id}] DAO PROPOSAL from={proposerName} "
			f"dbid={proposerDbid} proposalId={proposalId} -> accept")
		INFO_MSG(msg)
		if self.base is not None:
			self.base.reqDaoPartnerReply(proposalId, 1)

	def onDungeonReady(self, spaceIndex):
		"""Dungeon-open push (DEMO-GAME-049, Partier.def): the Party base
		has created the instance and relayed every member in."""
		msg = f"bots Avatar[{self.id}] DUNGEON READY spaceIndex={spaceIndex}"
		INFO_MSG(msg)


	def onPartyInvite(self, leaderDbid, leaderName, partyId):
		"""Party invite push (DEMO-GAME-049, Partier.def): headless players
		auto-accept -- the drill leader needs a yes without a human."""
		msg = (f"bots Avatar[{self.id}] PARTY INVITE from={leaderName} "
			f"dbid={leaderDbid} party={partyId} -> accept")
		INFO_MSG(msg)
		if self.base is not None:
			self.base.reqPartyReply(partyId, 1)

	def onPartyRoster(self, members):
		"""Party roster push (DEMO-GAME-049, Partier.def): the base relay
		bumps its own counter; this line is the client receipt."""
		msg = (f"bots Avatar[{self.id}] PARTY ROSTER "
			f"{[(m.get('dbid'), m.get('role')) for m in members]}")
		INFO_MSG(msg)

	def onPartyStartVote(self, partyId):
		"""Start-vote push (DEMO-GAME-049, Partier.def): auto-consent --
		the dungeon opens only on the unanimous roster."""
		msg = f"bots Avatar[{self.id}] PARTY VOTE party={partyId} -> yes"
		INFO_MSG(msg)
		if self.base is not None:
			self.base.reqPartyStartReply(partyId, 1)

	def onRankedResult(self, won, points):
		INFO_MSG("bots Avatar[%i] RANKED RESULT won=%i points=%i" % (
			self.id, won, points))

	def onRankedMatchFound(self, spaceId):
		"""Ranked queue pairing receipt (DEMO-GAME-059)."""
		INFO_MSG("bots Avatar[%i] RANKED MATCH FOUND space=%i" % (
			self.id, spaceId))

	def onReincarnateStart(self, a1):
		"""Samsara push (Cultivation.def ClientMethods, DEMO-GAME-056):
		death reached this client and the flow awaits consent -- confirm
		immediately (the settlement is server-side; the fresh body rides
		the property updates)."""
		INFO_MSG(f"bots Avatar[{self.id}] REINCARNATE START run={a1} -> reqReincarnate")
		if self.base is not None:
			self.base.reqReincarnate()


	def onSeizeResult(self, a1):
		"""Seize verdict receipt (Cultivation.def ClientMethods,
		DEMO-GAME-057): 1 = the soul migrated into the victim body (the
		old body dies server-side, samsara bypassed), 0 = a gate on the
		target face refused (distance / realm / already occupied /
		self-target probe)."""
		msg = f"bots Avatar[{self.id}] SEIZE RESULT ok={a1}"
		INFO_MSG(msg)

	def onStrengthenResult(self, result, equipDbid):
		"""Strengthen receipt push (Equip.def ClientMethods, DEMO-GAME-058):
		1 = success (the roster mirror carries the new level), 0 = failed
		or denied (cost consumed on a failed roll, nothing consumed on a
		deny)."""
		msg = (f"bots Avatar[{self.id}] STRENGTHEN RESULT result={result} "
			f"equipDbid={equipDbid}")
		INFO_MSG(msg)

	def onTitleGained(self, titleId):
		"""Title grant receipt push (Social.def ClientMethods,
		DEMO-GAME-051): a realm milestone crossed; the wear leg follows
		from the title drill."""
		msg = f"bots Avatar[{self.id}] TITLE GAINED titleId={titleId}"
		INFO_MSG(msg)

	def onTradeEvent(self, tradeId, event, actorDbid, state, lockMask,
			confirmMask, initiatorOffers, acceptorOffers):
		"""Record the server-authoritative trade state for headless runs."""
		INFO_MSG("bots Avatar[%i] TRADE EVENT id=%i event=%i actor=%i state=%i "
			"locks=%i confirms=%i left=%s right=%s" % (
			self.id, tradeId, event, actorDbid, state, lockMask, confirmMask,
			list(initiatorOffers), list(acceptorOffers)))

	def onTradeInvite(self, tradeId, initiatorName, initiatorDbid):
		"""Accept a server-issued trade invite in deterministic bot runs."""
		INFO_MSG("bots Avatar[%i] TRADE INVITE id=%i from=%s(%i)" % (
			self.id, tradeId, initiatorName, initiatorDbid))
		if getattr(self, "base", None) is not None:
			self.base.reqTradeReply(tradeId, 1)

	def onMazeMatchFound(self, spaceId, players):
		INFO_MSG("BOT MAZE MATCH FOUND space=%i players=%i" % (spaceId, players))

	def onMazeResult(self, rank, gold):
		INFO_MSG("BOT MAZE RESULT rank=%i gold=%i" % (rank, gold))

	def onChallengeStarted(self, mode, spaceId):
		INFO_MSG("BOT CHALLENGE STARTED mode=%i space=%i" % (mode, spaceId))

	def onChallengeResult(self, mode, rank, reward, firstClear):
		INFO_MSG("BOT CHALLENGE RESULT mode=%i rank=%i gold=%i first=%i" % (
			mode, rank, reward, firstClear))

	def onAchievementUnlocked(self, achievementId):
		INFO_MSG("BOT ACHIEVEMENT UNLOCKED id=%i" % achievementId)

	def onAchievementBook(self, rows):
		INFO_MSG("BOT ACHIEVEMENT BOOK count=%i" % len(rows))

	def onFirstRechargeResult(self, ok, gold):
		INFO_MSG("BOT FIRST RECHARGE ok=%i gold=%i" % (ok, gold))

	def onMonthlyCardResult(self, ok, untilDay):
		INFO_MSG("BOT MONTHLY CARD ok=%i until=%i" % (ok, untilDay))

	def onMonthlyRewardResult(self, ok, gold):
		INFO_MSG("MONTHLY REWARD RESULT ok=%i gold=%i" % (ok, gold))
