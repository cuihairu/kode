// Copyright 2008-2018 Yolo Technologies, Inc. All Rights Reserved. https://www.comblockengine.com

#ifndef KBE_DB_INTERFACE_H
#define KBE_DB_INTERFACE_H

#include "common/common.h"
#include "common/singleton.h"
#include "helper/debug_helper.h"
#include "db_interface/entity_table.h"
#include "server/serverconfig.h"

namespace KBEngine { 

namespace thread
{
class ThreadPool;
}

class DBUtil;

/*
	Database interface
*/
class DBInterface
{
public:
	enum DB_OP_STATE
	{
		DB_OP_READ,
		DB_OP_WRITE,
	};

	friend class DBUtil;

	DBInterface(const char* name) :
	db_port_(3306),
	db_numConnections_(1),
	lastquery_()
	{
		strncpy(name_, name, MAX_NAME - 1);
		int dbIndex = g_kbeSrvConfig.dbInterfaceName2dbInterfaceIndex(this->name());
		KBE_ASSERT(dbIndex >= 0);
		dbIndex_ = dbIndex;
	};

	virtual ~DBInterface()
	{
	};

	/**
		Check the environment
	*/
	virtual bool checkEnvironment() = 0;
	
	/**
		Check errors and correct them.
		Returns failure when the correction does not succeed
	*/
	virtual bool checkErrors() = 0;

	/**
		Attach to a database
	*/
	virtual bool attach(const char* databaseName = NULL) = 0;
	virtual bool detach() = 0;

	/**
		Get all table names of the database
	*/
	virtual bool getTableNames( std::vector<std::string>& tableNames, const char * pattern) = 0;

	/**
		Get all field names of a table in the database
	*/
	virtual bool getTableItemNames(const char* tableName, std::vector<std::string>& itemNames) = 0;

	/**
		Query a table
	*/
	virtual bool query(const char* cmd, uint32 size, bool printlog = true, MemoryStream * result = NULL) = 0;
	virtual bool query(const std::string& cmd, bool printlog = true, MemoryStream * result = NULL)
	{
		return query(cmd.c_str(), (uint32)cmd.size(), printlog, result);
	}

	/**
		Return the name of this interface
	*/
	const char* name() const { return name_; }

	/**
		Return the index of this interface
	*/
	uint16 dbIndex() const { return dbIndex_; }

	/**
		Return the description of this interface
	*/
	virtual const char* c_str() = 0;

	/** 
		Get the error
	*/
	virtual const char* getstrerror() = 0;

	/** 
		Get the error number
	*/
	virtual int getlasterror() = 0;

	/**
		Create an entity storage table
	*/
	virtual EntityTable* createEntityTable(EntityTables* pEntityTables) = 0;

	/** 
		Drop an entity table from the database
	*/
	virtual bool dropEntityTableFromDB(const char* tableName) = 0;

	/** 
		Drop an entity table field from the database
	*/
	virtual bool dropEntityTableItemFromDB(const char* tableName, const char* tableItemName) = 0;

	/**
		Lock interface operations
	*/
	virtual bool lock() = 0;
	virtual bool unlock() = 0;

	/**
		Handle exceptions
	*/
	virtual bool processException(std::exception & e) = 0;

	/**
		Get the SQL statement of the last query
	*/
	virtual const std::string& lastquery() const{ return lastquery_; }

	/**
		Get the auto-increment starting id
	*/
	virtual  const char* getAutoIncrementInit() { return NULL; }

protected:
	char name_[MAX_BUF];									// name of the database interface
	char db_type_[MAX_BUF];									// type of database
	uint32 db_port_;										// database port
	char db_ip_[MAX_IP];									// database IP address
	char db_username_[MAX_BUF];								// database username
	char db_password_[MAX_BUF * 10];						// database password
	char db_name_[MAX_BUF];									// database name
	uint16 db_numConnections_;								// maximum database connections
	std::string lastquery_;									// description of the last query
	uint16 dbIndex_;										// corresponding database interface index
};

/*
	Database operation unit
*/
class DBUtil : public Singleton<DBUtil>
{
public:
	DBUtil();
	~DBUtil();
	
	static bool initialize();
	static void finalise();
	static bool initializeWatcher();

	static bool initThread(const std::string& dbinterfaceName);
	static bool finiThread(const std::string& dbinterfaceName);

	static DBInterface* createInterface(const std::string& name, bool showinfo = true);
	static const char* accountScriptName();
	static bool initInterface(DBInterface* pdbi);

	static void handleMainTick();

	typedef KBEUnordered_map<std::string, thread::ThreadPool*> DBThreadPoolMap;
	static thread::ThreadPool* pThreadPool(const std::string& name)
	{ 
		DBThreadPoolMap::iterator iter = pThreadPoolMaps_.find(name);
		if (iter != pThreadPoolMaps_.end())
			return iter->second;

		return NULL;
	}

private:
	static DBThreadPoolMap pThreadPoolMaps_;
};

}

#endif // KBE_DB_INTERFACE_H
