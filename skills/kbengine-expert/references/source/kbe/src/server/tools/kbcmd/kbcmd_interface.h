// Copyright 2008-2018 Yolo Technologies, Inc. All Rights Reserved. https://www.comblockengine.com


#if defined(DEFINE_IN_INTERFACE)
	#undef KBE_KBCMD_TOOL_INTERFACE_H
#endif


#ifndef KBE_KBCMD_TOOL_INTERFACE_H
#define KBE_KBCMD_TOOL_INTERFACE_H

// common include	
#if defined(INTERFACES)
#include "kbcmd.h"
#endif
#include "kbcmd_interface_macros.h"
#include "network/interface_defs.h"
//#define NDEBUG
// windows include	
#if KBE_PLATFORM == PLATFORM_WIN32
#else
// linux include
#endif
	
namespace KBEngine{

/**
	KBCMD message macro; argument is a stream that must be unpacked manually
*/

/**
	All KBCMD message interfaces are defined here
*/
NETWORK_INTERFACE_DECLARE_BEGIN(KBCMDInterface)

	// An app actively requests a look.
	KBCMD_MESSAGE_DECLARE_ARGS0(lookApp, NETWORK_FIXED_MESSAGE)

	// An app informs this app that it is active.
	KBCMD_MESSAGE_DECLARE_ARGS2(onAppActiveTick, NETWORK_FIXED_MESSAGE,
		COMPONENT_TYPE, componentType,
		COMPONENT_ID, componentID)

NETWORK_INTERFACE_DECLARE_END()

#ifdef DEFINE_IN_INTERFACE
	#undef DEFINE_IN_INTERFACE
#endif

}

#endif // KBE_KBCMD_TOOL_INTERFACE_H
