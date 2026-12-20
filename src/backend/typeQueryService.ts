import { deserializeTypeFact, serializeTypeFact, type TypeFact } from './typeFact';
import { typeQueryKeyId, type TypeQueryKey } from './typeQueryKey';
import { normalizeRootPath } from './rootPathNormalize';
import { TypeDependencyGraph } from './typeDependencyGraph';

interface VersionedFact {
  version: number;
  serialized: string;
}

/** Version-fenced storage for type facts, scoped by workspace, assets, process and symbol. */
export class TypeQueryService {
  private readonly facts = new Map<string, VersionedFact>();
  private readonly pending = new Map<string, Promise<TypeFact | null>>();
  private readonly dependencies = new TypeDependencyGraph();
  private revision = 0;

  /** Drop all facts and fence off resolvers started before invalidation. */
  clear(): void {
    this.revision += 1;
    this.facts.clear();
    this.pending.clear();
    this.dependencies.clear();
  }

  recordDependencies(dependent: TypeQueryKey, dependencies: readonly TypeQueryKey[]): void {
    for (const dependency of dependencies) { this.dependencies.record(dependent, dependency); }
  }

  dependentsOf(key: TypeQueryKey, transitive = false): TypeQueryKey[] {
    return this.dependencies.dependentsOf(key, transitive);
  }

  /** Delete a renamed/removed symbol and evict facts that depended on it. */
  remove(key: TypeQueryKey): TypeQueryKey[] {
    const id = typeQueryKeyId(key);
    const affected = this.dependencies.remove(key);
    this.deleteFact(id);
    for (const dependent of affected) { this.deleteFact(typeQueryKeyId(dependent)); }
    return affected;
  }

  removeWorkspace(workspaceRoot: string): number {
    // Same normalization as typeQueryKeyId, or a drive-letter root resolved on
    // POSIX would never match the stored key prefix and the facts would survive.
    const normalized = normalizeRootPath(workspaceRoot);
    const ids = [...this.facts.keys()].filter(id => {
      try { return JSON.parse(id)[0] === normalized; } catch { return false; }
    });
    const removedNodes = this.dependencies.removeWorkspace(workspaceRoot);
    for (const id of ids) { this.deleteFact(id); }
    return Math.max(removedNodes, ids.length);
  }

  read(key: TypeQueryKey, version: number): TypeFact | null {
    const entry = this.facts.get(typeQueryKeyId(key));
    return entry?.version === version ? deserializeTypeFact(entry.serialized) : null;
  }

  write(key: TypeQueryKey, version: number, fact: TypeFact): boolean {
    if (!Number.isInteger(version) || version < 0) {
      throw new RangeError('Type query version must be a non-negative integer');
    }
    const id = typeQueryKeyId(key);
    const current = this.facts.get(id);
    if (current && current.version >= version) { return false; }
    this.facts.set(id, { version, serialized: serializeTypeFact(fact) });
    return true;
  }

  async query(
    key: TypeQueryKey,
    version: number,
    resolve: () => TypeFact | null | Promise<TypeFact | null>
  ): Promise<TypeFact | null> {
    if (!Number.isInteger(version) || version < 0) {
      throw new RangeError('Type query version must be a non-negative integer');
    }
    const cached = this.read(key, version);
    if (cached) { return cached; }
    const id = typeQueryKeyId(key);
    if ((this.facts.get(id)?.version ?? -1) > version) { return null; }

    const pendingKey = `${id}\u0000${version}`;
    const existing = this.pending.get(pendingKey);
    if (existing) { return existing.then(fact => fact && deserializeTypeFact(serializeTypeFact(fact))); }

    const revision = this.revision;
    const pending = Promise.resolve().then(resolve).then(fact => {
      if (!fact) { return null; }
      if (revision !== this.revision) { return null; }
      const current = this.facts.get(id);
      if (current && current.version > version) { return null; }
      if (!current || current.version < version) {
        this.facts.set(id, { version, serialized: serializeTypeFact(fact) });
      }
      return this.read(key, version);
    }).finally(() => {
      if (this.pending.get(pendingKey) === pending) { this.pending.delete(pendingKey); }
    });
    this.pending.set(pendingKey, pending);
    return pending;
  }

  private deleteFact(id: string): void {
    this.facts.delete(id);
    for (const key of this.pending.keys()) {
      if (key.startsWith(`${id}\u0000`)) { this.pending.delete(key); }
    }
  }
}
