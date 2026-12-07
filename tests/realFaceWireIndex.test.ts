import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { buildRealFaceWireIndex } from '../src/backend/realFaceWireIndex';
import type { CustomTypeInfo } from '../src/definitionWorkspace';

function loadFixture(name: string): string {
  return readFileSync(resolve(__dirname, `../templates/assets/scripts/user_type/${name}.py`), 'utf8');
}

/** Build a minimal CustomTypeInfo for the SKILL_SLOT container. */
function skillSlotContainer(): CustomTypeInfo {
  return {
    name: 'SKILL_SLOT',
    filePath: 'templates/assets/scripts/entity_defs/types.xml',
    line: 14,
    implementedByLine: 27,
    startOffset: 0,
    endOffset: 0,
    aliasType: 'FIXED_DICT',
    rawValue: 'FIXED_DICT',
    structure: { name: 'SKILL_SLOT', rawValue: 'FIXED_DICT', children: [], line: 14 },
    implementedBy: 'SKILL_SLOT_DATA.weapon_skill_slot_list_inst',
    properties: [
      { name: 'slot_list', typeName: 'UINT32', line: 17 },
      { name: 'count', typeName: 'UINT32', line: 23 }
    ]
  };
}

function positionContainer(): CustomTypeInfo {
  return {
    name: 'POSITION',
    filePath: 'templates/assets/scripts/entity_defs/types.xml',
    line: 30,
    implementedByLine: 43,
    startOffset: 0,
    endOffset: 0,
    aliasType: 'FIXED_DICT',
    rawValue: 'FIXED_DICT',
    structure: { name: 'POSITION', rawValue: 'FIXED_DICT', children: [], line: 30 },
    implementedBy: 'POSITION_DATA.position_inst',
    properties: [
      { name: 'x', typeName: 'FLOAT', line: 33 },
      { name: 'y', typeName: 'FLOAT', line: 36 },
      { name: 'z', typeName: 'FLOAT', line: 39 }
    ]
  };
}

describe('buildRealFaceWireIndex — SKILL_SLOT(rename 形态 _slots↔slot_list / _count↔count)', () => {
  it('解析出真类名 weapon_skill_slot_list', () => {
    const idx = buildRealFaceWireIndex(loadFixture('SKILL_SLOT_DATA'), skillSlotContainer());
    expect(idx.realClass).toBe('weapon_skill_slot_list');
  });

  it('createLinks 建立 member→wireKey 一一对应(rename)', () => {
    const idx = buildRealFaceWireIndex(loadFixture('SKILL_SLOT_DATA'), skillSlotContainer());
    const byMember = new Map(idx.createLinks.map(l => [l.member, l.wireKey]));
    expect(byMember.get('_slots')).toBe('slot_list');
    expect(byMember.get('_count')).toBe('count');
  });

  it('exportEntries 返回 wireKey→member 反向对应', () => {
    const idx = buildRealFaceWireIndex(loadFixture('SKILL_SLOT_DATA'), skillSlotContainer());
    const byKey = new Map(idx.exportEntries.map(e => [e.wireKey, e.member]));
    expect(byKey.get('slot_list')).toBe('_slots');
    expect(byKey.get('count')).toBe('_count');
  });

  it('双向闭合:rename 形态零诊断(无漏键/错键/未声明键)', () => {
    const idx = buildRealFaceWireIndex(loadFixture('SKILL_SLOT_DATA'), skillSlotContainer());
    expect(idx.findings).toEqual([]);
  });

  it('declaredKeys 与 types.xml 声明键一致', () => {
    const idx = buildRealFaceWireIndex(loadFixture('SKILL_SLOT_DATA'), skillSlotContainer());
    expect(idx.declaredKeys).toEqual(['slot_list', 'count']);
  });
});

describe('buildRealFaceWireIndex — POSITION(pack 形态 _dict 聚合 {x,y,z})', () => {
  it('解析出真类名 position', () => {
    const idx = buildRealFaceWireIndex(loadFixture('POSITION_DATA'), positionContainer());
    expect(idx.realClass).toBe('position');
  });

  it('_dict 是 pack 形态成员:createLinks 里 wireKey 为 null', () => {
    const idx = buildRealFaceWireIndex(loadFixture('POSITION_DATA'), positionContainer());
    const dictLink = idx.createLinks.find(l => l.member === '_dict');
    expect(dictLink).toBeDefined();
    expect(dictLink?.wireKey).toBeNull();
  });

  it('getDictFromObj 是整对象导出(return dict(obj._dict)),不能误判为漏键', () => {
    const idx = buildRealFaceWireIndex(loadFixture('POSITION_DATA'), positionContainer());
    // getDictFromObj returns `dict(obj._dict)`, not a per-key dict literal, so exportEntries is empty;
    // and a pack shape cannot be judged as a missing key, so no missing-key diagnosis is produced.
    expect(idx.exportEntries).toEqual([]);
    expect(idx.findings.filter(f => f.kind === 'missing-key')).toEqual([]);
  });
});

describe('buildRealFaceWireIndex — 诊断路径(构造错误实现)', () => {
  it('漏键:getDictFromObj 漏返回某个声明键 → missing-key', () => {
    const src = [
      'class weapon_skill_slot_list:',
      '  def __init__(self):',
      '    self._slots = []',
      '    self._count = 0',
      '  def createObjFromDict(self, dictData):',
      '    inst = weapon_skill_slot_list()',
      '    inst._slots = list(dictData.get("slot_list", []))',
      '    inst._count = int(dictData.get("count", 0))',
      '    return inst',
      '  def getDictFromObj(self, obj):',
      '    return {"slot_list": list(obj._slots)}', // 漏了 count
      '  def isSameType(self, obj):',
      '    return isinstance(obj, weapon_skill_slot_list)'
    ].join('\n');
    const idx = buildRealFaceWireIndex(src, skillSlotContainer());
    expect(idx.findings.some(f => f.kind === 'missing-key' && f.wireKey === 'count')).toBe(true);
  });

  it('错键/未声明键:createObjFromDict 读未声明键 → undeclared-key', () => {
    const src = [
      'class weapon_skill_slot_list:',
      '  def __init__(self):',
      '    self._slots = []',
      '  def createObjFromDict(self, dictData):',
      '    inst = weapon_skill_slot_list()',
      '    inst._slots = list(dictData.get("bogus_key", []))', // 未声明键
      '    return inst',
      '  def getDictFromObj(self, obj):',
      '    return {"slot_list": list(obj._slots), "count": 0}',
      '  def isSameType(self, obj):',
      '    return isinstance(obj, weapon_skill_slot_list)'
    ].join('\n');
    const idx = buildRealFaceWireIndex(src, skillSlotContainer());
    const undeclared = idx.findings.filter(f => f.kind === 'undeclared-key' && f.wireKey === 'bogus_key');
    expect(undeclared.length).toBeGreaterThan(0);
  });

  it('extra-member:成员从 wire 键构建但未导出 → extra-member', () => {
    const src = [
      'class weapon_skill_slot_list:',
      '  def __init__(self):',
      '    self._slots = []',
      '    self._extra = 0',
      '  def createObjFromDict(self, dictData):',
      '    inst = weapon_skill_slot_list()',
      '    inst._slots = list(dictData.get("slot_list", []))',
      '    inst._extra = int(dictData.get("count", 0))', // _extra 未导出
      '    return inst',
      '  def getDictFromObj(self, obj):',
      '    return {"slot_list": list(obj._slots), "count": obj._count}',
      '  def isSameType(self, obj):',
      '    return isinstance(obj, weapon_skill_slot_list)'
    ].join('\n');
    const idx = buildRealFaceWireIndex(src, skillSlotContainer());
    expect(idx.findings.some(f => f.kind === 'extra-member' && f.member === '_extra')).toBe(true);
  });

  it('真类不可解析时返回空索引(不猜)', () => {
    const src = 'class A:\n  def createObjFromDict(self, d):\n    return d.get("x")\n';
    const idx = buildRealFaceWireIndex(src, positionContainer());
    expect(idx.realClass).toBeNull();
    expect(idx.createLinks).toEqual([]);
    expect(idx.findings).toEqual([]);
  });
});
