// Copyright 2008-2018 Yolo Technologies, Inc. All Rights Reserved. https://www.comblockengine.com


#ifndef KBE_DETAILLEVEL_H
#define KBE_DETAILLEVEL_H

#include "common/common.h"
#include "helper/debug_helper.h"
#include "pyscript/scriptobject.h"	

namespace KBEngine{

/** Entity detail-level type definition
	There are three default levels:
	 Near, medium, far
*/
struct DetailLevel
{
	struct Level
	{
		Level():radius(FLT_MAX), hyst(1.0f){};
		float radius;
		float hyst;

		bool inLevel(float dist)
		{
			if(radius >= dist)
				return true;

			return false;
		}
	};
	
	DetailLevel()
	{
	}

	~DetailLevel()
	{
	}

	Level level[3]; // Near, medium, far
};

}


#endif // KBE_DETAILLEVEL_H

