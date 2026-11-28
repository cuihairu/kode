// Copyright 1998-2016 Epic Games, Inc. All Rights Reserved.

#pragma once

#include "KBECommon.h"
#include "PacketReceiverBase.h"

namespace KBEngine
{

class NetworkInterfaceBase;
class MessageReader;
class MemoryStream;

/*
	Packet receiver module (name matches the server-side network counterpart)
	Handles reception of network data
*/
class KBENGINEPLUGINS_API PacketReceiverTCP : public PacketReceiverBase
{
public:
	PacketReceiverTCP(NetworkInterfaceBase* pNetworkInterface);
	virtual ~PacketReceiverTCP();

public:
	virtual void process();

protected:

};

}