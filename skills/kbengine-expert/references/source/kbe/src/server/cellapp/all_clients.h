// Copyright 2008-2018 Yolo Technologies, Inc. All Rights Reserved. https://www.comblockengine.com


#ifndef KBE_ALL_CLIENTS_H
#define KBE_ALL_CLIENTS_H

#include "common/common.h"
#include "pyscript/scriptobject.h"
#include "entitydef/common.h"
#include "network/address.h"

//#define NDEBUG
#include <stdio.h>
#include <stdlib.h>
#include <assert.h>
#include <iostream>	
#include <map>	
#include <vector>	
// windows include	
#if KBE_PLATFORM == PLATFORM_WIN32
#include <time.h> 
#else
// linux include
#include <errno.h>
#endif
	
namespace KBEngine{

namespace Network
{
class Channel;
class Bundle;
}

class AllClients;
class ScriptDefModule;
class PropertyDescription;

class AllClientsComponent : public script::ScriptObject
{
	/** Subclassing: fill some py operations into the derived class */
	INSTANCE_SCRIPT_HREADER(AllClientsComponent, ScriptObject)
public:
	AllClientsComponent(PropertyDescription* pComponentPropertyDescription, AllClients* pAllClients);

	~AllClientsComponent();

	/**
	The script requests a property or method
	*/
	PyObject* onScriptGetAttribute(PyObject* attr);

	/**
	Get the object's description
	*/
	PyObject* tp_repr();
	PyObject* tp_str();

	void c_str(char* s, size_t size);

	ScriptDefModule* pComponentScriptDefModule();

protected:
	AllClients* pAllClients_;
	PropertyDescription* pComponentPropertyDescription_;
};

class AllClients : public script::ScriptObject
{
	/** Subclassing: fill some py operations into the derived class */
	INSTANCE_SCRIPT_HREADER(AllClients, ScriptObject)
public:
	AllClients(const ScriptDefModule* pScriptModule, 
		ENTITY_ID eid, 
		bool otherClients);
	
	~AllClients();
	
	/**
		The script requests a property or method
	*/
	PyObject* onScriptGetAttribute(PyObject* attr);						
			
	/**
		Get the object's description
	*/
	PyObject* tp_repr();
	PyObject* tp_str();
	
	void c_str(char* s, size_t size);
	
	/**
		Get the entityID
	*/
	ENTITY_ID id() const{ return id_; }
	void setID(int id){ id_ = id; }
	DECLARE_PY_GET_MOTHOD(pyGetID);

	void setScriptModule(const ScriptDefModule*	pScriptModule){ 
		pScriptModule_ = pScriptModule; 
	}

	bool isOtherClients() const {
		return otherClients_;
	}

protected:
	const ScriptDefModule*					pScriptModule_;			// The script module object used by this entity

	ENTITY_ID								id_;					// entityID

	bool									otherClients_;			// Whether these are other clients only, excluding ourselves
};

}

#endif // KBE_ALL_CLIENTS_H
