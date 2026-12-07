import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import {
  extractCreateObjFromDictReturn,
  extractRealFaceFields,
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
    // type 展开暂不在这里断言(接 FDREAL-01 的别名链),只断言字段名与 rhs 来源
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
    // createObjFromDict 里 inst._slots = list(...) 是局部变量 inst,不是 self,不应误扫
    // 但 __init__ 的 self._slots/self._count 应扫到
    const names = fields.map(f => f.name);
    expect(names.filter(n => n === '_slots')).toHaveLength(1);
    expect(names.filter(n => n === '_count')).toHaveLength(1);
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
