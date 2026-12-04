/**
 * The raw-log ERROR scan (inventory G6):
 * - raw log files go through LogParser line by line; ERROR/CRITICAL lines aggregate counts by "component + normalized signature";
 * - the normalized signature folds digit runs into N, compresses whitespace, and caps length, so the same error is not
 *   split into multiple rows over differing ids/counts;
 * - the aggregate lands in a webview panel: count/level/component/signature/latest time; clicking a row opens the source
 *   file at the hit line; the "rescan" button reruns on the previous batch of files;
 * - targets come from user selection (files/folders); a folder scans one level of .log/.txt/.out, name-sorted;
 * - the read face tolerates per quickActions criteria: a single file over the 64MB cap or a failed read lands in readError
 *   and never interrupts the other files.
 */

import * as vscode from 'vscode';
import { WEBVIEW_THEME_CSS } from './webviewTheme';
import { htmlLang, resolvePanelLocale, strings } from './webviewStrings';
import { baseNameOf } from './backend/quickActionConfig';
import { LogLevel, LogParser } from './backend/logParser';

/** The single-file read cap: over the cap lands in readError; a large file is never read whole into memory */
export const ERROR_SCAN_MAX_FILE_BYTES = 64 * 1024 * 1024;
/** The normalized signature's cap length (characters): the signature is only an aggregation key; capping never hurts dedup */
export const ERROR_SCAN_MAX_SIGNATURE_LENGTH = 160;

export const LOG_ERROR_SCAN_VIEW_TYPE = 'kbengine.logErrorScan';
export const LOG_ERROR_SCAN_PANEL_TITLE = 'KBEngine ERROR 扫描';

export const LOG_ERROR_SCAN_DIALOG_OPTIONS: vscode.OpenDialogOptions = {
  canSelectFiles: true,
  canSelectFolders: true,
  canSelectMany: true,
  openLabel: '扫描',
  filters: { '日志文件': ['log', 'txt', 'out'] }
};

/** The vscode.FileType value (File=1); fake-vscode does not export the enum, so the real values pin it here */
export const RAW_LOG_ENTRY_KIND_FILE = 1;
/** The vscode.FileType value (Directory=2); the same criteria */
export const RAW_LOG_ENTRY_KIND_DIRECTORY = 2;

const ERROR_SCAN_FILE_EXTENSIONS = ['.log', '.txt', '.out'];

/** Lines containing a timestamped format (the logger line format/the standard format are both `[YYYY-MM-DD HH:mm:ss]`) */
const TIMESTAMPED_LOG_PATTERN = /\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/;

/** A scan hit: the same signature's counts merged across files/lines */
export interface RawErrorHit {
  /** The normalized signature (digits already folded to N) */
  readonly signature: string;
  readonly component: string;
  /** When ERROR and CRITICAL share a signature, take the higher */
  level: LogLevel;
  count: number;
  /** The earliest hit line's epoch ms (only when the line carries a timestamp); otherwise null */
  readonly firstTime: number | null;
  /** The latest timestamped hit line's epoch ms; null if no timestamped line ever hit */
  lastTime: number | null;
  /** The earliest hit line's raw content (clicking a row opens its location) */
  readonly firstRaw: string;
  /** The most recent hit's raw line (the panel's hover sample) */
  lastRaw: string;
  /** The first-seen file's fsPath and line number (1-based, for click location) */
  readonly firstFile: string;
  readonly firstLine: number;
}

export interface RawLogScanFileReport {
  readonly uri: vscode.Uri;
  readonly name: string;
  /** The scanned non-blank line count; 0 when unread */
  readonly lineCount: number;
  /** Of those, the ERROR/CRITICAL line count; 0 when unread */
  readonly errorCount: number;
  /** The read failure's reason; null on success */
  readonly readError: string | null;
}

export interface RawLogScanReport {
  readonly files: RawLogScanFileReport[];
  /** Hits sorted by count descending, then signature ascending */
  readonly hits: RawErrorHit[];
  readonly totalLines: number;
  readonly totalErrors: number;
}

/** The read face's injection point: the default goes through vscode.workspace.fs; tests/alternate implementations can replace it wholesale */
export interface LogErrorScanDeps {
  readFile(uri: vscode.Uri): Thenable<Uint8Array>;
  readDirectory(uri: vscode.Uri): Thenable<Array<[string, number]>>;
  stat(uri: vscode.Uri): Thenable<{ size: number; type: number }>;
}

export const realLogErrorScanDeps: LogErrorScanDeps = {
  readFile: uri => vscode.workspace.fs.readFile(uri),
  readDirectory: uri => vscode.workspace.fs.readDirectory(uri),
  stat: uri => vscode.workspace.fs.stat(uri)
};

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The normalized signature: trim ends, collapse whitespace to one space, fold digit runs to N, cap length */
export function normalizeErrorSignature(message: string): string {
  const folded = message.trim().replace(/\s+/g, ' ').replace(/\d+/g, 'N');
  return folded.length > ERROR_SCAN_MAX_SIGNATURE_LENGTH
    ? folded.slice(0, ERROR_SCAN_MAX_SIGNATURE_LENGTH)
    : folded;
}

export function isScannableLogFileName(name: string): boolean {
  const lower = name.toLowerCase();
  return ERROR_SCAN_FILE_EXTENSIONS.some(ext => lower.endsWith(ext));
}

/**
 * A single file's scan: counts non-blank lines; ERROR/CRITICAL lines merge into the shared hit table.
 * Line order = log time order: first keeps the earliest hit, last refreshes on every hit.
 */
export function scanRawLogFileContent(
  content: string,
  file: vscode.Uri,
  hits: Map<string, RawErrorHit>
): { lineCount: number; errorCount: number } {
  let lineCount = 0;
  let errorCount = 0;
  const lines = content.split(/\r?\n/);

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim().length === 0) {
      continue;
    }
    lineCount += 1;
    const entry = LogParser.parseLoggerMessage(line);
    // The same criteria as logParser.parseBatch (batch 71): parseLoggerMessage never returns null for string input
    // (the catch is reachable only for non-string input), so the null branch has no trigger path.
    /* istanbul ignore start */
    if (entry === null) {
      continue;
    }
    /* istanbul ignore stop */
    if (entry.level < LogLevel.ERROR) {
      continue;
    }
    errorCount += 1;
    // A non-standard heuristic parse's line time is the scan moment and does not count: only a format whose lines carry
    // timestamps (the logger line format/the standard format) writes its parsed time into the hit
    const time = TIMESTAMPED_LOG_PATTERN.test(line) ? entry.timestamp.getTime() : null;
    const signature = normalizeErrorSignature(entry.message);
    const key = `${entry.component}\n${signature}`;
    const existing = hits.get(key);
    if (existing === undefined) {
      hits.set(key, {
        signature,
        component: entry.component,
        level: entry.level,
        count: 1,
        firstTime: time,
        lastTime: time,
        firstRaw: line,
        lastRaw: line,
        firstFile: file.fsPath,
        firstLine: index + 1
      });
      continue;
    }
    existing.count += 1;
    existing.lastRaw = line;
    if (entry.level > existing.level) {
      existing.level = entry.level;
    }
    if (time !== null) {
      existing.lastTime = time;
    }
  }

  return { lineCount, errorCount };
}

/**
 * Expands the user's selection: files pass through (no extension filter — if the user explicitly picked it, scan it);
 * a folder reads one level, collecting only scannable extensions, name-sorted; deduped by fsPath.
 * Entries that vanish between dialog and scan are silently skipped.
 */
export async function collectScanTargets(
  picked: readonly vscode.Uri[],
  deps: LogErrorScanDeps
): Promise<vscode.Uri[]> {
  const targets: vscode.Uri[] = [];
  const seen = new Set<string>();
  const push = (uri: vscode.Uri): void => {
    const key = uri.fsPath;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    targets.push(uri);
  };

  for (const uri of picked) {
    let stat: { size: number; type: number };
    try {
      stat = await deps.stat(uri);
    } catch {
      continue;
    }
    if ((stat.type & RAW_LOG_ENTRY_KIND_DIRECTORY) !== 0) {
      let entries: Array<[string, number]>;
      try {
        entries = await deps.readDirectory(uri);
      } catch {
        // A folder unreadable (permissions/virtual filesystem): silently skipped per quickActions' criteria
        continue;
      }
      const names = entries
        .filter(
          ([name, type]) => type === RAW_LOG_ENTRY_KIND_FILE && isScannableLogFileName(name)
        )
        .map(([name]) => name)
        .sort();
      for (const name of names) {
        push(vscode.Uri.joinPath(uri, name));
      }
      continue;
    }
    push(uri);
  }

  return targets;
}

/** RUST-222's progress/cancel hooks: the command layer's withProgress reports per-file progress; the cancel probe fires once per file */
export interface RawScanHooks {
  beforeFile?(uri: vscode.Uri, index: number, total: number): void;
  isCancelled?(): boolean;
}

/** The whole-batch scan: one report line per file + the cross-file merged hit table; cancel = stop, already-scanned files honestly stay in the report */
export async function scanRawLogErrors(
  targets: readonly vscode.Uri[],
  deps: LogErrorScanDeps,
  hooks?: RawScanHooks
): Promise<RawLogScanReport> {
  const hits = new Map<string, RawErrorHit>();
  const files: RawLogScanFileReport[] = [];

  for (const [index, uri] of targets.entries()) {
    if (hooks?.isCancelled?.()) {
      break;
    }
    hooks?.beforeFile?.(uri, index, targets.length);
    try {
      const stat = await deps.stat(uri);
      if (stat.size > ERROR_SCAN_MAX_FILE_BYTES) {
        files.push({
          uri,
          name: baseNameOf(uri.fsPath),
          lineCount: 0,
          errorCount: 0,
          readError: `文件超过 ${Math.round(ERROR_SCAN_MAX_FILE_BYTES / 1024 / 1024)}MB 读取上限(${stat.size} 字节),已跳过`
        });
        continue;
      }
      const bytes = await deps.readFile(uri);
      const { lineCount, errorCount } = scanRawLogFileContent(
        Buffer.from(bytes).toString('utf8'),
        uri,
        hits
      );
      files.push({ uri, name: baseNameOf(uri.fsPath), lineCount, errorCount, readError: null });
    } catch (error) {
      files.push({
        uri,
        name: baseNameOf(uri.fsPath),
        lineCount: 0,
        errorCount: 0,
        readError: errorMessage(error)
      });
    }
  }

  const hitList = [...hits.values()].sort(
    (a, b) => b.count - a.count || a.signature.localeCompare(b.signature)
  );

  return {
    files,
    hits: hitList,
    totalLines: files.reduce((sum, file) => sum + file.lineCount, 0),
    totalErrors: files.reduce((sum, file) => sum + file.errorCount, 0)
  };
}

/** The hit row click's default open chain: open the source file and drop the selection on the first-seen line */
export const realOpenLogScanTarget = async (uri: vscode.Uri, line: number): Promise<void> => {
  const document = await vscode.workspace.openTextDocument(uri);
  await vscode.window.showTextDocument(document, {
    selection: new vscode.Range(new vscode.Position(line - 1, 0), new vscode.Position(line, 0))
  });
};

/** The command layer's orchestration: dialog -> target expansion -> scan -> panel */
/** RUST-222's scan wrapper with progress and cancel: withProgress at the Notification spot reports per-file progress,
 * cancel stops (already-scanned files honestly stay in the report), and after completion the cancel flag is honestly prompted by the caller */
export async function scanRawLogErrorsWithProgress(
  targets: readonly vscode.Uri[],
  deps: LogErrorScanDeps
): Promise<{ report: RawLogScanReport; cancelled: boolean }> {
  let cancelled = false;
  const report = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: '正在扫描日志文件错误',
      cancellable: true
    },
    async (progress, token) => {
      token.onCancellationRequested(() => {
        cancelled = true;
      });
      return scanRawLogErrors(targets, deps, {
        beforeFile: (uri, index, total) => {
          progress.report({ message: `${index + 1}/${total} ${baseNameOf(uri.fsPath)}` });
        },
        isCancelled: () => cancelled
      });
    }
  );
  return { report, cancelled };
}

export async function runLogErrorScanCommand(
  view: LogErrorScanView,
  deps: LogErrorScanDeps = realLogErrorScanDeps,
  pickFiles: () => Thenable<readonly vscode.Uri[] | undefined> = () =>
    vscode.window.showOpenDialog(LOG_ERROR_SCAN_DIALOG_OPTIONS)
): Promise<void> {
  const picked = await pickFiles();
  if (!picked || picked.length === 0) {
    return;
  }
  const targets = await collectScanTargets(picked, deps);
  if (targets.length === 0) {
    await vscode.window.showInformationMessage('所选位置没有可扫描的日志文件(.log/.txt/.out)');
    return;
  }
  const { report, cancelled } = await scanRawLogErrorsWithProgress(targets, deps);
  view.show(report);
  if (cancelled) {
    const scanned = report.files.filter(file => file.readError === null).length;
    await vscode.window.showWarningMessage(
      `扫描已取消:报告含已扫描的 ${scanned}/${targets.length} 个文件,其余文件未扫描。`
    );
  }
}

function formatScanTime(time: number | null): string {
  if (time === null) {
    return '—';
  }
  const date = new Date(time);
  const pad = (value: number): string => String(value).padStart(2, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

/** The scan aggregate panel: the summary bar + file reports + the hit table; messages on two channels (open/rescan) */
export class LogErrorScanView {
  private panel: vscode.WebviewPanel | null = null;
  private report: RawLogScanReport | null = null;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly rescan: (previous: RawLogScanReport) => Thenable<RawLogScanReport>,
    private readonly openTarget: (uri: vscode.Uri, line: number) => Thenable<void> = realOpenLogScanTarget
  ) {
    this.context.subscriptions.push({ dispose: () => this.dispose() });
  }

  show(report: RawLogScanReport): void {
    this.report = report;
    if (this.panel !== null) {
      this.panel.webview.html = this.getHtml(report);
      this.panel.reveal();
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      LOG_ERROR_SCAN_VIEW_TYPE,
      LOG_ERROR_SCAN_PANEL_TITLE,
      vscode.ViewColumn.Two,
      { enableScripts: true }
    );
    this.panel = panel;
    panel.webview.html = this.getHtml(report);
    void panel.webview.onDidReceiveMessage(message => {
      void this.handleMessage(message);
    });
    panel.onDidDispose(() => {
      this.panel = null;
    });
  }

  private async handleMessage(message: unknown): Promise<void> {
    const msg = message as { command?: string; file?: string; line?: number };
    if (msg.command === 'rescan') {
      if (this.report === null) {
        return;
      }
      const report = await this.rescan(this.report);
      this.show(report);
      return;
    }
    if (msg.command === 'open' && msg.file !== undefined && msg.line !== undefined) {
      try {
        await this.openTarget(vscode.Uri.file(msg.file), msg.line);
      } catch (error) {
        await vscode.window.showErrorMessage(`打开日志文件失败: ${errorMessage(error)}`);
      }
    }
  }

  private escapeHtml(text: string): string {
    const map: { [key: string]: string } = {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#039;'
    };
    return text.replace(/[&<>"']/g, m => map[m]);
  }

  private getHtml(report: RawLogScanReport): string {
    const t = strings(resolvePanelLocale()).errorScan;
    const fileItems = report.files
      .map(
        file =>
          `<span class="scan-file-chip${file.readError === null ? '' : ' bad'}"><span class="scan-file-name">${this.escapeHtml(file.name)}</span> ${
            file.readError === null
              ? `<span class="scan-file-meta">${file.lineCount} ${t.linesUnit} / ${file.errorCount} ${t.countUnit}</span>`
              : `<span class="scan-file-error">${t.readFail}: ${this.escapeHtml(file.readError)}</span>`
          }</span>`
      )
      .join('');

    const hitsSection =
      report.hits.length === 0
        ? `<div class="empty-state">${t.noHits}</div>`
        : `<table class="hit-table"><thead><tr>
             <th>${t.colCount}</th><th>${t.colLevel}</th><th>${t.colComponent}</th><th>${t.colSignature}</th><th>${t.colLast}</th>
           </tr></thead><tbody id="hitBody">${report.hits
             .map(
               hit =>
                 `<tr class="hit-row" data-file="${this.escapeHtml(hit.firstFile)}" data-line="${hit.firstLine}">` +
                 `<td class="hit-count">${hit.count}</td>` +
                 `<td><span class="level-badge ${
                   hit.level === LogLevel.CRITICAL ? 'level-critical' : 'level-error'
                 }">${LogLevel[hit.level]}</span></td>` +
                 `<td class="hit-component">${this.escapeHtml(hit.component)}</td>` +
                 `<td class="hit-signature" title="${this.escapeHtml(hit.lastRaw)}">${this.escapeHtml(
                   hit.signature
                 )}</td>` +
                 `<td class="hit-time">${formatScanTime(hit.lastTime)}</td></tr>`
             )
             .join('')}</tbody></table>`;

    return `<!DOCTYPE html>
<html lang="${htmlLang(resolvePanelLocale())}">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${t.title}</title>
<style>
  ${WEBVIEW_THEME_CSS}
  body { padding: 10px; }
  /* UI-08:汇总改中性大数字条,错误感只留给真正的错误数据 */
  .scan-sum { display: flex; border-bottom: 1px solid var(--kode-border); margin-bottom: 10px; }
  .scan-sum .cell { flex: 1; padding: 12px 16px; border-right: 1px solid var(--kode-border-soft); }
  .scan-sum .cell:last-child { border-right: none; }
  .scan-sum .sum-v { font-family: var(--kode-mono); font-size: 24px; font-weight: 600; color: #fff; font-variant-numeric: tabular-nums; }
  .scan-sum .sum-v.err { color: var(--kode-err); }
  .scan-sum .sum-l { font-size: var(--kode-t-meta); color: var(--kode-fg-3); margin-top: 2px; }
  .toolbar { display: flex; gap: 10px; padding: 8px 0; margin-bottom: 10px; }
  .toolbar button {
    padding: 4px 14px;
    background-color: var(--kode-btn);
    color: #fff;
    border: none; border-radius: 3px; cursor: pointer;
  }
  .toolbar button:hover { background-color: var(--kode-btn-hover); }
  .summary {
    padding: 4px 0; margin-bottom: 10px; line-height: 1.6;
    color: var(--kode-fg-3); font-size: var(--kode-t-meta);
  }
  .section-title { font-size: var(--kode-t-meta); font-weight: 600; color: var(--kode-fg-3); margin: 10px 0 6px; }
  .scan-files { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 12px; }
  .scan-file-chip {
    display: inline-flex; gap: 8px; align-items: baseline;
    background: var(--kode-surface); border: 1px solid var(--kode-border);
    border-radius: var(--kode-r); padding: 4px 12px; font-size: var(--kode-t-meta);
  }
  .scan-file-chip.bad { border-color: rgba(241, 76, 76, 0.4); }
  .scan-file-name { font-family: var(--kode-mono); color: var(--kode-fg-2); }
  .scan-file-meta { color: var(--kode-fg-4); font-size: var(--kode-t-tag); font-family: var(--kode-mono); }
  .scan-file-error { color: var(--kode-err); font-size: var(--kode-t-tag); }
  .hit-table { width: 100%; border-collapse: collapse; }
  .hit-table th, .hit-table td {
    text-align: left; padding: 5px 8px; font-size: 12px;
    border-bottom: 1px solid var(--vscode-panel-border);
    vertical-align: top;
  }
  .hit-table th { color: var(--vscode-descriptionForeground); font-weight: normal; }
  .hit-row { cursor: pointer; }
  .hit-row:hover { background-color: var(--vscode-list-hoverBackground); }
  .hit-count { font-weight: bold; color: var(--vscode-testing-iconFailed); }
  .hit-signature { font-family: var(--vscode-editor-font-family); }
  .hit-time { white-space: nowrap; color: var(--vscode-descriptionForeground); }
  .level-badge { padding: 1px 7px; border-radius: 3px; font-family: var(--kode-mono); font-size: 10px; font-weight: 600; letter-spacing: .03em; }
  .level-error { background: var(--kode-err-dim); color: var(--kode-err); }
  .level-critical { background: rgba(241, 76, 76, 0.32); color: #ff8a80; }
  .empty-state { text-align: center; padding: 40px; color: var(--vscode-descriptionForeground); }
</style>
</head>
<body>
<div class="toolbar">
  <button id="rescanBtn">${t.rescan}</button>
  <span class="summary">${t.hint}</span>
</div>
<div class="scan-sum">
  <div class="cell"><div class="sum-v err">${report.totalErrors}</div><div class="sum-l">${t.sumErrors}</div></div>
  <div class="cell"><div class="sum-v">${report.totalLines}</div><div class="sum-l">${t.sumLines}</div></div>
  <div class="cell"><div class="sum-v">${report.hits.length}</div><div class="sum-l">${t.sumSignatures}</div></div>
  <div class="cell"><div class="sum-v">${report.files.length}</div><div class="sum-l">${t.sumFiles}</div></div>
</div>
<div class="section-title">${t.filesSection}</div>
<div class="scan-files">${fileItems || `<div class="empty-state">${t.noFiles}</div>`}</div>
<div class="section-title">${t.hitsSection}</div>
${hitsSection}
<script>
  const vscode = acquireVsCodeApi();
  document.getElementById('rescanBtn').addEventListener('click', () => {
    vscode.postMessage({ command: 'rescan' });
  });
  document.getElementById('hitBody').addEventListener('click', (e) => {
    const row = e.target && e.target.closest ? e.target.closest('tr[data-file]') : null;
    if (row) {
      vscode.postMessage({
        command: 'open',
        file: row.dataset.file,
        line: parseInt(row.dataset.line, 10)
      });
    }
  });
</script>
</body>
</html>`;
  }

  dispose(): void {
    if (this.panel !== null) {
      this.panel.dispose();
      this.panel = null;
    }
  }
}
