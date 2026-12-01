/**
 * Wait for the debugger connection before startup (IDE-DBG-004): kbengine.debug.waitAtStartup (off by default,
 * explicit opt-in). telnet injection happens after the component is up, by which time entitydef / early config
 * have already passed; to pause before early breakpoints in the user's entry script, the earliest python to run
 * in the engine process must be listen+wait_for_client -- insert a marked bootstrap block at the top of the
 * entry script (scripts/kbengine.py, the engine-side convention file): read the environment variable
 * KODE_DEBUGPY_WAIT_PORT (injected per the port table when serverManager starts the default instance of a
 * component in the startup table), listen+wait when set; no value / no debugpy package / any exception passes
 * through silently, never blocking engine startup. The off command removes the block and restores byte for byte.
 * Honest limitation: per-instance ports of named instances are allocated by the launch linkage window, the wait
 * mode does not cover them yet (no environment variable, the bootstrap block is a no-op, the telnet injection
 * path is still used).
 */

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { debugpyPortFor } from './autoDebugpy';
import { findEntityDefinitionsRoot } from './definitionWorkspace';

/** opt-in switch (kbengine.debug.waitAtStartup, off by default) */
export const WAIT_AT_STARTUP_DEFAULT = false;
/** Startup environment variable read by the bootstrap block (listen+wait only when set) */
export const WAIT_PORT_ENV_KEY = 'KODE_DEBUGPY_WAIT_PORT';

export function debugpyWaitAtStartupEnabled(): boolean {
  return vscode.workspace
    .getConfiguration('kbengine')
    .get<boolean>('debug.waitAtStartup', WAIT_AT_STARTUP_DEFAULT);
}

export const WAIT_BOOTSTRAP_BEGIN =
  '# kode:debugpy-wait BEGIN (kbengine.debug.waitAtStartup;运行 kbengine.debug.waitAtStartup.off 移除本块)';
export const WAIT_BOOTSTRAP_END = '# kode:debugpy-wait END';

/** Bootstrap block text (an independent constant face: marker / env key / behaviour are locked item by item by tests) */
export function buildWaitBootstrapBlock(): string {
  const lines = [
    WAIT_BOOTSTRAP_BEGIN,
    'try:',
    `    _kode_debugpy_wait_port = __import__("os").environ.get("${WAIT_PORT_ENV_KEY}")`,
    '    if _kode_debugpy_wait_port:',
    '        import debugpy',
    '        debugpy.listen(("127.0.0.1", int(_kode_debugpy_wait_port)))',
    '        debugpy.wait_for_client()',
    'except Exception:',
    '    pass',
    WAIT_BOOTSTRAP_END
  ];
  return `${lines.join('\n')}\n\n`;
}

/**
 * Entry script: kbengine.py at the same level as scripts/entity_defs (the engine-side convention startup
 * bootstrap module); honestly null when not on disk, no other landing spot guessed.
 */
export function findEngineEntryScript(assetsRoot: string): string | null {
  const entityDefsRoot = findEntityDefinitionsRoot(assetsRoot);
  if (!entityDefsRoot) {
    return null;
  }
  const candidate = path.join(path.dirname(entityDefsRoot), 'kbengine.py');
  return fs.existsSync(candidate) ? candidate : null;
}

/** Recognition prefix of the block marker line (compared at line start, not relying on whole-line equality) */
const BEGIN_LINE_PREFIX = '# kode:debugpy-wait BEGIN';
const END_LINE_PREFIX = '# kode:debugpy-wait END';

interface WaitBootstrapDeps {
  readFileText(candidate: string): string;
  writeFile(candidate: string, text: string): void;
}

const defaultDeps: WaitBootstrapDeps = {
  readFileText: candidate => fs.readFileSync(candidate, 'utf8'),
  writeFile: (candidate, text) => fs.writeFileSync(candidate, text, 'utf8')
};

export interface WaitBootstrapResult {
  status: 'written' | 'unchanged' | 'absent' | 'removed' | 'error';
  message: string;
}

/** Remove the block: returns the text without the block (original text when there is no block); the single blank line right after the block is removed too */
function stripWaitBlock(text: string): { text: string; hadBlock: boolean } {
  const lines = text.split('\n');
  const begin = lines.findIndex(line => line.trimLeft().startsWith(BEGIN_LINE_PREFIX));
  if (begin === -1) {
    return { text, hadBlock: false };
  }
  const end = lines.findIndex(
    (line, index) => index > begin && line.trimLeft().startsWith(END_LINE_PREFIX)
  );
  const stop = end === -1 ? lines.length : end + 1;
  if (lines[stop] !== undefined && lines[stop].trim() === '') {
    lines.splice(begin, stop - begin + 1);
  } else {
    lines.splice(begin, stop - begin);
  }
  return { text: lines.join('\n'), hadBlock: true };
}

/**
 * Header recognition: the insertion point is after the module docstring (if any) -- shebang / encoding declaration /
 * comments / blank lines and the first triple-quoted string belong to the header; the block is inserted after it,
 * keeping __doc__ and the file header conventions intact.
 */
function splitEntryHead(text: string): { head: string; body: string } {
  const lines = text.split('\n');
  let i = 0;
  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (trimmed === '' || trimmed.startsWith('#')) {
      i += 1;
      continue;
    }
    break;
  }
  const first = lines[i]?.trim() ?? '';
  if (first.startsWith('"""') || first.startsWith("'''")) {
    const quote = first.slice(0, 3);
    if (first.length > 3 && first.endsWith(quote)) {
      i += 1;
    } else {
      i += 1;
      while (i < lines.length && !lines[i].includes(quote)) {
        i += 1;
      }
      if (i < lines.length) {
        i += 1;
      }
    }
  }
  return { head: lines.slice(0, i).join('\n'), body: lines.slice(i).join('\n') };
}

/** Inject (idempotent): an existing block is stripped first, then the new block inserted; zero writes when the result is byte-identical */
export function injectWaitBootstrap(
  entryPath: string,
  deps: WaitBootstrapDeps = defaultDeps
): WaitBootstrapResult {
  let text: string;
  try {
    text = deps.readFileText(entryPath);
  } catch {
    return { status: 'error', message: `入口脚本不可读: ${entryPath}` };
  }
  const stripped = stripWaitBlock(text).text;
  const { head, body } = splitEntryHead(stripped);
  const block = buildWaitBootstrapBlock();
  const next = head.length > 0 ? `${head}\n${block}${body}` : `${block}${body}`;
  if (next === text) {
    return { status: 'unchanged', message: `引导块已是最新,零写入: ${entryPath}` };
  }
  try {
    deps.writeFile(entryPath, next);
  } catch (error) {
    return { status: 'error', message: `写入失败: ${String(error)}` };
  }
  return { status: 'written', message: `已在入口脚本顶部插入 debugpy 等待引导块: ${entryPath}` };
}

/** Remove: strip the block to restore; zero writes when absent and there is no block */
export function removeWaitBootstrap(
  entryPath: string,
  deps: WaitBootstrapDeps = defaultDeps
): WaitBootstrapResult {
  let text: string;
  try {
    text = deps.readFileText(entryPath);
  } catch {
    return { status: 'error', message: `入口脚本不可读: ${entryPath}` };
  }
  const { text: stripped, hadBlock } = stripWaitBlock(text);
  if (!hadBlock) {
    return { status: 'absent', message: `入口脚本没有等待引导块,零写入: ${entryPath}` };
  }
  try {
    deps.writeFile(entryPath, stripped);
  } catch (error) {
    return { status: 'error', message: `写入失败: ${String(error)}` };
  }
  return { status: 'removed', message: `已移除入口脚本的 debugpy 等待引导块: ${entryPath}` };
}

/**
 * Startup environment variable (serverManager calls it after buildComponentEnvironment):
 * KODE_DEBUGPY_WAIT_PORT is only carried when the switch is on and the component is in the port table -- the bootstrap
 * block listens+waits on reading it; default-instance criteria (named instances do not carry it, see the module header note).
 */
export function applyWaitAtStartupEnv(env: NodeJS.ProcessEnv, componentName: string): void {
  if (!debugpyWaitAtStartupEnabled()) {
    return;
  }
  const port = debugpyPortFor(componentName);
  if (port === undefined) {
    return;
  }
  env[WAIT_PORT_ENV_KEY] = String(port);
}
