import { deserializeTypeFact, serializeTypeFact, type TypeFact } from './typeFact';
import { typeQueryKeyId, type TypeQueryKey } from './typeQueryKey';

interface VersionedFact {
  version: number;
  serialized: string;
}

/** Version-fenced storage for type facts, scoped by workspace, assets, process and symbol. */
export class TypeQueryService {
  private readonly facts = new Map<string, VersionedFact>();
  private readonly pending = new Map<string, Promise<TypeFact | null>>();
  private revision = 0;

  /** Drop every cached fact and fence off resolvers started before invalidation. */
  clear(): void {
    this.revision += 1;
    this.facts.clear();
    this.pending.clear();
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
    resolve: () => TypeFact | Promise<TypeFact>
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
}
