// Copyright 2008-2018 Yolo Technologies, Inc. All Rights Reserved. https://www.comblockengine.com


#ifndef KBE_BASEAPP_H
#define KBE_BASEAPP_H
	
// common include	
#include "entity.h"
#include "proxy.h"
#include "profile.h"
#include "server/entity_app.h"
#include "server/pendingLoginmgr.h"
#include "server/forward_messagebuffer.h"
#include "network/endpoint.h"

//#define NDEBUG
// windows include	
#if KBE_PLATFORM == PLATFORM_WIN32
#else
// linux include
#endif
	
namespace KBEngine{

namespace Network{
	class Channel;
	class Bundle;
}

class Proxy;
class Backuper;
class Archiver;
class TelnetServer;
class RestoreEntityHandler;
class InitProgressHandler;

class Baseapp :	public EntityApp<Entity>,
				public Singleton<Baseapp>
{
public:
	enum TimeOutType
	{
		TIMEOUT_CHECK_STATUS = TIMEOUT_ENTITYAPP_MAX + 1,
		TIMEOUT_MAX
	};
	
	Baseapp(Network::EventDispatcher& dispatcher, 
		Network::NetworkInterface& ninterface, 
		COMPONENT_TYPE componentType,
		COMPONENT_ID componentID);

	~Baseapp();
	
	virtual bool installPyModules();
	virtual void onInstallPyModules();
	virtual bool uninstallPyModules();

	bool run();
	
	/**
		Related handler interfaces
	*/
	virtual void handleTimeout(TimerHandle handle, void * arg);
	virtual void handleGameTick();
	void handleCheckStatusTick();
	void handleBackup();
	void handleArchive();

	/**
		Initialisation related interfaces
	*/
	bool initialize();
	bool initializeBegin();
	bool initializeEnd();
	void finalise();
	
	virtual ShutdownHandler::CAN_SHUTDOWN_STATE canShutdown();
	virtual void onShutdownBegin();
	virtual void onShutdown(bool first);
	virtual void onShutdownEnd();

	virtual bool initializeWatcher();

	static PyObject* __py_quantumPassedPercent(PyObject* self, PyObject* args);
	float _getLoad() const { return getLoad(); }
	virtual void onUpdateLoad();

	virtual void onChannelDeregister(Network::Channel * pChannel);

	/**
		A cellapp has died
	*/
	void onCellAppDeath(Network::Channel * pChannel);

	/** Network interface
		dbmgr reports the addresses of other baseapps/cellapps that have started
		this app must connect to them proactively
	*/
	virtual void onGetEntityAppFromDbmgr(Network::Channel* pChannel, 
							int32 uid, 
							std::string& username, 
							COMPONENT_TYPE componentType, COMPONENT_ID componentID, COMPONENT_ORDER globalorderID, COMPONENT_ORDER grouporderID,
							uint32 intaddr, uint16 intport, uint32 extaddr, uint16 extport, std::string& extaddrEx);
	
	/** Network interface
		A client tells this app it is active.
	*/
	void onClientActiveTick(Network::Channel* pChannel);

	/** Network interface
		Result of the auto entity load info queried from the database
	*/
	void onEntityAutoLoadCBFromDBMgr(Network::Channel* pChannel, MemoryStream& s);

	/** Network interface
		Request to set flags
	*/
	void reqSetFlags(Network::Channel* pChannel, MemoryStream& s);

	/**
		Callback after an entity was created
	*/
	virtual Entity* onCreateEntity(PyObject* pyEntity, ScriptDefModule* sm, ENTITY_ID eid);

	/**
		Create an entity.
	*/
	static PyObject* __py_createEntity(PyObject* self, PyObject* args);
	static PyObject* __py_createEntityAnywhere(PyObject* self, PyObject* args);
	static PyObject* __py_createEntityRemotely(PyObject* self, PyObject* args);
	static PyObject* __py_createEntityFromDBID(PyObject* self, PyObject* args);
	static PyObject* __py_createEntityAnywhereFromDBID(PyObject* self, PyObject* args);
	static PyObject* __py_createEntityRemotelyFromDBID(PyObject* self, PyObject* args);
	
	/**
		Create a new space
	*/
	void createCellEntityInNewSpace(Entity* pEntity, PyObject* pyCellappIndex);

	/**
		Restore a space
	*/
	void restoreSpaceInCell(Entity* pEntity);

	/**
		Create a baseEntity on a lower-load baseapp
	*/
	void createEntityAnywhere(const char* entityType, PyObject* params, PyObject* pyCallback);

	/** baseappmgr decided that a baseapp's createEntityAnywhere request should run on this baseapp
		@param entityType	: the entity type, as defined in entities.xml.
		@param strInitData	: data used to initialise the entity after creation; unpack with pickle.loads.
		@param componentID	: component ID of the baseapp requesting creation
	*/
	void onCreateEntityAnywhere(Network::Channel* pChannel, MemoryStream& s);

	/**
	baseapp's createEntityAnywhere callback
	*/
	void onCreateEntityAnywhereCallback(Network::Channel* pChannel, KBEngine::MemoryStream& s);
	void _onCreateEntityAnywhereCallback(Network::Channel* pChannel, CALLBACK_ID callbackID,
		std::string& entityType, ENTITY_ID eid, COMPONENT_ID componentID);

	/**
		Create a baseEntity on a lower-load baseapp
	*/
	void createEntityRemotely(const char* entityType, COMPONENT_ID componentID, PyObject* params, PyObject* pyCallback);

	/** baseappmgr decided that a baseapp's createEntityAnywhere request should run on this baseapp
		@param entityType	: the entity type, as defined in entities.xml.
		@param strInitData	: data used to initialise the entity after creation; unpack with pickle.loads.
		@param componentID	: component ID of the baseapp requesting creation
	*/
	void onCreateEntityRemotely(Network::Channel* pChannel, MemoryStream& s);

	/**
	baseapp's createEntityAnywhere callback
	*/
	void onCreateEntityRemotelyCallback(Network::Channel* pChannel, KBEngine::MemoryStream& s);
	void _onCreateEntityRemotelyCallback(Network::Channel* pChannel, CALLBACK_ID callbackID,
		std::string& entityType, ENTITY_ID eid, COMPONENT_ID componentID);

	/**
		Create an entity from info fetched from the db
	*/
	void createEntityFromDBID(const char* entityType, DBID dbid, PyObject* pyCallback, const std::string& dbInterfaceName);

	/** Network interface
		createEntityFromDBID callback.
	*/
	void onCreateEntityFromDBIDCallback(Network::Channel* pChannel, KBEngine::MemoryStream& s);

	/**
		Create an entity from info fetched from the db
	*/
	void createEntityAnywhereFromDBID(const char* entityType, DBID dbid, PyObject* pyCallback, const std::string& dbInterfaceName);

	/** Network interface
		createEntityAnywhereFromDBID callback.
	*/
	// Callback for the component id queried from baseappmgr to create an entity
	void onGetCreateEntityAnywhereFromDBIDBestBaseappID(Network::Channel* pChannel, KBEngine::MemoryStream& s);

	/** Network interface
		createEntityAnywhereFromDBID callback.
	*/
	// Callback from the database
	void onCreateEntityAnywhereFromDBIDCallback(Network::Channel* pChannel, KBEngine::MemoryStream& s);

	// Request to create this entity on this process
	void createEntityAnywhereFromDBIDOtherBaseapp(Network::Channel* pChannel, KBEngine::MemoryStream& s);

	// Callback after creation finishes
	void onCreateEntityAnywhereFromDBIDOtherBaseappCallback(Network::Channel* pChannel, COMPONENT_ID createByBaseappID, 
							std::string entityType, ENTITY_ID createdEntityID, CALLBACK_ID callbackID, DBID dbid);
	
	/**
		Create an entity from info fetched from the db
	*/
	void createEntityRemotelyFromDBID(const char* entityType, DBID dbid, COMPONENT_ID createToComponentID, 
		PyObject* pyCallback, const std::string& dbInterfaceName);

	/** Network interface
	createEntityRemotelyFromDBID callback.
	*/
	// Callback from the database
	void onCreateEntityRemotelyFromDBIDCallback(Network::Channel* pChannel, KBEngine::MemoryStream& s);

	// Request to create this entity on this process
	void createEntityRemotelyFromDBIDOtherBaseapp(Network::Channel* pChannel, KBEngine::MemoryStream& s);

	// Callback after creation finishes
	void onCreateEntityRemotelyFromDBIDOtherBaseappCallback(Network::Channel* pChannel, COMPONENT_ID createByBaseappID,
		std::string entityType, ENTITY_ID createdEntityID, CALLBACK_ID callbackID, DBID dbid);

	/**
		Create a cellEntity for a baseEntity on the given cell
	*/
	void createCellEntity(EntityCallAbstract* createToCellEntityCall, Entity* pEntity);
	
	/** Network interface
		createCellEntity failure callback.
	*/
	void onCreateCellFailure(Network::Channel* pChannel, ENTITY_ID entityID);

	/** Network interface
		createCellEntity success callback for the cell entity.
	*/
	void onEntityGetCell(Network::Channel* pChannel, ENTITY_ID id, COMPONENT_ID componentID, SPACE_ID spaceID);

	/**
		Tell the client to create the entity corresponding to a proxy
	*/
	bool createClientProxies(Proxy* pEntity, bool reload = false);

	/**
		Ask dbmgr to run a database command
	*/
	static PyObject* __py_executeRawDatabaseCommand(PyObject* self, PyObject* args);
	void executeRawDatabaseCommand(const char* datas, uint32 size, PyObject* pycallback, ENTITY_ID eid, const std::string& dbInterfaceName);
	void onExecuteRawDatabaseCommandCB(Network::Channel* pChannel, KBEngine::MemoryStream& s);

	/** Network interface
		dbmgr sends the initial info
		startID: start of the initially assigned ENTITY_ID range
		endID: end of the initially assigned ENTITY_ID range
		startGlobalOrder: global start order across the different components
		startGroupOrder: start order within the group, e.g. the Nth baseapp to start.
		machineGroupOrder: the real group order inside machine, used by the lower layer to decide whether this is the first baseapp
	*/
	void onDbmgrInitCompleted(Network::Channel* pChannel, 
		GAME_TIME gametime, ENTITY_ID startID, ENTITY_ID endID, COMPONENT_ORDER startGlobalOrder, 
		COMPONENT_ORDER startGroupOrder, const std::string& digest);

	/** Network interface
		dbmgr broadcasts global data changes
	*/
	void onBroadcastBaseAppDataChanged(Network::Channel* pChannel, KBEngine::MemoryStream& s);

	/** Network interface
		Register an account about to log in; once registered it may log in through this gateway
	*/
	void registerPendingLogin(Network::Channel* pChannel, KBEngine::MemoryStream& s);

	/** Network interface
		A new user requests login through the gateway
	*/
	void loginBaseapp(Network::Channel* pChannel, std::string& accountName, std::string& password);

	/** Network interface
		Log out of the gateway: only disconnect and trigger the entity's onClientDead; destroying the entity is up to the user
	*/
	void logoutBaseapp(Network::Channel* pChannel, uint64 key, ENTITY_ID entityID);

	/**
		Kick a Channel
	*/
	void kickChannel(Network::Channel* pChannel, SERVER_ERROR_CODE failedcode);

	/** Network interface
		Re-login: quickly re-establish interaction with the gateway (requires a previous login,
		and afterwards the server still considers the frontend Entity alive and not timed out, so the connection is re-established fast enough to control the entity)
	*/
	void reloginBaseapp(Network::Channel* pChannel, std::string& accountName, 
		std::string& password, uint64 key, ENTITY_ID entityID);

	/**
	   Login failed
	   @failedcode: failure codes NETWORK_ERR_SRV_NO_READY: server not ready,
									NETWORK_ERR_ILLEGAL_LOGIN: illegal login,
									NETWORK_ERR_NAME_PASSWORD: wrong username or password
	*/
	void loginBaseappFailed(Network::Channel* pChannel, std::string& accountName, 
		SERVER_ERROR_CODE failedcode, bool relogin = false);

	/** Network interface
		Account Entity info received from dbmgr
	*/
	void onQueryAccountCBFromDbmgr(Network::Channel* pChannel, KBEngine::MemoryStream& s);
	
	/**
		The client itself has entered the world
	*/
	void onClientEntityEnterWorld(Proxy* pEntity, COMPONENT_ID componentID);

	/** Network interface
		entity receives a remote call, initiated by an entityCall on some app (server-internal use only; client entitycall method invocations go through
		onRemoteCellMethodCallFromClient)
	*/
	void onEntityCall(Network::Channel* pChannel, KBEngine::MemoryStream& s);
	
	/** Network interface
		client invokes an entity's cell method
	*/
	void onRemoteCallCellMethodFromClient(Network::Channel* pChannel, KBEngine::MemoryStream& s);

	/** Network interface
		client updates data
	*/
	void onUpdateDataFromClient(Network::Channel* pChannel, KBEngine::MemoryStream& s);
	void onUpdateDataFromClientForControlledEntity(Network::Channel* pChannel, KBEngine::MemoryStream& s);


	/** Network interface
		cellapp backs up an entity's cell data
	*/
	void onBackupEntityCellData(Network::Channel* pChannel, KBEngine::MemoryStream& s);

	/** Network interface
		cellapp finished writeToDB
	*/
	void onCellWriteToDBCompleted(Network::Channel* pChannel, KBEngine::MemoryStream& s);

	/** Network interface
		cellapp relays an entity message to the client
	*/
	void forwardMessageToClientFromCellapp(Network::Channel* pChannel, KBEngine::MemoryStream& s);

	/** Network interface
		cellapp relays an entity message to some baseEntity's cellEntity
	*/
	void forwardMessageToCellappFromCellapp(Network::Channel* pChannel, KBEngine::MemoryStream& s);
	
	/**
		Get the game time
	*/
	static PyObject* __py_gametime(PyObject* self, PyObject* args);

	/** Network interface
		Callback after writing an entity to the db
	*/
	void onWriteToDBCallback(Network::Channel* pChannel, ENTITY_ID eid, DBID entityDBID, 
		uint16 dbInterfaceIndex, CALLBACK_ID callbackID, bool success);

	/**
		Increase the proxies count
	*/
	void incProxicesCount() { ++numProxices_; }

	/**
		Decrease the proxies count
	*/
	void decProxicesCount() { --numProxices_; }

	/**
		Get the proxies count
	*/
	int32 numProxices() const { return numProxices_; }

	/**
		Get the numClients count
	*/
	int32 numClients() { return this->networkInterface().numExtChannels(); }
	
	/**
		Request a recharge
	*/
	static PyObject* __py_charge(PyObject* self, PyObject* args);
	void charge(std::string chargeID, DBID dbid, const std::string& datas, PyObject* pycallback);
	void onChargeCB(Network::Channel* pChannel, KBEngine::MemoryStream& s);

	/**
		hook entitycallcall
	*/
	RemoteEntityMethod* createEntityCallCallEntityRemoteMethod(MethodDescription* pMethodDescription, EntityCallAbstract* pEntityCall);

	virtual void onHello(Network::Channel* pChannel, 
		const std::string& verInfo, 
		const std::string& scriptVerInfo, 
		const std::string& encryptedKey);

	// Engine version mismatch
	virtual void onVersionNotMatch(Network::Channel* pChannel);

	// Engine script layer version mismatch
	virtual void onScriptVersionNotMatch(Network::Channel* pChannel);

	/** Network interface
		Result of a disaster recovery request against other APPs
	*/
	void onRequestRestoreCB(Network::Channel* pChannel, KBEngine::MemoryStream& s);

	/**
		All entities of a cell have been restored
	*/
	void onRestoreEntitiesOver(RestoreEntityHandler* pRestoreEntityHandler);

	/** Network interface
		A space on some baseapp restored its cell; check whether this baseapp has entities that need cell restoration
	*/
	void onRestoreSpaceCellFromOtherBaseapp(Network::Channel* pChannel, KBEngine::MemoryStream& s);

	/** Network interface
		An app requests to view that app
	*/
	virtual void lookApp(Network::Channel* pChannel);

	/** Network interface
		Client protocol export
	*/
	void importClientMessages(Network::Channel* pChannel);

	/** Network interface
		Client entitydef export
	*/
	void importClientEntityDef(Network::Channel* pChannel);

	/**
		Re-imports all scripts
	*/
	static PyObject* __py_reloadScript(PyObject* self, PyObject* args);
	virtual void reloadScript(bool fullReload);
	virtual void onReloadScript(bool fullReload);

	/**
		Get whether the process is shutting down
	*/
	static PyObject* __py_isShuttingDown(PyObject* self, PyObject* args);

	/**
		Get the process's internal network address
	*/
	static PyObject* __py_address(PyObject* self, PyObject* args);

	/**
		Delete an entity from the database by dbid

		Deleting an entity from the database: if the entity is offline it is deleted directly and the callback returns true; if online the callback returns the entity's entityCall; any other reason returns false.
	*/
	static PyObject* __py_deleteEntityByDBID(PyObject* self, PyObject* args);

	/** Network interface
		Callback for deleting an entity from the database by dbid
	*/
	void deleteEntityByDBIDCB(Network::Channel* pChannel, KBEngine::MemoryStream& s);

	/**
		Check by dbid whether an entity is checked out of the database

		If the entity is online the callback returns baseentitycall; if offline it returns true; any other reason returns false.
	*/
	static PyObject* __py_lookUpEntityByDBID(PyObject* self, PyObject* args);

	/** Network interface
		If the entity is online the callback returns baseentitycall; if offline it returns true; any other reason returns false.
	*/
	void lookUpEntityByDBIDCB(Network::Channel* pChannel, KBEngine::MemoryStream& s);

	/** Network interface
		Request to bind an email
	*/
	void reqAccountBindEmail(Network::Channel* pChannel, ENTITY_ID entityID, std::string& password, std::string& email);

	/** Network interface
		Request to bind an email; dbmgr returns the result
	*/
	void onReqAccountBindEmailCBFromDBMgr(Network::Channel* pChannel, ENTITY_ID entityID, std::string& accountName, std::string& email,
		SERVER_ERROR_CODE failedcode, std::string& code);

	/** Network interface
		Request to bind an email; baseappmgr returns the address of the loginapp to look up
	*/
	void onReqAccountBindEmailCBFromBaseappmgr(Network::Channel* pChannel, ENTITY_ID entityID, std::string& accountName, std::string& email,
		SERVER_ERROR_CODE failedcode, std::string& code, std::string& loginappCBHost, uint16 loginappCBPort);

	/** Network interface
		Request to bind an email
	*/
	void reqAccountNewPassword(Network::Channel* pChannel, ENTITY_ID entityID, std::string& oldpassworld, std::string& newpassword);

	void onReqAccountNewPasswordCB(Network::Channel* pChannel, ENTITY_ID entityID, std::string& accountName,
		SERVER_ERROR_CODE failedcode);

	uint32 flags() const { return flags_; }
	void flags(uint32 v) { flags_ = v; }
	static PyObject* __py_setFlags(PyObject* self, PyObject* args);
	static PyObject* __py_getFlags(PyObject* self, PyObject* args);
	
protected:
	TimerHandle												loopCheckTimerHandle_;

	// globalBases
	GlobalDataClient*										pBaseAppData_;

	// Accounts logged in but not yet fully processed
	PendingLoginMgr											pendingLoginMgr_;

	ForwardComponent_MessageBuffer							forward_messagebuffer_;

	// Backup/archive related
	KBEShared_ptr< Backuper >								pBackuper_;	
	KBEShared_ptr< Archiver >								pArchiver_;	

	int32													numProxices_;

	TelnetServer*											pTelnetServer_;

	std::vector< KBEShared_ptr< RestoreEntityHandler > >	pRestoreEntityHandlers_;

	TimerHandle												pResmgrTimerHandle_;

	InitProgressHandler*									pInitProgressHandler_;
	
	// APP flags
	uint32													flags_;

	// Protocol used by clients to dynamically import entitydef
	Network::Bundle*										pBundleImportEntityDefDatas_;
};

}

#endif // KBE_BASEAPP_H
