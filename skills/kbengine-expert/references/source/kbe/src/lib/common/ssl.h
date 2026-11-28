// Copyright 2008-2018 Yolo Technologies, Inc. All Rights Reserved. https://www.comblockengine.com

#ifndef KBE_SSL_H
#define KBE_SSL_H

#include "common/common.h"

namespace KBEngine
{

class MemoryStream;

class KB_SSL
{
public:
	static bool initialize();
	static void finalise();

	/**
		Whether the protocol is Https/Wss
		Returns the specific protocol version
	*/
	static int isSSLProtocal(MemoryStream* s);

};

}

#endif // KBE_SSL_H
