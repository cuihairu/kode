/**
 * Project-declared RPC → regression-test mapping (IDE-CHANGE-004). The
 * mapping lives in the assets project as `scripts/rpc_tests.json` next to
 * entities.xml; keys are RPC names (bare `method` or entity-qualified
 * `Entity.method`), values are pytest node ids relative to the scripts root
 * (the same cwd the python test runner uses, so IDE-TSK-004..006 faces can
 * execute them unchanged).
 */
import * as path from 'path';

export interface RpcRegressionCase {
  /** Node id exactly as declared, e.g. `tests/test_avatar.py::TestAvatar::test_reqPos`. */
  nodeId: string;
  /** File part (before the first `::`). */
  file: string;
  /** Case part (after the first `::`), undefined for whole-file entries. */
  caseName?: string;
}

export type ParsedRpcTestMapping =
  | { ok: true; rpcs: ReadonlyMap<string, readonly RpcRegressionCase[]> }
  | { ok: false; error: string };

/** Split a pytest node id into (file, case) exactly like the runner builds args. */
export function splitPytestNodeId(nodeId: string): RpcRegressionCase | null {
  const separator = nodeId.indexOf('::');
  const file = separator === -1 ? nodeId : nodeId.slice(0, separator);
  if (file.trim() === '' || !file.endsWith('.py')) {
    return null;
  }
  if (separator === -1) {
    return { nodeId, file };
  }
  const caseName = nodeId.slice(separator + 2);
  if (caseName.trim() === '') {
    return null;
  }
  return { nodeId, file, caseName };
}

/** Parse + validate the mapping document. Bad entries are reported, not guessed. */
export function parseRpcTestMapping(content: string): ParsedRpcTestMapping {
  let document: unknown;
  try {
    document = JSON.parse(content);
  } catch (error) {
    return { ok: false, error: `invalid JSON (${String(error)})` };
  }
  if (typeof document !== 'object' || document === null || Array.isArray(document)) {
    return { ok: false, error: 'top level must be an object' };
  }
  const rpcsSection = (document as { rpcs?: unknown }).rpcs;
  if (rpcsSection === undefined) {
    return { ok: false, error: 'missing "rpcs" section' };
  }
  if (typeof rpcsSection !== 'object' || rpcsSection === null || Array.isArray(rpcsSection)) {
    return { ok: false, error: '"rpcs" must be an object' };
  }
  const rpcs = new Map<string, readonly RpcRegressionCase[]>();
  for (const [rpcName, value] of Object.entries(rpcsSection)) {
    if (rpcName.trim() === '') {
      return { ok: false, error: 'empty RPC name in "rpcs"' };
    }
    if (!Array.isArray(value)) {
      return { ok: false, error: `entry "${rpcName}" must be an array of node ids` };
    }
    const cases: RpcRegressionCase[] = [];
    for (const nodeId of value) {
      if (typeof nodeId !== 'string') {
        return { ok: false, error: `entry "${rpcName}" contains a non-string node id` };
      }
      const parsedCase = splitPytestNodeId(nodeId);
      if (parsedCase === null) {
        return {
          ok: false,
          error: `entry "${rpcName}" has an invalid node id "${nodeId}" (expected <file>.py[::case])`
        };
      }
      cases.push(parsedCase);
    }
    rpcs.set(rpcName, cases);
  }
  return { ok: true, rpcs };
}

/**
 * Lookup order: entity-qualified `Entity.method` wins, then the bare method
 * name. Returns null when nothing is declared (the caller explains).
 */
export function resolveRpcRegressionTargets(
  rpcs: ReadonlyMap<string, readonly RpcRegressionCase[]>,
  rpcName: string,
  entityName?: string
): readonly RpcRegressionCase[] | null {
  if (entityName !== undefined && entityName !== '') {
    const qualified = rpcs.get(`${entityName}.${rpcName}`);
    if (qualified !== undefined) {
      return qualified;
    }
  }
  return rpcs.get(rpcName) ?? null;
}

/** Windows-safe path suffix match (same rule as the pytest node matcher). */
function pathSuffixMatch(a: string, b: string): boolean {
  const na = a.replace(/\\/g, '/');
  const nb = b.replace(/\\/g, '/');
  return na === nb || na.endsWith(`/${nb}`) || nb.endsWith(`/${na}`);
}

/**
 * Does a discovered tree target (file + pytest-style caseName) cover a mapped
 * case? Suffix-match on the file and exact match on the case part.
 */
export function matchesDiscoveredTarget(
  target: { file: string; caseName?: string },
  mapped: RpcRegressionCase
): boolean {
  if (mapped.caseName !== undefined) {
    return target.caseName === mapped.caseName && pathSuffixMatch(target.file, mapped.file);
  }
  return target.caseName === undefined && pathSuffixMatch(target.file, mapped.file);
}

/**
 * First `file.py:LINE:` traceback frame in pytest `--tb=line` output. With
 * one case per pytest process (the runner's per-item spawn), the first frame
 * belongs to that case — this is the jump target for failed runs.
 */
export function extractPytestFailureLocation(output: string): { file: string; line: number } | null {
  for (const line of output.split(/\r?\n/)) {
    const match = /^(\S+\.py):(\d+):/.exec(line);
    if (match) {
      return { file: match[1], line: Number(match[2]) };
    }
  }
  return null;
}

/**
 * Mapping-file candidates for a document: the assets root owning the file
 * (truncate at the last `/scripts/` segment), one candidate per root.
 */
export function rpcMappingCandidatesForFile(fsPath: string): string[] {
  const normalized = fsPath.replace(/\\/g, '/');
  const candidates: string[] = [];
  let searchFrom = 0;
  for (;;) {
    const index = normalized.indexOf('/scripts/', searchFrom);
    if (index === -1) {
      break;
    }
    candidates.push(`${normalized.slice(0, index)}/scripts/rpc_tests.json`);
    searchFrom = index + 1;
  }
  return candidates;
}

/** Resolve a mapped file (relative to the run cwd) to an absolute path. */
export function resolveMappedCasePath(cwd: string, file: string): string {
  if (path.isAbsolute(file)) {
    return file;
  }
  return path.join(cwd, file);
}
