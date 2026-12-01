/**
 * Profile health summary (IDE-PRJ-009): six kinds of health problems of the active profile (resolved via the
 * PRJ-010 stable ID) -- missing engine repo path / missing interpreter / missing language service / root ambiguity /
 * index stalled / index switch disabled -- each with a concrete navigation entry (command id or setting key); the
 * summary command lists them one by one, selecting jumps to the entry, Esc only looks without jumping. Judgement
 * reuses the existing single sources: engine/interpreter/root only check existence and recorded facts, the
 * language service goes through the PRJ-005 three-state decision (collectPythonServiceFacts same-source
 * collection), the index state goes through IndexScheduler.getStatus same-source counting (RUST-187),
 * index switch disabled = the user turned off key scanning (RUST-229), related results partially unavailable
 * honestly registered. Without an
 * active profile it says so honestly; all healthy means no nagging.
 */

import * as fs from 'fs';
import * as vscode from 'vscode';
import { resolveActiveProfile } from './activeProfile';
import type { ProjectProfile } from './projectProfiles';
import type { SchedulerStatus } from './backend/indexScheduler';
import { INDEX_CACHE_SCHEMA_VERSION } from './backend/indexDiskCache';
import {
  classifyPythonService,
  collectPythonServiceFacts,
  type PythonServiceFacts
} from './pythonLanguageServiceStatus';

export type ProfileHealthIssueKind =
  | 'engine-missing'
  | 'interpreter-missing'
  | 'service-unavailable'
  | 'roots-ambiguous'
  | 'index-stalled'
  | 'index-disabled';

export const PROFILE_HEALTH_ISSUE_LABELS: Record<ProfileHealthIssueKind, string> = {
  'engine-missing': '缺引擎仓路径',
  'interpreter-missing': '缺解释器',
  'service-unavailable': '缺语言服务',
  'roots-ambiguous': '根歧义',
  'index-stalled': '索引停滞',
  'index-disabled': '索引开关已禁用'
};

/** Index format row (ENGINE-WORDING-006): the official display slot for the kode index data compatibility key.
 *  Wording discipline: KBEngine = engine repo / engine version; kode index compatibility = index format schema; the two terms never mix. */
export const INDEX_FORMAT_SCHEMA_LINE =
  `索引格式 schema=${INDEX_CACHE_SCHEMA_VERSION}(kode 索引数据兼容键,与 KBEngine 引擎版本无关)`;

/** Navigation entry: command (executeCommand) or setting key (openSettings) */
export interface ProfileHealthEntry {
  kind: 'command' | 'setting';
  target: string;
  label: string;
}

export interface ProfileHealthIssue {
  kind: ProfileHealthIssueKind;
  message: string;
  entry: ProfileHealthEntry;
}

export interface ProfileHealthDeps {
  exists: (path: string) => boolean;
  /** Same-source probe of the index scheduling state (IndexScheduler.getStatus); default / null return = face unavailable, never passing as a verdict */
  indexStatus?: () => Pick<SchedulerStatus, 'failed' | 'queued' | 'running'> | null;
  /** RUST-229 key-index switch probe (data dictionary / space data); default / null return = face unavailable, never passing as a verdict */
  indexToggles?: () => { dataDict: boolean; spaceData: boolean } | null;
}

const IMPORT_ENTRY: ProfileHealthEntry = {
  kind: 'command',
  target: 'kbengine.project.import',
  label: '重新导入识别'
};

/**
 * Collect the five kinds of health problems (fixed order: root ambiguity -> missing engine repo path -> missing interpreter -> missing language service -> index stalled):
 * root ambiguity = assetsRoot not on disk (the profile's root location is void); missing engine repo path =
 * the KBEngine engine repo root (engineRoot) not recorded or not on disk -- only affects engine API/version detection,
 * not kode index compatibility (index compatibility = index format schema; the two terms are separate); missing interpreter = source missing or path not on disk;
 * missing language service = PRJ-005 decision not activated (not enabled / not installed both count as unavailable);
 * index stalled = the scheduler has a terminally failed task (failed>0; queued/running is normal progress,
 * no nagging; probe default or null return = face unavailable, honestly not judged).
 */
export function collectProfileHealth(
  profile: ProjectProfile,
  serviceFacts: PythonServiceFacts,
  deps: ProfileHealthDeps
): ProfileHealthIssue[] {
  const issues: ProfileHealthIssue[] = [];

  if (!deps.exists(profile.assetsRoot)) {
    issues.push({
      kind: 'roots-ambiguous',
      message: `资产根不在盘上: ${profile.assetsRoot}`,
      entry: IMPORT_ENTRY
    });
  }
  if (!profile.engineRoot) {
    issues.push({
      kind: 'engine-missing',
      message: 'KBEngine 引擎根未记录(影响引擎 API/版本探测,不影响索引兼容)',
      entry: IMPORT_ENTRY
    });
  } else if (!deps.exists(profile.engineRoot)) {
    issues.push({
      kind: 'engine-missing',
      message: `KBEngine 引擎仓路径不在盘上: ${profile.engineRoot}(影响引擎 API/版本探测,不影响索引兼容)`,
      entry: IMPORT_ENTRY
    });
  }
  if (!profile.interpreterPath) {
    issues.push({
      kind: 'interpreter-missing',
      message: '未记录 Python 解释器',
      entry: {
        kind: 'setting',
        target: 'kbengine.python.interpreterPath',
        label: '在设置中指定解释器'
      }
    });
  } else if (profile.interpreterSource === 'missing' || !deps.exists(profile.interpreterPath)) {
    issues.push({
      kind: 'interpreter-missing',
      message: `解释器不在盘上: ${profile.interpreterPath}`,
      entry: {
        kind: 'setting',
        target: 'kbengine.python.interpreterPath',
        label: '在设置中指定解释器'
      }
    });
  }
  const service = classifyPythonService(serviceFacts);
  if (service.state !== 'active') {
    issues.push({
      kind: 'service-unavailable',
      message: `Python 语言服务${service.label}(${service.detail})`,
      entry: {
        kind: 'command',
        target: 'kbengine.python.serviceStatus',
        label: '查看语言服务状态'
      }
    });
  }
  const indexStatus = deps.indexStatus?.() ?? null;
  if (indexStatus && indexStatus.failed > 0) {
    issues.push({
      kind: 'index-stalled',
      message: `索引任务失败 ${indexStatus.failed} 个（排队 ${indexStatus.queued}/运行 ${indexStatus.running ? 1 : 0}）`,
      entry: {
        kind: 'command',
        target: 'workbench.action.reloadWindow',
        label: '重启窗口重建索引'
      }
    });
  }
  // RUST-229: key-index switch disabled = the user turned off key scanning, related results partially unavailable --
  // registered honestly per switch (the fix entry points straight at the setting key); probe default / null return is not judged
  const indexToggles = deps.indexToggles?.() ?? null;
  if (indexToggles) {
    if (!indexToggles.dataDict) {
      issues.push({
        kind: 'index-disabled',
        message: '数据字典键索引已禁用:键类型/写点/定义引用结果可能部分不可用',
        entry: {
          kind: 'setting',
          target: 'kbengine.python.enableDataDictIndex',
          label: '在设置中启用数据字典键索引'
        }
      });
    }
    if (!indexToggles.spaceData) {
      issues.push({
        kind: 'index-disabled',
        message: '空间数据键索引已禁用:键补全/定义/引用结果可能部分不可用',
        entry: {
          kind: 'setting',
          target: 'kbengine.python.enableSpaceDataIndex',
          label: '在设置中启用空间数据键索引'
        }
      });
    }
  }
  return issues;
}

/** Injection face of the summary command body (the product face uses the real fs and default navigation) */
export interface ProfileHealthSummaryDeps {
  exists?: (path: string) => boolean;
  resolveServiceFacts?: () => PythonServiceFacts;
  navigate?: (entry: ProfileHealthEntry) => Promise<void>;
  indexStatus?: () => Pick<SchedulerStatus, 'failed' | 'queued' | 'running'> | null;
  /** RUST-229 defaults to the real configuration read; tests inject an override */
  indexToggles?: () => { dataDict: boolean; spaceData: boolean } | null;
}

/**
 * Summary command body: resolve the active profile -> no selection honestly stated (the entry points at the selection command);
 * collect problems -> empty reports healthy with zero nagging; non-empty warns with the count, then a QuickPick lists them
 * (label = problem category, description = judged facts, detail = navigation entry), selecting jumps to the entry
 * (command executeCommand / setting openSettings), Esc only looks without jumping.
 */
export async function showProfileHealthSummary(
  context: {
    workspaceState?: vscode.Memento;
  },
  deps: ProfileHealthSummaryDeps = {}
): Promise<void> {
  const profile = resolveActiveProfile(context.workspaceState);
  if (!profile) {
    await vscode.window.showInformationMessage(
      '未选择活动 project profile(先运行 Select Active Project Profile 命令选择)'
    );
    return;
  }

  const serviceFacts = (deps.resolveServiceFacts ?? collectPythonServiceFacts)();
  // RUST-229 default probes: read the two key-index switches live (same-source criteria as hover/completion/definition references)
  const indexToggles =
    deps.indexToggles ??
    ((): { dataDict: boolean; spaceData: boolean } => ({
      dataDict: vscode.workspace
        .getConfiguration('kbengine.python')
        .get<boolean>('enableDataDictIndex', true),
      spaceData: vscode.workspace
        .getConfiguration('kbengine.python')
        .get<boolean>('enableSpaceDataIndex', true)
    }));
  const issues = collectProfileHealth(profile, serviceFacts, {
    exists: deps.exists ?? (candidate => fs.existsSync(candidate)),
    indexStatus: deps.indexStatus,
    indexToggles
  });
  if (issues.length === 0) {
    await vscode.window.showInformationMessage(
      `活动 profile 健康: ${profile.displayName} (${profile.id});${INDEX_FORMAT_SCHEMA_LINE}`
    );
    return;
  }

  await vscode.window.showWarningMessage(
    `活动 profile 健康问题 ${issues.length} 项(${profile.displayName})，选择一项跳到定位入口`
  );
  const schemaItem = {
    label: '$(database) 索引格式',
    description: `schema=${INDEX_CACHE_SCHEMA_VERSION}`,
    detail: 'kode 索引数据兼容键,与 KBEngine 引擎版本无关(选中查看)',
    schemaInfo: true as const
  };
  const picked = await vscode.window.showQuickPick(
    [
      schemaItem,
      ...issues.map(issue => ({
        label: PROFILE_HEALTH_ISSUE_LABELS[issue.kind],
        description: issue.message,
        detail: `入口: ${issue.entry.label}(${issue.entry.target})`,
        issue
      }))
    ],
    { placeHolder: '健康问题——选择一项跳到定位入口，Esc 关闭' }
  );
  if (!picked) {
    return;
  }
  if ('schemaInfo' in picked) {
    await vscode.window.showInformationMessage(INDEX_FORMAT_SCHEMA_LINE);
    return;
  }
  const navigate =
    deps.navigate ??
    (async (entry: ProfileHealthEntry): Promise<void> => {
      if (entry.kind === 'command') {
        await vscode.commands.executeCommand(entry.target);
      } else {
        await vscode.commands.executeCommand('workbench.action.openSettings', entry.target);
      }
    });
  await navigate(picked.issue.entry);
}
