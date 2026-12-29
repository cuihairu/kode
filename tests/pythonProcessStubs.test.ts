import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { describe, expect, it } from 'vitest';
import type * as vscode from 'vscode';
import { messages, window } from './helpers/vscodeStub';
import { parse } from 'jsonc-parser';
import {
  buildProcessEnvironments,
  DEFAULT_PYRIGHT_PYTHON_VERSION,
  resolvePyrightPythonVersion,
  syncProcessPythonConfiguration
} from '../src/pythonProcessConfig';
import type { PythonTargetDeps } from '../src/backend/pythonTarget';
import { pythonProcessFromPath, processApiSymbols } from '../src/backend/pythonProcess';
import { filterKbeSymbols } from '../src/kbeModuleIndex';
import { buildEntityTypeStubPlan } from '../src/entityTypeStubs';
import type { EntityMapping } from '../src/entityMapping';

const template = path.resolve(__dirname, '../typings');
const makeContext = (): vscode.ExtensionContext => {
  const memory = new Map<string, unknown>();
  return { workspaceState: { get: (key: string) => memory.get(key), update: async (key: string, value: unknown) => { memory.set(key, value); } } } as unknown as vscode.ExtensionContext;
};

/** Real-fs deps that count content reads/writes: the K-PYRIGHTCONFIG-002
 * takeover gate is asserted by "not even one read happened". */
const makeCountingDeps = () => {
  const calls = { reads: 0, writes: 0 };
  const deps = {
    exists: (file: string): boolean => fs.existsSync(file),
    readFile: (file: string): string => { calls.reads += 1; return fs.readFileSync(file, 'utf8'); },
    writeFile: (file: string, text: string): void => { calls.writes += 1; fs.writeFileSync(file, text, 'utf8'); },
    mkdir: (dir: string): void => { fs.mkdirSync(dir, { recursive: true }); }
  };
  return { deps, calls };
};

describe('process API selection', () => {
  it('maps script directory names, without matching unrelated ancestors', () => {
    expect(pythonProcessFromPath('/repo/scripts/base/Avatar.py')).toBe('base');
    expect(pythonProcessFromPath('C:\\repo\\scripts\\cell\\components\\Movement.py')).toBe('cell');
    expect(pythonProcessFromPath('/repo/scripts/bots/Avatar.py')).toBe('bots');
    expect(pythonProcessFromPath('/base/repo/scripts/common/shared.py')).toBeNull();
    expect(pythonProcessFromPath('/repo/scripts/baseapp/kbemain.py')).toBe('base');
  });

  it('uses the process catalog for TS completions and distinct createEntity signatures', () => {
    expect(filterKbeSymbols('createEntity', 'base').find(s => s.name === 'createEntity')?.signature).not.toContain('spaceID');
    expect(filterKbeSymbols('createEntity', 'cell').find(s => s.name === 'createEntity')?.signature).toContain('spaceID');
    expect(filterKbeSymbols('createEntity', 'bots')).toEqual([]);
    expect(filterKbeSymbols('addSpaceGeometryMapping', 'base')).toEqual([]);
    expect(filterKbeSymbols('Proxy', 'cell')).toEqual([]);
    expect(processApiSymbols('logger').some(s => s.name === 'executeRawDatabaseCommand')).toBe(false);
  });

  it('filters generated entity attributes and local methods by process', () => {
    const mapping = {
      name: 'Avatar', properties: { baseOnly: { line: 1 }, hp: { line: 2 } },
      propertyDefinitions: [
        { identity: { symbolName: 'baseOnly' }, typeName: 'INT32', domains: ['base'] },
        { identity: { symbolName: 'hp' }, typeName: 'INT32', domains: ['cell', 'client'] }
      ],
      methods: {
        save: [{ section: 'BaseMethods', line: 3, declaredArgs: [] }],
        move: [{ section: 'CellMethods', line: 4, declaredArgs: [], exposed: true }],
        sync: [{ section: 'ClientMethods', line: 5, declaredArgs: [] }]
      }
    } as unknown as EntityMapping;
    const base = buildEntityTypeStubPlan([mapping], [], { role: 'base' });
    const cell = buildEntityTypeStubPlan([mapping], [], { role: 'cell' });
    expect(base.entries[0].properties.map(p => p.name)).toEqual(['baseOnly']);
    expect(base.entries[0].methods.map(m => m.name)).toEqual(['save']);
    expect(cell.entries[0].properties.map(p => p.name)).toEqual(['hp']);
    expect(cell.entries[0].methods.map(m => m.name)).toEqual(['move']);
    expect(base.content).toContain('class AvatarCellMB(EntityCall):');
    expect(base.content).not.toContain('class AvatarMB(');
  });
});

describe('process Python configuration', () => {
  it('keeps sibling script and stub roots out of each role environment', () => {
    const envs = buildProcessEnvironments('/p', ['/p/scripts'], '/p/.kbengine/stubs', file =>
      ['/p/scripts/base', '/p/scripts/cell', '/p/scripts/bots'].includes(file.replace(/\\/g, '/')));
    const base = envs.find(e => e.root === 'scripts/base')!;
    expect(base.extraPaths[0]).toBe('.kbengine/stubs/base');
    expect(base.extraPaths).not.toContain('scripts/cell');
    expect(base.extraPaths).not.toContain('.kbengine/stubs/cell');
    // The shared script tree must not enter a role environment (each role
    // would re-analyze the whole tree); common stays reachable.
    expect(base.extraPaths).not.toContain('scripts');
    expect(base.extraPaths).toContain('scripts/common');
  });

  it('keeps the module-level stub root in every process environment for import Math', () => {
    const envs = buildProcessEnvironments('/p', ['/p/scripts'], '/p/.kbengine/stubs', () => true);
    expect(envs.length).toBeGreaterThan(0);
    for (const env of envs) {
      expect(env.extraPaths).toContain('.kbengine/stubs');
      expect(env.extraPaths).toContain('.kbengine/stubs/shared');
    }
  });

  it('adds every __init__.py-bearing sibling to the shared set (2026-12-25 user ruling)', () => {
    // common/utils have __init__.py; tools does not; baseapp is a role dir and
    // never shares a search path across roles even if it were a package.
    const inited = ['/p/scripts/common/__init__.py', '/p/scripts/utils/__init__.py',
      '/p/scripts/baseapp/__init__.py'];
    const roleDirs = ['/p/scripts/base', '/p/scripts/cell', '/p/scripts/bots'];
    const children = ['base', 'baseapp', 'bots', 'cell', 'common', 'logger', 'tools', 'utils'];
    const envs = buildProcessEnvironments('/p', ['/p/scripts'], '/p/.kbengine/stubs',
      file => roleDirs.includes(file.replace(/\\/g, '/')) || inited.includes(file.replace(/\\/g, '/')),
      [], undefined,
      () => children);
    for (const role of ['scripts/base', 'scripts/cell', 'scripts/bots']) {
      const env = envs.find(e => e.root === role)!;
      expect(env.extraPaths).toContain('scripts/common');
      expect(env.extraPaths).toContain('scripts/utils');
      expect(env.extraPaths).not.toContain('scripts/tools');
      expect(env.extraPaths).not.toContain('scripts/baseapp');
    }
    // Discovery is deduped against the unconditional common entry.
    const base = envs.find(e => e.root === 'scripts/base')!;
    expect(base.extraPaths.filter(p => p === 'scripts/common')).toHaveLength(1);
  });

  it('without listDir capability the shared set falls back to hardcoded common', () => {
    const envs = buildProcessEnvironments('/p', ['/p/scripts'], '/p/.kbengine/stubs', () => true);
    const base = envs.find(e => e.root === 'scripts/base')!;
    expect(base.extraPaths).toContain('scripts/common');
    expect(base.extraPaths).not.toContain('scripts/utils');
  });

  it('assets-first ordering: the assets root leads global extraPaths and every environment (K-PYRIGHTCONFIG-002)', () => {
    const envs = buildProcessEnvironments('/p', ['/p/scripts'], '/p/.kbengine/stubs', file =>
      ['/p/scripts/base', '/p/scripts/cell'].includes(file.replace(/\\/g, '/')), [], '/p/assets');
    // Every analysis context puts the assets root first.
    for (const env of envs) {
      expect(env.extraPaths[0]).toBe('assets');
    }
    // Role isolation is untouched: the assets head adds no role directory.
    const base = envs.find(e => e.root === 'scripts/base')!;
    expect(base.extraPaths).not.toContain('scripts/cell');
  });

  it('keeps generated KBEngine packages out of imports and selects role/shared API roots', () => {
    const envs = buildProcessEnvironments('/project', ['/project/scripts'], '/project/.kbengine/stubs', () => true,
      ['${workspaceFolder}/custom-types']);
    const base = envs.find(env => env.root === 'scripts/base')!;
    const cell = envs.find(env => env.root === 'scripts/cell')!;
    const shared = envs.find(env => env.root === '.kbengine/stubs/shared')!;

    expect(base.extraPaths.slice(0, 2)).toEqual(['.kbengine/stubs/base', '.kbengine/stubs/shared']);
    expect(cell.extraPaths.slice(0, 2)).toEqual(['.kbengine/stubs/cell', '.kbengine/stubs/shared']);
    expect(shared.extraPaths.slice(0, 2)).toEqual(['.kbengine/stubs/shared', '.kbengine/stubs']);
    for (const env of envs) {
      expect(env.extraPaths.some(entry => entry.includes('.kbengine/stubs/generated')),
        `${env.root} must not import generated inference stubs`).toBe(false);
    }
    expect(base.extraPaths.at(-1)).toBe('custom-types');
    expect(cell.extraPaths.at(-1)).toBe('custom-types');
  });

  it('K-PYRIGHTCONFIG-002: the generated config lands at the workspace root itself', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-process-rootpin-'));
    try {
      // A nested project root: the config is written here, never beside the
      // scripts tree or anywhere else.
      fs.mkdirSync(path.join(root, 'scripts/base'), { recursive: true });
      await syncProcessPythonConfiguration(makeContext(), root, [path.join(root, 'scripts')],
        path.join(root, '.kbengine/stubs'), []);
      expect(fs.existsSync(path.join(root, 'pyrightconfig.json'))).toBe(true);
      expect(fs.existsSync(path.join(root, 'scripts', 'pyrightconfig.json'))).toBe(false);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('creates on first sync, keeps user edits of the managed file, and stays idempotent', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-process-config-'));
    try {
      fs.mkdirSync(path.join(root, 'scripts/base'), { recursive: true });
      const config = path.join(root, 'pyrightconfig.json');
      const context = makeContext();
      const sync = () => syncProcessPythonConfiguration(context, root, [path.join(root, 'scripts')], path.join(root, 'custom-stubs'), ['/external/lib']);
      // First sync: the file does not exist yet, so it is created and marked
      // extension-managed (K-PYRIGHTCONFIG-002).
      await sync();
      const first = fs.readFileSync(config, 'utf8');
      expect(parse(first).executionEnvironments[0].root).toBe('scripts/base');
      expect(parse(first).stubPath).toBe('custom-stubs/_shared');
      expect(context.workspaceState.get(`kbengine.python.processConfig:${root}`)).toBeDefined();
      // A user edit of the managed file survives the next aligned sync:
      // the JSONC comment, pythonVersion and the user environment stay.
      fs.writeFileSync(config, '{\n// keep this comment\n"pythonVersion": "3.11",\n"executionEnvironments": [{"root":"."}],\n}\n');
      await sync();
      const edited = fs.readFileSync(config, 'utf8');
      expect(edited).toContain('// keep this comment');
      expect(parse(edited).pythonVersion).toBe('3.11');
      expect(parse(edited).executionEnvironments.at(-1).root).toBe('.');
      // Editing a managed environment turns it user-owned: the conflict
      // refusal keeps the edit verbatim instead of overwriting it.
      const conflicted = parse(edited);
      conflicted.executionEnvironments[0].extraPaths = ['my/custom/lib'];
      fs.writeFileSync(config, JSON.stringify(conflicted));
      await sync();
      expect(parse(fs.readFileSync(config, 'utf8')).executionEnvironments[0].extraPaths).toEqual(['my/custom/lib']);
      // Restored to the aligned content, a resync is byte-idempotent and
      // writes nothing.
      fs.writeFileSync(config, edited);
      const { deps, calls } = makeCountingDeps();
      await syncProcessPythonConfiguration(context, root, [path.join(root, 'scripts')], path.join(root, 'custom-stubs'), ['/external/lib'], deps);
      expect(fs.readFileSync(config, 'utf8')).toBe(edited);
      expect(calls.writes).toBe(0);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('lands discovered shared packages in the generated pyrightconfig (end to end)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-process-sharedpkgs-'));
    try {
      fs.mkdirSync(path.join(root, 'scripts/base'), { recursive: true });
      fs.mkdirSync(path.join(root, 'scripts/utils'), { recursive: true });
      fs.mkdirSync(path.join(root, 'scripts/tools'), { recursive: true });
      fs.writeFileSync(path.join(root, 'scripts/utils/__init__.py'), '');
      // tools has no __init__.py: a plain module dir is not a shared package
      const config = path.join(root, 'pyrightconfig.json');
      await syncProcessPythonConfiguration(makeContext(), root, [path.join(root, 'scripts')],
        path.join(root, '.kbengine/stubs'), []);
      const generated = parse(fs.readFileSync(config, 'utf8')) as {
        executionEnvironments: Array<{ root: string; extraPaths: string[] }>;
        extraPaths: string[];
      };
      const base = generated.executionEnvironments.find(env => env.root === 'scripts/base')!;
      expect(base.extraPaths).toContain('scripts/utils');
      expect(base.extraPaths).not.toContain('scripts/tools');
      // The global managed extraPaths carries the discovered shared packages
      // too: bare-name imports from them are legal engine runtime imports.
      expect(generated.extraPaths).toContain('scripts/utils');
      expect(generated.extraPaths).not.toContain('scripts/tools');
      // A resync is idempotent: the discovered set is stable across runs.
      const context = makeContext();
      const sync = () => syncProcessPythonConfiguration(context, root, [path.join(root, 'scripts')],
        path.join(root, '.kbengine/stubs'), []);
      await sync();
      const first = fs.readFileSync(config, 'utf8');
      await sync();
      expect(fs.readFileSync(config, 'utf8')).toBe(first);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('dedupes global extraPaths when user settings repeat managed roots', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-process-config-dedup-'));
    try {
      fs.mkdirSync(path.join(root, 'scripts/base'), { recursive: true });
      const config = path.join(root, 'pyrightconfig.json');
      const context = makeContext();
      // User settings may repeat managed roots in ${workspaceFolder} form;
      // the generated global extraPaths must collapse them, not append.
      const userPaths = ['${workspaceFolder}/scripts', '${workspaceFolder}/.kbengine/stubs'];
      const sync = () => syncProcessPythonConfiguration(context, root, [path.join(root, 'scripts')],
        path.join(root, '.kbengine/stubs'), userPaths);
      await sync();
      const first = fs.readFileSync(config, 'utf8');
      expect(parse(first).extraPaths).toEqual(['.kbengine/stubs/shared', 'scripts', '.kbengine/stubs']);
      await sync();
      expect(fs.readFileSync(config, 'utf8')).toBe(first);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('appends the asset root to extraPaths and keeps user entries verbatim', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-process-assets-'));
    try {
      fs.mkdirSync(path.join(root, 'scripts/base'), { recursive: true });
      fs.mkdirSync(path.join(root, 'assets'), { recursive: true });
      const config = path.join(root, 'pyrightconfig.json');
      const context = makeContext();
      const sync = () => syncProcessPythonConfiguration(context, root, [path.join(root, 'scripts')],
        path.join(root, '.kbengine/stubs'), [], undefined, undefined, path.join(root, 'assets'));
      await sync(); // extension-created baseline (K-PYRIGHTCONFIG-002)
      // The user then hand-edits the managed file: their own libs first and
      // their own stubPath. The next aligned sync keeps both verbatim and
      // only appends the managed tail (asset root included, the scripts root
      // not appended a second time).
      fs.writeFileSync(config,
        '{"extraPaths": ["my/custom/libs", "${workspaceFolder}/scripts"], "stubPath": "user-stubs"}\n');
      await sync();
      const first = fs.readFileSync(config, 'utf8');
      // User entries stay verbatim and first; the asset root leads the
      // managed segment (K-PYRIGHTCONFIG-002 assets-first order) and the
      // scripts root is not appended a second time.
      expect(parse(first).extraPaths).toEqual([
        'my/custom/libs', '${workspaceFolder}/scripts',
        'assets', '.kbengine/stubs/shared', '.kbengine/stubs'
      ]);
      // The asset-root merge must not disturb stubPath or the managed role
      // environment, and the user-owned stubPath stays untouched. The role
      // environment leads with the assets root too.
      expect(parse(first).stubPath).toBe('user-stubs');
      expect(parse(first).executionEnvironments[0].root).toBe('scripts/base');
      expect(parse(first).executionEnvironments[0].extraPaths[0]).toBe('assets');
      await sync();
      expect(fs.readFileSync(config, 'utf8')).toBe(first);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('drops the asset root when it is the workspace root itself', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-process-assets-wsroot-'));
    try {
      const config = path.join(root, 'pyrightconfig.json');
      await syncProcessPythonConfiguration(makeContext(), root, [], path.join(root, 'stubs'), [],
        undefined, undefined, root);
      expect(parse(fs.readFileSync(config, 'utf8')).extraPaths).toEqual(['stubs/shared', 'stubs']);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('preserves user stub paths and refuses a global KBEngine package that would mask every role', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-process-custom-path-'));
    try {
      const config = path.join(root, 'pyrightconfig.json');
      const context = makeContext();
      await syncProcessPythonConfiguration(context, root, [], path.join(root, 'stubs'), []);
      // The user hand-edits the managed file: their own stubPath + strict
      // mode; the aligned resync keeps both.
      fs.writeFileSync(config, '{"stubPath":"my-types", "typeCheckingMode":"strict"}\n');
      await syncProcessPythonConfiguration(context, root, [], path.join(root, 'stubs'), []);
      const merged = fs.readFileSync(config, 'utf8');
      expect(parse(merged).stubPath).toBe('my-types');
      expect(parse(merged).typeCheckingMode).toBe('strict');
      // A KBEngine package inside the user stub path would mask every role
      // selection: the refusal keeps the file byte-identical.
      fs.mkdirSync(path.join(root, 'my-types/KBEngine'), { recursive: true });
      fs.writeFileSync(path.join(root, 'my-types/KBEngine/__init__.pyi'), '# user package');
      await syncProcessPythonConfiguration(context, root, [], path.join(root, 'stubs'), []);
      expect(fs.readFileSync(config, 'utf8')).toBe(merged);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('K-PYRIGHTCONFIG-002: a user-authored config is never touched by the auto chain', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-process-takeover-'));
    try {
      fs.mkdirSync(path.join(root, 'scripts/base'), { recursive: true });
      const config = path.join(root, 'pyrightconfig.json');
      const original = '{\n  "typeCheckingMode": "strict",\n  "extraPaths": ["my/libs"],\n  "pythonVersion": "3.12"\n}\n';
      fs.writeFileSync(config, original);
      const context = makeContext();
      const { deps, calls } = makeCountingDeps();
      await syncProcessPythonConfiguration(context, root, [path.join(root, 'scripts')],
        path.join(root, '.kbengine/stubs'), ['/external/lib'], deps);
      // Not even a read: the auto chain returns before touching the file,
      // and no managed memory is recorded for it.
      expect(calls.reads).toBe(0);
      expect(calls.writes).toBe(0);
      expect(fs.readFileSync(config, 'utf8')).toBe(original);
      expect(context.workspaceState.get(`kbengine.python.processConfig:${root}`)).toBeUndefined();
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('K-PYRIGHTCONFIG-002: manual rerun must confirm; declining leaves the file untouched', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-process-manual-cancel-'));
    try {
      fs.mkdirSync(path.join(root, 'scripts/base'), { recursive: true });
      const config = path.join(root, 'pyrightconfig.json');
      const original = '{"typeCheckingMode": "strict"}\n';
      fs.writeFileSync(config, original);
      const { deps, calls } = makeCountingDeps();
      // The default fake window declines every dialog (returns undefined).
      await syncProcessPythonConfiguration(makeContext(), root, [path.join(root, 'scripts')],
        path.join(root, '.kbengine/stubs'), [], deps, undefined, undefined, { manual: true });
      expect(calls.writes).toBe(0);
      expect(fs.readFileSync(config, 'utf8')).toBe(original);
      expect(messages.warning.some(m => m.includes('pyrightconfig.json'))).toBe(true);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('K-PYRIGHTCONFIG-002: confirmed manual takeover merges managed keys and keeps user keys', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-process-manual-ok-'));
    try {
      fs.mkdirSync(path.join(root, 'scripts/base'), { recursive: true });
      const config = path.join(root, 'pyrightconfig.json');
      fs.writeFileSync(config, '{"typeCheckingMode": "strict", "extraPaths": ["my/libs"]}\n');
      const { deps, calls } = makeCountingDeps();
      const originalWarning = window.showWarningMessage;
      window.showWarningMessage = (async () => '重写') as typeof originalWarning;
      try {
        await syncProcessPythonConfiguration(makeContext(), root, [path.join(root, 'scripts')],
          path.join(root, '.kbengine/stubs'), [], deps, undefined, undefined, { manual: true });
      } finally {
        window.showWarningMessage = originalWarning;
      }
      expect(calls.writes).toBe(1);
      const merged = parse(fs.readFileSync(config, 'utf8'));
      // User keys survive verbatim; the managed segments join around them.
      expect(merged.typeCheckingMode).toBe('strict');
      expect(merged.extraPaths[0]).toBe('my/libs');
      expect(merged.extraPaths).toContain('.kbengine/stubs/shared');
      expect(merged.executionEnvironments[0].root).toBe('scripts/base');
      // The takeover is loud: the changed keys are announced.
      expect(messages.info.some(m => m.includes('变更键'))).toBe(true);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe('pyrightconfig Python version provenance and ownership', () => {
  const targetDeps = (overrides: Partial<PythonTargetDeps> = {}): PythonTargetDeps => ({
    configValue: () => undefined,
    engineRoot: () => null,
    listServerBinaries: () => [],
    readBinaryHead: () => null,
    ...overrides
  });

  const memoryConfigDeps = () => {
    const files = new Map<string, string>();
    const calls = { reads: 0, writes: 0 };
    return {
      files,
      calls,
      exists: (file: string) => files.has(file.replace(/\\/g, '/')),
      readFile: (file: string) => {
        calls.reads += 1;
        return files.get(file.replace(/\\/g, '/'))!;
      },
      writeFile: (file: string, text: string) => {
        calls.writes += 1;
        files.set(file.replace(/\\/g, '/'), text);
      },
      mkdir: () => {}
    };
  };
  const configText = (deps: ReturnType<typeof memoryConfigDeps>, root: string) =>
    parse(deps.files.get(path.join(root, 'pyrightconfig.json').replace(/\\/g, '/'))!) as Record<string, unknown>;

  it('prefers real engine binaries over the project target setting and records the source', () => {
    const result = resolvePyrightPythonVersion(targetDeps({
      configValue: () => '3.9.7',
      engineRoot: () => '/engine',
      listServerBinaries: () => ['/engine/baseapp', '/engine/cellapp'],
      readBinaryHead: () => Buffer.from('CPython Python 3.8.17 embedded')
    }));

    expect(result).toMatchObject({ version: '3.8.17', source: 'engine-binary' });
    expect(result.detail).toContain('引擎二进制扫描');
  });

  it('uses a valid project setting when the engine cannot be identified', () => {
    expect(resolvePyrightPythonVersion(targetDeps({ configValue: () => ' 3.10.12 ' })))
      .toMatchObject({ version: '3.10.12', source: 'project-setting' });
  });

  it.each([undefined, '', '3.7', 'v3.8.17', 'invalid'])(
    'uses 3.7.3 when neither engine nor project setting is valid: %s', value => {
      expect(resolvePyrightPythonVersion(targetDeps({ configValue: () => value })))
        .toMatchObject({ version: '3.7.3', source: 'default' });
      expect(DEFAULT_PYRIGHT_PYTHON_VERSION).toBe('3.7.3');
    }
  );

  it('generates the engine version once across base, cell and client environments, then stays idempotent', async () => {
    const root = '/project';
    const deps = memoryConfigDeps();
    for (const role of ['base', 'cell', 'client']) {
      deps.files.set(`${root}/scripts/${role}`, '');
    }
    const context = makeContext();
    let resolutions = 0;
    const sync = () => syncProcessPythonConfiguration(context, root, [`${root}/scripts`],
      `${root}/.kbengine/stubs`, [], deps, undefined, undefined, {
        resolvePythonVersion: () => { resolutions += 1; return '3.8.17'; }
      });

    await sync();
    expect(configText(deps, root).pythonVersion).toBe('3.8.17');
    expect((configText(deps, root).executionEnvironments as Array<{ root: string }>).map(env => env.root))
      .toEqual(expect.arrayContaining(['scripts/base', 'scripts/cell', 'scripts/client']));
    const first = [...deps.files.values()][0];
    const writes = deps.calls.writes;
    await sync();
    expect([...deps.files.values()][0]).toBe(first);
    expect(deps.calls.writes).toBe(writes);
    expect(resolutions).toBe(2);
    expect(context.workspaceState.get(`kbengine.python.processConfig:${root}`))
      .toMatchObject({ pythonVersion: '3.8.17' });
  });

  it('follows a changed engine version only while pythonVersion is extension-owned', async () => {
    const root = '/project';
    const deps = memoryConfigDeps();
    const context = makeContext();
    let engineVersion = '3.7.3';
    const sync = () => syncProcessPythonConfiguration(context, root, [], `${root}/stubs`, [],
      deps, undefined, undefined, { resolvePythonVersion: () => engineVersion });

    await sync();
    engineVersion = '3.8.17';
    await sync();
    expect(configText(deps, root).pythonVersion).toBe('3.8.17');
    expect(context.workspaceState.get(`kbengine.python.processConfig:${root}`))
      .toMatchObject({ pythonVersion: '3.8.17' });
  });

  it.each(['3.11.9', null, 'invalid'])('preserves an edited pythonVersion (%j) without engine probing', async value => {
    const root = '/project';
    const deps = memoryConfigDeps();
    const context = makeContext();
    await syncProcessPythonConfiguration(context, root, [], `${root}/stubs`, [], deps,
      undefined, undefined, { pythonVersion: '3.7.3' });
    const key = `${root}/pyrightconfig.json`;
    const original = deps.files.get(key)!;
    deps.files.set(key, JSON.stringify({ ...parse(original), pythonVersion: value }));
    const edited = deps.files.get(key)!;
    const writes = deps.calls.writes;
    let resolutions = 0;

    await syncProcessPythonConfiguration(context, root, [], `${root}/stubs`, [], deps,
      undefined, undefined, {
        resolvePythonVersion: () => { resolutions += 1; return '3.12.1'; }
      });

    expect(configText(deps, root).pythonVersion).toBe(value);
    expect(resolutions).toBe(0);
    expect(context.workspaceState.get(`kbengine.python.processConfig:${root}`))
      .toMatchObject({ pythonVersion: '3.7.3' });
    await syncProcessPythonConfiguration(context, root, [], `${root}/stubs`, [], deps,
      undefined, undefined, { resolvePythonVersion: () => { resolutions += 1; return '3.12.1'; } });
    expect(deps.files.get(key)).toBe(edited);
    expect(deps.calls.writes).toBe(writes);
    expect(resolutions).toBe(0);
  });

  it('uses the documented default when acquisition throws, and reinitializes a deleted managed key', async () => {
    const root = '/project';
    const deps = memoryConfigDeps();
    const context = makeContext();
    await syncProcessPythonConfiguration(context, root, [], `${root}/stubs`, [], deps,
      undefined, undefined, { resolvePythonVersion: () => { throw new Error('engine unavailable'); } });
    expect(configText(deps, root).pythonVersion).toBe('3.7.3');
    deps.files.set(`${root}/pyrightconfig.json`, '{}');

    await syncProcessPythonConfiguration(context, root, [], `${root}/stubs`, [], deps,
      undefined, undefined, { pythonVersion: '3.8.17' });
    expect(configText(deps, root).pythonVersion).toBe('3.8.17');
  });

  it('rejects an invalid caller-supplied version before using the lazy engine resolver', async () => {
    const root = '/project';
    const deps = memoryConfigDeps();
    let resolutions = 0;
    await syncProcessPythonConfiguration(makeContext(), root, [], `${root}/stubs`, [], deps,
      undefined, undefined, {
        pythonVersion: '3.8',
        resolvePythonVersion: () => { resolutions += 1; return '3.9.7'; }
      });

    expect(configText(deps, root).pythonVersion).toBe('3.9.7');
    expect(resolutions).toBe(1);
  });

  it('does not read, write or probe an existing unowned config during automatic sync', async () => {
    const root = '/project';
    const deps = memoryConfigDeps();
    deps.files.set(`${root}/pyrightconfig.json`, '{"pythonVersion": "3.11.9"}');
    let resolutions = 0;
    await syncProcessPythonConfiguration(makeContext(), root, [], `${root}/stubs`, [], deps,
      undefined, undefined, { resolvePythonVersion: () => { resolutions += 1; return '3.7.3'; } });
    expect(deps.calls).toEqual({ reads: 0, writes: 0 });
    expect(resolutions).toBe(0);
  });

  it('keeps JSONC comments and a user version during confirmed manual takeover, but fills a missing version', async () => {
    const root = '/project';
    const deps = memoryConfigDeps();
    const originalWarning = window.showWarningMessage;
    window.showWarningMessage = (async () => '重写') as typeof originalWarning;
    try {
      deps.files.set(`${root}/pyrightconfig.json`, '// keep comment\n{"pythonVersion": "3.11.9",}\n');
      let resolutions = 0;
      await syncProcessPythonConfiguration(makeContext(), root, [], `${root}/stubs`, [], deps,
        undefined, undefined, {
          manual: true,
          resolvePythonVersion: () => { resolutions += 1; return '3.8.17'; }
        });
      expect(configText(deps, root).pythonVersion).toBe('3.11.9');
      expect([...deps.files.values()].some(text => text.includes('// keep comment'))).toBe(true);
      expect(resolutions).toBe(0);
      deps.files.set(`${root}/pyrightconfig.json`, '{"typeCheckingMode":"strict"}\n');
      await syncProcessPythonConfiguration(makeContext(), root, [], `${root}/stubs`, [], deps,
        undefined, undefined, { manual: true, pythonVersion: '3.8.17' });
      expect(configText(deps, root).pythonVersion).toBe('3.8.17');
      expect(configText(deps, root).typeCheckingMode).toBe('strict');
    } finally {
      window.showWarningMessage = originalWarning;
    }
  });
});

const hasPyright = spawnSync('pyright', ['--version'], { encoding: 'utf8' }).status === 0;
describe.skipIf(!hasPyright)('real Pyright process isolation', () => {
  it('accepts legal calls and diagnoses cross-process APIs in the same project', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-process-pyright-'));
    try {
      const stubs = path.join(root, '.kbengine/stubs');
      fs.cpSync(template, stubs, { recursive: true });
      // Simulate an edited legacy root package: copy-if-absent preserves it,
      // but neither process nor common scripts may use this permissive face.
      fs.mkdirSync(path.join(stubs, 'KBEngine'), { recursive: true });
      fs.writeFileSync(path.join(stubs, 'KBEngine/__init__.pyi'), 'from typing import Any\ndef __getattr__(name: str) -> Any: ...\n');
      const samples: Record<string, string> = {
        base: `import KBEngine\nfrom typing import assert_type\ne = KBEngine.Entity()\nassert_type(e.id, int)\nassert_type(e.cellData, dict[str, object])  # replaced below\nKBEngine.createEntity("Avatar", {})\nKBEngine.listPathRes("scripts", ["py", "xml"])\nKBEngine.EntityComponent().owner.id\nKBEngine.addSpaceGeometryMapping(1, None, "world")  # EXPECT_ERROR\n`,
        cell: `import KBEngine\nfrom typing import assert_type\ne = KBEngine.Entity()\nassert_type(e.position, KBEngine.Vector3)\nassert_type(e.position.x, float)\nassert_type(KBEngine.raycast(1, (0, 0, 0), (1, 0, 1)), tuple[tuple[float, float, float], ...] | None)\ne.position = KBEngine.Vector3()\ne.direction = KBEngine.Vector3((0, 0, 0))\nKBEngine.createEntity("Avatar", 1, (0, 0, 0), (0, 0, 0))\nKBEngine.EntityComponent().owner.id\nKBEngine.charge("order", 1, b"", print)  # EXPECT_ERROR\n`,
        bots: `import KBEngine\nfrom typing import assert_type\nKBEngine.addBots(1)\ne = KBEngine.Entity()\nassert_type(e.id, int)\nKBEngine.player()\nKBEngine.createEntity("Avatar")  # EXPECT_ERROR\n`,
        logger: `import KBEngine\nKBEngine.addTimer(1.0, 0.0, print)\nKBEngine.executeRawDatabaseCommand("SELECT 1")  # EXPECT_ERROR\n`,
        common: `import KBEngine\nimport Math\nfrom Math import Vector2 as MathVector2, Vector3 as MathVector3, Vector4 as MathVector4\nfrom typing import assert_type\nassert_type(Math.Vector2(1, 2), MathVector2)\nassert_type(Math.Vector3(1, 2, 3), MathVector3)\nassert_type(Math.Vector4(1, 2, 3, 4), MathVector4)\nassert_type(Math.Vector3(1, 2, 3), KBEngine.Vector3)\nKBEngine.Vector3()\nKBEngine.createEntity("Avatar")  # EXPECT_ERROR\n`
      };
      const mapping = {
        name: 'Avatar', properties: { baseOnly: { line: 1 }, hp: { line: 2 } },
        propertyDefinitions: [
          { identity: { symbolName: 'baseOnly' }, typeName: 'INT32', domains: ['base'] },
          { identity: { symbolName: 'hp' }, typeName: 'INT32', domains: ['cell', 'client'] }
        ],
        methods: {
          save: [{ section: 'BaseMethods', line: 3, declaredArgs: [] }],
          move: [{ section: 'CellMethods', line: 4, declaredArgs: [], exposed: true }]
        }
      } as unknown as EntityMapping;
      for (const role of ['base', 'cell', 'bots', 'client'] as const) {
        const plan = buildEntityTypeStubPlan([mapping], [], { role: role === 'bots' ? 'client' : role });
        fs.writeFileSync(path.join(stubs, role, 'entity_types.pyi'), plan.content!);
        if (role in samples) {
          samples[role] += `from entity_types import Avatar\nassert_type(Avatar().${role === 'base' ? 'baseOnly' : 'hp'}, int)\n`;
        }
      }
      samples.base = samples.base.replace('assert_type(e.cellData, dict[str, object])  # replaced below', 'assert_type(e.cellData, dict[str, Any])').replace('from typing import assert_type', 'from typing import assert_type, Any');
      const expected = new Set<string>();
      for (const [role, source] of Object.entries(samples)) {
        const dir = path.join(root, 'scripts', role);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'probe.py'), source);
        source.split('\n').forEach((line, index) => {
          if (line.includes('EXPECT_ERROR')) { expected.add(`${role}:${index}`); }
        });
      }
      // K-PYRIGHTCONFIG-002: the auto chain only touches a file it created,
      // so bootstrap the managed config first, then merge the user keys in.
      const context = makeContext();
      await syncProcessPythonConfiguration(context, root, [path.join(root, 'scripts')], stubs, []);
      fs.writeFileSync(path.join(root, 'pyrightconfig.json'), JSON.stringify({
        include: ['scripts', ...['base', 'cell', 'bots', 'client'].map(role => `.kbengine/stubs/${role}/entity_types.pyi`)],
        pythonVersion: '3.11', typeCheckingMode: 'strict'
      }));
      await syncProcessPythonConfiguration(context, root, [path.join(root, 'scripts')], stubs, []);
      const result = spawnSync('pyright', ['--outputjson', '-p', root], { encoding: 'utf8', timeout: 20000 });
      expect(result.error).toBeUndefined();
      const report = JSON.parse(result.stdout);
      const errors = report.generalDiagnostics.filter((d: { severity: string }) => d.severity === 'error');
      const actual = new Set(errors.map((d: { file: string; range: { start: { line: number } } }) => `${path.basename(path.dirname(d.file))}:${d.range.start.line}`));
      expect(actual, JSON.stringify(errors, null, 2)).toEqual(expected);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }, 30000);

  it('checks every shipped .pyi for unresolved annotations and invalid overrides', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-shipped-typings-'));
    try {
      fs.writeFileSync(path.join(root, 'pyrightconfig.json'), JSON.stringify({
        include: [template], extraPaths: [path.join(template, 'shared')], reportMissingModuleSource: false
      }));
      const result = spawnSync('pyright', ['--pythonversion', '3.11', '--outputjson', '-p', root], { encoding: 'utf8', timeout: 20000 });
      expect(result.error).toBeUndefined();
      const report = JSON.parse(result.stdout);
      expect(report.summary.errorCount, JSON.stringify(report.generalDiagnostics, null, 2)).toBe(0);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }, 30000);
});
