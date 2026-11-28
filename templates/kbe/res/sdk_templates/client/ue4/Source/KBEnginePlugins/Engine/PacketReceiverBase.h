// Copyright 1998-2016 Epic Games, Inc. All Rights Reserved.

#pragma once

#include "KBECommon.h"

namespace KBEngine
{

class NetworkInterfaceBase;
class MessageReader;
class MemoryStream;

/*
	Packet receiver module (name matches the server-side network counterpart)
	Handles reception of network data
*/
class KBENGINEPLUGINS_API PacketReceiverBase
{
public:
	PacketReceiverBase(NetworkInterfaceBase* pNetworkInterface);
	virtual ~PacketReceiverBase();

public:
	virtual void process();

protected:
	NetworkInterfaceBase * pNetworkInterface_;
	MessageReader* pMessageReader_;
	MemoryStream* pBuffer_;
};

}