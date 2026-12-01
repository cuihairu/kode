/**
 * Python language service availability, three states (IDE-PRJ-005): not installed / not enabled / activated.
 * The decision only looks at extension facts -- registration (vscode.extensions.all) / activation (isActive) / install
 * directory (disk evidence; a disabled extension is not in extensions.all, directory probing covers that);
 * whether extraPaths is written never takes part in the availability decision, it only adds a warning on the display face
 * (python.analysis.extraPaths being written does not mean Pylance is running).
 * Decision and rendering are pure faces; fact collection collectPythonServiceFacts provides the same input for the status command
 * and the profile health summary (IDE-PRJ-009).
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

/** The language service extension (Pylance): owner of the python.analysis.* settings */
export const PYLANCE_EXTENSION_ID = 'ms-python.vscode-pylance';

export interface PythonServiceFacts {
  /** Present in vscode.extensions.all (a disabled extension is not in it) */
  registered: boolean;
  /** Activated in the current extension host */
  isActive: boolean;
  /** An <id>-<version> install directory exists in the user extensions directory (disk evidence) */
  installDirExists: boolean;
  /** python.analysis.extraPaths already has a value (unrelated to availability, only triggers a warning) */
  extraPathsWritten: boolean;
}

export type PythonServiceState = 'active' | 'not-enabled' | 'not-installed';

export interface PythonServiceStatus {
  state: PythonServiceState;
  /** Display label: activated / not enabled / not installed */
  label: string;
  /** One-line explanation (decision basis) */
  detail: string;
}

/**
 * Three-state decision: activated > installed but not enabled (registered or disk evidence, but not activated in this
 * window, covering both disabled and on-demand-not-yet-activated) > not installed (neither registered nor disk evidence).
 * extraPathsWritten takes no part in the decision.
 */
export function classifyPythonService(facts: PythonServiceFacts): PythonServiceStatus {
  if (facts.isActive) {
    return {
      state: 'active',
      label: '已激活',
      detail: `${PYLANCE_EXTENSION_ID} 已在本窗口激活`
    };
  }
  if (facts.registered || facts.installDirExists) {
    return {
      state: 'not-enabled',
      label: '未启用',
      detail: `${PYLANCE_EXTENSION_ID} 已安装但当前窗口未激活(被禁用或未参与本窗口)`
    };
  }
  return {
    state: 'not-installed',
    label: '未安装',
    detail: `找不到 ${PYLANCE_EXTENSION_ID} 的注册或安装目录`
  };
}

/**
 * Display face: one status line + decision basis; when extraPathsWritten, a warning is attached -- writing
 * extraPaths is only a configuration face and does not mean the language service is available (IDE-PRJ-005 acceptance criteria).
 */
export function renderPythonServiceMessage(status: PythonServiceStatus, facts: PythonServiceFacts): string {
  const caveat = facts.extraPathsWritten
    ? ';注意: extraPaths 已写入不等于语言服务可用'
    : '';
  return `Python 语言服务: ${status.label}(${status.detail})${caveat}`;
}

/**
 * User extensions directory probe: an install directory of the <id>-<version> shape present in the directory counts as installed
 * (extensions.all lacks disabled extensions; this is the disk fallback evidence). A missing/unreadable directory
 * is honestly false, no blow-up.
 */
export function pylanceInstallExists(extensionsDir: string): boolean {
  try {
    const entries = fs.readdirSync(extensionsDir);
    return entries.some(entry => entry.startsWith(`${PYLANCE_EXTENSION_ID}-`));
  } catch {
    return false;
  }
}

/**
 * Fact collection (extracted from the extension.ts status command, single source): registration and activation read
 * vscode.extensions.all, disk evidence probes ~/.vscode/extensions, whether extraPaths is
 * already written serves only as warning input. Shared by the status command and the profile health summary.
 */
export function collectPythonServiceFacts(): PythonServiceFacts {
  const pylance = vscode.extensions.all.filter(extension => extension.id === PYLANCE_EXTENSION_ID);
  let extraPathsWritten = false;
  try {
    const extraPaths = vscode.workspace
      .getConfiguration('python.analysis')
      .get<unknown>('extraPaths', []);
    extraPathsWritten = Array.isArray(extraPaths) && extraPaths.length > 0;
  } catch {
    extraPathsWritten = false;
  }
  return {
    registered: pylance.length > 0,
    isActive: pylance.some(extension => extension.isActive),
    installDirExists: pylanceInstallExists(path.join(os.homedir(), '.vscode', 'extensions')),
    extraPathsWritten
  };
}
