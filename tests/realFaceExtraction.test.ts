import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import {
  extractCreateObjFromDictReturn,
  extractRealFaceFields,
  extractRuntimeClassBinding,
  extractRuntimeDictValueBinding,
  extractUserTypeSerializationLensSpecs,
  extractIsSameTypeTarget
} from '../src/backend/realFaceExtraction';

function loadFixture(name: string): string {
  return readFileSync(resolve(__dirname, `../templates/assets/scripts/user_type/${name}.py`), 'utf8');
}

describe('extractCreateObjFromDictReturn — real classes (真 AST, POSITION/SKILL_SLOT 两真实用例)', () => {
  it('POSITION_DATA: createObjFromDict 经 inst 中转返回 position 类', () => {
    const r = extractCreateObjFromDictReturn(loadFixture('POSITION_DATA'));
    expect(r.className).toBe('position');
    expect(r.form).toBe('indirect');
    expect(r.evidence).toContain('position()');
  });

  it('SKILL_SLOT_DATA: createObjFromDict 经 inst 中转返回 weapon_skill_slot_list 类', () => {
    const r = extractCreateObjFromDictReturn(loadFixture('SKILL_SLOT_DATA'));
    expect(r.className).toBe('weapon_skill_slot_list');
    expect(r.form).toBe('indirect');
    expect(r.evidence).toContain('weapon_skill_slot_list()');
  });

  it('直接 return X() 形态', () => {
    const src = 'class A:\n  def createObjFromDict(self, d):\n    return Foo()\n';
    const r = extractCreateObjFromDictReturn(src);
    expect(r.className).toBe('Foo');
    expect(r.form).toBe('direct');
  });

  it('return 动态表达式时诚实返回 unknown(不猜)', () => {
    const src = 'class A:\n  def createObjFromDict(self, d):\n    return d.get("x")\n';
    const r = extractCreateObjFromDictReturn(src);
    expect(r.className).toBeNull();
    expect(r.form).toBe('unknown');
  });
});

describe('extractRealFaceFields — real-face 字段(真 AST 扫 __init__ / self. 赋值)', () => {
  it('POSITION_DATA.position 字段: _dict', () => {
    const fields = extractRealFaceFields(loadFixture('POSITION_DATA'), 'position');
    const names = fields.map(f => f.name);
    expect(names).toContain('_dict');
    // The type expansion is not asserted here yet (FDREAL-01's alias chain); only the field names and rhs origins are asserted
    const dict = fields.find(f => f.name === '_dict');
    expect(dict?.rhs).toContain('{');
  });

  it('SKILL_SLOT_DATA.weapon_skill_slot_list 字段: _slots/_count', () => {
    const fields = extractRealFaceFields(loadFixture('SKILL_SLOT_DATA'), 'weapon_skill_slot_list');
    const names = fields.map(f => f.name);
    expect(names).toContain('_slots');
    expect(names).toContain('_count');
  });

  it('多方法内 self 赋值(含 createObjFromDict 中转赋值)也能扫到', () => {
    const fields = extractRealFaceFields(loadFixture('SKILL_SLOT_DATA'), 'weapon_skill_slot_list');
    // Inside createObjFromDict, inst._slots = list(...) is the local inst, not self -- it must not be swept in
    // But __init__'s self._slots/self._count must be swept in
    const names = fields.map(f => f.name);
    expect(names.filter(n => n === '_slots')).toHaveLength(1);
    expect(names.filter(n => n === '_count')).toHaveLength(1);
  });
});

describe('extractRuntimeDictValueBinding — picker → dict 子类运行时映射', () => {
  it('implementedBy picker 绑定 dict 子类并从 values[] / uuid 推导键值语义', () => {
    const source = `class ITEM_INFO_LIST_PICKLER:
  def createObjFromDict(self, dictData):
    inst = TItemInfoList()
    inst.createFromDict(dictData)
    return inst
  def isSameType(self, obj):
    return isinstance(obj, TItemInfoList)

class TItemInfoList(dict):
  def asDict(self):
    datas = []
    dct = {"values": datas}
    for k, v in self.items():
      datas.append(v)
    return dct
  def createFromDict(self, dictData):
    for data in dictData["values"]:
      self[data["uuid"]] = data
    return self

item_info_list_inst = ITEM_INFO_LIST_PICKLER()
`;
    const binding = extractRuntimeDictValueBinding(source, 'ITEM_INFO_LIST.item_info_list_inst');
    expect(binding).toMatchObject({
      pickerClass: 'ITEM_INFO_LIST_PICKLER',
      runtimeClass: 'TItemInfoList',
      wireField: 'values',
      keyField: 'uuid',
      valueIsLoopRecord: true
    });
  });

  it('实现对象不是唯一顶层 picker 绑定时不猜', () => {
    const source = `class Picker:
  def createObjFromDict(self, d):
    return TMap().createFromDict(d)
class TMap(dict):
  def createFromDict(self, d):
    for item in d["values"]:
      self[item["uuid"]] = item
    return self
inst = Picker()
other = Picker()
`;
    expect(extractRuntimeDictValueBinding(source, 'TYPE.inst')).toBeNull();
  });
});

describe('user_type serialization CodeLens specs', () => {
  it('区分 dict 运行时映射与 XML wire TypedDict，并列出 picker/运行时方法方向', () => {
    const specs = extractUserTypeSerializationLensSpecs(
      loadFixture('ITEM_INFO_LIST'),
      'ITEMINFO_LIST',
      'ITEM_INFO_LIST.item_info_list_inst'
    );
    expect(specs.map(spec => `${spec.ownerClass}.${spec.method}: ${spec.title}`)).toEqual([
      'ITEM_INFO_LIST_PICKLER.createObjFromDict: wire ITEMINFO_LIST → memory TItemInfoList (dict)',
      'ITEM_INFO_LIST_PICKLER.getDictFromObj: memory TItemInfoList (dict) → wire ITEMINFO_LIST',
      'ITEM_INFO_LIST_PICKLER.isSameType: 类型判定 · isinstance(obj, TItemInfoList)',
      'TItemInfoList.asDict: 序列化 · TItemInfoList (dict) → wire ITEMINFO_LIST',
      'TItemInfoList.createFromDict: 反序列化 · wire ITEMINFO_LIST → TItemInfoList (dict)'
    ]);
  });

  it('为 list 子类明确标注序列形态', () => {
    const source = `class Picker:\n    def createObjFromDict(self, data):\n        return RuntimeList()\n    def getDictFromObj(self, obj):\n        return obj.asDict()\n    def isSameType(self, obj):\n        return isinstance(obj, RuntimeList)\nclass RuntimeList(list):\n    def asDict(self):\n        return {}\n    def createFromDict(self, data):\n        return self\npicker = Picker()\n`;
    const specs = extractUserTypeSerializationLensSpecs(source, 'WIRE_LIST', 'module.picker');
    expect(specs.some(spec => spec.title.includes('RuntimeList (list)'))).toBe(true);
  });
});

describe('extractRuntimeClassBinding — XML wire 类型到内存类型', () => {
  it('ITEM_INFO_LIST picker 指向 TItemInfoList(dict)', () => {
    const binding = extractRuntimeClassBinding(
      loadFixture('ITEM_INFO_LIST'),
      'ITEM_INFO_LIST.item_info_list_inst'
    );
    expect(binding).toMatchObject({
      pickerClass: 'ITEM_INFO_LIST_PICKLER',
      runtimeClass: 'TItemInfoList',
      shape: 'dict'
    });
  });

  it('createObjFromDict 无法静态判定时不伪造内存类型', () => {
    const source = 'class P:\n    def createObjFromDict(self, d):\n        return d.get("x")\ninst = P()\n';
    expect(extractRuntimeClassBinding(source, 'module.inst')).toBeNull();
  });
});

describe('extractIsSameTypeTarget — isSameType 判据锚(FDREAL-04 地基)', () => {
  it('POSITION_DATA: isinstance(obj, position) -> position', () => {
    const t = extractIsSameTypeTarget(loadFixture('POSITION_DATA'));
    expect(t.className).toBe('position');
    expect(t.form).toBe('isinstance');
  });

  it('SKILL_SLOT_DATA: isinstance(obj, weapon_skill_slot_list)', () => {
    const t = extractIsSameTypeTarget(loadFixture('SKILL_SLOT_DATA'));
    expect(t.className).toBe('weapon_skill_slot_list');
    expect(t.form).toBe('isinstance');
  });

  it('与 createObjFromDict 返回类一致(交叉验证)', () => {
    const pos = loadFixture('POSITION_DATA');
    const ret = extractCreateObjFromDictReturn(pos);
    const same = extractIsSameTypeTarget(pos);
    expect(ret.className).toBe(same.className);
  });
});
