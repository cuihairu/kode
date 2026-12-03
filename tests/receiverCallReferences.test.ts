import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { EntityMappingManager } from '../src/entityMapping';
import { KBEngineReferencesProvider } from '../src/languageProviders';
import { makeTextDocument, Position, Uri, workspace as stubWorkspace } from './helpers/vscodeStub';
import { patternGlob } from './helpers/findPattern';

// IDE-REF-003: native references on Python receiver RPC call sites (Shift+F12).
// Acceptance contract: with the cursor on the method-name segment of
// self.<seg>.<rpc>(, return only the matching section's def declaration plus the
// provable same-segment call sites inside the owner-registered files. With the
// same RPC name under two receivers (base/cell), each side returns only its own
// section declaration; same-name calls on unrelated entities never mix in; def
// unresolved -> honest null.

const AVATAR_DEF = [
  '<root>',
  '  <BaseMethods>',
  '    <reqPos>',
  '      <Arg> INT32 </Arg>',
  '    </reqPos>',
  '  </BaseMethods>',
  '  <CellMethods>',
  '    <reqPos>',
  '      <Arg> INT32 </Arg>',
  '    </reqPos>',
  '  </CellMethods>',
  '  <ClientMethods>',
  '    <reqPos>',
  '      <Arg> INT32 </Arg>',
  '    </reqPos>',
  '  </ClientMethods>',
  '</root>'
].join('\n');

const AVATAR_PY = [
  'class Avatar(kbe.KBEntity):',
  '    def tick(self):',
  '        self.base.reqPos(2)',
  '        self.cell.reqPos(1)',
  '        self.client.reqPos(3)',
  '        handler = self.cell.reqPos',
  ''
].join('\n');

const MONSTER_DEF = [
  '<root>',
  '  <CellMethods>',
  '    <reqPos>',
  '      <Arg> INT32 </Arg>',
  '    </reqPos>',
  '  </CellMethods>',
  '</root>'
].join('\n');

const MONSTER_PY = [
  'class Monster(kbe.KBEntity):',
  '    def tick(self):',
  '        self.cell.reqPos(9)',
  ''
].join('\n');

interface WorkspacePaths {
  root: string;
  avatarDef: string;
  avatarPy: string;
  monsterPy: string;
}

const buildWorkspace = (): WorkspacePaths => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-refrw003-'));
  const put = (relative: string, content: string): string => {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, 'utf8');
    return file;
  };
  const avatarDef = put('scripts/entity_defs/Avatar.def', AVATAR_DEF);
  put('scripts/entity_defs/Monster.def', MONSTER_DEF);
  const avatarPy = put('scripts/base/Avatar.py', AVATAR_PY);
  const monsterPy = put('scripts/base/Monster.py', MONSTER_PY);
  stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
  return { root, avatarDef, avatarPy, monsterPy };
};

const makeManager = async (): Promise<EntityMappingManager> => {
  const manager = new EntityMappingManager({ subscriptions: [] } as never);
  await (manager as unknown as { waitForInitialScan(): Promise<void> }).waitForInitialScan();
  return manager;
};

const withStubbedDefs = async <T>(root: string, run: () => Promise<T>): Promise<T> => {
  const originalFindFiles = stubWorkspace.findFiles;
  stubWorkspace.findFiles = (async (raw?: unknown) => {
    const glob = patternGlob(raw);
    return glob.endsWith('.def')
      ? [Uri.file(path.join(root, 'scripts/entity_defs/Avatar.def')), Uri.file(path.join(root, 'scripts/entity_defs/Monster.def'))]
      : [];
  }) as typeof stubWorkspace.findFiles;
  try {
    return await run();
  } finally {
    stubWorkspace.findFiles = originalFindFiles;
    stubWorkspace.workspaceFolders = [];
  }
};

// Method-name column in '        self.<seg>.reqPos(': 8 spaces + 'self.<seg>.'
// (the client segment is 2 columns wider).
const CURSOR = { base: 20, cell: 20, client: 22 };

describe('receiver RPC 调用位引用(IDE-REF-003)', () => {
  it('base 位只出 BaseMethods 声明与 base 段调用点,cell/client 段不串账', async () => {
    const ws = buildWorkspace();
    await withStubbedDefs(ws.root, async () => {
      const manager = await makeManager();
      const provider = new KBEngineReferencesProvider(manager);
      const pyDoc = makeTextDocument(AVATAR_PY, { fileName: ws.avatarPy }) as never;

      const result = await provider.provideReferences(
        pyDoc, new Position(2, CURSOR.base), { includeDeclaration: true }, undefined);
      expect(result, 'receiver face takes over self.base.reqPos(').not.toBeNull();
      expect(result!).toHaveLength(2);

      const declaration = result![0];
      expect(declaration.uri.fsPath).toBe(ws.avatarDef);
      expect(declaration.range.start.line).toBe(2); // BaseMethods <reqPos>, 0-based line 2
      const site = result![1];
      expect(site.uri.fsPath).toBe(ws.avatarPy);
      expect(site.range.start.line).toBe(2);
      expect(site.range.start.character).toBe(18);

      // Same RPC under two receivers: no CellMethods (0-based line 7) or
      // ClientMethods (0-based line 12) declaration, no cell/client call sites.
      const lines = result!.map(location => location.range.start.line);
      expect(lines).not.toContain(7);
      expect(lines).not.toContain(12);
      expect(lines).not.toContain(3);
      expect(lines).not.toContain(4);
    });
  });

  it('cell 位只出 CellMethods 声明与 cell 段调用点;无关实体 Monster.py 不混入', async () => {
    const ws = buildWorkspace();
    await withStubbedDefs(ws.root, async () => {
      const manager = await makeManager();
      const provider = new KBEngineReferencesProvider(manager);
      const pyDoc = makeTextDocument(AVATAR_PY, { fileName: ws.avatarPy }) as never;

      const result = await provider.provideReferences(
        pyDoc, new Position(3, CURSOR.cell), { includeDeclaration: true }, undefined);
      expect(result, 'receiver face takes over self.cell.reqPos(').not.toBeNull();
      expect(result!).toHaveLength(2);
      expect(result![0].uri.fsPath).toBe(ws.avatarDef);
      expect(result![0].range.start.line).toBe(7); // CellMethods <reqPos>
      expect(result![1].range.start.line).toBe(3);
      expect(result![1].range.start.character).toBe(18);

      // Non-call form (handler = self.cell.reqPos, no parens) is not a provable call site.
      expect(result!.every(location => location.range.start.line !== 5)).toBe(true);
      // Monster.py's self.cell.reqPos( belongs to Monster's def face; it never enters Avatar.
      expect(result!.every(location => location.uri.fsPath === ws.avatarDef || location.uri.fsPath === ws.avatarPy)).toBe(true);

      // The BaseMethods declaration (0-based line 2) never appears in the cell-face result.
      expect(result!.map(location => location.range.start.line)).not.toContain(2);
    });
  });

  it('client 位出 ClientMethods 声明与 client 段调用点', async () => {
    const ws = buildWorkspace();
    await withStubbedDefs(ws.root, async () => {
      const manager = await makeManager();
      const provider = new KBEngineReferencesProvider(manager);
      const pyDoc = makeTextDocument(AVATAR_PY, { fileName: ws.avatarPy }) as never;

      const result = await provider.provideReferences(
        pyDoc, new Position(4, CURSOR.client), { includeDeclaration: false }, undefined);
      expect(result).not.toBeNull();
      expect(result!).toHaveLength(1);
      expect(result![0].range.start.line).toBe(4);
      expect(result![0].range.start.character).toBe(20);
    });
  });

  it('段内无同名 RPC(声明缺失)→ 如实 null,不猜归属', async () => {
    const ws = buildWorkspace();
    await withStubbedDefs(ws.root, async () => {
      const manager = await makeManager();
      const provider = new KBEngineReferencesProvider(manager);
      const monsterPy = [
        'class Monster(kbe.KBEntity):',
        '    def tick(self):',
        '        self.base.reqPos(1)', // Monster.def has no BaseMethods
        ''
      ].join('\n');
      fs.writeFileSync(ws.monsterPy, monsterPy, 'utf8');
      const pyDoc = makeTextDocument(monsterPy, { fileName: ws.monsterPy }) as never;

      const result = await provider.provideReferences(
        pyDoc, new Position(2, CURSOR.base), { includeDeclaration: true }, undefined);
      expect(result).toBeNull();
    });
  });
});
