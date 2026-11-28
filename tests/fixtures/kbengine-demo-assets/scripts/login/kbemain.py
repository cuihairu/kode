# -*- coding: utf-8 -*-
import os
import KBEngine
from KBEDebug import *

"""
loginapp进程主要处理KBEngine服务端登陆、创建账号等工作。
目前脚本支持几种功能:
1: 注册账号检查
2：登陆检查
3：自定义socket回调，参考interface中Poller实现
"""


def onLoginAppReady():
	"""
	KBEngine method.
	loginapp is ready
	"""
	INFO_MSG('onLoginAppReady: bootstrapGroupIndex=%s, bootstrapGlobalIndex=%s' % \
	 (os.getenv("KBE_BOOTIDX_GROUP"), os.getenv("KBE_BOOTIDX_GLOBAL")))

	#KBEngine.addTimer(0.01, 1.0, onTick)

def onTick(timerID):
	"""
	"""
	INFO_MSG('onTick()')

def onLoginAppShutDown():
	"""
	KBEngine method.
	Callback before this loginapp shuts down
	"""
	INFO_MSG('onLoginAppShutDown()')

def onRequestLogin(loginName, password, clientType, datas):
	"""
	KBEngine method.
	Callback when an account requests login
	Login can be queued here, with queue information stored in datas
	"""
	INFO_MSG('onRequestLogin() loginName=%s, clientType=%s' % (loginName, clientType))

	errorno = KBEngine.SERVER_SUCCESS
	
	if len(loginName) > 64:
		errorno = KBEngine.SERVER_ERR_NAME

	if len(password) > 64:
		errorno = KBEngine.SERVER_ERR_PASSWORD

	return (errorno, loginName, password, clientType, datas)

def onLoseLogin(loginName):
	"""
	KBEngine method.
	Callback when a connection drops during a login request
	"""
	pass

def onLoginCallbackFromDB(loginName, accountName, errorno, datas):
	"""
	KBEngine method.
	DB verification callback after an account requests login
	loginName: the login name, i.e. the name entered by the client at login.
	accountName: the account name returned by dbmgr.
	errorno: KBEngine.SERVER_ERR_*
	This mechanism supports a multi-name account system or multiple third-party account systems logging into the server.
	Along with the baseapp address, the client receives this account name and should use it to log into baseapp
	"""
	INFO_MSG('onLoginCallbackFromDB() loginName=%s, accountName=%s, errorno=%s' % (loginName, accountName, errorno))
	
def onRequestCreateAccount(accountName, password, datas):
	"""
	KBEngine method.
	Callback when account creation is requested
	"""
	INFO_MSG('onRequestCreateAccount() %s' % (accountName))

	errorno = KBEngine.SERVER_SUCCESS
	
	if len(accountName) > 64:
		errorno = KBEngine.SERVER_ERR_NAME

	if len(password) > 64:
		errorno = KBEngine.SERVER_ERR_PASSWORD
		
	return (errorno, accountName, password, datas)

def onCreateAccountCallbackFromDB(accountName, errorno, datas):
	"""
	KBEngine method.
	DB verification callback after an account requests registration
	errorno: KBEngine.SERVER_ERR_*
	"""
	INFO_MSG('onCreateAccountCallbackFromDB() accountName=%s, errorno=%s' % (accountName, errorno))
