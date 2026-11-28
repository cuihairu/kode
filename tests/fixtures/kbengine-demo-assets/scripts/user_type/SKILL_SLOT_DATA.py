# -*- coding: utf-8 -*-
# types.xml <implementedBy>SKILL_SLOT_DATA.weapon_skill_slot_list_inst</implementedBy>
# implementation module: the engine loads it by 'module path.implementation object'; this file is module SKILL_SLOT_DATA,
# and weapon_skill_slot_list_inst is the implementation object (instance-assignment form).
from KBEDebug import *


class serializer_base(object):
	"""Test-model addition (composition-root acceptance): shared base class for user_type serializers (template-method pattern)."""

	def bootstrap(self):
		self.reindex()


class weapon_skill_slot_list(serializer_base):
	def __init__(self):
		self._slots = []
		self._count = 0

	def reindex(self):
		"""Test-model addition (composition-root acceptance): concrete implementation of the template method (landing point of composition root weapon_skill_slot_list)."""
		return 0

	def start(self):
		"""Test-model addition (abandoned narrow-scope acceptance): calls a method of the mixin base serializer_base (not in any .def)."""
		self.bootstrap()

	def createFromStream(self, stream):
		count = stream.readUint32()
		return [stream.readUint32() for _ in range(count)]

	def addToStream(self, stream, value):
		stream.writeUint32(len(value))
		for item in value:
			stream.writeUint32(item)

	# Engine FIXED_DICT implementedBy contract (datatype.cpp:2383-2397): the implementation object must
	# expose createObjFromDict/getDictFromObj/isSameType; missing any one means
	# DataTypes::loadTypes rejects it with parse FIXED_DICT error (found during real-engine startup verification).
	def createObjFromDict(self, dictData):
		inst = weapon_skill_slot_list()
		inst._slots = list(dictData.get("slot_list", []))
		inst._count = int(dictData.get("count", 0))
		return inst

	def getDictFromObj(self, obj):
		return {"slot_list": list(obj._slots), "count": obj._count}

	def isSameType(self, obj):
		return isinstance(obj, weapon_skill_slot_list)

	def asDict(self):
		return {"slot_list": list(self._slots), "count": self._count}


weapon_skill_slot_list_inst = weapon_skill_slot_list()
