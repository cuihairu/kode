/**
 * Python source enumeration for the pyrefly inference pipeline. Pure logic
 * layer, no vscode imports.
 *
 * The walk is read-only: it never writes, copies or relocates user code —
 * it only produces the list of `.py`/`.pyi` relative paths that pyrefly
 * analyzes in place.
 */

/** Directory entry (injected by the wiring layer: the Dirent shape of fs.readdirSync) */
export interface InferredDirEntry {
  name: string;
  isDir: boolean;
}

export interface SourceFilesResult {
  /** The .py/.pyi relative paths successfully enumerated (depth unbounded) */
  files: string[];
  /**
   * A directory read failed during enumeration (permissions / transient IO,
   * say). The result is incomplete: the caller must never treat it as
   * "the tree ended here" — a failed read is not an empty directory, and
   * callers that diff the result against anything on disk would wrongly
   * conclude files are gone.
   */
  incomplete: boolean;
}

/**
 * Enumerate the .py/.pyi relative paths under a scripts root (depth
 * unbounded). When a directory entry does not distinguish file vs
 * directory, isDir decides whether to descend; .py/.pyi files are collected,
 * everything else is skipped. A failed directory read sets incomplete=true
 * and skips that subtree (no throw); the caller uses incomplete to forbid
 * deletions — "a read failed" and "a genuinely empty directory" must stay
 * distinguishable.
 */
export function listSourceFiles(
  scriptsRoot: string,
  deps: { listDir: (absPath: string) => readonly InferredDirEntry[] }
): SourceFilesResult {
  const result: string[] = [];
  let incomplete = false;
  const walk = (absDir: string, relDir: string): void => {
    let entries: readonly InferredDirEntry[];
    try {
      entries = deps.listDir(absDir);
    } catch {
      incomplete = true;
      return;
    }
    for (const entry of entries) {
      const abs = `${absDir}/${entry.name}`;
      const rel = relDir === '' ? entry.name : `${relDir}/${entry.name}`;
      if (entry.isDir) {
        walk(abs, rel);
        continue;
      }
      if (entry.name.endsWith('.py') || entry.name.endsWith('.pyi')) {
        result.push(rel);
      }
    }
  };
  walk(scriptsRoot, '');
  return { files: result, incomplete };
}
