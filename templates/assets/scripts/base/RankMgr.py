# -*- coding: utf-8 -*-
import os
import KBEngine
from KBEDebug import *
import redis_client
import rankings


class RankMgr(KBEngine.Entity):
	def __init__(self):
		KBEngine.Entity.__init__(self)
		addr = os.environ.get("KBE_DEMO_REDIS_ADDR", "127.0.0.1:6379")
		host, _, port = addr.partition(":")
		self._host = host or "127.0.0.1"
		self._port = int(port or 6379)
		self._password = os.environ.get("KBE_DEMO_REDIS_PASS") or None
		self._db = int(os.environ.get("KBE_DEMO_REDIS_DB") or 0)
		self._client = redis_client.RedisClient(
			self._host, self._port, password=self._password, db=self._db)
		self.redisOk = 1 if self._ping() else 0
		INFO_MSG(f"RankMgr[{self.id}] created redis={self._host}:{self._port} "
		         f"db={self._db} ok={self.redisOk}")

	# -- connection ----------------------------------------------------
	def _ping(self):
		try:
			return bool(self._client.ping())
		except redis_client.RedisError:
			return False

	def _mark(self, ok):
		# Health readout tracks the latest command outcome so the drill
		# and ops legs can tell a dead redis from an empty board.
		self.redisOk = 1 if ok else 0

	def _caller(self, caller_id):
		return KBEngine.entities.get(caller_id)

	def _reply(self, caller_id, method, *args):
		caller = self._caller(caller_id)
		if caller is None:
			ERROR_MSG(f"RankMgr[{self.id}] reply skipped: caller {caller_id} gone")
			return False
		getattr(caller, method)(*args)
		return True

	# -- service faces (Avatar -> RankMgr, non-exposed) -----------------
	def rankSubmit(self, caller_id, dbid, name, level, experience, realm, body_level):
		"""Place one avatar on both boards from its live state."""
		ls = rankings.level_score(level, experience)
		ps = rankings.combat_power(level, realm, body_level)
		try:
			rankings.submit(self._client, rankings.BOARD_LEVEL, dbid, name, ls)
			rankings.submit(self._client, rankings.BOARD_POWER, dbid, name, ps)
			self._mark(True)
		except redis_client.RedisError as ex:
			self._mark(False)
			ERROR_MSG(f"RankMgr[{self.id}] submit failed dbid={dbid}: {ex!r}")

	def rankTop(self, caller_id, board_id):
		"""Top-n rows relayed to the caller (who owns the client face)."""
		board = rankings.board_name(board_id)
		if board is None:
			return
		try:
			rows = rankings.top_rows(self._client, board)
			total = rankings.total(self._client, board)
			self._mark(True)
		except redis_client.RedisError as ex:
			self._mark(False)
			ERROR_MSG(f"RankMgr[{self.id}] top query failed board={board}: {ex!r}")
			return
		self._reply(caller_id, "onRankBoardData",
		            board_id, total, rankings.format_rows(rows))

	def rankSelf(self, caller_id, board_id, dbid):
		"""Self rank relayed to the caller."""
		board = rankings.board_name(board_id)
		if board is None:
			return
		try:
			rank, score = rankings.self_rank(self._client, board, dbid)
			total = rankings.total(self._client, board)
			self._mark(True)
		except redis_client.RedisError as ex:
			self._mark(False)
			ERROR_MSG(f"RankMgr[{self.id}] self query failed board={board}: {ex!r}")
			return
		if rank is None:
			rank = 0  # not on board (wire face: 0 = absent)
			score = 0
		self._reply(caller_id, "onRankSelfData",
		            board_id, rank, total, score)

	def rankDrill(self, caller_id, dbid, name, level, experience, realm, body_level):
		"""Acceptance drill: submit + top + self on both boards, every
		assertion inside rankings.drill_check (pure, pytest-pinned).
		Receipt lines ride back one by one; the final line carries ok."""
		try:
			ok, lines = rankings.drill_check(
				self._client, dbid, name, level, experience, realm, body_level)
			self._mark(ok)
		except redis_client.RedisError as ex:
			self._mark(False)
			ok = False
			lines = [f"REDIS ERROR {ex!r}"]
		for seq, line in enumerate(lines, start=1):
			self._reply(caller_id, "onRankDrillReceipt", seq, int(ok), line)
		self._reply(caller_id, "onRankDrillReceipt", 0, int(ok),
		            f"DONE ok={int(ok)} boards=2")

	def onDestroy(self):
		DEBUG_MSG(f"RankMgr[{self.id}].onDestroy")
		self._client.close()
