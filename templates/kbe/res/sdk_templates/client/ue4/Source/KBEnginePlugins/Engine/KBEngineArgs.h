// Copyright 1998-2016 Epic Games, Inc. All Rights Reserved.

#pragma once

#include "KBECommon.h"


/*
Parameter class for initializing KBEngine
*/
namespace KBEngine
{

class KBENGINEPLUGINS_API KBEngineArgs
{
public:
	KBEngineArgs();
	virtual ~KBEngineArgs();

	int getTCPRecvBufferSize();
	int getTCPSendBufferSize();

	int getUDPRecvBufferSize();
	int getUDPSendBufferSize();

public:
	FString ip;
	int port;

	// Client type
	// Reference: http://www.kbengine.org/docs/programming/clientsdkprogramming.html, client types
	EKCLIENT_TYPE clientType;
	NETWORK_ENCRYPT_TYPE  networkEncryptType;

	int syncPlayerMS;
	bool useAliasEntityID;
	bool isOnInitCallPropertysSetMethods;

	// Force-disable UDP communication
	bool forceDisableUDP;

	// Heartbeat frequency (in ticks)
	int serverHeartbeatTick;

	// Send buffer size
	MessageLengthEx TCP_SEND_BUFFER_MAX;
	MessageLengthEx UDP_SEND_BUFFER_MAX;

	// Receive buffer size
	MessageLengthEx TCP_RECV_BUFFER_MAX;
	MessageLengthEx UDP_RECV_BUFFER_MAX;

};

}