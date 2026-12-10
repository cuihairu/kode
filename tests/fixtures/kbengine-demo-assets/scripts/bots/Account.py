# -*- coding: utf-8 -*-
import KBEngine
import copy
from KBEDebug import *

# DEMO-GAME-069 race drill state shared by every bots account in the
# process (the bots script surface is one module instance per process).
_RACE_DRILL_NATIVE = 255
_RACE_DRILL_DONE = 6
_raceDrill = {"armed": False, "intent": "ARM"}

class Account(KBEngine.Entity):
	def __init__(self):
		KBEngine.Entity.__init__(self)
		DEBUG_MSG(f"Account::__init__:{self.__dict__}.")

	def onLoginOK(self):
		"""
		KBEngine method.(server-side Account.onClientEnabled notification)
		Login ready: select an avatar (a roster miss falls through to
		reqCreateAvatar server-side). DEMO-GAME-024 round trip: on a
		re-boot the same account reads its avatar straight from the DB.
		Pass an empty name; the server picks the account's roster first
		entry (024 real-machine findings: bots client entity ids drift
		every boot (id bases flip with the app start order) so entity-id
		names never match the roster, and accountName is empty on the
		bots client entity too -- selection therefore lives server-side,
		where the persisted roster is the stable mapping).
		"""
		INFO_MSG(f"bots Account[{self.id}].onLoginOK: reqSelectAvatar")
		msg = f"bots Account[{self.id}].onLoginOK: reqSelectAvatar"
		INFO_MSG(msg)
		# DEMO-GAME-069 race drill: the only account hook the engine
		# dispatches is onLoginOK (the prop-set hooks and initializeEntity
		# never reach the bots entity, Avatar.py fact 4), and this one runs
		# before the buffered account props apply -- so every drill step is
		# RPC call-response driven: the base pushes each next probe or
		# state read through this account's ClientMethods (probe 255's
		# createAvatar enters the world last and is the enter-world marker).
		# The roster here is the login blob (empty at every boot), so a
		# replay cannot be read off it: the intent rides the process and
		# the base answers it (its persisted roster knows the row). The
		# drill account logs in FIRST (it is the only account whose
		# onLoginOK the engine dispatches); any later boot re-arms and is
		# answered REPLAY, which never rewrites the persisted row.
		if not _raceDrill["armed"]:
			_raceDrill["armed"] = True
			self.base.reqRaceDrill(0, _raceDrill["intent"])
		# An empty-name select that misses creates a throwaway avatar and
		# hands the client over, so this hook never fires again: once the
		# select answered with a real avatar id, probe DONE is sent with
		# every further login tick (the bots loop's own cadence).
		if getattr(self, "id", 0) > 0:
			self.base.reqSelectAvatar("")
			self.base.reqRaceDrill(_RACE_DRILL_DONE)
		else:
			self.base.reqSelectAvatar("")
		self._raceEntered()

	def _raceEntered(self):
		"""Drain the base enter-world pushes (ids of the drill avatar's
		entries; 0 = not the drill avatar)."""
		seen = getattr(self.clientapp, "_raceEntered", None)
		if not seen:
			return
		while seen:
			value = seen.pop(0)
			msg = f"bots Account[{self.id}] RACE DRILL ENTER avatar={value}"
			INFO_MSG(msg)
			self._raceAck("ENTER")

	def onRaceDrillState(self, tag, race):
		"""Base-side race readback (Account.def ClientMethods): tag names
		the leg (DONE / NATIVE / DB / REPLAY / REREAD). Every
		bots account shares the clientapp, so one receipt fans the tag
		out once per bots loop instead of once per account."""
		msg = f"bots Account[{self.id}] RACE DRILL {tag} race={race}"
		INFO_MSG(msg)
		self._raceAck(tag)

	def _raceAck(self, tag):
		"""The base runs the read legs one RPC apart: ack each receipt."""
		if tag in ("DONE", "NATIVE", "ENTER") and self.base is not None:
			self.base.reqRaceDrillAck(tag)

	def onRaceDrillReceipt(self, probe):
		"""Race drill native-arg readback (Account.def ClientMethods): the
		engine's own view of the 255 value after the UINT8 wire decode."""
		msg = f"bots Account[{self.id}] RACE DRILL RECEIPT native={probe}"
		INFO_MSG(msg)
