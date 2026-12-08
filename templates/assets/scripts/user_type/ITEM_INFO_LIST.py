# -*- coding: utf-8 -*-
# Runtime dict adapter for ITEMINFO_LIST's wire format (types.xml).

class ITEM_INFO_LIST_PICKLER:
    def createObjFromDict(self, dictData):
        inst = TItemInfoList()
        inst.createFromDict(dictData)
        return inst

    def getDictFromObj(self, obj):
        return obj.asDict()

    def isSameType(self, obj):
        return isinstance(obj, TItemInfoList)


class TItemInfoList(dict):
    def asDict(self):
        datas = []
        for value in self.values():
            datas.append(value)
        return {"values": datas}

    def createFromDict(self, dictData):
        for data in dictData["values"]:
            self[data["uuid"]] = data
        return self


item_info_list_inst = ITEM_INFO_LIST_PICKLER()
