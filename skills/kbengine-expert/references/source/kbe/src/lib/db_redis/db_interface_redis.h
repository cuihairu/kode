// Copyright 2008-2018 Yolo Technologies, Inc. All Rights Reserved. https://www.comblockengine.com

#ifndef KBE_DB_INTERFACE_REDIS_H
#define KBE_DB_INTERFACE_REDIS_H

#include "common.h"
#include "common/common.h"
#include "common/singleton.h"
#include "common/memorystream.h"
#include "helper/debug_helper.h"
#include "db_interface/db_interface.h"

#include "hiredis.h"
#if KBE_PLATFORM == PLATFORM_WIN32
#ifdef _DEBUG
#pragma comment (lib, "hiredis_d.lib")
#else
#pragma comment (lib, "hiredis.lib")
#endif
#endif

namespace KBEngine { 

class DBException;

/*
	Database interface
	tbl_Account_Auto_increment = uint64(1)
	tbl_Account:1 = hashes(name, password, xxx)
	tbl_Account:2 = hashes(name, password, xxx)
	tbl_Account:3 = hashes(name, password, xxx(array))

	// array of type
	tbl_Account_xxx_values:3:size = uint64(3)
	tbl_Account_xxx_values:3:1 = val
	tbl_Account_xxx_values:3:2 = val
	tbl_Account_xxx_values:3:3 = val
*/
class DBInterfaceRedis : public DBInterface
{
public:
	DBInterfaceRedis(const char* name);
	virtual ~DBInterfaceRedis();

	static bool initInterface(DBInterface* pdbi);
	
	bool ping(redisContext* pRedisContext = NULL);
	
	void inTransaction(bool value)
	{
		KBE_ASSERT(inTransaction_ != value);
		inTransaction_ = value;
	}

	redisContext* context()				{ return pRedisContext_; }
	
	bool hasLostConnection() const		{ return hasLostConnection_; }
	void hasLostConnection( bool v )	{ hasLostConnection_ = v; }
	
	/** Checks the environment */
	virtual bool checkEnvironment();
	
	/** Checks for errors and corrects the erroneous content. Returns failure if the correction is unsuccessful */
	virtual bool checkErrors();

	/** Associates with a given database */
	bool reattach();
	virtual bool attach(const char* databaseName = NULL);
	virtual bool detach();

	/** Gets the names of all tables in the database */
	virtual bool getTableNames( std::vector<std::string>& tableNames, const char * pattern);

	/** Gets the names of all fields in a given table of the database */
	virtual bool getTableItemNames(const char* tableName, std::vector<std::string>& itemNames);

	/** Queries a table */
	virtual bool query(const char* cmd, uint32 size, bool printlog = true, MemoryStream * result = NULL);
	bool query(const std::string& cmd, redisReply** pRedisReply, bool printlog = true);
	bool query(bool printlog, const char* format, ...);
	bool queryAppend(bool printlog, const char* format, ...);
	bool getQueryReply(redisReply **pRedisReply);
	
	void write_query_result(redisReply* pRedisReply, MemoryStream * result);
	void write_query_result_element(redisReply* pRedisReply, MemoryStream * result);
		
	/** Returns the description of this interface */
	virtual const char* c_str();

	/** Gets the error */
	virtual const char* getstrerror();

	/** Gets the error number */
	virtual int getlasterror();

	/** Creates an entity storage table */
	virtual EntityTable* createEntityTable(EntityTables* pEntityTables);

	/** Drops an entity table from the database */
	virtual bool dropEntityTableFromDB(const char* tableName);
	
	/** Drops an entity table field from the database */
	virtual bool dropEntityTableItemFromDB(const char* tableName, const char* tableItemName);

	/** Locks interface operations */
	virtual bool lock();
	virtual bool unlock();

	void throwError(DBException* pDBException);
	
	/** Handles exceptions */
	virtual bool processException(std::exception & e);
	
protected:
	redisContext* pRedisContext_;
	bool hasLostConnection_;
	bool inTransaction_;	
};


}

#endif // KBE_DB_INTERFACE_REDIS_H
