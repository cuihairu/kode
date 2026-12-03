import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { EntityMappingManager } from '../src/entityMapping';
import { KBEngineReferencesProvider } from '../src/languageProviders';
import { scanResolvedReceiverAccesses } from '../src/backend/resolvedReceiverAccess';
import { makeTextDocument, Position, Uri, workspace as stubWorkspace } from './helpers/vscodeStub';
import { patternGlob } from './helpers/findPattern';

// IDE-REF-004: foreign resolved-receiver property references. Acceptance
// contract: member accesses whose receiver carries an in-scope type annotation
// join the def-property references result; receivers without evidence (unknown
// receivers) and annotations naming a different entity (unrelated same-name
// properties) never enter the deterministic result. Same assets root only.

const AVATAR_DEF = [
  '<root>',
  '  <Properties>',
  '    <hp>',
  '      <Type>UINT32</Type>',
  '    </hp>',
  '  </Properties>',
  '</root>'
].join('\n');

const MONSTER_DEF = [
  '<root>',
  '  <Properties>',
  '    <hp>',
  '      <Type>UINT32</Type>',
  '    </hp>',
  '  </Properties>',
  '</root>'
].join('\n');

// Avatar's owner file accesses a Monster receiver through a typed parameter,
// an untyped variable (unknown), and a self access (owner face, not foreign).
const AVATAR_PY = [
  'class Avatar(kbe.KBEntity):',
  '    def tick(self):',
  '        self.hp = self.hp - 1',
  '',
  '    def heal(self, target: Monster):',
  '        target.hp += 1',
  '',
  '    def drain(self, target):',
  '        target.hp -= 1',
  ''
].join('\n');

const MONSTER_PY = [
  'class Monster(kbe.KBEntity):',
  '    def tick(self):',
  '        self.hp = 5',
  ''
].join('\n');

const buildWorkspace = (): { root: string; avatarDef: string; avatarPy: string; monsterPy: string } => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-refrw004-'));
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

describe('resolved receiver access scan (pure core)', () => {
  it('typed parameter and annotated variable bind; unknown receivers drop', () => {
    const content = [
      'def heal(target: Monster):',
      '    target.hp += 1',
      '',
      'def drain(target):',
      '    target.hp -= 1',
      '',
      'def summon():',
      '    minion: Monster = make()',
      '    minion.hp = 3',
      '    ghost.hp = 9',
      ''
    ].join('\n');
    const sites = scanResolvedReceiverAccesses(content);
    const byReceiver = new Map(sites.map(site => [site.receiver, site]));
    expect(byReceiver.get('target')?.typeName).toBe('Monster');
    expect(byReceiver.get('target')?.propName).toBe('hp');
    expect(byReceiver.get('minion')?.typeName).toBe('Monster');
    expect(byReceiver.has('ghost')).toBe(false); // untyped: unknown receiver
    expect(byReceiver.get('target')?.line).toBe(1); // first target site only
    // Two `target` sites across two functions: the untyped one (line 8) must
    // not resolve through the other function's parameter annotation.
    const targetSites = sites.filter(site => site.receiver === 'target');
    expect(targetSites).toHaveLength(1);
  });

  it('self accesses and dotted type tails behave as contracted', () => {
    const content = [
      'class Avatar(kbe.KBEntity):',
      '    def tick(self):',
      '        self.hp = 1',
      '',
      'def make():',
      '    pet: pets.Monster = spawn()',
      '    pet.hp = 2',
      ''
    ].join('\n');
    const sites = scanResolvedReceiverAccesses(content);
    expect(sites.every(site => site.receiver !== 'self')).toBe(true);
    expect(sites.some(site => site.receiver === 'pet' && site.typeName === 'Monster')).toBe(true);
  });
});

describe('foreign resolved-receiver property references (IDE-REF-004)', () => {
  it('typed-target access joins Monster.def hp; unknown receiver stays out', async () => {
    const ws = buildWorkspace();
    await withStubbedDefs(ws.root, async () => {
      const manager = await makeManager();

      // Manager face: Monster.def hp gains the typed-parameter site in Avatar.py.
      const monsterForeign = await manager.getIncomingPythonResolvedReceiverAccesses(path.join(ws.root, 'scripts/entity_defs/Monster.def'), 'hp');
      expect(monsterForeign).toHaveLength(1);
      expect(monsterForeign[0].filePath).toBe(ws.avatarPy);
      expect(monsterForeign[0].line).toBe(6); // target.hp += 1, 1-based
      expect(monsterForeign[0].character).toBe(15); // member segment after '        target.'

      // Avatar.def hp must NOT gain it: the annotation names Monster, and the
      // untyped drain() receiver is unknown — unrelated same-name stays out.
      const avatarForeign = await manager.getIncomingPythonResolvedReceiverAccesses(ws.avatarDef, 'hp');
      expect(avatarForeign).toHaveLength(0);
    });
  });

  it('provider face unions owner self-accesses with foreign resolved sites', async () => {
    const ws = buildWorkspace();
    await withStubbedDefs(ws.root, async () => {
      const manager = await makeManager();
      const provider = new KBEngineReferencesProvider(manager);
      const monsterDefPath = path.join(ws.root, 'scripts/entity_defs/Monster.def');
      const defDoc = makeTextDocument(MONSTER_DEF, { fileName: monsterDefPath }) as never;

      const result = await provider.provideReferences(
        defDoc, new Position(2, 6), { includeDeclaration: false }, undefined);
      expect(result).not.toBeNull();
      const files = result!.map(location => location.uri.fsPath);
      expect(files).toContain(ws.monsterPy); // owner self.hp = 5
      expect(files).toContain(ws.avatarPy); // foreign target.hp += 1
      const foreignSite = result!.find(location => location.uri.fsPath === ws.avatarPy)!;
      expect(foreignSite.range.start.line).toBe(5); // 0-based
    });
  });
});
