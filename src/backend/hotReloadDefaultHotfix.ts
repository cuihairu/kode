/**
 * The default hot-reload request (user order 2026-11-06): with a new workspace at zero config, saving a .py sends one
 * POST to `http://127.0.0.1:8090/hotfix?module_name=<module>`, the body carrying
 * `module_name=<module>` too — query and body each carry one copy, compatible with servers that read the query / read
 * the body; a duplicated same value is harmless.
 *
 * - the endpoint and parameter names come from the builtin example (BUILTIN_HTTP_REQUEST_EXAMPLE, tests lock the
 *   sync); neither side writes its own copy, preventing default drift; the query's `?module_name=` and the body's
 *   `module_name=` share that example's source; the dual-carry criteria is never re-written here;
 * - the module name prefers resolveModuleDualName's criteria (book section 19.1, file-change-meta same source),
 *   taking requestModule as the wire name (HR-DOD-001: the full name fullModule is for UI display only;
 *   containers like scripts/entities are not on the engine's sys.path, so sending the full name = accepted yet
 *   never reloaded);
 *   with no script asset root configured (kbengine.hotReload.tempEdit.scriptRoot) or an unsupported resolution,
 *   it falls back to ${module}'s __init__.py package-boundary scan — the same placeholder source as the default
 *   example template; no new placeholder invented;
 * - transport facts decide success: connection refused/timeout/non-2xx all honestly yield ok=false with a reason;
 *   "it was sent" is never stated as "it took effect".
 */

import {
  BUILTIN_HTTP_REQUEST_EXAMPLE,
  buildHttpRequest,
  buildOfficialVariableContext,
  buildTemplateVars,
  resolvePythonModulePath,
  type HttpRequestEntry,
  type PackageDirProbe
} from './httpRequests';
import { DEFAULT_HTTP_TIMEOUT_MS, defaultTransport, type HttpTransport } from './httpRequestService';
import { executeHttpRequest, type HttpRequestOutcome } from './httpRequestExecutor';
import { resolveModuleDualName } from './hotReloadTempEdit';
import { canonicalizeScriptFilePath, selectScriptRoot } from './hotReloadModuleIdentity';

export interface DefaultHotfixRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

export interface DefaultHotfixDeps {
  /** The script asset root (the dual-name resolution's starting point); an empty string = unconfigured, falling back to the package-boundary scan */
  readonly scriptRoot?: string;
  /** HR-MOD-006's multi-root candidate set (merged with scriptRoot into one candidate set, order kept, deduped); empty = unconfigured */
  readonly scriptRoots?: readonly string[];
  /** HR-MOD-006's explicit priority (a smaller index = higher priority): when multiple roots hit >1, only the unique smallest-rank candidate wins;
   * omitted = the existing no-guess refusal (multi-root ambiguity falls back to the package-boundary scan). */
  readonly rootPriority?: readonly string[];
  /** The Python package directory probe (a directory containing __init__.py), used by the ${module} fallback face */
  readonly isPackageDir?: PackageDirProbe;
  /**
   * HR-MOD-008's root-level single-layer fallback (kbengine.hotReload.allowRootLevelStem):
   * explicitly on = a root-direct `Foo.py` resolves the bare short name Foo; omitted off = refuse by default
   * (book section 19.1's "unresolved by default"), falling back to the package-boundary scan. The default and
   * zero-config behavior unchanged.
   */
  readonly allowRootLevelStem?: boolean;
}

/**
 * One file's default hot-reload module name: dual names first, falling back to the ${module} package-boundary scan.
 * HR-DOD-001: the dual-name face takes requestModule (the wire name) — fullModule is the full-name criteria (for UI
 * display); containers like scripts/entities are not on the engine's sys.path, so a full name sent out is accepted
 * by the engine yet never reloaded (the same "accepted, not applied" shape as the role directories
 * base/cell/client/bots); requestModule is the short name the engine can actually import. The fallback face
 * (no script asset root configured) keeps the ${module} package-boundary scan semantics, never changed here.
 */
export function resolveDefaultHotfixModule(filePath: string, deps: DefaultHotfixDeps = {}): string {
  const scriptRoot = deps.scriptRoot ?? '';
  // HR-MOD-006 multi-root: the same candidate-set construction as the resolution core (scriptRoots first, the single-root
  // convenience form after) + the same order-kept dedup, and the same selectScriptRoot ruling (only a unique smallest-rank
  // explicit priority wins); the rejection states (no-root/out-of-root/ambiguous) fall back to the ${module} package-boundary scan,
  // never writing a second root-selection here.
  const roots = [
    ...(deps.scriptRoots ?? []),
    ...(scriptRoot.length > 0 ? [scriptRoot] : [])
  ]
    .map(canonicalizeScriptFilePath)
    .filter(root => root.length > 0)
    .filter((root, index, self) => self.indexOf(root) === index);
  if (roots.length > 0) {
    const selection = selectScriptRoot(canonicalizeScriptFilePath(filePath), roots, deps.rootPriority);
    if (selection.kind === 'root') {
      const dualName = resolveModuleDualName(filePath, selection.root, {
        ...(deps.allowRootLevelStem === true ? { allowRootLevelStem: true } : {})
      });
      if (!('unsupported' in dualName)) {
        return dualName.requestModule;
      }
    }
  }
  return resolvePythonModulePath(filePath, deps.isPackageDir);
}

/**
 * One file's default hot-reload request: the template comes from the builtin example, url/method/body sharing the
 * example's source; only ${module} is replaced with this file's resolved module name.
 * HR-HTTP-002's third parameter = the module identity explicitly given by the caller (an empty string = not given):
 * when given, use it as-is, never re-deriving — derivation and given identity are two criteria never mixed;
 * the caller's given identity rules.
 * HR-EXT-006's fourth parameter = the template entry (omitted = the builtin example): the template is the
 * runtime adapter's implementation; a user's custom entry is just a replaceable implementation, never hard-bound to
 * the builtin — the reload URL lives only in the template (TS-side single truth source); the Rust Core never hard-codes it.
 */
export function buildDefaultHotfixRequest(
  filePath: string,
  deps: DefaultHotfixDeps = {},
  moduleIdentity?: string,
  entry: HttpRequestEntry = BUILTIN_HTTP_REQUEST_EXAMPLE
): DefaultHotfixRequest {
  const module =
    moduleIdentity && moduleIdentity.length > 0
      ? moduleIdentity
      : resolveDefaultHotfixModule(filePath, deps);
  const dot = module.lastIndexOf('.');
  const vars = {
    ...buildTemplateVars(
      {
        filePath,
        scriptRoot: deps.scriptRoot && deps.scriptRoot.length > 0 ? deps.scriptRoot : undefined,
        // RUST-441/HR-DOD-002: the template's dual-name placeholders share ${module}'s parameter — ${module} goes through
        // resolveDefaultHotfixModule (with allowRootLevelStem), and ${fullModule}/
        // ${reloadModule} must carry it too, otherwise the two names inside one template disagree with each other
        allowRootLevelStem: deps.allowRootLevelStem
      },
      deps.isPackageDir
    ),
    module,
    moduleBasename: dot === -1 ? module : module.slice(dot + 1)
  };
  const built = buildHttpRequest(entry, vars, buildOfficialVariableContext({ filePath }));
  return { url: built.url, method: built.method, headers: built.headers, body: built.body };
}

export interface DefaultHotfixSendDeps extends DefaultHotfixDeps {
  readonly transport?: HttpTransport;
  readonly timeoutMs?: number;
  /**
   * HR-EXT-006: a template entry = one implementation of the runtime adapter (user-customizable, replaceable).
   * Omitted = the builtin example (behavior byte-for-byte identical to before the increment); when given, the whole
   * entry's url/method/headers/body are used, and the reload URL is no longer hard-bound to the builtin.
   */
  readonly template?: HttpRequestEntry;
  /** The per-request callback for each request actually sent (assembly lands it in the status-bar log channel) */
  readonly onRequest?: (request: DefaultHotfixRequest, file: string) => void;
  /**
   * HR-HTTP-002: the per-file module identity (parallel to files; omitted/empty = derived per file).
   * Explicitly given = the module name follows the caller, never re-derived — the dual-name face (HR-MOD-014) means
   * the caller already knows fullModule and can give it directly, without depending on the derivation path.
   */
  readonly moduleIdentities?: readonly string[];
  /** HR-HTTP-002: the request version (for correlating result receipts; never carried on the wire, correlation only) */
  readonly revision?: string;
  /**
   * HR-HTTP-002: the request correlation id seed. One file = used directly as that execution's correlation id;
   * many files = `${seed}#${serial}` (uniqueness kept); omitted = each execution generates its own.
   */
  readonly correlationId?: string;
  /**
   * HR-HTTP-008's (RUST-350) cancel signal: aborts per-file sending (cancel ≠ a remote undo; sent requests may
   * already have reached the remote, and the remote state is honestly unknown, uncertain). Omitted, no signal =
   * non-cancellable (existing behavior unchanged).
   */
  readonly signal?: AbortSignal;
}

export interface DefaultHotfixSendResult {
  /** true only when every request got a 2xx; any failure means false */
  readonly ok: boolean;
  /** The failure reason (concatenated per file); an empty string when ok=true */
  readonly detail: string;
  readonly requests: DefaultHotfixRequest[];
  /**
   * HR-HTTP-002: the per-file structured outcome (parallel to requests; classification + correlation id,
   * passed through as-is from the executor's product, never re-classified or reworked)
   */
  readonly outcomes: HttpRequestOutcome[];
  /** HR-HTTP-002: the request correlation id receipt (no seed = none; given = the seed as-is) */
  readonly correlationId?: string;
  /** HR-HTTP-002: the request version receipt (result<->version correlation) */
  readonly revision?: string;
}

/**
 * Sends the default hot-reload request per file. Transport errors and non-2xx both count as failure and honestly carry
 * the reason — when the engine is not up (ECONNREFUSED) the caller reports failed from this, never faking success.
 * HR-HTTP-002: the per-file structured outcome returns together with the request correlation id/version (ok/detail
 * semantics byte-for-byte unchanged; outcome is additive data and never changes the success verdict).
 */
export async function sendDefaultHotfix(
  files: readonly string[],
  deps: DefaultHotfixSendDeps = {}
): Promise<DefaultHotfixSendResult> {
  const transport = deps.transport ?? defaultTransport;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const seed = deps.correlationId;
  const failures: string[] = [];
  const requests: DefaultHotfixRequest[] = [];
  const outcomes: HttpRequestOutcome[] = [];
  // Per-file sequential sending (HR-HTTP-007's default serial to the same target; concurrent queueing belongs to a later
  // bounded-queue face); one structured outcome per file collected honestly, ok/detail semantics byte-for-byte unchanged.
  for (const [index, file] of files.entries()) {
    const request = buildDefaultHotfixRequest(file, deps, deps.moduleIdentities?.[index], deps.template);
    requests.push(request);
    deps.onRequest?.(request, file);
    const outcome = await executeHttpRequest(
      {
        url: request.url,
        method: request.method,
        headers: request.headers,
        body: request.body,
        timeoutMs
      },
      {
        transport,
        correlationId: perFileCorrelationId(seed, index, files.length),
        ...(deps.signal !== undefined ? { signal: deps.signal } : {})
      }
    );
    outcomes.push(outcome);
    // HR-HTTP-008 (RUST-350): cancelled — cancel ≠ a remote undo; the request may already have reached the remote
    // (even applied), and the remote state is honestly unknown (uncertain); never posing as the failure's cause, never
    // success. Once the signal has aborted, per-file sending stops there (later files are never actually sent).
    if (outcome.kind === 'cancelled') {
      failures.push(`${file}: 已取消——远端状态未知(uncertain),取消≠远端撤销`);
      if (deps.signal?.aborted) {
        break;
      }
      continue;
    }
    if (!outcome.transportOk) {
      failures.push(`${file}: ${outcome.errorMessage ?? '未知错误'}`);
      continue;
    }
    if (outcome.status < 200 || outcome.status > 299) {
      failures.push(`${file}: HTTP ${outcome.status}`);
    }
  }
  return {
    ok: failures.length === 0,
    detail: failures.join('; '),
    requests,
    outcomes,
    ...(seed !== undefined && seed.length > 0 ? { correlationId: seed } : {}),
    ...(deps.revision !== undefined && deps.revision.length > 0 ? { revision: deps.revision } : {})
  };
}

/**
 * HR-HTTP-002's correlation id seeding: one file = the seed as-is; many files = the seed with a serial suffix
 * (keeping each execution's correlation id unique, HR-HTTP-014's "one id per execution" criteria).
 * No seed = undefined; the executor generates its own per execution (the pre-increment behavior).
 */
function perFileCorrelationId(
  seed: string | undefined,
  index: number,
  total: number
): string | undefined {
  if (!seed || seed.length === 0) {
    return undefined;
  }
  return total === 1 ? seed : `${seed}#${index + 1}`;
}
