// Copyright 1998-2016 Epic Games, Inc. All Rights Reserved.

#pragma once

#include "KBVar.h"
#include "KBECommon.h"

namespace KBEngine
{

class Method;
class Property;
class EntityCall;
class MemoryStream;
class EntityComponent;

/*
	Base class of entities in the KBEngine logic layer
	Every extended game entity should inherit from this module

	https://github.com/kbengine/kbengine/blob/master/kbe/res/sdk_templates/client/ue4/README.md
*/
class KBENGINEPLUGINS_API Entity
{
public:
	Entity();
	virtual ~Entity();

	virtual void __init__();

	static void clear();

public:
	const FString& className() const {
		return className_;
	}

	void className(const FString& v) {
		className_ = v;
	}

	bool inWorld() const {
		return inWorld_;
	}

	void inWorld(bool v) {
		inWorld_ = v;
	}

	bool isControlled() const {
		return isControlled_;
	}

	void isControlled(bool v) {
		isControlled_ = v;
	}

	bool inited() const {
		return inited_;
	}

	void inited(bool v) {
		inited_ = v;
	}

	ENTITY_ID id() const {
		return id_;
	}

	void id(ENTITY_ID v) {
		id_ = v;
	}

	float velocity() const {
		return velocity_;
	}

	void velocity(float v) {
		velocity_ = v;
	}

	bool isPlayer();

	void isOnGround(bool v) {
		isOnGround_ = v;
	}

	bool isOnGround() const {
		return isOnGround_;
	}

public:
	void destroy()
	{
		detachComponents();
		onDestroy();
	}

	virtual void onDestroy()
	{
	}

	void enterWorld();
	virtual void onEnterWorld();
	void leaveWorld();
	virtual void onLeaveWorld();

	virtual void enterSpace();
	virtual void onEnterSpace();
	virtual void leaveSpace();
	virtual void onLeaveSpace();

	// This callback method is called when the local entity control by the client has been enabled or disabled. 
	// See the Entity.controlledBy() method in the CellApp server code for more infomation.
	// For the player itself: whether it is being controlled by another player;
	// For other entities: whether this client controls that entity
	virtual void onControlled(bool isControlled)
	{

	}

	virtual void onUpdateVolatileData()
	{
	}

	virtual void onPositionChanged(const FVector& oldValue);
	virtual void onDirectionChanged(const FVector& oldValue);

	virtual EntityCall* getBaseEntityCall()
	{
		return NULL;
	}

	virtual EntityCall* getCellEntityCall()
	{
		return NULL;
	}

	virtual void onRemoteMethodCall(MemoryStream& stream)
	{
		// Dynamically generated
	}

	virtual void onUpdatePropertys(MemoryStream& stream)
	{
		// Dynamically generated
	}

	virtual void onGetBase()
	{
		// Dynamically generated
	}

	virtual void onGetCell()
	{
		// Dynamically generated
	}

	virtual void onLoseCell()
	{
		// Dynamically generated
	}

	virtual void onComponentsEnterworld()
	{
		// Dynamically generated, notify components onEnterworld
	}

	virtual void onComponentsLeaveworld()
	{
		// Dynamically generated, notify components onLeaveworld
	}

	virtual void callPropertysSetMethods()
	{
		// Dynamically generated
	}

	virtual void attachComponents()
	{
		// Dynamically generated
	}

	virtual void detachComponents()
	{
		// Dynamically generated
	}

	virtual TArray<EntityComponent*> getComponents(FString componentName, bool all)
	{
		TArray<EntityComponent*> founds;

		return founds;
	}

protected:
	ENTITY_ID id_;
	FString className_;

	bool isOnGround_;

	// Set to true after enterworld
	bool inWorld_;

	// For the player itself: whether it is being controlled by another player;
	// For other entities: whether this client controls that entity
	bool isControlled_;

	bool inited_;

	float velocity_;

public:
	FVector position;
	FVector direction;
	uint32 spaceID;

	// Position and orientation last synced to the server for the current player
	// These two properties are for the KBEngine.cs engine; do not modify them elsewhere
	FVector entityLastLocalPos;
	FVector entityLastLocalDir;

	//EntityCall* baseEntityCall = null;
	//EntityCall* cellEntityCall = null;
};

}







