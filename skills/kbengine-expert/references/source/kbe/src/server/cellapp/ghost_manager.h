// Copyright 2008-2018 Yolo Technologies, Inc. All Rights Reserved. https://www.comblockengine.com

#ifndef KBE_GHOST_MANAGER_HANDLER_H
#define KBE_GHOST_MANAGER_HANDLER_H

// common include
#include "helper/debug_helper.h"
#include "common/common.h"

namespace KBEngine{

namespace Network
{
class Bundle;
}

class Entity;

/*
	* cell1: entity(1) is real, so it is tracked in entityIDs_ in GhostManager (updates other ghosts)

	* cell2: entity(1) is ghost; if cell2 is migrated away entirely, set a temporary route in ghost_route_, erased after a timeout since the last packet.
	                    If packets arrive during that window and the entity is missing, look up the route table and forward to the ghost entity (e.g. real was destroyed and asked to destroy the ghost immediately).

	* cell1: entity(1) is real; if migrated again to cell3, set a temporary route in ghost_route_, erased after a timeout since the last ghost-request packet.
	                    If ghost-request packets arrive during that window and the entity is missing, look up the route table and forward to the real entity.
*/
class GhostManager : public TimerHandler
{
public:
	GhostManager();
	~GhostManager();

	void pushMessage(COMPONENT_ID componentID, Network::Bundle* pBundle);
	void pushRouteMessage(ENTITY_ID entityID, COMPONENT_ID componentID, Network::Bundle* pBundle);

	COMPONENT_ID getRoute(ENTITY_ID entityID);
	void addRoute(ENTITY_ID entityID, COMPONENT_ID componentID);

	/**
	Create a send bundle, possibly taken from the queue populated by send; if the queue is empty
	create a new one
	*/
	Network::Bundle* createSendBundle(COMPONENT_ID componentID);

private:
	virtual void handleTimeout(TimerHandle handle, void * pUser);

	virtual void onRelease( TimerHandle handle, void * /*pUser*/ ){};

	void cancel();

	void start();

private:
	void syncMessages();
	void syncGhosts();

	void checkRoute();

	struct ROUTE_INFO
	{
		ROUTE_INFO():
		componentID(0),
		lastTime(0)
		{
		}

		COMPONENT_ID componentID;
		uint64 lastTime;
	};

private:
	// All related entities that have ghosts
	std::map<ENTITY_ID, Entity*> 	realEntities_;
	
	// Ghost routing: distributed components cannot always stay in sync, so after an entity migrates away from this host
	// we may still receive network messages because other components may not yet know the new address; at that point
	// we cache a pointer to the migrated entity on this component and forward later messages to the new address
	std::map<ENTITY_ID, ROUTE_INFO> ghost_route_;

	// All event messages that need broadcasting
	std::map<COMPONENT_ID, std::vector< Network::Bundle* > > messages_;

	TimerHandle* pTimerHandle_;

	uint64 checkTime_;
};


}

#endif // KBE_GHOST_MANAGER_HANDLER_H
