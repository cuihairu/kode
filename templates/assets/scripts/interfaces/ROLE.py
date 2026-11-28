# -*- coding: utf-8 -*-
# Default implementation script for the ROLE interface (interface def methods are implemented in scripts/interfaces/<name>.py).


class ROLE(object):
	def onMove(self, position, userData=None):
		pass

	def requestAggro(self, entityId):
		"""Test model supplement (composition-root acceptance): interface default implementation calls the entity's own method (onAggro declared in Monster.def, implemented in cell/Monster.py)."""
		self.onAggro(entityId)
