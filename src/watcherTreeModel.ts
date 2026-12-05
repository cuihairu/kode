import type { WatcherQueryResult } from './backend/kbengineProtocol';

/**
 * KB-VIS-004 watcher tree browser model (pure face, no vscode import).
 *
 * The engine answers one query with the double Bundle (serverapp.cpp:181-212):
 * a type=0 value frame holding the direct leaf children of the queried path and
 * a type=1 directory frame holding the sub-directory keys. Expanding a node is
 * therefore exactly one connection, and a sparkline poll refreshes every
 * spark-eligible leaf of an expanded directory with one more connection --
 * never per-leaf connects, never a full-tree dump (lazy expansion only).
 */

export interface WatcherTreeNode {
  /** Full engine path, verbatim ('root', 'root/stats', ...) */
  path: string;
  name: string;
  kind: 'dir' | 'leaf';
  /** Current value string for leaves; '' for directories */
  value: string;
  /** Whether this directory's children have been fetched (lazy) */
  expanded: boolean;
  /** Fetched children; undefined while collapsed (never dumped eagerly) */
  children?: WatcherTreeNode[];
}

export interface ExpandedWatcherNode {
  dirs: string[];
  leaves: Array<{ name: string; value: string }>;
}

/**
 * Project one query receipt into the children of the queried path. Both frames
 * speak RELATIVE names (lib/helper/watcher.cpp readChildPaths writes srcPath
 * once, then single-segment child names): value keys are the direct watchers of
 * the queried path, directory keys its direct sub-directories -- both joined
 * onto the queried path here, the same join watcherResultRows applies to value
 * names. Empty input yields the honest empty node -- no invention.
 */
export function expandWatcherResult(
  path: string,
  watchers: WatcherQueryResult[] = []
): ExpandedWatcherNode {
  const dirs: string[] = [];
  const leaves: Array<{ name: string; value: string }> = [];
  for (const item of watchers) {
    if (item.type === 0) {
      for (const name of Object.keys(item.values)) {
        leaves.push({ name, value: String(item.values[name]) });
      }
      continue;
    }
    for (const key of item.keys) {
      if (key.length > 0) {
        // Engine child keys are relative names; normalize onto the queried path
        // (a full-path key already carrying the prefix passes through verbatim).
        dirs.push(key.startsWith(`${path}/`) ? key : joinNodePath(path, key));
      }
    }
  }
  dirs.sort();
  leaves.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { dirs, leaves };
}

/**
 * Sparkline eligibility: leaf names ending in time/count/size/load
 * (case-insensitive -- the engine spells both `runningTime` and
 * `extraNewAddThreadCount`), per the todo `*Time/*count/*Size/*load` family.
 */
export function isSparklineLeaf(name: string): boolean {
  return /(?:time|count|size|load)$/i.test(name);
}

/** Build the child nodes of an expanded directory (dirs first, then leaves, each sorted by name). */
export function buildWatcherChildren(
  path: string,
  expansion: ExpandedWatcherNode
): WatcherTreeNode[] {
  const dirNodes: WatcherTreeNode[] = expansion.dirs.map(dir => ({
    path: dir,
    name: dir.slice(dir.lastIndexOf('/') + 1),
    kind: 'dir',
    value: '',
    expanded: false
  }));
  const leafNodes: WatcherTreeNode[] = expansion.leaves.map(leaf => ({
    path: joinNodePath(path, leaf.name),
    name: leaf.name,
    kind: 'leaf',
    value: leaf.value,
    expanded: false
  }));
  return [...dirNodes, ...leafNodes];
}

export function joinNodePath(parent: string, name: string): string {
  return parent ? `${parent}/${name}` : name;
}

/** Sparkline sample ring capacity (oldest dropped past the cap). */
export const SPARK_SAMPLE_CAP = 30;

/**
 * Push one sample into a sparkline ring. Failed/absent readings (null) push
 * nothing -- the curve pauses rather than inventing a point.
 */
export function pushSparkSample(ring: number[], value: number | null): number[] {
  if (value === null || !Number.isFinite(value)) {
    return ring;
  }
  const next = [...ring, value];
  return next.length > SPARK_SAMPLE_CAP ? next.slice(next.length - SPARK_SAMPLE_CAP) : next;
}

/** Parse a raw watcher value into a sparkline sample; non-numeric strings are absent (null). */
export function sparkSampleFromValue(raw: string): number | null {
  const parsed = Number(raw);
  return raw !== '' && Number.isFinite(parsed) ? parsed : null;
}
