# -*- coding: utf-8 -*-
import random
import time

import KBEngine
import cultivation
import monster_ai
from Avatar import Avatar
from KBEDebug import *
from config.GameTables import GAME_GLOBAL


# Script-side mirror of <Parent> Avatar def: engine checkDefMethod requires parent class def merging
# Inherited methods (respawn/onMove) are reachable on the subclass script class via MRO.
TIMER_THINK = 1


class Monster(Avatar):
	def __init__(self):
		KBEngine.Entity.__init__(self)
		# AI situation state (engine property aiState in Monster.def; ai* members are script-private state)
		self.aiState = monster_ai.AI_IDLE
		self.aiHomePos = (self.position.x, self.position.y, self.position.z)
		self.aiTargetId = 0
		self.aiMoving = False
		self.aiLastAttackAt = 0.0
		self.aiRng = random.Random()
		self.aiSpeedScale = 1.0  # bind formation slowdown factor (DEMO-GAME-018)
		self.addTimer(0.5, 0.5, TIMER_THINK)

	def onAggro(self, entityId):
		"""
		KBEngine method.
		Aggro target changed
		"""
		DEBUG_MSG("Monster[%i].onAggro: %i" % (self.id, entityId))

	def onDamaged(self, attackerId):
		"""
		KBEngine method.(Monster.def CellMethods)
		Hit counter: set the attacker as aggro target (not limited by AGGRO_RANGE, chased on the next tick)
		"""
		msg = "Monster[%i].onDamaged attacker=Avatar[%i] -> counter-aggro" % (self.id, attackerId)
		INFO_MSG(msg)
		self.aiTargetId = attackerId

	def onMove(self, position, userData=None):
		"""
		interface ROLE.
		Move callback (mixin interface method declared in interfaces/ROLE.def, two-param contract):
		engine movement controller calls same-named onMove(controllerId, userData) each tick
		(entity.cpp:2936); checkDefMethod requires the script parameter count to match def,
		so both def and script use two params -- one signature compatible with both interface and engine callback forms.
		"""
		DEBUG_MSG("Monster[%i].onMove: %s" % (self.id, (position, userData)))

	def onMoveOver(self, controllerId, userarg):
		"""
		KBEngine method.(Engine moveToPoint/moveToEntity arrival callback, entity.cpp:2948)
		"""
		self.aiMoving = False

	def onMoveFailure(self, controllerId, userarg):
		"""
		KBEngine method.(Engine move-failure callback: lost target, etc.; clear state to prevent stuck transitions)
		"""
		self.aiMoving = False
		self.aiTargetId = 0

	def _lootReceiver(self, killer):
		"""DEMO-GAME-049: ask this space's cell for the loot recipient.
		None = not a dungeon (world kills keep the killer); the space cell
		lookup is the entities scan by spaceID (cell mirrors share the
		baseapp entity id, so takeDungeonLoot resolves receivers by id)."""
		for e in KBEngine.entities.values():
			if getattr(e, "className", "") != "Space":
				continue
			if getattr(e, "spaceID", 0) != self.spaceID:
				continue
			receiver = e.takeDungeonLoot(killer.id)
			return receiver
		return None

	def receiveDamage(self, damage, attackerId):
		"""
		KBEngine method.(Override Avatar.receiveDamage)
		Three-stage hit reaction: onDamaged counter-aggro -> parent applies damage/death -> on death settle the killer
		(gold into the Inventory component, experience via base cellAddExperience) then self-destruct.
		"""
		self.onDamaged(attackerId)
		Avatar.receiveDamage(self, damage, attackerId)
		if self.hp <= 0:
			# Only a real Avatar killer earns rewards (monster-vs-monster / environmental kills give no bag or base experience);
			# Unconditional self-destroy -- a reward-branch failure must not swallow destroy, otherwise hp=0 corpses linger on the field.
			killer = KBEngine.entities.get(attackerId)
			if killer is not None and getattr(killer, "className", "") == "Avatar":
				# DEMO-GAME-040 activity multiplier: the drop count and the
				# experience payout double while the matching window is live;
				# the cell avatar carries the base-pushed live value.
				drop_mult = max(1, int(getattr(killer, "activityDropMult", 1)))
				exp_mult = max(1, int(getattr(killer, "activityExpMult", 1)))
				# DEMO-GAME-068: kill-reward numbers come from the exported
				# config tables (config_tables/global.xlsx), not DemoConsts.
				reward_gold = GAME_GLOBAL["goldPerKill"]
				reward_xp = GAME_GLOBAL["xpPerKill"]
				drop_count = GAME_GLOBAL["dropItemCount"] * drop_mult
				# DEMO-GAME-049: inside a party dungeon the loot rule owns
				# the gold/item recipient (round-robin rotation, leader
				# assign, free-for-all = the killer); experience, quests,
				# the arena round and the activity receipt always follow
				# the killer, not the loot.
				receiver = self._lootReceiver(killer)
				owner = receiver if receiver is not None else killer
				owner.bag.gold += reward_gold
				killer.base.cellAddExperience(reward_xp * exp_mult)
				# DEMO-GAME-034 quest hook: kill-goal Task instances on the
				# base side advance by one per kill.
				killer.base.questAddKill()
				# DEMO-GAME-061: accepted bounties require one Monster kill.
				killer.base.onBountyKill()
				# DEMO-GAME-036 arena hook: settles a custodied entrant's
				# round (arenaState gate inside; no-op otherwise).
				killer.base.onArenaKill()
				msg = (f"Monster[{self.id}] KILLED by Avatar[{attackerId}] "
				       f"reward gold+={reward_gold} "
				       f"exp+={reward_xp * exp_mult} "
				       f"drop={drop_count} mult={drop_mult} "
				       f"lootTo={getattr(owner, 'id', attackerId)}")
				INFO_MSG(msg)
				# Drop into bag (DEMO-GAME-013): stacking merge uses the bag.addItem pure-function core.
				owner.bag.addItem(GAME_GLOBAL["dropItemId"], drop_count)
				# DEMO-GAME-040 cell -> base receipt: the base drill counts the
				# live multiplier and the drop count to anchor "double on /
				# back to 1 off" rather than inferring it from the bag.
				killer.base.onActivityDrop(drop_mult, drop_count)
			self.destroy()

	def think(self):
		"""Test-model supplement (integration-root acceptance): cross-class call to parent entity Avatar method (<Parent> Avatar chain)."""
		self.respawn()

	def _pickTarget(self):
		"""Situation acquisition: prefer remembered aggro target, otherwise entitiesInRange picks the nearest living Avatar.

		Engine finding fix: entitiesInRange(radius, entityType) matches by utype,
		def <Parent> inheritance makes Monster and Avatar the same family (in production: with no Avatar present
		monsters pick each other or themselves and fight) -- className filtering is required to separate friend from foe.
		"""
		if self.aiTargetId:
			e = KBEngine.entities.get(self.aiTargetId)
			if e is not None and getattr(e, "hp", 0) > 0:
				return e
			self.aiTargetId = 0
		best = None
		bestDist = None
		for e in self.entitiesInRange(monster_ai.AGGRO_RANGE, "Avatar"):
			if getattr(e, "className", "") != "Avatar":
				continue
			if getattr(e, "hp", 0) <= 0:
				continue
			d = monster_ai.dist(
				(self.position.x, self.position.y, self.position.z),
				(e.position.x, e.position.y, e.position.z),
			)
			if bestDist is None or d < bestDist:
				best, bestDist = e, d
		return best

	def _bindScale(self):
		"""Formation slowdown (DEMO-GAME-018): inside the ring use the bind formation slowdown factor, outside 1.0.
		Formation is a separate utype (no Parent chain), so entitiesInRange hits precisely."""
		radius, factor = cultivation.FORMATION_TYPES.get("bind", (10.0, 0.5))
		scale = 1.0
		for f in self.entitiesInRange(radius, "Formation"):
			if getattr(f, "kind", "") != "bind":
				continue
			dx = self.position.x - f.position.x
			dz = self.position.z - f.position.z
			if (dx * dx + dz * dz) ** 0.5 <= radius and factor < scale:
				scale = factor
		return scale

	def _setState(self, newState):
		if newState == self.aiState:
			return
		msg = "Monster[%i] AI %s -> %s (pos=%.1f,%.1f,%.1f)" % (
			self.id,
			monster_ai.AI_STATE_NAMES.get(self.aiState, str(self.aiState)),
			monster_ai.AI_STATE_NAMES.get(newState, str(newState)),
			self.position.x, self.position.y, self.position.z,
		)
		INFO_MSG(msg)
		self.aiState = newState

	def _moveToPoint(self, point, velocity):
		self.aiMoving = True
		self.moveToPoint(point, velocity, 0.0, None, True, False)

	def onTimer(self, timerID, userArg):
		"""
		KBEngine method.
		AI tick: situation acquisition -> pure-function decision (monster_ai.decide) -> action execution
		"""
		if userArg != TIMER_THINK:
			return
		now = time.time()
		scale = self._bindScale()
		if scale != self.aiSpeedScale:
			msg = "Monster[%i] BIND speed x%.1f (formation ring)" % (self.id, scale)
			INFO_MSG(msg)
			self.aiSpeedScale = scale
		target = self._pickTarget()
		if target is not None:
			self.aiTargetId = target.id
			targetDist = monster_ai.dist(
				(self.position.x, self.position.y, self.position.z),
				(target.position.x, target.position.y, target.position.z),
			)
		else:
			targetDist = None
		distHome = monster_ai.dist(
			(self.position.x, self.position.y, self.position.z), self.aiHomePos
		)
		state, action = monster_ai.decide(
			self.aiState, targetDist, distHome, now - self.aiLastAttackAt
		)
		self._setState(state)

		if action == "wander":
			if not self.aiMoving:
				self._moveToPoint(
					monster_ai.choose_wander_point(self.aiHomePos, monster_ai.WANDER_RADIUS, self.aiRng),
					monster_ai.MOVE_VELOCITY * self.aiSpeedScale,
				)
		elif action == "chase":
			if target is not None and not self.aiMoving:
				self.aiMoving = True
				self.moveToEntity(
					target.id, monster_ai.CHASE_VELOCITY * self.aiSpeedScale,
					monster_ai.ATTACK_RANGE * 0.9, None, True, False
				)
		elif action == "attack":
			if target is not None:
				self.aiLastAttackAt = now
				# Five-element affinity (DEMO-GAME-012): monster attacks share the same multiplier surface; monster defaults
				# dominantRoot=0 (neutral), spawn table can assign roots to enable counterplay.
				mult = cultivation.affinity(
					getattr(self, "dominantRoot", cultivation.ROOT_NONE),
					getattr(target, "dominantRoot", cultivation.ROOT_NONE),
				)
				damage = int(monster_ai.DEMO_DAMAGE * mult)
				target.receiveDamage(damage, self.id)
				msg = "Monster[%i] ATTACK hit Avatar[%i] dmg=%i root=%i vs %i mult=%.2f targetHp=%i" % (
					self.id, target.id, damage,
					getattr(self, "dominantRoot", cultivation.ROOT_NONE),
					getattr(target, "dominantRoot", cultivation.ROOT_NONE), mult, target.hp,
				)
				INFO_MSG(msg)
		elif action == "return":
			if not self.aiMoving:
				self._moveToPoint(self.aiHomePos, monster_ai.MOVE_VELOCITY * self.aiSpeedScale)
		# idle/hold: no movement
