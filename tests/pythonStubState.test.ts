import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  formatPythonStubStateLens,
  pythonFileStubState,
  PythonStubStateCodeLensProvider,
  type PythonStubStateDeps
} from '../src/pythonStubStateLens';
import { generatedStubPath } from '../src/backend/inferredEnrichment';
import { makeTextDocument, type MinimalTextDocument } from './helpers/vscodeStub';

// IDE-UX-014: for the current Python file the lens distinguishes the three
// stub consumption states — available (stub at least as new as the source),
// missing (no generated stub), stale (source changed after the stub was
// written). The stub path derivation is shared with the pipeline
// (generatedStubPath), so the lens never disagrees with the reuse check.

let root = '';

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-stub-state-'));
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const makeDeps = (overrides: Partial<PythonStubStateDeps> = {}): PythonStubStateDeps => ({
  enabled: () => true,
  resolveWorkspaceRoot: () => root,
  managedDir: () => '.kbengine',
  exists: file => fs.existsSync(file),
  stat: async file => await fs.promises.stat(file),
  ...overrides
});

const writeSource = (rel: string, content: string): string => {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
};

const writeStubFor = (source: string, when?: Date): string => {
  // the true derived location (same helper the pipeline's reuse check uses)
  const stub = generatedStubPath(root, '.kbengine', source) as string;
  fs.mkdirSync(path.dirname(stub), { recursive: true });
  fs.writeFileSync(stub, '# generated\n');
  if (when) {
    fs.utimesSync(stub, when, when);
  }
  return stub;
};

const lensOf = async (provider: PythonStubStateCodeLensProvider, file: string): Promise<unknown[]> => {
  const document = makeTextDocument('print("x")\n', { fileName: file, languageId: 'python' }) as MinimalTextDocument;
  return provider.provideCodeLenses(document as unknown as import('vscode').TextDocument,
    new (await import('vscode')).CancellationToken());
};

describe('pythonFileStubState(三态判定)', () => {
  it('available: stub exists and is at least as new as the source', async () => {
    const source = writeSource('scripts/base/Avatar.py', 'class Avatar:\n    pass\n');
    const stub = writeStubFor(source);
    const state = await pythonFileStubState(source, makeDeps());
    expect(state?.state).toBe('available');
    expect(state?.stubPath).toBe(stub);
    // the lens and the pipeline share one derivation for where a stub lives
    expect(state?.stubPath).toBe(generatedStubPath(root, '.kbengine', source));
  });

  it('stale: the source changed after the stub was written', async () => {
    const source = writeSource('scripts/base/Avatar.py', 'class Avatar:\n    pass\n');
    writeStubFor(source, new Date(Date.now() - 60_000));
    const state = await pythonFileStubState(source, makeDeps());
    expect(state?.state).toBe('stale');
  });

  it('missing: no generated stub for the module', async () => {
    const source = writeSource('scripts/base/Orphan.py', 'class Orphan:\n    pass\n');
    const state = await pythonFileStubState(source, makeDeps());
    expect(state?.state).toBe('missing');
  });

  it('missing: an unreadable source or stub never fabricates availability', async () => {
    const source = writeSource('scripts/base/Gone.py', 'x = 1\n');
    const stub = writeStubFor(source);
    fs.rmSync(source);
    const state = await pythonFileStubState(source, makeDeps());
    expect(state?.state).toBe('missing');
    expect(fs.existsSync(stub)).toBe(true);
  });

  it('maps an assetsRoot source outside the workspace through its scripts-relative path', async () => {
    const externalScripts = path.join(path.dirname(root), `${path.basename(root)}-assets`, 'scripts');
    const source = path.join(externalScripts, 'base', 'Avatar.py');
    const stub = generatedStubPath(root, '.kbengine', source);
    expect(stub).toBe(path.join(root, '.kbengine', 'stubs', 'generated', 'base', 'Avatar.pyi'));
  });

  it('maps server_assets/scripts sources without duplicating server_assets in the generated tree', () => {
    const source = path.join(root, 'server_assets', 'scripts', 'base', 'Avatar.py');
    expect(generatedStubPath(root, '.kbengine', source)).toBe(
      path.join(root, '.kbengine', 'stubs', 'generated', 'base', 'Avatar.pyi')
    );
  });

  it('returns null when a Python source is outside any scripts root', () => {
    expect(generatedStubPath(root, '.kbengine', path.join(path.dirname(root), 'free', 'Free.py'))).toBeNull();
  });
});

describe('PythonStubStateCodeLensProvider(文件顶桩状态 lens)', () => {
  it('mounts one lens with the state text; click runs kbengine.infer.run', async () => {
    const source = writeSource('scripts/base/Avatar.py', 'x = 1\n');
    writeStubFor(source);
    const provider = new PythonStubStateCodeLensProvider(makeDeps());
    const lenses = (await lensOf(provider, source)) as Array<{ command?: { title: string; command: string }; range: { start: { line: number } } }>;
    expect(lenses).toHaveLength(1);
    expect(lenses[0].range.start.line).toBe(0);
    expect(lenses[0].command?.command).toBe('kbengine.infer.run');
    expect(lenses[0].command?.title).toContain('Stubs');
  });

  it('infer disabled: no lens (silence is honest, the pipeline is off)', async () => {
    const source = writeSource('scripts/base/Avatar.py', 'x = 1\n');
    writeStubFor(source);
    const provider = new PythonStubStateCodeLensProvider(makeDeps({ enabled: () => false }));
    expect(await lensOf(provider, source)).toEqual([]);
  });

  it('refresh fires onDidChangeCodeLenses', () => {
    const provider = new PythonStubStateCodeLensProvider(makeDeps());
    let fired = 0;
    provider.onDidChangeCodeLenses(() => {
      fired += 1;
    });
    provider.refresh();
    expect(fired).toBe(1);
  });
});

describe('formatPythonStubStateLens(三态文案)', () => {
  it('three states carry three distinct texts', () => {
    const texts = ['available', 'missing', 'stale'].map(state =>
      formatPythonStubStateLens(state as 'available' | 'missing' | 'stale')
    );
    expect(new Set(texts).size).toBe(3);
  });
});
