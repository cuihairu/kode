import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  findCustomTypeDeclarationInfo,
  findCustomTypePythonFile,
  findCustomTypePythonImplementationFile,
  findDefinitionFileByCategory,
  findDefinitionEntryByCategory,
  findEntitiesXmlFile,
  findEntityDefinitionFile,
  findEntityDefinitionFileNearDocument,
  findEntityDefinitionsRoot,
  findInterfaceScriptFile,
  getCustomTypeInfos,
  getDefinitionEntries,
  getDefinitionWorkspaceLayout,
  withDefinitionLayouts,
  getEntityRuntimeProfile,
  getRegisteredCustomTypes,
  getRegisteredEntities,
  resolveEntityAnnotationType,
  resolveEntityFixedDictMember
} from '../src/definitionWorkspace';
import { getSemanticIndex } from '../src/backend/semanticIndex';
import { makeTextDocument, workspace } from './helpers/vscodeStub';

// definitionWorkspace 的纯路径/解析逻辑:临时 workspace 真实文件树,
// 不触 vscode 运行时(vscodeStub 的 getConfiguration 回落默认配置值)。

let root = '';

const p = (...segments: string[]) => path.join(root, ...segments);

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-defws-'));
  const write = (relative: string, content: string) => {
    const target = p(...relative.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf8');
  };

  write('scripts/entities.xml', [
    '<root>',
    '  <Hero hasBase="true" hasCell="true" hasClient="true"/>',
    '  <Monster hasClient="false"/>',
    '  <Hero hasBase="true"/>',
    '  <Golem/>',
    '</root>'
  ].join('\n'));
  write('scripts/entity_defs/Hero.def', '<root>\n  <Properties>\n  </Properties>\n</root>\n');
  write('scripts/entity_defs/Unregistered.def', '<root>\n</root>\n');
  write('scripts/entity_defs/interfaces/MoveIface.def', '<root>\n</root>\n');
  write('scripts/entity_defs/components/HealthComp.def', '<root>\n</root>\n');
  write('scripts/entity_defs/types.xml', [
    '<root>',
    '  <ITEM_ID>UINT16</ITEM_ID>',
    '  <ITEM_POS>',
    '    FIXED_DICT',
    '    <Properties>',
    '      <y><Type>UINT8</Type></y>',
    '      <x><Type>UINT8</Type></x>',
    '    </Properties>',
    '    <implementedBy>item.pos</implementedBy>',
    '  </ITEM_POS>',
    '  <ROLE_BAG>',
    '    FIXED_DICT',
    '    <Properties>',
    '      <slots><Type>ARRAY<of>ITEM_ID</of></Type></slots>',
    '    </Properties>',
    '  </ROLE_BAG>',
    '</root>'
  ].join('\n'));
  write('scripts/base/Hero.py', 'class Hero:\n    pass\n');
  write('scripts/base/Golem.py', 'class Golem:\n    pass\n');
  write('scripts/cell/Golem.py', 'class Golem:\n    pass\n');
  write('scripts/interfaces/MoveIface.py', 'class MoveIface:\n    pass\n');
  write('scripts/user_type/item/pos.py', '# item pos helpers\n');
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('getDefinitionWorkspaceLayout', () => {
  it('shares layout probes only during a synchronous walk and releases them on failure', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-layout-walk-'));
    const xml = path.join(dir, 'scripts', 'entities.xml');
    try {
      fs.mkdirSync(path.dirname(xml));
      expect(() => withDefinitionLayouts(() => {
        const before = getDefinitionWorkspaceLayout(dir);
        expect(before.entitiesXmlPath).toBeNull();
        fs.writeFileSync(xml, '<root/>');
        expect(withDefinitionLayouts(() => getDefinitionWorkspaceLayout(dir))).toBe(before);
        throw new Error('interrupted');
      })).toThrow('interrupted');
      expect(getDefinitionWorkspaceLayout(dir).entitiesXmlPath).toBe(xml);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolves every root against the existing scripts tree', () => {
    const layout = getDefinitionWorkspaceLayout(root);

    expect(layout.workspaceRoot).toBe(root);
    expect(layout.entityDefsRoot).toBe(p('scripts', 'entity_defs'));
    // entityScriptsRoot 是 entityDefsRoot 的父目录(scripts),不是再深一层
    expect(layout.entityScriptsRoot).toBe(p('scripts'));
    expect(layout.interfacesRoot).toBe(p('scripts', 'entity_defs', 'interfaces'));
    expect(layout.componentsRoot).toBe(p('scripts', 'entity_defs', 'components'));
    expect(layout.entitiesXmlPath).toBe(p('scripts', 'entities.xml'));
    expect(layout.typesXmlPath).toBe(p('scripts', 'entity_defs', 'types.xml'));
    expect(layout.userTypeRoots).toContain(p('scripts', 'user_type'));
  });

  it('falls back to the conventional defs root when nothing exists', () => {
    const bareRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-defws-bare-'));
    try {
      const layout = getDefinitionWorkspaceLayout(bareRoot);

      // 目录不存在时回落到约定路径而非 null
      expect(layout.entityDefsRoot).toBe(path.join(bareRoot, 'scripts', 'entity_defs'));
      expect(layout.entityScriptsRoot).toBe(path.join(bareRoot, 'scripts'));
      // 存在性文件路径无回落,保持 null
      expect(layout.entitiesXmlPath).toBeNull();
      expect(layout.typesXmlPath).toBeNull();
    } finally {
      fs.rmSync(bareRoot, { recursive: true, force: true });
    }
  });
});

describe('getRegisteredEntities', () => {
  it('parses entities.xml children in document order with dedupe', () => {
    const entities = getRegisteredEntities(root);

    // 重复的 Hero 只保留第一次;name 'root' 不算实体
    expect(entities.map(e => e.name)).toEqual(['Hero', 'Monster', 'Golem']);

    expect(entities[0]).toEqual({
      name: 'Hero',
      hasBaseDeclared: true,
      hasCellDeclared: true,
      hasClientDeclared: true,
      hasBase: true,
      hasCell: true,
      hasClient: true
    });
    // declared 用属性存在性,值用 "true" 字面量:hasClient="false" 声明了但值为假
    expect(entities[1]).toEqual({
      name: 'Monster',
      hasBaseDeclared: false,
      hasCellDeclared: false,
      hasClientDeclared: true,
      hasBase: false,
      hasCell: false,
      hasClient: false
    });
    expect(entities[2]).toEqual({
      name: 'Golem',
      hasBaseDeclared: false,
      hasCellDeclared: false,
      hasClientDeclared: false,
      hasBase: false,
      hasCell: false,
      hasClient: false
    });
  });

  it('returns an empty list without entities.xml', () => {
    const bareRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-defws-bare2-'));
    try {
      expect(getRegisteredEntities(bareRoot)).toEqual([]);
    } finally {
      fs.rmSync(bareRoot, { recursive: true, force: true });
    }
  });
});

describe('getRegisteredEntities sectioned entities.xml (C-13)', () => {
  it('registers sectioned entries with the section-implied client facet, first entry wins', () => {
    const sectionedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-defws-sectioned-'));
    try {
      fs.mkdirSync(path.join(sectionedRoot, 'scripts'), { recursive: true });
      fs.writeFileSync(path.join(sectionedRoot, 'scripts', 'entities.xml'), [
        '<root>',
        '  <ClientServerEntities>',
        '    <Account hasCell="true"/>',
        '    <Avatar/>',
        '    <Account hasClient="false"/>',
        '  </ClientServerEntities>',
        '  <ServerOnlyEntities>',
        '    <Guard/>',
        '  </ServerOnlyEntities>',
        '  <ServerOnlyEntities/>',
        '</root>'
      ].join('\n'), 'utf8');

      const entities = getRegisteredEntities(sectionedRoot);
      expect(entities.map(entity => entity.name)).toEqual(['Account', 'Avatar', 'Guard']);

      // ClientServerEntities:分节即 hasClient=true(分组即最终判定);
      // hasCell 属性仍按属性存在性上报;hasBase 无属性=未声明=false
      expect(entities[0]).toEqual({
        name: 'Account',
        hasBaseDeclared: false,
        hasCellDeclared: true,
        hasClientDeclared: true,
        hasBase: false,
        hasCell: true,
        hasClient: true
      });
      expect(entities[1]).toEqual({
        name: 'Avatar',
        hasBaseDeclared: false,
        hasCellDeclared: false,
        hasClientDeclared: true,
        hasBase: false,
        hasCell: false,
        hasClient: true
      });
      // ServerOnlyEntities:hasClient=false 且视为已声明(分节显式排除客户端)
      expect(entities[2]).toEqual({
        name: 'Guard',
        hasBaseDeclared: false,
        hasCellDeclared: false,
        hasClientDeclared: true,
        hasBase: false,
        hasCell: false,
        hasClient: false
      });
    } finally {
      fs.rmSync(sectionedRoot, { recursive: true, force: true });
    }
  });
});

describe('getEntityRuntimeProfile', () => {
  it('marks declared facets as declared and keeps missing scripts unverified', () => {
    const profile = getEntityRuntimeProfile('Hero', root);

    expect(profile).not.toBeNull();
    expect(profile!.base).toEqual({
      enabled: true,
      declared: true,
      scriptExists: true,
      scriptPath: p('scripts', 'base', 'Hero.py'),
      source: 'declared'
    });
    // hasCell="true" 已声明:即使 cell 脚本不存在也 enabled(scriptPath 为 null)
    expect(profile!.cell).toEqual({
      enabled: true,
      declared: true,
      scriptExists: false,
      scriptPath: null,
      source: 'declared'
    });
    expect(profile!.client).toEqual({
      enabled: true,
      declared: true,
      scriptExists: false,
      scriptPath: null,
      source: 'declared'
    });
    expect(profile!.runtimeRoles).toEqual(['BaseApp', 'CellApp', 'Client']);
    expect(profile!.runtimeLabel).toBe('BaseApp / CellApp / Client');
    expect(profile!.visibilityLabel).toBe('Client Entity');
    expect(profile!.registrationSummary).toBe('Registered on BaseApp / CellApp / Client');
    expect(profile!.visibilitySummary).toBe('Has client entity definition');
  });

  it('marks explicit false declarations as disabled, not inferred', () => {
    const profile = getEntityRuntimeProfile('Monster', root);

    expect(profile).not.toBeNull();
    // hasClient="false":declared=true 但值为假 → disabled
    expect(profile!.client).toEqual({
      enabled: false,
      declared: true,
      scriptExists: false,
      scriptPath: null,
      source: 'disabled'
    });
    expect(profile!.base.source).toBe('disabled');
    expect(profile!.base.enabled).toBe(false);
    expect(profile!.runtimeRoles).toEqual([]);
    expect(profile!.runtimeLabel).toBe('None');
    expect(profile!.visibilityLabel).toBe('Server Only');
    expect(profile!.registrationSummary).toBe('Registered, but no runtime role enabled');
    expect(profile!.visibilitySummary).toBe('Server only (no client entity)');
  });

  it('infers enabled facets from existing scripts when nothing is declared', () => {
    const profile = getEntityRuntimeProfile('Golem', root);

    expect(profile).not.toBeNull();
    expect(profile!.base).toEqual({
      enabled: true,
      declared: false,
      scriptExists: true,
      scriptPath: p('scripts', 'base', 'Golem.py'),
      source: 'inferred'
    });
    expect(profile!.cell).toEqual({
      enabled: true,
      declared: false,
      scriptExists: true,
      scriptPath: p('scripts', 'cell', 'Golem.py'),
      source: 'inferred'
    });
    expect(profile!.client).toEqual({
      enabled: false,
      declared: false,
      scriptExists: false,
      scriptPath: null,
      source: 'disabled'
    });
    expect(profile!.runtimeRoles).toEqual(['BaseApp', 'CellApp']);
    expect(profile!.runtimeLabel).toBe('BaseApp / CellApp');
  });

  it('returns null for unregistered entities or missing workspace', () => {
    // Unregistered.def 存在但不在 entities.xml 中
    expect(getEntityRuntimeProfile('Unregistered', root)).toBeNull();
    expect(getEntityRuntimeProfile('Hero')).toBeNull();
  });
});

describe('custom type lookups', () => {
  it('lists registered type names from types.xml', () => {
    expect([...getRegisteredCustomTypes(root)].sort()).toEqual(['ITEM_ID', 'ITEM_POS', 'ROLE_BAG']);
  });

  it('builds full type infos with alias, structure and sorted properties', () => {
    const infos = getCustomTypeInfos(root);
    const byName = new Map(infos.map(info => [info.name, info]));

    expect(infos.map(info => info.name).sort()).toEqual(['ITEM_ID', 'ITEM_POS', 'ROLE_BAG']);

    const itemId = byName.get('ITEM_ID')!;
    expect(itemId).toMatchObject({
      filePath: p('scripts', 'entity_defs', 'types.xml'),
      line: 2,
      aliasType: 'UINT16',
      rawValue: 'UINT16',
      properties: []
    });
    expect(itemId.implementedBy).toBeUndefined();

    // FIXED_DICT:Properties 与 implementedBy 子节点不进 rawValue
    const itemPos = byName.get('ITEM_POS')!;
    expect(itemPos).toMatchObject({
      line: 3,
      aliasType: 'FIXED_DICT',
      rawValue: 'FIXED_DICT',
      implementedBy: 'item.pos',
      // 属性按 name 排序,xml 里故意 y 在前
      properties: [
        { name: 'x', typeName: 'UINT8' },
        { name: 'y', typeName: 'UINT8' }
      ],
      // implementedBy=item.pos → user_type/item/pos.py
      pythonFilePath: p('scripts', 'user_type', 'item', 'pos.py')
    });
    expect(itemPos.line).toBeGreaterThan(itemId.line);
  });

  it('属性内联 ARRAY<of> 解析出结构树,元素型不再随直文本丢弃(2026-10-29 用户报 List[Any])', () => {
    const roleBag = getCustomTypeInfos(root).find(info => info.name === 'ROLE_BAG');
    expect(roleBag?.aliasType).toBe('FIXED_DICT');
    const slots = roleBag?.properties.find(property => property.name === 'slots');
    // 直文本仍是 ARRAY(getElementText 只并文本节点);结构树与类型条目顶层同构
    expect(slots?.typeName).toBe('ARRAY');
    expect(slots?.typeStructure).toMatchObject({
      name: 'ARRAY',
      children: [{ tag: 'of', value: { name: 'ITEM_ID' } }]
    });
    // 标量属性结构树是单节点(无 of 子节点),不碍既有消费面
    const scalar = getCustomTypeInfos(root)
      .find(info => info.name === 'ITEM_POS')
      ?.properties.find(property => property.name === 'x');
    expect(scalar?.typeStructure).toMatchObject({ name: 'UINT8', children: [] });
  });

  it('locates the declaration line and implementedBy', () => {
    expect(findCustomTypeDeclarationInfo('ITEM_ID', root)).toEqual({
      name: 'ITEM_ID',
      filePath: p('scripts', 'entity_defs', 'types.xml'),
      line: 2,
      implementedBy: undefined
    });
    expect(findCustomTypeDeclarationInfo('ITEM_POS', root)).toMatchObject({
      line: 3,
      implementedBy: 'item.pos'
    });
    expect(findCustomTypeDeclarationInfo('MISSING_TYPE', root)).toBeNull();
  });

  it('finds python implementation files by implementedBy or type name', () => {
    expect(findCustomTypePythonFile(root, 'ITEM_POS')).toBe(p('scripts', 'user_type', 'item', 'pos.py'));
    expect(findCustomTypePythonFile(root, 'ITEM_ID')).toBeNull();
    expect(findCustomTypePythonImplementationFile('ITEM_POS', root, 'item.pos'))
      .toBe(p('scripts', 'user_type', 'item', 'pos.py'));
    // 无 implementedBy 时退回按类型名找文件
    expect(findCustomTypePythonImplementationFile('MISSING', root)).toBeNull();
  });
});

describe('entity definition file lookups', () => {
  it('resolves def files and the definitions root', () => {
    expect(findEntityDefinitionFile('Hero', root)).toBe(p('scripts', 'entity_defs', 'Hero.def'));
    expect(findEntityDefinitionFile('MISSING', root)).toBeNull();
    expect(findEntityDefinitionsRoot(root)).toBe(p('scripts', 'entity_defs'));
    // 批111:接口混入脚本,字符串 target 口径
    expect(findInterfaceScriptFile('MoveIface', root)).toBe(p('scripts', 'interfaces', 'MoveIface.py'));
  });

  it('falls back to the conventional root in a bare workspace', () => {
    const bareRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-defws-bare3-'));
    try {
      expect(findEntityDefinitionsRoot(bareRoot)).toBe(path.join(bareRoot, 'scripts', 'entity_defs'));
      expect(findEntityDefinitionFile('Hero', bareRoot)).toBeNull();
    } finally {
      fs.rmSync(bareRoot, { recursive: true, force: true });
    }
  });

  it('returns null without a workspace root', () => {
    // 无 target 时走 getWorkspaceRootForDocument → stub 无 workspace → null
    expect(findEntityDefinitionFile('Hero')).toBeNull();
    expect(findEntitiesXmlFile()).toBeNull();
    // 批111:接口混入脚本查找同口径
    expect(findInterfaceScriptFile('MoveIface')).toBeNull();
  });

  it('findEntityDefinitionFileNearDocument:清单同目录的 def 优先(2026-12-21 用户报 F12 空跳)', () => {
    // Non-conventional layout: entities.xml and <Name>.def share the root entity_defs/ — the
    // engine loads from the manifest's own location (entitydef.cpp), so that directory IS the
    // defs root; when the layout candidate chain / workspace root is missing the old path missed
    // entirely (one root cause of the user report "entities.xml F12 lands nowhere").
    const oddRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-defws-odd-'));
    try {
      const write = (relative: string, content: string): void => {
        const target = path.join(oddRoot, ...relative.split('/'));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content, 'utf8');
      };
      write('entity_defs/entities.xml', '<root>\n  <Ghost hasBase="true"/>\n</root>\n');
      write('entity_defs/Ghost.def', '<root>\n</root>\n');
      const doc = makeTextDocument('', {
        fileName: path.join(oddRoot, 'entity_defs', 'entities.xml')
      });

      // No workspace root dependency: the manifest's own directory is the defs directory,
      // so the same-named def resolves adjacently
      expect(findEntityDefinitionFileNearDocument('Ghost', doc))
        .toBe(path.join(oddRoot, 'entity_defs', 'Ghost.def'));
      // No such def in the same directory -> falls back to the layout chain; this fixture has
      // no workspace root -> null (no guessing)
      expect(findEntityDefinitionFileNearDocument('MISSING', doc)).toBeNull();
    } finally {
      fs.rmSync(oddRoot, { recursive: true, force: true });
    }
  });

  it('finds entities.xml inside the structured workspace', () => {
    expect(findEntitiesXmlFile(root)).toBe(p('scripts', 'entities.xml'));
  });
});

describe('findDefinitionFileByCategory and findDefinitionEntryByCategory', () => {
  it('resolves files for all four categories', () => {
    expect(findDefinitionFileByCategory('Hero', 'entity', root)).toBe(p('scripts', 'entity_defs', 'Hero.def'));
    expect(findDefinitionFileByCategory('MoveIface', 'interface', root)).toBe(p('scripts', 'entity_defs', 'interfaces', 'MoveIface.def'));
    expect(findDefinitionFileByCategory('HealthComp', 'component', root)).toBe(p('scripts', 'entity_defs', 'components', 'HealthComp.def'));
    expect(findDefinitionFileByCategory('ITEM_ID', 'type', root)).toBe(p('scripts', 'entity_defs', 'types.xml'));
  });

  it('returns null for missing names', () => {
    expect(findDefinitionFileByCategory('MISSING', 'entity', root)).toBeNull();
    expect(findDefinitionFileByCategory('MISSING', 'interface', root)).toBeNull();
  });

  it('builds entries with category metadata', () => {
    const typeEntry = findDefinitionEntryByCategory('ITEM_ID', 'type', root);
    expect(typeEntry).toMatchObject({
      name: 'ITEM_ID',
      category: 'type',
      exists: true,
      registered: true,
      filePath: p('scripts', 'entity_defs', 'types.xml'),
      aliasType: 'UINT16',
      line: 2
    });

    const interfaceEntry = findDefinitionEntryByCategory('MoveIface', 'interface', root);
    expect(interfaceEntry).toMatchObject({
      name: 'MoveIface',
      category: 'interface',
      exists: true,
      registered: true
    });

    expect(findDefinitionEntryByCategory('MISSING', 'entity', root)).toBeNull();
  });
});

describe('getDefinitionEntries', () => {
  it('merges registered entities with unregistered def files, registered first', () => {
    const entries = getDefinitionEntries(root, 'entity');

    expect(entries.map(e => e.name)).toEqual(['Golem', 'Hero', 'Monster', 'Unregistered']);
    expect(entries.filter(e => e.registered).map(e => e.name)).toEqual(['Golem', 'Hero', 'Monster']);

    const hero = entries.find(e => e.name === 'Hero')!;
    expect(hero).toMatchObject({
      category: 'entity',
      exists: true,
      registered: true,
      hasBaseDeclared: true,
      hasCellDeclared: true,
      hasClientDeclared: true
    });
    const unregistered = entries.find(e => e.name === 'Unregistered')!;
    expect(unregistered).toMatchObject({ category: 'entity', exists: true, registered: false });
  });

  it('lists interfaces, components and types as single-category lists', () => {
    expect(getDefinitionEntries(root, 'interface').map(e => e.name)).toEqual(['MoveIface']);
    expect(getDefinitionEntries(root, 'component').map(e => e.name)).toEqual(['HealthComp']);
    expect(getDefinitionEntries(root, 'type').map(e => e.name).sort()).toEqual(['ITEM_ID', 'ITEM_POS', 'ROLE_BAG']);
  });

  it('returns an empty list in a bare workspace', () => {
    const bareRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-defws-bare4-'));
    try {
      expect(getDefinitionEntries(bareRoot, 'entity')).toEqual([]);
      expect(getDefinitionEntries(bareRoot, 'type')).toEqual([]);
    } finally {
      fs.rmSync(bareRoot, { recursive: true, force: true });
    }
  });
});

describe('resolveEntityFixedDictMember(workspaceRoot 守卫)', () => {
  it('空工作区根:固定字典成员解析不猜,直接返回 null', () => {
    expect(resolveEntityFixedDictMember('', 'Avatar', 'name', false)).toBeNull();
    expect(resolveEntityFixedDictMember('', 'Avatar', 'name', true)).toBeNull();
  });

  it('同版打开文档只构建一次类型快照，编辑和关闭后重建', () => {
    const fileName = p('scripts', 'entity_defs', 'types.xml');
    const xml = fs.readFileSync(fileName, 'utf8');
    const query = () => {
      resolveEntityAnnotationType(root, 'ITEM_ID');
      return getSemanticIndex().getTypeRegistryGeneration();
    };
    try {
      workspace.textDocuments = [makeTextDocument(xml, { fileName, languageId: 'xml', version: 10 })];
      const initial = query();
      expect(query()).toBe(initial);
      workspace.textDocuments = [makeTextDocument(xml + ' ', { fileName, languageId: 'xml', version: 11 })];
      const edited = query();
      expect(edited).toBeGreaterThan(initial);
      expect(query()).toBe(edited);
      workspace.textDocuments = [];
      expect(query()).toBeGreaterThan(edited);
    } finally {
      workspace.textDocuments = [];
    }
  });

  it('打开文档版本前进 → 快照判过期重建(423)', () => {
    // 首次解析无打开文档 → 快照记 sourceVersions 空;随后 types.xml 以打开
    // 文档身份(版本 7)出现在缓冲区 → collectOpenDocumentVersions 与快照
    // 记录不一致 → registrySnapshotStale → 置空重建,成员注解口径不变。
    const typesXmlPath = p('scripts', 'entity_defs', 'types.xml');
    try {
      expect(resolveEntityFixedDictMember(root, 'ITEM_POS', 'x', false)).toBe('int');
      workspace.textDocuments = [makeTextDocument(
        fs.readFileSync(typesXmlPath, 'utf8'),
        { fileName: typesXmlPath, languageId: 'xml', version: 7 }
      )];
      expect(resolveEntityFixedDictMember(root, 'ITEM_POS', 'x', false)).toBe('int');
    } finally {
      workspace.textDocuments = [];
    }
  });

  it('旧快照未记版本:依赖有打开文档即视为过期(478)', () => {
    // 旧版快照字段缺 sourceVersions(storeTypeRegistrySnapshot 未传第 5 参):
    // 无从判断构建时读的是磁盘还是缓冲,依赖文件一旦有打开文档就判过期,
    // 走重建(读盘)而非用旧快照。
    const typesXmlPath = p('scripts', 'entity_defs', 'types.xml');
    getSemanticIndex().storeTypeRegistrySnapshot(root, true, [], []);
    try {
      workspace.textDocuments = [makeTextDocument(
        fs.readFileSync(typesXmlPath, 'utf8'),
        { fileName: typesXmlPath, languageId: 'xml', version: 7 }
      )];
      expect(resolveEntityFixedDictMember(root, 'ITEM_POS', 'x', false)).toBe('int');
    } finally {
      workspace.textDocuments = [];
    }
  });
});

describe('resolveEntityAnnotationType(异常兜底)', () => {
  it('配置读取抛错 → 记错误指标并重抛(393)', () => {
    // 类型注册表查询的顶层 catch:getConfiguration 抛错(配置提供方不可用)
    // 属真实防御面,记录错误分并重抛,不吞。
    const originalGetConfig = (workspace as unknown as Record<string, unknown>).getConfiguration;
    (workspace as unknown as Record<string, unknown>).getConfiguration = () => {
      throw new Error('configuration provider unavailable');
    };
    try {
      expect(() => resolveEntityAnnotationType(root, 'TIMESTAMP')).toThrow('configuration provider unavailable');
    } finally {
      (workspace as unknown as Record<string, unknown>).getConfiguration = originalGetConfig;
    }
  });
});
