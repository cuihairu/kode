import { onFirstDisplay } from './diagnosticVisibility';
// KSEM-CFG-05 config value validation wiring layer: kbengine.xml value-face diagnostics publishing.
// Pure logic lives in src/backend/configValueValidation.ts (evidence grading: type face error /
// enum face warning / unknown-key face information; range/required have no evidence source, zero output).
// This module only does:
//   - an independent diagnostic collection kbengine-config-value (same pattern as the existing rules, each in its own collection,
//     reconciled in creation order by the extension.test registration face);
//   - self-owned event listening (activation first scan + scan on config XML open/save + recompute on
//     FileSystemWatcher change, same style as configContractDiagnostics, not on the main scheduling chain);
//   - analysis artefact reuse of prepareConfigAnalysis (the same identity WeakMap cache of
//     defaultsTree as the config completion provider).
// Switch (on by default; off = cleared, zero output): kbengine.configValueDiagnostics.
// missing custom tree (no kbengine.xml in the workspace) = silent zero output, no guessing.

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { buildConfigTreePair } from './serverConfigMerge';
import { prepareConfigAnalysis } from './configCompletionProvider';
import {
  computeConfigValueFindings,
  configLineSpan,
  CONFIG_VALUE_MESSAGE_TEMPLATES,
  type ConfigValueFinding,
} from './backend/configValueValidation';
import { l10nText } from './nlsRuntime';
import { isExcludedScanPath, isManagedDirSourceDocument } from './indexWatcherScope';

/** Independent diagnostic collection name (reconciled by the extension.test registration face) */
export const CONFIG_VALUE_DIAGNOSTIC_COLLECTION = 'kbengine-config-value';

export const CONFIG_VALUE_DIAGNOSTICS_ENABLED_DEFAULT = true;

/** Config value diagnostic target file name (same source as the custom face of the config completion selector) */
const TARGET_BASENAMES = new Set(['kbengine.xml', 'kbengine_defaults.xml']);

export function wireConfigValueDiagnostics(context: vscode.ExtensionContext): void {
  const collection = vscode.languages.createDiagnosticCollection(CONFIG_VALUE_DIAGNOSTIC_COLLECTION);
  context.subscriptions.push(collection);

  let scanSeq = 0;
  let publishedUri: string | null = null;

  const clearPublished = (): void => {
    if (publishedUri !== null) {
      collection.delete(vscode.Uri.parse(publishedUri));
      publishedUri = null;
    }
  };

  const scanOnce = (): void => {
    const seq = ++scanSeq;
    const enabled = vscode.workspace.getConfiguration('kbengine')
      .get<boolean>('configValueDiagnostics', CONFIG_VALUE_DIAGNOSTICS_ENABLED_DEFAULT);
    if (!enabled) {
      clearPublished();
      return;
    }
    const pair = buildConfigTreePair();
    if (pair.defaultsTree === null || pair.customTree === null || pair.customPath === null) {
      clearPublished();
      return;
    }
    const { scan, extraction } = prepareConfigAnalysis(pair.defaultsTree, pair.customTree);
    let customText: string;
    try {
      customText = fs.readFileSync(pair.customPath, 'utf8');
    } catch {
      clearPublished();
      return;
    }
    const findings = computeConfigValueFindings({
      customText,
      customTree: pair.customTree,
      extraction,
      scan,
    });
    if (seq !== scanSeq) {
      return; // a newer generation has taken over, drop this generation's output
    }
    if (findings.length === 0) {
      clearPublished();
      return;
    }
    const diagnostics = findings.map((finding) => toDiagnostic(customText, finding));
    const uri = vscode.Uri.file(pair.customPath);
    collection.set(uri, diagnostics);
    publishedUri = uri.toString();
  };

  const isTarget = (document: vscode.TextDocument): boolean =>
    !isManagedDirSourceDocument(document) && TARGET_BASENAMES.has(path.basename(document.uri.fsPath));

  context.subscriptions.push(
    onFirstDisplay((document) => {
      if (isTarget(document)) {
        scanOnce();
      }
    }),
    vscode.workspace.onDidSaveTextDocument((document) => {
      if (isTarget(document)) {
        scanOnce();
      }
    }),
  );

  const watcher = vscode.workspace.createFileSystemWatcher('**/kbengine.xml');
  context.subscriptions.push(watcher);
  const onChange = (uri?: vscode.Uri): void => {
    if (uri && isExcludedScanPath(uri.fsPath)) return;
    // kbengine.xml changed externally: the resolve cache is invalidated by serverConfigMerge's own listener,
    // recompute one tick later here (invalidate-then-recompute order guaranteed by the event order)
    scanOnce();
  };
  watcher.onDidChange(onChange);
  watcher.onDidCreate(onChange);

  scanOnce();
}

function toDiagnostic(text: string, finding: ConfigValueFinding): vscode.Diagnostic {
  const span = configLineSpan(text, finding.line);
  const range = new vscode.Range(finding.line - 1, span.start, finding.line - 1, span.end);
  const severity = finding.severity === 'error'
    ? vscode.DiagnosticSeverity.Error
    : finding.severity === 'warning'
      ? vscode.DiagnosticSeverity.Warning
      : vscode.DiagnosticSeverity.Information;
  const diagnostic = new vscode.Diagnostic(range, l10nText(finding.message, finding.args), severity);
  diagnostic.source = 'kbengine';
  diagnostic.code = finding.code;
  return diagnostic;
}

// the template face is fetched dynamically by l10nText (literal scanning cannot see it); this reference is the reconciliation anchor:
// tests/categoryI18n.test.ts dynamicKeys() names CONFIG_VALUE_MESSAGE_TEMPLATES.
void CONFIG_VALUE_MESSAGE_TEMPLATES;
