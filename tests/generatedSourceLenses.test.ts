import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GeneratedSourceCodeLensProvider } from '../src/generatedSourceLenses';
import { makeTextDocument, Uri, workspace } from './helpers/vscodeStub';
import type { PythonTypeStubEntry } from '../src/pythonTypeStubs';
import { buildPythonTypeStubContent, buildPythonTypeStubLineMap } from '../src/pythonTypeStubs';
import { buildEntityTypeStubContent, buildEntityTypeStubLineMap } from '../src/entityTypeStubs';
import type { EntityTypeStubEntry } from '../src/entityTypeStubs';
import { KBENGINE_SOURCE_REVEAL_COMMAND } from '../src/sourceRevealCommand';

// 生成源 CodeLens 提供者:目标文件名/工作区根/types.xml 注册表三重门各
// 自返回空;命中时按桩条目源行出「原始定义」镜,command 指向源揭示并带
// types.xml 选中范围。python 条目优先,entity 条目兜底。
describe('GeneratedSourceCodeLensProvider', () => {
  const roots: string[] = [];
  const originalFolders = workspace.workspaceFolders;
  const originalGetWorkspaceFolder = (workspace as { getWorkspaceFolder?: unknown }).getWorkspaceFolder;
  let root = '';

  const makeDoc = (fileName: string, text: string) => {
    const doc = makeTextDocument(text, { fileName, languageId: 'python' });
    return Object.assign(doc, { lineCount: text.split('\n').length });
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-lens-'));
    roots.push(root);
    fs.mkdirSync(path.join(root, 'scripts/entity_defs'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'scripts/entity_defs/types.xml'),
      ['<root>', '  <ITEM_ID>UINT16</ITEM_ID>', '</root>'].join('\n'),
      'utf8'
    );
    workspace.workspaceFolders = [{ uri: Uri.file(root), name: 'lens', index: 0 }];
    (workspace as { getWorkspaceFolder?: unknown }).getWorkspaceFolder =
      (uri: { path?: string; fsPath?: string }) =>
        String(uri.path ?? uri.fsPath ?? '').startsWith(root)
          ? { uri: Uri.file(root), name: 'lens', index: 0 }
          : undefined;
  });

  afterEach(() => {
    (workspace as { getWorkspaceFolder?: unknown }).getWorkspaceFolder = originalGetWorkspaceFolder;
    workspace.workspaceFolders = originalFolders;
    roots.splice(0).forEach(dir => fs.rmSync(dir, { recursive: true, force: true }));
  });

  const pythonEntries: PythonTypeStubEntry[] = [{
    kind: 'class',
    name: 'ITEM_ID',
    annotation: 'int',
    sourceLine: 4,
    sourceFile: 'types.xml',
    properties: []
  }];

  it('非目标文件名 → 空镜列表(不触工作区)', () => {
    const provider = new GeneratedSourceCodeLensProvider('stub_types.py', pythonEntries, []);
    expect(provider.provideCodeLenses(makeDoc(path.join(root, 'other.py'), 'x\n'))).toEqual([]);
  });

  it('文档不在任何工作区文件夹 → 空', () => {
    const provider = new GeneratedSourceCodeLensProvider('stub_types.py', pythonEntries, []);
    const outside = makeDoc('/tmp/definitely-outside/stub_types.py', 'x\n');
    expect(provider.provideCodeLenses(outside)).toEqual([]);
  });

  it('工作区无 types.xml 注册表 → 空', () => {
    fs.rmSync(path.join(root, 'scripts/entity_defs/types.xml'));
    const provider = new GeneratedSourceCodeLensProvider('stub_types.py', pythonEntries, []);
    expect(provider.provideCodeLenses(makeDoc(path.join(root, 'stub_types.py'), 'x\n'))).toEqual([]);
  });

  it('命中:条目源行出「原始定义」镜,command 带源揭示与选中范围', () => {
    // KR-AUD-78:出镜行来自渲染期记录的真实行映射,文档即真实生成内容
    const lineMap = buildPythonTypeStubLineMap(pythonEntries)!;
    const provider = new GeneratedSourceCodeLensProvider(
      'stub_types.py', pythonEntries, [], lineMap, null
    );
    const lenses = provider.provideCodeLenses(
      makeDoc(path.join(root, 'stub_types.py'), buildPythonTypeStubContent(pythonEntries)!)
    );
    expect(lenses).toHaveLength(1);
    const lens = lenses[0] as unknown as { range: { start: { line: number } }; command?: { title: string; command: string; arguments: unknown[] } };
    expect(lens.range.start.line).toBe(lineMap.entryLines.get('ITEM_ID'));
    expect(lens.command?.command).toBe(KBENGINE_SOURCE_REVEAL_COMMAND);
    expect(lens.command?.title).toContain('原始定义: ITEM_ID types.xml:4');
    const [uriArg, optionsArg] = lens.command?.arguments as [{ path: string }, { selection: { start: { line: number } } }];
    expect(uriArg.path.endsWith('types.xml')).toBe(true);
    expect(optionsArg.selection.start.line).toBe(3);
  });

  it('python 条目缺源行时回落 entity 条目兜底', () => {
    const noSource: PythonTypeStubEntry[] = [{
      kind: 'alias',
      name: 'NO_SOURCE',
      annotation: 'int',
      sourceLine: null
    }];
    const entityEntries: EntityTypeStubEntry[] = [{
      entity: 'Avatar',
      methods: [],
      properties: [{ name: 'profile', sourceLine: 24, customTypeLine: 30 }]
    }];
    const pythonLineMap = buildPythonTypeStubLineMap(noSource)!;
    const entityLineMap = buildEntityTypeStubLineMap(entityEntries);
    const provider = new GeneratedSourceCodeLensProvider(
      'stub_types.py', noSource, entityEntries, pythonLineMap, entityLineMap
    );
    const lenses = provider.provideCodeLenses(
      makeDoc(path.join(root, 'stub_types.py'), buildEntityTypeStubContent(entityEntries))
    );
    expect(lenses).toHaveLength(1);
    const lens = lenses[0] as { range?: { start: { line: number } }; command?: { title: string } };
    expect(lens.range?.start.line).toBe(entityLineMap.propertyLines.get('Avatar')!['profile']);
    expect(lens.command?.title).toContain('原始定义: Avatar types.xml:30');
  });

  // RUST-160:标量属性(无 types.xml 自定义类型)来源是 .def——镜目标须
  // 解析到实体注册表 defFile(旧行为恒跳 types.xml,把 .def 行号落错文件),
  // 缺注册表映射时不出镜(绝不造错误跳转)。
  it('def 来源镜跳实体注册表 defFile,缺映射不出镜', () => {
    const scalarEntries: EntityTypeStubEntry[] = [{
      entity: 'Avatar',
      methods: [],
      properties: [{ name: 'level', sourceLine: 24 }]
    }];
    const entityLineMap = buildEntityTypeStubLineMap(scalarEntries);
    const doc = () => makeDoc(path.join(root, 'stub_types.py'), buildEntityTypeStubContent(scalarEntries));
    const defFile = path.join(root, 'scripts/entity_defs/Avatar.def');
    const defFiles = new Map([['Avatar', defFile]]);

    const withMap = new GeneratedSourceCodeLensProvider(
      'stub_types.py', [], scalarEntries, null, entityLineMap, defFiles
    );
    const lenses = withMap.provideCodeLenses(doc()) as Array<{
      range?: { start: { line: number } };
      command?: { title: string; arguments: unknown[] };
    }>;
    expect(lenses).toHaveLength(1);
    expect(lenses[0].range?.start.line).toBe(entityLineMap.propertyLines.get('Avatar')!['level']);
    expect(lenses[0].command?.title).toContain('原始定义: Avatar .def:24');
    const [uriArg, optionsArg] = lenses[0].command!.arguments as [{ path: string }, { selection: { start: { line: number } } }];
    expect(uriArg.path.endsWith('Avatar.def')).toBe(true);
    expect(optionsArg.selection.start.line).toBe(23);

    const withoutMap = new GeneratedSourceCodeLensProvider(
      'stub_types.py', [], scalarEntries, null, entityLineMap
    );
    expect(withoutMap.provideCodeLenses(doc())).toEqual([]);
  });

  // DEF-RETURN-STUB wiring: method-face def lines get a lens titled entity.method,
  // selection = the .def method declaration line (1-based source -> 0-based reveal).
  it('方法面 def 行出「原始定义」镜并跳 .def 方法声明行', () => {
    const methodEntries: EntityTypeStubEntry[] = [{
      entity: 'Avatar',
      properties: [],
      methods: [
        { name: 'onKill', args: ['monsterId'], section: 'BaseMethods', exposed: false, sourceLine: 20, returnAnnotation: 'int' }
      ]
    }];
    const entityLineMap = buildEntityTypeStubLineMap(methodEntries);
    const defLine = entityLineMap.methodLines.get('Avatar')!['BaseMethods.onKill'];
    expect(defLine).toBeGreaterThan(0);
    const defFile = path.join(root, 'scripts/entity_defs/Avatar.def');
    const provider = new GeneratedSourceCodeLensProvider(
      'entity_types.pyi', [], methodEntries, null, entityLineMap,
      new Map([['Avatar', defFile]])
    );
    const lenses = provider.provideCodeLenses(
      makeDoc(path.join(root, 'entity_types.pyi'), buildEntityTypeStubContent(methodEntries))
    ) as Array<{
      range?: { start: { line: number } };
      command?: { title: string; arguments: unknown[] };
    }>;
    expect(lenses).toHaveLength(1);
    expect(lenses[0].range?.start.line).toBe(defLine);
    expect(lenses[0].command?.title).toContain('原始定义: Avatar.onKill .def:20');
    const [uriArg, optionsArg] = lenses[0].command!.arguments as [{ path: string }, { selection: { start: { line: number } } }];
    expect(uriArg.path.endsWith('Avatar.def')).toBe(true);
    expect(optionsArg.selection.start.line).toBe(19);
  });

  // C-22 交付①补:def 再生后计划刷新:旧计划指向重写前桩文件的旧行,
  // updateEntityPlan 换新条目/行映射并 fire 变更事件让已打开文档重询。
  it('updateEntityPlan:def 再生后刷新条目与行映射,并 fire 变更事件', () => {
    const v1: EntityTypeStubEntry[] = [{
      entity: 'Avatar',
      methods: [],
      properties: [{ name: 'profile', sourceLine: 24, customTypeLine: 30 }]
    }];
    const v2: EntityTypeStubEntry[] = [{
      entity: 'Avatar',
      methods: [],
      properties: [{ name: 'profile', sourceLine: 38, customTypeLine: 50 }]
    }];
    const lineMapV2 = buildEntityTypeStubLineMap(v2);
    const provider = new GeneratedSourceCodeLensProvider('stub_types.py', [], v1, null, null);
    const doc = makeDoc(
      path.join(root, 'stub_types.py'),
      buildEntityTypeStubContent(v2)
    );

    const before = provider.provideCodeLenses(doc) as Array<{ command?: { title: string } }>;
    // 空行映射(KR-AUD-78:缺映射不出镜)→ 更新前零镜
    expect(before).toEqual([]);

    let fired = 0;
    const subscription = provider.onDidChangeCodeLenses(() => { fired += 1; });
    provider.updateEntityPlan(v2, lineMapV2);
    expect(fired).toBe(1);

    const after = provider.provideCodeLenses(doc) as Array<{ command?: { title: string } }>;
    expect(after).toHaveLength(1);
    expect(after[0].command?.title).toContain('原始定义: Avatar types.xml:50');
    subscription.dispose();
    provider.dispose();
  });
});
