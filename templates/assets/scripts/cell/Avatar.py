# -*- coding: utf-8 -*-
import KBEngine
import time
import cultivation
import trading
import npcs
import skills
import maze_brawl
from KBEDebug import *

import Evidence
import KBEDebug
import dao


def INFO_MSG(*args):
	# Real-machine evidence mirror (drill acceptance legs): the engine
	# INFO stream is not observable on this build, so every INFO line
	# on this face also appends to $KBE_DEMO_EVIDENCE
	# (common/Evidence.py). Degrades to plain INFO when unset.
	Evidence.log(" ".join(str(a) for a in args))
	KBEDebug.INFO_MSG(*args)
from DemoConsts import DEMO_ATTACK_RANGE, DEMO_AVATAR_DAMAGE, DEMO_ATTACK_COOLDOWN, DEMO_BOTS_MOVE_VELOCITY, DEMO_SPAWN_PROTECT_SECONDS
from DemoConsts import DEMO_BAG_CAPACITY, DEMO_MAX_HP, NPC_TALK_RANGE, NPC_WALK_SPEED


class Avatar(KBEngine.Entity):
	TIMER_AUTOATTACK = 1

	def __init__(self):
		KBEngine.Entity.__init__(self)
		self.lastAttackAt = 0.0
		# Skill cast state (DEMO-GAME-039): per-skill last cast stamp,
		# the stone guard buff deadline, the passive grant flag.
		self.lastCastAt = {}
		self.stoneGuardUntil = 0.0
		self.qiMantleActive = False
		# Activity multipliers (DEMO-GAME-040): the base pushes the live
		# drop/exp values through activityMultChanged (base -> cell,
		# ActivityGoer.def CellMethods); 1 keeps kills honest by default.
		self.activityDropMult = 1
		self.activityExpMult = 1
		# Fresh-body full health (DEMO-GAME-057 boot-7 ruling): the death
		# cycle carries the dying hp=0 into the next cell through engine
		# cellData replication, and the base face owns no hp descriptor --
		# a base-side write is a flat attribute the collector never reads
		# (boot-7 telnet proof: base mirror 100, cells 0). The cell face
		# owns the property, so the fresh body resets its own hp here.
		self.hp = DEMO_MAX_HP
		# Headless player auto-combat heartbeat: when cooldown is ready, pick the nearest living Monster in range and attack
		# (bots-process client entities have no addTimer; the bots side only counterattacks in onHPChanged)
		self.addTimer(DEMO_ATTACK_COOLDOWN, DEMO_ATTACK_COOLDOWN, self.TIMER_AUTOATTACK)

	def setFlySpeed(self, speed):
		"""Base-to-cell ride relay (Ride.def CellMethods)."""
		if isinstance(speed, bool) or not isinstance(speed, int) or not 0 <= speed <= 65535:
			INFO_MSG("Avatar[%i] RIDE SPEED DENY speed=%r" % (self.id, speed))
			return
		self.flySpeed = speed
		INFO_MSG("Avatar[%i] RIDE SPEED cell=%i" % (self.id, speed))

	def _movementVelocity(self, walkingSpeed):
		"""Mounted speed applies to server-authoritative movement requests."""
		try:
			rideSpeed = int(getattr(self, "flySpeed", 0))
		except (TypeError, ValueError):
			rideSpeed = 0
		return max(walkingSpeed, rideSpeed) if rideSpeed > 0 else walkingSpeed

	def activityMultChanged(self, dropMult, expMult):
		"""KBEngine method.(ActivityGoer.def CellMethods, base -> cell relay
		for DEMO-GAME-040) The Monster death settlement reads the live
		multipliers off the killer avatar."""
		self.activityDropMult = int(dropMult)
		self.activityExpMult = int(expMult)
		msg = ("Avatar[%i] ACTIVITY MULT -> drop=%i exp=%i" % (
			self.id, self.activityDropMult, self.activityExpMult))
		INFO_MSG(msg)

	def onTimer(self, timerID, userArg):
		"""
		KBEngine method.(auto-combat heartbeat)
		"""
		if userArg != self.TIMER_AUTOATTACK:
			return
		best, bestDist = None, None
		for e in self.entitiesInRange(DEMO_ATTACK_RANGE, "Monster"):
			if getattr(e, "hp", 0) <= 0:
				continue
			d = ((self.position.x - e.position.x) ** 2
				 + (self.position.y - e.position.y) ** 2
				 + (self.position.z - e.position.z) ** 2) ** 0.5
			if bestDist is None or d < bestDist:
				best, bestDist = e, d
		if best is not None:
			self._attack(best)

	def _attack(self, target):
		"""Shared attack path: cooldown check + five-element multiplier (012) + anchor log + target receiveDamage."""
		now = time.time()
		if now - self.lastAttackAt < DEMO_ATTACK_COOLDOWN:
			return
		self.lastAttackAt = now
		# Five-element affinity (DEMO-GAME-012): attacker/defender dominant roots pass through the pure cultivation.affinity function
		# (controlling 1.5 / generating 1.1 / controlled 0.8 / neutral 1.0); a side with no root (monster default 0) uses neutral.
		mult = cultivation.affinity(
			getattr(self, "dominantRoot", cultivation.ROOT_NONE),
			getattr(target, "dominantRoot", cultivation.ROOT_NONE),
		)
		damage = int(DEMO_AVATAR_DAMAGE * mult)
		msg = "Avatar[%i].reqAttack hit %s[%i] dmg=%i root=%i vs %i mult=%.2f" % (
			self.id, getattr(target, "className", "Entity"), target.id, damage,
			getattr(self, "dominantRoot", cultivation.ROOT_NONE),
			getattr(target, "dominantRoot", cultivation.ROOT_NONE), mult,
		)
		INFO_MSG(msg)
		target.receiveDamage(damage, self.id)

	def reqAttack(self, targetId):
		"""
		KBEngine method.(Avatar.def CellMethods, Exposed: bots headless player entry)
		Melee attack: target alive + within attack range -> reuse _attack (rechecks cooldown internally)
		"""
		target = KBEngine.entities.get(targetId)
		if target is None or target is self or getattr(target, "hp", 0) <= 0:
			return
		dist = ((self.position.x - target.position.x) ** 2
				+ (self.position.y - target.position.y) ** 2
				+ (self.position.z - target.position.z) ** 2) ** 0.5
		if dist > DEMO_ATTACK_RANGE:
			DEBUG_MSG("Avatar[%i].reqAttack: target(%i) out of range %.1f" % (self.id, targetId, dist))
			return
		layout = self._mazeLayout()
		if (layout is not None and not maze_brawl.can_attack(
				layout, self.position.x, self.position.z,
				target.position.x, target.position.z)):
			DEBUG_MSG("Avatar[%i].reqAttack: maze wall blocks target(%i)" % (
				self.id, targetId))
			return
		self._attack(target)

	def respawn(self):
		"""
		KBEngine method.
		Respawn
		"""
		DEBUG_MSG("Avatar[%i].respawn" % self.id)

	def onEnterSpace(self):
		"""
		KBEngine method.
		Enter space (cell-side hook, no args): the character officially enters the world
		"""
		INFO_MSG("Avatar[%i].onEnterSpace: spaceID=%s, position=%s" % (self.id, self.spaceID, self.position))
		# Spawn protection (DEMO-GAME-029): stamp the guard deadline at every cell
		# entry, including respawns, so an AFK fresh spawn survives until the
		# client-side witness chain settles; bots walking out to fight expire it.
		self.spawnGuardUntil = time.time() + DEMO_SPAWN_PROTECT_SECONDS
		msg = "Avatar[%i].onEnterSpace: ENTERED WORLD spaceID=%s pos=%s" % (self.id, self.spaceID, self.position)
		INFO_MSG(msg)
		# First radar push on entry: the login order is onClientEnabled (base attaches the client first) -> this hook,
		# at this point both the cell and the base client are available; bots has no target-seeking face, so the headless player can move toward a target as soon as it enters the world.
		self.reqRadarPing()
		# DEMO-GAME-035: same slot, NPC roster scan (relays every static
		# Npc presence to the base -> client, the bots discovery face).
		self.reqNpcScan()

	def reqRadarPing(self):
		"""
		Base method.(Avatar.def CellMethods, first radar push on entry: bots has no entity target-seeking face,
		after the base onClientEnabled, ping the nearest living Monster once, so the headless player can move to engage.
		Monster inherits this class but must not ping on entry (no base to relay through, it would only point at itself) -- blocked at the head)
		"""
		if getattr(self, "className", "") != "Avatar":
			return
		try:
			best, bestDist = None, None
			scanTotal, scanMonsters = 0, 0
			for e in KBEngine.entities.values():
				scanTotal += 1
				if getattr(e, "className", "") != "Monster":
					continue
				scanMonsters += 1
				if getattr(e, "hp", 0) <= 0:
					continue
				dx = self.position.x - e.position.x
				dz = self.position.z - e.position.z
				d = (dx * dx + dz * dz) ** 0.5
				if bestDist is None or d < bestDist:
					best, bestDist = e, d
			if best is None:
				msg = "Avatar[%i] radar ping: NO live monster (entities=%i monsters=%i)" % (
					self.id, scanTotal, scanMonsters,
				)
				INFO_MSG(msg)
				return
			if True:
				self.aiTargetId = best.id
				msg = "Avatar[%i] radar ping nearest Monster[%i] dist=%.1f" % (
					self.id, best.id, bestDist if bestDist is not None else -1,
				)
				INFO_MSG(msg)
				base = getattr(self, "base", None)
				if base is not None:
					base.onRadarPush(best.position.x, best.position.z, best.id)
		except Exception as ex:
			msg = "Avatar[%i] reqRadarPing EXC %r" % (self.id, ex)
			INFO_MSG(msg)

	# ---- NPC interaction (NpcTalker.def, DEMO-GAME-035) ----

	def reqNpcScan(self):
		"""
		KBEngine method.(NpcTalker.def CellMethods, first-entry NPC roster
		scan) Relay every Npc presence in the cellapp to the base (the
		kind string rides along); the base registers the roster and mirrors
		the push to the client. Monster inherits this class via the
		<Parent> chain -- blocked at the head, the reqRadarPing precedent.
		"""
		if getattr(self, "className", "") != "Avatar":
			return
		base = getattr(self, "base", None)
		if base is None:
			return
		for e in KBEngine.entities.values():
			if getattr(e, "className", "") != "Npc":
				continue
			# relay the catalog KIND (world/hall), not the raw npcKind
			# catalog id: the drill roster and the talk-flag match look
			# up by class (npcs.NPC_WORLD / NPC_HALL).
			catalogId = getattr(e, "npcKind", "")
			entry = npcs.npc_def(catalogId)
			kind = entry["kind"] if entry is not None else catalogId
			base.onNpcSeen(e.id, kind)
		msg = "Avatar[%i] NPC SCAN done (npcs=%i)" % (
			self.id, sum(1 for e in KBEngine.entities.values()
				if getattr(e, "className", "") == "Npc"),
		)
		INFO_MSG(msg)

	def _npcTarget(self, npcId):
		"""Shared lookup: alive Npc entity in the same cellapp."""
		npc = KBEngine.entities.get(npcId)
		if npc is None or getattr(npc, "className", "") != "Npc":
			return None
		return npc

	def _npcInRange(self, npc):
		dx = self.position.x - npc.position.x
		dy = self.position.y - npc.position.y
		dz = self.position.z - npc.position.z
		return (dx * dx + dy * dy + dz * dz) ** 0.5 <= NPC_TALK_RANGE

	def reqTalkNpc(self, npcId):
		"""
		Exposed.(NpcTalker.def CellMethods, client-driven dialogue face;
		bots carries the NPC entity id as the argument -- the reqAttack
		shape, since the client cannot enumerate remote entities) NPC in
		talk range -> forward to Npc.onTalk; out of range -> server-side
		walk toward the NPC (retry lands on the next radar/drill tick).
		"""
		npc = self._npcTarget(npcId)
		if npc is None:
			return
		if not self._npcInRange(npc):
			msg = "Avatar[%i] NPC TALK npc=%i out-of-range -> walk (%.1f)" % (
				self.id, npcId, NPC_TALK_RANGE,
			)
			INFO_MSG(msg)
			self.reqWalkToNpc(npcId)
			return
		npc.onTalk(self.id)

	def reqTakeNpcOffer(self, npcId, defId):
		"""
		Exposed.(NpcTalker.def CellMethods, client-driven quest offer face)
		Forward to Npc.onOfferRequest; the NPC judges the catalog and
		replies onto onNpcOfferReply. Out of range walks first, same as
		reqTalkNpc.
		"""
		npc = self._npcTarget(npcId)
		if npc is None:
			return
		if not self._npcInRange(npc):
			self.reqWalkToNpc(npcId)
			return
		npc.onOfferRequest(self.id, defId)

	def reqWalkToNpc(self, npcId):
		"""
		KBEngine method.(NpcTalker.def CellMethods) Server-authoritative
		walk toward the NPC (bots has no client-side movement -- the
		client_lib timer face is dead in the bots process; same
		moveToPoint face as the monster chase).
		"""
		npc = self._npcTarget(npcId)
		if npc is None:
			return
		self.aiMoving = True
		self.moveToPoint(
			(npc.position.x, npc.position.y, npc.position.z),
			self._movementVelocity(NPC_WALK_SPEED), 0.0, None, True, False,
		)
		msg = "Avatar[%i] NPC WALK npc=%i to (%.1f,%.1f)" % (
			self.id, npcId, npc.position.x, npc.position.z,
		)
		INFO_MSG(msg)

	def onNpcTalkReply(self, npcId, text):
		"""
		KBEngine method.(NpcTalker.def CellMethods, direct same-process
		reply from Npc.onTalk) Relay through the base (cell-side
		self.client is always None in the bots process -- the push chain
		is cell -> base -> client).
		"""
		base = getattr(self, "base", None)
		if base is not None:
			base.onNpcTalk(npcId, text)

	def onNpcOfferReply(self, npcId, defId, ok, reason):
		"""
		KBEngine method.(NpcTalker.def CellMethods, direct same-process
		reply from Npc.onOfferRequest) Relay through the base; the base
		settles world offers (direct accept) and hall offers (sect board
		post).
		"""
		base = getattr(self, "base", None)
		if base is not None:
			base.onNpcOffer(npcId, defId, ok, reason)

	def onQuestDeliver(self, gold, itemId, itemCount):
		"""
		KBEngine method.(QuestTaker.def CellMethods, DEMO-GAME-034 quest
		reward grant) The base delivery path forwards gold + the item stack
		here: the bag component flags are CELL_PUBLIC (no base-side
		descriptor), so rewards land through the same live-bag channel the
		monster loot flow uses.
		"""
		self.bag.gold += gold
		if itemCount > 0:
			self.bag.addItem(itemId, itemCount)
		msg = "Avatar[%i] QUEST GRANT gold+=%i item=%ix%i bagGold=%i" % (
			self.id, gold, itemId, itemCount, self.bag.gold,
		)
		INFO_MSG(msg)

	def useTalismanBlast(self, radius, power):
		"""
		KBEngine method.(Avatar.def CellMethods, DEMO-GAME-016 talisman AOE)
		Living Monsters within radius centered on self go through receiveDamage (the same damage path,
		with no five-element multiplier -- the talisman is an external object and does not use root affinity).
		"""
		hits = 0
		for e in self.entitiesInRange(radius, "Monster"):
			if getattr(e, "className", "") != "Monster":
				continue
			if getattr(e, "hp", 0) <= 0:
				continue
			e.receiveDamage(power, self.id)
			hits += 1
		msg = "Avatar[%i] TALISMAN BLAST radius=%.1f power=%i hits=%i" % (
			self.id, radius, power, hits,
		)
		INFO_MSG(msg)

	def receiveDamage(self, damage, attackerId):
		"""
		KBEngine method.(Avatar.def CellMethods, Monster melee attack entry)
		Deduct HP; at hp 0 the entity falls: the base destroys the cell (destroyCellEntity is a base-face API) +
		schedules the respawn timer; after DEMO_RESPAWN_DELAY it returns to the spawn point at full health.
		"""
		if self.hp <= 0:
			return
		# Spawn protection: fresh/just-respawned entities take no damage until
		# the guard expires (see onEnterSpace); Monster overrides receiveDamage
		# entirely, so this only shields Avatar faces.
		if time.time() < getattr(self, "spawnGuardUntil", 0.0):
			INFO_MSG("Avatar[%i].receiveDamage ignored by spawn guard attacker=%i" % (self.id, attackerId))
			return
		# Stone guard buff (DEMO-GAME-039): halves incoming damage while
		# active; qi mantle (passive) then takes its flat reduction.
		if time.time() < getattr(self, "stoneGuardUntil", 0.0):
			damage = max(1, damage // skills.DEMO_SKILL_BUFF_DIVISOR)
			INFO_MSG(f"Avatar[{self.id}] SKILL GUARD halved dmg={damage} attacker={attackerId}")
		if getattr(self, "qiMantleActive", False):
			damage = max(1, damage - skills.DEMO_SKILL_PASSIVE_REDUCTION)
			INFO_MSG(f"Avatar[{self.id}] SKILL MANTLE reduced dmg={damage} attacker={attackerId}")
		self.hp = max(0, self.hp - damage)
		msg = "Avatar[%i].receiveDamage dmg=%i attacker=%i hp=%i" % (
			self.id, damage, attackerId, self.hp,
		)
		INFO_MSG(msg)
		if self.hp == 0:
			msg = "%s[%i] DIED (killer=%i)%s" % (
				getattr(self, "className", "Avatar"), self.id, attackerId,
				" -> respawn pending" if hasattr(self, "base") and self.base is not None else "",
			)
			INFO_MSG(msg)
			# Death settlement: the base destroys the cell (destroyCellEntity is a base-face API) + schedules the respawn timer.
			# Monster (a pure cell entity) inherits this implementation and has no base -- its death rewards/self-destruction are done in its
			# receiveDamage override; here respawn only runs in the Proxy case (base is not None).
			base = getattr(self, "base", None)
			if base is not None:
				base.onAvatarDead(attackerId)
		else:
			# Radar face: push the attacker position to the client (bots has no KBEngine.entities module face,
			# so it cannot seek targets on its own; the headless player uses this to move and engage, as in an MMO radar/target-marker scheme).
			# Engine evidence (cellapp/entity.cpp pyGetClientEntityCall): the cell-side self.client
			# depends on the witness chain being established; bots hardware tests show it is always None (client=NONE evidence) --
			# direct cell->client pushing is unusable, so relay via the base: onRadarPush (BaseMethods)
			# -> base-side self.client.onMonsterNear (always reachable after giveClientTo).
			attacker = KBEngine.entities.get(attackerId)
			if attacker is not None and getattr(attacker, "hp", 0) > 0:
				self.aiTargetId = attackerId
				base = getattr(self, "base", None)
				if base is not None:
					msg = "Avatar[%i] radar push attacker=%s[%i] via base" % (
						self.id, getattr(attacker, "className", "?"), attackerId,
					)
					INFO_MSG(msg)
					base.onRadarPush(
						attacker.position.x, attacker.position.z, attackerId,
					)

	def onLeaveSpace(self):
		"""
		KBEngine method.
		Leave space (cell-side hook, no args)
		"""
		DEBUG_MSG("Avatar[%i].onLeaveSpace" % self.id)

	def onMove(self, position, userData=None):
		"""
		interface ROLE.
		Movement callback (interface method declared in interfaces/ROLE.def, two-arg contract):
		the engine movement controller calls the same onMove(controllerId, userData) each tick
		(entity.cpp:2936), and checkDefMethod requires the script argument count to match the def,
		so both def and script use two args -- one signature stays compatible with both the interface form and the engine callback form.
		"""
		DEBUG_MSG("Avatar[%i].onMove: %s" % (self.id, (position, userData)))

	def _mazeLayout(self):
		return getattr(self, "mazeLayout", None)

	def setupMazePlayer(self, seed):
		"""Install the deterministic instance layout on this Avatar cell."""
		self.mazeLayout = maze_brawl.generate_layout(seed)

	def reqGoto(self):
		"""
		Exposed.(Avatar.def CellMethods, bots headless player click-to-move entry:
		the client_lib moveToPoint ScriptCallbacks timer is not pumped in the bots process,
		the client-side movement path is a dead end on real hardware (no onMoveOver/onMoveFailure callback after calling);
		switch to server-authoritative movement -- the client issues commands, the cell walks toward the radar target (aiTargetId,
		registered by reqRadarPing/the hit-radar face), moves via moveToPoint and is pushed back through view sync)
		"""
		target = KBEngine.entities.get(getattr(self, "aiTargetId", 0))
		if target is None:
			return
		layout = self._mazeLayout()
		if layout is not None:
			distance = ((self.position.x - target.position.x) ** 2
				+ (self.position.z - target.position.z) ** 2) ** 0.5
			if distance <= DEMO_ATTACK_RANGE:
				return
			waypoint = maze_brawl.next_waypoint(
				layout, self.position.x, self.position.z,
				target.position.x, target.position.z)
			if waypoint is None:
				return
			goal = (waypoint[0], self.position.y, waypoint[1])
		else:
			goal = (target.position.x, self.position.y, target.position.z)
		msg = "Avatar[%i] goto %s[%i] (%.1f,%.1f)" % (
			self.id, getattr(target, "className", "?"), target.id,
			target.position.x, target.position.z,
		)
		INFO_MSG(msg)
		self.moveToPoint(
			goal,
			self._movementVelocity(DEMO_BOTS_MOVE_VELOCITY), 0.0, None, False, False,
		)

	def onMoveOver(self, controllerId, userarg):
		"""
		KBEngine method.(engine moveToPoint arrival callback, entity.cpp:2948)
		"""
		msg = "Avatar[%i] arrived at (%.1f,%.1f)" % (self.id, self.position.x, self.position.z)
		INFO_MSG(msg)
		if self._mazeLayout() is not None:
			self.reqGoto()

	def onMoveFailure(self, controllerId, userarg):
		"""
		KBEngine method.(engine movement failure callback: target lost, etc.)
		"""
		msg = "Avatar[%i] move FAILED at (%.1f,%.1f)" % (self.id, self.position.x, self.position.z)
		INFO_MSG(msg)

	def notifyMove(self):
		"""Test-model supplement (composition-root acceptance): the entity calls its interface ROLE callback (default implementation in interfaces/ROLE.py)."""
		self.onMove(None, None)

	def reqDaoProposal(self, targetId):
		"""Client cell entry: ask the owning base to mint and track a
		proposal token before running the distance gate."""
		if self.base is not None:
			self.base.onDaoProposalRequest(targetId)

	def reqDaoProposalGate(self, targetId, proposalId):
		"""Cell-side range gate for the base-owned proposal request. The
		base minted proposalId before this call, so every refusal and pass
		can be correlated with the exact request."""
		target = KBEngine.entities.get(targetId)
		if (target is None or target is self
				or getattr(target, "className", "") != "Avatar"
				or getattr(target, "hp", 0) <= 0):
			self.base.onDaoVerdict(proposalId, 0)
			return
		d = ((self.position.x - target.position.x) ** 2
			 + (self.position.y - target.position.y) ** 2
			 + (self.position.z - target.position.z) ** 2) ** 0.5
		if d > dao.DAO_RANGE:
			self.base.onDaoVerdict(proposalId, 0)
			return
		if getattr(target, "base", None) is None:
			self.base.onDaoVerdict(proposalId, 0)
			return
		self.base.onDaoProposalGated(targetId, proposalId)

	def reqDaoProposalRelay(self, targetId, proposerDbid, proposerName,
			proposerRealm, proposalId):
		"""Avatar cell Cell face declared in Social.def, DEMO-GAME-052.
		Base -> own cell carrying the challenger identity. targetId 0 =
		auto-pick the nearest other living Avatar in approach-scan reach
		(the headless bots have no entity list); a non-zero targetId is
		the victim's entity id (the cell can match entity ids but NOT
		another entity's base.databaseID -- a base EntityCall exposes no
		such property synchronously). Beyond DAO_RANGE the auto-pick
		challenger closes on foot and re-requests on the next beat (no
		verdict -- nothing has been refused yet); an explicit pick keeps
		its honest out-of-range refusal. Cell-to-cell calls on one
		cellapp are the established receiveDamage path."""
		target = None
		if targetId == 0:
			best, bestDist = None, None
			for e in self.entitiesInRange(
					dao.DAO_APPROACH_SCAN, "Avatar"):
				proxy = getattr(e, "base", None)
				if (e.id == self.id or getattr(e, "hp", 0) <= 0
						or proxy is None):
					continue
				# A body already in a companion pair is not a candidate
				# (the base-side slot is the truth; the cell mirror may
				# not carry it, so a stale 0 is harmless).
				if int(getattr(e, "partnerDbid", 0) or 0) != 0:
					continue
				d = ((self.position.x - e.position.x) ** 2
					 + (self.position.y - e.position.y) ** 2
					 + (self.position.z - e.position.z) ** 2) ** 0.5
				if bestDist is None or d < bestDist:
					best, bestDist = e, d
			target = best
		else:
			for e in self.entitiesInRange(
					dao.DAO_APPROACH_SCAN, "Avatar"):
				proxy = getattr(e, "base", None)
				if (e.id == self.id or getattr(e, "hp", 0) <= 0
						or proxy is None):
					continue
				if int(e.id) == int(targetId):
					target = e
					break
		if target is None:
			self.base.onDaoVerdict(proposalId, 0)
			return
		d = ((self.position.x - target.position.x) ** 2
			 + (self.position.y - target.position.y) ** 2
			 + (self.position.z - target.position.z) ** 2) ** 0.5
		if d > dao.DAO_RANGE:
			# Beyond arm's reach: the auto-pick drill challenger closes
			# on foot and re-requests on the next beat (no verdict --
			# nothing has been refused yet); an explicit pick keeps its
			# honest out-of-range refusal.
			if targetId == 0:
				INFO_MSG(f"Avatar[{self.id}] DAO APPROACH dist={d:.1f} "
					f"target={target.id}")
				self.moveToPoint(target.position,
					self._movementVelocity(dao.DAO_APPROACH_VELOCITY), 0.0, None,
					True, False)
				return
			self.base.onDaoVerdict(proposalId, 0)
			return
		if int(getattr(target, "seizedByDbid", 0)) != 0:
			self.base.onDaoVerdict(proposalId, 0)
			return
		target.reqDaoProposalIncoming(self.id, proposerDbid, proposerName,
			proposerRealm, proposalId)

	def reqDaoProposalIncoming(self, proposerEntityId, proposerDbid,
			proposerName, proposerRealm, proposalId):
		"""Avatar cell Cell face declared in Social.def, DEMO-GAME-052.
		Victim-side gates: proposer still alive + within range + this body
		not already seized. Pass -> the victim base owns the pending
		proposal and the realm gate; refuse -> the verdict hops back to the
		challenger base via its cell's .base (the base face has no
		cross-entity list)."""
		proposer = KBEngine.entities.get(proposerEntityId)
		if (proposer is None or getattr(proposer, "hp", 0) <= 0
				or int(getattr(self, "seizedByDbid", 0)) != 0):
			self.base.onDaoIncomingRefusal(proposerDbid, proposalId)
			return
		d = ((self.position.x - proposer.position.x) ** 2
			 + (self.position.y - proposer.position.y) ** 2
			 + (self.position.z - proposer.position.z) ** 2) ** 0.5
		if d > dao.DAO_RANGE:
			self.base.onDaoIncomingRefusal(proposerDbid, proposalId)
			return
		self.base.onDaoProposalVictim(proposerEntityId, proposerDbid,
			proposerName, proposerRealm, proposalId)

	def reqSeizeBody(self, targetId):
		"""
		KBEngine method.(Cultivation.def CellMethods, Exposed, DEMO-GAME-057)
		Client entry of the body-seize flow: target must be another
		living Avatar within SEIZE_RANGE (positions live on the cell
		faces). Pass -> hand the target up (identity travels from the
		base); refuse -> the verdict receipt (0) answers through the
		base. A self-target is the deterministic refusal anchor.
		"""
		target = KBEngine.entities.get(targetId)
		if (target is None or target is self
				or getattr(target, "className", "") != "Avatar"
				or getattr(target, "hp", 0) <= 0):
			self.base.onSeizeVerdict(0)
			return
		d = ((self.position.x - target.position.x) ** 2
			 + (self.position.y - target.position.y) ** 2
			 + (self.position.z - target.position.z) ** 2) ** 0.5
		if d > cultivation.SEIZE_RANGE:
			self.base.onSeizeVerdict(0)
			return
		self.base.onSeizeBodyGated(targetId)

	def reqSeizeBodyRelay(self, targetId, attackerDbid, attackerName,
			attackerRealm):
		"""
		KBEngine method.(Cultivation.def CellMethods, DEMO-GAME-057)
		Base -> own cell carrying the challenger identity. targetId 0 =
		auto-pick the nearest other living Avatar in approach-scan
		 reach (the bots have no entity list to pick from); beyond
		SEIZE_RANGE the challenger closes on foot first and the
		challenge jumps to the victim cell only from within arm's
		reach (cell-to-cell calls on one cellapp are the established
		receiveDamage path).
		"""
		target = None
		if targetId == 0:
			best, bestDist = None, None
			for e in self.entitiesInRange(
					cultivation.SEIZE_APPROACH_SCAN, "Avatar"):
				if e.id == self.id or getattr(e, "hp", 0) <= 0:
					continue
				d = ((self.position.x - e.position.x) ** 2
					 + (self.position.y - e.position.y) ** 2
					 + (self.position.z - e.position.z) ** 2) ** 0.5
				if bestDist is None or d < bestDist:
					best, bestDist = e, d
			target = best
		else:
			cand = KBEngine.entities.get(targetId)
			if (cand is not None and cand is not self
					and getattr(cand, "className", "") == "Avatar"
					and getattr(cand, "hp", 0) > 0):
				target = cand
		if target is None:
			self.base.onSeizeVerdict(0)
			return
		dist = ((self.position.x - target.position.x) ** 2
			 + (self.position.y - target.position.y) ** 2
			 + (self.position.z - target.position.z) ** 2) ** 0.5
		if dist > cultivation.SEIZE_RANGE:
			# Beyond arm's reach: the auto-picked drill challenger
			# closes on foot and re-requests on the next beat (no
			# verdict -- nothing has been refused yet); an explicit
			# pick keeps its honest out-of-range refusal.
			if targetId == 0:
				INFO_MSG(f"Avatar[{self.id}] SEIZE APPROACH "
					f"dist={dist:.1f} target={target.id}")
				self.moveToPoint(target.position,
					self._movementVelocity(cultivation.SEIZE_APPROACH_VELOCITY), 0.0, None,
					True, False)
				return
			self.base.onSeizeVerdict(0)
			return
		target.reqSeizeBodyIncoming(self.id, attackerDbid, attackerName,
			attackerRealm)

	def reqSeizeBodyIncoming(self, attackerEntityId, attackerDbid,
			attackerName, attackerRealm):
		"""
		KBEngine method.(Cultivation.def CellMethods, DEMO-GAME-057)
		Victim-side cell gates: attacker still alive + within range +
		realm not lower (seizeRealm is the CELL_PUBLIC realm bridge, the
		dominantRoot ruling). Pass -> the victim base owns seizedByDbid
		and applies the seizure; refuse -> the verdict hops back to the
		challenger base via its cell's .base (killer.base precedent).
		"""
		attacker = KBEngine.entities.get(attackerEntityId)
		if (attacker is None or getattr(attacker, "hp", 0) <= 0
				or not cultivation.seize_allowed(attackerRealm,
					getattr(self, "seizeRealm", 0))):
			self._seizeVerdictTo(attackerEntityId, 0)
			return
		d = ((self.position.x - attacker.position.x) ** 2
			 + (self.position.y - attacker.position.y) ** 2
			 + (self.position.z - attacker.position.z) ** 2) ** 0.5
		if d > cultivation.SEIZE_RANGE:
			self._seizeVerdictTo(attackerEntityId, 0)
			return
		self.base.onSeizeVictim(attackerEntityId, attackerDbid, attackerName)

	def seizeVerdictRelay(self, attackerEntityId, verdict):
		"""
		KBEngine method.(Cultivation.def CellMethods, DEMO-GAME-057)
		Victim base -> victim cell -> attacker base: the base face has no
		cross-entity entity list, so the verdict rides back through the
		victim cell (which sees the attacker's cell and its .base).
		"""
		self._seizeVerdictTo(attackerEntityId, verdict)

	def _seizeVerdictTo(self, attackerEntityId, verdict):
		"""Shared verdict hop: attacker cell -> its base (attacker may
		have lost the cell meanwhile -- dying mid-challenge drops the
		receipt, the drill's try cap absorbs that)."""
		attacker = KBEngine.entities.get(attackerEntityId)
		if attacker is not None:
			attacker.base.onSeizeVerdict(verdict)

	def reqTradeInvite(self, a1):
		"""Exposed. Invite a selected nearby Avatar to a bag trade."""
		if isinstance(a1, bool) or not isinstance(a1, int) or a1 == self.id:
			return
		target = next((entity for entity in
			self.entitiesInRange(dao.DAO_RANGE, "Avatar")
			if entity.id == a1 and getattr(entity, "hp", 1) > 0), None)
		if target is None or getattr(target, "base", None) is None:
			INFO_MSG("Avatar[%i] TRADE INVITE DENY target=%s reason=not-nearby" % (self.id, a1))
			return
		self.base.onTradeInviteRequested(target.id, target.name)

	def settleTrade(self, tradeId, acceptorEntityId,
			initiatorOffers, acceptorOffers):
		"""Base-to-cell all-or-nothing exchange on one cellapp."""
		acceptor = KBEngine.entities.get(acceptorEntityId)
		if (acceptor is None or getattr(acceptor, "className", "") != "Avatar"
				or getattr(acceptor, "base", None) is None
				or getattr(self, "bag", None) is None
				or getattr(acceptor, "bag", None) is None):
			INFO_MSG("Avatar[%i] TRADE SETTLE DENY id=%i reason=cell-state" % (self.id, tradeId))
			self.base.onTradeSettled(tradeId, 0)
			return
		plan = trading.plan_exchange(
			self.bag.items, acceptor.bag.items,
			initiatorOffers, acceptorOffers, DEMO_BAG_CAPACITY,
			KBEngine.genUUID64)
		if plan is None:
			INFO_MSG("Avatar[%i] TRADE SETTLE DENY id=%i reason=inventory-or-capacity" % (self.id, tradeId))
			self.base.onTradeSettled(tradeId, 0)
			return
		# Both snapshots are validated before either bag is changed.
		self.bag.items, acceptor.bag.items = plan
		INFO_MSG("Avatar[%i] TRADE CELL COMMIT id=%i partner=%i" % (
			self.id, tradeId, acceptorEntityId))
		self.base.onTradeSettled(tradeId, 1)

	def mailGrantItems(self, mailDbid, attachments):
		"""Avatar cell Cell face (MailUser.def, DEMO-GAME-037): the base
		claim face hands the attachments over; every item goes into the
		real bag (Inventory.addItem -- the monster-drop channel), then
		the settlement hook flips the row state base-side.
		All-or-nothing (2026-12-01 review fix): the grant is replayed
		first on a copy of the bag through the pure cultivation.merge_stack
		core; an entry that cannot land whole (bad entry, or no room for
		it, earlier entries included) refuses the whole grant with ok=0
		and the bag is not touched. Inventory.addItem drops overflow on
		the floor and the row was already CLAIMED, so a partial grant used
		to lose the rest of the attachments for good. ok=0 makes the base
		side revert the row (the mail stays claimable)."""
		plan = []
		for item in attachments:
			itemId, count = int(item["itemId"]), int(item["count"])
			if itemId <= 0 or count <= 0:
				msg = (f"Avatar[{self.id}] MAIL GRANT DENY dbid={mailDbid} "
					f"itemId={itemId} count={count} reason=bad-attach")
				INFO_MSG(msg)
				self.base.onMailItemsGranted(mailDbid, 0)
				return
			plan.append((itemId, count))
		simulated = list(self.bag.items)
		for itemId, count in plan:
			simulated, room = cultivation.merge_stack(
				simulated, itemId, count, DEMO_BAG_CAPACITY,
				KBEngine.genUUID64
			)
			if room < count:
				msg = (f"Avatar[{self.id}] MAIL GRANT DENY dbid={mailDbid} "
					f"itemId={itemId} asked={count} room={room} reason=no-bag")
				INFO_MSG(msg)
				self.base.onMailItemsGranted(mailDbid, 0)
				return
		# the replay proved every entry lands whole; addItem runs the same
		# core for real (onItemGained hook + log included)
		for itemId, count in plan:
			self.bag.addItem(itemId, count)
		msg = (f"Avatar[{self.id}] MAIL GRANT dbid={mailDbid} "
			f"items={[(i['itemId'], i['count']) for i in attachments]}")
		INFO_MSG(msg)
		self.base.onMailItemsGranted(mailDbid, 1)

	def mailTakeItems(self, token, attachments):
		"""Avatar cell Cell face (MailUser.def, 2026-12-01 review fix):
		outgoing-mail take, the store counterpart of mailGrantItems. The
		base send face already resolved the recipient; this leg moves the
		attachments OUT of the live bag (Inventory.takeItem) so a mail can
		only carry what the sender actually holds. All-or-nothing: a short
		stack (or a non-positive entry) puts back whatever already left,
		earlier entries included, and the ok=0 settlement marks the
		no-bag deny base-side."""
		plan = []
		for item in attachments:
			itemId, count = int(item["itemId"]), int(item["count"])
			if itemId <= 0 or count <= 0:
				msg = (f"Avatar[{self.id}] MAIL TAKE DENY token={token} "
					f"itemId={itemId} count={count} reason=bad-attach")
				INFO_MSG(msg)
				self.base.onMailItemsTaken(token, 0)
				return
			plan.append((itemId, count))
		taken = []
		for itemId, count in plan:
			removed = self.bag.takeItem(itemId, count)
			if removed < count:
				if removed > 0:
					self.bag.addItem(itemId, removed)
				for takenId, takenCount in taken:
					self.bag.addItem(takenId, takenCount)
				msg = (f"Avatar[{self.id}] MAIL TAKE DENY token={token} "
					f"itemId={itemId} asked={count} bag-has={removed} "
					f"reason=no-bag")
				INFO_MSG(msg)
				self.base.onMailItemsTaken(token, 0)
				return
			taken.append((itemId, count))
		msg = f"Avatar[{self.id}] MAIL TAKE token={token} items={plan}"
		INFO_MSG(msg)
		self.base.onMailItemsTaken(token, 1)

	def containerTakeFromBag(self, tier, itemId, count):
		"""Avatar cell Cell face (ContainerKeeper.def, DEMO-GAME-038): the
		base store face already gated the container side (capacity); this
		leg takes the stacks out of the live bag (Inventory.takeItem, the
		store counterpart of addItem). Partial coverage is refused -- put
		nothing, take nothing -- and the count=0 settlement marks the
		no-bag deny base-side."""
		removed = self.bag.takeItem(itemId, count)
		if removed < count:
			if removed > 0:
				self.bag.addItem(itemId, removed)
			msg = (f"Avatar[{self.id}] CONTAINER PUT DENY tier={tier} "
				f"itemId={itemId} asked={count} bag-has={removed} "
				f"reason=no-bag")
			INFO_MSG(msg)
			self.base.onBagItemsTaken(tier, itemId, 0)
			return
		msg = (f"Avatar[{self.id}] CONTAINER BAG TAKE tier={tier} "
			f"itemId={itemId} count={count}")
		INFO_MSG(msg)
		self.base.onBagItemsTaken(tier, itemId, count)

	def containerGrantItems(self, tier, itemId, count):
		"""Avatar cell Cell face (ContainerKeeper.def, DEMO-GAME-038): the
		base take face hands the stack over; it goes back into the real
		bag (Inventory.addItem, the monster-drop channel), then the
		settlement hook removes it from the container row base-side."""
		self.bag.addItem(itemId, count)
		msg = (f"Avatar[{self.id}] CONTAINER GRANT tier={tier} "
			f"itemId={itemId} count={count}")
		INFO_MSG(msg)
		self.base.onContainerItemsGranted(tier, itemId, count)

	def containerSeedItems(self, itemId, count):
		"""Avatar cell Cell face (ContainerKeeper.def, DEMO-GAME-038 drill
		seed): the acceptance drill funds its own store legs through the
		same live-bag addItem channel the monster-drop/quest economy uses
		(bots have no kills on a fresh boot, and the mail claim grants
		only one stack -- the space put alone asks for two)."""
		self.bag.addItem(itemId, count)
		msg = (f"Avatar[{self.id}] CONTAINER SEED itemId={itemId} "
			f"count={count} slots={len(self.bag.items)}")
		INFO_MSG(msg)

	def equipSpendCost(self, tag, gold, itemId, count):
		"""Avatar cell Cell face (Equip.def, DEMO-GAME-073): the base equip
		flows cannot touch the bag from the baseapp (the bag component
		flags are CELL_PUBLIC -- no base-side descriptor), so every cost
		deducts through this channel. All-or-nothing: a failing leg refunds
		the other; the base settles the continuation in
		onEquipCostDone(tag, ok). tag: 1=deposit material 2=withdraw room
		check(grant side) 3=gem socket 4=strengthen cost."""
		if count > 0:
			removed = self.bag.takeItem(itemId, count)
			if removed < count:
				if removed > 0:
					self.bag.addItem(itemId, removed)
				msg = (f"Avatar[{self.id}] EQUIP SPEND DENY tag={tag} "
					f"gold={gold} itemId={itemId} asked={count} "
					f"bag-has={removed}")
				INFO_MSG(msg)
				self.base.onEquipCostDone(tag, 0)
				return
		if gold > 0:
			if self.bag.gold < gold:
				if count > 0:
					self.bag.addItem(itemId, count)
				msg = (f"Avatar[{self.id}] EQUIP SPEND DENY tag={tag} "
					f"gold={gold} have={self.bag.gold}")
				INFO_MSG(msg)
				self.base.onEquipCostDone(tag, 0)
				return
			self.bag.gold -= gold
		msg = (f"Avatar[{self.id}] EQUIP SPEND tag={tag} gold=-{gold} "
			f"itemId={itemId} count=-{count} bagGold={self.bag.gold}")
		INFO_MSG(msg)
		self.base.onEquipCostDone(tag, 1)

	def equipGrantCost(self, tag, gold, itemId, count):
		"""Avatar cell Cell face (Equip.def, DEMO-GAME-073): the grant side
		of the same channel (withdraw back into the bag, refund, VIP gold).
		All-or-nothing: the stack lands only when the whole count fits
		(room simulated on a copy first, the DEMO-GAME-038 container
		convention); gold has no cap and always lands."""
		if count > 0:
			simulated, room = cultivation.merge_stack(
				list(self.bag.items), itemId, count, DEMO_BAG_CAPACITY,
				KBEngine.genUUID64)
			if room < count:
				msg = (f"Avatar[{self.id}] EQUIP GRANT DENY tag={tag} "
					f"itemId={itemId} asked={count} room={room}")
				INFO_MSG(msg)
				self.base.onEquipCostDone(tag, 0)
				return
			self.bag.items = simulated
		self.bag.gold += gold
		msg = (f"Avatar[{self.id}] EQUIP GRANT tag={tag} gold=+{gold} "
			f"itemId={itemId} count=+{count} bagGold={self.bag.gold}")
		INFO_MSG(msg)
		self.base.onEquipCostDone(tag, 1)

	def challengeSpendTicket(self, mode, amount):
		"""Deduct a challenge ticket on the authoritative cell-side bag."""
		ok = (isinstance(amount, int) and not isinstance(amount, bool)
			and amount > 0 and self.bag.gold >= amount)
		if ok:
			self.bag.gold -= amount
			INFO_MSG("Avatar[%i] CHALLENGE TICKET mode=%i gold=-%i remaining=%i" % (
				self.id, mode, amount, self.bag.gold))
		else:
			INFO_MSG("Avatar[%i] CHALLENGE TICKET DENY mode=%i amount=%i gold=%i" % (
				self.id, mode, amount, self.bag.gold))
		self.base.onChallengeTicketDone(mode, 1 if ok else 0)

	def challengeRefund(self, receiptId, amount):
		"""Apply a retryable, cell-authoritative challenge refund once."""
		if (isinstance(receiptId, bool) or int(receiptId) <= 0
				or isinstance(amount, bool) or int(amount) <= 0):
			self.base.onChallengeRefundDone(receiptId, 0)
			return
		receipt_id = int(receiptId)
		if receipt_id <= int(getattr(self.bag, "lastChallengeRefundId", 0)):
			self.base.onChallengeRefundDone(receipt_id, 1)
			return
		self.bag.gold += int(amount)
		self.bag.lastChallengeRefundId = receipt_id
		INFO_MSG("Avatar[%i] CHALLENGE REFUND receipt=%i gold=+%i" % (
			self.id, receipt_id, amount))
		self.base.onChallengeRefundDone(receipt_id, 1)

	def challengeRewardGrant(self, receiptId, amount):
		"""Apply a retryable, cell-authoritative challenge reward once."""
		if (isinstance(receiptId, bool) or int(receiptId) <= 0
				or isinstance(amount, bool) or int(amount) <= 0):
			self.base.onChallengeRewardDone(receiptId, 0)
			return
		receipt_id = int(receiptId)
		if receipt_id <= int(getattr(self.bag, "lastChallengeRewardId", 0)):
			self.base.onChallengeRewardDone(receipt_id, 1)
			return
		self.bag.gold += int(amount)
		self.bag.lastChallengeRewardId = receipt_id
		INFO_MSG("Avatar[%i] CHALLENGE REWARD receipt=%i gold=+%i" % (
			self.id, receipt_id, amount))
		self.base.onChallengeRewardDone(receipt_id, 1)

	def worldBossGrant(self, receiptId, amount):
		"""Idempotent cell-side payout for a delayed world-boss receipt."""
		if (isinstance(receiptId, bool) or int(receiptId) <= 0
				or isinstance(amount, bool) or int(amount) < 0):
			self.base.onWorldBossRewardDone(receiptId, 0)
			return
		if int(receiptId) <= int(getattr(self.bag, "lastWorldBossReceiptId", 0)):
			self.base.onWorldBossRewardDone(receiptId, 1)
			return
		self.bag.gold += int(amount)
		self.bag.lastWorldBossReceiptId = int(receiptId)
		INFO_MSG("Avatar[%i] WORLD BOSS CELL GRANT receipt=%i gold=+%i" % (
			self.id, receiptId, amount))
		self.base.onWorldBossRewardDone(receiptId, 1)

	def equipSeedItems(self, itemId, count):
		"""Avatar cell Cell face (Equip.def, DEMO-GAME-073 drill seed): the
		equip acceptance drill funds its deposit/socket legs through the
		same live-bag addItem channel (same rationale as
		containerSeedItems)."""
		self.bag.addItem(itemId, count)
		msg = (f"Avatar[{self.id}] EQUIP SEED itemId={itemId} "
			f"count={count} slots={len(self.bag.items)}")
		INFO_MSG(msg)

	def mallBuy(self, goodsId, price, itemId, count):
		"""Avatar cell Cell face (Shopper.def, DEMO-GAME-047): the base
		mall flow cannot touch the bag from the baseapp (the bag component
		flags are CELL_PUBLIC -- no base-side descriptor), so the purchase
		settles here. All-or-nothing: gold is checked first, then the
		item stack lands through the merge_stack room simulation on a
		copy (the DEMO-GAME-038 container convention); nothing is taken
		on a failing leg, and the base settles the continuation (stock
		decrement + receipt) in onMallBuyDone(goodsId, ok)."""
		if self.bag.gold < price:
			msg = (f"Avatar[{self.id}] MALL SPEND DENY goodsId={goodsId} "
				f"price={price} have={self.bag.gold}")
			INFO_MSG(msg)
			self.base.onMallBuyDone(goodsId, 0)
			return
		simulated, room = cultivation.merge_stack(
			list(self.bag.items), itemId, count, DEMO_BAG_CAPACITY,
			KBEngine.genUUID64)
		if room < count:
			msg = (f"Avatar[{self.id}] MALL SPEND DENY goodsId={goodsId} "
				f"itemId={itemId} asked={count} room={room}")
			INFO_MSG(msg)
			self.base.onMallBuyDone(goodsId, 0)
			return
		self.bag.gold -= price
		self.bag.items = simulated
		msg = (f"Avatar[{self.id}] MALL SPEND goodsId={goodsId} gold=-{price} "
				f"itemId={itemId}x{count} bagGold={self.bag.gold} "
				f"slots={len(self.bag.items)}")
		INFO_MSG(msg)
		self.base.onMallBuyDone(goodsId, 1)

	def mallSeedGold(self, gold):
		"""Avatar cell Cell face (Shopper.def, DEMO-GAME-047 drill seed):
		funds the mall acceptance drill through the live-bag gold channel
		(equipSeedItems/containerSeedItems convention: bots have no
		income inside a run window)."""
		self.bag.gold += gold
		msg = (f"Avatar[{self.id}] MALL SEED gold=+{gold} "
			f"bagGold={self.bag.gold}")
		INFO_MSG(msg)

	def startCaravan(self, taskDbid, progress):
		"""Spawn or resume the persistent task's cell-side escort wagon."""
		from caravans import CARAVAN_MAX_HP, CARAVAN_ROUTE
		from DemoConsts import NPC_TALK_RANGE
		for entity in KBEngine.entities.values():
			if (getattr(entity, "className", "") == "Caravan"
					and getattr(entity, "taskDbid", 0) == taskDbid
					and getattr(entity, "spaceID", 0) == self.spaceID):
				self.base.onCaravanSpawned(taskDbid, 1)
				return
		dispatcher = next((entity for entity in KBEngine.entities.values()
			if getattr(entity, "className", "") == "Npc"
			and getattr(entity, "npcKind", "") == "n-caravan-dispatch"
			and getattr(entity, "spaceID", 0) == self.spaceID), None)
		if dispatcher is None:
			self.base.onCaravanSpawned(taskDbid, 0)
			return
		distance = ((self.position.x - dispatcher.position.x) ** 2
			+ (self.position.y - dispatcher.position.y) ** 2
			+ (self.position.z - dispatcher.position.z) ** 2) ** 0.5
		if distance > NPC_TALK_RANGE:
			self.base.onCaravanSpawned(taskDbid, 0)
			return
		entity = KBEngine.createEntity("Caravan", self.spaceID,
			(self.position.x + 1.0, self.position.y, self.position.z),
			(0.0, 0.0, 0.0), {"ownerEntityId": self.id,
			"taskDbid": taskDbid, "progress": max(0, min(int(progress), len(CARAVAN_ROUTE))),
			"hp": CARAVAN_MAX_HP})
		self.base.onCaravanSpawned(taskDbid, 1 if entity is not None else 0)

	def mercHireCost(self, token, gold):
		"""Idempotent merc hire debit, with receipt stored beside bag gold."""
		if getattr(self.bag, "lastMercHireToken", 0) == token:
			self.base.onMercHireCostDone(token, 1)
			return
		if (isinstance(gold, bool) or not isinstance(gold, int)
				or gold <= 0 or self.bag.gold < gold):
			self.base.onMercHireCostDone(token, 0)
			return
		self.bag.gold -= gold
		self.bag.lastMercHireToken = token
		INFO_MSG("Avatar[%i] MERC COST token=%i gold=-%i" % (self.id, token, gold))
		self.base.onMercHireCostDone(token, 1)

	def summonMerc(self, mercId):
		"""Create one cell-only ally at this avatar's current location."""
		from config.GameTables import GAME_MERCENARIES
		merc = GAME_MERCENARIES.get(mercId)
		if merc is None:
			self.base.onMercSummoned(mercId, 0)
			return
		for entity in KBEngine.entities.values():
			if (getattr(entity, "className", "") == "Mercenary"
					and getattr(entity, "ownerEntityId", 0) == self.id
					and getattr(entity, "mercId", 0) == mercId
					and getattr(entity, "spaceID", 0) == self.spaceID):
				self.base.onMercSummoned(mercId, 1)
				return
		position = (self.position.x + 1.0, self.position.y, self.position.z + 1.0)
		entity = KBEngine.createEntity("Mercenary", self.spaceID, position,
			(0.0, 0.0, 0.0), {"mercId": mercId, "ownerEntityId": self.id,
			"hp": merc["hp"], "attack": merc["attack"]})
		self.base.onMercSummoned(mercId, 1 if entity is not None else 0)

	def dismissMerc(self, mercId):
		"""Destroy the owner's active cell companion if it matches."""
		for entity in list(KBEngine.entities.values()):
			if (getattr(entity, "className", "") == "Mercenary"
					and getattr(entity, "ownerEntityId", 0) == self.id
					and getattr(entity, "mercId", 0) == mercId
					and getattr(entity, "spaceID", 0) == self.spaceID):
				entity.destroy()

	def bountyEscrow(self, bountyDbid, reward):
		"""Debit once per durable pending Bounty DBID."""
		if getattr(self.bag, "lastBountyEscrowId", 0) == bountyDbid:
			self.base.onBountyEscrowDone(bountyDbid, 1)
			return
		if (isinstance(reward, bool) or not isinstance(reward, int)
				or reward <= 0 or self.bag.gold < reward):
			self.base.onBountyEscrowDone(bountyDbid, 0)
			return
		self.bag.gold -= reward
		self.bag.lastBountyEscrowId = bountyDbid
		INFO_MSG("Avatar[%i] BOUNTY ESCROW dbid=%i gold=-%i" % (
			self.id, bountyDbid, reward))
		self.base.onBountyEscrowDone(bountyDbid, 1)

	def bountyPay(self, bountyDbid, reward):
		"""Deliver a reward at most once; persist a receipt beside bag gold."""
		if getattr(self.bag, "lastBountyCreditId", 0) == bountyDbid:
			self.base.onBountyPaid(bountyDbid, 1)
			return
		if (isinstance(reward, bool) or not isinstance(reward, int)
				or reward <= 0 or self.bag.gold + reward > 0xFFFFFFFF):
			self.base.onBountyPaid(bountyDbid, 0)
			return
		self.bag.gold += reward
		self.bag.lastBountyCreditId = bountyDbid
		INFO_MSG("Avatar[%i] BOUNTY PAY dbid=%i gold=+%i" % (
			self.id, bountyDbid, reward))
		self.base.onBountyPaid(bountyDbid, 1)

	def castSkill(self, skillId):
		"""Avatar cell Cell face (Combat.def, DEMO-GAME-039): the mana
		and cooldown gates live here (the mana property is a cell face);
		passing both deducts the cost and runs the target effect --
		single / aoe ride receiveDamage with the skill's own five-element
		affinity, self arms the stone guard buff."""
		skill = skills.get_skill(skillId)
		if skill is None:
			self._skillDeny(skillId, 0, "unknown-skill")
			return
		if not skill["active"]:
			self._skillDeny(skillId, 0, "passive-skill")
			return
		now = time.time()
		ready_at = self.lastCastAt.get(skillId, 0.0)
		if now - ready_at < skill["cooldown"]:
			wait = int(skill["cooldown"] - (now - ready_at)) + 1
			self._skillDeny(skillId, wait, "cooldown")
			return
		if self.mana < skill["mpCost"]:
			self._skillDeny(skillId, 0, "no-mana")
			return
		target_kind = skill["target"]
		if target_kind == "single":
			targets = [e for e in self.entitiesInRange(skills.DEMO_SKILL_RANGE, "Monster")
				if getattr(e, "className", "") == "Monster" and getattr(e, "hp", 0) > 0]
			if not targets:
				self._skillDeny(skillId, 0, "no-target")
				return
			target = min(targets,
				key=lambda e: (e.position - self.position).length)
		elif target_kind == "aoe":
			targets = [e for e in self.entitiesInRange(skills.DEMO_SKILL_AOE_RADIUS, "Monster")
				if getattr(e, "className", "") == "Monster" and getattr(e, "hp", 0) > 0]
			if not targets:
				self._skillDeny(skillId, 0, "no-target")
				return
		else:
			targets = []
		# Both gates pass and a target is lined up: arm the cooldown,
		# deduct the mana, then apply.
		self.lastCastAt[skillId] = now
		self.mana -= skill["mpCost"]
		msg = (f"Avatar[{self.id}] SKILL MANA skill={skillId} "
			f"cost={skill['mpCost']} mana={self.mana}")
		INFO_MSG(msg)
		self._skillRelay(skills.SKILL_EV_MANA, skillId, self.mana)
		if target_kind == "single":
			damage = skills.skill_damage(
				skill, getattr(target, "dominantRoot", cultivation.ROOT_NONE))
			msg = (f"Avatar[{self.id}] SKILL HIT skill={skillId} "
				f"target={target.id} dmg={damage} "
				f"element={skill['element']} vs root={getattr(target, 'dominantRoot', 0)}")
			INFO_MSG(msg)
			target.receiveDamage(damage, self.id)
			self._skillRelay(skills.SKILL_EV_HIT, skillId, target.id)
		elif target_kind == "aoe":
			hits = 0
			for e in targets:
				damage = skills.skill_damage(
					skill, getattr(e, "dominantRoot", cultivation.ROOT_NONE))
				e.receiveDamage(damage, self.id)
				hits += 1
			msg = (f"Avatar[{self.id}] SKILL AOE skill={skillId} "
				f"radius={skills.DEMO_SKILL_AOE_RADIUS} hits={hits}")
			INFO_MSG(msg)
			self._skillRelay(skills.SKILL_EV_AOE, skillId, hits)
		else:
			self.stoneGuardUntil = now + skills.DEMO_SKILL_BUFF_SECONDS
			msg = (f"Avatar[{self.id}] SKILL BUFF skill={skillId} "
				f"duration={skills.DEMO_SKILL_BUFF_SECONDS} "
				f"divisor={skills.DEMO_SKILL_BUFF_DIVISOR}")
			INFO_MSG(msg)
			self._skillRelay(skills.SKILL_EV_BUFF, skillId,
				int(skills.DEMO_SKILL_BUFF_SECONDS))

	def applyPassiveSkill(self, skillId):
		"""Avatar cell Cell face (Combat.def, DEMO-GAME-039): the passive
		grant lands here at learn time (qi mantle flat damage reduction,
		see the receiveDamage hook)."""
		skill = skills.get_skill(skillId)
		if skill is None or skill["active"]:
			return
		self.qiMantleActive = True
		msg = (f"Avatar[{self.id}] SKILL PASSIVE skill={skillId} "
			f"reduction={skills.DEMO_SKILL_PASSIVE_REDUCTION}")
		INFO_MSG(msg)

	def _skillDeny(self, skillId, payload, reason):
		"""Cast deny: honest reason in the log, relay to the base drill
		counters (payload 0 = retryable, else the cooldown seconds)."""
		msg = (f"Avatar[{self.id}] SKILL DENY skill={skillId} "
			f"reason={reason} payload={payload}")
		INFO_MSG(msg)
		self._skillRelay(skills.SKILL_EV_DENY, skillId, payload)

	def _skillRelay(self, kind, skillId, payload):
		"""Cell -> base settlement relay (onSkillEvent); the drill
		counters live on the base face."""
		base = getattr(self, "base", None)
		if base is not None:
			base.onSkillEvent(kind, skillId, payload)
