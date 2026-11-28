// Copyright 1998-2016 Epic Games, Inc. All Rights Reserved.

#pragma once

#include "KBECommon.h"

namespace KBEngine
{

class MemoryStream;

/*
	Message reader module
	Parse all message packets out of the packet stream and hand them to the corresponding handlers
*/
class KBENGINEPLUGINS_API MessageReader
{
public:
	MessageReader();
	virtual ~MessageReader();

	enum READ_STATE
	{
		// Message ID
		READ_STATE_MSGID = 0,

		// Message length within 65535
		READ_STATE_MSGLEN = 1,

		// Use extended length when none of the above length encodings suffices
		// uint32
		READ_STATE_MSGLEN_EX = 2,

		// Message content
		READ_STATE_BODY = 3
	};

public:
	void process(const uint8* datas, MessageLengthEx offset, MessageLengthEx length);

protected:
	MessageID msgid_;
	MessageLength msglen_;
	MessageLengthEx expectSize_;
	READ_STATE state_;
	MemoryStream* pMemoryStream_;

};

}