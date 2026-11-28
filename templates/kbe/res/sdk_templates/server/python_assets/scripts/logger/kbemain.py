# -*- coding: utf-8 -*-
import os
import KBEngine
from KBEDebug import *

"""
logger进程主要处理KBEngine服务端的日志保存工作。
"""

def onLoggerAppReady():
	"""
	KBEngine method.
	logger is ready
	"""
	INFO_MSG('onLoggerAppReady: bootstrapGroupIndex=%s, bootstrapGlobalIndex=%s' % \
	 (os.getenv("KBE_BOOTIDX_GROUP"), os.getenv("KBE_BOOTIDX_GLOBAL")))

def onLoggerAppShutDown():
	"""
	KBEngine method.
	Callback before this logger is shut down
	"""
	INFO_MSG('onLoggerAppShutDown()')

def onReadyForShutDown():
	"""
	KBEngine method.
	The process asks the script layer: I am shutting down, are the scripts ready?
	If True is returned, the process enters shutdown; any other value makes it ask again after a delay.
	Users can do script-level cleanup on message receipt so script-side work is not lost on shutdown.
	"""
	INFO_MSG('onReadyForShutDown()')
	return True

def onLogWrote(logData):
	"""
	KBEngine method.
	Callback after logger writes a log entry,
	Users who need to can write logs elsewhere here (e.g. a database)
	If False is returned, this log entry is not written to the disk file.
	If a string is returned, the log entry is replaced with that content.
	@param logData: bytes
	"""
	return True

