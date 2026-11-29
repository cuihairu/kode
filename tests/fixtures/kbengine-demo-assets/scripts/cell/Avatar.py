# -*- coding: utf-8 -*-
import KBEngine
import time
import cultivation
from KBEDebug import *
from DemoConsts import DEMO_ATTACK_RANGE, DEMO_AVATAR_DAMAGE, DEMO_ATTACK_COOLDOWN, DEMO_BOTS_MOVE_VELOCITY, DEMO_SPAWN_PROTECT_SECONDS


class Avatar(KBEngine.Entity):
	TIMER_AUTOATTACK = 1

	def __init__(self):
		KBEngine.Entity.__init__(self)
		self.lastAttackAt = 0.0
		# Headless player auto-combat heartbeat: when cooldown is ready, pick the nearest living Monster in range and attack
		# (bots-process client entities have no addTimer; the bots side only counterattacks in onHPChanged)
		self.addTimer(DEMO_ATTACK_COOLDOWN, DEMO_ATTACK_COOLDOWN, self.TIMER_AUTOATTACK)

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
		evidenceLog(msg)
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
		evidenceLog(msg)
		# First radar push on entry: the login order is onClientEnabled (base attaches the client first) -> this hook,
		# at this point both the cell and the base client are available; bots has no target-seeking face, so the headless player can move toward a target as soon as it enters the world.
		self.reqRadarPing()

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
				evidenceLog(msg)
				return
			if True:
				self.aiTargetId = best.id
				msg = "Avatar[%i] radar ping nearest Monster[%i] dist=%.1f" % (
					self.id, best.id, bestDist if bestDist is not None else -1,
				)
				evidenceLog(msg)
				base = getattr(self, "base", None)
				if base is not None:
					base.onRadarPush(best.position.x, best.position.z, best.id)
		except Exception as ex:
			msg = "Avatar[%i] reqRadarPing EXC %r" % (self.id, ex)
			evidenceLog(msg)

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
		evidenceLog(msg)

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
		evidenceLog(msg)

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
			evidenceLog("Avatar[%i].receiveDamage ignored by spawn guard attacker=%i" % (self.id, attackerId))
			return
		self.hp = max(0, self.hp - damage)
		msg = "Avatar[%i].receiveDamage dmg=%i attacker=%i hp=%i" % (
			self.id, damage, attackerId, self.hp,
		)
		evidenceLog(msg)
		if self.hp == 0:
			msg = "%s[%i] DIED (killer=%i)%s" % (
				getattr(self, "className", "Avatar"), self.id, attackerId,
				" -> respawn pending" if hasattr(self, "base") and self.base is not None else "",
			)
			evidenceLog(msg)
			# Death settlement: the base destroys the cell (destroyCellEntity is a base-face API) + schedules the respawn timer.
			# Monster (a pure cell entity) inherits this implementation and has no base -- its death rewards/self-destruction are done in its
			# receiveDamage override; here respawn only runs in the Proxy case (base is not None).
			base = getattr(self, "base", None)
			if base is not None:
				base.onAvatarDead()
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
					evidenceLog(msg)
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
		msg = "Avatar[%i] goto %s[%i] (%.1f,%.1f)" % (
			self.id, getattr(target, "className", "?"), target.id,
			target.position.x, target.position.z,
		)
		evidenceLog(msg)
		self.moveToPoint(
			(target.position.x, self.position.y, target.position.z),
			DEMO_BOTS_MOVE_VELOCITY, 0.0, None, False, False,
		)

	def onMoveOver(self, controllerId, userarg):
		"""
		KBEngine method.(engine moveToPoint arrival callback, entity.cpp:2948)
		"""
		msg = "Avatar[%i] arrived at (%.1f,%.1f)" % (self.id, self.position.x, self.position.z)
		evidenceLog(msg)

	def onMoveFailure(self, controllerId, userarg):
		"""
		KBEngine method.(engine movement failure callback: target lost, etc.)
		"""
		msg = "Avatar[%i] move FAILED at (%.1f,%.1f)" % (self.id, self.position.x, self.position.z)
		evidenceLog(msg)

	def notifyMove(self):
		"""Test-model supplement (composition-root acceptance): the entity calls its interface ROLE callback (default implementation in interfaces/ROLE.py)."""
		self.onMove(None, None)

	def reqDaoProposal(self, a1):
		"""Avatar cell Cell face declared in Avatar.def; implementation lands
		with its own DEMO-GAME batch (engine checkDefMethod needs
		the name and signature to exist)."""
		pass

	def reqSeizeBody(self, a1):
		"""Avatar cell Cell face declared in Avatar.def; implementation lands
		with its own DEMO-GAME batch (engine checkDefMethod needs
		the name and signature to exist)."""
		pass

	def reqTradeInvite(self, a1):
		"""Avatar cell Cell face declared in Avatar.def; implementation lands
		with its own DEMO-GAME batch (engine checkDefMethod needs
		the name and signature to exist)."""
		pass
