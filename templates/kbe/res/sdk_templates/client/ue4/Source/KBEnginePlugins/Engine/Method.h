// Copyright 1998-2016 Epic Games, Inc. All Rights Reserved.

#pragma once
#include "KBVar.h"
#include "KBECommon.h"

namespace KBEngine
{

class DATATYPE_BASE;

/*
	Entity-defined method module.
	Abstracts a method defined in a def file; the classes here provide descriptive information about it,
	such as the method's arguments, its id, and the handler in the corresponding script.
*/
class KBENGINEPLUGINS_API Method
{
public:
	Method();
	virtual ~Method();

public:
	FString name;
	uint16 methodUtype;
	int16 aliasID;

	TArray<DATATYPE_BASE*> args;
};

}