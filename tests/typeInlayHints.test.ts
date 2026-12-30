import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';

import { PythonTypeInlayHintsProvider } from '../src/typeInlayHints';
import { EntityMappingManager } from '../src/entityMapping';
import {
  InlayHint,
  InlayHintKind,
  Position,
  Range,
  Uri,
  configurationOverrides,
  makeTextDocument,
  workspace
} from './helpers/vscodeStub';
import type { MinimalTextDocument } from './helpers/vscodeStub';
import { patternGlob } from './helpers/findPattern';

// types.xml 数据类型 inlay hints(批154 用户令 todo:7):python 侧
// self.<属性> 访问处原位渲染 def 声明的 <Type> 取值。解析走属性 F12 同一
// 索引(假例注入),开关 kbengine.inlayHints.typeData 现读,视图口外不出。

interface HintLike {
  position: { line: number; character: number };
  label: unknown;
  kind?: unknown;
}

const doc = (text: string, fileName = '/tmp/ws/scripts/base/Hero.py'): MinimalTextDocument =>
  makeTextDocument(text, { fileName, languageId: 'python' });

const lineRange = (startLine: number, endLine: number): Range =>
  new Range(new Position(startLine, 0), new Position(endLine, 0));

describe('PythonTypeInlayHintsProvider(批154)', () => {
  const calls: Array<{ file: string; fullPath: string; rootSymbol: string }> = [];

  const managerOf = (byPath: Record<string, { typeName?: string } | null>) =>
    ({
      resolvePropertyDefinitionInfo: (file: string, fullPath: string, rootSymbol: string) => {
        calls.push({ file, fullPath, rootSymbol });
        const location = byPath[fullPath];
        if (location === null || location === undefined) {
          return Promise.resolve(null);
        }
        return Promise.resolve({
          defFile: '/tmp/ws/scripts/entity_defs/Hero.def',
          line: 3,
          typeName: location.typeName,
          domains: ['base'],
          persistent: false,
          identity: { symbolName: rootSymbol }
        });
      }
    }) as unknown as EntityMappingManager;

  it('resolved access renders an inline type hint at the root symbol tail', async () => {
    calls.length = 0;
    const provider = new PythonTypeInlayHintsProvider(managerOf({ hp: { typeName: 'UINT32' } }));
    const hints = (await provider.provideInlayHints(
      doc('def tick(self):\n    self.hp = 1\n') as never,
      lineRange(0, 5)
    )) as unknown as HintLike[];

    expect(hints).toHaveLength(1);
    expect(hints[0].position).toEqual({ line: 1, character: 11 });
    // 2026-10-29 用户定口径:解析到底(与 RPC 实参 inlay 同链)——UINT32→int
    expect(hints[0].label).toBe(': int');
    expect(hints[0].kind).toBe(InlayHintKind.Type);
    expect(hints[0]).toBeInstanceOf(InlayHint);
    expect(calls).toEqual([
      { file: '/tmp/ws/scripts/base/Hero.py', fullPath: 'hp', rootSymbol: 'hp' }
    ]);
  });

  it('resolves once per distinct path and renders one hint per access site', async () => {
    calls.length = 0;
    const provider = new PythonTypeInlayHintsProvider(managerOf({ hp: { typeName: 'UINT32' } }));
    const hints = (await provider.provideInlayHints(
      doc('def a(self):\n    self.hp = 1\n\ndef b(self):\n    self.hp = 2\n') as never,
      lineRange(0, 5)
    )) as unknown as HintLike[];

    expect(hints.map(hint => hint.position.line)).toEqual([1, 4]);
    expect(calls).toHaveLength(1);
  });

  it('LANG-NAR-1: def 未命中的用户自管属性出流敏感窄化注解(守卫后无 None)', async () => {
    calls.length = 0;
    const provider = new PythonTypeInlayHintsProvider(managerOf({}));
    // 守卫 if self.hp is None: self.hp = 1 之后,self.hp 收窄为 int(无 None)。
    // 守卫行流为空不出;赋值行流显 RHS 类型 int(写点与 def inlay 同口径);
    // 收窄后的裸读行同样出 `: int`。
    const hints = (await provider.provideInlayHints(
      doc(
        'class Avatar:\n    def tick(self):\n        if self.hp is None:\n            self.hp = 1\n        self.hp\n'
      ) as never,
      lineRange(0, 5)
    )) as unknown as HintLike[];

    expect(hints.map(hint => hint.position.line)).toEqual([3, 4]);
    expect(hints.map(hint => hint.label)).toEqual([': int', ': int']);
    expect(hints[0].kind).toBe(InlayHintKind.Type);
    // def 解析只问一次(按路径缓存);流窄化注解按访问行现算不进缓存
    expect(calls).toHaveLength(1);
  });

  it('LANG-NAR-1: 同属性多行访问各行按流窄化独立出注(不进路径缓存)', async () => {
    calls.length = 0;
    const provider = new PythonTypeInlayHintsProvider(managerOf({}));
    // 首个访问行在守卫前(基线无证据,不出),守卫后两行收窄为 int:
    // 若按路径缓存会错把首行空结果发给守卫后各行,此处断言各行独立出注。
    const hints = (await provider.provideInlayHints(
      doc(
        'class Avatar:\n    def tick(self):\n        self.hp\n        if self.hp is None:\n            self.hp = 1\n        self.hp\n'
      ) as never,
      lineRange(0, 6)
    )) as unknown as HintLike[];

    expect(hints.map(hint => hint.position.line)).toEqual([4, 5]);
    expect(hints.map(hint => hint.label)).toEqual([': int', ': int']);
  });

  it('TYP-DICTGET 真机接线(2026-11-27): def 属性 dict.get() 赋值按注入面出值型 inlay', async () => {
    calls.length = 0;
    // 注入面 stub(与 hover 同源语义):TRACK_DICT(FIXED_DICT)→ 值并 FUNNEL
    const provider = new PythonTypeInlayHintsProvider(
      managerOf({ funnel_map: { typeName: 'FUNNEL' } }),
      undefined,
      undefined,
      (containerAnnotation) => (containerAnnotation === 'FUNNEL' ? 'FUNNEL' : null),
      (raw) => ({ annotation: raw, reason: null })
    );
    const document = doc(
      [
        'class Hero:',
        '    def pick(self):',
        '        item = self.funnel_map.get(1001)',
        '        return item'
      ].join('\n')
    );
    const hints = await provider.provideInlayHints(document, lineRange(0, 3), { isCancellationRequested: false });
    const texts = hints.map(h => (h.label as string));
    expect(texts.some(t => t.includes('FUNNEL'))).toBe(true);
  });

  it('TYP-ENTGET 真机接线: entities.get(createEntity(...).id) 赋值出实体类 inlay', async () => {
    calls.length = 0;
    // injected stub: def property targetId(uint64) — provenance must win over it (honest face)
    const provider = new PythonTypeInlayHintsProvider(
      managerOf({ monsterId: { typeName: 'UINT64' } }),
      undefined,
      undefined,
      () => null,
      (raw) => ({ annotation: raw, reason: null })
    );
    const document = doc(
      [
        'class Hero:',
        '    def find(self):',
        '        mid = KBEngine.createEntity("Monster", 1).id',
        '        target = KBEngine.entities.get(mid)',
        '        return target'
      ].join('\n')
    );
    const hints = await provider.provideInlayHints(document, lineRange(0, 4), { isCancellationRequested: false });
    const texts = hints.map(h => (h.label as string));
    // create-site `.id` yields EntityId[T]; lookup site yields `T | None` (get may miss)
    expect(texts.some(t => t.includes('EntityId[Monster]'))).toBe(true);
    expect(texts.some(t => t.includes('Monster | None'))).toBe(true);
  });

  it('skips accesses outside the requested viewport range', async () => {
    calls.length = 0;
    const provider = new PythonTypeInlayHintsProvider(managerOf({ hp: { typeName: 'UINT32' } }));
    const hints = (await provider.provideInlayHints(
      doc('def a(self):\n    self.hp = 1\n\ndef b(self):\n    self.hp = 2\n') as never,
      lineRange(3, 5)
    )) as unknown as HintLike[];

    expect(hints.map(hint => hint.position.line)).toEqual([4]);
    expect(calls).toHaveLength(1);
  });

  it('解析到底口径:VECTOR3→KBEngine.Vector3;PYTHON/未知类型落 Any 按「能推才显」闸不出(2026-10-29)', async () => {
    calls.length = 0;
    const provider = new PythonTypeInlayHintsProvider(
      managerOf({
        direction: { typeName: 'VECTOR3' },
        payload: { typeName: 'PYTHON' },
        ghost: { typeName: 'NOT_A_TYPE' }
      })
    );
    const hints = (await provider.provideInlayHints(
      doc('def a(self):\n    self.direction = 1\n    self.payload = 2\n    self.ghost = 3\n') as never,
      lineRange(0, 5)
    )) as unknown as HintLike[];

    // PYTHON=任意可 pickle 对象(datatype.cpp PythonType),最终型 Any 无信息量;
    // 未知类型同落 Any——两者都不渲染(与 RPC 实参 inlay 的 Any 闸同口径)
    expect(hints.map(hint => hint.label)).toEqual([': Vector3']);
  });

  it('renders nothing for unresolved accesses and for declarations without a Type', async () => {
    calls.length = 0;
    const provider = new PythonTypeInlayHintsProvider(
      managerOf({ bag: null, items: {}, plain: { typeName: undefined } })
    );
    const hints = (await provider.provideInlayHints(
      doc('def a(self):\n    self.bag.count = 1\n    self.items = 2\n    self.plain = 3\n') as never,
      lineRange(0, 5)
    )) as unknown as HintLike[];

    expect(hints).toEqual([]);
    // 三条访问都问过索引(bag/items/plain 各一,组件槽子键 bag.count 算一条)
    expect(calls.map(call => call.fullPath)).toEqual(['bag.count', 'items', 'plain']);
  });

  it('inlayHints.typeData off renders nothing (switch read per call)', async () => {
    const provider = new PythonTypeInlayHintsProvider(managerOf({ hp: { typeName: 'UINT32' } }));
    const document = doc('def tick(self):\n    self.hp = 1\n');

    // 正对照:默认开启时出 hint
    expect(await provider.provideInlayHints(document as never, lineRange(0, 5))).toHaveLength(1);

    configurationOverrides.set('kbengine', { 'inlayHints.typeData': false });
    try {
      expect(await provider.provideInlayHints(document as never, lineRange(0, 5))).toEqual([]);
    } finally {
      configurationOverrides.delete('kbengine');
    }
  });
});

// RPC 调用点形参 inlay(用户令 2026-10-21 第 3 问;2026-10-29 用户定形态
// 只显类型):self.base/cell/client.X(...) 每实参后插 `: <类型>`(不带
// argN——.def <Arg> 无形参名,合成名是噪音;名字留给签名帮助/存根面),
// 只做 def 已声明的(不做任何推导):解析走
// resolveMethodDefinition 第三参段闸(段不符/解析不出 → null,不给),类型走
// resolveEntityAnnotationType 同一解析链(内建 UINT8→int 等,与声明面
// formatDefMethodSignature 同源),形参名 argN 与存根生成器同口径。
// manager 用真实 EntityMappingManager + 临时目录真 .def(pythonReceiverSection
// 同款装配)。
describe('RPC 调用点形参 inlay(真实索引装配)', () => {
  const originalFolders = workspace.workspaceFolders;
  const originalFindFiles = workspace.findFiles;
  const managers: EntityMappingManager[] = [];
  const roots: string[] = [];

  // reborn 声明两个 <Arg>;purge 无 <Arg>;oops 的 <Arg> 类型不可解析;heal
  // 只在 BaseMethods 段
  const setupWorkspace = (): string => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-rpc-inlay-'));
    roots.push(root);
    const put = (relative: string, content: string): string => {
      const file = path.join(root, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content, 'utf8');
      return file;
    };
    const defFile = put('scripts/entity_defs/Avatar.def', [
      '<root>',
      '  <Properties>',
      '    <serverID><Type>SERVER_ID</Type></serverID>',
      '    <direction><Type>VECTOR3</Type></direction>',
      '    <payload><Type>PYTHON</Type></payload>',
      // FIXED_DICT 子成员面(2026-10-30 用户令):.def 只声明属性引用,
      // 字段在 types.xml 类型条目下;bonus 带 values 字段测「字段名优先」
      '    <reward><Type>REWARD_DICT</Type></reward>',
      '    <bonus><Type>BONUS_DICT</Type></bonus>',
      '  </Properties>',
      '  <CellMethods>',
      '    <reborn>',
      '      <Arg>UINT8</Arg>',
      '      <Arg>UINT16</Arg>',
      '    </reborn>',
      '    <purge/>',
      '    <oops>',
      '      <Arg>NOT_A_REAL_TYPE</Arg>',
      '    </oops>',
      '  </CellMethods>',
      '  <BaseMethods>',
      '    <heal>',
      '      <Arg>INT32</Arg>',
      '    </heal>',
      '  </BaseMethods>',
      '</root>'
    ].join('\n'));
    const basePy = put('scripts/base/Avatar.py', 'class Avatar(kbe.KBEntity):\n    pass\n');
    put('scripts/cell/Avatar.py', 'class Avatar(kbe.KBEntity):\n    pass\n');
    // SERVER_ID:types.xml 别名 → UINT16(2026-10-29 用户口径:属性 inlay 解析到底);
    // REWARD_DICT/BONUS_DICT:FIXED_DICT 结构条目(引擎形态「条目名 FIXED_DICT
    // + <Properties> 子键」,def-pyi-stubs.md §1.4 同构)
    put('scripts/entity_defs/types.xml', [
      '<root>',
      '  <SERVER_ID> UINT16 </SERVER_ID>',
      '  <REWARD_DICT> FIXED_DICT',
      '    <Properties>',
      '      <gold><Type>UINT32</Type></gold>',
      '      <name><Type>STRING</Type></name>',
      '    </Properties>',
      '  </REWARD_DICT>',
      '  <BONUS_DICT> FIXED_DICT',
      '    <Properties>',
      '      <values><Type>UINT16</Type></values>',
      '    </Properties>',
      '  </BONUS_DICT>',
      '</root>'
    ].join('\n'));
    workspace.workspaceFolders = [{ uri: Uri.file(root), name: 'rpc-inlay', index: 0 }];
    workspace.findFiles = async (raw?: unknown) => {
      const glob = patternGlob(raw);
      return glob.endsWith('.def') || glob.endsWith(`/${path.basename(defFile)}`) ? [Uri.file(defFile)] : [];
    };
    return basePy;
  };

  const makeManager = (): EntityMappingManager => {
    const manager = new EntityMappingManager({ subscriptions: [] });
    managers.push(manager);
    return manager;
  };

  afterEach(() => {
  delete (globalThis as { __dictgetRoot?: string | null }).__dictgetRoot;
    managers.splice(0).forEach(manager => manager.dispose());
    roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true }));
    workspace.workspaceFolders = originalFolders;
    workspace.findFiles = originalFindFiles;
  });

  const rpcHintsOf = async (
    provider: PythonTypeInlayHintsProvider,
    text: string,
    fileName: string,
    range = lineRange(0, 99)
  ): Promise<HintLike[]> =>
    (await provider.provideInlayHints(
      makeTextDocument(text, { fileName, languageId: 'python' }) as never,
      range
    )) as unknown as HintLike[];

  it('正例:self.cell.reborn(37) → 实参后 `: int`(kind=Parameter,不带 argN)', async () => {
    const basePy = setupWorkspace();
    const provider = new PythonTypeInlayHintsProvider(makeManager());
    const line = '        self.cell.reborn(37)';
    const text = `class Avatar(kbe.KBEntity):\n    def tick(self):\n${line}\n`;
    const hints = await rpcHintsOf(provider, text, basePy);
    expect(hints).toHaveLength(1);
    expect(hints[0].position).toEqual({ line: 2, character: line.indexOf('37') + 2 });
    // 类型与声明面签名 formatter 同源:UINT8 内建直查 → int(不显原词)
    expect(hints[0].label).toBe(': int');
    expect(hints[0].kind).toBe(InlayHintKind.Parameter);
    // 真身断言经 makeTextDocument 文档走 stub 类
    const raw = await provider.provideInlayHints(
      makeTextDocument(text, { fileName: basePy, languageId: 'python' }) as never,
      lineRange(0, 99)
    );
    expect(raw?.[0]).toBeInstanceOf(InlayHint);
  });

  it('正例:self.cell.reborn(1, 2) 双实参逐位出 `: int`', async () => {
    const basePy = setupWorkspace();
    const provider = new PythonTypeInlayHintsProvider(makeManager());
    const line = '        self.cell.reborn(1, 2)';
    const text = `class Avatar(kbe.KBEntity):\n    def tick(self):\n${line}\n`;
    const hints = await rpcHintsOf(provider, text, basePy);
    expect(hints.map(hint => hint.label)).toEqual([': int', ': int']);
    expect(hints[0].position).toEqual({ line: 2, character: line.indexOf('1') + 1 });
    expect(hints[1].position).toEqual({ line: 2, character: line.indexOf('2') + 1 });
  });

  it('数量错位按位置对齐:声明两参实参一个 → 只出首参类型', async () => {
    const basePy = setupWorkspace();
    const provider = new PythonTypeInlayHintsProvider(makeManager());
    const line = '        self.cell.reborn(7)';
    const text = `class Avatar(kbe.KBEntity):\n    def tick(self):\n${line}\n`;
    const hints = await rpcHintsOf(provider, text, basePy);
    expect(hints).toHaveLength(1);
    expect(hints[0].label).toBe(': int');
    expect(hints[0].position).toEqual({ line: 2, character: line.indexOf('7') + 1 });
  });

  it('rpc:declaredArgs 含空白条目 → 该位不出(空声明位跳过)', async () => {
    // getScalarChildValues 的 filter(Boolean) 使真实 def 永不产出空条目,
    // 故经 resolveMethodDefinition 注入空串条目直击「声明空位」守卫臂
    const malformed = {
      resolveMethodDefinition: () => Promise.resolve({ declaredArgs: [''] }),
      resolvePropertyDefinitionInfo: () => Promise.resolve(null)
    } as unknown as EntityMappingManager;
    const provider = new PythonTypeInlayHintsProvider(malformed);
    const text = 'class Avatar(kbe.KBEntity):\n    def tick(self):\n        self.cell.blankArg(5)\n';
    const hints = await rpcHintsOf(provider, text, '/tmp/ws/scripts/cell/Avatar.py');
    expect(hints).toEqual([]);
  });

  it('属性面解析到底:SERVER_ID(types.xml 别名)→int,PYTHON→Any 不出(2026-10-29 用户定口径)', async () => {
    const basePy = setupWorkspace();
    const provider = new PythonTypeInlayHintsProvider(makeManager());
    const text = [
      'class Avatar(kbe.KBEntity):',
      '    def tick(self):',
      '        self.serverID = 1',
      '        self.payload = 2',
      ''
    ].join('\n');
    const hints = await rpcHintsOf(provider, text, basePy);
    // 别名经注册表解析到底层内建 UINT16→int(与 RPC 实参 inlay 同一链);
    // PYTHON 最终型 Any(任意可 pickle 对象)按「能推才显」闸不出
    expect(hints.map(hint => hint.label)).toEqual([': int']);
  });

  it('段不符/def 未声明/类型解析不出 → 一律不给提示', async () => {
    const basePy = setupWorkspace();
    const provider = new PythonTypeInlayHintsProvider(makeManager());
    const text = [
      'class Avatar(kbe.KBEntity):',
      '    def tick(self):',
      '        self.base.reborn(1)', // 段不符:reborn 只在 CellMethods
      '        self.cell.purge()', // def 无 <Arg> 声明 → 不硬造
      "        self.cell.oops('x')", // <Arg> 类型解析落 Any → 该位不出
      ''
    ].join('\n');
    expect(await rpcHintsOf(provider, text, basePy)).toEqual([]);
  });

  it('跨行调用(同行括号不闭合)→ 不给提示', async () => {
    const basePy = setupWorkspace();
    const provider = new PythonTypeInlayHintsProvider(makeManager());
    const text = [
      'class Avatar(kbe.KBEntity):',
      '    def tick(self):',
      '        self.cell.reborn(',
      '            1, 2)',
      ''
    ].join('\n');
    expect(await rpcHintsOf(provider, text, basePy)).toEqual([]);
  });

  it('开关:inlayHints.typeData=false → 不给(默认开正对照)', async () => {
    const basePy = setupWorkspace();
    const provider = new PythonTypeInlayHintsProvider(makeManager());
    const text = 'class Avatar(kbe.KBEntity):\n    def tick(self):\n        self.cell.reborn(1)\n';

    // 正对照:默认开启出提示
    expect(await rpcHintsOf(provider, text, basePy)).toHaveLength(1);

    configurationOverrides.set('kbengine', { 'inlayHints.typeData': false });
    try {
      expect(await rpcHintsOf(provider, text, basePy)).toEqual([]);
    } finally {
      configurationOverrides.delete('kbengine');
    }
  });

  // FIXED_DICT 子成员面(2026-10-30 用户令):属性类型是 FIXED_DICT 时,
  // self.<属性>.<字段> 读字段注解,self.<属性>.items()/keys()/values()/get()
  // 出字典视图方法注解,位置贴完整路径后;字段名优先于字典方法。
  it('FIXED_DICT 子成员:字段读 → 字段注解,位置贴完整路径后', async () => {
    const basePy = setupWorkspace();
    const provider = new PythonTypeInlayHintsProvider(makeManager());
    const line = '        self.reward.gold = 1';
    const text = `class Avatar(kbe.KBEntity):\n    def tick(self):\n${line}\n`;
    const hints = await rpcHintsOf(provider, text, basePy);
    expect(hints).toHaveLength(1);
    // 根段命中标在根段后(旧口径)会错位到 reward 后;子成员必须标 gold 后
    expect(hints[0].position).toEqual({
      line: 2,
      character: line.indexOf('reward') + 'reward.gold'.length
    });
    expect(hints[0].label).toBe(': int');
  });

  it('FIXED_DICT 子成员:items() → ItemsView[str, int | str](值并集)', async () => {
    const basePy = setupWorkspace();
    const provider = new PythonTypeInlayHintsProvider(makeManager());
    const line = '        self.reward.items()';
    const text = `class Avatar(kbe.KBEntity):\n    def tick(self):\n${line}\n`;
    const hints = await rpcHintsOf(provider, text, basePy);
    expect(hints).toHaveLength(1);
    // 位置贴 items 后(方法名后,不占括号位)
    expect(hints[0].position).toEqual({
      line: 2,
      character: line.indexOf('reward') + 'reward.items'.length
    });
    expect(hints[0].label).toBe(': ItemsView[str, int | str]');
  });

  it('FIXED_DICT 子成员:keys() → KeysView[str],values() → ValuesView[int | str]', async () => {
    const basePy = setupWorkspace();
    const provider = new PythonTypeInlayHintsProvider(makeManager());
    const text = [
      'class Avatar(kbe.KBEntity):',
      '    def tick(self):',
      '        self.reward.keys()',
      '        self.reward.values()',
      ''
    ].join('\n');
    const hints = await rpcHintsOf(provider, text, basePy);
    expect(hints.map(hint => hint.label)).toEqual([
      ': KeysView[str]',
      ': ValuesView[int | str]'
    ]);
    expect(hints.map(hint => hint.position.line)).toEqual([2, 3]);
  });

  it('FIXED_DICT 子成员:get() → 值并集 | None', async () => {
    const basePy = setupWorkspace();
    const provider = new PythonTypeInlayHintsProvider(makeManager());
    const line = '        self.reward.get(1)';
    const text = `class Avatar(kbe.KBEntity):\n    def tick(self):\n${line}\n`;
    const hints = await rpcHintsOf(provider, text, basePy);
    expect(hints[0].label).toBe(': int | str | None');
  });

  it('FIXED_DICT 子成员:字段名优先(无括号 values 字段读,不出 ValuesView)', async () => {
    const basePy = setupWorkspace();
    const provider = new PythonTypeInlayHintsProvider(makeManager());
    const line = '        self.bonus.values = 1';
    const text = `class Avatar(kbe.KBEntity):\n    def tick(self):\n${line}\n`;
    const hints = await rpcHintsOf(provider, text, basePy);
    // bonus 是 BONUS_DICT(字段 values:UINT16):values 字段读 → int,不是
    // 字典方法 ValuesView[..](TypedDict 运行时字段遮蔽 dict 方法同口径)
    expect(hints).toHaveLength(1);
    expect(hints[0].position).toEqual({
      line: 2,
      character: line.indexOf('bonus') + 'bonus.values'.length
    });
    expect(hints[0].label).toBe(': int');
  });

  it('FIXED_DICT 子成员:未知成员(非字段/非方法)落回根注解', async () => {
    const basePy = setupWorkspace();
    const provider = new PythonTypeInlayHintsProvider(makeManager());
    const line = '        self.reward.unknown = 1';
    const text = `class Avatar(kbe.KBEntity):\n    def tick(self):\n${line}\n`;
    const hints = await rpcHintsOf(provider, text, basePy);
    // 未命中子成员不硬造:落回根段注解(REWARD_DICT → 存根类名),位置回根段后
    expect(hints).toHaveLength(1);
    expect(hints[0].label).toBe(': REWARD_DICT');
    expect(hints[0].position).toEqual({
      line: 2,
      character: line.indexOf('reward') + 'reward'.length
    });
  });

  it('rpc:可视区外的调用行跳过;实参空白位跳过(该位不出)', async () => {
    const basePy = setupWorkspace();
    const provider = new PythonTypeInlayHintsProvider(makeManager());
    const text = 'class Avatar(kbe.KBEntity):\n    def tick(self):\n        self.cell.reborn(37)\n';
    // 可视区从行 5 起(调用在行 2)→ 可视区外整行跳过
    const outside = await rpcHintsOf(provider, text, basePy, lineRange(5, 99));
    expect(outside).toEqual([]);
    // 实参带尾随空白(`37, ` 第二实参空文本)→ 该位不出,首实参照常
    const withBlank = 'class Avatar(kbe.KBEntity):\n    def tick(self):\n        self.cell.reborn(37, )\n';
    const hints = await rpcHintsOf(provider, withBlank, basePy);
    expect(hints).toHaveLength(1);
    expect(hints[0].label).toBe(': int');
  });

  it('rpc:resolveMethodDefinition 抛错 → 视为解析不出,不给提示不炸', async () => {
    const throwing = {
      resolveMethodDefinition: () => Promise.reject(new Error('index gone')),
      resolvePropertyDefinitionInfo: () => Promise.resolve(null)
    } as unknown as EntityMappingManager;
    const provider = new PythonTypeInlayHintsProvider(throwing);
    const text = 'class Avatar(kbe.KBEntity):\n    def tick(self):\n        self.cell.reborn(37)\n';
    const hints = await rpcHintsOf(provider, text, '/tmp/ws/scripts/cell/Avatar.py');
    expect(hints).toEqual([]);
  });
});

describe('数据字典键 inlay 早退面(GLOBDATA-002 覆盖)', () => {
  const stubIndex = { ensureStarted: async () => undefined } as never;

  it('未注入 dataDictIndex → 数据字典段直接跳过(其余照常)', async () => {
    configurationOverrides.delete('kbengine');
    configurationOverrides.delete('kbengine.python');
    const provider = new PythonTypeInlayHintsProvider(({
      resolvePropertyDefinitionInfo: () => Promise.resolve(null),
      resolveMethodDefinition: () => Promise.resolve(null)
    } as unknown) as EntityMappingManager);
    const document = makeTextDocument(
      'import KBEngine\nKBEngine.globalData["k"] = 1\n',
      { fileName: '/tmp/ws/scripts/base/A.py', languageId: 'python' }
    );
    expect(await provider.provideInlayHints(document as never, lineRange(0, 1))).toEqual([]);
  });

  it('enableDataDictIndex=false → 数据字典段早退', async () => {
    const provider = new PythonTypeInlayHintsProvider(({
      resolvePropertyDefinitionInfo: () => Promise.resolve(null),
      resolveMethodDefinition: () => Promise.resolve(null)
    } as unknown) as EntityMappingManager, stubIndex);
    const document = makeTextDocument(
      'import KBEngine\nKBEngine.globalData["k"] = 1\n',
      { fileName: '/tmp/ws/scripts/base/A.py', languageId: 'python' }
    );
    configurationOverrides.set('kbengine.python', { enableDataDictIndex: false });
    try {
      expect(await provider.provideInlayHints(document as never, lineRange(0, 1))).toEqual([]);
    } finally {
      configurationOverrides.delete('kbengine.python');
    }
  });

  it('无 kbe 别名文档 → 数据字典段早退(零扫描成本)', async () => {
    const provider = new PythonTypeInlayHintsProvider(({
      resolvePropertyDefinitionInfo: () => Promise.resolve(null),
      resolveMethodDefinition: () => Promise.resolve(null)
    } as unknown) as EntityMappingManager, stubIndex);
    const document = makeTextDocument(
      'x = KBEngineOther.globalData.get("k")\n',
      { fileName: '/tmp/ws/scripts/base/A.py', languageId: 'python' }
    );
    configurationOverrides.delete('kbengine');
    configurationOverrides.delete('kbengine.python');
    try {
      expect(await provider.provideInlayHints(document as never, lineRange(0, 0))).toEqual([]);
    } finally {
      configurationOverrides.delete('kbengine.python');
    }
  });

  it('数据字典写点出类型、注释内访问跳过、读点合并同键写点类型', async () => {
    const queryIndex = {
      ensureStarted: async () => undefined,
      // 混入一个读点 site:读点聚合只认写点,读点条目被跳过(不并集进类型)
      query: () => [
        { kind: 'write', valueText: '"v"', keySignature: 'w' },
        { kind: 'read', valueText: '"other"', keySignature: 'w' }
      ]
    } as never;
    const provider = new PythonTypeInlayHintsProvider(({
      resolvePropertyDefinitionInfo: () => Promise.resolve(null),
      resolveMethodDefinition: () => Promise.resolve(null)
    } as unknown) as EntityMappingManager, queryIndex);
    const document = makeTextDocument(
      'import KBEngine\nKBEngine.globalData["w"] = 1\n# KBEngine.globalData["c"] = 2\nx = KBEngine.globalData.get("w")\n',
      { fileName: '/tmp/ws/scripts/base/A.py', languageId: 'python' }
    );
    configurationOverrides.delete('kbengine');
    configurationOverrides.delete('kbengine.python');
    try {
      const hints = (await provider.provideInlayHints(
        document as never,
        lineRange(0, 4)
      )) as unknown as Array<{ label: unknown; position: unknown }>;
      // 写点 `: int` + 读点 `: str`;注释内访问不出提示
      expect(hints).toHaveLength(2);
    } finally {
      configurationOverrides.delete('kbengine.python');
    }
  });
});

/* ---------------- KR-AUD-60: CancellationToken 消费 ---------------- */

describe('KR-AUD-60: provideInlayHints 消费 CancellationToken', () => {
  it('入口已取消 → 立即空集,不做任何解析', async () => {
    const resolveCalls: string[] = [];
    const manager = {
      resolvePropertyDefinitionInfo: async (...args: unknown[]) => {
        resolveCalls.push(String(args[1]));
        return { typeName: 'UINT32' };
      }
    } as unknown as EntityMappingManager;
    const provider = new PythonTypeInlayHintsProvider(manager);
    const text = 'class Hero:\n    def a(self):\n        self.hp = 1\n        x = self.hp\n';
    const cancelled = { isCancellationRequested: true };
    const hints = await provider.provideInlayHints(
      doc(text) as never,
      lineRange(0, 3),
      cancelled as never
    );
    expect(hints).toEqual([]);
    expect(resolveCalls).toHaveLength(0);
  });

  it('循环中取消 → 截断返回,不再解析后续访问', async () => {
    let resolveCount = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
    const manager = {
      resolvePropertyDefinitionInfo: async () => {
        resolveCount += 1;
        if (resolveCount === 1) {
          await firstGate;
        }
        return { typeName: 'UINT32' };
      }
    } as unknown as EntityMappingManager;
    const provider = new PythonTypeInlayHintsProvider(manager);
    // 两个独立访问行;首个解析悬在 gate 上时取消,第二个访问不得再解析
    const text = 'class Hero:\n    def a(self):\n        x = self.hp\n        y = self.mp\n';
    const token = { isCancellationRequested: false };
    const hintsPromise = provider.provideInlayHints(
      doc(text) as never,
      lineRange(0, 3),
      token as never
    );
    // 首个解析进入 gate(在途挂起)后再置取消
    await new Promise(resolve => setTimeout(resolve, 20));
    token.isCancellationRequested = true;
    releaseFirst();
    const hints = await hintsPromise;
    expect(resolveCount).toBe(1);
    expect(hints).toHaveLength(1);
  });
});

it('skips dictionary analysis outside the requested range and still accepts spaced get calls', async () => {
  let scans = 0;
  const store = { syncDocument() { scans++; return undefined; } };
  const provider = new PythonTypeInlayHintsProvider(undefined as never, undefined, store as never);
  const document = doc('x = 1\ny = config.get  ("key")\nz = config["key"]');
  const view = (n: number) => provider.provideInlayHints(document as never, new Range(n, 0, n, 22) as never);
  await view(0);
  expect(scans).toBe(0);
  await view(1);
  await view(2);
  expect(scans).toBe(2);
});
