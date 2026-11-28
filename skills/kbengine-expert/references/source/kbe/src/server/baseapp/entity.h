// Copyright 2008-2018 Yolo Technologies, Inc. All Rights Reserved. https://www.comblockengine.com



#ifndef KBE_BASE_ENTITY_H
#define KBE_BASE_ENTITY_H
	
#include "profile.h"
#include "common/common.h"
#include "helper/debug_helper.h"
#include "pyscript/math.h"
#include "pyscript/scriptobject.h"
#include "entitydef/datatypes.h"	
#include "entitydef/entitydef.h"	
#include "entitydef/scriptdef_module.h"
#include "entitydef/entity_macro.h"	
#include "entitydef/entity_component.h"
#include "server/script_timers.h"		
	
namespace KBEngine{

class EntityCall;
class EntityComponent;
class EntityMessagesForwardCellappHandler;
class BaseMessagesForwardClientHandler;

namespace Network
{
class Channel;
}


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
		Whether it is stored in the database.
	*/
	INLINE bool hasDB() const;
	INLINE void hasDB(bool has);

	/**
		Associated database ID.
	*/
	INLINE DBID dbid() const;
	INLINE void dbid(uint16 dbInterfaceIndex, DBID id);
	DECLARE_PY_GET_MOTHOD(pyGetDBID);

	/**
		Associated database name.
	*/
	INLINE uint16 dbInterfaceIndex() const;
	DECLARE_PY_GET_MOTHOD(pyGetDBInterfaceName);

	/**
		Destroy the cell part of the entity.
	*/
	bool destroyCellEntity(void);

	DECLARE_PY_MOTHOD_ARG0(pyDestroyCellEntity);
	
	/**
		Script obtains the entityCall
	*/
	DECLARE_PY_GET_MOTHOD(pyGetCellEntityCall);

	EntityCall* cellEntityCall(void) const;

	void cellEntityCall(EntityCall* entityCall);
	
	/**
		Script obtains the entityCall
	*/
	DECLARE_PY_GET_MOTHOD(pyGetClientEntityCall);

	EntityCall* clientEntityCall() const;

	void clientEntityCall(EntityCall* entityCall);

	/**
		Whether a space has been created.
	*/
	INLINE bool isCreatedSpace();

	/**
		The cellData part.
	*/
	bool installCellDataAttr(PyObject* dictData = NULL, bool installpy = true);

	void createCellData(void);

	void destroyCellData(void);

	void addPersistentsDataToStream(uint32 flags, MemoryStream* s);

	PyObject* createCellDataDict(uint32 flags);

	INLINE PyObject* getCellData(void) const;
	
	INLINE bool creatingCell(void) const;

	/**
		Ask the cell part to send over an updated copy of the entity's celldata.
	*/
	void reqBackupCellData();
	
	/**
		Write backup data to the stream.
	*/
	void writeBackupData(MemoryStream* s);
	void onBackup();

	/**
		Write archive data to the stream.
	*/
	void writeArchiveData(MemoryStream* s);

	/**
		Notification before saving to the database.
	*/
	void onWriteToDB();
	void onCellWriteToDBCompleted(CALLBACK_ID callbackID, int8 shouldAutoLoad, int dbInterfaceIndex);
	void onWriteToDBCallback(ENTITY_ID eid, DBID entityDBID, uint16 dbInterfaceIndex,
		CALLBACK_ID callbackID, int8 shouldAutoLoad, bool success);

	/** Network interface.
		the dbid returned by dbmgr when the entity first writes to the database.
	*/
	void onGetDBID(Network::Channel* pChannel, DBID dbid);

	/**
		Callback for cell creation failure.
	*/
	void onCreateCellFailure(void);

	/**
		Callback for cell creation success.
	*/
	void onGetCell(Network::Channel* pChannel, COMPONENT_ID componentID);

	/**
		Notification that the cell was lost.
	*/
	void onLoseCell(Network::Channel* pChannel, MemoryStream& s);

	/**
		If a cellapp terminates unexpectedly, this method is called after baseapp
		finds a suitable cellapp and restores the entity there.
	*/
	void onRestore();

	/**
		Back up cell data.
	*/
	void onBackupCellData(Network::Channel* pChannel, MemoryStream& s);

	/**
		Client is lost.
	*/
	void onClientDeath();

	/** Network interface.
		Remotely call a method on this entity.
	*/
	void onRemoteMethodCall(Network::Channel* pChannel, MemoryStream& s);

	/** 
		Destroy this entity
	*/
	void onDestroy(bool callScript);

	/**
		Internal notification of base destruction.
	*/
	void onDestroyEntity(bool deleteFromDB, bool writeToDB);

	/**
		Create a cellEntity for a baseEntity on the given cell
	*/
	DECLARE_PY_MOTHOD_ARG1(createCellEntity, PyObject_ptr);
	
	/**
		Restore a cellEntity for a baseEntity on the specified cell.
	*/
	void restoreCell(EntityCallAbstract* cellEntityCall);
	INLINE bool inRestore();

	/**
		Create a cellEntity in a new space.
	*/
	DECLARE_PY_MOTHOD_ARG1(createCellEntityInNewSpace, PyObject_ptr);

	/** Network interface.
		A client sends a message directly to the cell entity.
	*/
	void forwardEntityMessageToCellappFromClient(Network::Channel* pChannel, MemoryStream& s);
	
	/**
		Send a message to the cellapp.
	*/
	void sendToCellapp(Network::Bundle* pBundle);
	void sendToCellapp(Network::Channel* pChannel, Network::Bundle* pBundle);

	/**
		Teleport callbacks.
	*/
	void onTeleportCB(Network::Channel* pChannel, SPACE_ID spaceID, bool fromCellTeleport);  
	void onTeleportFailure();  
	void onTeleportSuccess(SPACE_ID spaceID);

	/** Network interface.
		Start and end of an entity's migration to another cellapp.
	*/
	void onMigrationCellappStart(Network::Channel* pChannel, COMPONENT_ID sourceCellAppID, COMPONENT_ID targetCellAppID);
	void onMigrationCellappEnd(Network::Channel* pChannel, COMPONENT_ID sourceCellAppID, COMPONENT_ID targetCellAppID);
	void onMigrationCellappOver(COMPONENT_ID targetCellAppID);
	
	/**
		Get or set whether auto-archiving is enabled.
	*/
	INLINE int8 shouldAutoArchive() const;
	INLINE void shouldAutoArchive(int8 v);
	DECLARE_PY_GETSET_MOTHOD(pyGetShouldAutoArchive, pySetShouldAutoArchive);

	/**
		Get or set whether auto-backup is enabled.
	*/
	INLINE int8 shouldAutoBackup() const;
	INLINE void shouldAutoBackup(int8 v);
	DECLARE_PY_GETSET_MOTHOD(pyGetShouldAutoBackup, pySetShouldAutoBackup);

	/**
		The cellapp crashed.
	*/
	void onCellAppDeath();

	/**
		Forwarded messages are complete.
	*/
	void onBufferedForwardToCellappMessagesOver();
	void onBufferedForwardToClientMessagesOver();
	
	INLINE BaseMessagesForwardClientHandler* pBufferedSendToClientMessages();
	
	/**
		Mark whether the entity's persistent data is dirty; if dirty, it is auto-archived.
	*/
	INLINE void setDirty(uint32* digest = NULL);
	INLINE bool isDirty() const;
	
protected:
	/** 
		Called when defined property data has changed
	*/
	void onDefDataChanged(EntityComponent* pEntityComponent, const PropertyDescription* propertyDescription,
			PyObject* pyData);

	/**
		Erase the online log from the database.
	*/
	void eraseEntityLog();

protected:
	// This entity's client entityCall and cellapp entityCall.
	EntityCall*								clientEntityCall_;
	EntityCall*								cellEntityCall_;

	// After the entity is created but before the cell part exists, some cell property data is kept here.
	PyObject*								cellDataDict_;

	// Whether this entity is stored in the database.
	bool									hasDB_;
	DBID									DBID_;

	// Whether celldata is currently being fetched.
	bool									isGetingCellData_;

	// Whether archiving is currently in progress.
	bool									isArchiveing_;

	// Whether to auto-archive: <= 0 is false, 1 is true, KBE_NEXT_ONLY runs once then reverts to false.
	int8									shouldAutoArchive_;
	
	// Whether to auto-back up: <= 0 is false, 1 is true, KBE_NEXT_ONLY runs once then reverts to false.
	int8									shouldAutoBackup_;

	// Whether a cell is currently being created.
	bool									creatingCell_;

	// Whether a space has already been created.
	bool									createdSpace_;

	// Whether restoration is currently in progress.
	bool									inRestore_;
	
	// If the entity has not yet been marked ENTITY_FLAGS_TELEPORT_START, the onMigrationCellappArrived packet
	// arrived before onMigrationCellappStart (under some load, when the entity hops across processes from cell1 to cell2,
	// a packet produced before the hop can arrive later than cell2's enterSpace packet). In this case, buffer cell2's
	// packet first and only process it after cell1's packet has arrived and been handled.
	BaseMessagesForwardClientHandler*		pBufferedSendToClientMessages_;
	
	// Whether the data to persist is dirty (in-memory sha1); if not dirty, persistence is unnecessary.
	uint32									persistentDigest_[5];

	// If this entity has already been written to the database, this attribute is the index of the corresponding database interface.
	uint16									dbInterfaceIndex_;
};

}


#ifdef CODE_INLINE
#include "entity.inl"
#endif

#endif // KBE_BASE_ENTITY_H
