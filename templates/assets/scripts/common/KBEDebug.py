# -*- coding: utf-8 -*-
import sys
import KBEngine

def _ensure_stdout_safe():
	# Engine binding defect (fork 0.1.2 embeds Python 3.12.13 via vcpkg;
	# upstream default is 3.7.3): ScriptStdOut/ScriptStdErr parse their
	# argument with a '#' format without PY_SSIZE_T_CLEAN, so every print()
	# raises SystemError back into the script and aborts it (this killed
	# onBaseAppReady before entity creation on a fresh database). The
	# engine also (re)installs ScriptStdOut later (observed right after a
	# telnet console attaches), so this guard runs per call, not just at
	# import time. Harmless on engines whose stdout bindings work.
	if type(sys.stdout).__name__ == "ScriptStdOut" or \
			type(sys.stderr).__name__ == "ScriptStdErr":
		import io
		sys.stdout = io.TextIOWrapper(
			io.FileIO(1, "w", closefd=False),
			line_buffering=True, encoding="utf-8", errors="replace")
		sys.stderr = io.TextIOWrapper(
			io.FileIO(2, "w", closefd=False),
			line_buffering=True, encoding="utf-8", errors="replace")

def printMsg(args, isPrintPath):
	_ensure_stdout_safe()
	for m in args:print (m)

def TRACE_MSG(*args): 
	KBEngine.scriptLogType(KBEngine.LOG_TYPE_NORMAL)
	printMsg(args, False)
	
def DEBUG_MSG(*args): 
	if KBEngine.publish() == 0:
		KBEngine.scriptLogType(KBEngine.LOG_TYPE_DBG)
		printMsg(args, True)
	
def INFO_MSG(*args): 
	if KBEngine.publish() <= 1:
		KBEngine.scriptLogType(KBEngine.LOG_TYPE_INFO)
		printMsg(args, False)
	
def WARNING_MSG(*args): 
	KBEngine.scriptLogType(KBEngine.LOG_TYPE_WAR)
	printMsg(args, True)

def ERROR_MSG(*args): 
	KBEngine.scriptLogType(KBEngine.LOG_TYPE_ERR)
	printMsg(args, True)

def evidenceLog(msg):
	"""Mini ARPG on-device acceptance anchor: appends key events to the file pointed to by $KBE_DEMO_EVIDENCE.
	When the engine is built without log4cxx, script-level INFO goes only to the logger relay (invisible on stdout);
	if the environment variable is not set this function is a no-op and does not affect the normal demo."""
	import os
	path = os.environ.get("KBE_DEMO_EVIDENCE")
	if not path:
		return
	with open(path, "a", encoding="utf-8") as fh:
		fh.write("[demo-evidence] %s\n" % msg)
