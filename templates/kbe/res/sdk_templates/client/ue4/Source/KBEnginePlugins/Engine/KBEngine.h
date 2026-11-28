// Copyright 1998-2016 Epic Games, Inc. All Rights Reserved.

#pragma once

#include "KBECommon.h"
#include "ServerErrorDescrs.h"
#include "Interfaces.h"
#include "KBETicker.h"

namespace KBEngine
{

class KBEngineArgs;
class Entity;
class NetworkInterfaceBase;
class MemoryStream;
class EncryptionFilter;

/*
	This is the core module of the KBEngine plugin
	It includes network creation, persistent protocols, entity management, and the externally callable interfaces.

	Some useful references:
	http://www.kbengine.org/docs/programming/clientsdkprogramming.html
	http://www.kbengine.org/docs/programming/kbe_message_format.html
*/
class KBENGINEPLUGINS_API KBEngineApp : public InterfaceConnect
{
public:
	KBEngineApp();
	KBEngineApp(KBEngineArgs* pArgs);
	virtual ~KBEngineApp();
	
public:
	static KBEngineApp& getSingleton();
	static void destroyKBEngineApp();
public:
	bool isInitialized() const {
		return pArgs_ != NULL;
	}

	bool initialize(KBEngineArgs* pArgs);
	void destroy();
	void reset();
	
	void installUKBETicker();
	void uninstallUKBETicker();

	NetworkInterfaceBase* pNetworkInterface() const {
		return pNetworkInterface_;
	}

	void _closeNetwork();

	const TArray<uint8>& serverdatas() const
	{
		return serverdatas_;
	}

	void entityServerPos(const FVector& pos)
	{
		entityServerPos_ = pos;
	}

	KBEngineArgs* getInitArgs() const
	{
		return pArgs_;
	}

	void installEvents();

	void resetMessages();

	static bool validEmail(const FString& strEmail);

	/*
		Gets an error description by error id
	*/
	FString serverErr(uint16 id);

	Entity* player();
	Entity* findEntity(int32 entityID);

	/*
		Server error descriptions imported
	*/
	void Client_onImportServerErrorsDescr(MemoryStream& stream)
	{
		// No implementation needed; the plugin generates static code
	}

	/*
		Imports the client message protocol from the binary stream returned by the server
	*/
	void Client_onImportClientMessages(MemoryStream& stream)
	{
		// No implementation needed; the plugin generates static code
	}

	/*
		Imports the client message protocol from the binary stream returned by the server
	*/
	void Client_onImportClientEntityDef(MemoryStream& stream)
	{
		// No implementation needed; the plugin generates static code
	}

	void Client_onImportClientSDK(MemoryStream& stream);

	/**
		The plugin's main loop handler
	*/
	void process();

	/*
		Sends heartbeats to the server and synchronizes character information to it
	*/
	void sendTick();

	/**
		Log in to the server; the login flow is complete only after both loginapp and the gateway (baseapp) are logged in
	*/
	bool login(const FString& username, const FString& password, const TArray<uint8>& datas);
	virtual void onConnectCallback(FString ip, uint16 port, bool success, int userdata) override;

	/**
		Log out of baseapp
	*/
	bool logout();

	/*
		Account creation result
	*/
	void Client_onCreateAccountResult(MemoryStream& stream);

	/*
		Creates an account
	*/
	bool createAccount(const FString& username, const FString& password, const TArray<uint8>& datas);

	/*
		Resets a password, via loginapp
	*/
	void resetPassword(const FString& username);
	void onOpenLoginapp_resetpassword();
	void onConnectTo_resetpassword_callback(FString ip, uint16 port, bool success);
	void Client_onReqAccountResetPasswordCB(uint16 failcode);

	/*
		Binds an email, via baseapp
	*/
	void bindAccountEmail(const FString& emailAddress);
	void Client_onReqAccountBindEmailCB(uint16 failcode);

	/*
		Sets a new password, via baseapp; the player must be logged in online to perform this, hence baseapp.
	*/
	void newPassword(const FString& old_password, const FString& new_password);
	void Client_onReqAccountNewPasswordCB(uint16 failcode);

	/*
	Re-login to the gateway (baseapp)
	Some mobile apps disconnect easily; this feature lets you quickly re-establish communication with the server
	*/
	void reloginBaseapp();
	void onReloginTo_baseapp_callback(FString ip, uint16 port, bool success);

	/*
		Login to loginapp failed
	*/
	void Client_onLoginFailed(MemoryStream& stream);

	/*
		Login to loginapp succeeded
	*/
	void Client_onLoginSuccessfully(MemoryStream& stream);

	/*
		Login to baseapp failed
	*/
	void Client_onLoginBaseappFailed(uint16 failedcode);

	/*
		Re-login to baseapp failed
	*/
	void Client_onReloginBaseappFailed(uint16 failedcode);

	/*
		Login to baseapp succeeded
	*/
	void Client_onReloginBaseappSuccessfully(MemoryStream& stream);

	void hello();
	void Client_onHelloCB(MemoryStream& stream);

	void Client_onVersionNotMatch(MemoryStream& stream);
	void Client_onScriptVersionNotMatch(MemoryStream& stream);

	/*
		Kicked out by the server
	*/
	void Client_onKicked(uint16 failedcode);

	/*
		Server heartbeat callback
	*/
	void Client_onAppActiveTickCB();

	/*
		Server notifies creation of a character
	*/
	void Client_onCreatedProxies(uint64 rndUUID, int32 eid, FString& entityType);

	/*
		Server notifies forced destruction of an entity
	*/
	void Client_onEntityDestroyed(int32 eid);

	/*
		Server updates entity property data using an optimized method
	*/
	void Client_onUpdatePropertysOptimized(MemoryStream& stream);

	/*
		Server updates entity property data
	*/
	void Client_onUpdatePropertys(MemoryStream& stream);

	/*
		Server calls an entity method using an optimized method
	*/
	void Client_onRemoteMethodCallOptimized(MemoryStream& stream);

	/*
		Server calls an entity method
	*/
	void Client_onRemoteMethodCall(MemoryStream& stream);

	/*
		Tells the client which entity's movement sync it is currently responsible for controlling (or no longer controls)
	*/
	void Client_onControlEntity(ENTITY_ID eid, int8 isControlled);

	/*
		Server initializes the client's spacedata; see the API manual for spacedata
	*/
	void Client_initSpaceData(MemoryStream& stream);
	FString getSpaceData(const FString& key);

	/*
		Server initializes the client's spacedata; see the API manual for spacedata
	*/
	void Client_setSpaceData(uint32 spaceID, const FString& key, const FString& value);

	/*
		Server deletes the client's spacedata; see the API manual for spacedata
	*/
	void Client_delSpaceData(uint32 spaceID, const FString& key);

	/*
		Server notifies that stream data download has started
		See the API manual for onStreamDataStarted
	*/
	void Client_onStreamDataStarted(int16 id, uint32 datasize, FString descr);
	void Client_onStreamDataRecv(MemoryStream& stream);
	void Client_onStreamDataCompleted(int16 id);

	/*
		Server notifies that an entity has entered the world (if the entity is the current player, the player was created in a space for the first time; if it is another entity, that entity entered the player's View)
	*/
	void Client_onEntityEnterWorld(MemoryStream& stream);

	/*
		Server notifies in an optimized way that an entity has left the world (if the entity is the current player, the player left the space; if it is another entity, that entity left the player's View)
	*/
	void Client_onEntityLeaveWorldOptimized(MemoryStream& stream);

	/*
		Server notifies that an entity has left the world (if the entity is the current player, the player left the space; if it is another entity, that entity left the player's View)
	*/
	void Client_onEntityLeaveWorld(ENTITY_ID eid);

	/*
		Server notifies that the current player has entered a new space
	*/
	void Client_onEntityEnterSpace(MemoryStream& stream);

	/*
		Server notifies that the current player has left the space
	*/
	void Client_onEntityLeaveSpace(ENTITY_ID eid);

	/*
		Server updates the player's base position; the client adds an offset to this base position to compute the coordinates of entities around the player
	*/
	void Client_onUpdateBasePos(float x, float y, float z);
	void Client_onUpdateBasePosXZ(float x, float z);
	void Client_onUpdateBaseDir(MemoryStream& stream);
	void Client_onUpdateData(MemoryStream& stream);

	/*
		Server forcibly set the player's coordinates
		For example, setting avatar.position=(0,0,0) on the server, or forcibly pulling the player back to a position when their position or velocity is abnormal
	*/
	void Client_onSetEntityPosAndDir(MemoryStream& stream);

	void Client_onUpdateData_ypr(MemoryStream& stream);
	void Client_onUpdateData_yp(MemoryStream& stream);
	void Client_onUpdateData_yr(MemoryStream& stream);
	void Client_onUpdateData_pr(MemoryStream& stream);
	void Client_onUpdateData_y(MemoryStream& stream);
	void Client_onUpdateData_p(MemoryStream& stream);
	void Client_onUpdateData_r(MemoryStream& stream);
	void Client_onUpdateData_xz(MemoryStream& stream);
	void Client_onUpdateData_xz_ypr(MemoryStream& stream);
	void Client_onUpdateData_xz_yp(MemoryStream& stream);
	void Client_onUpdateData_xz_yr(MemoryStream& stream);
	void Client_onUpdateData_xz_pr(MemoryStream& stream);
	void Client_onUpdateData_xz_y(MemoryStream& stream);
	void Client_onUpdateData_xz_p(MemoryStream& stream);
	void Client_onUpdateData_xz_r(MemoryStream& stream);
	void Client_onUpdateData_xyz(MemoryStream& stream);
	void Client_onUpdateData_xyz_ypr(MemoryStream& stream);
	void Client_onUpdateData_xyz_yp(MemoryStream& stream);
	void Client_onUpdateData_xyz_yr(MemoryStream& stream);
	void Client_onUpdateData_xyz_pr(MemoryStream& stream);
	void Client_onUpdateData_xyz_y(MemoryStream& stream);
	void Client_onUpdateData_xyz_p(MemoryStream& stream);
	void Client_onUpdateData_xyz_r(MemoryStream& stream);

	void Client_onUpdateData_ypr_optimized(MemoryStream& stream);
	void Client_onUpdateData_yp_optimized(MemoryStream& stream);
	void Client_onUpdateData_yr_optimized(MemoryStream& stream);
	void Client_onUpdateData_pr_optimized(MemoryStream& stream);
	void Client_onUpdateData_y_optimized(MemoryStream& stream);
	void Client_onUpdateData_p_optimized(MemoryStream& stream);
	void Client_onUpdateData_r_optimized(MemoryStream& stream);
	void Client_onUpdateData_xz_optimized(MemoryStream& stream);
	void Client_onUpdateData_xz_ypr_optimized(MemoryStream& stream);
	void Client_onUpdateData_xz_yp_optimized(MemoryStream& stream);
	void Client_onUpdateData_xz_yr_optimized(MemoryStream& stream);
	void Client_onUpdateData_xz_pr_optimized(MemoryStream& stream);
	void Client_onUpdateData_xz_y_optimized(MemoryStream& stream);
	void Client_onUpdateData_xz_p_optimized(MemoryStream& stream);
	void Client_onUpdateData_xz_r_optimized(MemoryStream& stream);
	void Client_onUpdateData_xyz_optimized(MemoryStream& stream);
	void Client_onUpdateData_xyz_ypr_optimized(MemoryStream& stream);
	void Client_onUpdateData_xyz_yp_optimized(MemoryStream& stream);
	void Client_onUpdateData_xyz_yr_optimized(MemoryStream& stream);
	void Client_onUpdateData_xyz_pr_optimized(MemoryStream& stream);
	void Client_onUpdateData_xyz_y_optimized(MemoryStream& stream);
	void Client_onUpdateData_xyz_p_optimized(MemoryStream& stream);
	void Client_onUpdateData_xyz_r_optimized(MemoryStream& stream);

private:
	void _updateVolatileData(ENTITY_ID entityID, float x, float y, float z, float yaw, float pitch, float roll, int8 isOnGround, bool isOptimized);

	bool initNetwork();

	void login_loginapp(bool noconnect);
	void onConnectTo_loginapp_login_callback(FString ip, uint16 port, bool success);
	void onLogin_loginapp();

	void login_baseapp(bool noconnect);
	void onConnectTo_baseapp_callback(FString ip, uint16 port, bool success);
	void onLogin_baseapp();


	void clearSpace(bool isall);
	void clearEntities(bool isall);


	void updatePlayerToServer();

	void onServerDigest();

	void addSpaceGeometryMapping(uint32 uspaceID, const FString& respath);

	void resetpassword_loginapp(bool noconnect);

	void createAccount_loginapp(bool noconnect);
	void onOpenLoginapp_createAccount();
	void onConnectTo_loginapp_create_callback(FString ip, uint16 port, bool success);

	/*
		Gets the ID of a View entity from stream data
	*/
	ENTITY_ID getViewEntityIDFromStream(MemoryStream& stream);

	/*
	Server updates entity property data
	*/
	void onUpdatePropertys_(ENTITY_ID eid, MemoryStream& stream);

	void onRemoteMethodCall_(ENTITY_ID eid, MemoryStream& stream);

public:
	SPACE_ID spaceID() const {
		return spaceID_;
	}

	ENTITY_ID entity_id() const {
		return entity_id_;
	}

	uint64 entity_uuid() const {
		return entity_uuid_;
	}

	const FString& entity_type() const {
		return entity_type_;
	}

	const FString& serverVersion() const {
		return serverVersion_;
	}

	const FString& clientVersion() const {
		return clientVersion_;
	}

	const FString& serverScriptVersion() const {
		return serverScriptVersion_;
	}

	const FString& clientScriptVersion() const {
		return clientScriptVersion_;
	}

	const FString& component() const {
		return component_;
	}

	const FString& currserver() const {
		return currserver_;
	}

	const FString& currstate() const {
		return currstate_;
	}

	typedef TMap<ENTITY_ID, Entity*> ENTITIES_MAP;
	ENTITIES_MAP& entities() {
		return entities_;
	}

protected:
	KBEngineArgs* pArgs_;
	NetworkInterfaceBase* pNetworkInterface_;

	FString username_;
	FString password_;

	// baseapp address assigned by the server
	FString baseappIP_;
	uint16 baseappTcpPort_;
	uint16 baseappUdpPort_;

	// Current state
	FString currserver_;
	FString currstate_;

	// Binary information for account binding handled during login, both server-down and client-up
	// This information is extended by the user
	TArray<uint8> serverdatas_;
	TArray<uint8> clientdatas_;

	// Communication protocol encryption, blowfish protocol
	TArray<uint8> encryptedKey_;

	// Server and client version numbers and protocol MD5
	FString serverVersion_;
	FString clientVersion_;
	FString serverScriptVersion_;
	FString clientScriptVersion_;
	FString serverProtocolMD5_;
	FString serverEntitydefMD5_;

	// Current player's entity id and entity type
	uint64 entity_uuid_;
	ENTITY_ID entity_id_;
	FString entity_type_;
	
	// This parameter must be consistent with kbengine_defs.xml::cellapp/aliasEntityID
	bool useAliasEntityID_;

	TArray<Entity*> controlledEntities_;

	// The player position last synced by the server
	FVector entityServerPos_;

	// space data; see the API manual for spaceData
	// https://github.com/kbengine/kbengine/tree/master/docs/api
	TMap<FString, FString> spacedatas_;
	
	// All entities are stored here; see the API manual for the entities section
	// https://github.com/kbengine/kbengine/tree/master/docs/api
	ENTITIES_MAP entities_;

	// When fewer than 256 entities are in the player's View, a one-byte index can be used to find an entity
	TArray<ENTITY_ID> entityIDAliasIDList_;
	TMap<ENTITY_ID, MemoryStream*> bufferedCreateEntityMessages_;

	// Error descriptions for all server error codes
	static ServerErrorDescrs serverErrs_;

	double lastTickTime_;
	double lastTickCBTime_;
	double lastUpdateToServerTime_;

	// The id of the space the player is currently in, and the resources associated with that space
	SPACE_ID spaceID_;
	FString spaceResPath_;
	bool isLoadedGeometry_;

	// By convention, every client part should contain this attribute
	FString component_;

	EncryptionFilter *pFilter_;
	UKBETicker *pUKBETicker_;

};

}
