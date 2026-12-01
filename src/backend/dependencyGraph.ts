import { normalizeLookupPath } from './definitionSemantics';

// Semantic dependency invalidation graph (PR4 A4-2): the real dependency edges of entities.xml / .def / types.xml / alias.xml /
// Python declarations + targeted invalidation plans. Iron rule: no change may ever derive a whole-repo
// rebuild -- InvalidationPlan.fullRebuild is always false, the invalidation set contains only the changed file itself and
// the dependents on record (closure).
//
// Dependency direction: "derived dependsOn source". Parsing a .def reads the parent chain/interfaces/component .def and
// types.xml/alias.xml -> the child .def records dependsOn the parent .def; the type registry snapshot records
// dependsOn types.xml/alias.xml; a Python owner binding records dependsOn the .def.
// Change propagation = reverse closure over dependents (only along recorded edges, no whole-repo guessing).

export type SemanticFileKind =
  | 'entities-xml'
  | 'def'
  | 'types-xml'
  | 'alias-xml'
  | 'python'
  | 'other';

export type SemanticChangeKind = 'change' | 'create' | 'delete';

export function classifySemanticFile(filePath: string): SemanticFileKind {
  const normalized = normalizeLookupPath(filePath);
  if (normalized.endsWith('.def')) {
    return 'def';
  }
  if (normalized.endsWith('/types.xml')) {
    return 'types-xml';
  }
  if (normalized.endsWith('/alias.xml')) {
    return 'alias-xml';
  }
  if (normalized === 'entities.xml' || normalized.endsWith('/entities.xml')) {
    // KR-AUD-31: same criteria as types.xml/alias.xml, add the `/` segment anchor (or a bare file name),
    // `xxxentities.xml` is no longer misjudged as the entity registry.
    return 'entities-xml';
  }
  if (normalized.endsWith('.py')) {
    return 'python';
  }
  return 'other';
}

/** Targeted invalidation plan: whole-repo rebuild forbidden, fullRebuild always false (locked by tests) */
export interface InvalidationPlan {
  readonly changedFile: string;
  readonly changedKind: SemanticFileKind;
  readonly changeKind: SemanticChangeKind;
  /** Derived artefacts to recompute (normalised paths, including the changed file itself) */
  readonly invalidateFiles: readonly string[];
  /** Whether the type registry snapshot is affected (types.xml/alias.xml change) */
  readonly typeRegistryInvalidation: boolean;
  readonly fullRebuild: false;
}

interface DependencyRecord {
  /** Source files this file's derived state depends on (normalised) */
  readonly dependsOn: Set<string>;
  /** Reverse edges: derived artefacts depending on this file (normalised) */
  readonly dependents: Set<string>;
}

export class SemanticDependencyGraph {
  private readonly records = new Map<string, DependencyRecord>();

  /** Record dependency edges (file's derived state depends on deps; idempotent, replaces all out-edges of this file) */
  recordDependencies(file: string, deps: Iterable<string>): void {
    const normalizedFile = normalizeLookupPath(file);
    const nextDeps = new Set<string>();
    for (const dep of deps) {
      const normalizedDep = normalizeLookupPath(dep);
      if (normalizedDep !== normalizedFile && normalizedDep) {
        nextDeps.add(normalizedDep);
      }
    }
    const previous = this.records.get(normalizedFile);
    if (previous) {
      for (const dep of previous.dependsOn) {
        if (!nextDeps.has(dep)) {
          this.records.get(dep)?.dependents.delete(normalizedFile);
        }
      }
    }
    for (const dep of nextDeps) {
      let record = this.records.get(dep);
      if (!record) {
        record = { dependsOn: new Set(), dependents: new Set() };
        this.records.set(dep, record);
      }
      record.dependents.add(normalizedFile);
    }
    let record = this.records.get(normalizedFile);
    if (!record) {
      record = { dependsOn: new Set(), dependents: new Set() };
      this.records.set(normalizedFile, record);
    }
    record.dependsOn.clear();
    for (const dep of nextDeps) {
      record.dependsOn.add(dep);
    }
  }

  /** File leaving (deleted / removed from the index): detach all its edges */
  removeFile(file: string): void {
    const normalized = normalizeLookupPath(file);
    const record = this.records.get(normalized);
    if (!record) {
      return;
    }
    for (const dep of record.dependsOn) {
      this.records.get(dep)?.dependents.delete(normalized);
    }
    for (const dependent of record.dependents) {
      this.records.get(dependent)?.dependsOn.delete(normalized);
    }
    this.records.delete(normalized);
  }

  getDependencies(file: string): readonly string[] {
    return [...this.records.get(normalizeLookupPath(file))?.dependsOn ?? []];
  }

  getDependents(file: string): readonly string[] {
    return [...this.records.get(normalizeLookupPath(file))?.dependents ?? []];
  }

  /**
   * Change -> targeted invalidation plan. Rules:
   * - change set = {changed file} U reverse closure of dependents (recorded edges only);
   * - types.xml/alias.xml: additionally set typeRegistryInvalidation (type registry snapshot invalidated);
   * - create: no derived artefact record yet, only the file itself is invalidated;
   * - never derives a whole-repo rebuild (fullRebuild always false).
   */
  planInvalidation(changedFile: string, changeKind: SemanticChangeKind): InvalidationPlan {
    const normalized = normalizeLookupPath(changedFile);
    const kind = classifySemanticFile(changedFile);
    const invalidate = new Set<string>([normalized]);
    if (changeKind !== 'create') {
      const seen = new Set<string>([normalized]);
      const queue = [normalized];
      while (queue.length > 0) {
        const current = queue.shift() as string;
        for (const dependent of this.records.get(current)?.dependents ?? []) {
          if (!seen.has(dependent)) {
            seen.add(dependent);
            invalidate.add(dependent);
            queue.push(dependent);
          }
        }
      }
    }
    return {
      changedFile: normalized,
      changedKind: kind,
      changeKind,
      invalidateFiles: [...invalidate].sort(),
      typeRegistryInvalidation: kind === 'types-xml' || kind === 'alias-xml',
      fullRebuild: false
    };
  }

  clear(): void {
    this.records.clear();
  }
}
