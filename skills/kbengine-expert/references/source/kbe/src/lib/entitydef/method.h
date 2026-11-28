// Copyright 2008-2018 Yolo Technologies, Inc. All Rights Reserved. https://www.comblockengine.com


#ifndef KBENGINE_DEF_METHOD_H
#define KBENGINE_DEF_METHOD_H

#include "common/common.h"
#if KBE_PLATFORM == PLATFORM_WIN32
#pragma warning (disable : 4910)
#pragma warning (disable : 4251)
#endif

#include "datatype.h"
#include "datatypes.h"
#include "helper/debug_helper.h"
#include "network/packet.h"
#include "entitycallabstract.h"
#include "pyscript/scriptobject.h"	


namespace KBEngine{

class MethodDescription
{
public:
	// The type of exposed method
	enum EXPOSED_TYPE
	{
		// Default, non-exposed method
		NO_EXPOSED = 0,

		// Default, the script method may omit the caller argument
		EXPOSED = 1,

		// The script method's first argument is the caller ID, letting the script check whether the caller is legitimate
		EXPOSED_AND_CALLER_CHECK = 2
	};

public:	
	MethodDescription(ENTITY_METHOD_UID utype, COMPONENT_ID domain,
		std::string name,
		EXPOSED_TYPE exposedType = NO_EXPOSED);

	virtual ~MethodDescription();
	
	INLINE const char* getName(void) const;

	INLINE ENTITY_METHOD_UID getUType(void) const;
	INLINE void setUType(ENTITY_METHOD_UID muid);

	static uint32 getDescriptionCount(void){ return methodDescriptionCount_; }
	static void resetDescriptionCount(void){ methodDescriptionCount_ = 0; }

	INLINE EXPOSED_TYPE isExposed(void) const;

	void setExposed(EXPOSED_TYPE type = EXPOSED);

	bool pushArgType(DataType* dataType);

	INLINE std::vector<DataType*>& getArgTypes(void);

	size_t getArgSize(void);
	
	/**
		Checks whether a call is valid
	*/
	bool checkArgs(PyObject* args);		
	
	/**
		Packs each argument and adds it to the stream.
		The information contained in this stream is the arguments passed in
		when the method is called from the script
	*/
	void addToStream(MemoryStream* mstream, PyObject* args);

	/**
		Unpacks a call stream and returns args as a PyObject
	*/
	PyObject* createFromStream(MemoryStream* mstream);
	
	/**
		Calls a method
	*/
	PyObject* call(PyObject* func, PyObject* args);	

	INLINE COMPONENT_ID domain() const;

	INLINE bool isClient() const;
	INLINE bool isCell() const;
	INLINE bool isBase() const;

	/**
		Alias id: when the total number of exposed methods or broadcast properties is less than 255,
		we transmit a 1-byte aliasID instead of the utype
	*/
	INLINE int16 aliasID() const;
	INLINE uint8 aliasIDAsUint8() const;
	INLINE void aliasID(int16 v);
	
protected:
	static uint32							methodDescriptionCount_;					// the number of all property descriptions

	COMPONENT_ID							methodDomain_;

	std::string								name_;										// the name of this method
	ENTITY_METHOD_UID						utype_;										// the numeric type of this method, used for identification during network transmission

	std::vector<DataType*>					argTypes_;									// the list of argument types of this property

	EXPOSED_TYPE							exposedType_;								// whether this is an exposed method

	int16									aliasID_;									// alias id: when the total number of exposed methods or broadcast properties is less than 255, we transmit a 1-byte aliasID instead of the utype
};

}

#ifdef CODE_INLINE
#include "method.inl"
#endif
#endif // KBENGINE_DEF_METHOD_H
