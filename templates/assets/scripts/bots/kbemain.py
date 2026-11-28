# -*- coding: utf-8 -*-
import KBEngine
from KBEDebug import *

def onInit(isReload):
	"""
	KBEngine method.
	Called after the engine starts and all scripts have been initialized
	@param isReload: whether triggered by a script reload
	@type isReload: bool
	"""
	DEBUG_MSG('onInit::isReload:%s' % isReload)

def onStart():
	"""
	KBEngine method.
	After onInitialize, the engine calls this interface when the game is about to start.
	"""
	pass

def onFinish():
	"""
	KBEngine method.
	The engine calls this interface when the client is about to close
	Game resource cleanup can be done here
	"""
	pass
