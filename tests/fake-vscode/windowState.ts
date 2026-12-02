// fake-vscode 窗口状态层(docs/redesign.md 阶段 3):window 对象的状态化
// 实现——消息三通道入账、输出通道/状态栏/树视图登记、WebviewPanel 工厂
// 默认走 panelRegistry。tests/helpers/vscodeStub.ts re-export 本模块的
// `window`,既有用例对它的 monkey-patch 语义不变(共享同一可变对象)。

import { StatusBarAlignment } from './core';
import { panelRegistry, type FakeWebviewPanel } from './panelRegistry';

/** showInformationMessage / showWarningMessage / showErrorMessage 的入账 */
export const messages = {
  info: [] as string[],
  warning: [] as string[],
  error: [] as string[]
};

const showTextDocumentCalls: Array<{ document: unknown; options?: unknown }> = [];

/** vscode.env.clipboard accounting (INFER-VERSION-GATE-001 "copy download
 * URL" button): writeText records each value, readText returns the latest. */
export const clipboardWrites: string[] = [];

/** vscode.env 替身(可变字段,测试可注入 remote 窗口语境;reset 还原本地窗) */
export const envState: {
  remoteName?: string;
  appName: string;
  language?: string;
  clipboard: {
    writeText(value: string): Promise<void>;
    readText(): Promise<string>;
  };
} = {
  remoteName: undefined,
  appName: 'Visual Studio Code',
  // zh 默认:与 reset() 对齐,本仓库 webview 面板文案以 zh 为基线
  language: 'zh-cn',
  clipboard: {
    writeText: async (value: string): Promise<void> => {
      clipboardWrites.push(value);
    },
    readText: async (): Promise<string> => clipboardWrites.at(-1) ?? ''
  }
};

/** 经 vscodeStub 以 vscode.env 名义暴露(与 envState 同引用) */
export const env = envState;

/** createOutputChannel 的入账:每个通道记录 name 与追加的行 */
export interface RecordedOutputChannel {
  name: string;
  lines: string[];
  disposed: boolean;
}

/** 已建通道登记(断言默认构造走真工厂的用例读尾部条目) */
export const channels: RecordedOutputChannel[] = [];

/**
 * createTextEditorDecorationType 的入账(KODE-SYN-005 领域标记装饰层)。
 * 真 API 只保证「样式被记住 + dispose 可拆」,本替身照此最小建模,不给装饰
 * 结果语义(标记位语义在纯核层 tests/kbengineDomainMarkers.test.ts 断言)。
 */
export interface RecordedDecorationType {
  key: string;
  options: Record<string, unknown>;
  disposed: boolean;
  dispose(): void;
}

/** 已建装饰类型登记(断言装配面建了四类面/拆除链逐项释放的用例读) */
export const decorationTypes: RecordedDecorationType[] = [];

/** createStatusBarItem 的入账 */
export interface RecordedStatusBarItem {
  alignment: StatusBarAlignment;
  priority: number;
  text: string;
  command: string | undefined;
  visible: boolean;
  disposed: boolean;
  show(): void;
  hide(): void;
  dispose(): void;
}

/** 已建状态栏项登记(同上,尾部条目断言用) */
export const statusBars: RecordedStatusBarItem[] = [];

/** registerTreeDataProvider 的入账(viewId → provider) */
export const treeRegistrations: Array<{ viewId: string; provider: unknown }> = [];

/** registerFileDecorationProvider 的入账(IDE-HOT-100 文件树角标;真 API 在 window 面) */
export const fileDecorationRegistrations: unknown[] = [];

/** createTerminal accounting (INFER-VERSION-GATE-001 popup button face):
 * records name/cwd and everything sendText feeds in, so tests can pin
 * "click the upgrade button -> terminal runs the command". */
export interface RecordedTerminal {
  name?: string;
  cwd?: string;
  sentText: string[];
  shown: boolean;
  disposed: boolean;
  sendText(text: string, addNewLine?: boolean): void;
  show(preserveFocus?: boolean): void;
  hide(): void;
  dispose(): void;
}

/** Registered terminals (assertions read the tail entry). */
export const terminals: RecordedTerminal[] = [];

export const window = {
  showErrorMessage: async (message: string): Promise<undefined> => {
    messages.error.push(message);
    return undefined;
  },
  showInformationMessage: async (message: string): Promise<undefined> => {
    messages.info.push(message);
    return undefined;
  },
  showWarningMessage: async (message: string): Promise<undefined> => {
    messages.warning.push(message);
    return undefined;
  },
  // 真实 vscode 返回 editor;openMethodTarget 断言 editor !== undefined,
  // 默认给真值对象,测试可临时覆盖为 undefined 模拟拒开。
  // revealRange 默认给空实现:revealSourceCommand 的 selection 分支(206/207)
  // 走 typeof === 'function' 闸,测试可覆盖为 undefined 模拟缺方法。
  showTextDocument: async (document: unknown, options?: unknown): Promise<unknown> => {
    showTextDocumentCalls.push({ document, options });
    return { revealRange: (): void => undefined };
  },
  // codeGenerator 向导/模板与 debugConfig 组件选择消费;默认全部取消
  // (undefined),测试按用例 monkey-patch 为脚本化应答。
  showInputBox: async (): Promise<undefined> => undefined,
  showQuickPick: async (): Promise<undefined> => undefined,
  // logWebView 的 exportLogs 走保存对话框;默认取消(不落盘)。
  showSaveDialog: async (): Promise<undefined> => undefined,
  // logErrorScan 的目标选择走打开对话框;默认取消(不建面板),测试按用例
  // monkey-patch 为脚本化应答。
  showOpenDialog: async (): Promise<undefined> => undefined,
  createOutputChannel: (name: string) => {
    const channel: RecordedOutputChannel = { name, lines: [], disposed: false };
    channels.push(channel);
    return {
      append: (value: string): void => {
        channel.lines.push(value);
      },
      appendLine: (value: string): void => {
        channel.lines.push(`${value}\n`);
      },
      clear: (): void => {
        channel.lines.length = 0;
      },
      show: (): void => undefined,
      dispose: (): void => {
        channel.disposed = true;
      }
    };
  },
  createTextEditorDecorationType: (options: Record<string, unknown>): RecordedDecorationType => {
    const type: RecordedDecorationType = {
      key: `decoration-${decorationTypes.length + 1}`,
      options,
      disposed: false,
      dispose(): void {
        type.disposed = true;
      }
    };
    decorationTypes.push(type);
    return type;
  },
  createStatusBarItem: (alignment: StatusBarAlignment, priority?: number): RecordedStatusBarItem => {
    const item: RecordedStatusBarItem = {
      alignment,
      priority: priority ?? 0,
      text: '',
      command: undefined,
      visible: false,
      disposed: false,
      show(): void {
        item.visible = true;
      },
      hide(): void {
        item.visible = false;
      },
      dispose(): void {
        item.disposed = true;
        item.visible = false;
      }
    };
    statusBars.push(item);
    return item;
  },
  registerTreeDataProvider: (viewId: string, provider: unknown): { dispose(): void } => {
    treeRegistrations.push({ viewId, provider });
    return {
      dispose: (): void => {
        const index = treeRegistrations.findIndex(item => item.viewId === viewId && item.provider === provider);
        if (index >= 0) {
          treeRegistrations.splice(index, 1);
        }
      }
    };
  },
  registerFileDecorationProvider: (provider: unknown): { dispose(): void } => {
    fileDecorationRegistrations.push(provider);
    return {
      dispose: (): void => {
        const index = fileDecorationRegistrations.indexOf(provider);
        if (index >= 0) {
          fileDecorationRegistrations.splice(index, 1);
        }
      }
    };
  },
  createTerminal: (options?: { name?: string; cwd?: string }): RecordedTerminal => {
    const terminal: RecordedTerminal = {
      name: options?.name,
      cwd: options?.cwd,
      sentText: [],
      shown: false,
      disposed: false,
      sendText(text: string): void {
        terminal.sentText.push(text);
      },
      show(): void {
        terminal.shown = true;
      },
      hide(): void {
        terminal.shown = false;
      },
      dispose(): void {
        terminal.disposed = true;
      }
    };
    terminals.push(terminal);
    return terminal;
  },
  createWebviewPanel: (
    viewType: string,
    title: string,
    showOptions: unknown,
    options: unknown
  ): FakeWebviewPanel => panelRegistry.create(viewType, title, showOptions, options),
  // DBG-007 attachWithDeadline 的取消面:默认立即执行任务体并给一个
  // 永不取消的 token(零订阅);测试 monkey-patch 捕获 token 回放取消。
  // RUST-222:progress 带可记录的 report(fake 记账面),逐文件进度有处可落。
  withProgress: async <R>(
    _options: unknown,
    task: (progress: unknown, token: unknown) => Promise<R>
  ): Promise<R> => {
    const reports: Array<unknown> = [];
    const progress = {
      report: (value: unknown): void => {
        reports.push(value);
      },
      reports
    };
    return task(progress, {
      isCancellationRequested: false,
      onCancellationRequested: (_listener: () => void): { dispose(): void } => ({
        dispose: () => undefined
      })
    });
  }
};

export const windowState = {
  showTextDocumentCalls,
  channels,
  statusBars,
  reset: (): void => {
    messages.info.length = 0;
    messages.warning.length = 0;
    messages.error.length = 0;
    showTextDocumentCalls.length = 0;
    channels.length = 0;
    statusBars.length = 0;
    treeRegistrations.length = 0;
    terminals.length = 0;
    clipboardWrites.length = 0;
    envState.remoteName = undefined;
    // zh 默认:本仓库面向 zh 用户,webview 面板文案以 zh 为基线;依赖 en 的
    // 用例显式覆写 envState.language(与 vscode.env.language 真语义一致)。
    envState.language = 'zh-cn';
  }
};
