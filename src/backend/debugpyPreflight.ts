/**
 * Interpreter debugpy preflight before debugging (IDE-DBG-003; DBG-COMPAT-03 recast 2026-11-12):
 * the debugpy package consumed by autoDebugpy injection is synced from the "selected interpreter"
 * (syncDebugpyPackage). Before the injection linkage starts, probe debugpy on that interpreter first -- a missing
 * interpreter / missing package each yields one actionable status line. Version judgement no longer uses global constants
 * (the old EMBEDDED_PYTHON_VERSION '3.12.13' + MIN 1.8.0 applied one-size-fits-all to every engine;
 * 3.7 projects were misled into installing 1.8.x = crash inside the engine); instead the compatibility policy for the
 * "engine target Python version" (pythonTarget.ts, DBG-COMPAT-01/02) decides: 3.7 strictly locked to
 * 1.7.0, 3.8/3.9 by the support line, 3.10+ lower bound 1.8.0, unknown target = the target-unknown
 * honest state (only reports installed or not, no compatibility judgement, no blind install suggestion). The allow decision
 * (debugpyPreflightAllowsInjection) was upgraded for asset-tree packages from "check existence" to
 * "read __init__.__version__ and verify against the policy" (DBG-COMPAT-04: exists != compatible;
 * a 1.8.0 asset-tree package is not allowed to pass a 3.7 project).
 */

import * as fs from 'fs';
import * as path from 'path';
import { spawnProcess } from './processManager';
import { readDebugpyVersionFromSource } from '../autoDebugpy';
import {
  PYTHON_TARGET_SETTING,
  debugpyInstallSpecFor,
  debugpyPolicyFor,
  debugpyVersionSatisfiesPolicy,
  type PythonTarget
} from './pythonTarget';
import { resolveProfileInterpreter, type InterpreterResolution } from '../profileInterpreter';

export type DebugpyPreflightKind =
  | 'ok'
  | 'interpreter-missing'
  | 'debugpy-missing'
  | 'debugpy-incompatible'
  | 'target-unknown';

export interface DebugpyPreflightStatus {
  kind: DebugpyPreflightKind;
  /** Probed interpreter path; null for interpreter-missing */
  interpreterPath: string | null;
  /** Probed debugpy version; null for missing package/missing interpreter */
  version: string | null;
  /** Probed source interpreter Python three-part version (ABI check face); null for missing package/missing interpreter */
  python: string | null;
  /** Engine target consumed by the preflight (unknown state carried as is, detail says what is missing) */
  target: PythonTarget;
  /** pip install arguments of the target policy (null = unknown target/no policy, no blind install suggestion) */
  installSpec: string[] | null;
  /** One-line actionable copy (the injection linkage sends it straight to LogHub) */
  message: string;
}

/** Probe code: print the source interpreter Python three-part version first, then the debugpy version;
 * when the package is missing the import fails (non-zero exit) */
const VERSION_PROBE_CODE =
  'import sys\n' +
  'import debugpy\n' +
  'print("%d.%d.%d" % sys.version_info[:3])\n' +
  'print(debugpy.__version__)\n';

export interface DebugpyPreflightDeps {
  resolveInterpreter(): InterpreterResolution;
  /** Run a piece of code on the interpreter and take stdout (injection face); exception/failure counts as non-zero exit */
  runInterpreterCode(
    interpreterPath: string,
    code: string
  ): Promise<{ stdout: string; exitCode: number | null }>;
}

/** Install suggestion for the missing-package copy: with a policy, the exact command; unknown target, no blind install, give the setting key */
const installHint = (pythonTarget: PythonTarget): string => {
  const spec = debugpyInstallSpecFor(pythonTarget.version);
  if (spec === null) {
    return `先在设置 ${PYTHON_TARGET_SETTING} 指定引擎目标 Python 版本(目标未知不盲装版本),` +
      '再装对应兼容版 debugpy';
  }
  return `先在该解释器执行 pip ${spec.join(' ')},再运行 kbengine.python.debugpySync 同步进资产树`;
};

/**
 * Preflight body: take the interpreter via the resolution chain (settings -> PATH, the same PRJ-004 chain), run the version probe
 * (source Python line + debugpy version), and decide compatibility by the engine target policy (DBG-COMPAT-01/02)
 * -- the same gate shared in three places (sync syncDebugpyPolicyFor / this preflight function /
 * asset-tree check debugpyVersionSatisfiesPolicy), never disagreeing with each other.
 */
export async function checkInterpreterDebugpy(
  deps: DebugpyPreflightDeps,
  pythonTarget: PythonTarget
): Promise<DebugpyPreflightStatus> {
  const resolution = deps.resolveInterpreter();
  if (!resolution.interpreterPath) {
    return {
      kind: 'interpreter-missing',
      interpreterPath: null,
      version: null,
      python: null,
      target: pythonTarget,
      installSpec: null,
      message: 'debugpy 预检:未找到所选 Python 解释器,注入前先在设置 kbengine.python.interpreterPath 指定并安装 debugpy'
    };
  }
  const probe = await deps.runInterpreterCode(resolution.interpreterPath, VERSION_PROBE_CODE);
  const lines = probe.exitCode === 0
    ? probe.stdout.trim().split(/\r?\n/).filter(line => line.length > 0)
    : [];
  const version = lines.length > 0 ? lines[lines.length - 1].trim() : '';
  const python = lines.length >= 2 ? lines[0].trim() : null;
  const base = { interpreterPath: resolution.interpreterPath, target: pythonTarget };
  if (version.length === 0 || !/^\d/.test(version)) {
    return {
      kind: 'debugpy-missing',
      ...base,
      version: null,
      python: null,
      installSpec: debugpyInstallSpecFor(pythonTarget.version),
      message: `debugpy 预检:${resolution.interpreterPath} 没有 debugpy(${installHint(pythonTarget)})`
    };
  }
  const policy = debugpyPolicyFor(pythonTarget.version);
  if (policy === null) {
    return {
      kind: pythonTarget.version === null ? 'target-unknown' : 'debugpy-incompatible',
      ...base,
      version,
      python,
      installSpec: null,
      message: pythonTarget.version === null
        ? `debugpy 预检:${resolution.interpreterPath} 的 debugpy ${version} 已装;引擎目标 Python 版本未知` +
          `(${pythonTarget.detail}),兼容性无法核对——可在设置 ${PYTHON_TARGET_SETTING} 显式指定`
        : `debugpy 预检:引擎 Python ${pythonTarget.version} 无已核实的 debugpy 支持线` +
          '(见 docs/guide/python-debugger-compatibility.md),不自动安装不同步'
    };
  }
  if (!debugpyVersionSatisfiesPolicy(version, policy)) {
    const want = policy.pin !== null ? `== ${policy.pin}` : `>= ${policy.floor}`;
    return {
      kind: 'debugpy-incompatible',
      ...base,
      version,
      python,
      installSpec: debugpyInstallSpecFor(pythonTarget.version),
      message: `debugpy 预检:${resolution.interpreterPath} 的 debugpy ${version} 不满足引擎 Python ` +
        `${pythonTarget.version} 的兼容策略(${want});按 docs/guide/python-debugger-compatibility.md 装对应版本`
    };
  }
  return {
    kind: 'ok',
    ...base,
    version,
    python,
    installSpec: debugpyInstallSpecFor(pythonTarget.version),
    message: `debugpy 预检:${resolution.interpreterPath} 的 debugpy ${version} 可用(引擎目标 Python ${pythonTarget.version})`
  };
}

/**
 * Measured version of the asset-tree debugpy package (reads __version__ from <assets>/scripts/common/debugpy/__init__.py);
 * directory missing / not a debugpy layout / unreadable -> null. The verification material of the allow decision --
 * "directory exists" no longer counts as "package compatible" (DBG-COMPAT-04).
 */
export function readAssetsDebugpyVersion(assetsRoot: string): string | null {
  if (!assetsRoot) {
    return null;
  }
  const initPath = path.join(assetsRoot, 'scripts', 'common', 'debugpy', '__init__.py');
  try {
    if (!fs.existsSync(initPath)) {
      return null;
    }
    return readDebugpyVersionFromSource(fs.readFileSync(initPath, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Allow decision (DBG-COMPAT-04 recast): preflight ok -> allow; when the preflight fails, what the engine imports
 * is the asset-tree package, and the package "existing" is not enough -- read the version and verify against the target policy:
 * - target known and a policy exists: allow only when the asset-tree version is readable and satisfies the policy (a 1.8.0 asset-tree package
 *   is not allowed to pass a 3.7 project; unreadable version = unverifiable, blocked with an honest explanation);
 * - unknown target: no policy to judge by, a readable asset-tree package is allowed (compatibility not endorsed, the status face honestly
 *   says target-unknown);
 * - known version but no support line (e.g. 3.6): the asset-tree package is not allowed either (blocked, not gambling on the engine).
 */
export function debugpyPreflightAllowsInjection(
  status: Pick<DebugpyPreflightStatus, 'kind'>,
  pythonTarget: PythonTarget,
  assetsPackageVersion: string | null
): boolean {
  if (status.kind === 'ok') {
    return true;
  }
  if (pythonTarget.version === null) {
    return assetsPackageVersion !== null;
  }
  const policy = debugpyPolicyFor(pythonTarget.version);
  if (policy === null) {
    return false;
  }
  return assetsPackageVersion !== null && debugpyVersionSatisfiesPolicy(assetsPackageVersion, policy);
}

/** Real probe: spawn the interpreter to run the -c code; failure to start/timeout counts as non-zero exit, never throws */
const runInterpreterCodeDefault = (
  interpreterPath: string,
  code: string
): Promise<{ stdout: string; exitCode: number | null }> =>
  new Promise(resolve => {
    try {
      const child = spawnProcess(interpreterPath, ['-c', code], { windowsHide: true });
      let stdout = '';
      let settled = false;
      const finish = (exitCode: number | null): void => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({ stdout, exitCode });
        }
      };
      const timer = setTimeout(() => {
        child.kill();
        finish(-1);
      }, 10000);
      child.stdout.on('data', chunk => {
        stdout += String(chunk);
      });
      child.on('error', () => finish(-1));
      child.on('close', exitCode => finish(exitCode));
    } catch {
      resolve({ stdout: '', exitCode: -1 });
    }
  });

/** Product entry dependencies (PRJ-004 resolution chain + real spawn) */
export function debugpyPreflightDeps(workspaceRoot?: string): DebugpyPreflightDeps {
  return {
    resolveInterpreter: () => resolveProfileInterpreter(workspaceRoot),
    runInterpreterCode: runInterpreterCodeDefault
  };
}
