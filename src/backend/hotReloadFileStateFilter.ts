/**
 * Filter-by-state command (IDE-HOT-100 §3.4): "see what changed but is not
 * reloaded yet" = a filtered view of DIRTY ∪ SENT. Walks the known keys
 * (ledger records ∪ session baseline register ∪ blocked set), filters each
 * key to the attention set through filesByState, and reports to the
 * "KBEngine hot reload" channel. FAILED / RESTART_REQUIRED each have their
 * own dedicated side and are not mixed into this filter.
 */

import type { HotReloadTargetStateStore } from './hotReloadTargetState';
import {
  HOT_RELOAD_ATTENTION_STATES,
  type HotReloadFileStateMachine,
  type HotReloadFileStateView
} from './hotReloadFileState';
import { formatHotReloadTime } from '../hotReloadStatus';

/** Attention report rendering: header counts + per file state / first 12 chars of the baseline / details; empty = honestly none */
export function renderHotReloadAttentionReport(views: HotReloadFileStateView[]): string {
  if (views.length === 0) {
    return '无「已修改未重载/已发送待回执」文件(全部已生效或未跟踪)';
  }
  const lines = [`热更待处理(改动未重载): ${views.length} 个文件`];
  for (const view of views) {
    const parts = [`${view.file} → ${view.state}`];
    if (view.baselineDigest !== undefined) {
      parts.push(`基线 ${view.baselineDigest.slice(0, 12)}…`);
    }
    if (view.updatedAt !== undefined) {
      parts.push(`上次 ${formatHotReloadTime(view.updatedAt)}`);
    }
    const tail = view.reason ?? view.annotation ?? view.detail;
    if (tail !== undefined) {
      parts.push(tail);
    }
    lines.push(parts.join(' | '));
  }
  return lines.join('\n');
}

/** Display side injection: log block + open channel; tests use a fake of the same shape */
export interface HotReloadFileStateFilterView {
  logBlock(text: string): void;
  show(): void;
}

export interface HotReloadFileStateFilterDeps {
  readonly stateMachine: HotReloadFileStateMachine;
  readonly ledger: HotReloadTargetStateStore;
  /** Read the current content of a file (unreadable = undefined) */
  readFileContent(file: string): string | undefined | Promise<string | undefined>;
}

/** Command body: walk the known keys, filter the attention set, report to the channel; no known keys = honestly nothing pending */
export async function runHotReloadFileStateFilterCommand(
  deps: HotReloadFileStateFilterDeps,
  view: HotReloadFileStateFilterView
): Promise<void> {
  const keys = deps.stateMachine.knownKeys(deps.ledger);
  const all: HotReloadFileStateView[] = [];
  for (const key of keys) {
    const views = await deps.stateMachine.filesByState(
      deps.ledger,
      key,
      HOT_RELOAD_ATTENTION_STATES,
      deps.readFileContent
    );
    all.push(...views);
  }
  view.logBlock(renderHotReloadAttentionReport(all));
  view.show();
}

/** Per-file state detail rendering: one line per target (the same file across targets keeps its own state, not merged); no target = honestly none */
export function renderHotReloadFileStateDetail(file: string, views: HotReloadFileStateView[]): string {
  if (views.length === 0) {
    return `文件无热更状态(无目标关联): ${file}`;
  }
  const lines = [`热更状态(${file}): ${views.length} 个目标`];
  for (const view of views) {
    const parts = [`${view.state}`];
    if (view.baselineDigest !== undefined) {
      parts.push(`基线 ${view.baselineDigest.slice(0, 12)}…`);
    }
    if (view.updatedAt !== undefined) {
      parts.push(`上次 ${formatHotReloadTime(view.updatedAt)}`);
    }
    if (view.attempt !== undefined) {
      parts.push(`发送 #${view.attempt}`);
    }
    const tail = view.reason ?? view.annotation ?? view.detail;
    if (tail !== undefined) {
      parts.push(tail);
    }
    lines.push(parts.join(' | '));
  }
  return lines.join('\n');
}

/** Status lens click: writes the cross-target state detail of one file; file outside the workspace root / no target = honest explanation */
export async function runShowHotReloadFileStateCommand(
  deps: HotReloadFileStateFilterDeps & {
    resolveRootId(file: string): string | null;
    targetsForRoot(rootId: string): string[] | Promise<string[]>;
  },
  view: HotReloadFileStateFilterView,
  file: string
): Promise<void> {
  const rootId = deps.resolveRootId(file);
  if (rootId === null) {
    view.logBlock(`文件不在工作区根内,无热更状态: ${file}`);
    view.show();
    return;
  }
  const targets = await deps.targetsForRoot(rootId);
  const content = await deps.readFileContent(file);
  const states: HotReloadFileStateView[] = [];
  for (const targetId of targets) {
    states.push(deps.stateMachine.derive(deps.ledger, { rootId, targetId }, file, content));
  }
  view.logBlock(renderHotReloadFileStateDetail(file, states));
  view.show();
}
