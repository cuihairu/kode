/**
 * The config contract check diagnostics (config contract diagnostics, the intranet dev-machine environment adaptation
 * review docs/analysis/intranet-env-audit.md sections 4/5, the user session's suggested order #2):
 *
 * kode's .def/entities.xml-layer diagnostics are strong, but the workspace's "config layer" had 0 coverage — the
 * 4 config-layer facts a real intranet machine (D:\kbengine) exposes could all only be found by manual review + online
 * reproduction:
 *   (1) the workspace's extraPaths misconfigured (../../kbe/typings should be ../kbe/typings);
 *   (2) .gitignore missing .kbengine/;
 *   (3) .kbengine/debug.json's components empty and all four components' telnet sections fully commented out
 *      (loginapp 31000 / dbmgr 32000 / baseapp 40000 / cellapp 50000), Start Debugging with no preset targets;
 *   (4) CLAUDE.md's declared telnet password (pwd123456, the engine default) conflicting with the project's real value.
 *
 * This module is the only pure-logic face: computeConfigContractFindings imports no vscode; file/directory existence
 * is injected by the caller (the assembly layer's fs, test stubs); every finding carries severity + bilingual fix
 * suggestion copy. The switch kbengine.configContractDiagnostics defaults on; off = zero output.
 */

/** The components' default roster (the same source as src/debugConfig.ts SOURCE_DEFAULT_COMPONENTS; duplicated here to
 * keep this module zero-vscode/zero-internal-dependency — SOURCE_DEFAULT_COMPONENTS's file imports vscode at top
 * level, and a pure-logic test's direct load would drag in a stand-in dependency. If the two tables drift, debugConfig.ts
 * is the master and this table's comment is the reconciliation anchor). */
const KNOWN_COMPONENTS: ReadonlyArray<{ name: string; telnetPort: number }> = [
  { name: 'loginapp', telnetPort: 31000 },
  { name: 'dbmgr', telnetPort: 32000 },
  { name: 'interfaces', telnetPort: 33000 },
  { name: 'logger', telnetPort: 34000 },
  { name: 'baseapp', telnetPort: 40000 },
  { name: 'cellapp', telnetPort: 50000 },
  { name: 'bots', telnetPort: 51000 }
];

export const CONFIG_CONTRACT_DIAGNOSTICS_ENABLED_DEFAULT = true;

/** The diagnostic code prefix (the same stable code discipline as kbengine.receiverNone) */
export const CONFIG_CONTRACT_DIAGNOSTIC_CODE_PREFIX = 'kbengine.configContract';

export interface ConfigContractDebugJsonInput {
  /** Whether .kbengine/debug.json is on disk */
  exists: boolean;
  /** The raw text (JSONC, the commented form); not on disk or missing text passes undefined */
  text?: string;
}

export interface ConfigContractDocFileInput {
  /** The file name (CLAUDE.md / README.md etc.), anchoring the finding */
  name: string;
  text: string;
}

export interface ConfigContractWorkspaceInput {
  debugJson?: ConfigContractDebugJsonInput;
  /** python.analysis.extraPaths' current value (the assembly layer reads workspace config) */
  extraPaths?: readonly string[];
  /**
   * The existence of the directory an extraPaths entry points at (injected; the assembly layer wraps fs.existsSync,
   * a relative entry judged after resolution against the workspace root). Omitted (not injected) = skip the
   * existence check, no guessing.
   */
  extraPathExists?: (path: string) => boolean;
  gitignore?: { exists: boolean; text?: string };
  /** The root-directory documents' (CLAUDE.md/README etc.) declared reconciliation input */
  docs?: readonly ConfigContractDocFileInput[];
  /** The kbengine.configContractDiagnostics switch (on by default) */
  enabled?: boolean;
}

export interface ConfigContractFinding {
  code: string;
  severity: 'Warning' | 'Error' | 'Information';
  /** The diagnostic's anchored file (debug.json / settings.json / .gitignore / a document name) */
  file: string;
  /** The 0-based line (0 when unlocatable) */
  line: number;
  /** The 0-based column (always 0, a line-level diagnostic) */
  character: number;
  /** The bilingual (Chinese/English) message + fix suggestion */
  message: string;
}

/** The finding construction helper: unifies the file/line/character shape */
const finding = (
  code: string,
  file: string,
  line: number,
  message: string
): ConfigContractFinding => ({
  code,
  severity: 'Warning',
  file,
  line,
  character: 0,
  message
});

/**
 * JSONC comment stripping (for the debug.json parse only): a character state machine; `//` and
 * `/*` inside strings are not stripped; bad JSON is handled by the caller under the unparsable criteria.
 */
function stripJsonComments(text: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    const next = i + 1 < text.length ? text[i + 1] : '';
    if (inString) {
      out += char;
      if (escaped) { escaped = false; continue; }
      if (char === '\\') { escaped = true; continue; }
      if (char === '"') { inString = false; }
      continue;
    }
    if (char === '"') {
      inString = true;
      out += char;
      continue;
    }
    if (char === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') { i += 1; }
      out += i < text.length ? '\n' : '';
      continue;
    }
    if (char === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 1;
      out += ' ';
      continue;
    }
    out += char;
  }
  return out;
}

interface ParsedDebugJson {
  ok: boolean;
  /** debug.components (present only on a successful parse) */
  components: Record<string, unknown> | null;
}

/** Parses the debug.json text: strip comments -> JSON.parse -> take debug.components */
function parseDebugJsonText(text: string): ParsedDebugJson {
  try {
    const parsed = JSON.parse(stripJsonComments(text)) as Record<string, unknown> | null;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, components: null };
    }
    const debug = parsed['debug'];
    if (debug === null || typeof debug !== 'object' || Array.isArray(debug)) {
      return { ok: true, components: null };
    }
    const components = (debug as Record<string, unknown>)['components'];
    if (components === null || typeof components !== 'object' || Array.isArray(components)) {
      return { ok: true, components: null };
    }
    return { ok: true, components: components as Record<string, unknown> };
  } catch {
    return { ok: false, components: null };
  }
}

/** The text-level detection of a fully commented telnet section: telnetPort appearing in a comment line counts as commented */
const hasCommentedTelnetSection = (text: string): boolean =>
  text.split(/\r?\n/).some(line => /^\s*\/\//.test(line) && /telnetPort|telnet_port/i.test(line));

const knownPortOf = (name: string): number | undefined =>
  KNOWN_COMPONENTS.find(c => c.name === name)?.telnetPort;

/** The component's telnet port value (only numbers count; missing/non-numeric under the missing criteria) */
const telnetPortOf = (component: Record<string, unknown>): number | undefined => {
  const port = component['telnetPort'];
  return typeof port === 'number' && Number.isFinite(port) ? port : undefined;
};

const telnetPasswordOf = (component: Record<string, unknown>): string | undefined => {
  const pwd = component['telnetPassword'];
  return typeof pwd === 'string' && pwd.length > 0 ? pwd : undefined;
};

/**
 * The documents' declarative password lines: a `telnet` CJK-label password line / `telnetPassword: xxx` /
 * `telnet password: <password> xxx </password>` / backtick-wrapped forms.
 * Returns the declared value and its 0-based line number.
 */
function findDocPasswordDecl(text: string): Array<{ value: string; line: number }> {
  const decls: Array<{ value: string; line: number }> = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const match = /(?:telnetPwd(?:word)?|telnet[_-]?password|telnet[_-]?pass|密码|password)\s*[:：=]\s*<?\s*`?\s*([^\s`<>]+)/i.exec(lines[i]);
    if (match) {
      decls.push({ value: match[1], line: i });
    }
  }
  return decls;
}

/** The documents' declarative component port lines: the component must be named to reconcile (ownership never guessed) */
function findDocPortDecls(text: string): Array<{ component: string; port: number; line: number }> {
  const decls: Array<{ component: string; port: number; line: number }> = [];
  const lines = text.split(/\r?\n/);
  const componentPattern = KNOWN_COMPONENTS.map(c => c.name).join('|');
  for (let i = 0; i < lines.length; i += 1) {
    const match = new RegExp(
      `(${componentPattern})[^\\n]{0,64}?(?:telnet[_-]?port|端口)\\s*[:：=]\\s*(\\d{4,5})`,
      'i'
    ).exec(lines[i]);
    if (match) {
      decls.push({ component: match[1].toLowerCase(), port: Number(match[2]), line: i });
    }
  }
  return decls;
}

/** The debug.json dimensions: components empty/missing, unparsable, a commented telnet section, ports missing/deviating */
function debugJsonFindings(input: ConfigContractWorkspaceInput): ConfigContractFinding[] {
  const findings: ConfigContractFinding[] = [];
  const debugJson = input.debugJson;
  if (!debugJson || !debugJson.exists || typeof debugJson.text !== 'string') {
    // debug.json not on disk: zero noise (the missing face is explicitly prompted by startDebugging; never duplicated here)
    return findings;
  }
  const parsed = parseDebugJsonText(debugJson.text);
  if (!parsed.ok) {
    findings.push(finding(
      'kbengine.configContract.debugJsonUnparsable',
      'debug.json',
      0,
      'debug.json 无法解析为 JSON(JSONC 剥注释后仍非法),components 按缺失处理,'
      + '调试面将回落骨架默认配置。'
      + ' (English: debug.json is not valid JSON after comment stripping; components are treated as missing '
      + 'and the debug surface falls back to skeleton defaults.) 修复:修正 JSON 语法 '
      + '(Fix: correct the JSON syntax in .kbengine/debug.json.)'
    ));
    return findings;
  }
  const components = parsed.components;
  if (components === null || Object.keys(components).length === 0) {
    const commented = hasCommentedTelnetSection(debugJson.text);
    findings.push(finding(
      'kbengine.configContract.debugComponentsEmpty',
      'debug.json',
      0,
      'debug.components 为空或缺失:Start Debugging / telnet 目标派生 / debugpy '
      + '下一步均无预设目标,调试面退化为裸 TCP。'
      + ' (English: debug.components is empty or missing — Start Debugging, telnet target derivation '
      + 'and debugpy next-step have no preset targets.) 修复:在 .kbengine/debug.json 的 '
      + 'debug.components 下按组件填写(骨架示例带 loginapp/dbmgr/interfaces/logger/'
      + 'baseapp/cellapp/bots 全套; commented-out 示例可直接取消注释)。'
      + ' (Fix: fill debug.components per component in .kbengine/debug.json, or uncomment the skeleton examples.)'
      + (commented ? ' 注意:检测到 telnet 段整段处于注释状态。'
        + ' (Note: a commented-out telnet section was detected in the file text.)' : '')
    ));
    if (commented) {
      findings.push(finding(
        'kbengine.configContract.debugTelnetCommented',
        'debug.json',
        0,
        'debug.json 的 telnet 段(telnetPort 行)整段被注释:解析结果为空 components,'
        + '四组件预设目标(loginapp 31000 / dbmgr 32000 / baseapp 40000 / cellapp 50000)全部不可用。'
        + ' (English: the telnet section in debug.json is commented out; the parsed components are empty and '
        + 'no preset telnet targets are available.) 修复:取消注释并按实际端口填写。'
        + ' (Fix: uncomment the telnet section and fill the actual ports.)'
      ));
    }
    return findings;
  }
  for (const [name, raw] of Object.entries(components)) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      continue;
    }
    const component = raw as Record<string, unknown>;
    const known = knownPortOf(name);
    const port = telnetPortOf(component);
    if (known !== undefined && port === undefined) {
      findings.push(finding(
        'kbengine.configContract.debugTelnetPortMissing',
        'debug.json',
        0,
        `组件 ${name} 未声明 telnetPort(引擎已知默认 ${known}):telnet 目标派生将落到空端口,连接期才报错。`
        + ` (English: component ${name} declares no telnetPort (engine default ${known}); telnet targets will `
        + 'resolve to nothing and the failure only surfaces at connect time.)'
        + ` 修复:为 ${name} 填写 telnetPort: ${known}。 (Fix: set "telnetPort": ${known} for ${name}.)`
      ));
    } else if (known !== undefined && port !== known) {
      findings.push(finding(
        'kbengine.configContract.debugTelnetPortMismatch',
        'debug.json',
        0,
        `组件 ${name} 的 telnetPort=${port} 偏离引擎已知默认 ${known}:若非有意改端口,派生目标将指向不存在的监听。`
        + ` (English: component ${name} has telnetPort=${port}, off the engine default ${known}; unless the port was `
        + 'changed on purpose, derived targets point at a listener that does not exist.)'
        + ` 修复:改回 telnetPort: ${known} 或确认引擎侧端口已同步修改。`
        + ` (Fix: set "telnetPort": ${known}, or confirm the engine side was reconfigured to ${port}.)`
      ));
    }
  }
  return findings;
}

/**
 * The absolute-path verdict (CFG-02): a Windows drive root (`C:\`/`C:/`), a UNC/root-relative backslash,
 * a POSIX root. A `${workspaceFolder}/...` variable form and relative entries do not count as absolute.
 */
const isAbsolutePathEntry = (entry: string): boolean =>
  /^[A-Za-z]:[\\/]/.test(entry) || entry.startsWith('/') || entry.startsWith('\\');

/** The extraPaths dimensions: absolute paths (CFG-02, root cause reported first), ../../ double-level up-jumps, pointing at a nonexistent directory */
function extraPathsFindings(input: ConfigContractWorkspaceInput): ConfigContractFinding[] {
  const findings: ConfigContractFinding[] = [];
  for (const entry of input.extraPaths ?? []) {
    if (isAbsolutePathEntry(entry)) {
      findings.push(finding(
        'kbengine.configContract.extraPathsAbsolute',
        'settings.json',
        0,
        `extraPaths 条目 "${entry}" 是绝对路径:换机器/换盘符即失效,不可移植。`
        + '生成面已一律写 ${workspaceFolder}/... 变量形态,工作区前缀可替换的存量绝对路径'
        + '会在下次同步时自动迁移;此条不可替换,需人工处理。'
        + ` (English: extraPaths entry "${entry}" is an absolute path — it breaks on another machine or drive `
        + 'letter. The generator now always writes ${workspaceFolder}/... variable form, and legacy absolute '
        + 'entries with the workspace prefix migrate automatically on the next sync; this one is not migratable '
        + 'and needs a manual fix.)'
        + ' 修复:改为 ${workspaceFolder}/... 形态或删除该条目。'
        + ' (Fix: rewrite it as ${workspaceFolder}/... or remove the entry.)'
      ));
      continue;
    }
    if (entry.includes('../..') || entry.includes('..\\..')) {
      findings.push(finding(
        'kbengine.configContract.extraPathsDoubleUp',
        'settings.json',
        0,
        `extraPaths 条目 "${entry}" 含 ../../ 双层上跳:KBEngine 标准布局下 assets 与 kbe/ 同级,`
        + 'kbe/typings 只需一层上跳(../kbe/typings);双层上跳越过了引擎目录,Pylance 解析不到 '
        + 'KBEngine.pyi 与 common.*,import KBEngine 全线报 unknown import。'
        + ` (English: extraPaths entry "${entry}" climbs two levels; in the standard KBEngine layout the assets dir `
        + 'and kbe/ are siblings, so kbe/typings needs exactly one level up (../kbe/typings). Two levels skip past '
        + 'the engine dir and Pylance cannot resolve KBEngine.pyi / common.*)'
        + ` 修复:改为 "${'../kbe/typings'}" 形态。 (Fix: change the entry to "../kbe/typings".)`
      ));
      continue;
    }
    if (input.extraPathExists && !input.extraPathExists(entry)) {
      findings.push(finding(
        'kbengine.configContract.extraPathsMissingDir',
        'settings.json',
        0,
        `extraPaths 条目 "${entry}" 指向的目录不存在:该条目对解析零贡献,还可能掩盖路径拼写错误。`
        + ` (English: extraPaths entry "${entry}" points to a directory that does not exist; it contributes nothing `
        + 'to resolution and may mask a path typo.)'
        + ` 修复:核对相对工作区根的实际目录名,或移除该条目。`
        + ` (Fix: verify the directory name relative to the workspace root, or remove the entry.)`
      ));
    }
  }
  return findings;
}

/** The .gitignore dimension: the missing .kbengine/ managed-directory entry */
function gitignoreFindings(input: ConfigContractWorkspaceInput): ConfigContractFinding[] {
  const gitignore = input.gitignore;
  if (!gitignore || !gitignore.exists || typeof gitignore.text !== 'string') {
    // not a git repo/the file not on disk: zero noise
    return [];
  }
  const hasKbengineEntry = gitignore.text.split(/\r?\n/).some(line => {
    const trimmed = line.trim();
    return trimmed === '.kbengine' || trimmed === '.kbengine/' || trimmed.endsWith('/.kbengine') ||
      trimmed.endsWith('/.kbengine/');
  });
  if (hasKbengineEntry) {
    return [];
  }
  return [finding(
    'kbengine.configContract.gitignoreMissingKbengine',
    '.gitignore',
    0,
    '.gitignore 缺 .kbengine/ 条目:该目录是 kode 托管产物(.kbengine/stubs 存根导出、'
    + '含 telnet 密码的 debug.json 等),漏配一次 git add -A 就会把机器本地产物(含明文密码)'
    + '提交进仓。'
    + ' (English: .gitignore has no .kbengine/ entry; the directory holds kode-managed artifacts '
    + '(.kbengine/stubs stub export, debug.json containing the telnet password) — one "git add -A" would commit '
    + 'machine-local artifacts including a plaintext password.)'
    + ' 修复:在 .gitignore 追加一行 .kbengine/。 (Fix: append a ".kbengine/" line to .gitignore.)'
  )];
}

/** The documents' declarations vs debug.json's real values: password/port conflict reconciliation */
function docConflictFindings(input: ConfigContractWorkspaceInput): ConfigContractFinding[] {
  const findings: ConfigContractFinding[] = [];
  const debugJson = input.debugJson;
  const parsed = debugJson && debugJson.exists && typeof debugJson.text === 'string'
    ? parseDebugJsonText(debugJson.text)
    : null;
  const components = parsed?.components ?? null;

  // The password reconciliation: reports only when the document's declared value matches no component's real value (and some component really has a password);
  // when debug.json has no password there is nothing to reconcile against — no guessing.
  const configuredPasswords = components
    ? Object.entries(components)
      .map(([name, raw]) => {
        const pwd = raw !== null && typeof raw === 'object' && !Array.isArray(raw)
          ? telnetPasswordOf(raw as Record<string, unknown>)
          : undefined;
        return pwd ? { name, pwd } : null;
      })
      .filter((v): v is { name: string; pwd: string } => v !== null)
    : [];
  if (configuredPasswords.length > 0) {
    const actualValues = Array.from(new Set(configuredPasswords.map(p => p.pwd)));
    for (const doc of input.docs ?? []) {
      for (const decl of findDocPasswordDecl(doc.text)) {
        if (!actualValues.includes(decl.value)) {
          findings.push(finding(
            'kbengine.configContract.telnetPasswordDocConflict',
            doc.name,
            decl.line,
            `文档声明的 telnet 密码 "${decl.value}" 与 debug.json 实值不一致`
            + `(实值: ${actualValues.map(v => `"${v}"`).join(' / ')},组件 `
            + `${configuredPasswords.map(p => p.name).join('/')})——按文档走 telnet 将全部认证失败,`
            + '且错误声明会传染给照抄文档的自动化(AI 会话/CI 脚本)。'
            + ` (English: the documented telnet password "${decl.value}" does not match the actual debug.json value `
            + `(actual: ${actualValues.map(v => `"${v}"`).join(' / ')} on component `
            + `${configuredPasswords.map(p => p.name).join('/')}) — telnet auth fails per the doc, and a wrong doc `
            + 'statement leaks into anything that copies it.)'
            + ' 修复:以 debug.json 实值为准更新文档声明(或反向核对哪一侧写错)。'
            + ' (Fix: update the doc to the debug.json value, or verify which side is wrong.)'
          ));
        }
      }
    }
  }

  // The port reconciliation: a document line must name the component to reconcile (ownership never guessed)
  if (components) {
    for (const doc of input.docs ?? []) {
      for (const decl of findDocPortDecls(doc.text)) {
        const raw = components[decl.component];
        const actual = raw !== null && typeof raw === 'object' && !Array.isArray(raw)
          ? telnetPortOf(raw as Record<string, unknown>)
          : undefined;
        if (actual !== undefined && actual !== decl.port) {
          findings.push(finding(
            'kbengine.configContract.telnetPortDocConflict',
            doc.name,
            decl.line,
            `文档声明组件 ${decl.component} telnet 端口 ${decl.port},与 debug.json 实值 ${actual} 不一致`
            + '——按文档连接将落到不存在的监听。'
            + ` (English: the doc declares ${decl.component} telnet port ${decl.port} but debug.json has ${actual}; `
            + 'connecting per the doc hits a listener that does not exist.)'
            + ` 修复:统一两侧端口为 ${actual}。 (Fix: align both sides on ${actual}.)`
          ));
        }
      }
    }
  }
  return findings;
}

/**
 * The config contract check entry (a pure function): a read-only contract check over a KBEngine workspace's config
 * layer; every finding carries severity + bilingual fix suggestions; the switch off = zero output; clean inputs
 * = zero output. Nothing is ever written (extraPaths/gitignore/documents are read-only, complementing the existing
 * pythonExtraPaths "the user's section is never touched passively" discipline).
 */
export function computeConfigContractFindings(
  input: ConfigContractWorkspaceInput
): ConfigContractFinding[] {
  if (input.enabled === false) {
    return [];
  }
  return [
    ...debugJsonFindings(input),
    ...extraPathsFindings(input),
    ...gitignoreFindings(input),
    ...docConflictFindings(input)
  ];
}
