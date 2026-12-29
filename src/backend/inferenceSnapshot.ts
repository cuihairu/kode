import { createHash, randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import * as path from 'path';
import { pythonTypeFingerprints, type PythonTypeFingerprints, type ModuleSurface } from './pythonTypeFingerprints';
import { pythonProcessFromPath } from './pythonProcess';
import { maskPythonNonCode } from './pythonLexicalMask';

type RecordRow = PythonTypeFingerprints & { imports: string[]; surface: ModuleSurface };
export type Snapshot = { format: 2; scope: string; rows: [string, RecordRow][]; digest: string };
const hash = (text: string) => createHash('sha256').update(text).digest('hex');

function restore(previous: Snapshot | undefined, scope: string) {
  const empty = new Map<string, RecordRow>();
  if (previous?.format !== 2 || previous.scope !== scope || !Array.isArray(previous.rows)) { return empty; }
  if (hash(JSON.stringify(previous.rows)) !== previous.digest) { return empty; }
  for (const entry of previous.rows) {
    if (!Array.isArray(entry) || typeof entry[0] !== 'string' || !entry[1] ||
        typeof entry[1].surface?.shared !== 'string' || !Array.isArray(entry[1].surface.functions) ||
        !entry[1].surface.functions.every(pair => Array.isArray(pair) && pair.length === 2 && pair.every(s => typeof s === 'string')) ||
        !Array.isArray(entry[1].imports) || !entry[1].imports.every(i => typeof i === 'string') ||
        ![entry[1].values, entry[1].literals, entry[1].signature].every(s => typeof s === 'string')) { return new Map<string, RecordRow>(); }
    empty.set(...entry);
  }
  return empty;
}

function importModules(source: string, relative: string): string[] {
  const names = new Set<string>();
  const clean = maskPythonNonCode(source);
  const folder = relative.split('/').slice(0, -1);
  for (const match of clean.matchAll(/^[ \t]*(?:from\s+([\w.]+)\s+import\s+|import\s+)(\([^)]*\)|[^;\n]+)/gm)) {
    let prefix = match[1] ?? '';
    const dots = /^\.+/.exec(prefix)?.[0].length ?? 0;
    if (dots) { prefix = [...folder.slice(0, Math.max(0, folder.length + 1 - dots)), prefix.slice(dots)].filter(Boolean).join('.'); }
    if (prefix && match[2].includes('*')) { names.add(prefix); }
    for (const symbol of match[2].replace(/[()]/g, '').split(',')) {
      const id = /^[\w.]+/.exec(symbol.trim())?.[0];
      if (id) { names.add(prefix ? prefix + ':' + id : id); }
    }
  }
  return [...names].sort();
}

// Only stable fingerprints and module identifiers cross restarts. No source bodies.
export async function buildInferenceSnapshot(
  root: string, files: readonly string[], environment: string, shadows: ReadonlyMap<string, string>,
  previous?: Snapshot
) {
  const scope = hash(JSON.stringify([root, environment]));
  const cached = restore(previous, scope);
  const rows = new Map<string, RecordRow>();
  const paths = new Map<string, string>();
  const own = new Map<string, string>();
  const common = new Map<string, string>();
  let parsed = 0;
  let slice = performance.now();
  for (const file of files) {
    const relative = path.relative(root, file).replace(/\\/g, '/');
    const id = relative.replace(/\.py$/, '').replace(/\/__init__$/, '').replace(/\//g, '.');
    const role = pythonProcessFromPath(file);
    paths.set(id, file);
    if (role) { paths.set(role + ':' + id.slice(id.indexOf('.') + 1), file); }
    try {
      const source = await fs.readFile(file, 'utf8');
      const prior = cached.get(file);
      let row: RecordRow;
      if (prior && prior.values === hash(source)) { row = prior; }
      else {
        parsed++;
        const surface: ModuleSurface = { shared: '', functions: [] };
        row = { ...pythonTypeFingerprints(source, surface), surface, imports: importModules(source, relative) };
      }
      rows.set(file, row);
      own.set(file, hash(JSON.stringify([row.signature, row.literals, shadows.get(id)])));
      common.set(file, hash(JSON.stringify([row.surface.shared || row.signature, shadows.get(id)])));
    } catch {
      // Never reuse a failed read as proof of equivalence.
      const invalid = 'unreadable:' + process.hrtime.bigint();
      rows.set(file, { values: invalid, signature: invalid, literals: invalid, imports: [], surface: { shared: invalid, functions: [] } });
      own.set(file, invalid);
    }
    if (performance.now() - slice > 6) {
      await new Promise<void>(resolve => setImmediate(resolve));
      slice = performance.now();
    }
  }
  const edges = new Map<string, Set<string>>();
  const references = new Map<string, string[]>();
  for (const [file, row] of rows) {
    const role = pythonProcessFromPath(file);
    const dependencies = new Set<string>();
    const symbols: string[] = [];
    const record = (name: string, member?: string) => {
      const dependency = (role && paths.get(role + ':' + name)) || paths.get(name) ||
        paths.get('data.' + name) || paths.get('common.' + name);
      if (!dependency) { return; }
      const targetRole = pythonProcessFromPath(dependency);
      if (targetRole && targetRole !== role) { return; }
      dependencies.add(dependency);
      const surface = rows.get(dependency)?.surface;
      const signature = member && surface?.shared
        ? [common.get(dependency), surface.functions.find(([key]) => key === member)?.[1]]
        : own.get(dependency);
      symbols.push(JSON.stringify([dependency, member, signature]));
    };
    for (const imported of row.imports) {
      const [name, member] = imported.split(':');
      record(name, member);
      if (member) { record(name + '.' + member); }
    }
    references.set(file, symbols);
    edges.set(file, dependencies);
  }
  const inputs: Array<readonly [string, string, string, string]> = [];
  for (const [file, row] of rows) {
    const visited = new Set([file]);
    for (const current of visited) {
      for (const dep of edges.get(current) ?? []) { visited.add(dep); }
    }
    const signature = hash(JSON.stringify([own.get(file), [...visited].sort().map(f => [f, references.get(f)])]));
    inputs.push([file, signature, row.literals, row.values]);
    if (performance.now() - slice > 6) {
      await new Promise<void>(resolve => setImmediate(resolve));
      slice = performance.now();
    }
  }
  const entries = [...rows.entries()];
  const snapshot: Snapshot = { format: 2, scope, rows: entries, digest: hash(JSON.stringify(entries)) };
  return { snapshot, inputs, parsed, edges };
}

type Checkpoint = { snapshot: Snapshot; modules: [string, string][] };

export function checkpointPath(directory: string, scripts: string) {
  return path.join(directory, 'cache', 'inputs-' + hash(scripts).slice(0, 24) + '.json');
}

export function readCheckpoint(input: unknown, scripts: string, environment: string) {
  try {
    const { data, digest } = input as { data: Checkpoint; digest: string };
    if (hash(JSON.stringify(data)) !== digest) { return; }
    const rows = restore(data.snapshot, hash(JSON.stringify([scripts, environment])));
    if (!rows.size || data.modules.length !== rows.size) { return; }
    const modules = new Map(data.modules);
    if (modules.size !== rows.size) { return; }
    for (const [name, signature] of modules) {
      if (!rows.has(name) || !/^[0-9a-f]{64}:[0-9a-f]{64}$/.test(signature)) { return; }
    }
    return { snapshot: data.snapshot, modules };
  } catch { return; }
}

export async function restoreCheckpoint(file: string, scripts: string, environment: string) {
  try {
    if ((await fs.stat(file)).size > 32 * 1024 * 1024) { return; }
    return readCheckpoint(JSON.parse(await fs.readFile(file, 'utf8')), scripts, environment);
  } catch { return; }
}

export function checkpointData(snapshot: Snapshot, inputs: ReadonlyArray<readonly [string, string, string, string]>) {
  const data: Checkpoint = { snapshot, modules: inputs.map(([name, signature, literals]) => [name, signature + ':' + literals]) };
  return { data, digest: hash(JSON.stringify(data)) };
}

export async function saveCheckpoint(file: string, entry: ReturnType<typeof checkpointData>, current: () => boolean) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  await fs.mkdir(path.dirname(file), { recursive: true });
  try {
    await fs.writeFile(temporary, JSON.stringify(entry), { flag: 'wx' });
    if (current()) { await fs.rename(temporary, file); }
  } finally { await fs.unlink(temporary).catch(() => undefined); }
}
