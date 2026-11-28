// Copyright 2008-2018 Yolo Technologies, Inc. All Rights Reserved. https://www.comblockengine.com

/*
	IDAllocate(allocator)
		Used to allocate a unique id managed by this allocator. When using it you must
		guarantee yourself that an application only ever uses the same id allocator to
		obtain ids; only then are they unique.

		For an unsigned int type this allocator keeps counting upward, and after reaching
		the type's maximum value it wraps around and starts accumulating from 0 again. It
		looks in the list; if the id about to be allocated is not found in the list, that
		id is handed out.

		Usage:
		IDAllocate<ENTITY_ID>* m_IDAllocPtr = new IDAllocate<ENTITY_ID>;
		// allocate an id
		m_IDAllocPtr->alloc()
		// reclaim an id
		m_IDAllocPtr->reclaim()

	IDServer(server)
		This mainly provides entity id allocation across the whole server group; it is
		mainly used by baseappmgr. Whenever an IDServer asks this server for ids, a unique
		id range is handed to the client, and the client can then derive all unique ids
		from that range and dispatch them freely.

		Usage:
		IDServer<ENTITY_ID>* m_idServer = new IDServer<ENTITY_ID>(1, 400);
		// fetch an id range and transfer it to the IDClient
		std::pair< unsigned int, unsigned int > idRange = m_idServer->allocRange();
		g_socketStreamIDClient->send(idRange.first, idRange.second);

	IDClient(client)
		This module cooperates with IDServer to request and receive ids.

		Usage:
		IDClient<ENTITY_ID>* m_idClient = new IDClient<ENTITY_ID>;
		// add an id range sent over by the IDServer
		m_idClient->onAddRange(id_begin, id_end);
		// allocate an id
		m_idClient->alloc()
*/
#ifndef KBE_IDALLOCATE_H
#define KBE_IDALLOCATE_H

#include "helper/debug_helper.h"
#include "common/common.h"

#include <stdio.h>
#include <stdlib.h>
#include <assert.h>
#include <iostream>
#include <queue>


namespace KBEngine{

class ServerApp;

// Uses an iteration counter directly; it wraps to zero on overflow of the type, so an unsigned type is required
// Suitable for temporary id allocation that is returned quickly, so ids do not collide
template<typename T>
class IDAllocate
{
public:
	IDAllocate(): last_id_(0)
	{
	}

	virtual ~IDAllocate()
	{
	}

	/**
		Allocate an id
	*/
	T alloc(void)
	{
		T t = ++last_id_;
		if(t == 0)
			t = ++last_id_;

		return t;
	}

	/**
		Reclaim an id
	*/
	virtual void reclaim(T id)
	{
	}

	T lastID() const{ return last_id_; }
	void lastID(T v){ last_id_ = v; }

protected:
	// The last id that was requested
	T last_id_;
};

// ids freed after use are stored in the list and taken from there on the next use
template< typename T >
class IDAllocateFromList : public IDAllocate<T>
{
public:
	IDAllocateFromList(): IDAllocate<T>()
	{
	}

	~IDAllocateFromList()
	{
	}

	/**
		Allocate an id
	*/
	T alloc(void)
	{
		if(id_list_.size() > 0)
		{
			T n = id_list_.front();
			id_list_.pop();
			return n;
		}

		T t = ++IDAllocate<T>::last_id_;
		if(t == 0)
			t = ++IDAllocate<T>::last_id_;

		return t;
	}

	/**
		Reclaim an id
	*/
	void reclaim(T id)
	{
		id_list_.push(id);
	}

protected:
	// id list; all ids are stored in this list
	typename std::queue< T > id_list_;
};


template< typename T >
class IDServer
{
public:
	IDServer(T id_begin, T range_step):
	last_id_range_begin_(id_begin),
	range_step_(range_step)
	{
	}

	~IDServer()
	{
	}

	/**
		Allocate an id range
	*/
	std::pair< T, T > allocRange(void)
	{
		INFO_MSG(fmt::format("IDServer::allocRange: {}-{}.\n",
			last_id_range_begin_, (last_id_range_begin_ + range_step_)));

		std::pair< T, T > p = std::make_pair(last_id_range_begin_, last_id_range_begin_ + range_step_);
		last_id_range_begin_ += range_step_;
		return p;
	}

	void set_range_step(T range_step) {
		range_step_ = range_step;
	}

protected:
	// Start position of the last requested id range
	T last_id_range_begin_;

	// Length of an id range
	T range_step_;
};

template< typename T >
class IDClient
{
public:
	IDClient():
	  last_id_range_begin_(0),
	last_id_range_end_(0),
	requested_idserver_alloc_(false)
	{
	}

	/**
		Destruction does not notify the IDServer to reclaim anything; that maintenance is up to the user
	*/
	virtual ~IDClient()
	{
	}

	bool hasReqServerAlloc() const {
		return requested_idserver_alloc_;
	}

	void setReqServerAllocFlag(bool has){
		requested_idserver_alloc_ = has;
	}

	size_t size()
	{
		size_t nCount = last_id_range_end_ - last_id_range_begin_;
		if(nCount <= 0)
		{
			// Check whether a cached id range exists (one is requested from the server and cached here when ids are about to run out)
			if(id_list_.size() > 0)
			{
				std::pair< T, T > n = id_list_.front();
				last_id_range_begin_ = n.first;
				last_id_range_end_ = n.second;
				id_list_.pop();
				nCount = last_id_range_end_ - last_id_range_begin_;
			}
		}

		return nCount;
	}

	/**
		Check whether entity ids are sufficient
		Note: do not use more than ID_ENOUGH_LIMIT ids within one tick
	*/
	virtual void onAlloc(void) {
	};

	/**
		An id range handed over by the idserver
	*/
	void onAddRange(T id_begin, T id_end)
	{
		INFO_MSG(fmt::format("IDClient::onAddRange: number of ids increased from {} to {}.\n", id_begin, id_end));
		if(size() <= 0)
		{
			last_id_range_begin_ = id_begin;
			last_id_range_end_ = id_end;
		}
		else
		{
			id_list_.push(std::make_pair(id_begin, id_end));
		}
	}

	/**
		Allocate an id
	*/
	T alloc(void)
	{
		if (size() <= 0)
		{
			ERROR_MSG(fmt::format("IDClient::alloc: no usable id left (range {}-{}, cached={})!\n",
				last_id_range_begin_, last_id_range_end_, id_list_.size()));
			return 0;
		}

		T id = last_id_range_begin_++;

		if(last_id_range_begin_ > last_id_range_end_)
		{
			// Check whether a cached id range exists (one is requested from the server and cached here when ids are about to run out)
			if(id_list_.size() > 0)
			{
				std::pair< T, T > n = id_list_.front();
				last_id_range_begin_ = n.first;
				last_id_range_end_ = n.second;
				id_list_.pop();
			}
			else
			{
				last_id_range_begin_ = last_id_range_end_ = 0;
			}
		}

		onAlloc();
		return id;
	}

	/**
		Reclaim an id
	*/
	void onReclaim(T id)
	{
	}

protected:
	// id list; all id ranges are stored in this list
	typename std::queue< std::pair< T, T > > id_list_;

	// Start position of the last requested id range
	T last_id_range_begin_;
	T last_id_range_end_;

	// Whether the id server has already been asked to allocate ids
	bool requested_idserver_alloc_;
};

class EntityIDClient : public IDClient<ENTITY_ID>
{
public:
	EntityIDClient();

	virtual ~EntityIDClient()
	{
	}

	virtual void onAlloc(void);

	void pApp(ServerApp* pApp){
		pApp_ = pApp;
	}

protected:
	ServerApp* pApp_;
};

}

#endif // KBE_IDALLOCATE_H
