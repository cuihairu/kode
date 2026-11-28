// Copyright 2008-2018 Yolo Technologies, Inc. All Rights Reserved. https://www.comblockengine.com

#ifndef KBE_FIXED_NETWORK_MESSAGES_H
#define KBE_FIXED_NETWORK_MESSAGES_H

#include "common/common.h"
#include "common/singleton.h"
#include "helper/debug_helper.h"
#include "network/common.h"
#include <set>

namespace KBEngine {
namespace Network
{
/*
	Enforces a fixed contract for intermediate protocols (between frontend and backend).
	Frontends that do not use the full kbe protocol auto-binding mechanism can enforce their protocol here.
*/
class FixedMessages : public Singleton<FixedMessages>
{
public:

	// Fixed protocol data structures
	struct MSGInfo
	{
		MessageID msgid;
		std::string msgname;
		//std::wstring descr;
	};

public:
	FixedMessages();
	~FixedMessages();

	bool loadConfig(std::string fileName, bool notFoundError = true);

	FixedMessages::MSGInfo* isFixed(const char* msgName);
	bool isFixed(MessageID msgid);

public:
	typedef KBEUnordered_map<std::string, MSGInfo> MSGINFO_MAP;

private:
	MSGINFO_MAP _infomap;
	std::set<std::string> _loadedFiles;
};

}
}
#endif // KBE_FIXED_NETWORK_MESSAGES_H
