// Copyright 2008-2018 Yolo Technologies, Inc. All Rights Reserved. https://www.comblockengine.com


#ifndef KBE_CELLAPPMGR_H
#define KBE_CELLAPPMGR_H

#include "cellapp.h"
#include "space_viewer.h"
#include "server/kbemain.h"
#include "server/serverapp.h"
#include "server/idallocate.h"
#include "server/serverconfig.h"
#include "server/forward_messagebuffer.h"
#include "common/timer.h"
#include "network/endpoint.h"

namespace KBEngine{


class Cellappmgr :	public ServerApp,
					public Singleton<Cellappmgr>
{
public:
	enum TimeOutType
	{
		TIMEOUT_GAME_TICK = TIMEOUT_SERVERAPP_MAX + 1
	};

	Cellappmgr(Network::EventDispatcher& dispatcher,
		Network::NetworkInterface& ninterface,
		COMPONENT_TYPE componentType,
		COMPONENT_ID componentID);

	~Cellappmgr();

	bool run();

	virtual void onChannelDeregister(Network::Channel * pChannel);

	void handleTimeout(TimerHandle handle, void * arg);
	void handleGameTick();

	/* Initialization related interfaces */
	bool initializeBegin();
	bool inInitialize();
	bool initializeEnd();
	void finalise();

	/** Find the idlest cellapp */
	COMPONENT_ID findFreeCellapp(void);
	void updateBestCellapp();

	/** Network interface
		A baseEntity requests to be created in a new space
	*/
	void reqCreateCellEntityInNewSpace(Network::Channel* pChannel, MemoryStream& s);

	/** Network interface
		A baseEntity requests to be created in a new space
	*/
	void reqRestoreSpaceInCell(Network::Channel* pChannel, MemoryStream& s);

	/** Network interface
		Message forwarding: one app wants a message relayed to another app through this app.
	*/
	void forwardMessage(Network::Channel* pChannel, MemoryStream& s);

	/** Network interface
		Update the cellapp status.
	*/
	void updateCellapp(Network::Channel* pChannel, COMPONENT_ID componentID, ENTITY_ID numEntities, float load, uint32 flags);

	/** Network interface
		A cellapp syncs its own initialization info
		startGlobalOrder: global startup order, covering all the different component types
		startGroupOrder: startup order within a group, e.g. which baseapp is the first to start among all baseapps.
	*/
	void onCellappInitProgress(Network::Channel* pChannel, COMPONENT_ID cid, float progress,
		COMPONENT_ORDER componentGlobalOrder, COMPONENT_ORDER componentGroupOrder);

	bool componentsReady();
	bool componentReady(COMPONENT_ID cid);

	void removeCellapp(COMPONENT_ID cid);
	Cellapp& getCellapp(COMPONENT_ID cid);
	std::map< COMPONENT_ID, Cellapp >& cellapps();

	uint32 numLoadBalancingApp();

	/* Using groupOrderID as the sort key,
	   append a cellapp component id to the cellapp_cids_ list
	*/
	void addCellappComponentID(COMPONENT_ID cid);

	/** Network interface
	Query load information of all related processes
	*/
	void queryAppsLoads(Network::Channel* pChannel, MemoryStream& s);

	/** Network interface
	Query space information of all related processes
	*/
	void querySpaces(Network::Channel* pChannel, MemoryStream& s);

	/** Network interface
	Update space information of related processes. Note: this spaceData is not the spaceData described in the API docs;
	it refers to some information about the space
	*/
	void updateSpaceData(Network::Channel* pChannel, MemoryStream& s);

	/** Network interface
	A tool requests to change the space viewer (covers both adding and removing)
	For an update request, a viewer for that address is created automatically when none exists on the server; a removal request states the removal explicitly
	*/
	void setSpaceViewer(Network::Channel* pChannel, MemoryStream& s);

protected:
	TimerHandle							gameTimer_;
	ForwardAnywhere_MessageBuffer		forward_anywhere_cellapp_messagebuffer_;
	ForwardComponent_MessageBuffer		forward_cellapp_messagebuffer_;

	COMPONENT_ID						bestCellappID_;

	std::map< COMPONENT_ID, Cellapp >	cellapps_;
	std::vector<COMPONENT_ID>			cellapp_cids_;

	// View the space through a tool
	SpaceViewers						spaceViewers_;
};

}

#endif // KBE_CELLAPPMGR_H
