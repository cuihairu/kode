# -*- coding: utf-8 -*-
import KBEngine
import trading
from KBEDebug import *


TRADE_EVENT_ACCEPTED = 2
TRADE_EVENT_OFFER_CHANGED = 3
TRADE_EVENT_LOCKED = 4
TRADE_EVENT_COMPLETED = 5
TRADE_EVENT_DECLINED = 6
TRADE_EVENT_CANCELLED = 7
TRADE_EVENT_FAILED = 8


class Trade(KBEngine.Entity):
	"""Transient Base-side trade coordinator (DEMO-GAME-046)."""

	def __init__(self):
		KBEngine.Entity.__init__(self)

	def _avatar(self, dbid):
		for entity in KBEngine.entities.values():
			if (getattr(entity, "className", "") == "Avatar"
					and int(getattr(entity, "databaseID", 0) or 0) == int(dbid)):
				return entity
		return None

	def _member_bit(self, dbid):
		if int(dbid) == int(self.initiatorDbid):
			return 1
		if int(dbid) == int(self.acceptorDbid):
			return 2
		return 0

	def _notify(self, event, actorDbid=0):
		for dbid in (self.initiatorDbid, self.acceptorDbid):
			avatar = self._avatar(dbid)
			if avatar is not None and avatar.client is not None:
				avatar.client.onTradeEvent(
					self.id, event, actorDbid, self.state,
					self.lockMask, self.confirmMask,
					list(self.initiatorOffers), list(self.acceptorOffers))

	def _finish(self, event, actorDbid=0, completed=False):
		self.state = 2 if completed else 3
		for dbid in (self.initiatorDbid, self.acceptorDbid):
			avatar = self._avatar(dbid)
			if avatar is None:
				continue
			if getattr(avatar, "tradeId", 0) == self.id:
				avatar.tradeId = 0
				if completed:
					avatar.writeToDB()
		self._notify(event, actorDbid)
		self.destroy()

	def onTradeReply(self, dbid, accepted):
		"""Only the invited participant can accept or decline once."""
		if (self.state != 0 or self.accepted or int(dbid) != int(self.acceptorDbid)
				or accepted not in (0, 1)):
			return
		if accepted == 0:
			self._finish(TRADE_EVENT_DECLINED, dbid)
			return
		self.accepted = 1
		self._notify(TRADE_EVENT_ACCEPTED, dbid)

	def onTradeSetOffer(self, dbid, offers):
		"""Offer edits invalidate both locks and confirmations."""
		if self.state != 0 or not self.accepted:
			return
		member = self._member_bit(dbid)
		canonical = trading.normalize_offers(offers)
		if not member or canonical is None:
			return
		if member == 1:
			self.initiatorOffers = canonical
		else:
			self.acceptorOffers = canonical
		self.lockMask = 0
		self.confirmMask = 0
		self._notify(TRADE_EVENT_OFFER_CHANGED, dbid)

	def onTradeLock(self, dbid):
		if self.state != 0 or not self.accepted:
			return
		member = self._member_bit(dbid)
		if not member:
			return
		self.lockMask = int(self.lockMask) | member
		if self.lockMask == 3:
			self.state = 1
			self.confirmMask = 0
		self._notify(TRADE_EVENT_LOCKED, dbid)

	def onTradeConfirm(self, dbid):
		if self.state != 1:
			return
		member = self._member_bit(dbid)
		if not member:
			return
		self.confirmMask = int(self.confirmMask) | member
		if self.confirmMask != 3:
			self._notify(TRADE_EVENT_LOCKED, dbid)
			return
		left = self._avatar(self.initiatorDbid)
		right = self._avatar(self.acceptorDbid)
		if (left is None or right is None or not getattr(left, "cell", None)
				or not getattr(right, "cell", None)):
			self._finish(TRADE_EVENT_FAILED)
			return
		self.state = 4  # settlement request in flight; cancellation is closed
		left.cell.settleTrade(
			self.id, right.id,
			list(self.initiatorOffers), list(self.acceptorOffers))

	def onTradeCancel(self, dbid):
		if self.state in (2, 3, 4) or not self._member_bit(dbid):
			return
		self._finish(TRADE_EVENT_CANCELLED, dbid)

	def onTradeSettled(self, dbid, ok):
		if self.state != 4 or int(dbid) != int(self.initiatorDbid):
			return
		if ok == 1:
			self._finish(TRADE_EVENT_COMPLETED, dbid, completed=True)
		else:
			self._finish(TRADE_EVENT_FAILED)
