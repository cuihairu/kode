import { typeQueryKeyId, type TypeQueryKey } from './typeQueryKey';
import { normalizeRootPath } from './rootPathNormalize';

interface NodeEntry {
  key: TypeQueryKey;
  dependencies: Set<string>;
}

/** Directed dependency graph with reverse lookup: dependent symbol -> symbols it reads/calls. */
export class TypeDependencyGraph {
  private readonly nodes = new Map<string, NodeEntry>();
  private readonly dependents = new Map<string, Set<string>>();

  record(dependent: TypeQueryKey, dependency: TypeQueryKey): void {
    const dependentId = typeQueryKeyId(dependent);
    const dependencyId = typeQueryKeyId(dependency);
    this.ensureNode(dependentId, dependent);
    this.ensureNode(dependencyId, dependency);
    const node = this.nodes.get(dependentId)!;
    if (node.dependencies.has(dependencyId)) { return; }
    node.dependencies.add(dependencyId);
    const reverse = this.dependents.get(dependencyId) ?? new Set<string>();
    reverse.add(dependentId);
    this.dependents.set(dependencyId, reverse);
  }

  dependenciesOf(key: TypeQueryKey): TypeQueryKey[] {
    const ids = this.nodes.get(typeQueryKeyId(key))?.dependencies ?? new Set<string>();
    return [...ids].map(id => this.nodes.get(id)?.key).filter((item): item is TypeQueryKey => !!item);
  }

  dependentsOf(key: TypeQueryKey, transitive = false): TypeQueryKey[] {
    const found = new Set<string>();
    const pending = [...(this.dependents.get(typeQueryKeyId(key)) ?? [])];
    while (pending.length) {
      const id = pending.shift()!;
      if (found.has(id)) { continue; }
      found.add(id);
      if (transitive) { pending.push(...(this.dependents.get(id) ?? [])); }
    }
    return [...found].map(id => this.nodes.get(id)?.key).filter((item): item is TypeQueryKey => !!item);
  }

  /** Remove a deleted/renamed symbol and all incident edges; return facts that depended on it. */
  remove(key: TypeQueryKey): TypeQueryKey[] {
    const id = typeQueryKeyId(key);
    const affected = this.dependentsOf(key, true);
    const node = this.nodes.get(id);
    if (node) {
      for (const dependencyId of node.dependencies) {
        const reverse = this.dependents.get(dependencyId);
        reverse?.delete(id);
        if (reverse?.size === 0) { this.dependents.delete(dependencyId); }
      }
      this.nodes.delete(id);
    }
    const reverse = this.dependents.get(id);
    if (reverse) {
      for (const dependentId of reverse) {
        this.nodes.get(dependentId)?.dependencies.delete(id);
      }
      this.dependents.delete(id);
    }
    return affected;
  }

  /** Remove every graph node in one workspace root without disturbing other roots. */
  removeWorkspace(workspaceRoot: string): number {
    const target = this.normalizeRoot(workspaceRoot);
    const keys = [...this.nodes.values()].map(node => node.key)
      .filter(key => this.normalizeRoot(key.workspaceRoot) === target);
    for (const key of keys) { this.remove(key); }
    return keys.length;
  }

  clear(): void {
    this.nodes.clear();
    this.dependents.clear();
  }

  private ensureNode(id: string, key: TypeQueryKey): void {
    if (!this.nodes.has(id)) { this.nodes.set(id, { key, dependencies: new Set() }); }
  }

  private normalizeRoot(root: string): string {
    // Shared with typeQueryKeyId / removeWorkspace: drive-letter roots must
    // normalize identically on every platform (path.resolve on POSIX folds
    // 'D:/project' against the cwd and would never match stored keys).
    return normalizeRootPath(root);
  }
}
