//! HR-PR-06 wiring batch: hot reload history UI assembly (TreeView + history panel + search).
//!
//! - **Data facet**: the delivery ledger (HotReloadTargetStateStore) is the source of truth; the onRecord
//!   per-entry callback projects every send/receipt upgrade/annotation back into HotReloadHistoryCore —
//!   requestId keys stably by "target key/file#generation" (the same execution's receipt upgrade replaces in place idempotently,
//!   new generation=new row), state maps accepted→sent-unverified (accepted is only
//!   a receipt midpoint, not yet applied verified; the history three states report as-is without inflation); module dual names via the injected
//!   resolution facet (HR-MOD-011 tree title uses fullModule, tooltip dual names).
//! - **TreeView (kbengine.hotReloadHistory)**: recently updated/by file/by target three groups
//!   (HR-UI-002, key groups nest rows; same path different target naturally splits rows, HR-UI-010/014);
//!   title=buildHistoryEntryLabel (HR-MOD-011), tooltip=
//!   buildHistoryEntryTooltipLines (dual names/file/target/time/requestId);
//!   ledger events→re-render throttled via a merged window (HR-UI-007), restricted hosts without createTreeView
//!   degrade to registerTreeDataProvider (same standard as existing views).
//! - **Search command (kbengine.hotReload.historySearch)**: multi-field substring filter acts on
//!   the tree (HR-UI-010/HR-STATE-007): any retrievable text field (fullModule/
//!   requestModule/fileUri/targetId/trigger/hash/errorCategory/errorSummary)
//!   hit means keep.
//! - **History panel command (kbengine.hotReload.historyPanel)**: webview single-column panel
//!   (existing createWebviewPanel pattern, no new framework, HR-UI-004) — page header (listen
//!   mode/target/count), filters (fullModule substring/target/state/trigger source/error category),
//!   table (newest first, "load more" incremental paging, HR-UI-007), row fields=fullModule
//!   (requestModule shown side by side when different, HR-UI-006)+file+target+trigger+state+duration+
//!   content hash+time+requestId (HR-HTTP-014 display facet)+error summary (HR-STATE-007).
//!   Hash column shows 12-char prefix (title holds the full value).
//! - **Persistence (HR-MOD-014)**: persist injection facet (host adapts via workspaceState)
//!   writes all rows after each ledger projection; reloads at startup, drops entries whose row shape mismatches as-is.
//! - **Retention age limit (RUST-368)**: maxAgeMs injected (assembly facet gives
//!   HOT_RELOAD_HISTORY_MAX_AGE_MS) — after reload and before each ledger write pruneExpired
//!   evicts over-age rows, persistence shrinks in sync (never grows unbounded).
//! - **Export command (kbengine.hotReload.historyExport, RUST-368)**: all rows via
//!   buildHistoryExport whitelist redaction (HTTP body/header/tokens never enter) then
//!   JSON to disk (atomic write); cancel=honestly not written, write failure honestly reported.
//! - **Lifecycle (HR-UI-012)**: all handles go into context.subscriptions; panel/tree
//!   close does not stop the hot reload service (feed is independent of panel lifecycle, only clears references).
//! - Orchestration as pure functions (translation/rendering independently assertable), vscode facet keeps a thin shell.

import * as path from 'path';
import * as vscode from 'vscode';
import {
  buildHistoryEntryLabel,
  buildHistoryEntryTooltipLines,
  buildHistoryExport,
  computeVirtualScrollWindow,
  HotReloadHistoryCore,
  type HotReloadHistoryEntry,
  type HotReloadHistoryFilter,
  type HotReloadHistoryInput,
  type HotReloadHistoryStatus
} from './backend/hotReloadHistoryCore';
import { writeFileAtomic } from './backend/atomicFileWrite';
import { buildHotReloadTargetKeyId, type HotReloadDeliveryRecord } from './backend/hotReloadTargetState';
import { classifyHotReloadErrorReason, formatHotReloadErrorReason, HOT_RELOAD_ERROR_REASON_LABELS, type HotReloadErrorReason } from './backend/hotReloadErrorReason';
import type { SavePipelineQueueSnapshot } from './backend/hotReloadSavePipeline';
import { l10nText } from './nlsRuntime';
import { htmlLang, resolvePanelLocale, strings, type WebviewStrings } from './webviewStrings';
import { randomNonce, toJsonForScript, webviewScriptCsp } from './webviewSecurity';

/** workspaceState persistence key (HR-MOD-014; host adapter facet uses it) */
export const HOT_RELOAD_HISTORY_STATE_KEY = 'kbengine.hotReload.history';

export const HOT_RELOAD_HISTORY_PANEL_COMMAND = 'kbengine.hotReload.historyPanel';
export const HOT_RELOAD_HISTORY_SEARCH_COMMAND = 'kbengine.hotReload.historySearch';
/** HR-STATE-011 clear-history: clears the persisted delivery history (command palette reachable) */
export const HOT_RELOAD_HISTORY_CLEAR_COMMAND = 'kbengine.hotReload.historyClear';
/** RUST-368 export-history: writes all rows as redacted JSON to disk (command palette reachable) */
export const HOT_RELOAD_HISTORY_EXPORT_COMMAND = 'kbengine.hotReload.historyExport';
/** RUST-381 failure click locates file: history row/tree row click opens the file (wiring lower half, shared by tree+webview) */
export const HOT_RELOAD_LOCATE_FILE_COMMAND = 'kbengine.hotReload.locateFile';
/**
 * RUST-368 retention age limit policy (7 days): assembly facet injects into HotReloadHistoryCore and
 * this view facet — evicts over-age rows after reload/before ledger writes, history never grows unbounded (a time-domain
 * cap beyond capacity ring eviction). Tests inject an explicit small value; no injection by default = not enabled (pure core neutral).
 */
export const HOT_RELOAD_HISTORY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Virtual scroll activation threshold (HR-UI-007): only windowed rendering past it. Under default capacity 200 (core
 * ring eviction) full rows ≤200, taking the existing paging path; activates after capacity raised (thousands of records)
 * — consistent with the "paging+eviction not fully resident" standard, default config introduces no virtual path.
 */
export const VIRTUAL_SCROLL_THRESHOLD = 200;
/** Panel virtual scroll row height (px; fits row padding 4px×2 plus the row height baseline) */
export const VIRTUAL_ROW_HEIGHT_PX = 26;
/** Panel virtual scroll viewport height (px) */
export const VIRTUAL_VIEWPORT_HEIGHT_PX = 480;
/** Panel virtual scroll pre-render rows above/below viewport (no blank at viewport edge while scrolling) */
export const VIRTUAL_OVERSCAN_ROWS = 5;

/**
 * HR-STATE-007 panel trigger source dropdown (four known ledger sources). Lists only known values — when an unlisted
 * source appears it does not pretend to be selectable, tree search matches literally. Label text goes through webviewStrings
 * (hotReloadHistory.triggerAuto/Command/Retry/TempEdit).
 */
const PANEL_TRIGGER_VALUES = ['watcher-auto', 'command', 'retry', 'temp-edit'] as const;

/** Panel text type (webviewStrings.hotReloadHistory; injected at assembly facet, pure rendering) */
export type HotReloadHistoryPanelStrings = WebviewStrings['hotReloadHistory'];

/** Trigger source → label text (RUST-384 batch B; key facet unchanged, only labels bilingual) */
function triggerOptions(t: HotReloadHistoryPanelStrings): ReadonlyArray<readonly [string, string]> {
  const labels: Record<(typeof PANEL_TRIGGER_VALUES)[number], string> = {
    'watcher-auto': t.triggerAuto,
    command: t.triggerCommand,
    retry: t.triggerRetry,
    'temp-edit': t.triggerTempEdit
  };
  return PANEL_TRIGGER_VALUES.map(value => [value, labels[value]] as const);
}

/** Module dual-name resolution facet (injected; falls back honestly when unresolvable, no guessing) */
export type HotReloadNamesResolver = (file: string) => { fullModule: string; requestModule: string };

/** Feed page header state (HR-UI-004: listen mode/target; given as-is, missing=empty string) */
export interface HotReloadFeedStatus {
  readonly watchMode: string;
  readonly target: string;
}

/** Ledger record → history row translation (pure; requestId stable per execution, receipt upgrade idempotent replacement) */
export function translateDeliveryRecord(
  record: HotReloadDeliveryRecord,
  resolveNames: HotReloadNamesResolver
): HotReloadHistoryInput {
  const names = resolveNames(record.file);
  // accepted is only a receipt midpoint (not yet applied verified); the history three states honestly follow sent-unverified
  const status: HotReloadHistoryStatus =
    record.outcome === 'applied' ? 'applied' : record.outcome === 'failed' ? 'failed' : 'sent-unverified';
  // HR-STATE-007 error seven-category qualification: same-source classification as summary (HR-STATE-010); unknown
  // honestly not put into the field (never pass "other" off as classified)
  const reasonInfo =
    record.detail !== undefined ? classifyHotReloadErrorReason(record.detail) : undefined;
  return {
    requestId: `${buildHotReloadTargetKeyId({ rootId: record.rootId, targetId: record.targetId })}/${path.basename(record.file)}#${record.attempt}`,
    fullModule: names.fullModule,
    requestModule: names.requestModule,
    fileUri: record.file,
    targetId: record.targetId,
    // HR-UI-014 workspace root (live record always non-empty; row identity already contains requestId, here projecting the supplement)
    rootId: record.rootId,
    time: record.recordedAt,
    status,
    ...(record.detail !== undefined ? { errorSummary: formatHotReloadErrorReason(record.detail) } : {}),
    // HR-STATE-007 nine-element completion: trigger (audit "who")/durationMs (send duration)/
    // hash (sha256 frozen at send time)/errorCategory (seven-category qualification); elements the ledger did not record
    // default honestly, no fabricated placeholders
    ...(record.source !== undefined ? { trigger: record.source } : {}),
    ...(record.durationMs !== undefined ? { durationMs: record.durationMs } : {}),
    ...(record.sentDigest !== undefined ? { hash: record.sentDigest } : {}),
    ...(reasonInfo !== undefined && reasonInfo.category !== 'unknown'
      ? { errorCategory: reasonInfo.category }
      : {})
  };
}

/** Panel state (filter+paging; pure render input) */
export interface HotReloadHistoryPanelState {
  readonly feedStatus: HotReloadFeedStatus;
  readonly filter: HotReloadHistoryFilter;
  readonly page: number;
}

const esc = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function renderQueueRows(queue: SavePipelineQueueSnapshot, t: HotReloadHistoryPanelStrings): string {
  const queueCell = (files: readonly string[]): string =>
    files.length === 0
      ? t.empty
      : files.map(f => `<code title="${esc(f)}">${esc(path.basename(f))}</code>`).join(' ');
  return (
    [
      [t.queueMerging, queue.pending],
      [t.queuePreviewHeld, queue.previewHeld],
      [t.queueWave, queue.wave]
    ] as Array<[string, readonly string[]]>
  )
    .map(([label, files]) => `      <tr><th>${esc(label)}(${files.length})</th><td>${queueCell(files)}</td></tr>`)
    .join('\n');
}

/** Panel body (pure strings; filter/load-more buttons postMessage back to assembly to change state and re-render).
 * HR-UI-004 live queue facet: the queue snapshot lists files honestly per three stages (default three empty queues).
 * Virtual scrolling (HR-UI-007): when rows count exceeds VIRTUAL_SCROLL_THRESHOLD and virtualize is given,
 * only viewport window rows render (computeVirtualScrollWindow); the webview's embedded DATA mirrors the same formula in JS
 * while scrolling to re-render window rows (no postMessage full re-render, preventing scroll position reset); scrollbar
 * sized by totalHeightPx, not shrunk because only window rows render. Under default capacity 200 the row count stays below threshold;
 * virtual mode activates only when capacity raised (thousands of records) — consistent with the "paging+eviction not fully resident" standard.
 * RUST-384 batch B: text injected via t/lang (webviewStrings), the render is a pure function not depending on vscode. */
export function renderHistoryPanelHtml(input: {
  state: HotReloadHistoryPanelState;
  rows: readonly HotReloadHistoryEntry[];
  total: number;
  hasMore: boolean;
  pageSize: number;
  /** HR-UI-004 live queue snapshot (default=three empty queues, honestly shown with empty annotation) */
  queue?: SavePipelineQueueSnapshot;
  /** Virtual scroll params; default=no virtualization (existing paging path). */
  virtualize?: { rowHeightPx: number; viewportHeightPx: number; overscanRows: number };
  /** RUST-384 batch B panel text (assembly facet injects strings(resolvePanelLocale()).hotReloadHistory) */
  t: HotReloadHistoryPanelStrings;
  /** webview <html lang>(htmlLang(locale)) */
  lang: string;
}): string {
  const t = input.t;
  // One nonce per render: the CSP below only admits this render's inline script
  // (error summaries come from engine receipts, i.e. untrusted text).
  const nonce = randomNonce();
  const statusLabel = (status: HotReloadHistoryStatus): string =>
    status === 'applied' ? t.statusApplied : status === 'failed' ? t.statusFailed : t.statusSentUnverified;
  // Row rendering (pure; shared by non-virtual and virtual initial window, webview JS has the mirror formula, isomorphic on both sides)
  // Keyboard Enter/space locating goes through a body-level delegated listener (inside the script), not inline onkeydown
  // (inline event attributes are blocked by nonce CSP, and JS string escaping inside attributes is fragile).
  const renderRow = (entry: HotReloadHistoryEntry): string => {
    const moduleCell =
      entry.requestModule !== entry.fullModule && entry.fullModule.length > 0
        ? `${esc(entry.fullModule)}<span class="req">${esc(t.sentModulePrefix)}${esc(entry.requestModule)}</span>`
        : esc(entry.fullModule || entry.requestModule);
    // HR-STATE-007 hash column shows 12-char prefix (title holds the full 64 value), panel does not stretch full width
    const hashCell = entry.hash
      ? `<code title="${esc(entry.hash)}">${esc(entry.hash.slice(0, 12))}…</code>`
      : '';
    return `      <tr data-file="${esc(entry.fileUri)}" tabindex="0" aria-label="${esc(t.locateFilePrefix + path.basename(entry.fileUri))}" title="${esc(t.rowTitle)}">
        <td class="module">${moduleCell}</td>
        <td><code title="${esc(entry.fileUri)}">${esc(path.basename(entry.fileUri))}</code></td>
        <td>${esc(entry.rootId && entry.rootId.length > 0 ? entry.rootId : t.defaultRoot)}</td>
        <td>${esc(entry.targetId.length > 0 ? entry.targetId : t.defaultTarget)}</td>
        <td>${esc(entry.trigger ?? '')}</td>
        <td class="st-${entry.status}">${statusLabel(entry.status)}</td>
        <td>${entry.durationMs !== undefined ? `${entry.durationMs}ms` : ''}</td>
        <td>${hashCell}</td>
        <td>${esc(new Date(entry.time).toISOString())}</td>
        <td><code>${esc(entry.requestId)}</code></td>
        <td>${entry.errorSummary ? esc(entry.errorSummary) : ''}</td>
      </tr>`;
  };
  const filter = input.state.filter;
  const queueRows = renderQueueRows(input.queue ?? { pending: [], previewHeld: [], wave: [] }, t);
  const virtualize = input.virtualize;
  const useVirtual =
    virtualize !== undefined && input.rows.length > VIRTUAL_SCROLL_THRESHOLD;
  // Virtual window + top/bottom spacer heights computed first (TS narrowing needs explicit non-null check; template only takes scalars)
  const virtualWindow = useVirtual
    ? computeVirtualScrollWindow({
        totalRows: input.rows.length,
        rowHeightPx: virtualize.rowHeightPx,
        viewportHeightPx: virtualize.viewportHeightPx,
        scrollTopPx: 0,
        overscanRows: virtualize.overscanRows
      })
    : null;
  const virtualTopPx =
    useVirtual && virtualWindow ? virtualWindow.startIndex * virtualize.rowHeightPx : 0;
  const virtualBottomPx =
    useVirtual && virtualWindow
      ? Math.max(0, virtualWindow.totalHeightPx - virtualWindow.endIndex * virtualize.rowHeightPx)
      : 0;
  const body =
    useVirtual && virtualWindow
      ? input.rows.slice(virtualWindow.startIndex, virtualWindow.endIndex).map(renderRow).join('\n')
      : input.rows.map(renderRow).join('\n');
  // Virtual mode: embedded DATA (all rows, JS windowed while scrolling) given to the webview — row fields contain
  // the engine receipt raw text, eaten by toJsonForScript for `<`, so `</script>` in the string cannot break the script context
  const virtualData = useVirtual
    ? toJsonForScript(input.rows)
    : null;
  // RUST-384 batch B: table header and empty-table annotation text (shared by virtual/non-virtual branches, avoiding repeated scattered strings)
  const headerCells =
    `<th>${esc(t.colModule)}</th><th>${esc(t.colFile)}</th><th>${esc(t.colRoot)}</th><th>${esc(t.colTarget)}</th>` +
    `<th>${esc(t.colTrigger)}</th><th>${esc(t.colStatus)}</th><th>${esc(t.colDuration)}</th>` +
    `<th>${esc(t.colHash)}</th><th>${esc(t.colTime)}</th><th>${esc(t.colRequestId)}</th>` +
    `<th>${esc(t.colError)}</th>`;
  const noMatchRow = `      <tr><td colspan="11">${esc(t.noMatchRows)}</td></tr>`;
  return `<!DOCTYPE html>
<html lang="${input.lang}">
<head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="${webviewScriptCsp(nonce)}"><style>
  /* RUST-384 批C 主题:面板色全走 --vscode-* 语义令牌(跟随用户配色);补
     editor-background 底与 :focus-visible 焦点环,不引固定 Dark+ 调色板。 */
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); background: var(--vscode-editor-background); padding: 12px; }
  h2 { margin: 0 0 8px; }
  h3 { margin: 14px 0 4px; }
  .header { color: var(--vscode-descriptionForeground); margin-bottom: 8px; }
  table.queue { margin-bottom: 12px; }
  table.queue th { width: 130px; }
  form.filter { margin-bottom: 10px; display: flex; gap: 6px; flex-wrap: wrap; }
  form.filter input, form.filter select { min-width: 140px; }
  table { border-collapse: collapse; width: 100%; }
  th, td { text-align: left; padding: 4px 8px; border-bottom: 1px solid var(--vscode-panel-border); vertical-align: top; }
  th { color: var(--vscode-descriptionForeground); white-space: nowrap; }
  td.module { white-space: normal; word-break: break-all; }
  span.req { display: block; color: var(--vscode-descriptionForeground); }
  .st-applied { color: var(--vscode-testing-iconPassed, #73c991); }
  .st-failed { color: var(--vscode-testing-iconFailed, #f14c4c); }
  .st-sent-unverified { color: var(--vscode-testing-iconQueued, #cca700); }
  .more { margin-top: 8px; }
  code { word-break: break-all; }
  .vscroll { overflow-y: auto; border: 1px solid var(--vscode-panel-border); }
  /* RUST-384 批C 无障碍:键盘焦点环(跟随主题强调色)+ 视障隐藏关联标签 */
  :focus-visible { outline: 2px solid var(--vscode-focusBorder, #3794ff); outline-offset: 1px; }
  .sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }
</style></head>
<body>
  <h2>${esc(t.title)}</h2>
  <div class="header" role="status" aria-live="polite">${esc(t.headerStatus(
    input.state.feedStatus.watchMode || t.notConfigured,
    input.state.feedStatus.target || t.headerTargetDefault,
    input.rows.length,
    input.total
  ))}</div>
  <h3>${esc(t.queueHeading)}</h3>
  <!-- RUST-384 批C:实时队列包稳定 live 区(queueChanged 只换内层行,屏幕阅读器可听到队列变化) -->
  <div id="queue-region" role="status" aria-live="polite" aria-label="${esc(t.queueRegionLabel)}">
    <table class="queue">
      <tbody id="queue-rows">
${queueRows}
      </tbody>
    </table>
  </div>
  <form class="filter" id="filter-form" role="search" aria-label="${esc(t.filterGroupLabel)}">
    <label class="sr-only" for="f-module">${esc(t.colModule)}</label>
    <input id="f-module" placeholder="${esc(t.modulePlaceholder)}" value="${esc(filter.fullModuleContains ?? '')}">
    <label class="sr-only" for="f-target">${esc(t.colTarget)}</label>
    <input id="f-target" placeholder="${esc(t.targetPlaceholder)}" value="${esc(filter.targetId ?? '')}">
    <input id="f-root" placeholder="${esc(t.rootPlaceholder)}" value="${esc(filter.rootId ?? '')}">
    <label class="sr-only" for="f-status">${esc(t.colStatus)}</label>
    <select id="f-status">
      <option value="">${esc(t.statusAll)}</option>
      <option value="sent-unverified" ${filter.status === 'sent-unverified' ? 'selected' : ''}>${esc(t.statusSentUnverified)}</option>
      <option value="applied" ${filter.status === 'applied' ? 'selected' : ''}>${esc(t.statusApplied)}</option>
      <option value="failed" ${filter.status === 'failed' ? 'selected' : ''}>${esc(t.statusFailed)}</option>
    </select>
    <label class="sr-only" for="f-trigger">${esc(t.colTrigger)}</label>
    <select id="f-trigger">
      <option value="">${esc(t.triggerAll)}</option>
${triggerOptions(t).map(([value, label]) => `      <option value="${value}" ${filter.trigger === value ? 'selected' : ''}>${esc(label)}</option>`).join('\n')}
    </select>
    <label class="sr-only" for="f-category">${esc(t.colError)}</label>
    <select id="f-category">
      <option value="">${esc(t.categoryAll)}</option>
${Object.entries(HOT_RELOAD_ERROR_REASON_LABELS).map(([value, label]) => `      <option value="${value}" ${filter.errorCategory === value ? 'selected' : ''}>${esc(label)}</option>`).join('\n')}
    </select>
    <!-- RUST-384 批C:apply 即 submit 钮,任一过滤控件回车即应用 -->
    <button type="submit" id="apply">${esc(t.applyFilter)}</button>
    <button type="button" id="clear">${esc(t.clearFilter)}</button>
  </form>
${
  useVirtual
    ? `  <div id="vlist" class="vscroll" style="height: ${virtualize.viewportHeightPx}px">
    <div id="vtop" style="height: ${virtualTopPx}px"></div>
    <table aria-label="${esc(t.tableLabel)}">
      <thead><tr>${headerCells}</tr></thead>
      <tbody id="vbody">
${body || noMatchRow}
      </tbody>
    </table>
    <div id="vbot" style="height: ${virtualBottomPx}px"></div>
  </div>`
    : `  <table aria-label="${esc(t.tableLabel)}">
    <thead><tr>${headerCells}</tr></thead>
    <tbody>
${body || noMatchRow}
    </tbody>
  </table>`
}
  ${input.hasMore ? `<div class="more"><button type="button" id="more">${esc(t.loadMore(input.pageSize))}</button></div>` : ''}
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const openRow = (tr) => vscode.postMessage({ type: 'openFile', file: tr.getAttribute('data-file') });
    window.addEventListener('message', event => {
      if (event.data?.type === 'queueChanged' && typeof event.data.rows === 'string') {
        document.getElementById('queue-rows').innerHTML = event.data.rows;
      }
    });
    vscode.postMessage({ type: 'queueReady' });
    const apply = () => {
      vscode.postMessage({
        type: 'filter',
        fullModuleContains: document.getElementById('f-module').value,
        targetId: document.getElementById('f-target').value,
        rootId: document.getElementById('f-root').value,
        status: document.getElementById('f-status').value,
        trigger: document.getElementById('f-trigger').value,
        errorCategory: document.getElementById('f-category').value
      });
    };
    // RUST-384 批C 无障碍快捷键:过滤表单 submit=任一过滤控件回车即应用(键盘可达,
    // 不再只能鼠标点「应用筛选」);apply 钮即 submit 钮
    document.getElementById('filter-form').addEventListener('submit', event => {
      event.preventDefault();
      apply();
    });
    document.getElementById('clear').addEventListener('click', () => {
      document.getElementById('f-module').value = '';
      document.getElementById('f-target').value = '';
      document.getElementById('f-root').value = '';
      document.getElementById('f-status').value = '';
      document.getElementById('f-trigger').value = '';
      document.getElementById('f-category').value = '';
      apply();
    });
    const more = document.getElementById('more');
    if (more) { more.addEventListener('click', () => vscode.postMessage({ type: 'loadMore' })); }
    // RUST-381 失败点击定位文件:行级委托(虚拟滚动行随窗口重渲,委托挂
    // body 不随行重建丢监听)——命中 data-file 行即回传 host 打开文件。
    // RUST-384 a11y:鼠标与键盘(Enter/空格,body 级委托)同走 openRow 单点。
    document.body.addEventListener('click', e => {
      const target = e.target;
      const tr = target && target.closest ? target.closest('tr[data-file]') : null;
      if (tr) { openRow(tr); }
    });
    document.body.addEventListener('keydown', e => {
      if (e.key !== 'Enter' && e.key !== ' ') { return; }
      const target = e.target;
      const tr = target && target.closest ? target.closest('tr[data-file]') : null;
      if (tr) { e.preventDefault(); openRow(tr); }
    });
${
  useVirtual
    ? `    // 虚拟滚动(HR-UI-007):滚动时只重渲窗口行(JS 镜像 computeVirtualScrollWindow);
    // 不走 postMessage 全量重渲,滚动位置不重置;滚动条按内容总高。
    // RUST-384 批B:状态/前缀/定位文案经 toJsonForScript 注入(JS 镜像同构)。
    const STATUS_APPLIED = ${toJsonForScript(t.statusApplied)};
    const STATUS_FAILED = ${toJsonForScript(t.statusFailed)};
    const STATUS_SENT = ${toJsonForScript(t.statusSentUnverified)};
    const SENT_PREFIX = ${toJsonForScript(t.sentModulePrefix)};
    const LOCATE_PREFIX = ${toJsonForScript(t.locateFilePrefix)};
    const ROW_TITLE = ${toJsonForScript(t.rowTitle)};
    const DEFAULT_TARGET = ${toJsonForScript(t.defaultTarget)};
    const DEFAULT_ROOT = ${toJsonForScript(t.defaultRoot)};
    const DATA = ${virtualData};
    const ROW_H = ${virtualize.rowHeightPx};
    const OVERSCAN = ${virtualize.overscanRows};
    const list = document.getElementById('vlist');
    const topSp = document.getElementById('vtop');
    const botSp = document.getElementById('vbot');
    const vbody = document.getElementById('vbody');
    const escJs = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const statusLabelJs = (status) => status === 'applied' ? STATUS_APPLIED : status === 'failed' ? STATUS_FAILED : STATUS_SENT;
    const rowHtml = (entry) => {
      const moduleCell = entry.requestModule !== entry.fullModule && entry.fullModule.length > 0
        ? escJs(entry.fullModule) + '<span class="req">' + escJs(SENT_PREFIX) + escJs(entry.requestModule) + '</span>'
        : escJs(entry.fullModule || entry.requestModule);
      const fileName = entry.fileUri.split('/').pop();
      const hashCell = entry.hash
        ? '<code title="' + escJs(entry.hash) + '">' + escJs(entry.hash.slice(0, 12)) + '…</code>'
        : '';
      const rowLabel = escJs(LOCATE_PREFIX) + escJs(entry.fileUri.split('/').pop());
      // Keyboard Enter/Space is handled by the body-level delegated listener
      // (inline handler attributes are blocked by the nonce CSP).
      return '<tr data-file="' + escJs(entry.fileUri) + '" tabindex="0" aria-label="' + rowLabel + '" title="' + escJs(ROW_TITLE) + '">' +
        '<td class="module">' + moduleCell + '</td>' +
        '<td><code title="' + escJs(entry.fileUri) + '">' + escJs(fileName) + '</code></td>' +
        '<td>' + escJs(entry.rootId && entry.rootId.length > 0 ? entry.rootId : DEFAULT_ROOT) + '</td>' +
        '<td>' + escJs(entry.targetId.length > 0 ? entry.targetId : DEFAULT_TARGET) + '</td>' +
        '<td>' + escJs(entry.trigger || '') + '</td>' +
        '<td class="st-' + entry.status + '">' + statusLabelJs(entry.status) + '</td>' +
        '<td>' + (entry.durationMs !== undefined ? entry.durationMs + 'ms' : '') + '</td>' +
        '<td>' + hashCell + '</td>' +
        '<td>' + escJs(new Date(entry.time).toISOString()) + '</td>' +
        '<td><code>' + escJs(entry.requestId) + '</code></td>' +
        '<td>' + (entry.errorSummary ? escJs(entry.errorSummary) : '') + '</td>' +
        '</tr>';
    };
    const windowFor = (scrollTop, viewportH, total) => {
      const first = Math.min(total, Math.max(0, Math.floor(scrollTop / ROW_H) - OVERSCAN));
      const last = Math.min(total, Math.ceil((scrollTop + viewportH) / ROW_H) + OVERSCAN);
      return { first: first, end: Math.max(first, last) };
    };
    const renderWindow = () => {
      const total = DATA.length;
      const w = windowFor(list.scrollTop, list.clientHeight, total);
      vbody.innerHTML = DATA.slice(w.first, w.end).map(rowHtml).join('');
      topSp.style.height = (w.first * ROW_H) + 'px';
      botSp.style.height = Math.max(0, (total - w.end) * ROW_H) + 'px';
    };
    list.addEventListener('scroll', renderWindow);
    renderWindow();`
    : ''
}
  </script>
</body>
</html>`;
}


/** Assembly options (injection facet; tests give in-memory doubles) */
export interface HotReloadHistoryViewOptions {
  core: HotReloadHistoryCore;
  /** Ledger record → module dual-name resolution facet (HR-MOD-011) */
  resolveNames: HotReloadNamesResolver;
  /** Feed page header state (as-is; defaults all empty strings) */
  feedStatus?: () => HotReloadFeedStatus;
  /** HR-UI-004 live queue snapshot (as-is; default=three empty queues, panel shows "(empty)") */
  pipelineQueue?: () => SavePipelineQueueSnapshot;
  /** Re-render throttle window ms (HR-UI-007; default 500) */
  refreshWindowMs?: number;
  /** Tree "recently updated" group row cap = panel paging page size (HR-UI-007; default 50) */
  pageSize?: number;
  /** Throttle timer (injected; default real setTimeout; tests give a fake clock) */
  timers?: { set(callback: () => void, ms: number): unknown; clear(handle: unknown): void };
  /** Persistence facet (HR-MOD-014; host adapts context.workspaceState; default not persisted) */
  persist?: {
    load(): unknown;
    save(entries: readonly HotReloadHistoryEntry[]): void;
  };
  /**
   * RUST-368 retention age limit ms (same value as the injected core's maxAgeMs; not enabled by default):
   * when enabled, evicts over-age rows after reload completes and before each ledger write (evicted rows only then write back to persistence).
   */
  maxAgeMs?: number;
}

/** Tree nodes: top-level group (recent/file/target/root)/key group (specific file/target/root)/history row */
type TreeNode =
  | { kind: 'group'; groupKind: 'recent' | 'file' | 'target' | 'root'; label: string }
  | { kind: 'keyGroup'; groupKind: 'file' | 'target' | 'root'; label: string; rows: HotReloadHistoryEntry[] }
  | { kind: 'entry'; entry: HotReloadHistoryEntry };

const isHistoryEntryShape = (value: unknown): value is HotReloadHistoryEntry => {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.requestId === 'string' &&
    typeof candidate.fullModule === 'string' &&
    typeof candidate.requestModule === 'string' &&
    typeof candidate.fileUri === 'string' &&
    typeof candidate.targetId === 'string' &&
    typeof candidate.time === 'number' &&
    (candidate.status === 'sent-unverified' || candidate.status === 'applied' || candidate.status === 'failed')
  );
};

/**
 * Assembly: tree (three groups) + search command + panel command + store.onRecord projection feed.
 * All handles go into context.subscriptions; returns the feed entry point (activate wiring).
 */
export function setupHotReloadHistoryView(
  context: vscode.ExtensionContext,
  opts: HotReloadHistoryViewOptions
): { handle(record: HotReloadDeliveryRecord): void; queueChanged(): void } {
  const timers = opts.timers ?? {
    set: (callback, ms) => setTimeout(callback, ms),
    clear: handle => clearTimeout(handle as ReturnType<typeof setTimeout>)
  };
  const refreshWindowMs = opts.refreshWindowMs ?? 500;
  const pageSize = opts.pageSize ?? 50;
  const feedStatus = opts.feedStatus ?? (() => ({ watchMode: '', target: '' }));
  // HR-UI-004 live queue surface: not injected = honestly empty queue (panel shows "(empty)"), no guessing
  const pipelineQueue =
    opts.pipelineQueue ??
    (() => ({ pending: [], previewHeld: [], wave: [] }) as SavePipelineQueueSnapshot);

  // Startup reload (HR-MOD-014): entries with mismatched shape are honestly dropped, no guessing or wholesale swallowing
  if (opts.persist) {
    const loaded = opts.persist.load();
    if (Array.isArray(loaded)) {
      for (const item of loaded) {
        if (isHistoryEntryShape(item)) {
          opts.core.record(item);
        }
      }
    }
  }

  // RUST-368 retention time limit: after reload completes, evict over-age rows per policy; write back only if evicted
  // (persisted store shrinks in sync, never grows unbounded). Not enabled (default) = no prune, pure core neutrality.
  if (opts.maxAgeMs !== undefined && opts.core.pruneExpired(Date.now()) > 0) {
    opts.persist?.save(opts.core.entries());
  }

  // HR-UI-007: tree view re-render throttle (queueChanged path) -- multiple events in the window refresh only once
  let pendingHandle: unknown = null;
  const cancelPending = (): void => {
    if (pendingHandle !== null) {
      timers.clear(pendingHandle);
      pendingHandle = null;
    }
  };

  // HR-UI-010: search filter state (changed by search command; applies to tree)
  // HR-UI-010/HR-STATE-007: search filter state (changed by search command; applies to tree). Hit =
  // any searchable text field contains the keyword (fullModule/requestModule/fileUri/targetId/
  // rootId/trigger/hash/errorCategory/errorSummary), case-insensitive; empty keyword = all.
  let treeFilterText = '';
  const treeEntries = (): readonly HotReloadHistoryEntry[] => {
    const all = opts.core.newestFirst();
    if (treeFilterText.length === 0) {
      return all;
    }
    const needle = treeFilterText.toLowerCase();
    return all.filter(entry =>
      [
        entry.fullModule,
        entry.requestModule,
        entry.fileUri,
        entry.targetId,
        entry.rootId ?? '',
        entry.trigger ?? '',
        entry.hash ?? '',
        entry.errorCategory ?? '',
        entry.errorSummary ?? ''
      ].some(field => field.toLowerCase().includes(needle))
    );
  };

  const emitter = new vscode.EventEmitter<TreeNode | undefined | null | void>();

  const treeProvider: vscode.TreeDataProvider<TreeNode> = {
    onDidChangeTreeData: emitter.event,
    getTreeItem(node: TreeNode): vscode.TreeItem {
      if (node.kind === 'entry') {
        const entry = node.entry;
        const item = new vscode.TreeItem(buildHistoryEntryLabel(entry));
        item.tooltip = buildHistoryEntryTooltipLines(entry).join('\n');
        item.description = `${entry.status}${entry.targetId.length > 0 ? ` · ${entry.targetId}` : ''}${entry.rootId && entry.rootId.length > 0 ? ` · ${entry.rootId}` : ''}`;
        // RUST-381 failed-click file location: tree row click opens file (command arg = row file path;
        // any row can be located, failed rows use the same action). Context menu forks by state: failed rows get
        // three actions "locate file / open log / retry" (contextValue fork, menu when relies on
        // viewItem distinction -- following the gitCommit precedent), non-failed rows keep the original contextValue.
        item.contextValue =
          entry.status === 'failed' ? 'kbengineHotReloadHistoryEntryFailed' : 'kbengineHotReloadHistoryEntry';
        item.command = {
          command: HOT_RELOAD_LOCATE_FILE_COMMAND,
          title: l10nText('Locate File'),
          arguments: [entry.fileUri]
        };
        return item;
      }
      const item = new vscode.TreeItem(node.label, vscode.TreeItemCollapsibleState.Expanded);
      item.description =
        node.kind === 'keyGroup'
          ? String(node.rows.length)
          : String(treeEntries().length);
      return item;
    },
    getChildren(node?: TreeNode): TreeNode[] {
      const entries = treeEntries();
      if (node === undefined) {
        return [
          { kind: 'group', groupKind: 'recent', label: l10nText('Recent') },
          { kind: 'group', groupKind: 'file', label: l10nText('By file') },
          { kind: 'group', groupKind: 'target', label: l10nText('By target') },
          { kind: 'group', groupKind: 'root', label: l10nText('By root') }
        ];
      }
      if (node.kind === 'group') {
        if (node.groupKind === 'recent') {
          return entries.slice(0, pageSize).map(entry => ({ kind: 'entry', entry }));
        }
        // file/target/root top-level groups -> key groups (dynamic grouping; same path with different target/root splits into rows)
        const grouped =
          node.groupKind === 'file'
            ? HotReloadHistoryCore.groupByFile([...entries])
            : node.groupKind === 'target'
              ? HotReloadHistoryCore.groupByTarget([...entries])
              : HotReloadHistoryCore.groupByRoot([...entries]);
        return [...grouped.entries()].map(([label, groupRows]) => ({
          kind: 'keyGroup' as const,
          groupKind: node.groupKind as 'file' | 'target' | 'root',
          label,
          rows: groupRows
        }));
      }
      if (node.kind === 'keyGroup') {
        return node.rows.map(entry => ({ kind: 'entry', entry }));
      }
      return [];
    }
  };

  const refresh = (): void => emitter.fire();
  const scheduleRefresh = (): void => {
    if (pendingHandle !== null) {
      return;
    }
    pendingHandle = timers.set(() => {
      pendingHandle = null;
      refresh();
      postQueue();
    }, refreshWindowMs);
  };

  // RUST-372 (HR-STATE-012): event store/UI update batch rate limit -- ledger event path
  // (handle) passes leading + trailing window: leading writes ledger immediately, panel open re-renders immediately (keeping
  // the "immediate re-render while panel open" semantics); subsequent events in window only set dirty and merge, at window end by
  // branch add frame -- tree fires as usual along existing merge-window semantics (leading only writes ledger, no fire), panel open then
  // dirty only adds trailing frame (leading already rendered, avoiding a second full render right at window end). Under storm (thousands of events/
  // sec) each window does at most leading + trailing 2 full renders + 2 full serialization ledger writes, no longer per-event
  // amplified to 1000 complete UI renders.
  let flushHandle: unknown = null;
  let flushDirty = false;
  const scheduleFlush = (): void => {
    if (flushHandle !== null) {
      flushDirty = true;
      return;
    }
    // RUST-368 retention time limit: evict over-age rows per policy before writing ledger (advancing with new record time,
    // one leading ledger write is enough -- trailing frame in window only adds render, row time unchanged).
    if (opts.maxAgeMs !== undefined) {
      opts.core.pruneExpired(Date.now());
    }
    opts.persist?.save(opts.core.entries());
    if (panelState.panel !== null) {
      renderPanel();
    }
    flushHandle = timers.set(() => {
      flushHandle = null;
      if (panelState.panel !== null) {
        // Panel open: leading already rendered immediately, only add one frame reading latest state if subsequent events in window
        if (!flushDirty) {
          return;
        }
        flushDirty = false;
        opts.persist?.save(opts.core.entries());
        renderPanel();
        return;
      }
      // Tree: leading only writes ledger (no per-event fire in window), window end fires as usual for merged refresh
      flushDirty = false;
      opts.persist?.save(opts.core.entries());
      refresh();
      postQueue();
    }, refreshWindowMs);
  };

  // Restricted host (fake-vscode has no createTreeView) degrades to registerTreeDataProvider
  if (typeof vscode.window.createTreeView === 'function') {
    const treeView = vscode.window.createTreeView('kbengine.hotReloadHistory', { treeDataProvider: treeProvider });
    context.subscriptions.push(treeView);
  } else {
    const registration = vscode.window.registerTreeDataProvider('kbengine.hotReloadHistory', treeProvider);
    context.subscriptions.push(registration);
  }

  const searchCommand = vscode.commands.registerCommand(HOT_RELOAD_HISTORY_SEARCH_COMMAND, async () => {
    const input = await vscode.window.showInputBox({
      prompt: l10nText('Filter hot reload history by module name (fullModule substring; leave empty to clear)'),
      value: treeFilterText
    });
    if (input === undefined) {
      return;
    }
    treeFilterText = input.trim();
    refresh();
  });
  context.subscriptions.push(searchCommand);

  // HR-STATE-011 clear-history: clear delivery history (memory + persistence together; empty history honestly reports empty,
  // not pretending it was cleared). Core has no persistence knowledge, clearing to disk is this assembly surface's job (persist.save
  // empty array); if persist not injected (test double surface) only clear memory.
  const clearCommand = vscode.commands.registerCommand(HOT_RELOAD_HISTORY_CLEAR_COMMAND, () => {
    const had = opts.core.size();
    if (had === 0) {
      void vscode.window.showInformationMessage(l10nText('Hot reload history is already empty'));
      return;
    }
    opts.core.clear();
    opts.persist?.save([]);
    refresh();
    postQueue();
    void vscode.window.showInformationMessage(
      l10nText('Cleared hot reload history ({count} entries)', { count: had })
    );
  });
  context.subscriptions.push(clearCommand);

  // RUST-381 failed-click file location: history row/tree row click opens file (missing path honestly errors,
  // open failure honestly errors -- not silently swallowed).
  const locateCommand = vscode.commands.registerCommand(
    HOT_RELOAD_LOCATE_FILE_COMMAND,
    async (file: unknown): Promise<void> => {
      if (typeof file !== 'string' || file.length === 0) {
        void vscode.window.showErrorMessage(l10nText('Locate file: missing path'));
        return;
      }
      try {
        await vscode.window.showTextDocument(vscode.Uri.file(file));
      } catch (error) {
        void vscode.window.showErrorMessage(
          l10nText('Cannot open file {file}: {error}', {
            file,
            error: error instanceof Error ? error.message : String(error)
          })
        );
      }
    }
  );
  context.subscriptions.push(locateCommand);

  // RUST-368 export-history: all rows go through buildHistoryExport whitelist redaction then JSON
  // to disk (HTTP body/header/token do not enter export). Empty history honestly reports empty and writes no junk file;
  // cancel = honestly write nothing; write failure honestly errors (atomic write, no half file left).
  const exportCommand = vscode.commands.registerCommand(
    HOT_RELOAD_HISTORY_EXPORT_COMMAND,
    async (): Promise<void> => {
      const entries = opts.core.entries();
      if (entries.length === 0) {
        void vscode.window.showInformationMessage(l10nText('Hot reload history is already empty'));
        return;
      }
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const defaultName = `hot-reload-history-${stamp}.json`;
      const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      const uri = await vscode.window.showSaveDialog({
        ...(root !== undefined ? { defaultUri: vscode.Uri.file(path.join(root, defaultName)) } : {}),
        filters: { JSON: ['json'] }
      });
      if (uri === undefined) {
        return;
      }
      try {
        writeFileAtomic(
          uri.fsPath,
          JSON.stringify(buildHistoryExport(entries, { exportedAt: Date.now() }), null, 2)
        );
        void vscode.window.showInformationMessage(
          l10nText('Exported hot reload history (redacted, {count} entries) to {path}', {
            count: entries.length,
            path: uri.fsPath
          })
        );
      } catch (error) {
        void vscode.window.showErrorMessage(
          l10nText('Failed to export hot reload history: {error}', {
            error: error instanceof Error ? error.message : String(error)
          })
        );
      }
    }
  );
  context.subscriptions.push(exportCommand);

  // Panel state (HR-UI-010 filter + HR-UI-007 pagination)
  const panelState: { state: HotReloadHistoryPanelState | null; panel: vscode.WebviewPanel | null } = {
    state: null,
    panel: null
  };
  const postQueue = (): void => {
    void panelState.panel?.webview.postMessage({
      type: 'queueChanged',
      rows: renderQueueRows(pipelineQueue(), strings(resolvePanelLocale()).hotReloadHistory)
    });
  };
  const renderPanel = (): void => {
    const state = panelState.state;
    const panel = panelState.panel;
    if (state === null || panel === null) {
      return;
    }
    const locale = resolvePanelLocale();
    const filtered = opts.core.filter(state.filter);
    const newestFirst = [...filtered].reverse();
    const visibleCount = state.page * pageSize;
    const rows = newestFirst.slice(0, visibleCount);
    panel.webview.html = renderHistoryPanelHtml({
      state,
      rows,
      total: filtered.length,
      hasMore: rows.length < filtered.length,
      pageSize,
      queue: pipelineQueue(),
      virtualize: {
        rowHeightPx: VIRTUAL_ROW_HEIGHT_PX,
        viewportHeightPx: VIRTUAL_VIEWPORT_HEIGHT_PX,
        overscanRows: VIRTUAL_OVERSCAN_ROWS
      },
      t: strings(locale).hotReloadHistory,
      lang: htmlLang(locale)
    });
  };
  const panelCommand = vscode.commands.registerCommand(HOT_RELOAD_HISTORY_PANEL_COMMAND, () => {
    panelState.state = { feedStatus: feedStatus(), filter: {}, page: 1 };
    panelState.panel = vscode.window.createWebviewPanel(
      'kbengineHotReloadHistory',
      strings(resolvePanelLocale()).hotReloadHistory.title,
      vscode.ViewColumn.Beside,
      { enableScripts: true }
    );
    panelState.panel.webview.onDidReceiveMessage(message => {
      if (panelState.state === null) {
        return;
      }
      if (message?.type === 'queueReady') {
        postQueue();
        return;
      }
      if (message?.type === 'filter') {
        const fullModuleContains =
          typeof message.fullModuleContains === 'string' ? message.fullModuleContains.trim() : '';
        const targetId = typeof message.targetId === 'string' ? message.targetId.trim() : '';
        // HR-UI-014 workspace root filter: same targetId measure (exact equality, wrong value is just zero hits)
        const rootId = typeof message.rootId === 'string' ? message.rootId.trim() : '';
        const status =
          message.status === 'sent-unverified' || message.status === 'applied' || message.status === 'failed'
            ? (message.status as HotReloadHistoryStatus)
            : undefined;
        // HR-STATE-007 trigger source filter: literal from webview used as-is (exact match, wrong value
        // is just zero hits, not pretending to match some other source)
        const trigger = typeof message.trigger === 'string' ? message.trigger.trim() : '';
        // Error category is an enum field: values outside the seven categories are ignored (no forging a nonexistent category)
        const errorCategory =
          typeof message.errorCategory === 'string' && message.errorCategory in HOT_RELOAD_ERROR_REASON_LABELS
            ? (message.errorCategory as HotReloadErrorReason)
            : undefined;
        panelState.state = {
          ...panelState.state,
          page: 1,
          filter: {
            ...(fullModuleContains.length > 0 ? { fullModuleContains } : {}),
            ...(targetId.length > 0 ? { targetId } : {}),
            ...(rootId.length > 0 ? { rootId } : {}),
            ...(status !== undefined ? { status } : {}),
            ...(trigger.length > 0 ? { trigger } : {}),
            ...(errorCategory !== undefined ? { errorCategory } : {})
          }
        };
        renderPanel();
        return;
      }
      if (message?.type === 'loadMore') {
        panelState.state = { ...panelState.state, page: panelState.state.page + 1 };
        renderPanel();
        return;
      }
      // RUST-381 failed-click file location: webview row click passes back file path -> opens file
      if (message?.type === 'openFile') {
        void vscode.commands.executeCommand(HOT_RELOAD_LOCATE_FILE_COMMAND, message.file);
      }
    }, undefined, context.subscriptions);
    panelState.panel.onDidDispose(() => {
      // HR-UI-012: panel close does not stop service -- only clears panel reference, feed/tree keep driving as usual
      panelState.panel = null;
      panelState.state = null;
    }, undefined, context.subscriptions);
    renderPanel();
  });
  context.subscriptions.push(panelCommand);

  // Lifecycle (HR-UI-012): deactivate goes through subscriptions.dispose to clear throttle clock
  context.subscriptions.push({
    dispose: (): void => {
      cancelPending();
      if (flushHandle !== null) {
        timers.clear(flushHandle);
        flushHandle = null;
      }
    }
  });

  return {
    queueChanged: (): void => {
      if (panelState.panel !== null) {
        scheduleRefresh();
      }
    },
    handle: (record: HotReloadDeliveryRecord): void => {
      // Ledger record enters store immediately (O(1)), render/ledger write/tree refresh all go through batch window (RUST-372)
      opts.core.record(translateDeliveryRecord(record, opts.resolveNames));
      scheduleFlush();
    }
  };
}
