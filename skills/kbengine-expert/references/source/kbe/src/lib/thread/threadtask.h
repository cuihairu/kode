// Copyright 2008-2018 Yolo Technologies, Inc. All Rights Reserved. https://www.comblockengine.com

#ifndef KBE_THREADTASK_H
#define KBE_THREADTASK_H

// common include	
// #define NDEBUG
#include "common/common.h"
#include "common/task.h"
#include "helper/debug_helper.h"

namespace KBEngine{ namespace thread{

/*
	Base class for thread-pool threads
*/

class TPTask : public Task
{
public:
	enum TPTaskState
	{
		/// A task has completed
		TPTASK_STATE_COMPLETED = 0,

		/// Continue execution on the main thread
		TPTASK_STATE_CONTINUE_MAINTHREAD = 1,

		// Continue execution on the worker thread
		TPTASK_STATE_CONTINUE_CHILDTHREAD = 2,
	};

	/**
		Return value: thread::TPTask::TPTaskState, see TPTaskState
	*/
	virtual thread::TPTask::TPTaskState presentMainThread(){ 
		return thread::TPTask::TPTASK_STATE_COMPLETED; 
	}
};

}
}

#endif // KBE_THREADTASK_H
