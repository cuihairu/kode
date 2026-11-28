// Copyright 1998-2016 Epic Games, Inc. All Rights Reserved.

#pragma once

#include "KBECommon.h"

namespace KBEngine
{

class Entity;
class MemoryStream;
class ScriptModule;

class KBENGINEPLUGINS_API EntityComponent
{
public:
	EntityComponent();
	virtual ~EntityComponent();

public:
	virtual void onAttached(Entity* pOwnerEntity)
	{
	}
		
	virtual void onDetached(Entity* pOwnerEntity)
	{
	}

	virtual void onEnterworld()
	{
	}

	virtual void onLeaveworld()
	{
	}

	virtual ScriptModule* getScriptModule()
	{
		return NULL;
	}

	virtual void onGetBase()
	{
		// Generated dynamically
	}

	virtual void onGetCell()
	{
		// Generated dynamically
	}

	virtual void onLoseCell()
	{
		// Generated dynamically
	}

	virtual void onRemoteMethodCall(uint16 methodUtype, MemoryStream& stream)
	{
		// Generated dynamically
	}

	virtual void onUpdatePropertys(uint16 propUtype, MemoryStream& stream, int maxCount)
	{
		// Generated dynamically
	}

	virtual void callPropertysSetMethods()
	{
		// Generated dynamically
	}

	virtual void createFromStream(MemoryStream& stream);

public:
	uint16 entityComponentPropertyID;
	uint16 componentType;
	ENTITY_ID ownerID;
	Entity* pOwner;
	FString name_;
};

}