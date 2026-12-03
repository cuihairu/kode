import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { EntityMappingManager } from '../src/entityMapping';
import { KBEngineReferencesProvider } from '../src/languageProviders';
import { makeTextDocument, Position, Uri, workspace as stubWorkspace } from './helpers/vscodeStub';
import { patternGlob } from './helpers/findPattern';

// IDE-REF-005 + IDE-REF-006: native references on entities.xml entity
// registrations and alias.xml alias declarations. Acceptance contracts:
//   - entities.xml: cursor on an entity name enters the resolved entity
//     reference set of that assets root (def declaration + registered owner
//     scripts); a name resolving only in another assets root stays out.
//   - alias.xml: cursor on an alias declaration name returns the use sites
//     bound to that declaration (later same-file entry targets + same-root def
//     <Type> sites); cross-root same-name aliases never mix in.

const AVATAR_DEF = [
  '<root>',
  '  <Properties>',
  '    <hp>',
  '      <Type>UINT32</Type>',
  '    </hp>',
  '    <shield>',
  '      <Type>Health</Type>',
  '    </shield>',
  '  </Properties>',
  '</root>'
].join('\n');

const AVATAR_PY = [
  'class Avatar(kbe.KBEntity):',
  '    def tick(self):',
  '        self.hp = 1',
  ''
].join('\n');

const AVATAR_CELL_PY = [
  'class Avatar(kbe.KBEntity):',
  '    def onTick(self):',
  '        pass',
  ''
].join('\n');

const ENTITIES_XML = [
  '<root>',
  '  <Avatar/>',
  '</root>'
].join('\n');

const ALIAS_XML = [
  '<root>',
  '  <Health>UINT32</Health>',
  '  <MaxHP>Health</MaxHP>',
  '</root>'
].join('\n');

// Same alias name declared and used in ANOTHER assets root of the same
// workspace subtree — must never join the first root's result.
const OTHER_ROOT_ALIAS_DEF = [
  '<root>',
  '  <Properties>',
  '    <mana>',
  '      <Type>Health</Type>',
  '    </mana>',
  '  </Properties>',
  '</root>'
].join('\n');

const MONSTER_OUTSIDE_DEF = [
  '<root>',
  '  <Properties>',
  '    <hp>',
  '      <Type>UINT32</Type>',
  '    </hp>',
  '  </Properties>',
  '</root>'
].join('\n');

const MONSTER_OUTSIDE_PY = [
  'class Monster(kbe.KBEntity):',
  '    def tick(self):',
  '        pass',
  ''
].join('\n');

interface WorkspacePaths {
  root: string;
  entitiesXml: string;
  aliasXml: string;
  avatarDef: string;
  avatarPy: string;
  avatarCellPy: string;
  otherRootDef: string;
  monsterDef: string;
  monsterPy: string;
}

const buildWorkspace = (): WorkspacePaths => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-refrw005-'));
  const put = (relative: string, content: string): string => {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, 'utf8');
    return file;
  };
  const paths: WorkspacePaths = {
    root,
    entitiesXml: put('scripts/entities.xml', ENTITIES_XML),
    aliasXml: put('scripts/alias.xml', ALIAS_XML),
    avatarDef: put('scripts/entity_defs/Avatar.def', AVATAR_DEF),
    avatarPy: put('scripts/base/Avatar.py', AVATAR_PY),
    avatarCellPy: put('scripts/cell/Avatar.py', AVATAR_CELL_PY),
    otherRootDef: put('mods/scripts/entity_defs/Other.def', OTHER_ROOT_ALIAS_DEF),
    monsterDef: put('mods/scripts/entity_defs/Monster.def', MONSTER_OUTSIDE_DEF),
    monsterPy: put('mods/scripts/base/Monster.py', MONSTER_OUTSIDE_PY)
  };
  stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
  return paths;
};

const withStubbedFiles = async <T>(
  ws: WorkspacePaths,
  run: () => Promise<T>
): Promise<T> => {
  const originalFindFiles = stubWorkspace.findFiles;
  stubWorkspace.findFiles = (async (raw?: unknown) => {
    const glob = patternGlob(raw);
    if (glob.endsWith('.def')) {
      return [Uri.file(ws.avatarDef), Uri.file(ws.otherRootDef), Uri.file(ws.monsterDef)];
    }
    return [];
  }) as typeof stubWorkspace.findFiles;
  try {
    return await run();
  } finally {
    stubWorkspace.findFiles = originalFindFiles;
    stubWorkspace.workspaceFolders = [];
  }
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

describe('entities.xml 实体注册引用(IDE-REF-005)', () => {
  it('实体名 → 本资产根已解析注册面:def 声明 + 已注册 owner 脚本', async () => {
    const ws = buildWorkspace();
    await withStubbedFiles(ws, async () => {
      const manager = await makeManager();

      // Manager face: Avatar resolves to its def and both owner scripts.
      const registration = await manager.getResolvedEntityRegistration(ws.entitiesXml, 'Avatar');
      expect(registration).not.toBeNull();
      expect(registration!.defFile).toBe(ws.avatarDef);
      expect(registration!.pythonFiles).toContain(ws.avatarPy);
      expect(registration!.pythonFiles).toContain(ws.avatarCellPy);

      const provider = new KBEngineReferencesProvider(manager);
      const doc = makeTextDocument(ENTITIES_XML, { fileName: ws.entitiesXml }) as never;
      const result = await provider.provideReferences(
        doc, positionOf(ENTITIES_XML, 'Avatar'), { includeDeclaration: true }, undefined);
      expect(result).not.toBeNull();
      const fsPaths = result!.map(location => location.uri.fsPath);
      expect(fsPaths).toContain(ws.avatarDef);
      expect(fsPaths).toContain(ws.avatarPy);
      expect(fsPaths).toContain(ws.avatarCellPy);
      // includeDeclaration prepends the registration name range itself.
      const declaration = result!.find(location => location.uri.fsPath === ws.entitiesXml);
      expect(declaration).toBeDefined();
    });
  });

  it('仅另一资产根解析的实体名 → 如实 null,跨根同名不替身', async () => {
    const ws = buildWorkspace();
    await withStubbedFiles(ws, async () => {
      const manager = await makeManager();

      // Monster exists only under mods/scripts — a different assets root.
      const registration = await manager.getResolvedEntityRegistration(ws.entitiesXml, 'Monster');
      expect(registration).toBeNull();

      const provider = new KBEngineReferencesProvider(manager);
      const doc = makeTextDocument(ENTITIES_XML, { fileName: ws.entitiesXml }) as never;
      const result = await provider.provideReferences(
        doc, positionOf(ENTITIES_XML, 'Avatar'), { includeDeclaration: false }, undefined);
      expect(result).not.toBeNull();
      expect(result!.every(location => !location.uri.fsPath.startsWith(path.join(ws.root, 'mods')))).toBe(true);

      // An unregistered name has no reference face at all.
      const unknown = await provider.provideReferences(
        doc, positionOf(ENTITIES_XML, 'root'), { includeDeclaration: false }, undefined);
      expect(unknown).toBeNull();
    });
  });
});

describe('alias.xml 别名声明引用(IDE-REF-006)', () => {
  it('条目名 → 本文件后文目标位 + 同根 def <Type> 位;跨根同名 def 不混入', async () => {
    const ws = buildWorkspace();
    await withStubbedFiles(ws, async () => {
      const manager = await makeManager();
      const provider = new KBEngineReferencesProvider(manager);
      const doc = makeTextDocument(ALIAS_XML, { fileName: ws.aliasXml }) as never;

      // Cursor on the entry NAME segment (inside the opening tag): the first
      // 'Health' occurrence in the document is the declaration name itself.
      const result = await provider.provideReferences(
        doc, positionOf(ALIAS_XML, 'Health'), { includeDeclaration: false }, undefined);
      expect(result).not.toBeNull();
      const fsPaths = result!.map(location => location.uri.fsPath);

      // Later same-file entry target (MaxHP body) and the same-root def site.
      expect(fsPaths.filter(p => p === ws.aliasXml)).toHaveLength(1);
      expect(fsPaths).toContain(ws.avatarDef);
      // Cross-root same-name usage (mods/scripts/Other.def) stays out.
      expect(fsPaths).not.toContain(ws.otherRootDef);

      const aliasSite = result!.find(location => location.uri.fsPath === ws.aliasXml)!;
      expect(aliasSite.range.start.line).toBe(2); // MaxHP body, 0-based
      const defSite = result!.find(location => location.uri.fsPath === ws.avatarDef)!;
      expect(defSite.range.start.line).toBe(6); // <Type>Health</Type>, 0-based

      // includeDeclaration prepends the declaration name range itself.
      const withDecl = await provider.provideReferences(
        doc, positionOf(ALIAS_XML, 'Health'), { includeDeclaration: true }, undefined);
      const declSite = withDecl!.find(location => location.uri.fsPath === ws.aliasXml && location.range.start.line === 1);
      expect(declSite).toBeDefined();
    });
  });

  it('光标不在条目名上(目标词/键字)→ 如实 null,不抢定义面账', async () => {
    const ws = buildWorkspace();
    await withStubbedFiles(ws, async () => {
      const manager = await makeManager();
      const provider = new KBEngineReferencesProvider(manager);
      const doc = makeTextDocument(ALIAS_XML, { fileName: ws.aliasXml }) as never;

      // Cursor on the entry TARGET word (UINT32): the definition face's domain.
      const target = await provider.provideReferences(
        doc, positionOf(ALIAS_XML, 'UINT32'), { includeDeclaration: false }, undefined);
      expect(target).toBeNull();

      // Cursor on a name-less position (the root element) likewise null.
      const rootPos = await provider.provideReferences(
        doc, positionOf(ALIAS_XML, '<root>'), { includeDeclaration: false }, undefined);
      expect(rootPos).toBeNull();
    });
  });
});
