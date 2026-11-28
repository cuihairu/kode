// Copyright 1998-2016 Epic Games, Inc. All Rights Reserved.

#pragma once

#include "KBECommon.h"
#include "PacketReceiverBase.h"
#include "Runtime/Sockets/Public/SocketSubsystem.h"

namespace KBEngine
{

class NetworkInterfaceBase;
class MessageReader;
class MemoryStream;

/*
	Packet receiver module (name matches the server-side network counterpart)
	Handles reception of network data
*/
class KBENGINEPLUGINS_API PacketReceiverKCP : public PacketReceiverBase
{
public:
	PacketReceiverKCP(NetworkInterfaceBase* pNetworkInterface);
	virtual ~PacketReceiverKCP();

public:
	virtual void process();

protected:
	TSharedRef<FInternetAddr> remoteAddr_;
};

}
