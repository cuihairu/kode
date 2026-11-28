// Copyright 2008-2018 Yolo Technologies, Inc. All Rights Reserved. https://www.comblockengine.com

#ifndef KBE_PY_GC_H
#define KBE_PY_GC_H

#include "common/common.h"
#include "scriptobject.h"

namespace KBEngine{ namespace script{

class PyGC
{						
public:	
	static uint32 DEBUG_STATS;
	static uint32 DEBUG_COLLECTABLE;
	static uint32 DEBUG_UNCOLLECTABLE;
	static uint32 DEBUG_SAVEALL;
	static uint32 DEBUG_LEAK;
	
	/** 
		Initialize the pickler 
	*/
	static bool initialize(void);
	static void finalise(void);
	
	/** 
		Force a garbage collection
	*/
	static void collect(int8 generations = -1);

	/** 
		Set the debug flag
	*/
	static void set_debug(uint32 flags);
	
	/**
		Increment the counter
	*/
	static void incTracing(std::string name);

	/**
		Decrement the counter
	*/
	static void decTracing(std::string name);

	/**
		Debug-trace the count of KBE-wrapped py objects
	*/
	static void debugTracing(bool shuttingdown = true);

	/**
		Called from script
	*/
	static PyObject* __py_debugTracing(PyObject* self, PyObject* args);

private:
	static PyObject* collectMethod_;							// Pointer to the cPicket.dumps method
	static PyObject* set_debugMethod_;							// Pointer to the cPicket.loads method

	static bool	isInit;											// Whether it has already been initialized

	static KBEUnordered_map<std::string, int> tracingCountMap_;	// Trackers for specific object counters
} ;

}
}

#endif // KBE_PY_GC_H
