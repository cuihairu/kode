import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EntityMappingManager } from '../src/entityMapping';
import { KBEngineReferencesProvider } from '../src/languageProviders';
import {
  buildRwReferenceSites,
  resolveRwReferences,
  type RwCommandDeps,
  type RwVscodeApi
} from '../src/rwReferencesCommand';
import { buildRwReferenceNodes } from '../src/rwReferencesView';
import { provideTypesXmlReferences } from '../src/typesXmlReferences';
import { makeTextDocument, Position, Uri, workspace as stubWorkspace } from './helpers/vscodeStub';
import { patternGlob } from './helpers/findPattern';
import { resolveDataDictSitesAtPosition } from '../src/languageProviders/pythonDefinition';

// IDE-REF-007/008/009/010 verification contracts for the RW references faces.
//   - 007: the grouped command face and the native types.xml provider report
//     the same positions (xml use sites land in the OTHER group).
//   - 008: a cold DEF index and a settled empty result are distinguishable
//     from the operation output alone (warming heading + warming tree row).
//   - 009: after an unsaved edit, the DEF property grouping follows the
//     buffer, not the on-disk version.
//   - 010: same-name DEF properties in two assets roots never join each
//     other's read/write groups.

vi.mock('../src/languageProviders/pythonDefinition', { spy: true });

const tmpRoots: string[] = [];
const makeTmpDir = (label: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `kode-ide-ref-verify-${label}-`));
  tmpRoots.push(dir);
  return dir;
};

interface RwHarness {
  api: RwVscodeApi;
  info: string[];
  /** The fake active editor; tests move `selection.active` onto the cursor. */
  activeEditor: { selection: { active: { line: number; character: number } } };
}

/**
 * Minimal injected vscode API for resolveRwReferences. `onExecute` answers
 * vscode.executeReferenceProvider (real provider delegation) and
 * vscode.executeDocumentHighlights (empty: the text-leg default).
 */
const makeRwHarness = (options: {
  activeFile: string;
  activeText: string;
  files: Record<string, string>;
  onExecute?: (command: string, args: unknown[]) => unknown;
}): RwHarness => {
  const info: string[] = [];
  const doc = makeTextDocument(options.activeText, {
    fileName: options.activeFile,
    languageId: options.activeFile.endsWith('.py')
      ? 'python'
      : options.activeFile.endsWith('.def')
        ? 'kbengine-def'
        : 'xml'
  });
  const activeEditor = {
    selection: { active: { line: 0, character: 0 } }
  };
  const api = {
    window: {
      activeTextEditor: { document: doc, selection: activeEditor.selection },
      showQuickPick: async () => undefined,
      showInformationMessage: async (message: string) => {
        info.push(message);
        return undefined;
      },
      showTextDocument: async () => undefined
    },
    commands: {
      executeCommand: (command: string, ...args: unknown[]) =>
        Promise.resolve(options.onExecute?.(command, args))
    },
    workspace: {
      openTextDocument: async (uri: unknown) => {
        const filePath = (uri as { fsPath: string }).fsPath;
        const text = options.files[filePath];
        if (text === undefined) {
          throw new Error(`no such file: ${filePath}`);
        }
        return makeTextDocument(text, { fileName: filePath });
      }
    },
    Uri: { file: (filePath: string) => Uri.file(filePath) },
    QuickPickItemKind: { Separator: -1 }
  } as unknown as RwVscodeApi;
  return { api, info, activeEditor };
};

/** Delegate vscode.executeReferenceProvider to the real provider on the fixture docs. */
const makeReferenceDelegate = (
  provider: KBEngineReferencesProvider,
  docs: Map<string, ReturnType<typeof makeTextDocument>>
) => {
  return (command: string, args: unknown[]): unknown => {
    if (command !== 'vscode.executeReferenceProvider') {
      return [];
    }
    const [uri, position] = args as [
      { fsPath: string },
      { line: number; character: number }
    ];
    const doc = docs.get(uri.fsPath);
    if (!doc) {
      return [];
    }
    return provider.provideReferences(
      doc as never,
      new Position(position.line, position.character),
      { includeDeclaration: false },
      undefined
    );
  };
};

const makeManager = async (): Promise<EntityMappingManager> => {
  const manager = new EntityMappingManager({ subscriptions: [] } as never);
  await (manager as unknown as { waitForInitialScan(): Promise<void> }).waitForInitialScan();
  return manager;
};

/** Position of the first occurrence of `needle` (start of the word). */
const positionOf = (content: string, needle: string): Position => {
  const idx = content.indexOf(needle);
  const before = content.slice(0, idx).split('\n');
  return new Position(before.length - 1, before[before.length - 1].length);
};

const siteKeys = (sites: ReturnType<typeof buildRwReferenceSites>): Set<string> =>
  new Set(sites.map(entry => `${entry.site.file}:${entry.site.line}:${entry.site.character}`));

describe('types.xml 原生与分组位置对照(IDE-REF-007)', () => {
  const TYPES_XML = [
    '<root>',
    '  <Gold>',
    '    <Properties>',
    '      <amount>',
    '        <Type>UINT32</Type>',
    '      </amount>',
    '    </Properties>',
    '  </Gold>',
    '  <Bag>',
    '    <Properties>',
    '      <items>',
    '        <Type>ARRAY of Gold</Type>',
    '      </items>',
    '    </Properties>',
    '  </Bag>',
    '</root>'
  ].join('\n');

  const DEF_WITH_GOLD = [
    '<root>',
    '  <Properties>',
    '    <loot>',
    '      <Type>Gold</Type>',
    '    </loot>',
    '    <stash>',
    '      <Type>ARRAY of Gold</Type>',
    '    </stash>',
    '    <pouch>',
    '      <Type><of>Gold</of></Type>',
    '    </pouch>',
    '  </Properties>',
    '  <BaseMethods>',
    '    <grant>',
    '      <Arg>Gold</Arg>',
    '    </grant>',
    '  </BaseMethods>',
    '</root>'
  ].join('\n');

  let wsRoot: string;
  let typesXmlPath: string;
  let avatarDefPath: string;
  const originalFindFiles = stubWorkspace.findFiles;
  const originalFolders = stubWorkspace.workspaceFolders;

  beforeEach(() => {
    vi.mocked(resolveDataDictSitesAtPosition).mockResolvedValue(null);
    wsRoot = makeTmpDir('types-parity');
    typesXmlPath = path.join(wsRoot, 'scripts', 'entity_defs', 'types.xml');
    avatarDefPath = path.join(wsRoot, 'scripts', 'entity_defs', 'Avatar.def');
    fs.mkdirSync(path.dirname(typesXmlPath), { recursive: true });
    fs.writeFileSync(typesXmlPath, TYPES_XML);
    fs.writeFileSync(avatarDefPath, DEF_WITH_GOLD);
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(wsRoot), name: 'ws', index: 0 }];
    stubWorkspace.findFiles = (async (raw?: unknown) => {
      const glob = patternGlob(raw);
      if (glob.endsWith('**/*.def')) {
        return [Uri.file(avatarDefPath)];
      }
      if (glob.endsWith('types.xml')) {
        return [Uri.file(typesXmlPath)];
      }
      return [];
    }) as typeof stubWorkspace.findFiles;
  });

  afterEach(() => {
    stubWorkspace.findFiles = originalFindFiles;
    stubWorkspace.workspaceFolders = originalFolders;
    vi.mocked(resolveDataDictSitesAtPosition).mockReset();
  });

  it('分组查询的位点集合 = 原生查询的位点集合(xml 位全落 other 组)', async () => {
    const native = await provideTypesXmlReferences(
      makeTextDocument(TYPES_XML, { fileName: typesXmlPath, languageId: 'xml' }) as never,
      positionOf(TYPES_XML, 'Gold')
    );
    expect(native).not.toBeNull();
    expect(native!).toHaveLength(5);

    const harness = makeRwHarness({
      activeFile: typesXmlPath,
      activeText: TYPES_XML,
      files: { [typesXmlPath]: TYPES_XML, [avatarDefPath]: DEF_WITH_GOLD },
      onExecute: makeReferenceDelegate(
        new KBEngineReferencesProvider({} as never),
        new Map([[typesXmlPath, makeTextDocument(TYPES_XML, { fileName: typesXmlPath, languageId: 'xml' })]])
      )
    });
    harness.activeEditor.selection.active = positionOf(TYPES_XML, 'Gold');
    const result = await resolveRwReferences({
      vscode: harness.api,
      // Index readiness is irrelevant here: the face resolved, so no warming flag.
      indexReadiness: () => false
    } satisfies RwCommandDeps);
    expect(result.noFace).toBe(false);
    expect(result.warming).toBeUndefined();
    expect(result.symbol).toBe('Gold');

    const nativeKeys = new Set(
      native!.map(location =>
        `${location.uri.fsPath}:${location.range.start.line}:${location.range.start.character}`
      )
    );
    const grouped = buildRwReferenceSites(result.groups);
    expect(siteKeys(grouped)).toEqual(nativeKeys);
    // xml use sites carry no python assignment shape: they group under OTHER.
    expect(result.groups.other).toHaveLength(5);
    expect(result.counts.total).toBe(5);
  });
});

describe('冷启动索引预热反馈(IDE-REF-008)', () => {
  const HERO_TS = ['const hero = makeHero();', ''].join('\n');

  const makeNoFaceHarness = (indexReadiness?: () => boolean) => {
    const harness = makeRwHarness({
      activeFile: '/ws/hero.ts',
      activeText: HERO_TS,
      files: {},
      // The provider finds nothing: an empty result, no reference face.
      onExecute: () => []
    });
    harness.activeEditor.selection.active = { line: 0, character: 6 };
    return { harness, deps: { vscode: harness.api, indexReadiness } satisfies RwCommandDeps };
  };

  it('索引未就绪:操作结果带预热标题,与就绪后确无引用可区分', async () => {
    const { harness, deps } = makeNoFaceHarness(() => false);
    const result = await resolveRwReferences(deps);
    expect(result.noFace).toBe(true);
    expect(result.warming).toBe(true);
    expect(result.heading).toContain('Index warming');
    expect(harness.info[0]).toBe(result.heading);
  });

  it('索引就绪后确无引用:普通无面结果,无预热标记', async () => {
    const ready = await resolveRwReferences(makeNoFaceHarness(() => true).deps);
    expect(ready.noFace).toBe(true);
    expect(ready.warming).toBeUndefined();
    expect(ready.heading).toContain('No readable reference face');
  });

  it('未接就绪探针:维持原无面行为(不虚构预热)', async () => {
    const legacy = await resolveRwReferences(makeNoFaceHarness(undefined).deps);
    expect(legacy.noFace).toBe(true);
    expect(legacy.warming).toBeUndefined();
    expect(legacy.heading).toContain('No readable reference face');
  });

  it('视图树:预热结果渲染预热行,不渲染 settled 0 引用标题', () => {
    const warming = buildRwReferenceNodes({
      symbol: 'Index warming — references are not ready yet',
      total: 0,
      groups: [],
      warming: true
    });
    expect(warming.kind).toBe('root');
    expect(warming.label).toContain('Index warming');
    expect(warming.children).toHaveLength(0);

    // A non-empty tree is never hijacked by the warming branch.
    const normal = buildRwReferenceNodes({
      symbol: 'hp',
      total: 1,
      groups: [{
        kind: 'write',
        site: { file: '/ws/a.py', line: 0, character: 0, code: 'hp = 1', kinds: ['write'], dual: false }
      }],
      warming: true
    });
    expect(normal.label).toContain('hp');
    expect(normal.children.length).toBeGreaterThan(0);
  });
});

describe('未保存编辑后的 DEF 分组(IDE-REF-009)', () => {
  const AVATAR_DEF = [
    '<root>',
    '  <Properties>',
    '    <hp>',
    '      <Type>UINT32</Type>',
    '    </hp>',
    '  </Properties>',
    '</root>'
  ].join('\n');

  /** On-disk version: `self.hp = self.hp - 1` at line index 5. */
  const AVATAR_PY_ON_DISK = [
    'class Avatar(kbe.KBEntity):',
    '    def reqPos(self, stamp):',
    '        pass',
    '    def tick(self):',
    '        self.reqPos(0)',
    '        self.hp = self.hp - 1',
    ''
  ].join('\n');

  /** Unsaved buffer: the hp access moved to line index 6 with new content. */
  const AVATAR_PY_DIRTY = [
    'class Avatar(kbe.KBEntity):',
    '    def reqPos(self, stamp):',
    '        pass',
    '    def tick(self):',
    '        self.reqPos(9)',
    '        pass',
    '        self.hp = 7',
    ''
  ].join('\n');

  let wsRoot: string;
  let avatarDefPath: string;
  let avatarPyPath: string;
  const originalFindFiles = stubWorkspace.findFiles;
  const originalFolders = stubWorkspace.workspaceFolders;

  beforeEach(() => {
    vi.mocked(resolveDataDictSitesAtPosition).mockResolvedValue(null);
    wsRoot = makeTmpDir('dirty-buffer');
    avatarDefPath = path.join(wsRoot, 'scripts', 'entity_defs', 'Avatar.def');
    avatarPyPath = path.join(wsRoot, 'scripts', 'base', 'Avatar.py');
    fs.mkdirSync(path.dirname(avatarDefPath), { recursive: true });
    fs.mkdirSync(path.dirname(avatarPyPath), { recursive: true });
    fs.writeFileSync(avatarDefPath, AVATAR_DEF);
    fs.writeFileSync(avatarPyPath, AVATAR_PY_ON_DISK);
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(wsRoot), name: 'ws', index: 0 }];
    stubWorkspace.findFiles = (async (raw?: unknown) => {
      const glob = patternGlob(raw);
      return glob.endsWith('.def') ? [Uri.file(avatarDefPath)] : [];
    }) as typeof stubWorkspace.findFiles;
  });

  afterEach(() => {
    stubWorkspace.findFiles = originalFindFiles;
    stubWorkspace.workspaceFolders = originalFolders;
    stubWorkspace.textDocuments = [];
    vi.mocked(resolveDataDictSitesAtPosition).mockReset();
  });

  it('分组查询跟随缓冲区:新位点(行6)在,磁盘旧位点(行5)不在', async () => {
    const manager = await makeManager();
    // Open (unsaved) buffer surrogate: getText returns the dirty version.
    const dirtyDoc = makeTextDocument(AVATAR_PY_DIRTY, {
      fileName: avatarPyPath,
      languageId: 'python'
    });
    stubWorkspace.textDocuments = [dirtyDoc];

    const provider = new KBEngineReferencesProvider(manager);
    const harness = makeRwHarness({
      activeFile: avatarPyPath,
      activeText: AVATAR_PY_DIRTY,
      files: { [avatarPyPath]: AVATAR_PY_DIRTY },
      onExecute: makeReferenceDelegate(
        provider,
        new Map([[avatarPyPath, dirtyDoc]])
      )
    });
    // Cursor on `self.hp` in the dirty buffer (line index 6, char 13).
    harness.activeEditor.selection.active = { line: 6, character: 13 };

    const result = await resolveRwReferences({ vscode: harness.api } satisfies RwCommandDeps);
    expect(result.noFace).toBe(false);
    const keys = siteKeys(buildRwReferenceSites(result.groups));
    expect(keys).toContain(`${avatarPyPath}:6:13`);
    expect([...keys].some(key => key.startsWith(`${avatarPyPath}:5:`))).toBe(false);
    const write = result.groups.write[0];
    expect(write.line).toBe(6);
    expect(write.character).toBe(13);
  });
});

describe('跨根同名 DEF 读写分组(IDE-REF-010)', () => {
  const DEF_A = [
    '<root>',
    '  <Properties>',
    '    <hp>',
    '      <Type>UINT32</Type>',
    '    </hp>',
    '  </Properties>',
    '</root>'
  ].join('\n');

  const PY_A = [
    'class Avatar(kbe.KBEntity):',
    '    def tick(self):',
    '        self.hp = 1',
    ''
  ].join('\n');

  const PY_B = [
    'class Avatar(kbe.KBEntity):',
    '    def tick(self):',
    '        self.hp = 2',
    ''
  ].join('\n');

  let wsRoot: string;
  let defAPath: string;
  let pyAPath: string;
  let defBPath: string;
  let pyBPath: string;
  const originalFindFiles = stubWorkspace.findFiles;
  const originalFolders = stubWorkspace.workspaceFolders;

  beforeEach(() => {
    vi.mocked(resolveDataDictSitesAtPosition).mockResolvedValue(null);
    wsRoot = makeTmpDir('cross-root');
    const put = (relative: string, content: string): string => {
      const file = path.join(wsRoot, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content, 'utf8');
      return file;
    };
    defAPath = put('scripts/entity_defs/Avatar.def', DEF_A);
    pyAPath = put('scripts/base/Avatar.py', PY_A);
    defBPath = put('mods/scripts/entity_defs/Avatar.def', DEF_A);
    pyBPath = put('mods/scripts/base/Avatar.py', PY_B);
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(wsRoot), name: 'ws', index: 0 }];
    stubWorkspace.findFiles = (async (raw?: unknown) => {
      const glob = patternGlob(raw);
      return glob.endsWith('.def') ? [Uri.file(defAPath), Uri.file(defBPath)] : [];
    }) as typeof stubWorkspace.findFiles;
  });

  afterEach(() => {
    stubWorkspace.findFiles = originalFindFiles;
    stubWorkspace.workspaceFolders = originalFolders;
    vi.mocked(resolveDataDictSitesAtPosition).mockReset();
  });

  it('根 A 的 hp 读写分组只收根 A 位点:根 B 同名属性不入组', async () => {
    const manager = await makeManager();

    // Manager face: the property accesses of root A's def stay in root A
    // (one site: root A's py, 1-based line 3).
    const accesses = await manager.getIncomingPythonPropertyAccesses(defAPath, 'hp');
    expect(accesses).toHaveLength(1);
    expect(accesses[0].line).toBe(3);
    expect(accesses[0].character).toBe(13);

    const provider = new KBEngineReferencesProvider(manager);
    const defADoc = makeTextDocument(DEF_A, { fileName: defAPath, languageId: 'kbengine-def' });
    const harness = makeRwHarness({
      activeFile: defAPath,
      activeText: DEF_A,
      files: { [pyAPath]: PY_A, [pyBPath]: PY_B },
      onExecute: makeReferenceDelegate(
        provider,
        new Map([[defAPath, defADoc]])
      )
    });
    // Cursor on root A's `<hp>` property element.
    harness.activeEditor.selection.active = positionOf(DEF_A, 'hp');

    const result = await resolveRwReferences({ vscode: harness.api } satisfies RwCommandDeps);
    expect(result.noFace).toBe(false);
    const grouped = buildRwReferenceSites(result.groups);
    const keys = siteKeys(grouped);
    expect(keys).toContain(`${pyAPath}:2:13`);
    // Root B's same-name property never joins root A's grouping.
    expect([...keys].some(key => key.startsWith(pyBPath))).toBe(false);
    // The only site is a write on root A's py.
    expect(grouped.filter(entry => entry.kind === 'write')).toHaveLength(1);
    expect(grouped.every(entry => entry.site.file === pyAPath)).toBe(true);
  });
});
