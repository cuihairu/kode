// Copyright 2008-2018 Yolo Technologies, Inc. All Rights Reserved. https://www.comblockengine.com


#ifndef KBE_DEBUG_OPTION_H
#define KBE_DEBUG_OPTION_H
#include "common/common.h"

namespace KBEngine{

namespace Network
{

/** 
	This switch sets whether packets always carry length information, which is convenient when coupling with certain frontends
	 If false, some fixed-length packets carry no length information and the peer parses them itself
*/
extern bool g_packetAlwaysContainLength;

/**
Whether to output all received and sent packets as text to the log for debugging
		g_trace_packet:
			0: no output
			1: hexadecimal output
			2: character stream output
			3: decimal output
		use_logfile:
			Whether to use a separate log file for packet contents; the filename is usually
			appname_packetlogs.log
		g_trace_packet_disables:
			Disable output for certain packets
*/
extern uint8 g_trace_packet;
extern bool g_trace_encrypted_packet;
extern std::vector<std::string> g_trace_packet_disables;
extern bool g_trace_packet_use_logfile;

}

/**
	Whether to output debug info for entity creation, script property retrieval, property initialization, etc.
*/
extern bool g_debugEntity;

/**
	apps publish state, readable from scripts
		0 : debug
		1 : release
*/
extern int8 g_appPublish;

}

#endif // KBE_DEBUG_OPTION_H
