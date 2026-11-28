// Copyright 1998-2016 Epic Games, Inc. All Rights Reserved.

#pragma once

#include "KBECommon.h"
#include "PacketSenderBase.h"

namespace KBEngine
{

class NetworkInterfaceBase;
class MemoryStream;

/*
	Packet sender module (name matches the server-side network counterpart)
	Handles sending network data
*/
class KBENGINEPLUGINS_API PacketSenderTCP : public PacketSenderBase
{
public:
	PacketSenderTCP(NetworkInterfaceBase* pNetworkInterface);
	virtual ~PacketSenderTCP();

public:
	virtual bool send(MemoryStream* pMemoryStream);

protected:

};

}