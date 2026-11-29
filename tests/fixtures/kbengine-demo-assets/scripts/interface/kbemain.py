# -*- coding: utf-8 -*-
import os
import KBEngine
from KBEDebug import *
from Poller import Poller

"""
interfaces进程主要处理KBEngine服务端与第三方平台的接入接出工作。
(注意：由于interfaces是一个单线程服务器，如果需要使用python的http服务器库，建议使用异步的（例如：Tornado），否则会卡主线程造成阻塞。对外http请求可以使用KBEngine.urlopen异步请求。))
目前支持几种功能:
1: 注册账号
	当客户端请求注册账号后，请求会由loginapp转发到dbmgr，如果dbmgr挂接了interfaces，则dbmgr将请求转发至这里（KBEngine.onRequestCreateAccount）
	此时脚本收到这个请求之后可以使用各种方式与第三方平台通信，可以使用python的http库也能直接使用socket，当与第三方平台交互完毕之后应该将
	交互的结果返回给引擎baseapp层，通过KBEngine.createAccountResponse能够将信息推送到baseapp层。
	
2：账号登陆
	当客户端请求登陆账号后，请求会由loginapp转发到dbmgr，如果dbmgr挂接了interfaces，则dbmgr将请求转发至这里（KBEngine.onRequestAccountLogin）
	此时脚本收到这个请求之后可以使用各种方式与第三方平台通信，可以使用python的http库也能直接使用socket，当与第三方平台交互完毕之后应该将
	交互的结果返回给引擎baseapp层层，通过KBEngine.accountLoginResponse能够将信息推送到baseapp层。
	
3：充值计费
	当baseapp上请求计费entity.charge()后，请求会由loginapp转发到dbmgr，如果dbmgr挂接了interfaces，则dbmgr将请求转发至这里（KBEngine.onRequestCharge）
	此时脚本收到这个请求之后可以使用各种方式与第三方平台通信，可以使用python的http库也能直接使用socket，当与第三方平台交互完毕之后应该将
	交互的结果返回给引擎baseapp层，通过KBEngine.chargeResponse能够将信息推送到baseapp层entity.charge时给入的回调或者回调到onLoseChargeCB接口。
	
	某些平台要求客户端直接与平台请求计费，平台采用回调服务器的方式来完成请求， 参考“平台回调”。
	
4: 平台回调
	要完成此功能应该在脚本层创建一个socket，
	并将socket挂接到KBEngine中（这样可防止阻塞导致主线程卡），然后监听指定的端口。
	使用KBE的KBEngine.registerReadFileDescriptor()和KBEngine.registerWriteFileDescriptor()，具体查看API文档与Poller.py。
"""

g_poller = Poller()

def onInterfaceAppReady():
	"""
	KBEngine method.
	The interfaces are ready
	"""
	INFO_MSG('onInterfaceAppReady: bootstrapGroupIndex=%s, bootstrapGlobalIndex=%s' % \
	 (os.getenv("KBE_BOOTIDX_GROUP"), os.getenv("KBE_BOOTIDX_GLOBAL")))

	#KBEngine.addTimer(0.01, 1.0, onTick)
	# Poller port is env-tunable (DEMO-GAME-036): two service groups on
	# one host each run an interfaces process, so the arena group shifts
	# its poll port out of the home group's way.
	g_poller.start("localhost", int(os.environ.get("KBE_DEMO_INTERFACES_POLL_PORT", "30040")))

def onTick(timerID):
	"""
	"""
	INFO_MSG('onTick()')

def onInterfaceAppShutDown():
	"""
	KBEngine method.
	Callback fired before this interfaces is shut down
	"""
	INFO_MSG('onInterfaceAppShutDown()')
	g_poller.stop()

def onRequestCreateAccount(registerName, password, datas):
	"""
	KBEngine method.
	Callback for an account-creation request
	@param registerName: name submitted by the client
	@type  registerName: string
	
	@param password: password
	@type  password: string
	
	@param datas: data attached by the client; it may be forwarded to a third-party platform
	@type  datas: bytes
	"""
	INFO_MSG('onRequestCreateAccount: registerName=%s' % (registerName))
	
	commitName = registerName
	
	# The default account name is the submitted name
	realAccountName = commitName 
	
	# Here the request can be submitted to a third-party platform via http or similar means; returned data can go into datas
	# datas is sent back to the client through a callback
	# interfaces is single-threaded, so synchronous http calls tend to block the main thread; prefer
	# KBEngine.urlopen("https://www.baidu.com",onHttpCallback) for async access. Async sockets also work for platform interaction (see Poller.py).
	
	KBEngine.createAccountResponse(commitName, realAccountName, datas, KBEngine.SERVER_SUCCESS)
	
def onRequestAccountLogin(loginName, password, datas):
	"""
	KBEngine method.
	Callback for a login request
	@param loginName: name submitted by the client
	@type  loginName: string
	
	@param password: password
	@type  password: string
	
	@param datas: data attached by the client; it may be forwarded to a third-party platform
	@type  datas: bytes
	"""
	INFO_MSG('onRequestAccountLogin: registerName=%s' % (loginName))
	
	commitName = loginName
	
	# The default account name is the submitted name
	realAccountName = commitName 
	
	# Here the request can be submitted to a third-party platform via http or similar means; returned data can go into datas
	# datas is sent back to the client through a callback
	# interfaces is single-threaded, so synchronous http calls tend to block the main thread; prefer
	# KBEngine.urlopen("https://www.baidu.com",onHttpCallback) for async access. Async sockets also work for platform interaction (see Poller.py).
	
	# KBEngine.SERVER_ERR_LOCAL_PROCESSING means login verification succeeded but dbmgr still checks the account password; KBEngine.SERVER_SUCCESS skips that password check
	KBEngine.accountLoginResponse(commitName, realAccountName, datas, KBEngine.SERVER_ERR_LOCAL_PROCESSING)
	
def onRequestCharge(ordersID, entityDBID, datas):
	"""
	KBEngine method.
	Callback for a billing request
	@param ordersID: ID of the order
	@type  ordersID: uint64
	
	@param entityDBID: DBID of the entity that submitted the order
	@type  entityDBID: uint64
	
	@param datas: data attached by the client; it may be forwarded to a third-party platform
	@type  datas: bytes
	"""
	INFO_MSG('onRequestCharge: entityDBID=%s, entityDBID=%s' % (ordersID, entityDBID))
	
	# Here the request can be submitted to a third-party platform via http or similar means; returned data can go into datas
	# datas is passed to the baseapp order callback; see the charge entry in the API manual
	# interfaces is single-threaded, so synchronous http calls tend to block the main thread; prefer
	# KBEngine.urlopen("https://www.baidu.com",onHttpCallback) for async access. Async sockets also work for platform interaction (see Poller.py).
	
	KBEngine.chargeResponse(ordersID, datas, KBEngine.SERVER_SUCCESS)

