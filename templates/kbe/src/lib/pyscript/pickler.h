// Copyright 2008-2018 Yolo Technologies, Inc. All Rights Reserved. https://www.comblockengine.com

#ifndef KBE_SCRIPT_PICKLER_H
#define KBE_SCRIPT_PICKLER_H

#include "common/common.h"
#include "scriptobject.h"

namespace KBEngine{ namespace script{

class Pickler
{						
public:	
	/** 
		Proxy for cPicket.dumps 
	*/
	static std::string pickle(PyObject* pyobj);
	static std::string pickle(PyObject* pyobj, int8 protocol);

	/** 
		Proxy for cPicket.loads 
	*/
	static PyObject* unpickle(const std::string& str);

	/** 
		Initialize the pickler 
	*/
	static bool initialize(void);
	static void finalise(void);
	
	/** 
		Get the unpickle function table module object 
	*/
	static PyObject* getUnpickleFuncTableModule(void){ return pyPickleFuncTableModule_; }
	static PyObject* getUnpickleFunc(const char* funcName);

	static void registerUnpickleFunc(PyObject* pyFunc, const char* funcName);

private:
	static PyObject* picklerMethod_;						// Pointer to the cPicket.dumps method
	static PyObject* unPicklerMethod_;						// Pointer to the cPickle.Unpickler class
	static PyObject* restrictedUnpicklerClass_;			// Restricted-deserialization Unpickler subclass

	static PyObject* pyPickleFuncTableModule_;				// unpickle function table module object; every custom class's unpickle function must register here

	static bool	isInit;										// Whether it has already been initialized

	static PyObject* createRestrictedUnpicklerClass(void);
} ;

}
}

#endif // KBE_SCRIPT_PICKLER_H
