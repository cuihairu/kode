// Copyright 2008-2018 Yolo Technologies, Inc. All Rights Reserved. https://www.comblockengine.com


#ifndef KBE_THREADPOOL_H
#define KBE_THREADPOOL_H

#include "common/common.h"
#include "common/tasks.h"
#include "helper/debug_helper.h"
#include "thread/threadtask.h"
// windows include	
#if KBE_PLATFORM == PLATFORM_WIN32
#include <windows.h>          // for HANDLE
#include <process.h>          // for _beginthread()	
#include "helper/crashhandler.h"
#else
// linux include
#include <errno.h>
#include <sys/types.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <unistd.h>
#include <arpa/inet.h>
#include <openssl/ssl.h>
#include <openssl/err.h>
#include <fcntl.h>
#include <sys/epoll.h>
#include <sys/time.h>
#include <sys/resource.h>
#include <pthread.h>	
#endif
	
namespace KBEngine{ namespace thread{

// The thread pool counts as busy when active threads exceed this number
#define THREAD_BUSY_SIZE 32

/*
	Base class for thread-pool threads
*/
class ThreadPool;
class TPThread
{
public:
	friend class ThreadPool;

	// Thread state: -1 not started yet, 0 sleeping, 1 busy
	enum THREAD_STATE
	{
		THREAD_STATE_STOP = -1,
		THREAD_STATE_SLEEP = 0,
		THREAD_STATE_BUSY = 1,
		THREAD_STATE_END = 2,
		THREAD_STATE_PENDING = 3
	};

public:
	TPThread(ThreadPool* threadPool, int threadWaitSecond = 0):
	threadWaitSecond_(threadWaitSecond), 
	currTask_(NULL), 
	threadPool_(threadPool)
	{
		state_ = THREAD_STATE_SLEEP;
		initCond();
		initMutex();
	}
		
	virtual ~TPThread()
	{
		deleteCond();
		deleteMutex();

		DEBUG_MSG(fmt::format("TPThread::~TPThread(): {}\n", (void*)this));
	}
	
	virtual void onStart(){}
	virtual void onEnd(){}

	virtual void onProcessTaskStart(TPTask* pTask) {}
	virtual void processTask(TPTask* pTask){ pTask->process(); }
	virtual void onProcessTaskEnd(TPTask* pTask) {}

	INLINE THREAD_ID id(void) const;
	
	INLINE void id(THREAD_ID tidp);
	
	/**
		Create a thread and bind self to it
	*/
	THREAD_ID createThread(void);
	
	virtual void initCond(void)
	{
		THREAD_SINGNAL_INIT(cond_);
	}

	virtual void initMutex(void)
	{
		THREAD_MUTEX_INIT(mutex_);	
	}

	virtual void deleteCond(void)
	{
		THREAD_SINGNAL_DELETE(cond_);
	}
	
	virtual void deleteMutex(void)
	{
		THREAD_MUTEX_DELETE(mutex_);
	}

	virtual void lock(void)
	{
		THREAD_MUTEX_LOCK(mutex_); 
	}
	
	virtual void unlock(void)
	{
		THREAD_MUTEX_UNLOCK(mutex_); 
	}	

	virtual TPTask* tryGetTask(void);
	
	/**
		Send the condition signal
	*/
	int sendCondSignal(void)
	{
#if KBE_PLATFORM == PLATFORM_WIN32
		return THREAD_SINGNAL_SET(cond_);
#else
REATTEMPT:

		lock();

		if (state_ == THREAD_STATE_PENDING)
		{       
			unlock();
			goto REATTEMPT;
		}

		int ret = THREAD_SINGNAL_SET(cond_);
		unlock();
		return ret;
#endif
	}
	
	/**
		Thread notification: wait on the condition signal
	*/
	bool onWaitCondSignal(void);
	
	bool join(void);

	/**
		Get the task this thread will process
	*/
	INLINE TPTask* task(void) const;

	/**
		Set the task this thread will process
	*/
	INLINE void task(TPTask* tpt);

	INLINE int state(void) const;
	
	/**
		The task assigned to this thread finished processing; we choose to delete this discarded task
	*/
	void onTaskCompleted(void);

#if KBE_PLATFORM == PLATFORM_WIN32
	static unsigned __stdcall threadFunc(void *arg);
#else	
	static void* threadFunc(void* arg);
#endif

	/**
		Set the task this thread will process
	*/
	INLINE ThreadPool* threadPool();

	/**
		Print the thread working state
		Mainly provided for the watcher
	*/
	virtual std::string printWorkState()
	{
		char buf[128];
		lock();
		sprintf(buf, "%p,%u", currTask_, done_tasks_);
		unlock();
		return buf;
	}

	/**
		Count of tasks a thread executed consecutively after starting, without ever going idle
	*/
	void reset_done_tasks(){ done_tasks_ = 0; }
	void inc_done_tasks(){ ++done_tasks_; }

protected:
	THREAD_SINGNAL cond_;			// Thread semaphore
	THREAD_MUTEX mutex_;			// Thread condition variable
	int threadWaitSecond_;			// A thread idles more than this many seconds and exits; below 0 means a permanent thread (in seconds)
	TPTask * currTask_;				// The task this thread is currently executing
	THREAD_ID tidp_;				// This thread's ID
	ThreadPool* threadPool_;		// Thread pool pointer
	THREAD_STATE state_;			// Thread state: -1 not started yet, 0 sleeping, 1 busy
	uint32 done_tasks_;				// Count of tasks a thread executed consecutively after starting, without ever going idle
};


class ThreadPool
{
public:		
	
	ThreadPool();
	virtual ~ThreadPool();
	
	void finalise();

	virtual void onMainThreadTick();
	
	bool hasThread(TPThread* pTPThread);

	/**
		Get the state of every thread in the current pool (provided for watch)
	*/
	std::string printThreadWorks();

	/**
		Get the current total thread count
	*/	
	INLINE uint32 currentThreadCount(void) const;
	
	/**
		Get the current total idle thread count
	*/		
	INLINE uint32 currentFreeThreadCount(void) const;
	
	/**
		Create the thread pool
		@param inewThreadCount			: when the system is busy the pool adds this many (temporary) threads
		@param inormalMaxThreadCount	: the pool always keeps this many threads
		@param imaxThreadCount			: the pool can hold at most this many threads
	*/
	bool createThreadPool(uint32 inewThreadCount, 
			uint32 inormalMaxThreadCount, uint32 imaxThreadCount);
	
	/**
		Add a task to the thread pool
	*/		
	bool addTask(TPTask* tptask);
	bool _addTask(TPTask* tptask);
	INLINE bool addBackgroundTask(TPTask* tptask){ return addTask(tptask); }
	INLINE bool pushTask(TPTask* tptask){ return addTask(tptask); }

	/**
		Whether the thread count has reached the maximum
	*/
	INLINE bool isThreadCountMax(void) const;
	
	/**
		Whether the thread pool is busy
		Very many unprocessed tasks means the threads are very busy
	*/
	INLINE bool isBusy(void) const;
	
	/** 
		Whether the thread pool has been initialized 
	*/
	INLINE bool isInitialize(void) const;

	/**
		Return whether it has been destroyed
	*/
	INLINE bool isDestroyed() const;

	/**
		Return whether it has been destroyed
	*/
	INLINE void destroy();

	/** 
		Get the number of buffered tasks
	*/
	INLINE uint32 bufferTaskSize() const;

	/** 
		Get the buffered tasks
	*/
	INLINE std::queue<thread::TPTask*>& bufferedTaskList();

	/** 
		Operate the buffered-task lock
	*/
	INLINE void lockBufferedTaskList();
	INLINE void unlockBufferedTaskList();

	/** 
		Get the number of finished tasks
	*/
	INLINE uint32 finiTaskSize() const;

	virtual std::string name() const { return "ThreadPool"; }

public:
	static int timeout;

	/**
		Create a thread for the pool
	*/
	virtual TPThread* createThread(int threadWaitSecond = ThreadPool::timeout, bool threadStartsImmediately = true);

	/**
		Save a task into the unprocessed list
	*/
	void bufferTask(TPTask* tptask);

	/**
		Take a task from the unprocessed list and remove it from the list
	*/
	TPTask* popbufferTask(void);

	/**
		Move a thread to the free list
	*/
	bool addFreeThread(TPThread* tptd);
	
	/**
		Move a thread to the busy list
	*/	
	bool addBusyThread(TPThread* tptd);
	
	/**
		Add a finished task to the list
	*/	
	void addFiniTask(TPTask* tptask);
	
	/**
		Remove a suspended (timed out) thread
	*/	
	bool removeHangThread(TPThread* tptd);

	bool initializeWatcher();

protected:
	bool isInitialize_;												// Whether the thread pool has ever been initialized
	
	std::queue<TPTask*> bufferedTaskList_;							// List of tasks not yet processed while the system is busy
	std::list<TPTask*> finiTaskList_;								// List of finished tasks
	size_t finiTaskList_count_;

	THREAD_MUTEX bufferedTaskList_mutex_;							// Mutex for bufferTaskList
	THREAD_MUTEX threadStateList_mutex_;							// Mutex for bufferTaskList and freeThreadList_
	THREAD_MUTEX finiTaskList_mutex_;								// Mutex for finiTaskList
	
	std::list<TPThread*> busyThreadList_;							// List of busy threads
	std::list<TPThread*> freeThreadList_;							// List of idle threads
	std::list<TPThread*> allThreadList_;							// List of all threads

	uint32 maxThreadCount_;											// Maximum total thread count
	uint32 extraNewAddThreadCount_;									// If normalThreadCount_ is not enough, this many new threads are created
	uint32 currentThreadCount_;										// Current thread count
	uint32 currentFreeThreadCount_;									// Current idle thread count
	uint32 normalThreadCount_;										// Total threads in the normal state, i.e. by default the server starts this many threads
																	// If threads are insufficient, new ones are created, up to maxThreadNum.

	bool isDestroyed_;
};

}


}

#ifdef CODE_INLINE
#include "threadpool.inl"
#endif
#endif // KBE_THREADPOOL_H
