// fake-vscode 值类型层(docs/redesign.md 阶段 3):与 vscode 真实语义对齐的
// 类/枚举/工厂。状态化的 workspace/window/commands/languages/panel 分层见
// 同目录各模块;tests/helpers/vscodeStub.ts 是它们的兼容 re-export 薄壳。

export class RelativePattern {
  constructor(public readonly base: string | Uri, public readonly pattern: string) {}
}

export class Position {
  constructor(public readonly line: number, public readonly character: number) {}
}

export class Range {
  public readonly start: Position;
  public readonly end: Position;

  // 真实 API 双构造:(start, end) 与 (startLine, startChar, endLine, endChar)
  // ——src 多处用四参数字形式(如 generatedSourceLenses/defCallChainProvider),
  // 替身只认双 Position 会让这些路径在测试里拿到数字当 start(静默错形状)。
  constructor(startOrLine: Position | number, endOrPosition: Position | number, endLine?: number, endChar?: number) {
    if (typeof startOrLine === 'number') {
      this.start = new Position(startOrLine, endOrPosition as number);
      this.end = new Position(endLine ?? startOrLine, endChar ?? (endOrPosition as number));
    } else {
      this.start = startOrLine;
      this.end = endOrPosition as Position;
    }
  }
}

export class CodeLens {
  constructor(public readonly range: Range, public readonly command?: unknown) {}
}

// inlay hints 替身(批154 类型 inlay 用):只保留构造面,断言读字段即可
export class InlayHint {
  constructor(
    public readonly position: Position,
    public readonly label: unknown,
    public readonly kind?: unknown
  ) {}
}

// inlay label part 替身(C-22 def 属性只读视图用):真实 API 字段名是 value
export class InlayHintLabelPart {
  value: string;
  tooltip?: unknown;
  constructor(value: string) {
    this.value = value;
  }
}

export enum InlayHintKind {
  Type = 1,
  Parameter = 2
}

// IDE-HOT-100 文件树角标:与真实 vscode.ThemeColor 同形(构造即记 id),
// 真机 FileDecoration.color 接受 ThemeColor,测试断言 color.id 即可。
export class ThemeColor {
  constructor(public readonly id: string) {}
}

// 文件树角标替身:真实 vscode.FileDecoration 的构造面与字段面(badge/
// tooltip/color/propagate),测试断言字段,不读真实颜色渲染。
export class FileDecoration {
  badge?: string;
  tooltip?: string;
  color?: ThemeColor;
  propagate?: boolean;

  constructor(badge?: string, tooltip?: string, color?: ThemeColor) {
    if (badge !== undefined) {
      this.badge = badge;
    }
    if (tooltip !== undefined) {
      this.tooltip = tooltip;
    }
    if (color !== undefined) {
      this.color = color;
    }
  }
}

const URI_SCHEME_PATTERN = /^([A-Za-z][A-Za-z0-9+.-]*):\/?\/?/;

// 语义 token 装配面(RUST-144 批 4):与真实 API 同形的最小占位——
// data 只读传递,legend 记录构造入参供注册断言。
export class SemanticTokens {
  constructor(public readonly data: Uint32Array) {}
}

export class SemanticTokensLegend {
  constructor(
    public readonly tokenTypes: string[],
    public readonly tokenModifiers: string[]
  ) {}
}

export class Uri {
  readonly scheme: string;
  readonly path: string;
  /** AUD-055:schema 根身份编在 query;真机 vscode.Uri 恒有 query 字段,补最小面 */
  readonly query: string;

  static file(fsPath: string): Uri {
    return new Uri(fsPath, 'file', '');
  }

  static parse(value: string): Uri {
    // 带自定义 scheme 的虚拟 URI(如 kbengine-db-schema:/Hero.schema):
    // scheme 单独记账,剩余部分作为 fsPath/path 供文档定位使用;
    // query(若有)与 path 分开记账,避免把 ?root=… 吃进 path。
    // file:// 前缀(toString 的 file 面输出)剥离后按 file 面处理。
    if (value.startsWith('file://')) {
      return Uri.splitQuery(value.slice('file://'.length), 'file');
    }
    const match = URI_SCHEME_PATTERN.exec(value);
    if (match && match[1] !== 'file') {
      return Uri.splitQuery(value.slice(match[0].length), match[1]);
    }
    return Uri.splitQuery(value, 'file');
  }

  static joinPath(base: Uri, ...segments: string[]): Uri {
    const baseDir = base.fsPath.replace(/\/+$/, '');
    return new Uri([baseDir, ...segments].join('/'), base.scheme, base.query);
  }

  /** 真机 vscode.Uri.from 最小面:IDE-GIT-006 虚拟文档 URI(scheme+path+query)。 */
  static from(components: { scheme: string; authority?: string; path?: string; query?: string; fragment?: string }): Uri {
    return new Uri(components.path ?? '', components.scheme, components.query ?? '');
  }

  private static splitQuery(rest: string, scheme: string): Uri {
    const qIndex = rest.indexOf('?');
    if (qIndex >= 0) {
      return new Uri(rest.slice(0, qIndex), scheme, rest.slice(qIndex + 1));
    }
    return new Uri(rest, scheme, '');
  }

  private constructor(public readonly fsPath: string, scheme: string, query: string) {
    this.scheme = scheme;
    this.path = fsPath;
    this.query = query;
  }

  toString(): string {
    const query = this.query ? `?${this.query}` : '';
    // 真机 vscode.Uri.toString() 恒含 scheme;file 面补 file:// 前缀,
    // 否则 Windows 纯路径 `C:\…` 会被 normalizeDocumentKey 当成 scheme 'C:'。
    return this.scheme === 'file'
      ? `file://${this.fsPath}${query}`
      : `${this.scheme}:${this.fsPath}${query}`;
  }
}

// 真实 vscode.CancellationToken/Source 的最小面(extension 探针
// probeHover/probe*GatedCancel 用):cancel() 翻转旗标并通知订阅者,
// dispose 只断订阅不再翻旗。
export class CancellationToken {
  isCancellationRequested = false;
  private listeners: Array<() => void> = [];

  onCancellationRequested(listener: () => void): { dispose(): void } {
    this.listeners.push(listener);
    return {
      dispose: (): void => {
        this.listeners = this.listeners.filter(candidate => candidate !== listener);
      }
    };
  }

  cancel(): void {
    if (this.isCancellationRequested) {
      return;
    }
    this.isCancellationRequested = true;
    for (const listener of [...this.listeners]) {
      listener();
    }
  }

  /** 仅供 Source.dispose 断订阅用(旗标保持,不复活) */
  removeAllListeners(): void {
    this.listeners = [];
  }
}

export class CancellationTokenSource {
  readonly token = new CancellationToken();

  cancel(): void {
    this.token.cancel();
  }

  dispose(): void {
    this.token.removeAllListeners();
  }
}

// monitoringCollector 在实例字段初始化 EventEmitter(模块求值不触发,
// new 实例时才需要)。这里提供最小事件语义。
export class EventEmitter<T> {
  private listeners: Array<(value: T) => void> = [];

  readonly event = (listener: (value: T) => void): { dispose: () => void } => {
    this.listeners.push(listener);
    return {
      dispose: () => {
        this.listeners = this.listeners.filter(candidate => candidate !== listener);
      }
    };
  };

  fire(value: T): void {
    for (const listener of [...this.listeners]) {
      listener(value);
    }
  }

  dispose(): void {
    this.listeners = [];
  }
}

// 仅作构造参数占位;extension 装配测试用 { subscriptions: [], extensionUri }。
export interface ExtensionContext {
  subscriptions: Array<{ dispose(): void }>;
  [key: string]: unknown;
}

export interface Command {
  command: string;
  title: string;
  arguments?: unknown[];
}

// explorerProviders 的树项子类 extends TreeItem,模块求值即需要此基类。
export enum TreeItemCollapsibleState {
  None = 0,
  Collapsed = 1,
  Expanded = 2
}

// logWebView/monitoringWebView 的 show() 以 vscode.ViewColumn.Two 创建面板。
export enum ViewColumn {
  Active = 1,
  Beside = 2,
  One = 3,
  Two = 4
}

// DBG-007 attachWithDeadline 的取消面走 withProgress 通知位;真值对齐。
export enum ProgressLocation {
  SourceControl = 1,
  Window = 10,
  Notification = 15
}

// extension.ts 的状态栏经 vscode.window.createStatusBarItem(Alignment, priority)。
export enum StatusBarAlignment {
  Left = 1,
  Right = 2
}

// quickActions 的 show() 用分隔线分组展示不同后端;真值与 vscode 对齐。
export enum QuickPickItemKind {
  Separator = -1,
  Default = 0
}

// pythonExtraPaths 的同步写 python.analysis.extraPaths 用
// updateWorkspaceConfiguration(WorkspaceFolder 级);真值与 vscode 对齐。
export enum ConfigurationTarget {
  Global = 1,
  Workspace = 2,
  WorkspaceFolder = 3
}

// ---- IDE-TSK-002 构建任务面(vscode 真实构造签名/真值对齐) ----

export enum TaskScope {
  Global = 1,
  Workspace = 2
}

// 构造参数即断言面(provideTasks 测试读 process/args/options)。
export class ProcessExecution {
  constructor(
    public process: string,
    public args: string[] = [],
    public options?: { cwd?: string; env?: Record<string, string> }
  ) {}
}

export class Task {
  constructor(
    public definition: { type: string; [key: string]: unknown },
    public scope: TaskScope,
    public name: string,
    public source: string,
    public execution?: unknown,
    public problemMatchers?: string[]
  ) {}
}

// tasks 命名空间面:registerTaskProvider 登记/回收(extension 激活链用;
// 断言读 taskProviders 尾条)。
export const tasks = {
  taskProviders: [] as Array<{ type: string; provider: unknown }>,
  registerTaskProvider(
    type: string,
    provider: unknown
  ): { dispose(): void } {
    const entry = { type, provider };
    this.taskProviders.push(entry);
    return {
      dispose: (): void => {
        const index = this.taskProviders.indexOf(entry);
        if (index >= 0) {
          this.taskProviders.splice(index, 1);
        }
      }
    };
  }
};

// ---- IDE-TSK-005 测试面板面(vscode Testing API 最小替身,基准 API
// 1.59+ + appendOutput 1.61;断言读 profiles/createdRuns/条目记录) ----

export enum TestRunProfileKind {
  Run = 1,
  Debug = 2,
  Coverage = 3
}

export class TestMessage {
  location?: unknown;
  constructor(public message: string) {}
}

export class TestItemCollection {
  private entries = new Map<string, TestItem>();
  add(item: TestItem): void {
    this.entries.set(item.id, item);
  }
  get(id: string): TestItem | undefined {
    return this.entries.get(id);
  }
  replace(items: TestItem[]): void {
    this.entries = new Map(items.map(item => [item.id, item]));
  }
  forEach(callback: (item: TestItem, id: string) => void): void {
    for (const [id, item] of this.entries) {
      callback(item, id);
    }
  }
  get size(): number {
    return this.entries.size;
  }
}

export class TestItem {
  range?: Range;
  readonly children = new TestItemCollection();
  constructor(
    public readonly id: string,
    public label: string,
    public readonly uri?: Uri
  ) {}
}

export class TestRun {
  readonly passedItems: TestItem[] = [];
  readonly failedItems: Array<{ item: TestItem; message?: TestMessage }> = [];
  readonly skippedItems: TestItem[] = [];
  readonly outputChunks: Array<{ output: string; item?: TestItem }> = [];
  ended = false;
  passed(item: TestItem): void {
    this.passedItems.push(item);
  }
  failed(item: TestItem, message?: TestMessage): void {
    this.failedItems.push({ item, message });
  }
  skipped(item: TestItem): void {
    this.skippedItems.push(item);
  }
  appendOutput(output: string, _location?: unknown, item?: TestItem): void {
    this.outputChunks.push({ output, item });
  }
  end(): void {
    this.ended = true;
  }
}

export class TestController {
  readonly items = new TestItemCollection();
  readonly profiles: Array<{
    label: string;
    kind: TestRunProfileKind;
    runHandler: (request: unknown, token: unknown) => unknown;
    isDefault: boolean;
  }> = [];
  readonly createdRuns: TestRun[] = [];
  constructor(
    public readonly id: string,
    public readonly label: string
  ) {}
  createTestItem(id: string, label: string, uri?: Uri): TestItem {
    return new TestItem(id, label, uri);
  }
  // 真实 vscode API 形:createRunProfile(label, kind, handler, isDefault)
  createRunProfile(
    label: string,
    kind: TestRunProfileKind,
    runHandler: (request: unknown, token: unknown) => unknown,
    isDefault = false
  ): { dispose(): void } {
    this.profiles.push({ label, kind, runHandler, isDefault });
    return { dispose: () => undefined };
  }
  createTestRun(_request: unknown): TestRun {
    const run = new TestRun();
    this.createdRuns.push(run);
    return run;
  }
  dispose(): void {
    this.items.replace([]);
  }
}

// tests 命名空间面:createTestController 登记(extension 激活链用;
// 断言读 controllers)。reset 供装配测试 beforeEach 清场。
export const tests = {
  controllers: [] as TestController[],
  createTestController(id: string, label: string): TestController {
    const controller = new TestController(id, label);
    this.controllers.push(controller);
    return controller;
  },
  reset(): void {
    this.controllers = [];
  }
};

// debugConfig 的 attachToComponent 经 vscode.debug.startDebugging 启动
// 调试会话;对象成员可变,测试按用例 monkey-patch startDebugging。
// 会话生命周期事件(DBG-005 注册表接线):订阅入账,fireDebugSessionEvent
// 按注册顺序回放(真实 vscode 为 Event,替身以数组同形)。file 内隔离
// (vitest 每文件独立模块实例),无需跨文件 reset。
// stopDebugging(DBG-007 截止闸,@types 1.50 面无 stopSession):默认零
// 动作,测试按用例 monkey-patch 记录。
const debugSessionStartListeners: Array<(session: unknown) => void> = [];
const debugSessionTerminateListeners: Array<(session: unknown) => void> = [];

const subscribeSessionEvent = (
  listeners: Array<(session: unknown) => void>,
  listener: (session: unknown) => void
): { dispose(): void } => {
  listeners.push(listener);
  return {
    dispose: () => {
      const index = listeners.indexOf(listener);
      if (index >= 0) {
        listeners.splice(index, 1);
      }
    }
  };
};

/** 测试回放面:按 kind 通知起/止订阅者(session 为最小面 {name, configuration}) */
export function fireDebugSessionEvent(kind: 'start' | 'terminate', session: unknown): void {
  const listeners =
    kind === 'start' ? debugSessionStartListeners : debugSessionTerminateListeners;
  for (const listener of [...listeners]) {
    listener(session);
  }
}

export const debug = {
  startDebugging: async (_folder: unknown, _config: unknown): Promise<boolean> => false,
  stopDebugging: async (_session?: unknown): Promise<void> => undefined,
  onDidStartDebugSession: (listener: (session: unknown) => void): { dispose(): void } =>
    subscribeSessionEvent(debugSessionStartListeners, listener),
  onDidTerminateDebugSession: (listener: (session: unknown) => void): { dispose(): void } =>
    subscribeSessionEvent(debugSessionTerminateListeners, listener),
  // KODE-CFG-006:断点预填经 addBreakpoints;默认零动作,测试按用例 monkey-patch
  // 记录。SourceBreakpoint 最小面(仅 location,测试断言 uri+行)。
  addBreakpoints: (_breakpoints: readonly unknown[]): void => undefined,
  removeBreakpoints: (_breakpoints: readonly unknown[]): void => undefined
};

export class ThemeIcon {
  static readonly File = new ThemeIcon('file');
  static readonly Folder = new ThemeIcon('folder');
  // KB-GC-001:真实 vscode.ThemeIcon 支持第二参 ThemeColor(树项红色标记),
  // 替身同形记 color,测试断言 color.id。
  constructor(public readonly id: string, public readonly color?: ThemeColor) {}
}

export class TreeItem {
  label?: string;
  description?: string | boolean;
  iconPath?: ThemeIcon | { light?: Uri; dark?: Uri };
  command?: Command;
  contextValue?: string;
  tooltip?: string;

  constructor(label?: string, public collapsibleState?: TreeItemCollapsibleState) {
    this.label = label;
  }
}

// ---- languageProviders 测试所需(vscode 真实枚举值对齐) ----

export enum CompletionItemKind {
  Method = 1,
  Function = 2,
  Class = 6,
  Property = 9,
  Enum = 12,
  Constant = 20
}

// IDE-NAV-005:def Outline 用(children 初始空数组,供段容器挂子符号)
export class DocumentSymbol {
  children: DocumentSymbol[] = [];
  constructor(
    public name: string,
    public detail: string,
    public kind: SymbolKind,
    public range: Range,
    public selectionRange: Range
  ) {}
}

// IDE-NAV-006:工作区符号(Ctrl+T)用(4 参构造与真实 vscode 对齐)
export class SymbolInformation {
  constructor(
    public name: string,
    public kind: SymbolKind,
    public containerName: string,
    public location: unknown
  ) {}
}

export interface CompletionItemLabel {
  label: string;
  description?: string;
  detail?: string;
}

// RUST-135:snippet 插入文本(真实 vscode API 同形:构造 value,.value 读回)
export class SnippetString {
  constructor(public value: string) {}
}

export class CompletionItem {
  detail?: string;
  documentation?: string | MarkdownString;
  // RUST-135:排序/过滤/插入面(真实 vscode API 同形;缺省不设)
  sortText?: string;
  filterText?: string;
  insertText?: string | SnippetString;
  // 真实 vscode API 第二参兼收 string | CompletionItemLabel(批形升级单:
  // 内建属性补全 label 右列灰字类型传对象形态)
  constructor(public label: string | CompletionItemLabel, public kind?: CompletionItemKind) {}
}

// IDE-NAV-016:冷补全可刷新状态(vscode 真实语义——isIncomplete=true 时
// 编辑器继续输入会重查同前缀;items 为构造面,断言读字段即可)
export class CompletionList {
  constructor(
    public readonly items: CompletionItem[],
    public readonly isIncomplete = false
  ) {}
}

export class MarkdownString {
  constructor(initialValue = '') {
    this.value = initialValue;
  }

  value = '';
  appendMarkdown(value: string): void {
    this.value += value;
  }
  appendText(value: string): void {
    this.value += value.replace(/[\\`*_{}\[\]()#+.!<>|]/g, '\\$&');
  }
  appendCodeblock(code: string, lang = ''): void {
    this.value += `\n\`\`\`${lang}\n${code}\n\`\`\`\n`;
  }
}

export class ParameterInformation {
  constructor(public label: string) {}
}

export class SignatureInformation {
  label: string;
  parameters: ParameterInformation[] = [];

  constructor(label: string) {
    this.label = label;
  }

  pushParameter(label: string): this {
    this.parameters.push(new ParameterInformation(label));
    return this;
  }
}

export class SignatureHelp {
  signatures: SignatureInformation[] = [];
  activeSignature = 0;
  activeParameter = 0;
}

export class Hover {
  constructor(public contents: MarkdownString | MarkdownString[]) {}
}

// call hierarchy 三件套(真实 vscode 构造签名对齐);IDE-NAV-005 起 def
// Outline 复用同一枚举(取值与真实 vscode.SymbolKind 对齐)
export enum SymbolKind {
  Class = 5,
  Method = 6,
  Field = 8,
  Struct = 23
}

export class CallHierarchyItem {
  constructor(
    public kind: SymbolKind,
    public name: string,
    public detail: string,
    public uri: Uri,
    public range: Range,
    public selectionRange: Range
  ) {}
}

export class CallHierarchyIncomingCall {
  constructor(public item: CallHierarchyItem, public fromRanges: Range[]) {}
}

export class CallHierarchyOutgoingCall {
  constructor(public item: CallHierarchyItem, public toRanges: Range[]) {}
}

// vscode.Location 第二参接受 Range|Position;传 Position 时真实 vscode
// 包装为 start=end 的 Range,stub 对齐该语义(languageProviders 全部传 Position)。
export class Location {
  constructor(public uri: Uri, rangeOrPosition: Range | Position) {
    this.range = rangeOrPosition instanceof Position
      ? new Range(rangeOrPosition, rangeOrPosition)
      : rangeOrPosition;
  }

  range: Range;
}

// KODE-CFG-006:SourceBreakpoint 最小面——真实构造取 Location + 可选 enabled,
// 断点预填测试只断言 location(uri + 行)。
export class SourceBreakpoint {
  constructor(
    public readonly location: Location,
    public readonly enabled: boolean = true
  ) {}
}

export enum DiagnosticSeverity {
  Error = 0,
  Warning = 1,
  Information = 2,
  Hint = 3
}

export class Diagnostic {
  source?: string;
  code?: string | number;
  relatedInformation?: DiagnosticRelatedInformation[];
  constructor(
    public range: Range,
    public message: string,
    public severity: DiagnosticSeverity
  ) {}
}

// C-19 双向定位 relatedInformation 面值类型(mergeRustDefFindings 构造,
// 此前替身缺失导致该分支在测试面不可构造)。
export class DiagnosticRelatedInformation {
  constructor(
    public location: Location,
    public message: string
  ) {}
}

// IDE-LIV-007 openExceptionSource 的编辑器跳转面(替身此前缺失该枚举与
// Selection,解析命中分支在测试面不可达)。
export enum TextEditorRevealType {
  Default = 0,
  InCenter = 1,
  InCenterIfOutsideViewport = 2,
  AtTop = 3
}

export class Selection extends Range {
  constructor(public anchor: Position, public active: Position) {
    super(anchor, active);
  }
}

// IDE-NAV-013:Code Action 面值类型(kind 分级与动作壳;context/provider
// 为纯类型面由 @types/vscode 提供,替身只补运行时值)
export class CodeActionKind {
  static readonly QuickFix = new CodeActionKind('quickfix');
  static readonly Refactor = new CodeActionKind('refactor');
  static readonly Source = new CodeActionKind('source');
  constructor(public readonly value: string) {}
  append(parts: string): CodeActionKind {
    return new CodeActionKind(`${this.value}.${parts}`);
  }
}

export class CodeAction {
  diagnostics?: Diagnostic[];
  edit?: WorkspaceEdit;
  command?: unknown;
  isPreferred?: boolean;
  constructor(
    public title: string,
    public kind?: CodeActionKind
  ) {}
}

// 仅支持 validateDocument 使用的 set/delete 面。
export class DiagnosticCollection {
  // 真机 vscode 诊断集合按 URI 成分等价(set/delete/get 跨重建 Uri 实例
  // 同键);替身以 toString 键控对齐(构建方 Uri.file/joinPath/parse 重建
  // 实例后仍可取回)。
  private entries = new Map<string, Diagnostic[]>();

  set(uri: Uri, diagnostics: Diagnostic[]): void {
    this.entries.set(uri.toString(), diagnostics);
  }

  delete(uri: Uri): void {
    this.entries.delete(uri.toString());
  }

  get(uri: Uri): Diagnostic[] {
    return this.entries.get(uri.toString()) ?? [];
  }

  // 真实 vscode.DiagnosticCollection API 面:清空所有文件的诊断
  clear(): void {
    this.entries.clear();
  }

  dispose(): void {
    this.entries.clear();
  }
}

// rename provider 所需的 TextEdit/WorkspaceEdit(vscode 真实 API 面:
// set/get/has/delete/entries/insert/replace;provider 只消费 set 与构造,
// 其余供测试断言)。entries() 对齐真实(已废弃但仍存在)的同名方法。
export class TextEdit {
  constructor(public readonly range: Range, public readonly newText: string) {}

  static replace(range: Range, newText: string): TextEdit {
    return new TextEdit(range, newText);
  }

  static insert(position: Position, newText: string): TextEdit {
    return new TextEdit(new Range(position, position), newText);
  }
}

export class WorkspaceEdit {
  private readonly entriesMap = new Map<Uri, TextEdit[]>();

  set(uri: Uri, edits: TextEdit[]): void {
    this.entriesMap.set(uri, edits);
  }

  get(uri: Uri): TextEdit[] {
    return this.entriesMap.get(uri) ?? [];
  }

  delete(uri: Uri): void {
    this.entriesMap.delete(uri);
  }

  has(uri: Uri): boolean {
    return this.entriesMap.has(uri);
  }

  get size(): number {
    return this.entriesMap.size;
  }

  insert(uri: Uri, position: Position, newText: string): void {
    this.set(uri, [...this.get(uri), TextEdit.insert(position, newText)]);
  }

  replace(uri: Uri, range: Range, newText: string): void {
    this.set(uri, [...this.get(uri), TextEdit.replace(range, newText)]);
  }

  entries(): Array<[Uri, TextEdit[]]> {
    return [...this.entriesMap.entries()];
  }
}

// 测试用 TextDocument 工厂:按 \n 分行的最小实现,覆盖 languageProviders
// 用到的 getText/positionAt/offsetAt/lineAt/getWordRangeAtPosition 面。
export interface MinimalTextDocument {
  uri: Uri;
  fileName: string;
  languageId: string;
  /** 文档版本(真 TextDocument 同名面);缺省 undefined=版本不可知替身(documentStore 按每次都可能变处理) */
  version: number | undefined;
  /**
   * 是否含未保存修改(真 TextDocument 同名面)。缺省 false = 干净缓冲;
   * onDocumentClosed 按此分流(干净=盘一致保留索引,脏=撤下按盘重载)。
   * undefined 不是 false:缺字段会把「干净关闭」误判成脏关闭(选择性 flaky 根因)。
   */
  isDirty: boolean;
  getText(range?: Range): string;
  positionAt(offset: number): Position;
  offsetAt(position: Position): number;
  lineAt(line: number): { text: string };
  getWordRangeAtPosition(position: Position, rangeRegex?: RegExp): Range | undefined;
}

export function makeTextDocument(
  text: string,
  options?: { fileName?: string; languageId?: string; uri?: Uri; version?: number; isDirty?: boolean }
): MinimalTextDocument {
  const fileName = options?.fileName ?? '/tmp/Anonymous.def';
  const languageId = options?.languageId ?? 'kbengine-def';
  const uri = options?.uri ?? Uri.file(fileName);
  let currentText = text;
  let currentVersion = options?.version;
  let lineStarts = computeLineStarts(currentText);

  const offsetAt = (position: Position): number => {
    const base = lineStarts[Math.min(position.line, lineStarts.length - 1)] ?? 0;
    return base + position.character;
  };

  const doc = {
    uri,
    fileName,
    languageId,
    /** 未保存修改标记(真 TextDocument 同名面);测试可直接覆写 */
    isDirty: options?.isDirty ?? false,
    get version(): number | undefined {
      return currentVersion;
    },
    set version(next: number | undefined) {
      currentVersion = next;
    },
    getText(range?: Range): string {
      if (!range) {
        return currentText;
      }
      return currentText.slice(offsetAt(range.start), offsetAt(range.end));
    },
    positionAt(offset: number): Position {
      let line = 0;
      while (line + 1 < lineStarts.length && lineStarts[line + 1] <= offset) {
        line += 1;
      }
      return new Position(line, offset - lineStarts[line]);
    },
    offsetAt,
    lineAt(line: number): { text: string } {
      return { text: (currentText.split('\n')[line] ?? '') };
    },
    getWordRangeAtPosition(position: Position, rangeRegex: RegExp = /\w+/): Range | undefined {
      const lineText = currentText.split('\n')[position.line] ?? '';
      const wordRegex = new RegExp(
        rangeRegex.source,
        rangeRegex.flags.includes('g') ? rangeRegex.flags : `${rangeRegex.flags}g`
      );
      let match: RegExpExecArray | null;
      while ((match = wordRegex.exec(lineText)) !== null) {
        if (position.character >= match.index && position.character <= match.index + match[0].length) {
          return new Range(
            new Position(position.line, match.index),
            new Position(position.line, match.index + match[0].length)
          );
        }
        if (match[0].length === 0) {
          break;
        }
      }
      return undefined;
    },
    // AUD-030:applyEdit 变更缓冲文本;版本为数字时前进(供版本守卫观测)
    setText(next: string): void {
      currentText = next;
      lineStarts = computeLineStarts(next);
      if (typeof currentVersion === 'number') {
        currentVersion += 1;
      }
    }
  };
  return doc;
}

const computeLineStarts = (text: string): number[] => {
  const lineStarts: number[] = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\n') {
      lineStarts.push(i + 1);
    }
  }
  return lineStarts;
};
