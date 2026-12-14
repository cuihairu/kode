// CREATE-SITE-001 验收(用户令 2026-12-10「KBEngine.createEntity("Swim",...) 第一个
// 参数虽然是字符串,但应该对应到 class Swim(KBEngine.Entity),实现跳转和 codelens 提示」):
// ①发现面=entityType 参数家族 9 API(7 创建 + deleteEntityByDBID/lookUpEntityByDBID)的 entityType 字面量提取(跨行/entityType= 关键字形参);
// ②词法掩码=字符串/注释里的假调用不认、非字面量(变量/f-string)不猜;
// ③落点解析=注册实体出全部落点(.def 与实体脚本 class 并列,批160 用户令「还要
//   跳转到对应的 class 类」)、resolveEntityCreateTarget 保持 def 优先单落点、未注册如实 null/[];
// ④CodeLens 面=命中带 command、未注册仅标题不带 command(不假跳)、开关关闭不出镜。
import { afterEach, beforeAll, afterAll, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  entityCreateCallAtPosition,
  entityTypesOfSites,
  findEntityCreateCallSites,
  formatEntityCreateLensTitle,
  formatEntityCreateMissTitle,
  resolveEntityCreateTarget,
  resolveEntityCreateTargets,
  ENTITY_TYPE_ARG_APIS
} from '../src/backend/entityCreateCallSites';
import { EntityCreateCodeLensProvider } from '../src/languageProviders';
import { makeTextDocument, Uri } from './fake-vscode/core';
import { workspace, configurationOverrides } from './fake-vscode/workspaceState';

afterEach(() => {
  configurationOverrides.clear();
  workspace.textDocuments = [];
  workspace.workspaceFolders = [];
});

describe('findEntityCreateCallSites(创建族调用点发现)', () => {
  it('extracts the entityType literal for every creation API', () => {
    const source = [
      'def spawn(self):',
      '    a = KBEngine.createEntity("Swim", self.spaceID, position, self.direction, props)',
      '    b = KBEngine.createEntityLocally("Avatar", position, direction)',
      '    c = KBEngine.createEntityAnywhere("Monster", position)',
      '    d = KBEngine.createEntityRemotely("Golem", position)',
      '    e = KBEngine.createEntityFromDBID("Swim", dbid)',
      '    f = KBEngine.createEntityAnywhereFromDBID("Swim", dbid)',
      '    g = KBEngine.createEntityRemotelyFromDBID("Swim", dbid)',
      '    h = KBEngine.deleteEntityByDBID("Swim", dbid)',
      '    i = KBEngine.lookUpEntityByDBID("Swim", dbid)'
    ].join('\n');
    const sites = findEntityCreateCallSites(source);
    expect(sites).toHaveLength(9);
    expect(sites.map(site => site.api)).toEqual([...ENTITY_TYPE_ARG_APIS]);
    expect(sites.map(site => site.entityType)).toEqual([
      'Swim', 'Avatar', 'Monster', 'Golem', 'Swim', 'Swim', 'Swim', 'Swim', 'Swim'
    ]);
    // literal position points at the opening quote of "Swim"
    const first = sites[0];
    expect(first.line).toBe(1);
    expect(source.split('\n')[1].slice(first.character, first.character + first.length))
      .toBe('"Swim"');
  });

  it('supports multi-line calls and the entityType= keyword form', () => {
    const source = [
      'x = KBEngine.createEntity(',
      '    "Swim",',
      '    self.spaceID',
      ')',
      'y = KBEngine.createEntityAnywhere(',
      '    entityType="Golem",',
      '    position=position',
      ')'
    ].join('\n');
    const sites = findEntityCreateCallSites(source);
    expect(sites.map(site => ({ line: site.line, entityType: site.entityType }))).toEqual([
      { line: 1, entityType: 'Swim' },
      { line: 5, entityType: 'Golem' }
    ]);
  });

  it('never claims calls inside strings or comments', () => {
    const source = [
      'doc = """',
      'KBEngine.createEntity("InDoc", None)',
      '"""',
      '# KBEngine.createEntity("InComment", None)',
      'real = KBEngine.createEntity("Swim", None)'
    ].join('\n');
    const sites = findEntityCreateCallSites(source);
    expect(sites.map(site => site.entityType)).toEqual(['Swim']);
  });

  it('refuses non-literal and non-identifier entity names', () => {
    const source = [
      'a = KBEngine.createEntity(name, None)',
      'b = KBEngine.createEntity(f"{prefix}Hero", None)',
      'c = KBEngine.createEntity("has space", None)',
      'd = KBEngine.createEntity("", None)',
      'e = KBEngine.createEntity("Swim", None)'
    ].join('\n');
    const sites = findEntityCreateCallSites(source);
    expect(sites.map(site => site.entityType)).toEqual(['Swim']);
    expect(entityTypesOfSites(sites)).toEqual(['Swim']);
  });

  it('entityCreateCallAtPosition owns the literal span only', () => {
    const source = 'a = KBEngine.createEntity("Swim", None)';
    const sites = findEntityCreateCallSites(source);
    const site = sites[0];
    expect(entityCreateCallAtPosition(sites, site.line, site.character + 1)?.entityType).toBe('Swim');
    // closing quote still belongs to the literal
    expect(entityCreateCallAtPosition(sites, site.line, site.character + site.length - 1)?.entityType).toBe('Swim');
    // outside the literal
    expect(entityCreateCallAtPosition(sites, site.line, 0)).toBeNull();
    expect(entityCreateCallAtPosition(sites, site.line + 1, site.character)).toBeNull();
  });
});

// ── 落点解析:临时 workspace 真实文件树(def 优先 / 脚本 class 行 / 未注册 null) ──
let root = '';
const p = (...segments: string[]) => path.join(root, ...segments);

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-entitycreate-'));
  const write = (relative: string, content: string) => {
    const target = p(...relative.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf8');
  };
  write('scripts/entities.xml', [
    '<root>',
    '  <Swim hasBase="true"/>',
    '  <Golem hasBase="true"/>',
    '  <Snail hasBase="true"/>',
    '</root>'
  ].join('\n'));
  write('scripts/entity_defs/Swim.def', '<root>\n  <Properties>\n  </Properties>\n</root>\n');
  write('scripts/entity_defs/Snail.def', '<root>\n  <Properties>\n  </Properties>\n</root>\n');
  write('scripts/base/Golem.py', [
    'from KBEngine import *',
    '',
    'class Golem(Entity):',
    '    def __init__(self):',
    '        pass'
  ].join('\n'));
  write('scripts/base/Snail.py', [
    'from KBEngine import *',
    '',
    'class Snail(Entity):',
    '    def __init__(self):',
    '        pass'
  ].join('\n'));
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('resolveEntityCreateTarget(entityType 字面量 → 落点)', () => {
  // getWorkspaceRootForDocument 从 workspaceFolders 取根 — 解析链的前提
  const attachWorkspace = (): void => {
    workspace.workspaceFolders = [{ uri: Uri.file(root), name: 'entity-create', index: 0 }];
  };

  it('prefers the .def declaration over the script class', () => {
    attachWorkspace();
    const doc = makeTextDocument('', { fileName: p('scripts', 'base', 'Caller.py') });
    const target = resolveEntityCreateTarget('Swim', doc as never);
    expect(target).not.toBeNull();
    expect(target!.filePath).toBe(p('scripts', 'entity_defs', 'Swim.def'));
    expect(target!.detail).toBe('entity def');
  });

  it('falls back to the entity script class line when no .def exists', () => {
    attachWorkspace();
    const doc = makeTextDocument('', { fileName: p('scripts', 'base', 'Caller.py') });
    const target = resolveEntityCreateTarget('Golem', doc as never);
    expect(target).not.toBeNull();
    expect(target!.filePath).toBe(p('scripts', 'base', 'Golem.py'));
    // lands on `class Golem(Entity):` (0-based line 2)
    expect(target!.line).toBe(2);
    expect(target!.detail).toBe('entity script class Golem');
  });

  it('returns null for an unregistered entity name (no fake jump)', () => {
    attachWorkspace();
    const doc = makeTextDocument('', { fileName: p('scripts', 'base', 'Caller.py') });
    expect(resolveEntityCreateTarget('Unregistered', doc as never)).toBeNull();
    expect(resolveEntityCreateTargets('Unregistered', doc as never)).toEqual([]);
  });

  it('resolves BOTH landing points for a registered entity (def + script class, 批160)', () => {
    attachWorkspace();
    const doc = makeTextDocument('', { fileName: p('scripts', 'base', 'Caller.py') });
    const targets = resolveEntityCreateTargets('Snail', doc as never);
    expect(targets).toHaveLength(2);
    expect(targets[0]).toMatchObject({ filePath: p('scripts', 'entity_defs', 'Snail.def'), line: 0, detail: 'entity def' });
    expect(targets[1]).toMatchObject({ filePath: p('scripts', 'base', 'Snail.py'), line: 2, detail: 'entity script class Snail' });
    // the back-compat single-face resolver keeps its def-first contract
    const primary = resolveEntityCreateTarget('Snail', doc as never);
    expect(primary?.filePath).toBe(p('scripts', 'entity_defs', 'Snail.def'));
  });

  it('resolves only the script class face when the entity has no .def', () => {
    attachWorkspace();
    const doc = makeTextDocument('', { fileName: p('scripts', 'base', 'Caller.py') });
    const targets = resolveEntityCreateTargets('Golem', doc as never);
    expect(targets).toHaveLength(1);
    expect(targets[0]).toMatchObject({ filePath: p('scripts', 'base', 'Golem.py'), line: 2, detail: 'entity script class Golem' });
  });

  it('formats lens titles with basename and 1-based line', () => {
    expect(formatEntityCreateLensTitle('Swim', {
      filePath: 'C:\\proj\\scripts\\entity_defs\\Swim.def', line: 0, detail: 'entity def'
    })).toBe('创建实体 Swim → Swim.def:1');
    expect(formatEntityCreateMissTitle('Ghost')).toBe('创建实体 Ghost · 未注册');
  });
});

// ── CodeLens 面:命中带 command、未注册仅标题、开关关闭不出镜 ──
describe('EntityCreateCodeLensProvider(CodeLens 提示面)', () => {
  const callerPath = () => p('scripts', 'base', 'Caller.py');

  it('marks registered call sites with a reveal command and unregistered with a title-only lens', async () => {
    workspace.workspaceFolders = [{ uri: Uri.file(root), name: 'entity-create', index: 0 }];
    const source = [
      'def spawn(self):',
      '    a = KBEngine.createEntity("Swim", self.spaceID)',
      '    b = KBEngine.createEntity("Ghost", self.spaceID)',
      '    c = KBEngine.createEntity("Snail", self.spaceID)'
    ].join('\n');
    const doc = makeTextDocument(source, { fileName: callerPath(), languageId: 'python' });
    const provider = new EntityCreateCodeLensProvider();
    const lenses = await provider.provideCodeLenses(doc as never);

    // Swim: 1 lens (def only, no script registered) · Ghost: miss mirror · Snail: 2 faces
    expect(lenses).toHaveLength(4);
    const firstCommand = lenses[0].command as { title: string; command: string } | undefined;
    const secondCommand = lenses[1].command as { title: string; command?: string } | undefined;
    // registered: title + reveal command with target arguments
    expect(firstCommand?.title).toBe('创建实体 Swim → Swim.def:1');
    expect(firstCommand?.command).toBe('kbengine.source.reveal');
    // unregistered: miss mirror whose click EXPLAINS the miss (no jump target exists)
    expect(secondCommand?.title).toBe('创建实体 Ghost · 未注册');
    expect(secondCommand?.command).toBe('kbengine.python.showEntityCreateMiss');
    // 批160: an entity with BOTH faces gets two lenses (def first, script class second)
    const snailDefLens = lenses[2].command as { title: string; command?: string } | undefined;
    const snailScriptLens = lenses[3].command as { title: string; command?: string } | undefined;
    expect(snailDefLens?.title).toBe('创建实体 Snail → Snail.def:1');
    expect(snailDefLens?.command).toBe('kbengine.source.reveal');
    expect(snailScriptLens?.title).toBe('创建实体 Snail → Snail.py:3');
    expect(snailScriptLens?.command).toBe('kbengine.source.reveal');
  });

  it('emits one lens per landing face for a def+script entity (批160)', async () => {
    workspace.workspaceFolders = [{ uri: Uri.file(root), name: 'entity-create', index: 0 }];
    const doc = makeTextDocument(
      'a = KBEngine.createEntity("Snail", None)',
      { fileName: callerPath(), languageId: 'python' }
    );
    const provider = new EntityCreateCodeLensProvider();
    const lenses = await provider.provideCodeLenses(doc as never) as unknown as Array<{
      command?: { title: string; command?: string; arguments?: unknown[] };
    }>;

    expect(lenses).toHaveLength(2);
    expect(lenses[0].command?.title).toBe('创建实体 Snail → Snail.def:1');
    expect(lenses[1].command?.title).toBe('创建实体 Snail → Snail.py:3');
    // both lenses are real jumps to their own file
    const firstFile = (lenses[0].command?.arguments as Array<{ fsPath: string }>)[0].fsPath;
    const secondFile = (lenses[1].command?.arguments as Array<{ fsPath: string }>)[0].fsPath;
    expect(firstFile).toBe(p('scripts', 'entity_defs', 'Snail.def'));
    expect(secondFile).toBe(p('scripts', 'base', 'Snail.py'));
  });

  it('shows nothing when the kbengine.codeLens.entityCreate switch is off', async () => {
    workspace.workspaceFolders = [{ uri: Uri.file(root), name: 'entity-create', index: 0 }];
    const doc = makeTextDocument(
      'a = KBEngine.createEntity("Swim", None)',
      { fileName: callerPath(), languageId: 'python' }
    );
    configurationOverrides.set('kbengine', { 'codeLens.entityCreate': false });
    const provider = new EntityCreateCodeLensProvider();
    expect(await provider.provideCodeLenses(doc as never)).toEqual([]);
  });

  it('skips non-python documents and files without call sites', async () => {
    workspace.workspaceFolders = [{ uri: Uri.file(root), name: 'entity-create', index: 0 }];
    const provider = new EntityCreateCodeLensProvider();
    const defDoc = makeTextDocument('<root/>', {
      fileName: p('scripts', 'entity_defs', 'Swim.def'), languageId: 'kbengine-def'
    });
    expect(await provider.provideCodeLenses(defDoc as never)).toEqual([]);
    const plainDoc = makeTextDocument('x = 1', { fileName: callerPath(), languageId: 'python' });
    expect(await provider.provideCodeLenses(plainDoc as never)).toEqual([]);
  });
});
