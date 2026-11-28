# -*- coding: utf-8 -*-
import os
import KBEngine
from KBEDebug import *

"""
"""

def onDBMgrReady():
	"""
	KBEngine method.
	dbmgr is ready
	"""
	INFO_MSG('onDBMgrReady: bootstrapGroupIndex=%s, bootstrapGlobalIndex=%s' % \
	 (os.getenv("KBE_BOOTIDX_GROUP"), os.getenv("KBE_BOOTIDX_GLOBAL")))

	#KBEngine.addTimer(0.01, 1.0, onTick)

def onTick(timerID):
	"""
	"""
	INFO_MSG('onTick()')

def onDBMgrShutDown():
	"""
	KBEngine method.
	Callback before this dbmgr is shut down
	"""
	INFO_MSG('onDBMgrShutDown()')

def onSelectAccountDBInterface(accountName):
	"""
	KBEngine method.
	This callback returns the database interface for an account; once selected, all dbmgr operations for that account are handled by that interface
	Database interfaces are defined in kbengine_defs.xml->dbmgr->databaseInterfaces.
	This interface lets you decide, based on accountName, which database an account is stored in.
	"""
	return "default"
