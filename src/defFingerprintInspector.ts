//! HR-HASH-007/008 wiring batch: the def fingerprint Inspector + change-triggered three-way verdict.
//!
//! - **Inspector (HR-HASH-007)**: command kbengine.def.fingerprintInspector —
//!   the active editor must be a .def; the full path, the three value kinds (fileHash/semantic fingerprint/engine face),
//!   the algorithm and versions (the resolveFingerprintProfile profile + DEF_FINGERPRINT_SPEC_VERSION
//!   + the plugin API version), the computation time, the read-face provenance, a copy button (a single-panel
//!   webview, reusing the existing createWebviewPanel pattern, no new framework).
//! - **Change trigger (HR-HASH-008)**: a .def save event -> the ledger's last snapshot vs the current
//!   snapshot, a three-way verdict (fileChanged/semanticChanged/appliedConsistency) -> the conclusion lands
//!   in the "KBEngine Def analysis" channel (merged under the same name as defMd5Check); first sight only stores a baseline, no verdict.
//! - **VFS byte reuse (HR-HASH-002)**: the read face goes through readSharedFileSnapshot (open
//!   buffers first, unsaved buffers enter the fingerprint), the provenance label enters the panel/ledger
//!   honestly; the file is never re-read separately for UI display.
//! - **The applied dimension's honest boundary**: def files have no per-file runtime receipt (the receipt
//!   registry only collects hot-reload .py faces); the three-way verdict's applied path honestly says
//!   unknown + names the reason; the workspace closure MD5 and SDK stamping are another account (the
//!   defMd5Check command face) — if a recent check result exists the panel displays it verbatim with its
//!   timestamp, never posing as a per-file applied conclusion.

import * as path from 'path';
import * as vscode from 'vscode';
import { hashDefContent } from './backend/hotReloadDefHash';
import { DEF_FINGERPRINT_SPEC_VERSION, semanticFingerprintReport } from './backend/hotReloadDefStructure';
import { resolveFingerprintProfile, type FingerprintProfile } from './backend/hotReloadFingerprintCompare';
import {
  DefFingerprintLedger,
  evaluateDefFingerprint,
  type DefAppliedDigestInput,
  type DefFingerprintLedgerStorage,
  type DefFingerprintSnapshot
} from './backend/hotReloadDefFingerprintLedger';
import { FingerprintStats } from './backend/hotReloadFingerprintStats';
import type { FingerprintTriVerdict } from './backend/hotReloadFingerprintCompare';
import { HOT_RELOAD_PLUGIN_API_VERSION } from './backend/hotReloadPluginApi';
import { readSharedFileSnapshot } from './sharedFileSnapshot';
import { DEF_MD5_CHANNEL_NAME, type DefMd5CheckOutcome } from './defMd5Check';

export const DEF_FINGERPRINT_INSPECTOR_COMMAND = 'kbengine.def.fingerprintInspector';

/** Orchestration dependencies (the injection face; tests pass in-memory doubles, the default goes through the real channel) */
export interface DefFingerprintDeps {
  /** The read face: open buffer first (document)/disk backfill (disk); neither -> null */
  readSnapshot: (fsPath: string) => { content: string; source: 'document' | 'disk' } | null;
  /** Computation time (epoch ms) */
  now: () => number;
  /** The latest engine stamp check result (closure MD5 + SDK stamping; none = honestly absent, the panel never poses) */
  lastMd5Check: () => DefMd5CheckOutcome | null;
}

/** Default dependency: the readSharedFileSnapshot adapter (the VFS byte-reuse face) */
export function defaultDefFingerprintDeps(lastMd5Check: () => DefMd5CheckOutcome | null): DefFingerprintDeps {
  return {
    readSnapshot: fsPath => {
      const snapshot = readSharedFileSnapshot(fsPath);
      return snapshot === null ? null : { content: snapshot.content, source: snapshot.source };
    },
    now: Date.now,
    lastMd5Check
  };
}

/** Current snapshot production: read-face bytes -> fileHash + semantic fingerprint + timing; unreadable -> null (honestly absent) */
export function computeDefFingerprintSnapshot(
  deps: DefFingerprintDeps,
  fsPath: string
): DefFingerprintSnapshot | null {
  const read = deps.readSnapshot(fsPath);
  if (read === null) {
    return null;
  }
  const started = deps.now();
  const fileHash = hashDefContent(read.content);
  const semantic = semanticFingerprintReport(read.content);
  const finished = deps.now();
  return {
    fileHash: fileHash.digest,
    byteLength: fileHash.byteLength,
    semanticHash: semantic.hash,
    source: read.source,
    at: finished,
    durationMs: Math.max(0, finished - started)
  };
}

/** The applied dimension's live input: no per-file receipt face = not passed in (unknown with the reason named, never posed) */
const appliedInput = (): DefAppliedDigestInput | undefined => undefined;

/** Change-trigger verdict: the last snapshot vs the current snapshot's three-way conclusion (first sight = unknown + the first-sight reason) */
export function evaluateDefFingerprintChange(
  ledger: DefFingerprintLedger,
  fsPath: string,
  current: DefFingerprintSnapshot,
  applied?: DefAppliedDigestInput
): { last: DefFingerprintSnapshot | null; verdict: FingerprintTriVerdict } {
  const last = ledger.last(fsPath);
  const verdict = evaluateDefFingerprint(last, current, applied ?? appliedInput());
  ledger.record(fsPath, current);
  return { last, verdict };
}

/** The honest wording of three-way verdict lines (unknown always carries a reason) */
const verdictFace = (state: 'changed' | 'unchanged' | 'unknown', reason?: string): string =>
  state === 'unknown' ? `未知(${reason ?? '原因未提供'})` : state === 'changed' ? '有变化' : '无变化';

/**
 * Reason placement: compareFingerprints' reasons queue in file->semantic->applied
 * order and are consumed per face (only an unknown face takes one); leftovers stay as
 * the applied tail, never guessed position by position.
 */
const attributeReasons = (
  verdict: FingerprintTriVerdict
): { fileReason?: string; semanticReason?: string } => {
  const queue = [...verdict.reasons];
  const take = (state: 'changed' | 'unchanged' | 'unknown'): string | undefined =>
    state === 'unknown' ? queue.shift() : undefined;
  return { fileReason: take(verdict.fileChanged), semanticReason: take(verdict.semanticChanged) };
};

/** Plain-text report (line-by-line assertable in the "KBEngine Def analysis" channel) */
export function renderFingerprintReport(input: {
  fsPath: string;
  snapshot: DefFingerprintSnapshot;
  verdict: FingerprintTriVerdict;
  profile: FingerprintProfile;
  md5Check: DefMd5CheckOutcome | null;
}): string {
  const lines: string[] = [];
  lines.push(`def 指纹详情: ${input.fsPath}`);
  lines.push(`fileHash (sha256): ${input.snapshot.fileHash}(${input.snapshot.byteLength} 字节)`);
  lines.push(
    input.snapshot.semanticHash === null
      ? '语义指纹: 解析失败(null;不猜不补)'
      : `语义指纹: ${input.snapshot.semanticHash}(${DEF_FINGERPRINT_SPEC_VERSION})`
  );
  lines.push(`读面来源: ${input.snapshot.source === 'document' ? '打开缓冲区(VFS 已有字节复用,未重读磁盘)' : '磁盘补载'}`);
  lines.push(`计算耗时: ${input.snapshot.durationMs} ms`);
  lines.push(`算法档案(HR-HASH-006): ${input.profile.label}${input.profile.negotiated ? '(已协商)' : '(未协商,如实 not available)'}`);
  lines.push(`插件 API 版本: ${HOT_RELOAD_PLUGIN_API_VERSION}`);
  const attributed = attributeReasons(input.verdict);
  lines.push(`三路判定: file=${verdictFace(input.verdict.fileChanged, attributed.fileReason)} | semantic=${verdictFace(input.verdict.semanticChanged, attributed.semanticReason)} | applied=${input.verdict.appliedConsistency}`);
  for (const reason of input.verdict.reasons) {
    lines.push(`判定备注: ${reason}`);
  }
  if (input.md5Check === null) {
    lines.push('工作区闭包面: 未运行引擎盖章核查(kbengine.def.checkEngineMd5 显式核查,不随面板补算)');
  } else {
    lines.push(
      `工作区闭包面(另账,最近核查): ${input.md5Check.workspaceMd5 === null ? 'MD5 未知(Rust 不可用)' : input.md5Check.workspaceMd5};SDK 盖章 ${input.md5Check.stamps.length} 处`
    );
    // RUST-404: the compatibility conclusion is displayed from another account (same source as the checkEngineMd5 channel; without real engine
    // evidence it explicitly says unavailable — spec-derived results never pose as synced).
    lines.push(`引擎兼容性(另账): ${input.md5Check.compatibility.reason}`);
  }
  return lines.join('\n');
}

/** The three-way verdict conclusion line (the change-trigger channel face, one line per event; unknown faces carry the placement reason) */
export function renderFingerprintChangeLine(fsPath: string, verdict: FingerprintTriVerdict, firstSeen: boolean): string {
  if (firstSeen) {
    return `def 指纹首见(只存底): ${path.basename(fsPath)}`;
  }
  const { fileReason, semanticReason } = attributeReasons(verdict);
  const parts = [
    `file=${verdictFace(verdict.fileChanged, fileReason)}`,
    `semantic=${verdictFace(verdict.semanticChanged, semanticReason)}`,
    `applied=${verdict.appliedConsistency}`
  ];
  const reasons = verdict.reasons.length > 0 ? ` | ${verdict.reasons.join('; ')}` : '';
  return `def 指纹变更判定: ${path.basename(fsPath)} | ${parts.join(' | ')}${reasons}`;
}

/** The Inspector panel body (a plain string, single column; the copy button postMessages back to the assembly to reach the clipboard) */
export function renderInspectorHtml(input: {
  fsPath: string;
  snapshot: DefFingerprintSnapshot;
  verdict: FingerprintTriVerdict;
  profile: FingerprintProfile;
  md5Check: DefMd5CheckOutcome | null;
}): string {
  const esc = (text: string): string =>
    text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const row = (label: string, value: string, copyValue?: string): string => `
    <tr>
      <th>${esc(label)}</th>
      <td><code>${esc(value)}</code>${
        copyValue
          ? `<button class="copy" data-copy="${esc(copyValue)}">复制</button>`
          : ''
      }</td>
    </tr>`;
  const applied = input.verdict.appliedConsistency;
  const attributedHtml = attributeReasons(input.verdict);
  return `<!DOCTYPE html>
<html>
<head><meta charset="UTF-8"><style>
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 12px; }
  table { border-collapse: collapse; width: 100%; }
  th, td { text-align: left; padding: 6px 10px; border-bottom: 1px solid var(--vscode-panel-border); vertical-align: top; }
  th { color: var(--vscode-descriptionForeground); white-space: nowrap; }
  code { word-break: break-all; }
  button.copy { margin-left: 8px; }
  ul { margin: 4px 0; padding-left: 20px; }
</style></head>
<body>
  <h2>def 指纹详情(HR-HASH-007)</h2>
  <table>
    ${row('完整路径', input.fsPath)}
    ${row('fileHash (sha256)', input.snapshot.fileHash, input.snapshot.fileHash)}
    ${row('字节数', String(input.snapshot.byteLength))}
    ${row(
      '语义指纹',
      input.snapshot.semanticHash === null ? '(解析失败,如实 null)' : input.snapshot.semanticHash,
      input.snapshot.semanticHash === null ? undefined : input.snapshot.semanticHash
    )}
    ${row('指纹规格', DEF_FINGERPRINT_SPEC_VERSION)}
    ${row('算法档案', `${input.profile.label}${input.profile.negotiated ? '(已协商)' : '(未协商)'}`)}
    ${row('插件 API 版本', HOT_RELOAD_PLUGIN_API_VERSION)}
    ${row('读面来源', input.snapshot.source === 'document' ? '打开缓冲区(VFS 已有字节复用)' : '磁盘补载')}
    ${row('计算耗时', `${input.snapshot.durationMs} ms`)}
    ${row('fileHash 对比上次', verdictFace(input.verdict.fileChanged, attributedHtml.fileReason))}
    ${row('语义指纹对比上次', verdictFace(input.verdict.semanticChanged, attributedHtml.semanticReason))}
    ${row('引擎已应用 Digest', applied)}
  </table>
  ${input.verdict.reasons.length > 0 ? `<h3>判定备注</h3><ul>${input.verdict.reasons.map(reason => `<li>${esc(reason)}</li>`).join('')}</ul>` : ''}
  <h3>工作区闭包面(另账)</h3>
  ${
    input.md5Check === null
      ? '<p>未运行引擎盖章核查(kbengine.def.checkEngineMd5 显式核查,不随面板补算)。</p>'
      : `<p>闭包 MD5: ${input.md5Check.workspaceMd5 === null ? '未知(Rust 不可用)' : `<code>${esc(input.md5Check.workspaceMd5)}</code>`};SDK 盖章 ${input.md5Check.stamps.length} 处。</p><p>引擎兼容性: ${esc(input.md5Check.compatibility.reason)}</p>`
  }
  <script>
    const vscode = acquireVsCodeApi();
    document.querySelectorAll('button.copy').forEach(button => {
      button.addEventListener('click', () => { vscode.postMessage({ type: 'copy', value: button.dataset.copy }); });
    });
  </script>
</body>
</html>`;
}

const inspectorChannels = new WeakMap<vscode.ExtensionContext, vscode.OutputChannel>();

function ensureInspectorChannel(context: vscode.ExtensionContext): vscode.OutputChannel {
  let channel = inspectorChannels.get(context);
  if (!channel) {
    channel = vscode.window.createOutputChannel(DEF_MD5_CHANNEL_NAME);
    context.subscriptions.push(channel);
    inspectorChannels.set(context, channel);
  }
  return channel;
}

/**
 * Assembly: commands (active editor must be a .def -> snapshot -> ledger verdict ->
 * panel + channel) + the save trigger (a .def save -> verdict -> one channel line).
 * The ledger and command handles ride on context.subscriptions.
 */
export function setupDefFingerprintInspector(
  context: vscode.ExtensionContext,
  opts: {
    deps?: DefFingerprintDeps;
    onConclusion?: (line: string) => void;
    /** The RUST-401 persistence face; default = context.workspaceState (Memento-structure compatible) */
    storage?: DefFingerprintLedgerStorage;
    /** The RUST-403 incremental statistics; default = an internal instance of this assembly (lifecycle bound to the assembly) */
    stats?: FingerprintStats;
  } = {}
): { ledger: DefFingerprintLedger; stats: FingerprintStats } {
  const deps = opts.deps ?? defaultDefFingerprintDeps(() => null);
  const stats = opts.stats ?? new FingerprintStats();
  const ledger = new DefFingerprintLedger(opts.storage ?? context.workspaceState);
  // The channel is created lazily (same criteria as defMd5Check): zero cost at activation, and the assembly
  // period does not race to create the same-name channel that the "first same-name channel" assertion face would see as an empty shell.
  const channel = (): vscode.OutputChannel => ensureInspectorChannel(context);
  const reportFor = (fsPath: string): {
    snapshot: DefFingerprintSnapshot;
    verdict: FingerprintTriVerdict;
    firstSeen: boolean;
  } | null => {
    const snapshot = computeDefFingerprintSnapshot(deps, fsPath);
    if (snapshot === null) {
      return null;
    }
    // RUST-403: the change-trigger face does the accounting per computation (bytes + recomputed file count); the display face (CodeLens)
    // reads the baseline without recomputing and never enters this account — the statistics criteria = the trigger face's incremental workload.
    stats.recordCompute(snapshot.byteLength);
    const { last, verdict } = evaluateDefFingerprintChange(ledger, fsPath, snapshot);
    return { snapshot, verdict, firstSeen: last === null };
  };
  const command = vscode.commands.registerCommand(DEF_FINGERPRINT_INSPECTOR_COMMAND, async () => {
    const editor = vscode.window.activeTextEditor;
    const fsPath = editor?.document.uri.fsPath ?? '';
    if (fsPath === '' || !fsPath.endsWith('.def')) {
      void vscode.window.showInformationMessage('打开一个 .def 文件后再次执行「查看 Def 指纹详情」');
      return;
    }
    const outcome = reportFor(fsPath);
    if (outcome === null) {
      void vscode.window.showInformationMessage('def 指纹详情:文件不可读(已删除或双面皆无),无从展示');
      return;
    }
    const profile = resolveFingerprintProfile();
    const md5Check = deps.lastMd5Check();
    const reportInput = { fsPath, snapshot: outcome.snapshot, verdict: outcome.verdict, profile, md5Check };
    channel().appendLine(renderFingerprintReport(reportInput));
    const panel = vscode.window.createWebviewPanel(
      'kbengineDefFingerprint',
      `def 指纹: ${path.basename(fsPath)}`,
      vscode.ViewColumn.Beside,
      { enableScripts: true }
    );
    panel.webview.onDidReceiveMessage(message => {
      if (message?.type === 'copy' && typeof message.value === 'string') {
        void vscode.env.clipboard.writeText(message.value);
      }
    }, undefined, context.subscriptions);
    panel.webview.html = renderInspectorHtml(reportInput);
  });
  context.subscriptions.push(command);
  const saveSubscription = vscode.workspace.onDidSaveTextDocument(document => {
    const fsPath = document.uri.fsPath;
    if (!fsPath.endsWith('.def')) {
      return;
    }
    const outcome = reportFor(fsPath);
    if (outcome === null) {
      return;
    }
    const line = renderFingerprintChangeLine(fsPath, outcome.verdict, outcome.firstSeen);
    channel().appendLine(line);
    opts.onConclusion?.(line);
  });
  context.subscriptions.push(saveSubscription);
  return { ledger, stats };
}
