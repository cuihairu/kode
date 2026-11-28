# -*- coding: utf-8 -*-
import KBEngine
from KBEDebug import *

class Account(KBEngine.Proxy):
	def __init__(self):
		KBEngine.Proxy.__init__(self)
		
	def onTimer(self, id, userArg):
		"""
		KBEngine method.
		After using addTimer, this interface is called when the time arrives
		@param id		: ID returned by addTimer
		@param userArg	: data passed as the last argument of addTimer
		"""
		DEBUG_MSG(id, userArg)
		
	def onClientEnabled(self):
		"""
		KBEngine method.
		The entity is now formally activated and usable; its client-side counterpart has been created, so its
		the cell part.
		"""
		INFO_MSG("account[%i] entities enable. entityCall:%s" % (self.id, self.client))
			
	def onLogOnAttempt(self, ip, port, password):
		"""
		KBEngine method.
		Client login failure calls back here
		"""
		INFO_MSG(ip, port, password)
		return KBEngine.LOG_ON_ACCEPT
		
	def onClientDeath(self):
		"""
		KBEngine method.
		The client-side counterpart entity has been destroyed
		"""
		DEBUG_MSG("Account[%i].onClientDeath:" % self.id)
		self.destroy()
