/**
 * Managed-directory write-artifact classification and deletion reconciliation.
 *
 * Extension-owned files normally live inside a workspace, so atomic writes and
 * stub generation produce filesystem events observed by the extension itself.
 * Those events must not be interpreted as user source edits. The managed-dir
 * watcher also rebuilds deleted base artifacts, but it must not turn its own
 * atomic-write deletions into another regeneration round.
 */

import { MANAGED_DIR_DEFAULT, resolveManagedDirName } from './managedDir';

const ATOMIC_WRITE_TEMP_PATTERN = /\.kode-tmp(?:-[^\\/]*)?$/;
const CACHE_INPUT_TEMP_PATTERN =
  /[\\/]cache[\\/]inputs-[a-f0-9]+\.json\.[0-9a-f-]+\.tmp$/i;
const INFER_SCRATCH_PATTERN =
  /[\\/]\.infer-[a-zA-Z0-9]{6}(?:[\\/]|$)/;

/** True only for temporary names written and removed by extension-owned code. */
export function isManagedDirSelfWriteArtifact(fsPath: string): boolean {
  return (
    ATOMIC_WRITE_TEMP_PATTERN.test(fsPath) ||
    CACHE_INPUT_TEMP_PATTERN.test(fsPath) ||
    INFER_SCRATCH_PATTERN.test(fsPath)
  );
}

function comparablePath(value: string): string {
  const slashed = value.replace(/\\/g, '/').replace(/\/+$/, '');
  const windows = /^[A-Za-z]:\//.test(slashed) || slashed.startsWith('//');
  return windows ? slashed.toLowerCase() : slashed;
}

/**
 * Build absolute managed-directory roots for workspace roots. Both default and
 * configured names are included because an earlier activation may have written
 * the default directory before the user selected a custom managed directory.
 */
export function managedDirRoots(
  roots: readonly string[],
  managedDirSetting?: unknown
): string[] {
  const resolved = resolveManagedDirName(managedDirSetting);
  const names = [...new Set([MANAGED_DIR_DEFAULT, resolved.name])];
  const result = new Set<string>();
  for (const rawRoot of roots) {
    if (typeof rawRoot !== 'string' || rawRoot.length === 0) {
      continue;
    }
    const root = rawRoot.replace(/[\\/]+$/, '');
    if (root.length === 0) {
      continue;
    }
    for (const name of names) {
      const key = comparablePath(`${root}/${name}`);
      if (key.length > 0) {
        result.add(key);
      }
    }
  }
  return [...result];
}

/** True only for the managed root itself or a path below one supplied root. */
export function isManagedDirPath(fsPath: string, managedRoots: readonly string[]): boolean {
  if (typeof fsPath !== 'string' || fsPath.length === 0) {
    return false;
  }
  const candidate = comparablePath(fsPath);
  return managedRoots.some(rawRoot => {
    const root = comparablePath(rawRoot);
    return root.length > 0 && (candidate === root || candidate.startsWith(`${root}/`));
  });
}

/**
 * A custom python.stubDir is user-owned: do not classify its whole tree as
 * extension-owned. Only the source-shaped artifacts emitted by the extension
 * are excluded from business-code indexing and diagnostics there.
 */
export function isExtensionGeneratedStubPath(fsPath: string, stubRoots: readonly string[]): boolean {
  if (!/\.(?:py|pyi|def|xml)$/i.test(fsPath)) {
    return false;
  }
  const candidate = comparablePath(fsPath);
  for (const rawRoot of stubRoots) {
    const root = comparablePath(rawRoot);
    if (!root || !candidate.startsWith(`${root}/`)) {
      continue;
    }
    const relative = candidate.slice(root.length + 1);
    const artifactPath = relative.toLowerCase();
    const baseName = artifactPath.split('/').pop() ?? '';
    if (baseName.endsWith('.pyi') && (
      artifactPath === 'kbengine.pyi' ||
      artifactPath === 'math.pyi' ||
      artifactPath === 'kbe_types.pyi' ||
      artifactPath === 'entity_types.pyi' ||
      artifactPath === 'config_gen_types.pyi' ||
      artifactPath === 'scripts/entity_defs/kbe_types.pyi' ||
      artifactPath.startsWith('kbengine/') ||
      artifactPath.startsWith('shared/kbengine/') ||
      artifactPath.startsWith('shared/_kbengine_shared/') ||
      /^(?:base|cell|bots|client|dbmgr|interfaces|logger|loginapp)\/kbengine\//.test(artifactPath) ||
      artifactPath.startsWith('generated/') ||
      artifactPath.startsWith('_shared/') ||
      /(?:^|\/)scripts\/(?:config|data)\//.test(artifactPath)
    )) {
      return true;
    }
    if (artifactPath === 'kbe_runtime.py') {
      return true;
    }
  }
  return false;
}

/**
 * Decide after the filesystem settles whether a deleted managed path still
 * needs rebuilding. Transient atomic-write names and generated/inference
 * outputs are deliberately not rebuild inputs. A missing managed root,
 * debug.json, the built-in Math module, or the copied KBEngine package entry is
 * a real deletion that the existing managed-dir auto-rebuild contract restores.
 */
export function managedDirDeletionRequiresRegeneration(
  deletedPath: string,
  managedRoot: string,
  exists: (fsPath: string) => boolean
): boolean {
  if (isManagedDirSelfWriteArtifact(deletedPath) || !isManagedDirPath(deletedPath, [managedRoot])) {
    return false;
  }
  if (!exists(managedRoot)) {
    return true;
  }
  const root = comparablePath(managedRoot);
  const candidate = comparablePath(deletedPath);
  const relative = candidate === root ? '' : candidate.slice(root.length + 1);
  const artifactPath = relative.toLowerCase();
  if (artifactPath === '' || artifactPath === 'debug.json') {
    return !exists(`${managedRoot}/debug.json`);
  }
  if (artifactPath === 'stubs/math.pyi') {
    return !exists(`${managedRoot}/stubs/Math.pyi`);
  }
  if (artifactPath === 'stubs' || artifactPath.startsWith('stubs/kbengine/')) {
    const stubDir = `${managedRoot}/stubs`;
    const packageEntry = `${stubDir}/KBEngine/__init__.pyi`;
    return !exists(stubDir) || !exists(packageEntry);
  }
  return false;
}

export const MANAGED_DIR_REGEN_SETTLE_MS = 350;

export interface ManagedDirRegenSchedulerOptions {
  regenerate: () => Promise<void>;
  shouldRegenerate: (deletedPaths: readonly string[]) => boolean;
  onError?: (error: unknown) => void;
  settleMs?: number;
}

/**
 * Coalesces deletion events, then re-reads the actual required-artifact state.
 * Unlike a blanket time-window guard, this does not discard a user's deletion
 * merely because it happened while or immediately after extension-owned work.
 */
export class ManagedDirRegenScheduler {
  private readonly deletedPaths = new Set<string>();
  private readonly manualRequests: Array<{
    resolve: () => void;
    reject: (error: unknown) => void;
  }> = [];
  private readonly settleMs: number;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running: Promise<void> | undefined;
  private disposed = false;
  private readonly options: ManagedDirRegenSchedulerOptions;

  constructor(options: ManagedDirRegenSchedulerOptions) {
    this.options = options;
    this.settleMs = options.settleMs ?? MANAGED_DIR_REGEN_SETTLE_MS;
  }

  get isRegenerating(): boolean {
    return this.running !== undefined;
  }

  scheduleDelete(fsPath: string): boolean {
    if (this.disposed || isManagedDirSelfWriteArtifact(fsPath)) {
      return false;
    }
    this.deletedPaths.add(fsPath);
    this.arm();
    return true;
  }

  runNow(): Promise<void> {
    if (this.disposed) {
      return Promise.resolve();
    }
    const completion = new Promise<void>((resolve, reject) => {
      this.manualRequests.push({ resolve, reject });
    });
    this.cancelTimer();
    this.start();
    return completion;
  }

  dispose(): void {
    this.disposed = true;
    this.deletedPaths.clear();
    this.cancelTimer();
    for (const request of this.manualRequests.splice(0)) {
      request.resolve();
    }
  }

  private cancelTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private arm(): void {
    if (this.disposed || this.timer !== undefined || this.deletedPaths.size === 0) {
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.start();
    }, this.settleMs);
  }

  private start(): void {
    if (this.disposed || this.running) {
      return;
    }
    this.running = Promise.resolve().then(() => this.drain()).finally(() => {
      this.running = undefined;
      if (this.manualRequests.length > 0) {
        this.start();
      } else {
        this.arm();
      }
    });
  }

  private async drain(): Promise<void> {
    while (!this.disposed && (this.manualRequests.length > 0 || this.deletedPaths.size > 0)) {
      const requests = this.manualRequests.splice(0);
      const deletedPaths = [...this.deletedPaths];
      this.deletedPaths.clear();
      try {
        const shouldRegenerate = requests.length > 0
          || (deletedPaths.length > 0 && this.options.shouldRegenerate(deletedPaths));
        if (shouldRegenerate) {
          await this.options.regenerate();
        }
        for (const request of requests) {
          request.resolve();
        }
      } catch (error) {
        this.options.onError?.(error);
        for (const request of requests) {
          request.reject(error);
        }
      }
    }
  }
}
