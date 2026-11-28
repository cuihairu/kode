// Copyright 2008-2018 Yolo Technologies, Inc. All Rights Reserved. https://www.comblockengine.com

#ifndef KBE_MYSQL_DB_RW_CONTEXT_H
#define KBE_MYSQL_DB_RW_CONTEXT_H

#include "common/common.h"
#include "common/memorystream.h"
#include "helper/debug_helper.h"

namespace KBEngine { 
namespace mysql {

/**
	Used by read/write/delete operations; contains all retrieved or to-be-written information.

	dbid: on the main table this is the entity dbid; on a child table it is the dbid currently queried

	dbids: on the main table dbids has a single dbid, the entity id; array-type entity data creates child tables, and when this data structure describes a child table
		dbids are child-table indexes for this array; each dbid denotes the corresponding value in the child table and, by ordering, the value at the matching position in the array.
		dbids = {
			123 : [xxx, xxx, ...], // 123 is a dbid on the parent table; the array holds the child-table dbids associated with that parent dbid.
			...
		}

	items: field information for this table; on a DB write the fields also carry the values to write.

	optable: child table structure

	results: data queried on read, arranged as the number of strkeys in items times the number of dbids.
	readresultIdx: since the number of entries in results is dbids * items, recursive reads use this index to compute where to fill data.

	parentTableDBID: parent table dbid
	parentTableName: parent table name

	tableName: current table name
 */
class DBContext
{
public:
	/**
		Store the item structures for all tables to operate on
	*/
	struct DB_ITEM_DATA
	{
		DB_ITEM_DATA()
		{
			sqlkey = NULL;
		}

		char sqlval[MAX_BUF];
		const char* sqlkey;
		std::string extraDatas;
	};

	typedef std::vector< std::pair< std::string/*tableName*/, KBEShared_ptr< DBContext > > > DB_RW_CONTEXTS;
	typedef std::vector< KBEShared_ptr<DB_ITEM_DATA>  > DB_ITEM_DATAS;

	DBContext()
	{
	}

	~DBContext()
	{
	}
	
	DB_ITEM_DATAS items;
	
	std::string tableName;
	std::string parentTableName;
	
	DBID parentTableDBID;
	DBID dbid;
	
	DB_RW_CONTEXTS optable;
	
	bool isEmpty;
	
	std::map<DBID, std::vector<DBID> > dbids;
	std::map<DBID, std::pair< std::vector<std::string>::size_type, std::vector<std::string> > > results;

private:

};

}
}
#endif // KBE_MYSQL_DB_RW_CONTEXT_H

