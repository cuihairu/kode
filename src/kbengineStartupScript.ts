import * as vscode from 'vscode';

/**
 * KBEXP-1 startup arguments and startup-script analysis face (user order
 * 2026-11-02; KB-001 part six): hover/completion/diagnostics for KBEngine
 * process startup arguments (CLI + env vars) and the startup-script chain.
 *
 * Fact sources (single source; kbe/src source evidence, the KB-001 part-six
 * parameter table):
 *  CLI startup-argument parsing lives in kbe/src/lib/server/kbemain.h
 *  `parseMainCommandArgs` (:238):
 *    --cid= / --gus= / --hide= / --KBE_ROOT= / --KBE_RES_PATH= / --KBE_BIN_PATH=
 *  (no --cidauto; without --cid, g_componentID lands -1 = automatic,
 *   self-derived from machine/logs; other processes query machine,
 *   checkComponentID kbemain.h:105-139).
 *  Env vars (read): KBE_ROOT/KBE_RES_PATH/KBE_BIN_PATH (resmgr.cpp:140-142),
 *    KBE_TIMING_METHOD (timestamp.cpp:102), UID/UUID (platform.h:566-595);
 *  Env vars (written by each process for script children):
 *    KBE_COMPONENTID/KBE_BOOTIDX_GLOBAL/
 *    KBE_BOOTIDX_GROUP (kbemain.h:100-102 setEvns).
 *  Config file: loadConfig (kbemain.h:66-74) reads server/kbengine_defaults.xml
 *    then server/kbengine.xml (the component override file, not
 *    engine_config.xml — this engine has no such file; field hovers for
 *    kbengine*.xml are already covered by batch 112's serverConfigHover.ts;
 *    this module only covers the startup-script face).
 *  Startup-script chain (template kbe/res/sdk_templates/server/python_assets/):
 *    start_server
 *    .sh/.bat kills first, then starts in order machine/logger/interfaces/dbmgr/baseappmgr/
 *    cellappmgr/baseapp/cellapp/loginapp (each process with --cid + --gus; the bat's
 *    second instance adds --hide=1), start_bots starts bots (no args, relies on
 *    machine for the id), safe_kill takes the UID via kbcmd --getuid then runs
 *    cluster_controller.py stop, kill_server pkills/taskkills by name,
 *    guiconsole.bat starts guiconsole.
 *
 * Diagnostic criteria (conservative, low false positives): only "server
 * process start lines" are checked — (1) unknown --xxx arguments (typos);
 * (2) non-numeric --cid=/--gus= values (type errors); (3) a start line
 * referencing $KBE_RES_PATH/$KBE_BIN_PATH that this file never assigns and
 * that has no source (missing required environment; the process's resource
 * resolution must fail). Non-start lines (pkill/python/echo etc.) are never
 * checked, so unrelated flags like --help/--version are never misreported as
 * KBEngine arguments. Switch kbengine.startupScriptDiagnostics (default on).
 */

/** CLI startup-argument docs (key = argument name, without `--`); bilingual + source-evidence lines */
export const CLI_STARTUP_PARAM_DOCS: Record<
  string,
  { zh: string; en: string; source: string }
> = {
  cid: {
    zh: '组件 ID(组件唯一标识,uint64)。启动脚本里常给固定值;不给则落 -1 自动——machine/logger 由 UID+MAC+类型自推导,其余进程向 machine 查询组件 ID。',
    en: 'Component ID (unique per-component identity, uint64). Usually a fixed value in the startup script; if omitted it falls to -1 (auto) — machine/logger derive it from UID+MAC+type, other processes query the machine for one.',
    source: 'kbe/src/lib/server/kbemain.h:250'
  },
  gus: {
    zh: '组序号(group order,uint16,≤65535):生成 UUID 分区号,同机多实例/多组部署时区分启动批次。',
    en: 'Group order (uint16, ≤65535): the UUID generator section; distinguishes startup batches for multi-instance / multi-group deployments.',
    source: 'kbe/src/lib/server/kbemain.h:278'
  },
  hide: {
    zh: '隐藏控制台窗口(Win32 生效,取 >0 隐藏;非 Win32 为静默 no-op)。bat 里多开第二实例时常用 --hide=1 隐藏窗口。',
    en: 'Hide the console window (Win32-only; >0 hides; a silent no-op on non-Win32). Often used with --hide=1 for extra bat-launched instances.',
    source: 'kbe/src/lib/server/kbemain.h:302'
  },
  'KBE_ROOT': {
    zh: 'KBEngine 安装树根目录(setenv KBE_ROOT)。等同环境变量 KBE_ROOT,供本进程与子进程使用。',
    en: 'Root of the KBEngine install tree (setenv KBE_ROOT). Same as the KBE_ROOT environment variable, for this process and children.',
    source: 'kbe/src/lib/server/kbemain.h:331'
  },
  'KBE_RES_PATH': {
    zh: '资源搜索路径,冒号(Linux)/分号(Win32)分隔的多段目录。等同环境变量 KBE_RES_PATH,至少含 kbe/res/ 与元件 res/、scripts/。',
    en: 'Resource search path, colon- (Linux) / semicolon- (Win32) separated. Same as KBE_RES_PATH; must include kbe/res/ plus the project res/ and scripts/.',
    source: 'kbe/src/lib/server/kbemain.h:344'
  },
  'KBE_BIN_PATH': {
    zh: '服务器二进制目录(如 …/kbe/bin/server/)。等同环境变量 KBE_BIN_PATH,进程可执行文件所在。',
    en: 'Directory of the server binaries (e.g. …/kbe/bin/server/). Same as KBE_BIN_PATH; where the process executables live.',
    source: 'kbe/src/lib/server/kbemain.h:357'
  }
};

/** Env var docs (key = variable name) */
export const STARTUP_ENV_VAR_DOCS: Record<
  string,
  { zh: string; en: string; source: string }
> = {
  KBE_ROOT: {
    zh: 'KBEngine 安装树根目录。启动脚本先 export,进程经 resmgr 读;缺失则资源解析失败。',
    en: 'Root of the KBEngine install tree. Exported by the startup script and read via resmgr; missing means resource resolution fails.',
    source: 'kbe/src/lib/resmgr/resmgr.cpp:140'
  },
  KBE_RES_PATH: {
    zh: '资源搜索路径(多段,冒号/分号分隔)。缺失则引擎找不到 kbengine.xml/脚本,进程无法启动。',
    en: 'Resource search path (multi-segment, colon/semicolon-separated). Missing means the engine cannot find kbengine.xml/scripts and the process fails to start.',
    source: 'kbe/src/lib/resmgr/resmgr.cpp:141'
  },
  KBE_BIN_PATH: {
    zh: '服务器二进制目录。缺失则启动脚本的 $KBE_BIN_PATH/<proc> 展开为空,进程找不到。',
    en: 'Directory of server binaries. Missing means $KBE_BIN_PATH/<proc> expands empty and the process cannot be found.',
    source: 'kbe/src/lib/resmgr/resmgr.cpp:142'
  },
  KBE_TIMING_METHOD: {
    zh: '高精度计时方法选择(rdtsc / gettimeofday / gettime);未设用默认。一般无需改动。',
    en: 'High-resolution timing method (rdtsc / gettimeofday / gettime); defaults if unset. Usually no need to change.',
    source: 'kbe/src/lib/common/timestamp.cpp:102'
  },
  KBE_COMPONENTID: {
    zh: '当前组件的组件 ID 字符串(进程在 setEvns 里写出,供脚本子进程读取)。',
    en: 'The current component ID as a string (written by setEvns for script children to read).',
    source: 'kbe/src/lib/server/kbemain.h:100'
  },
  KBE_BOOTIDX_GLOBAL: {
    zh: '全局启动序号(进程写出给脚本子进程;baseapp/cellapp 再 setenv 进 Python 环境)。',
    en: 'Global boot index (written for script children; re-exported into the Python env by baseapp/cellapp).',
    source: 'kbe/src/lib/server/kbemain.h:101'
  },
  KBE_BOOTIDX_GROUP: {
    zh: '组启动序号(进程写出给脚本子进程;baseapp/cellapp 再 setenv 进 Python 环境)。',
    en: 'Group boot index (written for script children; re-exported into the Python env by baseapp/cellapp).',
    source: 'kbe/src/lib/server/kbemain.h:102'
  },
  UID: {
    zh: '用户 ID:引擎用它区分多套部署(组件 ID 推导/数据库账号)。可环境给,否则用 getuid() 或硬件摘要自动推导(autoFixUserDigestUID)。',
    en: 'User ID: used to separate deployments (component-ID derivation / DB account). May be supplied by env, else getuid() or a hardware-digest auto-derivation (autoFixUserDigestUID).',
    source: 'kbe/src/lib/common/platform.h:566'
  },
  UUID: {
    zh: '用户 ID 覆盖值(Linux 优先于 UID/getuid)。设置后即作为 UID 使用。',
    en: 'User ID override (Linux takes precedence over UID/getuid). When set it is used as the UID.',
    source: 'kbe/src/lib/common/platform.h:589'
  }
};

/**
 * The server process name set (parsed via parseMainCommandArgs, carrying
 * KBEngine startup arguments): the 9 server processes + bots. kbcmd (a tool
 * with its own --clientsdk/--outpath/--getuid face) and guiconsole (an
 * argument-less GUI tool) are excluded — their argument faces differ, and
 * mixing them in would misreport legitimate calls as unknown arguments
 * (gensdk.sh's `kbcmd --clientsdk=...` is the exact wreck example).
 */
export const SERVER_PROCESS_NAMES = new Set([
  'machine',
  'logger',
  'interfaces',
  'dbmgr',
  'baseappmgr',
  'cellappmgr',
  'baseapp',
  'cellapp',
  'loginapp',
  'bots'
]);

export const STARTUP_SCRIPT_DIAGNOSTIC_CODE = 'kbengine.startupScript';
export const STARTUP_SCRIPT_DIAGNOSTICS_ENABLED_DEFAULT = true;
export const STARTUP_SCRIPT_HOVER_ENABLED_DEFAULT = true;

/** Startup-script doc eligibility (the startup-script chain: sh/bash and bat/cmd) */
export function isStartupScriptDocument(document: vscode.TextDocument): boolean {
  return document.languageId === 'shellscript' || document.languageId === 'bat';
}

export interface StartupScriptFinding {
  line: number;
  start: number;
  end: number;
  message: string;
  code: string;
}

interface Token {
  kind: 'cli' | 'env';
  name: string;
  start: number;
  end: number;
  /** The CLI argument value (after the equals sign; null when absent) */
  value: string | null;
}

const CLI_PARAM_RE = /--([A-Za-z_][A-Za-z0-9_]*)(=([^ \t"']*))?/g;
const ENV_VAR_RE = /\b(KBE_[A-Za-z_][A-Za-z0-9_]*|UID|UUID)\b/g;

/** The line-leading comment start (a `#` at line start or after whitespace); -1 when no comment */
function commentStart(line: string): number {
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return i;
    }
  }
  return -1;
}

/** In-line token scan: `--name[=value]` plus the variable names of `$VAR`/`VAR=`/`export VAR=` */
function lineTokens(line: string): Token[] {
  const tokens: Token[] = [];
  CLI_PARAM_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CLI_PARAM_RE.exec(line)) !== null) {
    tokens.push({
      kind: 'cli',
      name: m[1],
      start: m.index,
      end: m.index + m[0].length,
      value: m[3] ?? null
    });
  }
  ENV_VAR_RE.lastIndex = 0;
  while ((m = ENV_VAR_RE.exec(line)) !== null) {
    const prev = line[m.index - 1];
    const after = line[m.index + m[0].length];
    // Only the "variable reference/assignment/export" shapes are taken: `$VAR`, `export VAR=`, `VAR=`; bare words
    // (say, mentioned in a comment) are not, guarding against false matches like GUID
    const isRef = prev === '$';
    const isAssign = after === '=' || (line.slice(0, m.index).trimEnd().endsWith('export'));
    if (!isRef && !isAssign) {
      continue;
    }
    tokens.push({
      kind: 'env',
      name: m[1],
      // A `$VAR` reference folds the `$` into the token range (hover/underline both cover the `$`)
      start: isRef ? m.index - 1 : m.index,
      end: m.index + m[0].length,
      value: null
    });
  }
  return tokens.sort((a, b) => a.start - b.start);
}

function docsFor(token: Token): { zh: string; en: string; source: string } | null {
  if (token.kind === 'cli') {
    return CLI_STARTUP_PARAM_DOCS[token.name] ?? null;
  }
  return STARTUP_ENV_VAR_DOCS[token.name] ?? null;
}

function hoverForToken(token: Token): vscode.Hover | null {
  const docs = docsFor(token);
  if (!docs) {
    return null;
  }
  const prefix = token.kind === 'cli' ? '--' : '';
  const kindLabel = token.kind === 'cli' ? 'CLI 启动参数' : '环境变量';
  const md = new vscode.MarkdownString();
  md.appendMarkdown(`**\`${prefix}${token.name}\`** — ${kindLabel}\n\n`);
  md.appendMarkdown(`${docs.zh}\n\n`);
  md.appendMarkdown(`*${docs.en}*\n\n`);
  md.appendMarkdown(`来源: \`${docs.source}\``);
  return new vscode.Hover(md);
}

/** The CLI token's "argument name" range (`=value` excluded): hover/underline cover only --name */
function cliNameRange(token: Token): { start: number; end: number } {
  return { start: token.start, end: token.start + 2 + token.name.length };
}

/** Startup-script hover: a hit on a known `--param` or a `$VAR`/`VAR=` variable name -> docs */
export function provideStartupScriptHover(
  lines: readonly string[],
  line: number,
  character: number
): vscode.Hover | null {
  if (line < 0 || line >= lines.length) {
    return null;
  }
  const text = lines[line];
  const commentAt = commentStart(text);
  for (const token of lineTokens(text)) {
    if (commentAt >= 0 && token.start >= commentAt) {
      break;
    }
    const { start, end } = token.kind === 'cli' ? cliNameRange(token) : token;
    // The cursor sits in the token range (value ranges never hover argument names; `$` folds into the env range)
    if (character >= start && character <= end) {
      return hoverForToken(token);
    }
  }
  return null;
}

/** Startup-script completion: a `--` prefix -> CLI arguments; a `KBE_` prefix (with $) -> env vars */
export function provideStartupScriptCompletions(
  lines: readonly string[],
  line: number,
  character: number
): vscode.CompletionItem[] | null {
  if (line < 0 || line >= lines.length) {
    return null;
  }
  const text = lines[line];
  const commentAt = commentStart(text);
  if (commentAt >= 0 && character > commentAt) {
    return null;
  }
  // Scan the current word leftward ([A-Za-z0-9_-]); the prefix decides the completion domain
  let start = character;
  while (start > 0 && /[A-Za-z0-9_-]/.test(text[start - 1])) {
    start -= 1;
  }
  const prefix = text.slice(start, character);
  if (prefix.startsWith('--')) {
    return Object.entries(CLI_STARTUP_PARAM_DOCS).map(([name, docs]) => {
      const item = new vscode.CompletionItem(`--${name}=`, vscode.CompletionItemKind.Property);
      item.detail = `${name === 'cid' || name === 'gus' ? 'uint' : 'string'}`;
      item.documentation = new vscode.MarkdownString(docs.zh);
      return item;
    });
  }
  if (/^\$?KBE_[A-Za-z0-9_]*$/.test(prefix)) {
    return Object.entries(STARTUP_ENV_VAR_DOCS)
      .filter(([name]) => name.startsWith('KBE_'))
      .map(([name, docs]) => {
        const item = new vscode.CompletionItem(name, vscode.CompletionItemKind.Property);
        item.detail = 'env';
        item.documentation = new vscode.MarkdownString(docs.zh);
        return item;
      });
  }
  return null;
}

/** The leading command's executable name (quotes/paths/.exe stripped); null for non-command segments */
function commandName(segment: string): string | null {
  const trimmed = segment.trim();
  if (!trimmed) {
    return null;
  }
  let first = trimmed.split(/[ \t]/)[0];
  first = first.replace(/^["']/, '').replace(/["']$/, '');
  const slash = first.lastIndexOf('/');
  if (slash >= 0) {
    first = first.slice(slash + 1);
  }
  const backslash = first.lastIndexOf('\\');
  if (backslash >= 0) {
    first = first.slice(backslash + 1);
  }
  if (first.endsWith('.exe')) {
    first = first.slice(0, -4);
  }
  return first || null;
}

/** Splits a line's start segments (on ; & |, including && / || boundaries) */
function commandSegments(line: string): string[] {
  return line.split(/[;&|]/);
}

/**
 * Startup-script diagnostics: only "server process start lines" are checked
 * — (1) unknown --xxx (typos); (2) non-numeric --cid=/--gus= values; (3) a
 * start line referencing $KBE_RES_PATH/$KBE_BIN_PATH that this file never
 * assigns and that has no source (missing required environment). Non-start
 * lines are not checked.
 */
export function computeStartupScriptFindings(text: string): StartupScriptFinding[] {
  const lines = text.split(/\r?\n/);
  const findings: StartupScriptFinding[] = [];
  const hasSource = /\b(source|\.)\s+[^ \t]/.test(text);
  const assigns = (name: string): boolean =>
    new RegExp(`(^|[^A-Za-z0-9_])${name}\\s*=`).test(text);

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    for (const segment of commandSegments(line)) {
      const cmd = commandName(segment);
      if (cmd === null || !SERVER_PROCESS_NAMES.has(cmd)) {
        continue;
      }
      // -- start lines: checked token by token --
      const tokens = lineTokens(segment);
      for (const token of tokens) {
        if (token.kind !== 'cli') {
          continue;
        }
        const segStart = line.indexOf(segment);
        const { start, end } = cliNameRange(token);
        const globalStart = segStart + start;
        const globalEnd = segStart + end;
        if (!CLI_STARTUP_PARAM_DOCS[token.name]) {
          findings.push({
            line: idx,
            start: globalStart,
            end: globalEnd,
            message: `未知启动参数 --${token.name}(应为 --cid / --gus / --hide / --KBE_ROOT / --KBE_RES_PATH / --KBE_BIN_PATH;疑似拼写错误)`,
            code: STARTUP_SCRIPT_DIAGNOSTIC_CODE
          });
          continue;
        }
        if (
          (token.name === 'cid' || token.name === 'gus') &&
          token.value !== null &&
          !/^\d+$/.test(token.value)
        ) {
          findings.push({
            line: idx,
            start: globalStart,
            end: globalEnd,
            message: `--${token.name} 值应为数字(收到「${token.value}」;uint${token.name === 'cid' ? '64' : '16'})`,
            code: STARTUP_SCRIPT_DIAGNOSTIC_CODE
          });
        }
      }
      // -- missing required environment: the start line uses $KBE_* that this file never assigns and no source provides --
      if (!hasSource) {
        for (const env of ['KBE_RES_PATH', 'KBE_BIN_PATH', 'KBE_ROOT']) {
          if (new RegExp(`\\$${env}\\b`).test(segment) && !assigns(env)) {
            findings.push({
              line: idx,
              start: Math.max(0, line.indexOf(`$${env}`)),
              end: Math.max(0, line.indexOf(`$${env}`) + env.length + 1),
              message: `启动行使用了 $${env} 但本文件从未赋值且未 source 其他文件——引擎读不到资源路径,进程无法启动`,
              code: STARTUP_SCRIPT_DIAGNOSTIC_CODE
            });
          }
        }
      }
      // One command per segment is checked (start lines are usually single-command)
      break;
    }
  }
  return findings;
}

/** The startup-script hover provider (registered with the extension assembly; the kbengine.hover.startupScript switch defaults on) */
export class StartupScriptHoverProvider implements vscode.HoverProvider {
  provideHover(
    document: vscode.TextDocument,
    position: vscode.Position
  ): vscode.ProviderResult<vscode.Hover> {
    if (
      !vscode.workspace
        .getConfiguration('kbengine')
        .get<boolean>('hover.startupScript', STARTUP_SCRIPT_HOVER_ENABLED_DEFAULT)
    ) {
      return null;
    }
    return provideStartupScriptHover(
      document.getText().split(/\r?\n/),
      position.line,
      position.character
    );
  }
}

/** The startup-script completion provider (registered with the extension assembly; the same kbengine.hover.startupScript switch as hover) */
export class StartupScriptCompletionProvider implements vscode.CompletionItemProvider {
  provideCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position
  ): vscode.ProviderResult<vscode.CompletionItem[]> {
    if (
      !vscode.workspace
        .getConfiguration('kbengine')
        .get<boolean>('hover.startupScript', STARTUP_SCRIPT_HOVER_ENABLED_DEFAULT)
    ) {
      return null;
    }
    return provideStartupScriptCompletions(
      document.getText().split(/\r?\n/),
      position.line,
      position.character
    );
  }
}
