import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EntityMappingManager } from '../src/entityMapping';
import { resolveEntityAnnotationType } from '../src/definitionWorkspace';
import {
  Position,
  Range,
  RelativePattern,
  Uri,
  lastFileSystemWatcher,
  workspace as stubWorkspace,
  window as stubWindow
} from './helpers/vscodeStub';
import { configurationOverrides } from './fake-vscode/workspaceState';
import { resetScanRootCache } from '../src/scanRoots';
import { normalizeFileIdentity } from '../src/backend/pathIdentity';
import { getSemanticIndex } from '../src/backend/semanticIndex';

// EntityMappingManager 类本体:构造即扫描 scripts/entity_defs 并挂 python
// watcher。测试用真实临时文件树 + stub findFiles 枚举,走 buildIndex →
// storeIndex → 查询/解析/调用图/打开目标的完整链路。真实 watcher 与编辑器
// 行为已由本文件用例覆盖(「watcher and lifecycle」fireChange 重扫/no-op/
// dispose 幂等;批75 核对修正,原 mocha 声明系批56 裁剪前的过期表述)。

const p = (root: string, ...segments: string[]) => path.join(root, ...segments);

const write = (root: string, relative: string, content: string) => {
  const target = p(root, ...relative.split('/'));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf8');
};

const until = async (condition: () => boolean, what: string): Promise<void> => {
  for (let i = 0; i < 500; i += 1) {
    if (condition()) {
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`timeout waiting for ${what}`);
};

const tick = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 15));

const originalFindFiles = stubWorkspace.findFiles;
const originalOpenTextDocument = stubWorkspace.openTextDocument;
const originalShowTextDocument = stubWindow.showTextDocument;

beforeAll(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-mapping-'));
  (globalThis as { __mappingRoot?: string }).__mappingRoot = root;

  write(root, 'scripts/entities.xml', [
    '<root>',
    '  <Hero hasBase="true" hasCell="true" hasClient="true"/>',
    '  <Monster hasBase="true"/>',
    '  <Ghost hasBase="true"/>',
    '</root>'
  ].join('\n'));

  write(root, 'scripts/entity_defs/Hero.def', [
    '<root>',
    '  <Properties>',
    '    <hp>',
    '      <Type>UINT32</Type>',
    '      <Flags>BASE</Flags>',
    '      <Persistent>true</Persistent>',
    '    </hp>',
    '    <pouch>',
    '      <Type>',
    '        FIXED_DICT',
    '        <Properties>',
    '          <slot_list>',
    '            <Type>',
    '              ARRAY',
    '              <of>SKILL_SLOT</of>',
    '            </Type>',
    '          </slot_list>',
    '        </Properties>',
    '      </Type>',
    '      <Flags>BASE</Flags>',
    '    </pouch>',
    '  </Properties>',
    '  <Interfaces>',
    '    <interface>MoveIface</interface>',
    '  </Interfaces>',
    '  <Components>',
    '    <healthPack>',
    '      <Type>HealthComp</Type>',
    '    </healthPack>',
    '  </Components>',
    '  <BaseMethods>',
    '    <onSave>',
    '      <Arg>UINT32</Arg>',
    '      <Exposed/>',
    '    </onSave>',
    '  </BaseMethods>',
    '  <CellMethods>',
    '    <move/>',
    '  </CellMethods>',
    '  <ClientMethods>',
    '    <onSave/>',
    '    <show/>',
    '  </ClientMethods>',
    '</root>'
  ].join('\n'));

  write(root, 'scripts/entity_defs/Monster.def', [
    '<root>',
    '  <Properties>',
    '    <ferocity>',
    '      <Type>UINT32</Type>',
    '      <Flags>BASE</Flags>',
    '    </ferocity>',
    '  </Properties>',
    '  <BaseMethods>',
    '    <roar/>',
    '  </BaseMethods>',
    '</root>'
  ].join('\n'));

  write(root, 'scripts/entity_defs/Ghost.def', [
    '<root>',
    '  <BaseMethods>',
    '    <roar/>',
    '  </BaseMethods>',
    '</root>'
  ].join('\n'));

  write(root, 'scripts/entity_defs/interfaces/MoveIface.def', [
    '<root>',
    '  <Properties>',
    '    <stride>',
    '      <Type>UINT8</Type>',
    '      <Flags>ALL_CLIENTS</Flags>',
    '    </stride>',
    '  </Properties>',
    '  <BaseMethods>',
    '    <onMove/>',
    '  </BaseMethods>',
    '</root>'
  ].join('\n'));

  write(root, 'scripts/entity_defs/components/HealthComp.def', [
    '<root>',
    '  <Properties>',
    '    <regen>',
    '      <Type>UINT32</Type>',
    '      <Flags>CELL_PRIVATE</Flags>',
    '    </regen>',
    '  </Properties>',
    '  <BaseMethods>',
    '    <apply/>',
    '  </BaseMethods>',
    '</root>'
  ].join('\n'));

  write(root, 'scripts/entity_defs/types.xml', [
    '<root>',
    '  <ITEM_ID>UINT16</ITEM_ID>',
    '</root>'
  ].join('\n'));

  write(root, 'scripts/base/Hero.py', [
    'class Hero(object):',
    '    def onSave(self, baseId, arg):',
    '        self._pack(1)',
    '        self._pack(2)',
    '        self.missingCall()',
    '',
    '    def _pack(self, arg):',
    '        pass',
    ''
  ].join('\n'));
  write(root, 'scripts/cell/Hero.py', 'class Hero(object):\n    def move(self):\n        pass\n');
  write(root, 'scripts/client/Hero.py', 'class Hero(object):\n    def onSave(self):\n        pass\n\n    def show(self):\n        pass\n');
  write(root, 'scripts/base/Monster.py', 'class Monster(object):\n    def roar(self):\n        pass\n');
  write(root, 'scripts/interfaces/MoveIface.py', 'class MoveIface(object):\n    def onMove(self):\n        pass\n');
  write(root, 'scripts/base/components/HealthComp.py', 'class HealthComp(object):\n    def apply(self):\n        pass\n');

  stubWorkspace.workspaceFolders = [
    { uri: Uri.file(root), name: 'ws', index: 0 }
  ];
  stubWorkspace.findFiles = async () => {
    const results: Uri[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = p(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.name.endsWith('.def')) {
          results.push(Uri.file(full));
        }
      }
    };
    walk(root);
    return results;
  };

  (globalThis as { __mappingManager?: EntityMappingManager }).__mappingManager =
    new EntityMappingManager({ subscriptions: [] });
  const manager = managerRef();

  await until(() => manager.getAllMappings().length >= 3, 'initial scan');
});

afterAll(() => {
  managerRef().dispose();
  stubWorkspace.findFiles = originalFindFiles;
  stubWorkspace.openTextDocument = originalOpenTextDocument;
  stubWindow.showTextDocument = originalShowTextDocument;
  stubWorkspace.workspaceFolders = [];
  lastFileSystemWatcher.current = null;

  const root = (globalThis as { __mappingRoot?: string }).__mappingRoot;
  if (root) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const managerRef = (): EntityMappingManager =>
  (globalThis as { __mappingManager?: EntityMappingManager }).__mappingManager as EntityMappingManager;

const mappingRoot = (): string =>
  (globalThis as { __mappingRoot?: string }).__mappingRoot as string;

const heroPython = (): string => p(mappingRoot(), 'scripts', 'base', 'Hero.py');
const heroDef = (): string => p(mappingRoot(), 'scripts', 'entity_defs', 'Hero.def');

const withOpenedFiles = async (
  body: (opened: Uri[], shown: Array<{ document: unknown; options: unknown }>) => Promise<void>,
  editor: unknown
): Promise<void> => {
  const opened: Uri[] = [];
  const shown: Array<{ document: unknown; options: unknown }> = [];
  stubWorkspace.openTextDocument = async (uri: Uri) => {
    opened.push(uri);
    return { uri };
  };
  stubWindow.showTextDocument = async (document: unknown, options?: unknown) => {
    shown.push({ document, options });
    return editor;
  };
  try {
    await body(opened, shown);
  } finally {
    stubWorkspace.openTextDocument = originalOpenTextDocument;
    stubWindow.showTextDocument = originalShowTextDocument;
  }
};


/** watcher pattern 归一化键(IDE-ACC-011 起 entityMapping 以 RelativePattern
 * 注册 glob;joinPath 字符串在真机宿主会被百分号编码成死 pattern) */
const watcherPatternKey = (pattern: unknown): string =>
  pattern instanceof RelativePattern
    ? `${String(pattern.base)}/${pattern.pattern}`
    : String(pattern);

describe('EntityMappingManager scan and legacy mappings', () => {
  it('registers the python watcher in context subscriptions on construction', () => {
    expect(lastFileSystemWatcher.current).not.toBeNull();
  });

  it('scans entity defs from the real workspace tree', () => {
    const names = managerRef().getAllMappings().map(mapping => mapping.name).sort();
    expect(names).toEqual(['Ghost', 'Hero', 'Monster']);
  });

  it('exposes the legacy mapping with per-section python files', () => {
    const mapping = managerRef().getMapping('Hero');
    expect(mapping?.name).toBe('Hero');
    expect(mapping?.defFile).toBe(heroDef());
    expect(mapping?.pythonFile).toBe(heroPython());
    // owner 文件含实体段、混入接口与组件实现
    expect(mapping?.pythonFiles.map(file => path.dirname(file).split(path.sep).pop()).sort())
      .toEqual(['base', 'cell', 'client', 'components', 'interfaces']);
  });

  it('falls back to the conventional python path without owner files', () => {
    const mapping = managerRef().getMapping('Ghost');
    const fallback = p(mappingRoot(), 'scripts', 'base', 'Ghost.py');
    expect(mapping?.pythonFile).toBe(fallback);
    expect(mapping?.pythonFiles).toEqual([fallback]);
  });

  it('looks up mappings by entity name and python owner file', () => {
    expect(managerRef().getMapping('Nope')).toBeUndefined();
    expect(managerRef().getMappingForPythonFile(heroPython())?.name).toBe('Hero');
    expect(managerRef().getMappingForPythonFile('/nowhere/Foo.py')).toBeUndefined();
  });
});

describe('resolvePropertyDefinition and resolveMethodDefinition', () => {
  it('resolves a property by its full path', async () => {
    const location = await managerRef().resolvePropertyDefinition(heroPython(), 'hp');
    expect(location?.defFile).toBe(heroDef());
    expect(location?.identity.symbolName).toBe('hp');
    expect(location?.identity.ownerKind).toBe('entity');
  });

  it('falls back to the root symbol when the full path misses', async () => {
    const location = await managerRef().resolvePropertyDefinition(heroPython(), 'hp.extra', 'hp');
    expect(location?.identity.symbolName).toBe('hp');
  });

  it('returns null when nothing matches', async () => {
    expect(await managerRef().resolvePropertyDefinition(heroPython(), 'nope')).toBeNull();
    expect(await managerRef().resolvePropertyDefinition('/nowhere/Foo.py', 'hp')).toBeNull();
  });

  it('resolves a method preferring the inferred section', async () => {
    const location = await managerRef().resolveMethodDefinition(heroPython(), 'onSave');
    expect(location?.section).toBe('BaseMethods');
    expect(location?.exposed).toBe(true);
    expect(location?.identity.ownerName).toBe('Hero');
    expect(location?.defFile).toBe(heroDef());
  });

  it('returns null for unknown methods or unknown owners', async () => {
    expect(await managerRef().resolveMethodDefinition(heroPython(), 'nope')).toBeNull();
    expect(await managerRef().resolveMethodDefinition('/nowhere/Foo.py', 'onSave')).toBeNull();
  });

  it('resolves the definition identity at a property line', async () => {
    const line = managerRef().getMapping('Hero')?.properties.hp.line;
    expect(line).toBeGreaterThan(0);
    const identity = await managerRef().resolveDefinitionSymbolAtPosition(
      heroDef(), line as number, 'hp', undefined, 'hp'
    );
    expect(identity?.propertyPath).toBe('hp');
    expect(identity?.ownerKind).toBe('entity');
  });

  it('queries an indexed interface declaration without rescanning the workspace', async () => {
    const manager = managerRef();
    const scan = vi.spyOn(manager as unknown as { scanEntityMappings(): Promise<void> }, 'scanEntityMappings');
    const iface = p(mappingRoot(), 'scripts', 'entity_defs', 'interfaces', 'MoveIface.def');
    try {
      for (let i = 0; i < 2; i++) {
        const identity = await manager.resolveDefinitionSymbolAtPosition(iface, 9, 'onMove', 'BaseMethods');
        expect(identity?.symbolName).toBe('onMove');
        await manager.resolveMethodImplementationByIdentity(identity!);
      }
      expect(scan).not.toHaveBeenCalled();
    } finally {
      scan.mockRestore();
    }
  });

  it('resolves the definition identity at a method line', async () => {
    const onSave = managerRef().getMapping('Hero')?.methods.onSave
      ?.find(item => item.section === 'BaseMethods');
    expect(onSave).toBeDefined();
    const identity = await managerRef().resolveDefinitionSymbolAtPosition(
      heroDef(), onSave?.line as number, 'onSave', 'BaseMethods'
    );
    expect(identity?.section).toBe('BaseMethods');
    expect(identity?.symbolName).toBe('onSave');
  });

  it('returns null without a property path or section, or for unknown defs', async () => {
    expect(await managerRef().resolveDefinitionSymbolAtPosition(heroDef(), 1, 'hp'))
      .toBeNull();
    expect(await managerRef().resolveDefinitionSymbolAtPosition('/nowhere/Nope.def', 1, 'x', 'BaseMethods'))
      .toBeNull();
  });
});

describe('resolvePropertyDefinitionInfo(带类型/可见域/持久化,批135)', () => {
  it('resolves the declaration surface of a direct property', async () => {
    const info = await managerRef().resolvePropertyDefinitionInfo(heroPython(), 'hp');

    expect(info?.identity.symbolName).toBe('hp');
    expect(info?.typeName).toBe('UINT32');
    expect(info?.domains).toEqual(['base']);
    expect(info?.persistent).toBe(true);
    expect(info?.defFile).toBe(heroDef());
  });

  it('carries the same resolution as resolvePropertyDefinition', async () => {
    const location = await managerRef().resolvePropertyDefinition(heroPython(), 'hp.extra', 'hp');
    const info = await managerRef().resolvePropertyDefinitionInfo(heroPython(), 'hp.extra', 'hp');

    expect(info?.identity).toEqual(location?.identity);
    expect(info?.typeName).toBe('UINT32');
    expect(info?.persistent).toBe(true);
  });

  it('resolves component properties by their slot path with the slot name', async () => {
    const info = await managerRef().resolvePropertyDefinitionInfo(
      heroPython(), 'healthPack.regen', 'healthPack'
    );

    expect(info?.identity.symbolName).toBe('regen');
    expect(info?.identity.componentSlotName).toBe('healthPack');
    expect(info?.typeName).toBe('UINT32');
    expect(info?.domains).toEqual(['cell']);
    // HealthComp.regen 无 <Persistent> 元素,缺省非持久
    expect(info?.persistent).toBe(false);
    expect(info?.defFile).toBe(
      p(mappingRoot(), 'scripts', 'entity_defs', 'components', 'HealthComp.def')
    );
  });

  it('resolves inherited interface properties with their own domains', async () => {
    const info = await managerRef().resolvePropertyDefinitionInfo(heroPython(), 'stride');

    expect(info?.identity.symbolName).toBe('stride');
    expect(info?.identity.ownerKind).toBe('interface');
    expect(info?.typeName).toBe('UINT8');
    expect(info?.domains).toEqual(['cell', 'client']);
    expect(info?.persistent).toBe(false);
  });

  it('returns null when nothing matches', async () => {
    expect(await managerRef().resolvePropertyDefinitionInfo(heroPython(), 'nope')).toBeNull();
    expect(await managerRef().resolvePropertyDefinitionInfo('/nowhere/Foo.py', 'hp')).toBeNull();
  });

  it('resolves the inline FIXED_DICT annotation chain end to end', async () => {
    const { resolveSelfPropertyAnnotation } = await import('../src/backend/selfPropertyTypeInference');
    const { resolveEntityAnnotationTypeWithReason, resolveEntityFixedDictMember } =
      await import('../src/definitionWorkspace');
    const root = mappingRoot();
    const lines = [
      'class Hero(object):',
      '    def onGrab(self):',
      '        item = self.pouch.slot_list'
    ];
    const selfAccess = { rootSymbol: 'pouch', currentSymbol: 'pouch', fullPath: 'pouch' };
    const resolved = await resolveSelfPropertyAnnotation(
      lines, 2, 'pouch', selfAccess,
      async (fullPath: string, rootSymbol: string) =>
        await managerRef().resolvePropertyDefinitionInfo(heroPython(), fullPath, rootSymbol),
      (raw: string) => {
        const withReason = resolveEntityAnnotationTypeWithReason(root, raw);
        return { annotation: withReason.annotation, reason: withReason.reason };
      }
    );
    // IDX-REL-004: substituted registry name hits the synthetic entry; the
    // FD member drill resolves ARRAY-of-unknown through the same registry
    expect(resolved?.annotation).toBe('Hero_pouch');
    expect(resolved?.typeName).toBe('Hero_pouch');
    expect(resolved?.rawTypeName).toBe('FIXED_DICT');
    expect(resolveEntityFixedDictMember(root, 'Hero_pouch', 'slot_list', false))
      .toBe('FixedArray[Any]');
  });

  it('carries the synthetic registry name for inline FIXED_DICT properties', async () => {
    const info = await managerRef().resolvePropertyDefinitionInfo(heroPython(), 'pouch');

    // IDX-REL-004: annotation-chain key = flattened synthetic name; the raw
    // def <Type> literal stays available for shape decisions
    expect(info?.identity.symbolName).toBe('pouch');
    expect(info?.typeName).toBe('Hero_pouch');
    expect(info?.rawTypeName).toBe('FIXED_DICT');
    expect(info?.domains).toEqual(['base']);
  });
});

describe('python positions and call graph', () => {
  it('resolves the python method enclosing a position', async () => {
    // '    def onSave' 的方法名起始列是 8(4 空格 + 'def ' + 空格)
    const atDefinition = await managerRef().resolvePythonMethodAtPosition(heroPython(), 2, 8);
    expect(atDefinition?.methodName).toBe('onSave');
    expect(atDefinition?.filePath).toBe(heroPython());

    // 首行 character 小于方法名起始列 → 不命中;块内后续行命中
    expect(await managerRef().resolvePythonMethodAtPosition(heroPython(), 2, 0)).toBeNull();
    const insideBody = await managerRef().resolvePythonMethodAtPosition(heroPython(), 3, 0);
    expect(insideBody?.methodName).toBe('onSave');
  });

  it('returns null without an index for the python file', async () => {
    expect(await managerRef().resolvePythonMethodAtPosition('/nowhere/Foo.py', 1, 0)).toBeNull();
  });

  it('lists deduplicated outgoing calls resolved inside the index', async () => {
    const outgoing = await managerRef().getOutgoingPythonMethodCalls(heroPython(), 'onSave');
    // _pack 调用两次去重为一条;missingCall 无解析被跳过
    expect(outgoing).toHaveLength(1);
    expect(outgoing[0].methodName).toBe('_pack');
    expect(outgoing[0].filePath).toBe(heroPython());
    expect(outgoing[0].line).toBe(7);
  });

  it('returns empty outgoing calls for unknown methods or files', async () => {
    expect(await managerRef().getOutgoingPythonMethodCalls(heroPython(), 'nope')).toEqual([]);
    expect(await managerRef().getOutgoingPythonMethodCalls('/nowhere/Foo.py', 'onSave')).toEqual([]);
  });

  it('lists incoming calls with their call site positions', async () => {
    const incoming = await managerRef().getIncomingPythonMethodCalls(heroPython(), '_pack');
    expect(incoming).toHaveLength(2);
    expect(incoming.map(item => item.caller.methodName)).toEqual(['onSave', 'onSave']);
    expect(incoming.map(item => item.callLine)).toEqual([3, 4]);
  });

  it('returns empty incoming calls without an index', async () => {
    expect(await managerRef().getIncomingPythonMethodCalls('/nowhere/Foo.py', 'x')).toEqual([]);
  });
});

describe('method implementation and opening targets', () => {
  it('resolves the implementation through the python binding', async () => {
    const location = await managerRef().resolveMethodDefinition(heroPython(), 'onSave');
    expect(location).not.toBeNull();
    const implementation = await managerRef().resolveMethodImplementationByIdentity(location!.identity);
    expect(implementation?.filePath).toBe(heroPython());
    expect(implementation?.line).toBe(2);
    expect(implementation?.character).toBe(8);
  });

  it('returns null when the owner has no python implementation', async () => {
    expect(await managerRef().resolveMethodImplementation('Ghost', 'roar', 'BaseMethods')).toBeNull();
    expect(await managerRef().resolveMethodImplementation('Nope', 'x', 'BaseMethods')).toBeNull();
  });

  it('resolves a legacy implementation by entity name', async () => {
    const implementation = await managerRef().resolveMethodImplementation('Monster', 'roar', 'BaseMethods');
    expect(implementation?.filePath).toBe(p(mappingRoot(), 'scripts', 'base', 'Monster.py'));
    expect(implementation?.line).toBe(2);
  });

  it('opens the python implementation for an identity', async () => {
    const location = await managerRef().resolveMethodDefinition(heroPython(), 'onSave');
    await withOpenedFiles(async (opened, shown) => {
      const openedEditor = await managerRef().openMethodTarget(location!.identity);
      expect(openedEditor).toBe(true);
      expect(opened[0].fsPath).toBe(heroPython());
      const options = shown[0].options as { selection?: Range };
      expect(options.selection?.start).toEqual(new Position(1, 8));
    }, {});
  });

  it('opens the def file when no implementation exists', async () => {
    await withOpenedFiles(async opened => {
      const openedEditor = await managerRef().openMethodTarget('Ghost', 'roar', 'BaseMethods');
      expect(openedEditor).toBe(true);
      expect(opened[0].fsPath).toBe(p(mappingRoot(), 'scripts', 'entity_defs', 'Ghost.def'));
    }, {});
  });

  it('returns false when the editor refuses to open', async () => {
    const location = await managerRef().resolveMethodDefinition(heroPython(), 'onSave');
    await withOpenedFiles(async () => {
      const openedEditor = await managerRef().openMethodTarget(location!.identity);
      expect(openedEditor).toBe(false);
    }, undefined);
  });

  it('returns false for an incomplete legacy identity', async () => {
    expect(await managerRef().openMethodTarget('')).toBe(false);
  });

  it('opens the property definition via jumpToDef', async () => {
    await withOpenedFiles(async opened => {
      expect(await managerRef().jumpToDef(heroPython(), 'hp', 'property')).toBe(true);
      expect(opened[0].fsPath).toBe(heroDef());
    }, {});
  });

  it('returns false from jumpToDef for unknown symbols', async () => {
    expect(await managerRef().jumpToDef(heroPython(), 'nope', 'method')).toBe(false);
    expect(await managerRef().jumpToDef('/nowhere/Foo.py', 'hp', 'property')).toBe(false);
  });
});

describe('watcher and lifecycle', () => {
  it('rescans the owning entity when a python owner file changes', async () => {
    const watcher = lastFileSystemWatcher.current;
    expect(watcher).not.toBeNull();

    watcher!.fireChange(Uri.file(heroPython()));
    await tick();

    const atMethod = await managerRef().resolvePythonMethodAtPosition(heroPython(), 2, 8);
    expect(atMethod?.methodName).toBe('onSave');
  });

  it('ignores changes outside the known owner files', async () => {
    const watcher = lastFileSystemWatcher.current;
    watcher!.fireChange(Uri.file('/nowhere/Foo.py'));
    await tick();
    expect(managerRef().getMapping('Hero')).toBeDefined();
  });

  it('dispose is idempotent and keeps queries working', () => {
    managerRef().dispose();
    managerRef().dispose();
    expect(managerRef().getMapping('Hero')).toBeDefined();
  });

  it('constructs safely without a workspace folder', async () => {
    stubWorkspace.workspaceFolders = [];
    try {
      const orphan = new EntityMappingManager({ subscriptions: [] });
      await tick();
      expect(orphan.getMapping('Hero')).toBeUndefined();
      expect(await orphan.resolveMethodDefinition(heroPython(), 'onSave')).toBeNull();
      orphan.dispose();
    } finally {
      stubWorkspace.workspaceFolders = [
        { uri: Uri.file(mappingRoot()), name: 'ws', index: 0 }
      ];
    }
  });
});

// 批132:getPythonScriptRoots 的两条分支直测(经私有方法 cast 调用)。
// 真资产走 getPythonCandidates 全链已在 kbengineDemoAssets 走查里咬合;
// 这里只锁根候选本身:嵌套资产根增补、不可识别 defs 目录回落工作区链。
describe('getPythonScriptRoots', () => {
  const rootsOf = (
    workspaceRoot: string,
    owner: { kind: string; name: string; filePath: string }
  ): string[] => {
    const probe = new EntityMappingManager({ subscriptions: [] });
    try {
      return (probe as unknown as {
        getPythonScriptRoots(root: string, ref: unknown): string[];
      }).getPythonScriptRoots(workspaceRoot, owner as never);
    } finally {
      probe.dispose();
    }
  };

  it('def 在嵌套资产根的 entity_defs 下时,增补该资产 scripts 根', () => {
    const root = mappingRoot();
    const roots = rootsOf(root, {
      kind: 'entity',
      name: 'Hero',
      filePath: p(root, 'kbengine_demo_assets', 'scripts', 'entity_defs', 'Hero.def')
    });
    // 前三位保持工作区相对候选(扁平布局顺序不变),嵌套资产根只增补在末尾
    expect(roots.slice(0, 3)).toEqual([
      p(root, 'scripts'),
      p(root, 'assets', 'scripts'),
      p(root, 'server_assets', 'scripts')
    ]);
    expect(roots[3]).toBe(p(root, 'kbengine_demo_assets', 'scripts'));
  });

  it('def 不在可识别 defs 目录时,只回落三条工作区候选', () => {
    const root = mappingRoot();
    const roots = rootsOf(root, {
      kind: 'entity',
      name: 'Loner',
      filePath: p(root, 'weird', 'defs', 'Loner.def')
    });
    expect(roots).toEqual([
      p(root, 'scripts'),
      p(root, 'assets', 'scripts'),
      p(root, 'server_assets', 'scripts')
    ]);
  });
});

describe('IDE-IDX-003 实体名查询携带调用文档根', () => {
  it('A/B 同名实体由调用文件根决定,不靠最后注册者覆盖', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-mapping-dual-'));
    try {
      for (const [project, marker] of [['a', 'on_a'], ['b', 'on_b']] as Array<[string, string]>) {
        write(root, `${project}/scripts/entities.xml`, '<root>\n  <Hero hasBase="true"/>\n</root>');
        write(root, `${project}/scripts/entity_defs/Hero.def`,
          `<root>\n  <BaseMethods>\n    <${marker}/>\n  </BaseMethods>\n</root>`);
        write(root, `${project}/scripts/base/Hero.py`,
          `class Hero(object):\n    def ${marker}(self):\n        pass\n`);
      }
      const originalFolders = stubWorkspace.workspaceFolders;
      const originalFind = stubWorkspace.findFiles;
      // 收窄后每 folder 各自收窄到自己的 scripts(2026-11-23):双资产工作区
      // 建模为双 folder(root/a 与 root/b 各有 scripts),单 folder 根下无
      // scripts 不贡献扫描根,双根索引无从建起
      stubWorkspace.workspaceFolders = [
        { uri: Uri.file(p(root, 'a')), name: 'a', index: 0 },
        { uri: Uri.file(p(root, 'b')), name: 'b', index: 1 }
      ];
      stubWorkspace.findFiles = async () => {
        const results: Uri[] = [];
        const walk = (dir: string) => {
          for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = p(dir, entry.name);
            if (entry.isDirectory()) { walk(full); }
            else if (entry.name.endsWith('.def')) { results.push(Uri.file(full)); }
          }
        };
        walk(root);
        return results;
      };
      const manager = new EntityMappingManager({ subscriptions: [] });
      try {
        // 同名实体在名字槽位只占一格,按 def 文件粒度等两份都建好
        const indexCount = (): number =>
          (manager as unknown as { mappingIndexesByRoot: Map<string, unknown> }).mappingIndexesByRoot.size;
        await until(() => indexCount() >= 2, 'dual-root scan');
        // 类查询显式携带调用文件根:A 根调用拿 A 的 def,B 根调用拿 B 的 def
        const fromA = await manager.resolveMethodDefinitionForClass(
          'Hero', 'on_a', undefined, p(root, 'a', 'scripts', 'base', 'Hero.py')
        );
        expect(fromA).toMatchObject({ defFile: p(root, 'a', 'scripts', 'entity_defs', 'Hero.def') });
        const fromB = await manager.resolveMethodDefinitionForClass(
          'Hero', 'on_b', undefined, p(root, 'b', 'scripts', 'base', 'Hero.py')
        );
        expect(fromB).toMatchObject({ defFile: p(root, 'b', 'scripts', 'entity_defs', 'Hero.def') });
        // 反向不串根:A 根查 B 独有方法 → null
        const wrongFromA = await manager.resolveMethodDefinitionForClass(
          'Hero', 'on_b', undefined, p(root, 'a', 'scripts', 'base', 'Hero.py')
        );
        expect(wrongFromA).toBeNull();
      } finally {
        manager.dispose();
        stubWorkspace.workspaceFolders = originalFolders;
        stubWorkspace.findFiles = originalFind;
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('IDE-IDX-005 保存共享脚本刷新全部依赖实体', () => {
  it('Shared.py 变更后 A/B 行号与绑定均更新,未依赖实体 C 不刷新', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-mapping-shared-'));
    try {
      write(root, 'scripts/entities.xml',
        '<root>\n  <A hasBase="true"/>\n  <B hasBase="true"/>\n  <C hasBase="true"/>\n</root>');
      // A/B 同引接口 Shared(共享 owner 脚本);C 不引用
      for (const entity of ['A', 'B']) {
        write(root, `scripts/entity_defs/${entity}.def`, [
          '<root>',
          '  <Interfaces>',
          '    <interface>Shared</interface>',
          '  </Interfaces>',
          '  <BaseMethods>',
          `    <on${entity}/>`,
          '  </BaseMethods>',
          '</root>'
        ].join('\n'));
        write(root, `scripts/base/${entity}.py`,
          `class ${entity}(object):\n    def on${entity}(self):\n        pass\n`);
      }
      write(root, 'scripts/entity_defs/C.def',
        '<root>\n  <BaseMethods>\n    <onC/>\n  </BaseMethods>\n</root>');
      write(root, 'scripts/base/C.py', 'class C(object):\n    def onC(self):\n        pass\n');
      write(root, 'scripts/entity_defs/interfaces/Shared.def',
        '<root>\n  <BaseMethods>\n    <onShared/>\n    <onExtra/>\n  </BaseMethods>\n</root>');
      // base/interfaces 形态:inferMethodSection 推得 BaseMethods,接口绑定键可命中
      const sharedPy = p(root, 'scripts', 'base', 'interfaces', 'Shared.py');
      write(root, 'scripts/base/interfaces/Shared.py',
        'class Shared(object):\n    def onShared(self):\n        pass\n');

      const originalFolders = stubWorkspace.workspaceFolders;
      const originalFind = stubWorkspace.findFiles;
      stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'shared', index: 0 }];
      stubWorkspace.findFiles = async () => {
        const results: Uri[] = [];
        const walk = (dir: string) => {
          for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = p(dir, entry.name);
            if (entry.isDirectory()) { walk(full); }
            else if (entry.name.endsWith('.def')) { results.push(Uri.file(full)); }
          }
        };
        walk(root);
        return results;
      };
      const manager = new EntityMappingManager({ subscriptions: [] });
      try {
        interface MethodEntry { methodName: string; filePath: string; line: number; binding?: unknown }
        const indexes = (): Map<string, { pythonMethods: MethodEntry[] }> =>
          (manager as unknown as { mappingIndexes: Map<string, { pythonMethods: MethodEntry[] }> }).mappingIndexes;
        await until(() => indexes().size >= 3, 'shared-fixture scan');
        const sharedMethod = (entity: string, name: string): MethodEntry | undefined =>
          indexes().get(entity)?.pythonMethods.find(method =>
            method.methodName === name && method.filePath === sharedPy);

        // 基线:onShared 行 2 且已绑定;onExtra 尚无实现(v1 无该方法)
        expect(sharedMethod('A', 'onShared')).toMatchObject({ line: 2, binding: expect.anything() });
        expect(sharedMethod('B', 'onShared')).toMatchObject({ line: 2, binding: expect.anything() });
        expect(sharedMethod('A', 'onExtra')).toBeUndefined();
        const cIndexBefore = indexes().get('C');
        const missesBefore = manager.getDefParseCacheStats().misses;

        // 保存 Shared.py:头部垫三行(onShared 2→6)并补 onExtra 实现
        write(root, 'scripts/base/interfaces/Shared.py', [
          '# pad 1',
          '# pad 2',
          '# pad 3',
          '',
          'class Shared(object):',
          '    def onShared(self):',
          '        pass',
          '',
          '    def onExtra(self):',
          '        pass',
          ''
        ].join('\n'));
        (manager as unknown as { handlePythonFileChanged(file: string): void })
          .handlePythonFileChanged(sharedPy);

        // A/B 都要翻新:等最后注册的 B 也拿到新行号
        await until(() => sharedMethod('B', 'onShared')?.line === 6, 'B shared reparse');
        expect(sharedMethod('A', 'onShared')).toMatchObject({ line: 6, binding: expect.anything() });
        expect(sharedMethod('B', 'onShared')).toMatchObject({ line: 6, binding: expect.anything() });
        // 绑定表同步翻新:v2 新增的 onExtra 实现两实体都挂上绑定
        expect(sharedMethod('A', 'onExtra')).toMatchObject({ line: 9, binding: expect.anything() });
        expect(sharedMethod('B', 'onExtra')).toMatchObject({ line: 9, binding: expect.anything() });
        // 未依赖实体不刷新:索引对象原引用保留,且只发生 A/B 两次重解析
        expect(indexes().get('C')).toBe(cIndexBefore);
        expect(manager.getDefParseCacheStats().misses).toBe(missesBefore + 2);
      } finally {
        manager.dispose();
        stubWorkspace.workspaceFolders = originalFolders;
        stubWorkspace.findFiles = originalFind;
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 20000);
});

describe('IDE-IDX-008 删除同名胜者保留其他根实体', () => {
  it('移除 B 的 Hero 后 A 的 Hero 按名字/按 A 根均可查,不被连坐', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-mapping-winner-'));
    try {
      for (const [project, marker] of [['a', 'on_a'], ['b', 'on_b']] as Array<[string, string]>) {
        write(root, `${project}/scripts/entities.xml`, '<root>\n  <Hero hasBase="true"/>\n</root>');
        write(root, `${project}/scripts/entity_defs/Hero.def`,
          `<root>\n  <BaseMethods>\n    <${marker}/>\n  </BaseMethods>\n</root>`);
        write(root, `${project}/scripts/base/Hero.py`,
          `class Hero(object):\n    def ${marker}(self):\n        pass\n`);
      }
      const aDef = p(root, 'a', 'scripts', 'entity_defs', 'Hero.def');
      const bDef = p(root, 'b', 'scripts', 'entity_defs', 'Hero.def');
      const aHeroPy = p(root, 'a', 'scripts', 'base', 'Hero.py');
      const bHeroPy = p(root, 'b', 'scripts', 'base', 'Hero.py');
      const originalFolders = stubWorkspace.workspaceFolders;
      const originalFind = stubWorkspace.findFiles;
      // 收窄后每 folder 各自收窄到自己的 scripts(同 IDE-IDX-003 双资产建模)
      stubWorkspace.workspaceFolders = [
        { uri: Uri.file(p(root, 'a')), name: 'a', index: 0 },
        { uri: Uri.file(p(root, 'b')), name: 'b', index: 1 }
      ];
      stubWorkspace.findFiles = async () => {
        const results: Uri[] = [];
        const walk = (dir: string) => {
          for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = p(dir, entry.name);
            if (entry.isDirectory()) { walk(full); }
            else if (entry.name.endsWith('.def')) { results.push(Uri.file(full)); }
          }
        };
        walk(root);
        return results;
      };
      const manager = new EntityMappingManager({ subscriptions: [] });
      try {
        const rootIndexes = (): Map<string, unknown> =>
          (manager as unknown as { mappingIndexesByRoot: Map<string, unknown> }).mappingIndexesByRoot;
        await until(() => rootIndexes().size >= 2, 'dual-root scan');
        const fromA = await manager.resolveMethodDefinitionForClass('Hero', 'on_a', undefined, aHeroPy);
        expect(fromA).toMatchObject({ defFile: aDef });

        // 删 B 的 Hero.def:磁盘移除 + def watcher delete 事件
        fs.rmSync(bDef);
        (manager as unknown as { defWatcher: { fireDelete: (uri: Uri) => void } })
          .defWatcher.fireDelete(Uri.file(bDef));
        await until(() => rootIndexes().size === 1, 'B def removal');

        // A 根查询不受连坐
        const fromAAfter = await manager.resolveMethodDefinitionForClass('Hero', 'on_a', undefined, aHeroPy);
        expect(fromAAfter).toMatchObject({ defFile: aDef });
        // 名字维度:同名胜者重选到 A,名字槽不空
        expect(manager.getMapping('Hero')).toMatchObject({ defFile: aDef });
        expect(
          (manager as unknown as { semanticIndex: { getEntityDefFile: (name: string) => string | null } })
            .semanticIndex.getEntityDefFile('Hero')
        ).toBe(normalizeFileIdentity(aDef));
        // B 真删干净:B 根查 B 独有方法 → null
        expect(await manager.resolveMethodDefinitionForClass('Hero', 'on_b', undefined, bHeroPy)).toBeNull();
      } finally {
        manager.dispose();
        stubWorkspace.workspaceFolders = originalFolders;
        stubWorkspace.findFiles = originalFind;
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 20000);
});

describe('IDE-IDX-012 全部工作区根 def watcher', () => {
  it('第二根 def 变更:实体映射与依赖失效均可观察,第一根不动', async () => {
    const wsA = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-ws-a-'));
    const wsB = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-ws-b-'));
    try {
      write(wsA, 'scripts/entity_defs/HeroA.def',
        '<root>\n  <BaseMethods>\n    <onA/>\n  </BaseMethods>\n</root>');
      write(wsB, 'scripts/entity_defs/HeroB.def',
        '<root>\n  <BaseMethods>\n    <onB/>\n  </BaseMethods>\n</root>');
      // B 根内的父子依赖:父 def 变更要连坐失效子实体(依赖失效可观察)
      write(wsB, 'scripts/entity_defs/MonsterB.def',
        '<root>\n  <Parent>HeroB</Parent>\n  <BaseMethods>\n    <roar/>\n  </BaseMethods>\n</root>');
      const heroBDef = p(wsB, 'scripts', 'entity_defs', 'HeroB.def');

      const originalFolders = stubWorkspace.workspaceFolders;
      const originalFind = stubWorkspace.findFiles;
      const originalWatcher = stubWorkspace.createFileSystemWatcher;
      stubWorkspace.workspaceFolders = [
        { uri: Uri.file(wsA), name: 'wsA', index: 0 },
        { uri: Uri.file(wsB), name: 'wsB', index: 1 }
      ];
      stubWorkspace.findFiles = async () => {
        const results: Uri[] = [];
        for (const base of [wsA, wsB]) {
          const walk = (dir: string) => {
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
              const full = p(dir, entry.name);
              if (entry.isDirectory()) { walk(full); }
              else if (entry.name.endsWith('.def')) { results.push(Uri.file(full)); }
            }
          };
          walk(base);
        }
        return results;
      };
      // 记 pattern → watcher:按 pattern 断言第二根有自己的 def watcher
      interface StubWatcher { fireChange(uri: Uri): void; fireCreate(uri: Uri): void; fireDelete(uri: Uri): void }
      const watchersByPattern = new Map<string, StubWatcher>();
      stubWorkspace.createFileSystemWatcher = ((pattern: string) => {
        const change: Array<(uri: Uri) => void> = [];
        const create: Array<(uri: Uri) => void> = [];
        const remove: Array<(uri: Uri) => void> = [];
        const watcher: StubWatcher = {
          fireChange: (uri: Uri) => change.forEach(fn => fn(uri)),
          fireCreate: (uri: Uri) => create.forEach(fn => fn(uri)),
          fireDelete: (uri: Uri) => remove.forEach(fn => fn(uri))
        };
        watchersByPattern.set(watcherPatternKey(pattern), watcher);
        return {
          onDidChange(listener: (uri: Uri) => void) { change.push(listener); return { dispose: () => void 0 }; },
          onDidCreate(listener: (uri: Uri) => void) { create.push(listener); return { dispose: () => void 0 }; },
          onDidDelete(listener: (uri: Uri) => void) { remove.push(listener); return { dispose: () => void 0 }; },
          dispose: () => void 0
        } as never;
      }) as never;

      const manager = new EntityMappingManager({ subscriptions: [] });
      try {
        const rootIndexes = (): Map<string, unknown> =>
          (manager as unknown as { mappingIndexesByRoot: Map<string, unknown> }).mappingIndexesByRoot;
        await until(() => rootIndexes().size >= 3, 'two-folder scan');
        // WIN-3:根索引键走 normalizeFileIdentity(win32 盘符路径全小写),
        // 大小写敏感的 endsWith 在 Windows 找不到键
        const aKey = [...rootIndexes().keys()].find(key => key.toLowerCase().endsWith('heroa.def')) as string;
        const aIndexBefore = rootIndexes().get(aKey);

        // 第二根必须有自己的 def watcher(红点:当前只挂第一根)
        const wsBDefPattern = watcherPatternKey(new RelativePattern(wsB, '**/*.def'));
        const wsBDefWatcher = watchersByPattern.get(wsBDefPattern);
        expect(wsBDefWatcher).toBeDefined();

        // 父 def 变更:新增 onNew 方法
        write(wsB, 'scripts/entity_defs/HeroB.def',
          '<root>\n  <BaseMethods>\n    <onB/>\n    <onNew/>\n  </BaseMethods>\n</root>');
        wsBDefWatcher!.fireChange(Uri.file(heroBDef));

        // 实体映射失效可观察:父自身定向重解析拿到新方法
        await until(async () => !!(await manager.resolveMethodDefinitionForClass('HeroB', 'onNew')),
          'parent reparse with onNew');
        // 依赖失效可观察:子实体按需重建后继承父新增方法
        const childNew = await manager.resolveMethodDefinitionForClass('MonsterB', 'onNew');
        expect(childNew).not.toBeNull();
        // 第一根不动:索引对象原引用保留
        expect(rootIndexes().get(aKey)).toBe(aIndexBefore);
      } finally {
        manager.dispose();
        stubWorkspace.createFileSystemWatcher = originalWatcher;
        stubWorkspace.workspaceFolders = originalFolders;
        stubWorkspace.findFiles = originalFind;
      }
    } finally {
      fs.rmSync(wsA, { recursive: true, force: true });
      fs.rmSync(wsB, { recursive: true, force: true });
    }
  }, 20000);
});

describe('IDE-IDX-013 全部工作区根类型 watcher', () => {
  it('第二根 types.xml 更新后快照失效,下次查询得新值', async () => {
    const wsA = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-type-a-'));
    const wsB = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-type-b-'));
    try {
      write(wsA, 'scripts/entity_defs/types.xml', '<root>\n  <A_ITEM>UINT8</A_ITEM>\n</root>');
      write(wsB, 'scripts/entity_defs/types.xml', '<root>\n  <B_ITEM>UINT16</B_ITEM>\n</root>');
      const bTypesXml = p(wsB, 'scripts', 'entity_defs', 'types.xml');

      const originalFolders = stubWorkspace.workspaceFolders;
      const originalFind = stubWorkspace.findFiles;
      const originalWatcher = stubWorkspace.createFileSystemWatcher;
      stubWorkspace.workspaceFolders = [
        { uri: Uri.file(wsA), name: 'wsA', index: 0 },
        { uri: Uri.file(wsB), name: 'wsB', index: 1 }
      ];
      stubWorkspace.findFiles = (async () => []) as typeof stubWorkspace.findFiles;
      interface StubWatcher { fireChange(uri: Uri): void; fireCreate(uri: Uri): void; fireDelete(uri: Uri): void }
      const watchersByPattern = new Map<string, StubWatcher>();
      stubWorkspace.createFileSystemWatcher = ((pattern: string) => {
        const change: Array<(uri: Uri) => void> = [];
        const create: Array<(uri: Uri) => void> = [];
        const remove: Array<(uri: Uri) => void> = [];
        const watcher: StubWatcher = {
          fireChange: (uri: Uri) => change.forEach(fn => fn(uri)),
          fireCreate: (uri: Uri) => create.forEach(fn => fn(uri)),
          fireDelete: (uri: Uri) => remove.forEach(fn => fn(uri))
        };
        watchersByPattern.set(watcherPatternKey(pattern), watcher);
        return {
          onDidChange(listener: (uri: Uri) => void) { change.push(listener); return { dispose: () => void 0 }; },
          onDidCreate(listener: (uri: Uri) => void) { create.push(listener); return { dispose: () => void 0 }; },
          onDidDelete(listener: (uri: Uri) => void) { remove.push(listener); return { dispose: () => void 0 }; },
          dispose: () => void 0
        } as never;
      }) as never;

      const manager = new EntityMappingManager({ subscriptions: [] });
      try {
        await manager.waitForInitialScan();
        // 基线:两根自定义类型各按各自 types.xml 解析(快照建好)
        expect(resolveEntityAnnotationType(wsA, 'A_ITEM')).toBe('int');
        expect(resolveEntityAnnotationType(wsB, 'B_ITEM')).toBe('int');

        // 第二根 types.xml 更新为 STRING
        write(wsB, 'scripts/entity_defs/types.xml', '<root>\n  <B_ITEM>STRING</B_ITEM>\n</root>');
        const wsBTypesPattern = watcherPatternKey(new RelativePattern(wsB, '**/{types,alias}.xml'));
        const wsBTypesWatcher = watchersByPattern.get(wsBTypesPattern);
        // 红点:当前类型 watcher 只挂首根,第二根无 watcher 可触发
        expect(wsBTypesWatcher).toBeDefined();
        wsBTypesWatcher!.fireChange(Uri.file(bTypesXml));

        // 快照失效:下次查询读盘重建,B 根得新值,A 根不受影响
        expect(resolveEntityAnnotationType(wsB, 'B_ITEM')).toBe('str');
        expect(resolveEntityAnnotationType(wsA, 'A_ITEM')).toBe('int');
      } finally {
        manager.dispose();
        stubWorkspace.createFileSystemWatcher = originalWatcher;
        stubWorkspace.workspaceFolders = originalFolders;
        stubWorkspace.findFiles = originalFind;
      }
    } finally {
      fs.rmSync(wsA, { recursive: true, force: true });
      fs.rmSync(wsB, { recursive: true, force: true });
    }
  }, 20000);
});

describe('IDE-IDX-014 切换 assetsRoot 重建实体 watcher', () => {
  it('旧外部根 watcher 释放,新根更新能触发维护', async () => {
    const wsA = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-extws-'));
    const extA = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-exta-'));
    const extB = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-extb-'));
    try {
      write(wsA, 'scripts/entity_defs/HeroA.def',
        '<root>\n  <BaseMethods>\n    <onA/>\n  </BaseMethods>\n</root>');
      write(extA, 'scripts/entity_defs/HeroExtA.def',
        '<root>\n  <BaseMethods>\n    <onX/>\n  </BaseMethods>\n</root>');
      write(extB, 'scripts/entity_defs/HeroExtB.def',
        '<root>\n  <BaseMethods>\n    <onY/>\n  </BaseMethods>\n</root>');
      const aDef = p(extA, 'scripts', 'entity_defs', 'HeroExtA.def');
      const bDef = p(extB, 'scripts', 'entity_defs', 'HeroExtB.def');

      const originalFolders = stubWorkspace.workspaceFolders;
      const originalFind = stubWorkspace.findFiles;
      const originalWatcher = stubWorkspace.createFileSystemWatcher;
      stubWorkspace.workspaceFolders = [{ uri: Uri.file(wsA), name: 'wsA', index: 0 }];
      stubWorkspace.findFiles = async () => {
        const results: Uri[] = [];
        const walk = (dir: string) => {
          for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = p(dir, entry.name);
            if (entry.isDirectory()) { walk(full); }
            else if (entry.name.endsWith('.def')) { results.push(Uri.file(full)); }
          }
        };
        walk(wsA);
        return results;
      };
      interface StubWatcher { fireChange(uri: Uri): void; fireCreate(uri: Uri): void; fireDelete(uri: Uri): void }
      const watchersByPattern = new Map<string, StubWatcher>();
      stubWorkspace.createFileSystemWatcher = ((pattern: string) => {
        const change: Array<(uri: Uri) => void> = [];
        const create: Array<(uri: Uri) => void> = [];
        const remove: Array<(uri: Uri) => void> = [];
        watchersByPattern.set(watcherPatternKey(pattern), {
          fireChange: (uri: Uri) => change.forEach(fn => fn(uri)),
          fireCreate: (uri: Uri) => create.forEach(fn => fn(uri)),
          fireDelete: (uri: Uri) => remove.forEach(fn => fn(uri))
        });
        return {
          onDidChange(listener: (uri: Uri) => void) { change.push(listener); return { dispose: () => void 0 }; },
          onDidCreate(listener: (uri: Uri) => void) { create.push(listener); return { dispose: () => void 0 }; },
          onDidDelete(listener: (uri: Uri) => void) { remove.push(listener); return { dispose: () => void 0 }; },
          dispose: () => { change.length = 0; create.length = 0; remove.length = 0; }
        } as never;
      }) as never;
      configurationOverrides.set('kbengine', { assetsRoot: extA });

      const manager = new EntityMappingManager({ subscriptions: [] });
      try {
        await manager.waitForInitialScan();
        const rootIndexes = (): Map<string, unknown> =>
          (manager as unknown as { mappingIndexesByRoot: Map<string, unknown> }).mappingIndexesByRoot;
        // WIN-3:根索引键走 normalizeFileIdentity(win32 盘符路径全小写),
        // 大小写敏感的 endsWith 在 Windows 找不到键
        // 2026-11-23 收窄:assetsRoot=extA(外部)时只扫 extA/scripts,workspace
        // 的 wsA/scripts/HeroA.def 不入索引(workspace 腿零产出)——断言改指外部根。
        const aKey = [...rootIndexes().keys()].find(key => key.toLowerCase().endsWith('heroexta.def')) as string;
        const aIndexBefore = rootIndexes().get(aKey);
        expect(aIndexBefore).toBeDefined();

        // 启动时外部根 extA 三件套已挂(2026-11-23 收窄:外部扫描根 =
        // assetsRoot/scripts,watcher 挂 scripts 子根而非整 assetsRoot)
        const extADefPattern = watcherPatternKey(new RelativePattern(path.join(extA, 'scripts'), '**/*.def'));
        const oldExtADef = watchersByPattern.get(extADefPattern);
        expect(oldExtADef).toBeDefined();

        // 切换 assetsRoot → extB 后重建外部 watcher(红点:方法缺失)
        configurationOverrides.set('kbengine', { assetsRoot: extB });
        resetScanRootCache();
        const refresh = (manager as unknown as { refreshExternalRootWatchers?: () => void })
          .refreshExternalRootWatchers;
        expect(typeof refresh).toBe('function');
        refresh!.call(manager);

        // 新根三件套已挂(新对象,不是旧 watcher 复用;根同收窄到 scripts)
        const extBDefWatcher = watchersByPattern.get(watcherPatternKey(new RelativePattern(path.join(extB, 'scripts'), '**/*.def')));
        expect(extBDefWatcher).toBeDefined();
        expect(watchersByPattern.get(watcherPatternKey(new RelativePattern(path.join(extB, 'scripts'), '**/*.py')))).toBeDefined();
        expect(watchersByPattern.get(watcherPatternKey(new RelativePattern(path.join(extB, 'scripts'), '**/{types,alias}.xml')))).toBeDefined();

        // 旧外部根 watcher 已释放:fire 事件不再触达维护(工作区实体不动)
        oldExtADef!.fireDelete(Uri.file(aDef));
        await new Promise(resolve => setImmediate(resolve));
        expect(rootIndexes().get(aKey)).toBe(aIndexBefore);

        // 新根更新能触发维护:extB 的 def 变更建出映射
        extBDefWatcher!.fireChange(Uri.file(bDef));
        await until(() => !!manager.getMapping('HeroExtB'), 'external root B def maintenance');
      } finally {
        manager.dispose();
        stubWorkspace.createFileSystemWatcher = originalWatcher;
        stubWorkspace.workspaceFolders = originalFolders;
        stubWorkspace.findFiles = originalFind;
        configurationOverrides.delete('kbengine');
        resetScanRootCache();
      }
    } finally {
      fs.rmSync(wsA, { recursive: true, force: true });
      fs.rmSync(extA, { recursive: true, force: true });
      fs.rmSync(extB, { recursive: true, force: true });
    }
  }, 20000);
});

describe('IDE-IDX-015 移除根摘除该根全部索引记录', () => {
  it('移除 B 根后 B 的实体/owner/类型不可查,A 保留', async () => {
    const wsA = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-rm-a-'));
    const wsB = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-rm-b-'));
    try {
      write(wsA, 'scripts/entity_defs/HeroA.def',
        '<root>\n  <BaseMethods>\n    <onA/>\n  </BaseMethods>\n</root>');
      write(wsA, 'scripts/base/HeroA.py', 'class HeroA(object):\n    def onA(self):\n        pass\n');
      write(wsA, 'scripts/entity_defs/types.xml', '<root>\n  <A_ITEM>UINT8</A_ITEM>\n</root>');
      write(wsB, 'scripts/entity_defs/HeroB.def',
        '<root>\n  <BaseMethods>\n    <onB/>\n  </BaseMethods>\n</root>');
      write(wsB, 'scripts/base/HeroB.py', 'class HeroB(object):\n    def onB(self):\n        pass\n');
      write(wsB, 'scripts/entity_defs/types.xml', '<root>\n  <B_ITEM>UINT16</B_ITEM>\n</root>');
      const aDef = p(wsA, 'scripts', 'entity_defs', 'HeroA.def');
      const aHeroPy = p(wsA, 'scripts', 'base', 'HeroA.py');
      const bHeroPy = p(wsB, 'scripts', 'base', 'HeroB.py');

      const originalFolders = stubWorkspace.workspaceFolders;
      const originalFind = stubWorkspace.findFiles;
      stubWorkspace.workspaceFolders = [
        { uri: Uri.file(wsA), name: 'wsA', index: 0 },
        { uri: Uri.file(wsB), name: 'wsB', index: 1 }
      ];
      stubWorkspace.findFiles = async () => {
        const results: Uri[] = [];
        for (const base of [wsA, wsB]) {
          const walk = (dir: string) => {
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
              const full = p(dir, entry.name);
              if (entry.isDirectory()) { walk(full); }
              else if (entry.name.endsWith('.def')) { results.push(Uri.file(full)); }
            }
          };
          walk(base);
        }
        return results;
      };

      const manager = new EntityMappingManager({ subscriptions: [] });
      try {
        const rootIndexes = (): Map<string, unknown> =>
          (manager as unknown as { mappingIndexesByRoot: Map<string, unknown> }).mappingIndexesByRoot;
        await until(() => rootIndexes().size >= 2, 'two-folder scan');
        // 类型快照:两根各建一份
        const countBefore = getSemanticIndex().getTypeRegistrySnapshotCount();
        expect(resolveEntityAnnotationType(wsA, 'A_ITEM')).toBe('int');
        expect(resolveEntityAnnotationType(wsB, 'B_ITEM')).toBe('int');
        expect(getSemanticIndex().getTypeRegistrySnapshotCount()).toBe(countBefore + 2);

        // 工作区移除 B 根:文件夹列表与 findFiles 可见面同步收窄(与生产
        // 语义一致——VS Code findFiles 只见现存根)(红点:removeRoot 方法缺失)
        stubWorkspace.workspaceFolders = [{ uri: Uri.file(wsA), name: 'wsA', index: 0 }];
        stubWorkspace.findFiles = async () => {
          const results: Uri[] = [];
          const walk = (dir: string) => {
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
              const full = p(dir, entry.name);
              if (entry.isDirectory()) { walk(full); }
              else if (entry.name.endsWith('.def')) { results.push(Uri.file(full)); }
            }
          };
          walk(wsA);
          return results;
        };
        resetScanRootCache();
        const removeRoot = (manager as unknown as { removeRoot?: (root: string) => void }).removeRoot;
        expect(typeof removeRoot).toBe('function');
        removeRoot!.call(manager, wsB);

        // B 实体不可查(名字槽/byRoot 全摘)
        expect(manager.getMapping('HeroB')).toBeUndefined();
        // B owner 不可查(owner 反查与实体名回落都断)
        expect(manager.getMappingForPythonFile(bHeroPy)).toBeUndefined();
        // B 类查询不可查(按 B 根调用)
        expect(await manager.resolveMethodDefinitionForClass('HeroB', 'onB', undefined, bHeroPy)).toBeNull();
        // B 类型快照已摘除(计数回落,只剩 A 一份)
        expect(getSemanticIndex().getTypeRegistrySnapshotCount()).toBe(countBefore + 1);
        // A 全保留
        expect(manager.getMapping('HeroA')).toBeDefined();
        expect(manager.getMappingForPythonFile(aHeroPy)).toBeDefined();
        expect(await manager.resolveMethodDefinitionForClass('HeroA', 'onA', undefined, aHeroPy))
          .toMatchObject({ defFile: aDef });
        expect(resolveEntityAnnotationType(wsA, 'A_ITEM')).toBe('int');
      } finally {
        manager.dispose();
        stubWorkspace.workspaceFolders = originalFolders;
        stubWorkspace.findFiles = originalFind;
        resetScanRootCache();
      }
    } finally {
      fs.rmSync(wsA, { recursive: true, force: true });
      fs.rmSync(wsB, { recursive: true, force: true });
    }
  }, 20000);
});

describe('IDE-IDX-016 旧根在途任务无法回写', () => {
  it('扫描在途时移除 B,晚到结果不重新登记该根', async () => {
    const wsA = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-inflight-a-'));
    const wsB = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-inflight-b-'));
    try {
      write(wsA, 'scripts/entity_defs/HeroA.def',
        '<root>\n  <BaseMethods>\n    <onA/>\n  </BaseMethods>\n</root>');
      write(wsA, 'scripts/base/HeroA.py', 'class HeroA(object):\n    def onA(self):\n        pass\n');
      write(wsB, 'scripts/entity_defs/HeroB.def',
        '<root>\n  <BaseMethods>\n    <onB/>\n  </BaseMethods>\n</root>');
      write(wsB, 'scripts/base/HeroB.py', 'class HeroB(object):\n    def onB(self):\n        pass\n');

      const originalFolders = stubWorkspace.workspaceFolders;
      const originalFind = stubWorkspace.findFiles;
      stubWorkspace.workspaceFolders = [
        { uri: Uri.file(wsA), name: 'wsA', index: 0 },
        { uri: Uri.file(wsB), name: 'wsB', index: 1 }
      ];
      const walkBoth = (): Uri[] => {
        const results: Uri[] = [];
        for (const base of [wsA, wsB]) {
          const walk = (dir: string) => {
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
              const full = p(dir, entry.name);
              if (entry.isDirectory()) { walk(full); }
              else if (entry.name.endsWith('.def')) { results.push(Uri.file(full)); }
            }
          };
          walk(base);
        }
        return results;
      };
      // 发现快照在进闸门前取好(模型:清单已交给扫描,批执行窗口用闸门卡住)
      let releaseDiscovery!: () => void;
      const discoveryGate = new Promise<void>(resolve => { releaseDiscovery = resolve; });
      let discoveryEntered = false;
      stubWorkspace.findFiles = (async () => {
        const snapshot = walkBoth();
        discoveryEntered = true;
        await discoveryGate;
        return snapshot;
      }) as typeof stubWorkspace.findFiles;

      const manager = new EntityMappingManager({ subscriptions: [] });
      try {
        await until(() => discoveryEntered, 'discovery snapshot taken');
        // 扫描在途(B 的 def 已进扫描清单):移除 B 根
        stubWorkspace.workspaceFolders = [{ uri: Uri.file(wsA), name: 'wsA', index: 0 }];
        resetScanRootCache();
        manager.removeRoot(wsB);
        releaseDiscovery();
        await manager.waitForInitialScan();
        await new Promise(resolve => setImmediate(resolve));

        // 晚到的 B 解析结果不得回写:名字槽与 byRoot 都不见 HeroB
        expect(manager.getMapping('HeroB')).toBeUndefined();
        const rootIndexes = (): Map<string, unknown> =>
          (manager as unknown as { mappingIndexesByRoot: Map<string, unknown> }).mappingIndexesByRoot;
        expect([...rootIndexes().keys()].some(key => key.endsWith('HeroB.def'))).toBe(false);
        // A 照常建好
        expect(manager.getMapping('HeroA')).toBeDefined();
      } finally {
        manager.dispose();
        stubWorkspace.workspaceFolders = originalFolders;
        stubWorkspace.findFiles = originalFind;
        resetScanRootCache();
      }
    } finally {
      fs.rmSync(wsA, { recursive: true, force: true });
      fs.rmSync(wsB, { recursive: true, force: true });
    }
  }, 20000);
});

describe('KR-AUD-25 根重加入解除拉黑(removedRootKeys 过期)', () => {
  it('移除 B → 未重加入前拦截保持 → 重加入重登记后 B 索引恢复', async () => {
    const wsA = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-rejoin-a-'));
    const wsB = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-rejoin-b-'));
    try {
      write(wsA, 'scripts/entity_defs/HeroA.def',
        '<root>\n  <BaseMethods>\n    <onA/>\n  </BaseMethods>\n</root>');
      write(wsA, 'scripts/base/HeroA.py', 'class HeroA(object):\n    def onA(self):\n        pass\n');
      write(wsB, 'scripts/entity_defs/HeroB.def',
        '<root>\n  <BaseMethods>\n    <onB/>\n  </BaseMethods>\n</root>');
      write(wsB, 'scripts/base/HeroB.py', 'class HeroB(object):\n    def onB(self):\n        pass\n');
      const bDef = p(wsB, 'scripts', 'entity_defs', 'HeroB.def');
      const bHeroPy = p(wsB, 'scripts', 'base', 'HeroB.py');

      const originalFolders = stubWorkspace.workspaceFolders;
      const originalFind = stubWorkspace.findFiles;
      const walkRoots = (roots: string[]): Uri[] => {
        const results: Uri[] = [];
        for (const base of roots) {
          const walk = (dir: string) => {
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
              const full = p(dir, entry.name);
              if (entry.isDirectory()) { walk(full); }
              else if (entry.name.endsWith('.def')) { results.push(Uri.file(full)); }
            }
          };
          walk(base);
        }
        return results;
      };
      stubWorkspace.workspaceFolders = [
        { uri: Uri.file(wsA), name: 'wsA', index: 0 },
        { uri: Uri.file(wsB), name: 'wsB', index: 1 }
      ];
      stubWorkspace.findFiles = async () => walkRoots([wsA, wsB]);

      const manager = new EntityMappingManager({ subscriptions: [] });
      try {
        const rootIndexes = (): Map<string, unknown> =>
          (manager as unknown as { mappingIndexesByRoot: Map<string, unknown> }).mappingIndexesByRoot;
        // 生产在根集变化(generation 前进)后的冷查询会触发同一重扫入口;
        // 测试直调以确定性复现「重加入后的下一轮全量扫描」。
        const rescan = (manager as unknown as { scanEntityMappings(): Promise<void> })
          .scanEntityMappings.bind(manager);
        await until(() => rootIndexes().size >= 2, 'two-folder scan');
        expect(manager.getMapping('HeroB')).toBeDefined();

        // 移除 B:整根摘除 + 拉黑(IDE-IDX-015/016 语义不变)。2026-11-23 收窄后
        // 登记根身份 = {folder}/scripts(扫描根),removeRoot 按扫描根身份
        // (生产侧 getExternalScanRoots/rootRemovals 同口径)——黑名单键与重登记
        // 键同身份,重加入才能解除拉黑。
        stubWorkspace.workspaceFolders = [{ uri: Uri.file(wsA), name: 'wsA', index: 0 }];
        stubWorkspace.findFiles = async () => walkRoots([wsA]);
        resetScanRootCache();
        manager.removeRoot(path.join(wsB, 'scripts'));
        expect(manager.getMapping('HeroB')).toBeUndefined();
        // B 未重加入:重扫(A 单根)不得解除拉黑——只解除「重新登记」的根
        await rescan();
        expect(manager.getMapping('HeroB')).toBeUndefined();

        // 重加入 B(即验收的 A→B→A 根切换回归段):根重新登记即解除拉黑
        stubWorkspace.workspaceFolders = [
          { uri: Uri.file(wsA), name: 'wsA', index: 0 },
          { uri: Uri.file(wsB), name: 'wsB', index: 1 }
        ];
        stubWorkspace.findFiles = async () => walkRoots([wsA, wsB]);
        resetScanRootCache();
        await rescan();
        // B 索引全面恢复:名字槽 / byRoot / owner 反查 / 类方法跳转
        expect(manager.getMapping('HeroB')).toBeDefined();
        expect([...rootIndexes().keys()].some(key => key.toLowerCase().endsWith('herob.def'))).toBe(true);
        expect(manager.getMappingForPythonFile(bHeroPy)).toBeDefined();
        expect(await manager.resolveMethodDefinitionForClass('HeroB', 'onB', undefined, bHeroPy))
          .toMatchObject({ defFile: bDef });
        // A 全程不受影响
        expect(manager.getMapping('HeroA')).toBeDefined();
      } finally {
        manager.dispose();
        stubWorkspace.workspaceFolders = originalFolders;
        stubWorkspace.findFiles = originalFind;
        resetScanRootCache();
      }
    } finally {
      fs.rmSync(wsA, { recursive: true, force: true });
      fs.rmSync(wsB, { recursive: true, force: true });
    }
  }, 20000);
});
