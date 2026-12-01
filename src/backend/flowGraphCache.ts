/**
 * KFLOW graph incremental invalidation (FLOW-013, the incremental invalidation core of G2).
 *
 * Acceptance: changing an implementation/def/role mapping only updates the related nodes and callers;
 * deletion, renaming, unsaved text and cross-root isolation are verified.
 *
 * Criteria:
 *   - the parse cache is keyed by (rootKey, filePath, versionKey) -- versionKey follows the host's
 *     document identity protocol (opaque key; unsaved text = the key changes as soon as the host edits,
 *     so no stale reads);
 *   - "only update the related": a file version change only re-parses that file; assemblies (links/scenes)
 *     register reverse dependencies by their dependency file set, and assemblies whose dependency set
 *     does not contain the file are not invalidated;
 *   - "callers" = reverse dependencies: changing an implementation file -> assemblies referencing it go stale
 *     (rebuilt on the next build), other assemblies are reused as is;
 *   - delete = parse dropped + all dependent assemblies stale; rename = old path deleted + new path parsed
 *     (dependents of the old path go stale, inheritance is not pretended);
 *   - cross-root isolation: the key contains rootKey, the same path in different roots never interferes;
 *   - this core does not manage evidence (evidence lives on the FLOW-004/007 faces), only the ledger of
 *     "what should be recomputed".
 */

import type { FlowCallResolverResult } from './flowCallResolver';

export interface FlowParseRequest {
  rootKey: string;
  filePath: string;
  versionKey: string;
  text: string;
}

export interface FlowAssemblyDep {
  rootKey: string;
  filePath: string;
  versionKey: string;
}

export interface FlowIncrementalIndexInput {
  /** Host parse assembly (face derivation/component slots etc. injected by the host per root configuration); null = not parsable */
  parse: (request: FlowParseRequest) => FlowCallResolverResult | null;
}

interface ParseEntry {
  versionKey: string;
  result: FlowCallResolverResult | null;
}

interface AssemblyEntry {
  /** depKey(rootKey,filePath) -> versionKey snapshot at build time */
  deps: Map<string, string>;
  value: unknown;
}

export interface FlowIncrementalIndex {
  /** Update/ensure the parse of one file; same key reused, changed key re-parsed */
  updateFile(request: FlowParseRequest): { action: 'parsed' | 'reused' };
  /** Delete: parse dropped, returns the affected assembly keys (callers) */
  removeFile(rootKey: string, filePath: string): string[];
  /** Rename: old path deleted + new path parsed; returns the assembly keys affected by the old path */
  renameFile(
    rootKey: string,
    fromPath: string,
    toPath: string,
    versionKey: string,
    text: string
  ): string[];
  /** Assembly build: dependencies register reverse dependencies; reused when dependency versions are unchanged, rebuilt when changed */
  buildAssembly<T>(
    key: string,
    deps: ReadonlyArray<FlowAssemblyDep>,
    build: (resolve: (rootKey: string, filePath: string) => FlowCallResolverResult | null) => T
  ): { value: T; reused: boolean };
  /** Query: which assemblies are affected by changes to these files (caller face) */
  staleAssemblies(
    changedFiles: ReadonlyArray<{ rootKey: string; filePath: string }>
  ): string[];
  stats(): {
    parseCount: number;
    reuseCount: number;
    assemblyBuilds: number;
    assemblyReuses: number;
  };
}

const depKey = (rootKey: string, filePath: string): string => `${rootKey}\u001f${filePath}`;

export function createFlowIncrementalIndex(input: FlowIncrementalIndexInput): FlowIncrementalIndex {
  const parses = new Map<string, ParseEntry>();
  const assemblies = new Map<string, AssemblyEntry>();
  let parseCount = 0;
  let reuseCount = 0;
  let assemblyBuilds = 0;
  let assemblyReuses = 0;

  const affectedAssemblies = (rootKey: string, filePath: string): string[] => {
    const target = depKey(rootKey, filePath);
    const stale: string[] = [];
    for (const [key, entry] of assemblies) {
      if (entry.deps.has(target)) {
        stale.push(key);
      }
    }
    return stale;
  };

  const index: FlowIncrementalIndex = {
    updateFile(request) {
      const key = depKey(request.rootKey, request.filePath);
      const existing = parses.get(key);
      if (existing && existing.versionKey === request.versionKey) {
        reuseCount += 1;
        return { action: 'reused' };
      }
      const result = input.parse(request);
      parses.set(key, { versionKey: request.versionKey, result });
      parseCount += 1;
      return { action: 'parsed' };
    },

    removeFile(rootKey, filePath) {
      parses.delete(depKey(rootKey, filePath));
      return affectedAssemblies(rootKey, filePath);
    },

    renameFile(rootKey, fromPath, toPath, versionKey, text) {
      const stale = index.removeFile(rootKey, fromPath);
      index.updateFile({ rootKey, filePath: toPath, versionKey, text });
      return stale;
    },

    buildAssembly<T>(
      key: string,
      deps: ReadonlyArray<FlowAssemblyDep>,
      build: (resolve: (rootKey: string, filePath: string) => FlowCallResolverResult | null) => T
    ) {
      const existing = assemblies.get(key);
      if (existing && existing.deps.size === deps.length) {
        let unchanged = true;
        for (const dep of deps) {
          const dKey = depKey(dep.rootKey, dep.filePath);
          // compared against the "build-time snapshot", not against the key the caller declares now --
          // a file that changed version since the build must be rebuilt no matter what key the caller passes
          const snapshot = existing.deps.get(dKey);
          const current = parses.get(dKey);
          if (snapshot === undefined || !current || current.versionKey !== snapshot) {
            unchanged = false;
            break;
          }
        }
        if (unchanged) {
          assemblyReuses += 1;
          return { value: existing.value as T, reused: true };
        }
      }
      const depSnapshot = new Map<string, string>();
      const resolve = (rootKey: string, filePath: string): FlowCallResolverResult | null =>
        parses.get(depKey(rootKey, filePath))?.result ?? null;
      for (const dep of deps) {
        depSnapshot.set(depKey(dep.rootKey, dep.filePath), dep.versionKey);
      }
      const value = build(resolve);
      assemblies.set(key, { deps: depSnapshot, value });
      assemblyBuilds += 1;
      return { value, reused: false };
    },

    staleAssemblies(changedFiles) {
      const stale = new Set<string>();
      for (const changed of changedFiles) {
        for (const key of affectedAssemblies(changed.rootKey, changed.filePath)) {
          stale.add(key);
        }
      }
      return [...stale];
    },

    stats() {
      return { parseCount, reuseCount, assemblyBuilds, assemblyReuses };
    }
  };
  return index;
}
