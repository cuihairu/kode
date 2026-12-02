# -*- coding: utf-8 -*-
import os
import KBEngine
from KBEDebug import *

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
	KBEngine.createEntityLocally("Server", {})
	INFO_MSG("onBaseAppReady: Server singleton created")

	# DEMO-GAME-040: two resident activity rows (double drop / double
	# exp). Their writeToDB calls register them for autoload, so on a
	# restart the rows come back from the database without duplicating.
	for _activityId in (1, 2):
		KBEngine.createEntityLocally("Activity", {"activityId": _activityId})
		INFO_MSG("onBaseAppReady: Activity[%i] created" % _activityId)

	# DEMO-GAME-036: the cross-server arena referee lives only on the
	# arena service group (run-demo-engine.sh exports KBE_DEMO_GROUP=2
	# there, "arena" accepted as the mnemonic alias); home groups never
	# spawn it.
	if os.environ.get("KBE_DEMO_GROUP") in ("arena", "2"):
		KBEngine.createEntityLocally("ArenaMgr", {})
		INFO_MSG("onBaseAppReady: arena group -> ArenaMgr created")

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


