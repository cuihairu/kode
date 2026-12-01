import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RelativePattern, Uri, workspace as stubWorkspace } from './helpers/vscodeStub';
import { allFileSystemWatchers, configurationOverrides } from './fake-vscode/workspaceState';
import { EntityMappingManager } from '../src/entityMapping';
import { resetScanRootCache } from '../src/scanRoots';
import { patternGlob } from './helpers/findPattern';

// ADVREV-R2: a folder added after activation re-arms the entity mapping
// chain. ensureStartup is a one-shot latch: it attaches the workspace watcher
// triple and runs the first .def scan for the folder set of that moment. A
// no-folder window (empty window, then "Add Folder to Workspace") used to
// leave the late folder permanently unindexed: no watcher under it, stale
// negative caches, no entity/semantic index entries, empty python def index.

const HERO_DEF = [
  '<root>',
  '  <Properties>',
  '    <hp>',
  '      <Type>UINT32</Type>',
  '    </hp>',
  '  </Properties>',
  '  <BaseMethods>',
  '    <run/>',
  '  </BaseMethods>',
  '</root>',
  ''
].join('\n');

const HERO_DEF_WITH_MANA = HERO_DEF.replace(
  '    <hp>',
  '    <mana>\n      <Type>UINT32</Type>\n    </mana>\n    <hp>'
);

const LATE_PY = ['class Late:', '    def lateOnlyMethod(self):', '        pass', '', ''].join('\n');

const tmpRoots: string[] = [];
const makeTmpDir = (label: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `kode-emlateroot-${label}-`));
  tmpRoots.push(dir);
  return dir;
};

interface LateWorkspace {
  root: string;
  heroDef: string;
  latePy: string;
}

// scriptsRel: the scripts directory under the root (the default layout puts
// it at <root>/scripts; an assetsRoot configuration puts it deeper).
const buildLateWorkspace = (root: string, scriptsRel = 'scripts'): LateWorkspace => {
  const scriptsDir = path.join(root, ...scriptsRel.split('/'));
  const defsDir = path.join(scriptsDir, 'entity_defs');
  fs.mkdirSync(defsDir, { recursive: true });
  fs.mkdirSync(path.join(scriptsDir, 'base'), { recursive: true });
  const heroDef = path.join(defsDir, 'Hero.def');
  fs.writeFileSync(heroDef, HERO_DEF);
  const latePy = path.join(scriptsDir, 'base', 'Late.py');
  fs.writeFileSync(latePy, LATE_PY);
  return { root, heroDef, latePy };
};

const listDefFiles = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? listDefFiles(path.join(dir, entry.name)) : entry.name.endsWith('.def') ? [path.join(dir, entry.name)] : []
  );

const stubDefScan = (root: string, scriptsRel = 'scripts') => {
  const defsDir = path.join(root, ...scriptsRel.split('/'), 'entity_defs');
  stubWorkspace.findFiles = (async (raw?: unknown) => {
    const glob = patternGlob(raw);
    return glob.endsWith('.def')
      ? listDefFiles(defsDir).map(file => Uri.file(file))
      : [];
  }) as typeof stubWorkspace.findFiles;
};

const watchersUnder = (root: string, since = 0): string[] =>
  allFileSystemWatchers.slice(since)
    .filter(watcher => {
      const pattern = watcher.pattern;
      return pattern instanceof RelativePattern && String(pattern.base) === root;
    })
    .map(watcher => patternGlob(watcher.pattern));

const waitFor = async (probe: () => boolean, timeoutMs = 2000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!probe()) {
    if (Date.now() > deadline) { return; }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
};

let originalFindFiles: typeof stubWorkspace.findFiles;
let originalFolders = stubWorkspace.workspaceFolders;

describe('entityMapping late workspace folder (ADVREV-R2)', () => {
  beforeEach(() => {
    originalFindFiles = stubWorkspace.findFiles;
    originalFolders = stubWorkspace.workspaceFolders;
  });

  afterEach(() => {
    stubWorkspace.findFiles = originalFindFiles;
    stubWorkspace.workspaceFolders = originalFolders;
    resetScanRootCache();
    for (const dir of tmpRoots.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a folder added after a no-folder startup gets watchers, a rescan and the python def index feed', async () => {
    const ws = buildLateWorkspace(makeTmpDir('late'));
    // No folder at activation time (real host yields undefined).
    (stubWorkspace as { workspaceFolders: unknown }).workspaceFolders = undefined;
    stubWorkspace.findFiles = (async (): Promise<Uri[]> => []);
    const manager = new EntityMappingManager({ subscriptions: [] } as never);
    try {
      await manager.waitForInitialScan();
      expect(manager.getMapping('Hero')).toBeUndefined();
      // Build the python def index while it is still empty (no scan roots).
      expect(await manager.resolveMethodImplementationGlobally('lateOnlyMethod')).toBeNull();
      const watcherCountBefore = allFileSystemWatchers.length;
      expect(watchersUnder(ws.root)).toEqual([]);

      // Host flow: the folder is in workspaceFolders when the event fires.
      stubWorkspace.workspaceFolders = [{ uri: Uri.file(ws.root), name: 'late', index: 0 }];
      stubDefScan(ws.root);
      resetScanRootCache();
      await manager.addRoot(ws.root);

      // Watcher triple under the late root, same creation order as startup
      // (types first, python last).
      expect(watchersUnder(ws.root, watcherCountBefore)).toEqual([
        '**/{types,alias}.xml',
        '**/*.def',
        '**/*.py'
      ]);
      // Rescan indexed the late root's .def.
      expect(manager.getMapping('Hero')?.properties.hp).toBeDefined();
      // Already-built python def index got the late root's .py fed in.
      const hit = await manager.resolveMethodImplementationGlobally('lateOnlyMethod');
      expect(hit?.filePath).toBe(ws.latePy);

      // Events under the late root now reach the maintenance chain.
      fs.writeFileSync(ws.heroDef, HERO_DEF_WITH_MANA);
      const defWatcher = allFileSystemWatchers.slice(watcherCountBefore).find(watcher => {
        const pattern = watcher.pattern;
        return pattern instanceof RelativePattern && String(pattern.base) === ws.root && patternGlob(pattern) === '**/*.def';
      });
      expect(defWatcher).toBeDefined();
      defWatcher!.fireChange(Uri.file(ws.heroDef));
      await waitFor(() => manager.getMapping('Hero')?.properties.mana !== undefined);
      expect(manager.getMapping('Hero')?.properties.mana).toBeDefined();
    } finally {
      void manager.dispose();
    }
  });

  it('addRoot is idempotent: the same folder does not get a second watcher triple', async () => {
    const ws = buildLateWorkspace(makeTmpDir('idem'));
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(ws.root), name: 'late', index: 0 }];
    stubDefScan(ws.root);
    const manager = new EntityMappingManager({ subscriptions: [] } as never);
    try {
      await manager.waitForInitialScan();
      const afterStartup = allFileSystemWatchers.length;
      await manager.addRoot(ws.root);
      await manager.addRoot(ws.root);
      expect(watchersUnder(ws.root, afterStartup)).toEqual([]);
      expect(manager.getMapping('Hero')).toBeDefined();
    } finally {
      void manager.dispose();
    }
  });

  it('addRoot before startup is a no-op; the later startup covers the folder', async () => {
    const ws = buildLateWorkspace(makeTmpDir('deferred'));
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(ws.root), name: 'late', index: 0 }];
    stubDefScan(ws.root);
    const watcherCountBefore = allFileSystemWatchers.length;
    const manager = new EntityMappingManager({ subscriptions: [] } as never, undefined, { deferStartup: true });
    try {
      await manager.addRoot(ws.root);
      expect(watchersUnder(ws.root, watcherCountBefore)).toEqual([]);
      manager.ensureStartup();
      await manager.waitForInitialScan();
      expect(watchersUnder(ws.root, watcherCountBefore)).toEqual([
        '**/{types,alias}.xml',
        '**/*.def',
        '**/*.py'
      ]);
      expect(manager.getMapping('Hero')).toBeDefined();
    } finally {
      void manager.dispose();
    }
  });

  it('a folder removed and added back is indexed again when its scan root is deeper than the folder', async () => {
    // assetsRoot under the folder: the scan root is <root>/templates/assets/scripts,
    // so the scan loop's un-blacklist (the scan root, plus its parent only
    // when it ends in /scripts) never reaches the <root> key removeRoot
    // blacklisted. Every def under the folder then stays "under a removed
    // root" and the rescan drops it.
    const scriptsRel = 'templates/assets/scripts';
    const ws = buildLateWorkspace(makeTmpDir('readd'), scriptsRel);
    configurationOverrides.set('kbengine', { assetsRoot: path.join(ws.root, 'templates', 'assets') });
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(ws.root), name: 'late', index: 0 }];
    stubDefScan(ws.root, scriptsRel);
    resetScanRootCache();
    const manager = new EntityMappingManager({ subscriptions: [] } as never);
    try {
      await manager.waitForInitialScan();
      expect(manager.getMapping('Hero')?.properties.hp).toBeDefined();
      expect(await manager.resolveMethodImplementationGlobally('lateOnlyMethod')).toMatchObject({ filePath: ws.latePy });

      // Host flow: the removal event is answered first, the folder comes back later.
      manager.removeRoot(ws.root);
      expect(manager.getMapping('Hero')).toBeUndefined();

      await manager.addRoot(ws.root);
      expect(manager.getMapping('Hero')?.properties.hp).toBeDefined();
      expect(await manager.resolveMethodImplementationGlobally('lateOnlyMethod')).toMatchObject({ filePath: ws.latePy });

      // Events under the folder reach the maintenance chain again.
      fs.writeFileSync(ws.heroDef, HERO_DEF_WITH_MANA);
      const defWatcher = allFileSystemWatchers.find(watcher => {
        const pattern = watcher.pattern;
        return pattern instanceof RelativePattern && String(pattern.base) === ws.root && patternGlob(pattern) === '**/*.def';
      });
      expect(defWatcher).toBeDefined();
      defWatcher!.fireChange(Uri.file(ws.heroDef));
      await waitFor(() => manager.getMapping('Hero')?.properties.mana !== undefined);
      expect(manager.getMapping('Hero')?.properties.mana).toBeDefined();
    } finally {
      configurationOverrides.delete('kbengine');
      resetScanRootCache();
      void manager.dispose();
    }
  });
});
