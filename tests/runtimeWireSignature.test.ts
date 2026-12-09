import { describe, expect, it } from 'vitest';
import * as path from 'path';
import {
  collectRuntimeWireBindings,
  injectWireMethodSignatures,
  wireMethodSignatureHoverNote,
  wireMethodInlayAnnotations,
  type RuntimeWireBinding
} from '../src/backend/runtimeWireSignature';

const demoRoot = path.resolve(__dirname, 'fixtures/kbengine-demo-assets');

describe('runtimeWireSignature - injectWireMethodSignatures', () => {
  const binding: RuntimeWireBinding = {
    pythonFilePath: '/p/scripts/user_type/ITEM_INFO_LIST.py',
    runtimeClass: 'TItemInfoList',
    wireTypeName: 'ITEMINFO_LIST',
    wireModule: 'kbe_types'
  };

  it('给 asDict 注入 wire 返回类型、给 createFromDict 注入 wire 形参，并补 import', () => {
    const stub = [
      'from typing import Any',
      '',
      '',
      'class ITEM_INFO_LIST_PICKLER:',
      '    def createObjFromDict(self, dictData) -> TItemInfoList: ...',
      '',
      '',
      'class TItemInfoList(dict):',
      '    def asDict(self) -> Any: ...',
      '    def createFromDict(self, dictData: Any) -> TItemInfoList: ...',
      ''
    ].join('\n');
    const result = injectWireMethodSignatures(stub, [binding]);
    expect(result.changed).toBe(true);
    expect(result.content).toContain('from kbe_types import ITEMINFO_LIST');
    expect(result.content).toContain('def asDict(self) -> ITEMINFO_LIST: ...');
    expect(result.content).toContain('def createFromDict(self, dictData: ITEMINFO_LIST) -> TItemInfoList: ...');
    // The picker's createObjFromDict is untouched.
    expect(result.content).toContain('def createObjFromDict(self, dictData) -> TItemInfoList: ...');
  });

  it('幂等：二次注入不再改变文本', () => {
    const stub = [
      'class TItemInfoList(dict):',
      '    def asDict(self): ...',
      '    def createFromDict(self, dictData): ...',
      ''
    ].join('\n');
    const first = injectWireMethodSignatures(stub, [binding]);
    const second = injectWireMethodSignatures(first.content, [binding]);
    expect(first.changed).toBe(true);
    expect(second.changed).toBe(false);
    expect(second.content).toBe(first.content);
  });

  it('只在目标 runtime class 块内改写，其他同名方法不动', () => {
    const stub = [
      'class Other:',
      '    def asDict(self): ...',
      '',
      'class TItemInfoList(dict):',
      '    def asDict(self): ...',
      ''
    ].join('\n');
    const result = injectWireMethodSignatures(stub, [binding]);
    expect(result.content).toContain('class Other:\n    def asDict(self): ...');
    expect(result.content).toContain('class TItemInfoList(dict):\n    def asDict(self) -> ITEMINFO_LIST: ...');
  });

  it('保留已有 kbe_types import 并追加新名字，不重复', () => {
    const stub = [
      'from kbe_types import SKILL_SLOT',
      'class TItemInfoList(dict):',
      '    def asDict(self): ...',
      ''
    ].join('\n');
    const first = injectWireMethodSignatures(stub, [binding]);
    expect(first.content).toContain('from kbe_types import SKILL_SLOT, ITEMINFO_LIST');
    const second = injectWireMethodSignatures(first.content, [binding]);
    expect(second.changed).toBe(false);
  });

  it('无绑定或空文本时不改变', () => {
    expect(injectWireMethodSignatures('class X:\n    pass\n', []).changed).toBe(false);
    expect(injectWireMethodSignatures('', [binding]).changed).toBe(false);
  });

  it('多行签名的 def 保守跳过（不破坏格式）', () => {
    const stub = [
      'class TItemInfoList(dict):',
      '    def asDict(',
      '        self,',
      '    ): ...',
      ''
    ].join('\n');
    const result = injectWireMethodSignatures(stub, [binding]);
    expect(result.content).toContain('    def asDict(\n        self,\n    ): ...');
  });

  it('import 落在 __future__ 之后', () => {
    const stub = [
      'from __future__ import annotations',
      'from typing import Any',
      'class TItemInfoList(dict):',
      '    def asDict(self): ...',
      ''
    ].join('\n');
    const result = injectWireMethodSignatures(stub, [binding]);
    const lines = result.content.split('\n');
    expect(lines[0]).toBe('from __future__ import annotations');
    expect(lines[1]).toBe('from kbe_types import ITEMINFO_LIST');
  });
});

describe('runtimeWireSignature - pickler 改写', () => {
  const binding: RuntimeWireBinding = {
    pythonFilePath: '/p/scripts/user_type/ITEM_INFO_LIST.py',
    runtimeClass: 'TItemInfoList',
    wireTypeName: 'ITEMINFO_LIST',
    wireModule: 'kbe_types',
    pickerClass: 'ITEM_INFO_LIST_PICKLER'
  };

  it('同 stub 内有 runtime 类：两侧都补注解，且幂等', () => {
    const stub = [
      'class ITEM_INFO_LIST_PICKLER:',
      '    def createObjFromDict(self, dict): ...',
      '    def getDictFromObj(self, obj): ...',
      '',
      'class TItemInfoList(dict):',
      '    def asDict(self): ...',
      ''
    ].join('\n');
    const first = injectWireMethodSignatures(stub, [binding]);
    expect(first.content).toContain('def createObjFromDict(self, dict: ITEMINFO_LIST) -> TItemInfoList: ...');
    expect(first.content).toContain('def getDictFromObj(self, obj: TItemInfoList) -> ITEMINFO_LIST: ...');
    expect(first.content).toContain('from kbe_types import ITEMINFO_LIST');
    const second = injectWireMethodSignatures(first.content, [binding]);
    expect(second.changed).toBe(false);
  });

  it('runtime 类不在本 stub：只补 wire 一侧，保留原有另一侧', () => {
    const stub = [
      'class ITEM_INFO_LIST_PICKLER:',
      '    def createObjFromDict(self, dict) -> Any: ...',
      '    def getDictFromObj(self, obj): ...',
      ''
    ].join('\n');
    const result = injectWireMethodSignatures(stub, [binding]);
    expect(result.content).toContain('def createObjFromDict(self, dict: ITEMINFO_LIST) -> Any: ...');
    expect(result.content).toContain('def getDictFromObj(self, obj) -> ITEMINFO_LIST: ...');
    expect(result.content).not.toContain('TItemInfoList');
  });
});

describe('runtimeWireSignature - workspace index', () => {
  it('从 demo fixture 的 implementedBy 链推出 ITEMINFO_LIST → TItemInfoList 绑定', () => {
    const bindings = collectRuntimeWireBindings(demoRoot);
    const hit = bindings.find(item => item.wireTypeName === 'ITEMINFO_LIST');
    expect(hit).toBeDefined();
    expect(hit!.runtimeClass).toBe('TItemInfoList');
    // The demo fixture's types.xml lives under scripts/entity_defs/, so its
    // wire TypedDict module mirrors that directory (not the root kbe_types).
    expect(hit!.wireModule).toBe('scripts.entity_defs.kbe_types');
    expect(hit!.pythonFilePath.replace(/\\/g, '/')).toContain('user_type/ITEM_INFO_LIST.py');
  });

  it('hover note 只对 asDict/createFromDict 返回，且带 wire 签名', () => {
    const bindings = collectRuntimeWireBindings(demoRoot);
    const py = bindings.find(item => item.wireTypeName === 'ITEMINFO_LIST')!.pythonFilePath;
    expect(wireMethodSignatureHoverNote(demoRoot, py, 'asDict')).toContain('def asDict(self) -> ITEMINFO_LIST:');
    expect(wireMethodSignatureHoverNote(demoRoot, py, 'createFromDict')).toContain('def createFromDict(self, dictData: ITEMINFO_LIST):');
    expect(wireMethodSignatureHoverNote(demoRoot, py, 'createObjFromDict')).toContain('def createObjFromDict(self, dict: ITEMINFO_LIST) -> TItemInfoList:');
    expect(wireMethodSignatureHoverNote(demoRoot, py, 'getDictFromObj')).toContain('def getDictFromObj(self, obj: TItemInfoList) -> ITEMINFO_LIST:');
    expect(wireMethodSignatureHoverNote(demoRoot, py, 'other')).toBeNull();
  });

  it('inlay 注解：pickler 两个方法同时给出形参与返回', () => {
    const bindings = collectRuntimeWireBindings(demoRoot);
    const py = bindings.find(item => item.wireTypeName === 'ITEMINFO_LIST')!.pythonFilePath;
    const c = wireMethodInlayAnnotations(demoRoot, py, '    def createObjFromDict(self, dict):', 'createObjFromDict');
    expect(c?.paramLabel).toBe(': ITEMINFO_LIST');
    expect(c?.paramOffset).toBe('    def createObjFromDict(self, dict'.length);
    expect(c?.returnLabel).toBe(' -> TItemInfoList');
    const g = wireMethodInlayAnnotations(demoRoot, py, '    def getDictFromObj(self, obj):', 'getDictFromObj');
    expect(g?.paramLabel).toBe(': TItemInfoList');
    expect(g?.returnLabel).toBe(' -> ITEMINFO_LIST');
    // A side that already carries an annotation is not hinted again
    const done = wireMethodInlayAnnotations(demoRoot, py, '    def getDictFromObj(self, obj: X) -> Y:', 'getDictFromObj');
    expect(done).toBeNull();
  });

  it('collectRuntimeWireBindings 带出 pickerClass', () => {
    const hit = collectRuntimeWireBindings(demoRoot).find(item => item.wireTypeName === 'ITEMINFO_LIST');
    expect(hit?.pickerClass).toBeTruthy();
  });

  it('inlay 注解:asDict 返回 wire 类型、createFromDict 形参 wire 类型', () => {
    const bindings = collectRuntimeWireBindings(demoRoot);
    const py = bindings.find(item => item.wireTypeName === 'ITEMINFO_LIST')!.pythonFilePath;
    const ret = wireMethodInlayAnnotations(demoRoot, py, '    def asDict(self):', 'asDict');
    expect(ret?.returnLabel).toBe(' -> ITEMINFO_LIST');
    const param = wireMethodInlayAnnotations(demoRoot, py, '    def createFromDict(self, dictData):', 'createFromDict');
    expect(param?.paramLabel).toBe(': ITEMINFO_LIST');
    expect(param?.paramOffset).toBe('    def createFromDict(self, dictData'.length);
  });
});
