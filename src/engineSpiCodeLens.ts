// KODE-CFG-015: engine SPI implementation functions get a dedicated CodeLens annotation.
//
// Functions invoked by the engine in SPI mode (the getEntryScript() method table; the authoritative table is at
// docs/knowledge/entry-script-spi-methods.md, KODE-CFG-012) at their Python definition site
// emit a dedicated CodeLens "Engine SPI · <method> · <trigger timing>", alongside the existing RPC/event callback/
// property-mirror face, with an independent switch kbengine.codeLens.engineSpi (on by default). Recognition basis = configuration-derived
// derivation (component role, CFG-004 derivation face entryScripts/scan roots) + method-name matching against the SPI table.
// Ordinary functions (not in the table) are not shown; nothing is shown when the switch is off.
//
// Method-count basis (differences noted honestly, CFG-015 evidence re-check): a direct scan of the two kbe/src pins
// commit (c2a3b8f = evidence pin, 3082ab5 = current HEAD) both have 65 getEntryScript()
// call sites, **36 distinct method names**. The early todo "34" is the **server six-component count**
// (baseapp/cellapp/loginapp/dbmgr/interfaces/logger:36 minus the client/bots-only
// onFinish (`bots.cpp:124` / `clientapp.cpp:303`) and onTargetChanged
// (`clientapp.cpp:458`)); a per-component file scan that misses the shared-header entity_app.h broadcast pair
// onGlobalData/onGlobalDataDel (`entity_app.h:1308` / `:1290`) would also wrongly yield 34.
// This table takes the full 36 count because the assets script tree contains client/ and bots/ directories whose entry scripts
// also need annotation; the engine ground truth is 36.
//
// The table ground truth comes from the per-component tables in entry-script-spi-methods.md (method counts per component: baseapp 12 /
// cellapp 9 / loginapp 7 / dbmgr 4 / interfaces 5 / logger 4 / client/bots 3,
// duplicate names counted once across components, 36 distinct names in total). required=false means HasAttr-guarded
// 4 optional methods.

import * as vscode from 'vscode';
import { type PythonMethodDeclaration } from './backend/rpcCodeLens';
import { getLanguageFeatureConfig } from './languageProviders/shared';
import { getConfigDerivedScanRootState } from './configDerive';
import { maskPythonNonCode } from './pythonSourceMask';

/** SPI method entry (table ground truth: component set + required/optional + brief trigger timing) */
export interface EngineSpiMethod {
  /** Which components invoke this method in SPI mode (component names: baseapp/cellapp/loginapp/dbmgr/interfaces/logger/client/bots) */
  components: string[];
  /** false = an optional method guarded by PyObject_HasAttrString in the engine */
  required: boolean;
  /** Brief trigger timing (mirrors the title suffix, same as the KODE-CFG-012 method table Trigger column) */
  trigger: string;
}

/** Component script directory name → component role (engine directory layout: scripts/<dir>/kbemain.py) */
const COMPONENT_DIR_TO_ROLE: Record<string, string> = {
  base: 'baseapp',
  cell: 'cellapp',
  login: 'loginapp',
  db: 'dbmgr',
  logger: 'logger',
  interface: 'interfaces',
  interfaces: 'interfaces',
  bots: 'bots',
  client: 'client'
};

/**
 * Authoritative table of the engine's 36 SPI methods (KODE-CFG-012 evidence; method → component set + required + trigger).
 * Per-component tables: baseapp 12 / cellapp 9 / loginapp 7 / dbmgr 4 / interfaces 5 /
 * logger 4 / client-bots 3; distinct names total 36. 34 = the server six-component count (see the file-header
 * comments and the "Count verification" section of entry-script-spi-methods.md).
 */
export const ENGINE_SPI_METHODS: Record<string, EngineSpiMethod> = {
  // baseapp(12)
  onInit: { components: ['baseapp', 'cellapp', 'bots', 'client'], required: true, trigger: '首回调,0=启动 1=热载' },
  onBaseAppReady: { components: ['baseapp'], required: true, trigger: '组件就绪' },
  onReadyForLogin: { components: ['baseapp', 'cellapp'], required: false, trigger: '轮询 ≥0.9999 放行登录' },
  onGlobalData: { components: ['baseapp', 'cellapp'], required: true, trigger: '全局数据变更广播' },
  onGlobalDataDel: { components: ['baseapp', 'cellapp'], required: true, trigger: '全局数据删除广播' },
  onBaseAppData: { components: ['baseapp'], required: true, trigger: 'baseapp 数据广播' },
  onBaseAppDataDel: { components: ['baseapp'], required: true, trigger: 'baseapp 数据删除广播' },
  onCellAppDeath: { components: ['baseapp'], required: true, trigger: 'cellapp 死亡' },
  onLoseChargeCB: { components: ['baseapp'], required: true, trigger: '扣费回调' },
  onAutoLoadEntityCreate: { components: ['baseapp'], required: false, trigger: '实体自动加载' },
  onReadyForShutDown: { components: ['baseapp', 'dbmgr', 'logger'], required: false, trigger: '关停前询问' },
  onBaseAppShutDown: { components: ['baseapp'], required: true, trigger: '三段式关停 0/1/2' },
  // cellapp(9)
  onCellAppData: { components: ['cellapp'], required: true, trigger: 'cellapp 数据广播' },
  onCellAppDataDel: { components: ['cellapp'], required: true, trigger: 'cellapp 数据删除广播' },
  onSpaceData: { components: ['cellapp'], required: true, trigger: 'space 数据变更' },
  onSpaceGeometryLoaded: { components: ['cellapp'], required: true, trigger: 'space 几何加载' },
  onAllSpaceGeometryLoaded: { components: ['cellapp'], required: true, trigger: '全部 space 几何加载' },
  // loginapp(7)
  onLoginAppReady: { components: ['loginapp'], required: true, trigger: '登录组件就绪' },
  onRequestLogin: { components: ['loginapp'], required: true, trigger: '登录请求' },
  onLoseLogin: { components: ['loginapp'], required: true, trigger: '登录连接断开' },
  onRequestCreateAccount: { components: ['loginapp', 'interfaces'], required: true, trigger: '创建账号请求' },
  onCreateAccountCallbackFromDB: { components: ['loginapp'], required: true, trigger: 'DB 建号结果' },
  onLoginCallbackFromDB: { components: ['loginapp'], required: true, trigger: 'DB 登录查询结果' },
  onLoginAppShutDown: { components: ['loginapp'], required: true, trigger: '登录组件关停' },
  // dbmgr(4)
  onDBMgrReady: { components: ['dbmgr'], required: true, trigger: 'DB 组件就绪' },
  onSelectAccountDBInterface: { components: ['dbmgr'], required: true, trigger: '账号 DB 接口选择' },
  onDBMgrShutDown: { components: ['dbmgr'], required: true, trigger: 'DB 组件关停' },
  // interfaces(5)
  onInterfaceAppReady: { components: ['interfaces'], required: true, trigger: '接口组件就绪' },
  onRequestAccountLogin: { components: ['interfaces'], required: true, trigger: '账号登录请求' },
  onRequestCharge: { components: ['interfaces'], required: true, trigger: '计费请求' },
  onInterfaceAppShutDown: { components: ['interfaces'], required: true, trigger: '接口组件关停' },
  // logger(4)
  onLoggerAppReady: { components: ['logger'], required: true, trigger: '日志组件就绪' },
  onLoggerAppShutDown: { components: ['logger'], required: true, trigger: '日志组件关停' },
  onLogWrote: { components: ['logger'], required: false, trigger: '日志写入' },
  // client / bots(3)
  onFinish: { components: ['bots', 'client'], required: true, trigger: '组件收尾' },
  onTargetChanged: { components: ['client'], required: true, trigger: '客户端实体目标切换' }
};

/** Determine the component role from the file path (component script directory segment → role; script root first, heuristic otherwise) */
export function componentRoleForPath(filePath: string, scriptsRoot: string | null = null): string | null {
  if (!filePath) {
    return null;
  }
  const normalized = filePath.replace(/\\/g, '/');
  if (scriptsRoot) {
    const root = scriptsRoot.replace(/\\/g, '/').replace(/\/+$/, '');
    const relative = normalized.startsWith(root + '/') ? normalized.slice(root.length + 1) : null;
    if (relative === null) {
      // The file is outside the script root: not a component script, not shown (no fallback to the heuristic — when the root is known, the role
      // is decided solely by the first component directory segment under the root, avoiding /scripts/common/base/foo.py misjudgment)
      return null;
    }
    const firstSegment = relative.split('/')[0];
    return COMPONENT_DIR_TO_ROLE[firstSegment.toLowerCase()] ?? null;
  }
  // No-script-root heuristic: take the last known component directory segment — the deeper the path nesting, the more inward,
  // a hit on a known component directory name means the file belongs to that component's script tree
  const segments = normalized.split('/');
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const role = COMPONENT_DIR_TO_ROLE[segments[i].toLowerCase()];
    if (role) {
      return role;
    }
  }
  return null;
}

/**
 * Module-level (module-scope) function declarations: the SPI functions the engine calls via getEntryScript() are attributes of
 * the entry module — module-level defs, including defs inside module-level control flow (if/for/try) (still bound as
 * module attributes); whereas class methods / defs nested inside functions are not module attributes, even with the same name, so not SPI.
 * Hence the indentation stack distinguishes them: only take defs not inside any class/def body (column 0 or wrapped only
 * by module-level control flow), unlike RPC recognition (any indentation), this does not reuse
 * rpcCodeLens.findPythonMethodDeclarations.
 */
export function findModuleLevelMethodDeclarations(text: string): PythonMethodDeclaration[] {
  const declarations: PythonMethodDeclaration[] = [];
  // Mask strings/comments first (preserving spaces and newlines): the `def onInit` form inside multiline strings no longer
  // misrecognizes, and lower-indented lines inside strings no longer disturb the indentation stack (code-review P1 fix)
  const lines = maskPythonNonCode(text).split(/\r?\n/);
  // Indentation stack: records the indentation of still-open (class/def) bodies; control flow (if/for/try) does not push,
  // so defs inside it still count as module-level; defs inside a class/def are popped off due to a lower-indentation ancestor
  const blockIndents: number[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const trimmed = line.trim();
    // Blank lines and comments do not participate in scope: Python ignores comment indentation (a column-0 comment must not pop
    // the open class/def body), likewise blank lines
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    const indent = countIndent(line);
    // Narrowing: the current line's indentation ≤ the top body indentation → that body has ended
    while (blockIndents.length > 0 && blockIndents[blockIndents.length - 1] >= indent) {
      blockIndents.pop();
    }
    const match = MODULE_LEVEL_DECLARATION_PATTERN.exec(trimmed);
    if (match) {
      const methodName = match[1];
      // Module-level = not inside any class/def body: all open bodies have indentation ≥ this line's indentation
      // (no shallower ancestor); a class/def ancestor (indentation < this line) means not module-level
      if (blockIndents.every(bodyIndent => bodyIndent >= indent)) {
        declarations.push({ line: index, character: line.indexOf(methodName), methodName });
      }
    }
    // The line is a class/def declaration → open a body (body content indented > this line)
    if (/^(?:class\b|(?:async\s+)?def\b)/.test(trimmed)) {
      blockIndents.push(indent);
    }
  }
  return declarations;
}

/**
 * Leading indentation width: a space counts as 1 column, a Tab expands to **the next 8-column boundary** (Python semantics:
 * `" \t"` = 8 columns, not 9); mixed indentation can still be compared stably.
 */
function countIndent(line: string): number {
  let width = 0;
  for (const ch of line) {
    if (ch === ' ') {
      width += 1;
    } else if (ch === '\t') {
      width = (Math.floor(width / 8) + 1) * 8;
    } else {
      break;
    }
  }
  return width;
}

/**
 * Module-level def declaration (no leading whitespace, judged by findModuleLevelMethodDeclarations on
 * indentation): `def name(` / `async def name(`
 */
export const MODULE_LEVEL_DECLARATION_PATTERN = /^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/;

/** Mirror title: `Engine SPI · <method> · <trigger timing>`, with " · optional" appended when an optional method triggers */
export function engineSpiCodeLensTitle(methodName: string): string {
  const entry = ENGINE_SPI_METHODS[methodName];
  if (!entry) {
    return `引擎 SPI · ${methodName}`;
  }
  const optional = entry.required ? '' : ' · 可选';
  return `引擎 SPI · ${methodName} · ${entry.trigger}${optional}`;
}

/** Hit spec (declaration line + method name; the component role is already fixed) */
export interface EngineSpiLensSpec {
  declaration: PythonMethodDeclaration;
  methodName: string;
  required: boolean;
  title: string;
}

/**
 * For all method declarations in a file, filter SPI hits by the given component role.
 * Pure function: methods whose component role is not in the table are never shown; ordinary function names (outside the table) are not shown.
 */
export function buildEngineSpiCodeLenses(
  declarations: PythonMethodDeclaration[],
  componentRole: string | null
): EngineSpiLensSpec[] {
  if (!componentRole) {
    return [];
  }
  const specs: EngineSpiLensSpec[] = [];
  for (const declaration of declarations) {
    const entry = ENGINE_SPI_METHODS[declaration.methodName];
    if (!entry || !entry.components.includes(componentRole)) {
      continue;
    }
    specs.push({
      declaration,
      methodName: declaration.methodName,
      required: entry.required,
      title: engineSpiCodeLensTitle(declaration.methodName)
    });
  }
  return specs;
}

/**
 * Engine SPI CodeLens provider (same face as RPC/property mirrors; independent switch
 * kbengine.codeLens.engineSpi, on by default). Recognition: the file's component role (script root first,
 * derived from the config entryScripts) + method-name matching against the SPI table; empty when the switch is off.
 */
export class EngineSpiCodeLensProvider implements vscode.CodeLensProvider {
  private readonly onDidChangeCodeLensesEmitter = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.onDidChangeCodeLensesEmitter.event;

  /** Switch changes take effect immediately when the extension config listener fires */
  fireConfigurationChanged(): void {
    this.onDidChangeCodeLensesEmitter.fire();
  }

  dispose(): void {
    this.onDidChangeCodeLensesEmitter.dispose();
  }

  provideCodeLenses(document: vscode.TextDocument, token?: vscode.CancellationToken): vscode.CodeLens[] {
    if (token?.isCancellationRequested || document.isClosed) {
      return [];
    }
    if (!getLanguageFeatureConfig().codeLensEngineSpi) {
      return [];
    }
    const scriptsRoot = this.resolveScriptsRoot(document);
    const role = componentRoleForPath(document.fileName, scriptsRoot);
    if (!role) {
      return [];
    }
    // SPI function = entry-module attribute (module-level def); class methods / nested functions with the same name are not shown
    const declarations = findModuleLevelMethodDeclarations(document.getText());
    return buildEngineSpiCodeLenses(declarations, role).map(spec => {
      const range = new vscode.Range(
        new vscode.Position(spec.declaration.line, spec.declaration.character),
        new vscode.Position(
          spec.declaration.line,
          spec.declaration.character + spec.declaration.methodName.length
        )
      );
      return new vscode.CodeLens(range, {
        // Annotation mirror: marks the SPI identity and trigger timing; clicking only pops info (engine-side call sites do not belong to this
        // repo, no source to jump to), a command must be provided for it to render as a clickable mirror
        title: spec.title,
        command: 'kbengine.python.showEngineSpi',
        arguments: [document.uri, spec.declaration.line, spec.methodName, spec.title]
      });
    });
  }

  /**
  * Script root: prefer the shared entry-script path of the config-derived entryScripts (kbengine.py)
  * parent directory (= assets/scripts, a CFG-006 fact); returns null when the derivation is not ready, falling back to the heuristic.
  */
  private resolveScriptsRoot(_document: vscode.TextDocument): string | null {
    try {
      // Read-only derived cache (does not trigger refresh): the shared entry script of entryScripts
      // The parent directory of kbengine.py is assets/scripts (a CFG-006 fact)
      const state = getConfigDerivedScanRootState();
      const entry = state?.entryScripts?.find(item => item.path);
      if (entry?.path) {
        const parent = entry.path.replace(/\\/g, '/').split('/').slice(0, -1).join('/');
        return parent || null;
      }
    } catch {
      // configDerive not wired up / abnormal: fall back to the heuristic, no error
    }
    return null;
  }
}
