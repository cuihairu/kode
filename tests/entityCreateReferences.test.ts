import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { EntityMappingManager } from '../src/entityMapping';
import { KBEngineReferencesProvider } from '../src/languageProviders';
import { findEntityCreateCallSites } from '../src/backend/entityCreateCallSites';
import {
  makeTextDocument, Position, Uri,
  workspace as stubWorkspace, configurationOverrides
} from './helpers/vscodeStub';
import { patternGlob } from './helpers/findPattern';

// CREATE-SITE-001 reverse face acceptance: references FROM an entity class
// declaration (python) and FROM its entities.xml registration name to every
// KBEngine.<api>(entityType) call site whose literal matches the name.
// Contracts:
//   - python class declaration name: all matching call sites listed (class
//     name range prepended when includeDeclaration); a non-class-name cursor
//     and a class with zero call sites hand back to the regular chain (honest
//     null); kbengine.references.entityCreate off disables the face.
//   - entities.xml registration name: the resolved registration anchors (def
//     declaration + owner scripts) merge with the same call sites, deduped by
//     filePath + line + character; the switch off leaves anchors only.

const ENTITIES_XML = [
  '<root>',
  '  <Avatar/>',
  '</root>'
].join('\n');

const AVATAR_DEF = [
  '<root>',
  '  <Properties>',
  '    <hp>',
  '      <Type>UINT32</Type>',
  '    </hp>',
  '  </Properties>',
  '</root>'
].join('\n');

const AVATAR_DECL = [
  'from KBEngine import *',
  '',
  'class Avatar(kbe.KBEntity):',
  '    def tick(self):',
  '        self.hp = 1'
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

const GOLEM_DECL = [
  'class Golem(kbe.KBEntity):',
  '    def tick(self):',
  '        pass'
].join('\n');

const SPAWN_PY = [
  'def spawn(self):',
  '    a = KBEngine.createEntity("Avatar", self.spaceID, position, self.direction, props)',
  '    b = KBEngine.deleteEntityByDBID("Avatar", dbid)'
].join('\n');

interface WorkspacePaths {
  root: string;
  entitiesXml: string;
  avatarDef: string;
  avatarDecl: string;
  avatarPy: string;
  avatarCellPy: string;
  golemDecl: string;
  spawnPy: string;
}

const buildWorkspace = (): WorkspacePaths => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-revcallsites-'));
  const put = (relative: string, content: string): string => {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, 'utf8');
    return file;
  };
  const avatarPy = put('scripts/base/Avatar.py', AVATAR_DECL);
  const paths: WorkspacePaths = {
    root,
    entitiesXml: put('scripts/entities.xml', ENTITIES_XML),
    avatarDef: put('scripts/entity_defs/Avatar.def', AVATAR_DEF),
    avatarDecl: avatarPy,
    avatarPy,
    avatarCellPy: put('scripts/cell/Avatar.py', AVATAR_CELL_PY),
    golemDecl: put('scripts/base/Golem.py', GOLEM_DECL),
    spawnPy: put('scripts/base/Spawn.py', SPAWN_PY)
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
      return [Uri.file(ws.avatarDef)];
    }
    if (glob.endsWith('.py')) {
      return [Uri.file(ws.spawnPy)];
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

/** The expected reverse call sites of SPAWN_PY, straight from the pure core. */
const spawnSites = () => findEntityCreateCallSites(SPAWN_PY);

afterEach(() => {
  configurationOverrides.clear();
  stubWorkspace.workspaceFolders = [];
});

describe('实体类声明反向引用(python 面,CREATE-SITE-001)', () => {
  it('class 声明名 → 全部 entityType 同名调用点;includeDeclaration 头插类名 Range', async () => {
    const ws = buildWorkspace();
    await withStubbedFiles(ws, async () => {
      const manager = await makeManager();
      const provider = new KBEngineReferencesProvider(manager);
      const doc = makeTextDocument(AVATAR_DECL, {
        fileName: ws.avatarDecl, languageId: 'python'
      }) as never;

      const result = await provider.provideReferences(
        doc, positionOf(AVATAR_DECL, 'Avatar'), { includeDeclaration: true }, undefined);
      expect(result).not.toBeNull();

      const sites = spawnSites();
      expect(sites).toHaveLength(2);
      // head = the class name range on the declaration document
      expect(result![0].uri.fsPath).toBe(ws.avatarDecl);
      expect(result![0].range.start.line).toBe(2);
      expect(result![0].range.start.character).toBe(6);
      // tail = every call site, exact literal span from the pure core
      const tail = result!.slice(1);
      expect(tail).toHaveLength(sites.length);
      tail.forEach((location, index) => {
        expect(location.uri.fsPath).toBe(ws.spawnPy);
        expect(location.range.start.line).toBe(sites[index].line);
        expect(location.range.start.character).toBe(sites[index].character);
        expect(location.range.end.character).toBe(sites[index].character + sites[index].length);
      });
    });
  });

  it('includeDeclaration false → 只列调用点,不带头部声明', async () => {
    const ws = buildWorkspace();
    await withStubbedFiles(ws, async () => {
      const manager = await makeManager();
      const provider = new KBEngineReferencesProvider(manager);
      const doc = makeTextDocument(AVATAR_DECL, {
        fileName: ws.avatarDecl, languageId: 'python'
      }) as never;

      const result = await provider.provideReferences(
        doc, positionOf(AVATAR_DECL, 'Avatar'), { includeDeclaration: false }, undefined);
      expect(result).not.toBeNull();
      expect(result).toHaveLength(spawnSites().length);
      expect(result!.every(location => location.uri.fsPath === ws.spawnPy)).toBe(true);
    });
  });

  it('kbengine.references.entityCreate 关闭 → 面停用,如实交回常规链(null)', async () => {
    const ws = buildWorkspace();
    await withStubbedFiles(ws, async () => {
      const manager = await makeManager();
      configurationOverrides.set('kbengine', { 'references.entityCreate': false });
      const provider = new KBEngineReferencesProvider(manager);
      const doc = makeTextDocument(AVATAR_DECL, {
        fileName: ws.avatarDecl, languageId: 'python'
      }) as never;

      const result = await provider.provideReferences(
        doc, positionOf(AVATAR_DECL, 'Avatar'), { includeDeclaration: true }, undefined);
      expect(result).toBeNull();
    });
  });

  it('光标不在类声明名上(方法名)→ 不进反向面,交回常规链', async () => {
    const ws = buildWorkspace();
    await withStubbedFiles(ws, async () => {
      const manager = await makeManager();
      const provider = new KBEngineReferencesProvider(manager);
      const doc = makeTextDocument(AVATAR_DECL, {
        fileName: ws.avatarDecl, languageId: 'python'
      }) as never;

      const result = await provider.provideReferences(
        doc, positionOf(AVATAR_DECL, 'tick'), { includeDeclaration: false }, undefined);
      expect(result).toBeNull();
    });
  });

  it('类声明名但零调用点 → 空结果不摆死胡同,交回常规链(null)', async () => {
    const ws = buildWorkspace();
    await withStubbedFiles(ws, async () => {
      const manager = await makeManager();
      const provider = new KBEngineReferencesProvider(manager);
      const doc = makeTextDocument(GOLEM_DECL, {
        fileName: ws.golemDecl, languageId: 'python'
      }) as never;

      const result = await provider.provideReferences(
        doc, positionOf(GOLEM_DECL, 'Golem'), { includeDeclaration: true }, undefined);
      expect(result).toBeNull();
    });
  });

  it('取消 token → provideReferences 入口即 null', async () => {
    const ws = buildWorkspace();
    await withStubbedFiles(ws, async () => {
      const manager = await makeManager();
      const provider = new KBEngineReferencesProvider(manager);
      const doc = makeTextDocument(AVATAR_DECL, {
        fileName: ws.avatarDecl, languageId: 'python'
      }) as never;
      const token = {
        isCancellationRequested: true,
        onCancellationRequested: () => ({ dispose() { /* noop */ } })
      } as never;
      const result = await provider.provideReferences(
        doc, positionOf(AVATAR_DECL, 'Avatar'), { includeDeclaration: true }, token);
      expect(result).toBeNull();
    });
  });
});

describe('entities.xml 注册名反向引用(IDE-REF-005 + CREATE-SITE-001)', () => {
  it('注册锚(def + owner 脚本)与调用点合并,按 filePath+line+character 去重', async () => {
    const ws = buildWorkspace();
    await withStubbedFiles(ws, async () => {
      const manager = await makeManager();
      const provider = new KBEngineReferencesProvider(manager);
      const doc = makeTextDocument(ENTITIES_XML, { fileName: ws.entitiesXml }) as never;

      const result = await provider.provideReferences(
        doc, positionOf(ENTITIES_XML, 'Avatar'), { includeDeclaration: false }, undefined);
      expect(result).not.toBeNull();

      const sites = spawnSites();
      const fsPaths = result!.map(location => location.uri.fsPath);
      expect(fsPaths).toContain(ws.avatarDef);
      expect(fsPaths).toContain(ws.avatarPy);
      expect(fsPaths).toContain(ws.avatarCellPy);
      expect(fsPaths.filter(p => p === ws.spawnPy)).toHaveLength(sites.length);

      // no duplicates on the filePath + line + character identity
      const keys = result!.map(location =>
        `${location.uri.fsPath}|${location.range.start.line}|${location.range.start.character}`
      );
      expect(new Set(keys).size).toBe(keys.length);

      // call-site ranges keep the exact literal spans of the pure core
      for (const site of sites) {
        const hit = result!.find(location =>
          location.uri.fsPath === ws.spawnPy
          && location.range.start.line === site.line
          && location.range.start.character === site.character);
        expect(hit).toBeDefined();
        expect(hit!.range.end.character).toBe(site.character + site.length);
      }
    });
  });

  it('includeDeclaration true → 头插 entities.xml 注册名 Range', async () => {
    const ws = buildWorkspace();
    await withStubbedFiles(ws, async () => {
      const manager = await makeManager();
      const provider = new KBEngineReferencesProvider(manager);
      const doc = makeTextDocument(ENTITIES_XML, { fileName: ws.entitiesXml }) as never;

      const result = await provider.provideReferences(
        doc, positionOf(ENTITIES_XML, 'Avatar'), { includeDeclaration: true }, undefined);
      expect(result).not.toBeNull();
      expect(result![0].uri.fsPath).toBe(ws.entitiesXml);
      expect(result![0].range.start.line).toBe(1);
    });
  });

  it('kbengine.references.entityCreate 关闭 → 只剩注册锚,调用点不混入', async () => {
    const ws = buildWorkspace();
    await withStubbedFiles(ws, async () => {
      const manager = await makeManager();
      configurationOverrides.set('kbengine', { 'references.entityCreate': false });
      const provider = new KBEngineReferencesProvider(manager);
      const doc = makeTextDocument(ENTITIES_XML, { fileName: ws.entitiesXml }) as never;

      const result = await provider.provideReferences(
        doc, positionOf(ENTITIES_XML, 'Avatar'), { includeDeclaration: false }, undefined);
      expect(result).not.toBeNull();
      expect(result!.some(location => location.uri.fsPath === ws.spawnPy)).toBe(false);
      expect(result!.map(location => location.uri.fsPath).sort())
        .toEqual([ws.avatarCellPy, ws.avatarDef, ws.avatarPy].sort());
    });
  });
});
