//! IDE-CHANGE-002: compare the client protocol baseline from the current DEF.
//! Command-face assembly: the method symbol under the cursor in the active
//! .def (reusing RUST-141's resolveRenameSymbolAtOffset) -> user picks a
//! baseline Schema JSON -> current workspace Schema rebuilt fresh
//! (resolveSchemaBuildPlan + synchronous runProtocolSchemaBuild) -> CLI
//! `schema diff-classified` (the SEM-029 classified face) -> pure-core
//! protocolBaselineDiff renders the report into the protocol channel.
//!
//! Honesty boundaries:
//! - No active .def / cursor not on a method declaration / baseline dialog
//!   cancelled: honest message, zero action in every case;
//! - CLI exit code 2 (usage error) is reported honestly as "binary too old to
//!   know diff-classified" — no fabricated comparison; exit codes 0/1 both
//!   carry the full report on stdout (1 = the wire_compatible=false
//!   convention exit code, same rule as `schema diff`);
//! - The baseline IS the user-picked Schema JSON (suggest generating it with
//!   `schema build` against the old asset root); this command never builds a
//!   baseline on the user's behalf; the current side is rebuilt fresh every
//!   run, no stale cache reads.

import * as fs from 'fs/promises';
import * as path from 'path';
import * as vscode from 'vscode';

import { resolveRenameSymbolAtOffset } from './backend/defRenamer';
import {
  SEGMENT_BY_DEF_SECTION,
  findDefDeclarationLine,
  renderProtocolBaselineReport,
  type SchemaMethodRef
} from './backend/protocolBaselineDiff';
import { ensureProtocolChannel, readProtocolToolingConfig } from './protocolTooling';
import {
  resolveSchemaBuildPlan,
  runProtocolSchemaBuild
} from './protocolSchemaSync';

export const COMPARE_BASELINE_COMMAND = 'kbengine.protocol.compareBaseline';

export function setupProtocolBaselineCompare(context: vscode.ExtensionContext): void {
  // Channel fetched lazily (built on first command trigger; zero activation
  // cost, same pattern as protocolSchemaSync).
  const channel = (): vscode.OutputChannel => ensureProtocolChannel(context);
  const deps = () => readProtocolToolingConfig(context.extensionUri.fsPath);
  const globalStoragePath = (): string => context.globalStorageUri.fsPath;

  const command = vscode.commands.registerCommand(COMPARE_BASELINE_COMMAND, async () => {
    const editor = vscode.window.activeTextEditor;
    if (!editor || path.extname(editor.document.fileName).toLowerCase() !== '.def') {
      void vscode.window.showWarningMessage(
        '客户端协议基线对比需要一个活动的 .def 编辑器,光标放在方法(RPC)声明上'
      );
      return;
    }
    const symbol = resolveRenameSymbolAtOffset(
      editor.document.getText(),
      editor.document.offsetAt(editor.selection.active)
    );
    if (!symbol || symbol.kind !== 'method' || !symbol.section) {
      void vscode.window.showWarningMessage('光标处不是 def 方法(RPC)声明:把光标放到 <方法名> 元素名上再试');
      return;
    }
    const segment = SEGMENT_BY_DEF_SECTION[symbol.section];
    if (!segment) {
      void vscode.window.showWarningMessage(`光标处方法不在协议段(${symbol.section}):基线对比只看 Base/Cell/Client 三段`);
      return;
    }
    const ref: SchemaMethodRef = {
      entity: path.basename(editor.document.fileName, '.def'),
      segment,
      method: symbol.name
    };

    const picked = await vscode.window.showOpenDialog({
      canSelectMany: false,
      openLabel: '选定基线 Schema JSON',
      filters: { JSON: ['json'] }
    });
    if (!picked || picked.length === 0) {
      void vscode.window.showInformationMessage('已取消:未选基线 Schema,未做任何对比');
      return;
    }
    const baselineSchemaPath = picked[0].fsPath;

    // Current side rebuilt fresh (no stale cache reads; failures abort
    // honestly — never compare against an old graph).
    const plan = await resolveSchemaBuildPlan(deps(), globalStoragePath());
    if (plan.kind !== 'ready') {
      void vscode.window.showErrorMessage(`当前工作区 Schema 不可用:${plan.reason}`);
      return;
    }
    const outcome = await runProtocolSchemaBuild(deps().run, plan);
    if (!outcome.ok) {
      void vscode.window.showErrorMessage(`当前工作区 Schema 重建失败:${outcome.message}`);
      return;
    }

    // Classified diff: exit codes 0/1 both carry the full report on stdout
    // (1 = wire_compatible=false).
    const diffOutcome = await deps().run(plan.cli, [
      'schema', 'diff-classified', '--old', baselineSchemaPath, '--new', plan.out
    ]);
    if (diffOutcome.code === 2) {
      void vscode.window.showErrorMessage(
        `kode-kbengine CLI 不支持 diff-classified(二进制过旧,请更新 ${plan.cli})`
      );
      return;
    }
    let reportJson: unknown;
    try {
      reportJson = JSON.parse(diffOutcome.stdout);
    } catch {
      const reason = diffOutcome.stderr?.trim() || diffOutcome.stdout.trim() || `exit code ${diffOutcome.code}`;
      void vscode.window.showErrorMessage(`分类对比输出不可读:${reason.split('\n')[0]}`);
      return;
    }

    let oldSchemaJson: unknown;
    let newSchemaJson: unknown;
    try {
      oldSchemaJson = JSON.parse(await fs.readFile(baselineSchemaPath, 'utf8'));
      newSchemaJson = JSON.parse(await fs.readFile(plan.out, 'utf8'));
    } catch (error) {
      void vscode.window.showErrorMessage(`Schema JSON 读取失败:${String(error).split('\n')[0]}`);
      return;
    }

    const report = renderProtocolBaselineReport({
      ref,
      baselineSchemaPath,
      currentSchemaPath: plan.out,
      declaration: { filePath: path.basename(editor.document.fileName), line: findDefDeclarationLine(editor.document.getText(), symbol.name) },
      oldSchemaJson,
      newSchemaJson,
      reportJson
    });
    channel().appendLine(report);
    channel().appendLine('');
    channel().show(true);
    const compatible = (reportJson as { wire_compatible?: boolean }).wire_compatible === true;
    void vscode.window.showInformationMessage(
      compatible
        ? `客户端协议基线对比完成:${ref.entity}.${ref.method} wire 兼容,报告已写入协议输出通道`
        : `客户端协议基线对比完成:${ref.entity}.${ref.method} 存在不兼容变更,报告已写入协议输出通道`
    );
  });

  context.subscriptions.push(command);
}
