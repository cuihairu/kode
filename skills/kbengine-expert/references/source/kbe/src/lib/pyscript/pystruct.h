// Copyright 2008-2018 Yolo Technologies, Inc. All Rights Reserved. https://www.comblockengine.com

#ifndef KBE_SCRIPT_STRUCT_H
#define KBE_SCRIPT_STRUCT_H

#include "common/common.h"
#include "scriptobject.h"

namespace KBEngine{ namespace script{

class PyStruct
{						
public:	
	/** 
		Proxy for struct.pack
	*/
	static std::string pack(PyObject* fmt, PyObject* args);

	/** 
		Proxy for struct.unpack
	*/
	static PyObject* unpack(PyObject* fmt, PyObject* args);

	/** 
		Initialize the pickler 
	*/
	static bool initialize(void);
	static void finalise(void);
	
private:
	static PyObject* pack_;									// Pointer to the struct.pack method
	static PyObject* unpack_;								// Pointer to the struct.unpack method

	static bool	isInit;										// Whether it has been initialized
} ;

}
}
#endif // KBE_SCRIPT_STRUCT_H
