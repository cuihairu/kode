// KODE-ARCH-002: extension.ts wiring module -- .def static analysis (performance analysis suggestions).
// Pure move: the command body / output channel / diagnostics collection were migrated out of activate line by line; the wiring order is kept by the caller.
import * as path from 'path';
import { l10nText } from './nlsRuntime';
import * as vscode from 'vscode';
import { analyzeDefDocumentWithRust, collectInheritedNames, formatDefAnalysisReport } from './backend/defAnalyzer';
import { findFilesAcrossRoots } from './scanRoots';
import { getCustomTypeInfos, getRegisteredEntities } from './definitionWorkspace';

export interface DefAnalysisWiring {
  command: vscode.Disposable;
  outputChannel: vscode.OutputChannel;
  diagnostics: vscode.DiagnosticCollection;
}

export function wireDefAnalysis(): DefAnalysisWiring {
  // .def static analysis suggestions (performance analysis): scan all .def files in the workspace, write the report to the output panel
  // and land it in the problems list as diagnostics
  const defAnalysisOutputChannel = vscode.window.createOutputChannel(l10nText('KBEngine Def Analysis'));
  const defAnalysisDiagnostics = vscode.languages.createDiagnosticCollection(
    'kbengine-def-analysis'
  );
  const analyzeDefCommand = vscode.commands.registerCommand(
    'kbengine.def.analyze',
    async () => {
      const defUris = await findFilesAcrossRoots('**/*.def');
      if (defUris.length === 0) {
        vscode.window.showInformationMessage(l10nText('No .def files found; nothing to analyze'));
        return;
      }

      defAnalysisOutputChannel.clear();
      defAnalysisDiagnostics.clear();
      // each .def is opened only once: the text cache is shared by the single-file check and the inheritance chain closure (collectInheritedNames)
      const sortedUris = defUris.sort((a, b) => a.fsPath.localeCompare(b.fsPath));
      const openedDocuments = new Map<string, vscode.TextDocument>();
      const defTexts = new Map<string, string>();
      for (const uri of sortedUris) {
        const document = await vscode.workspace.openTextDocument(uri);
        openedDocuments.set(uri.fsPath, document);
        defTexts.set(path.resolve(uri.fsPath), document.getText());
      }
      const readDefText = (filePath: string): string | null =>
        defTexts.get(path.resolve(filePath)) ?? null;

      // Type corpus for the Rust lint registry's unknown-type-reference rule: union across workspace roots
      // (types.xml custom types + registered entity names; builtin types come with the Rust side).
      // A computation failure degrades to an empty corpus (builtins only), never blocking the analysis command.
      const knownTypes = collectKnownTypesForAnalysis();
      let totalFindings = 0;
      for (const uri of sortedUris) {
        const document = openedDocuments.get(uri.fsPath) as vscode.TextDocument;
        const findings = await analyzeDefDocumentWithRust(
          document.getText(),
          collectInheritedNames(uri.fsPath, readDefText),
          { knownTypes }
        );
        totalFindings += findings.length;
        defAnalysisOutputChannel.appendLine(
          formatDefAnalysisReport(uri.fsPath, findings)
        );
        defAnalysisDiagnostics.set(
          uri,
          findings.map(item => {
            const start = document.positionAt(item.offset);
            const end = document.positionAt(item.offset + item.length);
            return new vscode.Diagnostic(
              new vscode.Range(start, end),
              item.message,
              item.severity === 'error'
                ? vscode.DiagnosticSeverity.Error
                : item.severity === 'warning'
                  ? vscode.DiagnosticSeverity.Warning
                  : vscode.DiagnosticSeverity.Information
            );
          })
        );
      }

      defAnalysisOutputChannel.show();
      vscode.window.showInformationMessage(
        l10nText('Def analysis finished: {files} files, {findings} suggestions', {
          files: defUris.length,
          findings: totalFindings
        })
      );
    }
  );
  // Type corpus for the analysis command: types.xml custom types + registered entity names (for the unknown-type-
  // reference rule; the Rust side treats builtin union corpus as known). An empty root / read failure degrades to
  // the empty set (builtins only), no fabricated corpus and no throw.
  function collectKnownTypesForAnalysis(): string[] {
    try {
      const names = new Set<string>();
      for (const folder of vscode.workspace.workspaceFolders ?? []) {
        for (const info of getCustomTypeInfos(folder.uri.fsPath)) {
          names.add(info.name);
        }
        for (const entry of getRegisteredEntities(folder.uri.fsPath)) {
          names.add(entry.name);
        }
      }
      return [...names];
    } catch {
      return [];
    }
  }
  return { command: analyzeDefCommand, outputChannel: defAnalysisOutputChannel, diagnostics: defAnalysisDiagnostics };
}
