// Copyright 2008-2018 Yolo Technologies, Inc. All Rights Reserved. https://www.comblockengine.com

#ifndef KBE_ENTITY_H
#define KBE_ENTITY_H
	
#include "profile.h"
#include "common/timer.h"
#include "common/common.h"
#include "common/smartpointer.h"
#include "helper/debug_helper.h"
#include "entitydef/entity_call.h"
#include "entitydef/entity_component.h"
#include "pyscript/math.h"
#include "pyscript/scriptobject.h"
#include "entitydef/datatypes.h"	
#include "entitydef/entitydef.h"	
#include "entitydef/scriptdef_module.h"
#include "entitydef/entity_macro.h"	
#include "server/script_timers.h"	
	
namespace KBEngine{

class Chunk;
class Entity;
class EntityCall;
class EntityComponent;
class Cellapp;
class Witness;
class AllClients;
class CoordinateSystem;
class EntityCoordinateNode;
class Controller;
class Controllers;
class SpaceMemory;
class VolatileInfo;

namespace Network
{
class Channel;
class Bundle;
}

typedef SmartPointer<Entity> EntityPtr;
typedef std::vector<EntityPtr> SPACE_ENTITIES;

class Entity : public script::ScriptObject
{
	/** 
		Subclassing: fill some py operations into the derived class.
	*/
	BASE_SCRIPT_HREADER(Entity, ScriptObject)	
	ENTITY_HEADER(Entity)

public:
	Entity(ENTITY_ID id, const ScriptDefModule* pScriptModule,
		PyTypeObject* pyType = getScriptType(), bool isInitialised = true);
	~Entity();
	
	/** 
		Destroy this entity
	*/
	void onDestroy(bool callScript);
	
	/**
		Destroy the space
	*/
	DECLARE_PY_MOTHOD_ARG0(pyDestroySpace);
	void destroySpace(void);

	/**
		Triggered when the space the entity currently resides in is about to be destroyed
	*/
	void onSpaceGone();
	
	/**
		Check whether self is a realEntity
	*/
	INLINE bool isReal(void) const;

	/**
		Check whether self has a ghostEntity
	*/
	INLINE bool hasGhost(void) const;

	/**
		Check whether self is a realEntity
	*/
	INLINE COMPONENT_ID realCell(void) const;
	INLINE void realCell(COMPONENT_ID cellID);

	/**
		Check whether self has a ghostEntity
	*/
	INLINE COMPONENT_ID ghostCell(void) const;
	INLINE void ghostCell(COMPONENT_ID cellID);

	/** 
		Called when defined property data has changed
	*/
	void onDefDataChanged(EntityComponent* pEntityComponent, const PropertyDescription* propertyDescription,
			PyObject* pyData);
	
	/**
		This entity's communication channel
	*/
	INLINE void pChannel(Network::Channel* pchannel);
	INLINE Network::Channel* pChannel(void) const ;

public:
	/** 
		entityCall section
	*/
	INLINE EntityCall* baseEntityCall() const;
	DECLARE_PY_GET_MOTHOD(pyGetBaseEntityCall);
	INLINE void baseEntityCall(EntityCall* entityCall);
	
	INLINE EntityCall* clientEntityCall() const;
	DECLARE_PY_GET_MOTHOD(pyGetClientEntityCall);
	INLINE void clientEntityCall(EntityCall* entityCall);

	/**
		all_clients
	*/
	INLINE AllClients* allClients() const;
	DECLARE_PY_GET_MOTHOD(pyGetAllClients);
	INLINE void allClients(AllClients* clients);

	/**
		other_clients
	*/
	INLINE AllClients* otherClients() const;
	DECLARE_PY_GET_MOTHOD(pyGetOtherClients);
	INLINE void otherClients(AllClients* clients);

	/**
		Script-side getter for the controlledBy property
	*/
	INLINE bool isControlledNotSelfClient() const;
	INLINE EntityCall* controlledBy() const;
	INLINE void controlledBy(EntityCall* baseEntityCall);
	DECLARE_PY_GETSET_MOTHOD(pyGetControlledBy, pySetControlledBy);
	bool setControlledBy(EntityCall* baseEntityCall);
	void sendControlledByStatusMessage(EntityCall* baseEntityCall, int8 isControlled);

	/** 
		The script gets and sets the entity's position
	*/
	INLINE Position3D& position();
	INLINE void position(const Position3D& pos);
	DECLARE_PY_GETSET_MOTHOD(pyGetPosition, pySetPosition);

	/** 
		The script gets and sets the entity's direction
	*/
	INLINE Direction3D& direction();
	INLINE void direction(const Direction3D& dir);
	DECLARE_PY_GETSET_MOTHOD(pyGetDirection, pySetDirection);

	/**
		Whether self is on the ground
	*/
	INLINE void isOnGround(bool v);
	INLINE bool isOnGround() const;
	DECLARE_PY_GET_MOTHOD(pyGetIsOnGround);

	/**
		Set the entity's direction and position
	*/
	void setPositionAndDirection(const Position3D& pos, 
		const Direction3D& dir);
	
	void onPositionChanged();
	void onDirectionChanged();
	
	void onPyPositionChanged();
	void onPyDirectionChanged();
	
	void updateLastPos();

	bool checkMoveForTopSpeed(const Position3D& position);

	/** Network interface
		Client sets a new position
	*/
	void setPosition_XZ_int(Network::Channel* pChannel, int32 x, int32 z);

	/** Network interface
		Client sets a new position
	*/
	void setPosition_XYZ_int(Network::Channel* pChannel, int32 x, int32 y, int32 z);

	/** Network interface
		Client sets the position
	*/
	void setPosition_XZ_float(Network::Channel* pChannel, float x, float z);

	/** Network interface
		Client sets the position
	*/
	void setPosition_XYZ_float(Network::Channel* pChannel, float x, float y, float z);

	/**
		Teleport methods on the cell
	*/
	DECLARE_PY_MOTHOD_ARG3(pyTeleport, PyObject_ptr, PyObject_ptr, PyObject_ptr);
	void teleport(PyObject_ptr nearbyMBRef, Position3D& pos, Direction3D& dir);
	void teleportLocal(PyObject_ptr nearbyMBRef, Position3D& pos, Direction3D& dir);
	void teleportRefEntity(Entity* entity, Position3D& pos, Direction3D& dir);
	void teleportRefEntityCall(EntityCall* nearbyMBRef, Position3D& pos, Direction3D& dir);
	void onTeleportRefEntityCall(EntityCall* nearbyMBRef, Position3D& pos, Direction3D& dir);

	/**
		Teleport success/failure related callbacks
	*/
	void onTeleport();
	void onTeleportFailure();
	void onTeleportSuccess(PyObject* nearbyEntity, SPACE_ID lastSpaceID);
	void onReqTeleportOtherAck(Network::Channel* pChannel, ENTITY_ID nearbyMBRefID, 
		SPACE_ID destSpaceID, COMPONENT_ID componentID);

	/**
		Callbacks for entering/leaving a cell, etc.
	*/
	void onEnteredCell();
	void onEnteringCell();
	void onLeavingCell();
	void onLeftCell();
	
	/**
		Callbacks for entering/leaving a space, etc.
	*/
	void onEnterSpace(SpaceMemory* pSpace);
	void onLeaveSpace(SpaceMemory* pSpace);

	/**
		If a cellapp terminates unexpectedly, this method is called after baseapp
		finds a suitable cellapp and restores the entity there.
	*/
	void onRestore();

	/**
		Script-side view debugging
	*/
	void debugView();
	DECLARE_PY_MOTHOD_ARG0(pyDebugView);

	/**
		The current entity sets its own View radius
	*/
	int32 setViewRadius(float radius, float hyst);
	float getViewRadius(void) const;
	float getViewHystArea(void) const;
	DECLARE_PY_MOTHOD_ARG2(pySetViewRadius, float, float);
	DECLARE_PY_MOTHOD_ARG0(pyGetViewRadius);
	DECLARE_PY_MOTHOD_ARG0(pyGetViewHystArea);

	/**
		Return all observers watching this entity
	*/
	DECLARE_PY_MOTHOD_ARG0(pyGetWitnesses);

	/**
		Whether the current entity is real
	*/
	DECLARE_PY_MOTHOD_ARG0(pyIsReal);
	
	/**
		Send backup data to the baseapp
	*/
	void backupCellData();

	/**
		Notification before saving to the database.
	*/
	void onWriteToDB();

	/** 
		The script gets and sets the entity's position
	*/
	INLINE int8 layer() const;
	DECLARE_PY_GETSET_MOTHOD(pyGetLayer, pySetLayer);

	/**
		Entity movement navigation
	*/
	bool canNavigate();
	uint32 navigate(const Position3D& destination, float velocity, float distance,
					float maxMoveDistance, float maxSearchDistance,
					bool faceMovement, int8 layer, PyObject* userData);
	bool navigatePathPoints(std::vector<Position3D>& outPaths, const Position3D& destination, float maxSearchDistance, int8 layer);

	DECLARE_PY_MOTHOD_ARG0(pycanNavigate);
	DECLARE_PY_MOTHOD_ARG3(pyNavigatePathPoints, PyObject_ptr, float, int8);
	DECLARE_PY_MOTHOD_ARG8(pyNavigate, PyObject_ptr, float, float, float, float, int8, int8, PyObject_ptr);

	/**
		Entity obtains a random point
	*/
	bool getRandomPoints(std::vector<Position3D>& outPoints, const Position3D& centerPos, float maxRadius, uint32 maxPoints, int8 layer);
	DECLARE_PY_MOTHOD_ARG4(pyGetRandomPoints, PyObject_ptr, float, uint32, int8);

	/** 
		The entity moves to a point
	*/
	uint32 moveToPoint(const Position3D& destination, float velocity, float distance,
			PyObject* userData, bool faceMovement, bool moveVertically);
	
	DECLARE_PY_MOTHOD_ARG6(pyMoveToPoint, PyObject_ptr, float, float, PyObject_ptr, int32, int32);

	/**
		Entity moves to another entity
	*/
	uint32 moveToEntity(ENTITY_ID targetID, float velocity, float distance,
			PyObject* userData, bool faceMovement, bool moveVertically, const Position3D& offsetPos);
	
	static PyObject* __py_pyMoveToEntity(PyObject* self, PyObject* args);

	/**
	Speed up the entity's movement
	*/
	float accelerate(const char* type, float acceleration);
	DECLARE_PY_MOTHOD_ARG2(pyAccelerate, const_charptr, float);

	/**
		Script-side getter/setter for the entity's maximum xz movement speed
	*/
	float topSpeed() const{ return topSpeed_; }
	INLINE void topSpeed(float speed);
	DECLARE_PY_GETSET_MOTHOD(pyGetTopSpeed, pySetTopSpeed);
	
	/**
		Script-side getter/setter for the entity's maximum y movement speed
	*/
	INLINE float topSpeedY() const;
	INLINE void topSpeedY(float speed);
	DECLARE_PY_GETSET_MOTHOD(pyGetTopSpeedY, pySetTopSpeedY);
	
	/**
		Script requests entities of a given type within a radius
	*/
	static PyObject* __py_pyEntitiesInRange(PyObject* self, PyObject* args);

	/**
		Script requests the entities within View range
	*/
	static PyObject* __py_pyEntitiesInView(PyObject* self, PyObject* args);
	PyObject* entitiesInView(bool pending);

	/**
		Get or set whether auto-backup is enabled.
	*/
	INLINE int8 shouldAutoBackup() const;
	INLINE void shouldAutoBackup(int8 v);
	DECLARE_PY_GETSET_MOTHOD(pyGetShouldAutoBackup, pySetShouldAutoBackup);

	/** Network interface.
		Remotely call a method on this entity.
	*/
	void onRemoteMethodCall(Network::Channel* pChannel, MemoryStream& s);
	void onRemoteCallMethodFromClient(Network::Channel* pChannel, ENTITY_ID srcEntityID, MemoryStream& s);
	void onRemoteMethodCall_(PropertyDescription* pComponentPropertyDescription, 
		MethodDescription* pMethodDescription, ENTITY_ID srcEntityID, MemoryStream& s);

	/**
		Observers
	*/
	INLINE Witness* pWitness() const;
	INLINE void pWitness(Witness* w);

	/**
		Whether watched by any proxy; this value is meaningful only when this entity has no client
	*/
	INLINE bool isWitnessed(void) const;
	DECLARE_PY_GET_MOTHOD(pyIsWitnessed);

	/**
		Whether the entity is an observer
	*/
	INLINE bool hasWitness(void) const;
	DECLARE_PY_GET_MOTHOD(pyHasWitness);

	/**
		Self has been spotted by an observer
	*/
	void addWitnessed(Entity* entity);

	/**
		Remove an observer that was watching self
	*/
	void delWitnessed(Entity* entity);
	void onDelWitnessed();

	/**
		  Whether the given entity is one of the observers watching self
	*/
	bool entityInWitnessed(ENTITY_ID entityID);

	INLINE const std::list<ENTITY_ID>&	witnesses();
	INLINE size_t witnessesSize() const;

	/** Network interface
		The entity bound an observer (client)

	*/
	void setWitness(Witness* pWitness);
	void onGetWitnessFromBase(Network::Channel* pChannel);
	void onGetWitness(bool fromBase = false);

	/** Network interface
		The entity lost an observer (client)

	*/
	void onLoseWitness(Network::Channel* pChannel);

	/**
		Client updates data
	*/
	void onUpdateDataFromClient(KBEngine::MemoryStream& s);

	/**
		Add a range trigger
	*/
	uint32 addProximity(float range_xz, float range_y, int32 userarg);
	DECLARE_PY_MOTHOD_ARG3(pyAddProximity, float, float, int32);

	/**
		Call a method on a client entity
	*/
	DECLARE_PY_MOTHOD_ARG1(pyClientEntity, ENTITY_ID);

	/**
		Restore all range triggers
		This situation arises during teleport
	*/
	void restoreProximitys();

	/** 
		Delete a controller
	*/
	void cancelController(uint32 id);
	static PyObject* __py_pyCancelController(PyObject* self, PyObject* args);

	/**
		An entity entered one of this entity's range triggers
	*/
	void onEnterTrap(Entity* entity, float range_xz, float range_y, 
							uint32 controllerID, int32 userarg);

	/**
		An entity left one of this entity's range triggers
	*/
	void onLeaveTrap(Entity* entity, float range_xz, float range_y, 
							uint32 controllerID, int32 userarg);

	/**
		When an entity jumps to a new space, the leave-range-trigger event invokes this interface
	*/
	void onLeaveTrapID(ENTITY_ID entityID, 
							float range_xz, float range_y, 
							uint32 controllerID, int32 userarg);

	/**
		An entity entered the View area
	*/
	void onEnteredView(Entity* entity);

	/** 
		Stop any movement behavior
	*/
	bool stopMove();

	/** 
		One movement of the entity completed
	*/
	void onMove(uint32 controllerId, int layer, const Position3D& oldPos, PyObject* userarg);

	/** 
		The entity's movement completed
	*/
	void onMoveOver(uint32 controllerId, int layer, const Position3D& oldPos, PyObject* userarg);

	/** 
		The entity's movement failed
	*/
	void onMoveFailure(uint32 controllerId, PyObject* userarg);

	/**
		The entity turns its heading
	*/
	uint32 addYawRotator(float yaw, float velocity,
		PyObject* userData);

	DECLARE_PY_MOTHOD_ARG3(pyAddYawRotator, float, float, PyObject_ptr);
	
	/**
		Entity turning has completed
	*/
	void onTurn(uint32 controllerId, PyObject* userarg);
	
	/**
		Get self's position among the space's entities
	*/
	INLINE SPACE_ENTITIES::size_type spaceEntityIdx() const;
	INLINE void spaceEntityIdx(SPACE_ENTITIES::size_type idx);

	/**
		Get the node the entity is on
	*/
	INLINE EntityCoordinateNode* pEntityCoordinateNode() const;
	INLINE void pEntityCoordinateNode(EntityCoordinateNode* pNode);

	/**
		Install/uninstall a node
	*/
	void installCoordinateNodes(CoordinateSystem* pCoordinateSystem);
	void uninstallCoordinateNodes(CoordinateSystem* pCoordinateSystem);
	void onCoordinateNodesDestroy(EntityCoordinateNode* pEntityCoordinateNode);

	/**
		Get whether the entity's position/heading has changed since a given time
	*/
	INLINE GAME_TIME posChangedTime() const;
	INLINE GAME_TIME dirChangedTime() const;

	/**
		real requests a property update to the ghost
	*/
	void onUpdateGhostPropertys(KBEngine::MemoryStream& s);
	
	/**
		ghost requests a def method call on the real
	*/
	void onRemoteRealMethodCall(KBEngine::MemoryStream& s);

	/**
		real requests a property update to the ghost
	*/
	void onUpdateGhostVolatileData(KBEngine::MemoryStream& s);

	/**
		Convert to ghost; self must be real
	*/
	void changeToGhost(COMPONENT_ID realCell, KBEngine::MemoryStream& s);

	/**
		Convert to real; self must be ghost
	*/
	void changeToReal(COMPONENT_ID ghostCell, KBEngine::MemoryStream& s);

	void addToStream(KBEngine::MemoryStream& s);
	void createFromStream(KBEngine::MemoryStream& s);

	void addTimersToStream(KBEngine::MemoryStream& s);
	void createTimersFromStream(KBEngine::MemoryStream& s);

	void addControllersToStream(KBEngine::MemoryStream& s);
	void createControllersFromStream(KBEngine::MemoryStream& s);

	void addWitnessToStream(KBEngine::MemoryStream& s);
	void createWitnessFromStream(KBEngine::MemoryStream& s);

	void addMovementHandlerToStream(KBEngine::MemoryStream& s);
	void createMovementHandlerFromStream(KBEngine::MemoryStream& s);
	
	void addEventsToStream(KBEngine::MemoryStream& s);
	void createEventsFromStream(KBEngine::MemoryStream& s);

	/**
		Get the entity's controller manager
	*/
	INLINE Controllers*	pControllers() const;

	/**
		Mark whether the entity's persistent data is dirty; if dirty, it is auto-archived.
	*/
	INLINE void setDirty(uint32* digest = NULL);
	INLINE bool isDirty() const;
	
	/**
		VolatileInfo section
	*/
	INLINE VolatileInfo* pCustomVolatileinfo(void);
	DECLARE_PY_GETSET_MOTHOD(pyGetVolatileinfo, pySetVolatileinfo);

	/**
		Call the entity's callback, which may end up buffered
	*/
	bool bufferOrExeCallback(const char * funcName, PyObject * funcArgs, bool notFoundIsOK = true);
	static void bufferCallback(bool enable);

private:
	/**
		Send the teleport result to the base side
	*/
	void _sendBaseTeleportResult(ENTITY_ID sourceEntityID, COMPONENT_ID sourceBaseAppID, 
		SPACE_ID spaceID, SPACE_ID lastSpaceID, bool fromCellTeleport);

private:
	struct BufferedScriptCall
	{
		EntityPtr		entityPtr;
		PyObject *		pyCallable;
		// May be NULL; NULL means there are no arguments
		PyObject *		pyFuncArgs;
		const char*		funcName;
	};

	typedef std::list<BufferedScriptCall*>					BufferedScriptCallArray;
	static BufferedScriptCallArray							_scriptCallbacksBuffer;
	static int32											_scriptCallbacksBufferNum;
	static int32											_scriptCallbacksBufferCount;

protected:
	// The client-side entityCall of this entity
	EntityCall*												clientEntityCall_;

	// The baseapp-side entityCall of this entity
	EntityCall*												baseEntityCall_;

	/** Which client currently controls this entity's position and heading
	    null means no client is controlling it (i.e. the system is),
	    otherwise it points at the controlling object's baseEntityCall_,
		when a player controls themselves, Entity.controlledBy = self.base
	*/
	EntityCall *											controlledBy_;

	// If an entity is a ghost, the entity holds a reference to its source cell
	COMPONENT_ID											realCell_;

	// If an entity is real, the entity may hold a reference to a ghost
	COMPONENT_ID											ghostCell_;	

	// The entity's current position
	Position3D												lastpos_;
	Position3D												position_;
	script::ScriptVector3*									pPyPosition_;

	// The entity's current direction
	Direction3D												direction_;	
	script::ScriptVector3*									pPyDirection_;

	// Whether the entity's position/heading has changed since a given time
	// This property can be used, for example, to decide whether to sync this entity at high rate during some period
	GAME_TIME												posChangedTime_;
	GAME_TIME												dirChangedTime_;

	// Whether on the ground
	bool													isOnGround_;

	// The entity's maximum movement speed on the x/z axes
	float													topSpeed_;

	// The entity's maximum movement speed on the y axis
	float													topSpeedY_;

	// Self's position among the space's entities
	SPACE_ENTITIES::size_type								spaceEntityIdx_;

	// Whether watched by any observer
	std::list<ENTITY_ID>									witnesses_;
	size_t													witnesses_count_;

	// The observer object
	Witness*												pWitness_;

	AllClients*												allClients_;
	AllClients*												otherClients_;

	// The entity's node
	EntityCoordinateNode*									pEntityCoordinateNode_;	

	// The controller manager
	Controllers*											pControllers_;
	KBEShared_ptr<Controller>								pMoveController_;
	KBEShared_ptr<Controller>								pTurnController_;
	
	script::ScriptVector3::PYVector3ChangedCallback			pyPositionChangedCallback_;
	script::ScriptVector3::PYVector3ChangedCallback			pyDirectionChangedCallback_;
	
	// Entity layers, freely interpretable: tile-based games may use sea/land/air layers, and pure 3d games can use their own layers
	// Script-layer searches can be filtered by layer.
	int8													layer_;
	
	// Whether the data to persist is dirty (in-memory sha1); if not dirty, persistence is unnecessary.
	uint32													persistentDigest_[5];

	// If the user has set a Volatileinfo, one is created here; otherwise it stays NULL and ScriptDefModule's Volatileinfo is used
	VolatileInfo*											pCustomVolatileinfo_;
};

}

#ifdef CODE_INLINE
#include "entity.inl"
#endif
#endif // KBE_ENTITY_H
