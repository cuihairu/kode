import * as fs from 'node:fs';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import { EntityMappingManager } from '../src/entityMapping';
import { setKodeCoreShadowGate } from '../src/backend/kodeCoreShadowFaces';
import { Uri, workspace } from './helpers/vscodeStub';
import { patternGlob } from './helpers/findPattern';
import { DEMO_ASSETS_ROOT } from './helpers/demoAssets';

it('bounds cumulative symbol waits across demo discovery batches', async () => {
  const { findFiles, workspaceFolders } = workspace;
  const root = DEMO_ASSETS_ROOT;
  const defs = path.join(root, 'scripts', 'entity_defs');
  const files = fs.readdirSync(defs).filter(f => f.endsWith('.def'));
  workspace.workspaceFolders = [{ uri: Uri.file(root), name: 'demo', index: 0 }];
  workspace.findFiles = (async (raw: unknown) => patternGlob(raw).includes('*.def')
    ? files.map(f => Uri.file(path.join(defs, f))) : []) as never;
  let calls = 0;
  setKodeCoreShadowGate({
    async runInRust(method: string) {
      if (method === '$/kode/python/symbols') {
        calls++;
        await new Promise(resolve => setTimeout(resolve, 150));
      }
      return { ok: false };
    }
  } as never);
  const manager = new EntityMappingManager({ subscriptions: [] });
  try {
    const checkpoints: number[] = [];
    const timer = setInterval(() => checkpoints.push(manager.getAllMappings().length), 1);
    try { await manager.waitForInitialScan(); } finally { clearInterval(timer); }
    expect(checkpoints.some(n => n > 6 && n < files.length)).toBe(true);
    expect(manager.isInitialScanComplete()).toBe(true);
    expect(manager.getAllMappings().length).toBe(files.length);
    expect(manager.getIndex('Avatar')?.pythonMethods.length).toBeGreaterThan(0);
    expect(calls).toBeGreaterThan(0);
    expect(calls).toBeLessThanOrEqual(4);
  } finally {
    manager.dispose();
    setKodeCoreShadowGate(null);
    workspace.findFiles = findFiles;
    workspace.workspaceFolders = workspaceFolders;
  }
}, 20000);
