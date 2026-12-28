import { build } from 'esbuild';
import * as projection from '../src/backend/configProjectionHost';
import { it, expect, vi } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createMessageConnection, StreamMessageReader, StreamMessageWriter } from 'vscode-jsonrpc/node';
import { DEMO_ASSETS_ROOT } from './helpers/demoAssets';
import { configurationOverrides, Uri, workspace } from './helpers/vscodeStub';
import { exportConfigTypedDictStubs } from '../src/exportConfigTypedDictStubs';
import { fileSystemInferDeps, runInfer } from '../src/inferPipeline';

const binary = process.env.KODE_TEST_PYREFLY;
const init = [
  'from .GameTables import GAME_ITEMS',
  'from .secondary import get as secondary',
  'GROUPS = {}', 'INDEX = {}', 'NAMES = {}', 'COPY = {}',
  'def load():',
  '    table = GAME_ITEMS',
  '    COPY.update(table)',
  '    for k in table:',
  '        item = table[k]',
  '        GROUPS.setdefault(item["quality"], []).append(item)',
  '        INDEX[k] = item',
  '    for k, row in INDEX.items():',
  '        NAMES[row["name"]] = row',
  'def group(k): return GROUPS[k]',
  'def named(name): return NAMES[name]',
  'def other(k): return secondary(k)'
].join('\n');

async function checkEditor(root: string, code: string) {
  const proc = spawn(binary!, ['lsp', '--indexing-mode', 'lazy-blocking'], { cwd: root, windowsHide: true });
  proc.stderr.resume();
  const rpc = createMessageConnection(new StreamMessageReader(proc.stdout), new StreamMessageWriter(proc.stdin));
  rpc.onRequest('workspace/configuration', (params: any) => params.items.map(() => null));
  rpc.listen();
  try {
    const rootUri = pathToFileURL(root).href;
    await rpc.sendRequest('initialize', { processId: process.pid, rootUri, capabilities: {},
      workspaceFolders: [{ uri: rootUri, name: 'demo' }] });
    await rpc.sendNotification('initialized', {});
    const uri = pathToFileURL(join(root, 'use.py')).href;
    await rpc.sendNotification('textDocument/didOpen', { textDocument: { uri, languageId: 'python', version: 1, text: code } });
    for (const line of [1, 2, 3]) {
      const text = code.split('\n')[line];
      const hover = await rpc.sendRequest('textDocument/hover', { textDocument: { uri }, position: { line, character: 1 } });
      expect(JSON.stringify(hover)).toContain('Item');
      const response: any = await rpc.sendRequest('textDocument/completion', {
        textDocument: { uri }, position: { line, character: text.indexOf('"price"') + 1 }
      });
      const items = response?.items ?? response ?? [];
      expect(items.map((item: any) => item.label).join(' ')).toContain('price');
    }
    await rpc.sendRequest('shutdown');
    await rpc.sendNotification('exit');
  } finally {
    rpc.dispose();
    proc.kill();
  }
}

it.runIf(binary)('checks demo managed stubs with real stubgen, hover and completion', async () => {
  const root = mkdtempSync(join(tmpdir(), 'kode-flow-'));
  const workerPath = join(root, 'pythonParserWorker.js');
  const worker = new projection.ProjectionHost(workerPath);
  const dispatch = vi.spyOn(projection, 'runProjection').mockImplementation((job, cancelled) => worker.run(job, cancelled));
  const previous = workspace.workspaceFolders;
  const prior = configurationOverrides.get('kbengine');
  try {
    await build({ entryPoints: ['src/pythonParserWorker.ts'], outfile: workerPath, bundle: true, platform: 'node', target: 'node18' });
    cpSync(join(DEMO_ASSETS_ROOT, 'scripts'), join(root, 'scripts'), { recursive: true });
    const dir = 'scripts/data/config/';
    writeFileSync(join(root, dir, '__init__.py'), init);
    writeFileSync(join(root, dir, 'secondary.py'), 'from .GameTables import GAME_ITEMS\ndef get(k): return GAME_ITEMS[k]\n');
    const code = [
      'from config import group, named, other',
      'group(1)[0]["price"]', 'named("ore")["price"]', 'other(1)["price"]',
      'bad: str = group(1)[0]["price"]', 'named(1)', 'other(1)["bad_field"]'
    ].join('\n');
    writeFileSync(join(root, 'use.py'), code);
    writeFileSync(join(root, 'pyrefly.toml'), 'search-path = [".kbengine/stubs/generated/data"]\nproject-includes = ["use.py"]\n');
    workspace.workspaceFolders = [{ uri: Uri.file(root), name: 'demo', index: 0 }];
    configurationOverrides.set('kbengine', { 'infer.pyreflyPath': binary, 'infer.enabled': true });
    const memory = new Map();
    const context = { workspaceState: {
      get: (k: string) => memory.get(k), update: async (k: string, v: unknown) => { memory.set(k,v); }
    }, subscriptions: [] } as any;
    const files = ['__init__.py', 'GameTables.py', 'secondary.py'];
    for (const stage of ['cold', 'save', 'avatar']) {
      if (stage === 'avatar') {
        const avatar = join(root, 'scripts/base/Avatar.py');
        writeFileSync(avatar, readFileSync(avatar, 'utf8') + '\ndef flow_probe() -> int: return 1\n');
      }
      if (stage === 'save') { writeFileSync(join(root, dir, '__init__.py'), init + '\ndef version(): return 1\n'); }
      const start = performance.now();
      let flow: any;
      await exportConfigTypedDictStubs(undefined, { silent: true,
        sources: () => files.map(name => ({ file: dir + name, text: readFileSync(join(root, dir, name), 'utf8') })),
        onFlow: result => { flow = result; }
      });
      const inferStart = performance.now();
      const targets = new Set<string>();
      const result = await runInfer(context, { ...fileSystemInferDeps, spawn: async (cmd, args, opts) => {
        if (args[0] === 'stubgen') { for (const a of args) { if (a.endsWith('.py')) { targets.add(a); } } }
        return fileSystemInferDeps.spawn(cmd, args, opts);
      } }, { silent: true, reuse: true });
      console.log('config-flow', {stage, configMs: Math.round(inferStart - start), totalMs: Math.round(performance.now() - start),
        rounds: flow.rounds, modules: flow.recomputed.size, targets: targets.size, exits: result.exitCodes });
      expect(result.status).toBe('ran');
      if (stage === 'save') { expect(targets.size).toBeLessThan(100); }
      if (stage === 'avatar') { expect(targets.size).toBe(1); }
      expect(result.exitCodes.every(code => code === 0)).toBe(true);
      for (const name of files) {
        const managed = readFileSync(join(root, '.kbengine/stubs/_shared', dir, name + 'i'), 'utf8');
        expect(readFileSync(join(root, '.kbengine/stubs/generated/data/config', name + 'i'), 'utf8')).toBe(managed);
        expect(existsSync(join(root, dir, name + 'i'))).toBe(false);
        if (name === '__init__.py') {
          for (const binding of ['GROUPS', 'INDEX', 'NAMES', 'COPY']) {
            expect(managed).toMatch(new RegExp('^' + binding + ': dict\\[', 'm'));
          }
          expect(managed).not.toMatch(/\bAny\b/);
        }
      }
    }
    const check = spawnSync(binary!, ['check','use.py'], { cwd: root, encoding: 'utf8', timeout: 20000 });
    const log = check.stdout + check.stderr;
    for (const n of [5,6,7]) { expect(log).toContain('use.py:' + n + ':'); }
    expect(log).not.toMatch(/use.py:[1234]:|\.pyi:\d+:/);
    await checkEditor(root, code);
    expect(dispatch).toHaveBeenCalled();
  } finally {
    dispatch.mockRestore();
    worker.dispose();
    workspace.workspaceFolders = previous;
    if (prior) { configurationOverrides.set('kbengine', prior); } else { configurationOverrides.delete('kbengine'); }
    rmSync(root, {recursive:true,force:true,maxRetries:3});
  }
}, 180000);
