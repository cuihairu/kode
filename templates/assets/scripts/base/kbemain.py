# -*- coding: utf-8 -*-
import os
import KBEngine
from KBEDebug import *

def _localSingleton(class_name, prop=None, value=None):
	"""First locally loaded entity of a class (optionally matching a
	property). The restore-or-create boot guards consult this: the
	engine autoload runs before onBaseAppReady, so a present singleton
	means the persisted row already came back."""
	for e in KBEngine.entities.values():
		if getattr(e, "className", "") != class_name:
			continue
		if prop is not None and getattr(e, prop, None) != value:
			continue
		return e
	return None

def onBaseAppReady(isBootstrap):
	"""
	KBEngine method.
	The baseapp is ready
	@param isBootstrap: whether this is the first baseapp to start
	@type isBootstrap: BOOL
	"""
	INFO_MSG('onBaseAppReady: isBootstrap=%s, appID=%s, bootstrapGroupIndex=%s, bootstrapGlobalIndex=%s' % \
	 (isBootstrap, os.getenv("KBE_COMPONENTID"), os.getenv("KBE_BOOTIDX_GROUP"), os.getenv("KBE_BOOTIDX_GLOBAL")))

	# Mini ARPG: create the space manager as soon as the baseapp is ready (it creates a Space per space index)
	KBEngine.createEntityLocally("Spaces", {})

	# DEMO-GAME-070: the domain-clock singleton (openTime row in
	# tbl_Server; first boot stamps it, restart legs restore it).
	# Activity windows/joins and the day-week reset tick
	# (DEMO-GAME-071) judge time only through this row.
	# The engine autoloads shouldAutoLoad rows (writeToDB(_, 1)) back
	# BEFORE onBaseAppReady fires, so the create path only runs when no
	# restored row is in place -- an unconditional create duplicated
	# the row on every restart (2026-12-03 real-machine finding).
	_svr = _localSingleton("Server")
	if _svr is None:
		KBEngine.createEntityLocally("Server", {})
		INFO_MSG("onBaseAppReady: Server singleton created")
	else:
		INFO_MSG("onBaseAppReady: Server singleton restored id=%s openTime=%s"
			% (_svr.id, getattr(_svr, "openTime", 0)))

	# DEMO-GAME-040: two resident activity rows (double drop / double
	# exp). Same restore-or-create guard as Server: the autoloaded rows
	# come back by activityId and a blind create would stack a second
	# pair (the same restart finding produced four Activity rows).
	for _activityId in (1, 2):
		if _localSingleton("Activity", "activityId", _activityId) is not None:
			INFO_MSG("onBaseAppReady: Activity[%i] restored" % _activityId)
			continue
		KBEngine.createEntityLocally("Activity", {"activityId": _activityId})
		INFO_MSG("onBaseAppReady: Activity[%i] created" % _activityId)

	# DEMO-GAME-036: the cross-server arena referee lives only on the
	# arena service group (run-demo-engine.sh exports KBE_DEMO_GROUP=2
	# there, "arena" accepted as the mnemonic alias); home groups never
	# spawn it.
	if os.environ.get("KBE_DEMO_GROUP") in ("arena", "2"):
		KBEngine.createEntityLocally("ArenaMgr", {})
		INFO_MSG("onBaseAppReady: arena group -> ArenaMgr created")

	# DEMO-GAME-041: the ranking service, home groups only (the arena
	# referee group keeps no boards). The sorted sets live in redis
	# (KBE_DEMO_REDIS_ADDR, default 127.0.0.1:6379) so scores survive
	# restarts; the entity keeps no row of its own and is rebuilt every
	# boot -- hence plain create, no restore guard (ArenaMgr shape).
	if os.environ.get("KBE_DEMO_GROUP") not in ("arena", "2"):
		if _localSingleton("RankMgr") is None:
			KBEngine.createEntityLocally("RankMgr", {})
			INFO_MSG("onBaseAppReady: RankMgr created")
		else:
			INFO_MSG("onBaseAppReady: RankMgr present")
		if _localSingleton("RankedMgr") is None:
			KBEngine.createEntityLocally("RankedMgr", {})
			INFO_MSG("onBaseAppReady: RankedMgr created")
		if _localSingleton("MazeMgr") is None:
			KBEngine.createEntityLocally("MazeMgr", {})
			INFO_MSG("onBaseAppReady: MazeMgr created")
		if _localSingleton("ChallengeMgr") is None:
			KBEngine.createEntityLocally("ChallengeMgr", {})
			INFO_MSG("onBaseAppReady: ChallengeMgr created")

		# DEMO-GAME-047: the resident shop, home groups only (same
		# createEntityLocally + _localSingleton shape as RankMgr; process
		# resident, the goods ARRAY re-seeds every boot).
		if _localSingleton("Mall") is None:
			KBEngine.createEntityLocally("Mall", {})
			INFO_MSG("onBaseAppReady: Mall created")
		else:
			INFO_MSG("onBaseAppReady: Mall present")

def onReadyForLogin(isBootstrap):
	"""
	KBEngine method.
	If the return value is >= 1.0, initialization is fully complete; otherwise return a readiness progress value from 0.0 to 1.0.
	Login is only opened once the script layer has fully finished initializing.
	@param isBootstrap: whether this is the first baseapp to start
	@type isBootstrap: BOOL
	"""
	return 1.0

def onReadyForShutDown():
	"""
	KBEngine method.
	The process asks the script layer: I am about to shut down, is the script ready?
	Returning True makes the process enter the shutdown sequence; any other value makes it ask again after a while.
	On receiving this message you can clean up script-layer data so the script layer's work is not lost to the shutdown.
	"""
	INFO_MSG('onReadyForShutDown()')
	return True

def onBaseAppShutDown(state):
	"""
	KBEngine method.
	Callback invoked before this baseapp is shut down
	@param state: 0 : before all clients are disconnected
				  1 : before all entities are written to the database
				  2 : after all entities have been written to the database
	@type state: int
	"""
	INFO_MSG('onBaseAppShutDown: state=%i' % state)
		
def onInit(isReload):
	import KodeHotReload
	KodeHotReload.start("base", bool(isReload))
	"""
	KBEngine method.
	当引擎启动后初始化完所有的脚本后这个接口被调用
	@param isReload: 是否是被重写加载脚本后触发的
	@type isReload: bool
	"""
	INFO_MSG('onInit::isReload:%s' % isReload)

def onFini():
	"""
	KBEngine method.
	The engine is shutting down
	"""
	import KodeHotReload
	KodeHotReload.stop()
	INFO_MSG('onFini()')
	
def onCellAppDeath(addr):
	"""
	KBEngine method.
	A cellapp has died
	"""
	WARNING_MSG('onCellAppDeath: %s' % (str(addr)))
	
def onGlobalData(key, value):
	"""
	KBEngine method.
	globalData has changed
	"""
	DEBUG_MSG('onGlobalData: %s' % key)
	
def onGlobalDataDel(key):
	"""
	KBEngine method.
	globalData has been deleted
	"""
	DEBUG_MSG('onDelGlobalData: %s' % key)
	
def onBaseAppData(key, value):
	"""
	KBEngine method.
	baseAppData has changed
	"""
	DEBUG_MSG('onBaseAppData: %s' % key)
	
def onBaseAppDataDel(key):
	"""
	KBEngine method.
	baseAppData has been deleted
	"""
	DEBUG_MSG('onBaseAppDataDel: %s' % key)

def onLoseChargeCB(ordersID, dbid, success, datas):
	"""
	KBEngine method.
	An unknown order was processed, possibly because its record was purged by billing
	after a timeout, while a third-party recharge callback was received
	"""
	DEBUG_MSG('onLoseChargeCB: ordersID=%s, dbid=%i, success=%i, datas=%s' % \
							(ordersID, dbid, success, datas))


