// Copyright 2008-2018 Yolo Technologies, Inc. All Rights Reserved. https://www.comblockengine.com


#ifndef KBE_BASEAPPMGR_H
#define KBE_BASEAPPMGR_H

#include "baseapp.h"
#include "server/kbemain.h"
#include "server/serverapp.h"
#include "server/idallocate.h"
#include "server/serverconfig.h"
#include "server/forward_messagebuffer.h"
#include "common/timer.h"
#include "network/endpoint.h"

namespace KBEngine{

class Baseappmgr :	public ServerApp, 
					public Singleton<Baseappmgr>
{
public:
	enum TimeOutType
	{
		TIMEOUT_GAME_TICK = TIMEOUT_SERVERAPP_MAX + 1
	};
	
	Baseappmgr(Network::EventDispatcher& dispatcher, 
		Network::NetworkInterface& ninterface, 
		COMPONENT_TYPE componentType,
		COMPONENT_ID componentID);

	~Baseappmgr();
	
	bool run();
	
	virtual void onChannelDeregister(Network::Channel * pChannel);
	virtual void onAddComponent(const Components::ComponentInfos* pInfos);

	void handleTimeout(TimerHandle handle, void * arg);
	void handleGameTick();

	/* Initialization-related interfaces */
	bool initializeBegin();
	bool inInitialize();
	bool initializeEnd();
	void finalise();

	COMPONENT_ID findFreeBaseapp();
	void updateBestBaseapp();

	/** Network interface
		baseapp::createEntityAnywhere queries the best component ID currently available
	*/
	void reqCreateEntityAnywhereFromDBIDQueryBestBaseappID(Network::Channel* pChannel, MemoryStream& s);

	/** Network interface
		Received baseapp::createEntityAnywhere request to create a baseEntity on an idle baseapp
		@param sp: this packet stores: entityType	: entity class, defined in entities.xml;
									strInitData	: initial data for the entity after creation,
									to be unpacked with pickle.loads;
									componentID	: component ID of the baseapp requesting entity creation
	*/
	void reqCreateEntityAnywhere(Network::Channel* pChannel, MemoryStream& s);

	/** Network interface
	Received baseapp::createEntityRemotely request to create a baseEntity on an idle baseapp
	@param sp: this packet stores: entityType	: entity class, defined in entities.xml;
	strInitData	: initial data for the entity after creation, to be unpacked with
	pickle.loads;
	componentID	: component ID of the baseapp requesting entity creation
	*/
	void reqCreateEntityRemotely(Network::Channel* pChannel, MemoryStream& s);

	/** Network interface
		Received baseapp::createEntityAnywhereFromDBID request to create a baseEntity on an idle baseapp
	*/
	void reqCreateEntityAnywhereFromDBID(Network::Channel* pChannel, MemoryStream& s);

	/** Network interface
		Received baseapp::createEntityRemotelyFromDBID request to create a baseEntity on an idle baseapp
	*/
	void reqCreateEntityRemotelyFromDBID(Network::Channel* pChannel, MemoryStream& s);
	
	/** Network interface
		Message forwarding: an app wants to forward a message through this app to another app.
	*/
	void forwardMessage(Network::Channel* pChannel, MemoryStream& s);

	/** Network interface
		A newly logged-in account has the right to enter a baseapp; now the account
		must be registered with the baseapp so that it allows login there.
	*/
	void registerPendingAccountToBaseapp(Network::Channel* pChannel, MemoryStream& s);

	/** Network interface
		A newly logged-in account has the right to enter a baseapp; now the account
		must be registered with the specified baseapp so that it allows login there.
	*/
	void registerPendingAccountToBaseappAddr(Network::Channel* pChannel, MemoryStream& s);

	/** Network interface
		A baseapp sends its address to loginapp, which forwards it to the client.
	*/
	void onPendingAccountGetBaseappAddr(Network::Channel* pChannel, 
								  std::string& loginName, std::string& accountName, 
								  std::string& addr, uint16 tcp_port, uint16 udp_port);

	/** Network interface
		Update baseapp status.
	*/
	void updateBaseapp(Network::Channel* pChannel, COMPONENT_ID componentID,
								ENTITY_ID numEntitys, ENTITY_ID numProxices, float load, uint32 flags);

	/** Network interface
		A baseapp synchronizes its initialization information
		startGlobalOrder: global start order, covering the various components
		startGroupOrder: start order within the group, e.g. which one starts among all baseapps.
	*/
	void onBaseappInitProgress(Network::Channel* pChannel, COMPONENT_ID cid, float progress);

	/**
		Send the assigned baseapp address to loginapp and forward it to the client.
	*/
	void sendAllocatedBaseappAddr(Network::Channel* pChannel, 
								  std::string& loginName, std::string& accountName, 
								  const std::string& addr, uint16 tcp_port, uint16 udp_port);

	bool componentsReady();
	bool componentReady(COMPONENT_ID cid);

	std::map< COMPONENT_ID, Baseapp >& baseapps();

	uint32 numLoadBalancingApp();

	/** Network interface
		Query load information of all related processes
	*/
	void queryAppsLoads(Network::Channel* pChannel, MemoryStream& s);

	/** Network interface
		a baseapp requests email binding (the reply needs to locate loginapp's address)
	*/
	void reqAccountBindEmailAllocCallbackLoginapp(Network::Channel* pChannel, COMPONENT_ID reqBaseappID, ENTITY_ID entityID, std::string& accountName, std::string& email,
		SERVER_ERROR_CODE failedcode, std::string& code);

	/** Network interface
		Request email binding; loginapp replies that loginapp's address needs to be located
	*/
	void onReqAccountBindEmailCBFromLoginapp(Network::Channel* pChannel, COMPONENT_ID reqBaseappID, ENTITY_ID entityID, std::string& accountName, std::string& email,
		SERVER_ERROR_CODE failedcode, std::string& code, std::string& loginappCBHost, uint16 loginappCBPort);

protected:
	TimerHandle													gameTimer_;

	ForwardAnywhere_MessageBuffer								forward_anywhere_baseapp_messagebuffer_;
	ForwardComponent_MessageBuffer								forward_baseapp_messagebuffer_;

	COMPONENT_ID												bestBaseappID_;

	std::map< COMPONENT_ID, Baseapp >							baseapps_;

	KBEUnordered_map< std::string, COMPONENT_ID >				pending_logins_;

	float														baseappsInitProgress_;
};

}

#endif // KBE_BASEAPPMGR_H
