// RUST-174 bind API metadata to the real engine source: resolve curated KBE symbols to
// definition anchors on the real engine checkout (Python = the declaration line in the engine typings .pyi, the same acceptance
// criteria as the engine-source conditional cases in tests/kbeModuleIndex.test.ts; C++ = bounded scan for the `class X`
// declaration line by cppClassName in the src/lib headers).
// anchor drift gives only the file, never a fake line; engine absent / scan saw nothing / no anchor name each typed honestly,
// never a fabricated location. Version constraints reuse engineApiVersionAnnotation.
// pure module, does not import vscode; fs injected via deps.

import * as path from 'path';
import { engineApiVersionAnnotation, type KbeSymbolEntry } from '../kbeModuleIndex';

/**
 * Engine typings anchor candidates (sourceFile relative path such as typings/_KBEngine_common.pyi):
 * typings is **the user's own engine stub package** (2026-11-24 user order), located in the fork at the
 * repository root (sibling of the engine install root), not inside the install root. engineRoot semantics = the kbe directory
 * itself, hence two candidates: typings/ inside the install root first, falling back to the typings/ of the repository root
 * (parent of the install root). The pure path function does no disk probing -- the first hit is chosen by the caller via deps.existsSync;
 * when none exists it lands on the first-candidate shape (existsSync judges engine-absent, existence never fabricated).
 */
export function resolveEngineTypingsCandidates(engineRoot: string, relativePath: string): string[] {
  const direct = path.join(engineRoot, relativePath);
  if (!relativePath.startsWith('typings/')) {
    return [direct];
  }
  const sibling = path.join(path.dirname(engineRoot), relativePath);
  return sibling === direct ? [direct] : [direct, sibling];
}

/** Python definition resolution: three honest shapes, none fabricated. */
export type EnginePythonDefinition =
  | { kind: 'engine-typings'; file: string; line: number }
  | { kind: 'engine-typings-drifted'; file: string }
  | { kind: 'engine-absent' };

export interface EngineSourceFsDeps {
  existsSync(candidate: string): boolean;
  readFileSync(candidate: string): string;
}

/** Anchor declaration name: the exposed names of Vector2/3/4 != the C++ class names; the fallback chain agrees with the test cases. */
const declarationName = (entry: Pick<KbeSymbolEntry, 'name' | 'cppClassName' | 'aliasOf'>): string =>
  entry.cppClassName ?? entry.aliasOf ?? entry.name;

/**
 * Resolve a symbol to the declaration line in the real engine typings. Same acceptance criteria as the engine-source conditional cases:
 * the declaration line should start with `class|def <declName>`, or — for kind=variable — be the declaration itself
 * (`<name>: <Type>`, line-initial, so `component: str` matches while a same-named use further right does not).
 * File present but anchor line drifted -> file only (line not claimed); engine absent -> engine-absent.
 */
export function resolveEnginePythonDefinition(
  entry: Pick<KbeSymbolEntry, 'name' | 'kind' | 'sourceFile' | 'sourceLine' | 'cppClassName' | 'aliasOf'>,
  engineRoot: string | null,
  deps: EngineSourceFsDeps
): EnginePythonDefinition {
  if (!engineRoot) {
    return { kind: 'engine-absent' };
  }
  const candidates = resolveEngineTypingsCandidates(engineRoot, entry.sourceFile);
  const file = candidates.find(candidate => deps.existsSync(candidate)) ?? candidates[0];
  if (!deps.existsSync(file)) {
    return { kind: 'engine-absent' };
  }
  const declName = declarationName(entry);
  const keyword = entry.kind === 'class' ? 'class' : entry.kind === 'variable' ? '' : 'def';
  const expected = keyword ? `${keyword} ${declName}` : `${declName}:`;
  try {
    const lines = deps.readFileSync(file).split('\n');
    const anchor = lines[entry.sourceLine - 1];
    if (anchor !== undefined && anchor.startsWith(expected)) {
      return { kind: 'engine-typings', file, line: entry.sourceLine };
    }
  } catch {
    // read failure treated as drift: file present, line not claimed
  }
  return { kind: 'engine-typings-drifted', file };
}

/** C++ definition resolution: scan only with an anchor name, scan saw nothing -> honest not-found, no anchor name -> no guessing. */
export type EngineCppDefinition =
  | { kind: 'engine-cpp'; file: string; line: number }
  | { kind: 'cpp-not-found' }
  | { kind: 'no-cpp-anchor' }
  | { kind: 'engine-absent' };

/** Bounded scan limits (same order of magnitude as the workspaceDiscovery deep scan: depth 7 / 20000 files). */
const CPP_SCAN_MAX_DEPTH = 7;
const CPP_SCAN_MAX_FILES = 20000;

export interface EngineSourceScanDeps extends EngineSourceFsDeps {
  readdirSync(candidate: string): Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>;
}

/**
 * Find the `class <name>` declaration line for an anchor name in the `<engineRoot>/kbe/src/lib` headers.
 * Deterministic directory traversal (sorted), depth/file count bounded; returns on the first hit, honestly
 * cpp-not-found beyond the limits without a hit (rather nothing than a guess).
 */
export function resolveEngineCppDefinition(
  entry: Pick<KbeSymbolEntry, 'cppClassName'>,
  engineRoot: string | null,
  deps: EngineSourceScanDeps
): EngineCppDefinition {
  if (!engineRoot) {
    return { kind: 'engine-absent' };
  }
  const anchorName = entry.cppClassName;
  if (!anchorName) {
    return { kind: 'no-cpp-anchor' };
  }
  const prefix = `class ${anchorName}`;
  const searchRoot = path.join(engineRoot, 'src', 'lib');
  if (!deps.existsSync(searchRoot)) {
    return { kind: 'cpp-not-found' };
  }
  let filesScanned = 0;
  const visit = (directory: string, depth: number): EngineCppDefinition => {
    if (depth > CPP_SCAN_MAX_DEPTH || filesScanned >= CPP_SCAN_MAX_FILES) {
      return { kind: 'cpp-not-found' };
    }
    const entries = [...deps.readdirSync(directory)].sort((left, right) => left.name.localeCompare(right.name));
    for (const child of entries) {
      const childPath = path.join(directory, child.name);
      if (child.isDirectory()) {
        const hit = visit(childPath, depth + 1);
        if (hit.kind === 'engine-cpp') {
          return hit;
        }
        continue;
      }
      if (!child.isFile() || !child.name.endsWith('.h')) {
        continue;
      }
      filesScanned += 1;
      if (filesScanned > CPP_SCAN_MAX_FILES) {
        return { kind: 'cpp-not-found' };
      }
      try {
        const lines = deps.readFileSync(childPath).split('\n');
        for (let index = 0; index < lines.length; index += 1) {
          if (/^\s*class\s+\w/.test(lines[index]) && lines[index].trim().startsWith(prefix)) {
            return { kind: 'engine-cpp', file: childPath, line: index + 1 };
          }
        }
      } catch {
        // single-file read failure skipped, scanning continues
      }
    }
    return { kind: 'cpp-not-found' };
  };
  return visit(searchRoot, 0);
}

/** version constraints face: layered + the annotation state under the current settings (reuses the KB-VER-002 criteria). */
export interface EngineApiConstraintInfo {
  layer: 'baseline' | 'fork' | 'pending';
  /** Whether the symbol carries a "fork required" hint under the current settings (fork context = false) */
  annotated: boolean;
  /** Annotation copy (bilingual handled by engineApiVersionAnnotation); baseline usually null */
  annotation: string | null;
}

export function describeEngineApiConstraint(
  entry: Pick<KbeSymbolEntry, 'version'>,
  engineVersion: string,
  ideLanguage?: string
): EngineApiConstraintInfo {
  const layer = entry.version ?? 'baseline';
  const annotation = engineApiVersionAnnotation({ version: layer }, engineVersion, ideLanguage);
  return { layer, annotated: annotation !== null, annotation };
}
