import type { ConfigSourceInput } from '../configDataMutation';

export interface ConfigSourceFile {
  key: string;
  file: string;
  absolutePath: string;
}

export interface ConfigSourceChange {
  file: ConfigSourceFile;
  deleted: boolean;
}

export interface ConfigSourceSnapshot {
  root: string;
  files: ReadonlyMap<string, ConfigSourceFile>;
  sources: readonly ConfigSourceInput[];
}

export interface ConfigSourceUpdate {
  snapshot: ConfigSourceSnapshot;
  updated: ConfigSourceInput[];
  removed: string[];
}

/** Source discovery is shared while either diagnostics or TypedDict export needs it. */
export function shouldDiscoverConfigSources(diagnosticsEnabled: boolean, typedDictExportEnabled: boolean): boolean {
  return diagnosticsEnabled || typedDictExportEnabled;
}

/** Replaces a set of file watchers without leaving duplicate subscriptions behind. */
export class ConfigSourceWatchScope<T extends { dispose(): unknown }> {
  private current: T[] = [];

  replace(create: () => T[]): void {
    this.dispose();
    this.current = create();
  }

  dispose(): void {
    for (const item of this.current) { item.dispose(); }
    this.current = [];
  }
}

/** Owns the single source snapshot shared by config diagnostics and stub generation. */
export class ConfigSourceDiscovery {
  private root = '';
  private files = new Map<string, ConfigSourceFile>();
  private sources = new Map<string, ConfigSourceInput>();

  snapshot(): ConfigSourceSnapshot {
    return { root: this.root, files: new Map(this.files), sources: [...this.sources.values()] };
  }

  clear(): void {
    this.root = '';
    this.files.clear();
    this.sources.clear();
  }

  async discover(
    root: string,
    files: readonly ConfigSourceFile[],
    read: (file: ConfigSourceFile) => Promise<ConfigSourceInput | null>,
    cancelled: () => boolean = () => false
  ): Promise<ConfigSourceSnapshot | null> {
    const nextFiles = new Map<string, ConfigSourceFile>();
    const nextSources = new Map<string, ConfigSourceInput>();
    for (const file of files) {
      if (cancelled()) { return null; }
      nextFiles.set(file.key, file);
      const source = await read(file);
      if (cancelled()) { return null; }
      if (source) { nextSources.set(source.file, source); }
    }
    if (cancelled()) { return null; }
    this.root = root;
    this.files = nextFiles;
    this.sources = nextSources;
    return this.snapshot();
  }

  async update(
    changes: readonly ConfigSourceChange[],
    read: (file: ConfigSourceFile) => Promise<ConfigSourceInput | null>,
    maxFiles = 20000,
    cancelled: () => boolean = () => false
  ): Promise<ConfigSourceUpdate | null> {
    const nextFiles = new Map(this.files);
    const nextSources = new Map(this.sources);
    const updated: ConfigSourceInput[] = [];
    const removed: string[] = [];
    for (const change of changes) {
      if (cancelled()) { return null; }
      const { file, deleted } = change;
      if (deleted) {
        nextFiles.delete(file.key);
        nextSources.delete(file.file);
        removed.push(file.file);
        continue;
      }
      if (!nextFiles.has(file.key) && nextFiles.size >= maxFiles) { continue; }
      const source = await read(file);
      if (cancelled()) { return null; }
      // An unreadable changed file keeps its last good source in the snapshot.
      if (!source) { continue; }
      nextFiles.set(file.key, file);
      nextSources.set(source.file, source);
      updated.push(source);
    }
    if (cancelled()) { return null; }
    this.files = nextFiles;
    this.sources = nextSources;
    return { snapshot: this.snapshot(), updated, removed };
  }
}
