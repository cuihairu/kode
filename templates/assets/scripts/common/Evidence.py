# -*- coding: utf-8 -*-
"""Acceptance evidence channel (DEMO-GAME real-machine legs).

The engine's script INFO stream is not observable from outside the
process on this build (log4cxx file appenders stay empty and stdout is
block-buffered), so acceptance anchors are appended here instead: one
line per anchor into $KBE_DEMO_EVIDENCE (run-demo-engine.sh exports it
as <run dir>/evidence.log). Every write is opened/appended/closed so the
file is readable while the engine is live. Missing env or any IO error
degrades to a no-op -- evidence must never break gameplay.
"""

import os

_EVIDENCE_PATH = os.environ.get("KBE_DEMO_EVIDENCE", "")


def log(line):
	"""Append one anchor line to the evidence file (no-op if unset)."""
	if not _EVIDENCE_PATH:
		return
	try:
		with open(_EVIDENCE_PATH, "a", encoding="utf-8") as handle:
			handle.write(line + "\n")
	except OSError:
		pass
