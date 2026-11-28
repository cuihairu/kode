// Copyright 2008-2018 Yolo Technologies, Inc. All Rights Reserved. https://www.comblockengine.com

/*
		ServerConfig::getSingleton().loadConfig("../../res/server/KBEngine.xml");
		ENGINE_COMPONENT_INFO& ecinfo = ServerConfig::getSingleton().getCellApp();													
*/
#ifndef KBE_SERVER_CONFIG_H
#define KBE_SERVER_CONFIG_H

#define __LIB_DLLAPI__	

#include "common/common.h"
#if KBE_PLATFORM == PLATFORM_WIN32
#pragma warning (disable : 4996)
#endif

#include <stdio.h>
#include <stdlib.h>
#include <assert.h>
#include <iostream>	
#include <stdarg.h> 
#include "common/singleton.h"
#include "thread/threadmutex.h"
#include "thread/threadguard.h"
#include "xml/xml.h"	

	
namespace KBEngine{
namespace Network
{
class Address;
}

struct Profiles_Config
{
	Profiles_Config():
		open_pyprofile(false),
		open_cprofile(false),
		open_eventprofile(false),
		open_networkprofile(false)
	{
	}

	bool open_pyprofile;
	bool open_cprofile;
	bool open_eventprofile;
	bool open_networkprofile;
};

struct ChannelCommon
{
	float channelInternalTimeout;
	float channelExternalTimeout;
	uint32 extReadBufferSize;
	uint32 extWriteBufferSize;
	uint32 intReadBufferSize;
	uint32 intWriteBufferSize;
	uint32 intReSendInterval;
	uint32 intReSendRetries;
	uint32 extReSendInterval;
	uint32 extReSendRetries;
};

struct EmailServerInfo
{
	std::string smtp_server;
	uint32 smtp_port;
	std::string username;
	std::string password;
	uint8 smtp_auth;
};

struct EmailSendInfo
{
	std::string subject;
	std::string message;
	std::string backlink_success_message, backlink_fail_message, backlink_hello_message;

	uint32 deadline;
};

struct DBInterfaceInfo
{
	DBInterfaceInfo()
	{
		index = 0;
		isPure = false;
		db_numConnections = 5;
		db_passwordEncrypt = true;

		memset(name, 0, sizeof(name));
		memset(db_type, 0, sizeof(db_type));
		memset(db_ip, 0, sizeof(db_ip));
		memset(db_username, 0, sizeof(db_username));
		memset(db_password, 0, sizeof(db_password));
		memset(db_name, 0, sizeof(db_name));
		memset(db_autoIncrementInit, 0, sizeof(db_autoIncrementInit));
	}

	int index;
	bool isPure;											// Whether this is a clean database (no engine-created entity tables)
	char name[MAX_BUF];										// Database interface name
	char db_type[MAX_BUF];									// type of database
	uint32 db_port;											// database port
	char db_ip[MAX_BUF];									// database IP address
	char db_username[MAX_NAME];								// database username
	char db_password[MAX_BUF * 10];							// database password
	bool db_passwordEncrypt;								// Whether the db password is encrypted
	char db_name[MAX_NAME];									// database name
	uint16 db_numConnections;								// maximum database connections
	char db_autoIncrementInit[MAX_BUF];							// Auto-increment index starting value
	std::string db_unicodeString_characterSet;				// Database character set to use
	std::string db_unicodeString_collation;
};

// Engine component info structure
typedef struct EngineComponentInfo
{
	EngineComponentInfo()
	{
		tcp_SOMAXCONN = 5;
		notFoundAccountAutoCreate = false;
		account_registration_enable = false;
		account_reset_password_enable = false;
		use_coordinate_system = true;
		account_type = 3;
		debugDBMgr = false;

		externalAddress[0] = '\0';

		isOnInitCallPropertysSetMethods = true;
		forceInternalLogin = false;
	}

	~EngineComponentInfo()
	{
	}

	uint32 port;											// Port the component listens on at runtime
	char ip[MAX_BUF];										// Runtime IP address of the component

	std::vector< std::string > machine_addresses;			// All machine addresses given in the config
	
	char entryScriptFile[MAX_NAME];							// Entry script file of the component
	char dbAccountEntityScriptType[MAX_NAME];				// Database account script type
	float defaultViewRadius;								// Player view radius configured on the cellapp node
	float defaultViewHysteresisArea;						// Player view hysteresis area configured on the cellapp node
	uint16 witness_timeout;									// Default witness timeout (seconds)
	const Network::Address* externalTcpAddr;				// External address
	const Network::Address* externalUdpAddr;				// External address
	const Network::Address* internalTcpAddr;				// Internal address
	COMPONENT_ID componentID;

	float ghostDistance;									// Ghost region distance
	uint16 ghostingMaxPerCheck;								// Number of ghost checks per second
	uint16 ghostUpdateHertz;								// Ghost update hz
	
	bool use_coordinate_system;								// Whether to use the coordinate system; if false, view, trap, move etc. are no longer maintained
	bool coordinateSystem_hasY;								// Whether the range manager manages the Y axis. Note: with a Y axis, view/trap etc. gain a height dimension, but managing Y adds some overhead
	uint16 entity_posdir_additional_updates;				// After an entity stops changing position, the engine keeps sending position updates to the client for this many ticks; 0 means always update
	uint16 entity_posdir_updates_type;						// Entity position update mode: 0: unoptimized high-precision sync, 1: optimized sync, 2: smart selection mode
	uint16 entity_posdir_updates_smart_threshold;			// On-screen entity count threshold in smart position update mode

	bool aliasEntityID;										// EntityID optimization: when fewer than 255 EntityIDs are in view, a 1-byte pseudo-ID is used toward the client
	bool entitydefAliasID;									// Bandwidth optimization for entity attribute/method broadcasts: when entity client attributes or client methods stay under 255, method uid and attribute uid use a 1-byte alias ID toward the client

	char internalInterface[MAX_NAME];						// Internal network interface name
	char externalInterface[MAX_NAME];						// External network interface name
	char externalAddress[MAX_NAME];							// External IP address

	int32 externalTcpPorts_min;								// Use a specified range for external socket TCP ports
	int32 externalTcpPorts_max;

	int32 externalUdpPorts_min;								// Use a specified range for external socket UDP ports
	int32 externalUdpPorts_max;

	std::vector<DBInterfaceInfo> dbInterfaceInfos;			// Database interfaces
	bool notFoundAccountAutoCreate;							// Auto-create an account when a valid login finds no matching account in the game database
	bool allowEmptyDigest;									// Whether to check defs-MD5
	bool account_registration_enable;						// Whether registration is enabled
	bool account_reset_password_enable;						// Whether password reset is enabled
	bool isShareDB;											// Whether the database is shared

	float archivePeriod;									// Entity database archive period
	float backupPeriod;										// Entity backup period
	bool backUpUndefinedProperties;							// Whether to back up undefined entity properties
	uint16 entityRestoreSize;								// Number of entity restores per tick

	float loadSmoothingBias;								// baseapp load smoothing adjustment value
	uint32 login_port;										// Server login port, currently used by bots
	uint32 login_port_min;									// Use a specified range for server login ports, currently used by bots
	uint32 login_port_max;
	char login_ip[MAX_BUF];									// Server login IP address

	ENTITY_ID ids_criticallyLowSize;						// Request a new id resource range from dbmgr when this many ids remain
	ENTITY_ID ids_increasing_range;							// ID increment range for each allocation request

	uint32 downloadBitsPerSecondTotal;						// Total download bandwidth cap for all clients per second
	uint32 downloadBitsPerSecondPerClient;					// Download bandwidth per client per second

	Profiles_Config profiles;

	uint32 defaultAddBots_totalCount;						// Total number of bots to add automatically after process startup
	float defaultAddBots_tickTime;							// Total number of bots to add automatically after process startup
// Time taken per automatic bot batch after process startup (s)
	uint32 defaultAddBots_tickCount;						// Number of bots added per batch after process startup

	bool forceInternalLogin;								// Solution for baseapp externalAddress: when externalAddress is forced to a public IP for login,
															// running bots inside the LAN may make public-IP routing and traffic undesirable; set this to true to force use of the internal network at login

	std::string bots_account_name_prefix;					// Bot account name prefix
	uint32 bots_account_name_suffix_inc;					// Bot account name suffix increment: 0 uses a random increment, otherwise increment by the configured baseNum
	std::string bots_account_passwd;						// Bot account password

	uint32 tcp_SOMAXCONN;									// Maximum listen backlog

	int8 encrypt_login;										// Encrypt login information

	uint32 telnet_port;
	std::string telnet_passwd;
	std::string telnet_deflayer;

	uint32 perSecsDestroyEntitySize;						// Number of entities destroyed per second

	uint64 respool_timeout;
	uint32 respool_buffersize;

	uint8 account_type;										// 1: normal account, 2: email account (requires activation), 3: smart account (auto-detects email, plain number, etc.)
	uint32 accountDefaultFlags;								// Default flags for new accounts (ACCOUNT_FLAGS are combinable; enter values in decimal format)
	uint64 accountDefaultDeadline;							// Default expiry time for new accounts (seconds; the engine adds the current time)
	
	std::string http_cbhost;
	uint16 http_cbport;										// User HTTP callback interface for authentication, password reset, etc.

	bool debugDBMgr;										// In debug mode, read/write operation details can be logged

	bool isOnInitCallPropertysSetMethods;					// Bots only: whether to trigger set_* property events during Entity initialization
} ENGINE_COMPONENT_INFO;

class ServerConfig : public Singleton<ServerConfig>
{
public:
	ServerConfig();
	~ServerConfig();
	
	bool loadConfig(std::string fileName);
	
	INLINE ENGINE_COMPONENT_INFO& getCellApp(void);
	INLINE ENGINE_COMPONENT_INFO& getBaseApp(void);
	INLINE ENGINE_COMPONENT_INFO& getDBMgr(void);
	INLINE ENGINE_COMPONENT_INFO& getLoginApp(void);
	INLINE ENGINE_COMPONENT_INFO& getCellAppMgr(void);
	INLINE ENGINE_COMPONENT_INFO& getBaseAppMgr(void);
	INLINE ENGINE_COMPONENT_INFO& getKBMachine(void);
	INLINE ENGINE_COMPONENT_INFO& getBots(void);
	INLINE ENGINE_COMPONENT_INFO& getLogger(void);
	INLINE ENGINE_COMPONENT_INFO& getInterfaces(void);

	INLINE ENGINE_COMPONENT_INFO& getComponent(COMPONENT_TYPE componentType);
 	
	INLINE ENGINE_COMPONENT_INFO& getConfig();

 	void updateInfos(bool isPrint, COMPONENT_TYPE componentType, COMPONENT_ID componentID, 
 				const Network::Address& internalTcpAddr, const Network::Address& externalTcpAddr, const Network::Address& externalUdpAddr);
 	
	void updateExternalAddress(char* buf);

	INLINE int16 gameUpdateHertz(void) const;

	std::string interfacesAddress(void) const;
	int32 interfacesPortMin(void) const;
	int32 interfacesPortMax(void) const;
	INLINE std::vector< Network::Address > interfacesAddrs(void) const;

	const ChannelCommon& channelCommon(){ return channelCommon_; }

	uint32 tcp_SOMAXCONN(COMPONENT_TYPE componentType);

	float shutdowntime(){ return shutdown_time_; }
	float shutdownWaitTickTime(){ return shutdown_waitTickTime_; }

	uint32 tickMaxBufferedLogs() const { return tick_max_buffered_logs_; }
	uint32 tickMaxSyncLogs() const { return tick_max_sync_logs_; }

	INLINE float channelExternalTimeout(void) const;
	INLINE bool isPureDBInterfaceName(const std::string& dbInterfaceName);
	INLINE DBInterfaceInfo* dbInterface(const std::string& name);
	INLINE int dbInterfaceName2dbInterfaceIndex(const std::string& dbInterfaceName);
	INLINE const char* dbInterfaceIndex2dbInterfaceName(size_t dbInterfaceIndex);

private:
	void _updateEmailInfos();

private:
	ENGINE_COMPONENT_INFO _cellAppInfo;
	ENGINE_COMPONENT_INFO _baseAppInfo;
	ENGINE_COMPONENT_INFO _dbmgrInfo;
	ENGINE_COMPONENT_INFO _loginAppInfo;
	ENGINE_COMPONENT_INFO _cellAppMgrInfo;
	ENGINE_COMPONENT_INFO _baseAppMgrInfo;
	ENGINE_COMPONENT_INFO _kbMachineInfo;
	ENGINE_COMPONENT_INFO _botsInfo;
	ENGINE_COMPONENT_INFO _loggerInfo;
	ENGINE_COMPONENT_INFO _interfacesInfo;

public:
	int16 gameUpdateHertz_;
	uint32 tick_max_buffered_logs_;
	uint32 tick_max_sync_logs_;

	ChannelCommon channelCommon_;

	// Maximum bandwidth per client per second
	uint32 bitsPerSecondToClient_;		

	std::string interfacesAddress_;
	int32 interfacesPort_min_;
	int32 interfacesPort_max_;
	std::vector< Network::Address > interfacesAddrs_;
	uint32 interfaces_orders_timeout_;

	float shutdown_time_;
	float shutdown_waitTickTime_;

	float callback_timeout_;										// Default callback timeout (seconds)
	float thread_timeout_;											// Default timeout (seconds)

	uint32 thread_init_create_, thread_pre_create_, thread_max_create_;
	
	EmailServerInfo	emailServerInfo_;
	EmailSendInfo emailAtivationInfo_;
	EmailSendInfo emailResetPasswordInfo_;
	EmailSendInfo emailBindInfo_;

};

#define g_kbeSrvConfig ServerConfig::getSingleton()
}


#ifdef CODE_INLINE
#include "serverconfig.inl"
#endif
#endif // KBE_SERVER_CONFIG_H
