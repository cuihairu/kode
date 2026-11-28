// Copyright 1998-2016 Epic Games, Inc. All Rights Reserved.

#pragma once

#include "KBECommon.h"

namespace KBEngine
{

/*
Interface module
Declares and implements unified interfaces for callbacks
*/
class KBENGINEPLUGINS_API InterfaceConnect
{
public:

	virtual void onConnectCallback(FString ip, uint16 port, bool success, int userdata) = 0;

};


}