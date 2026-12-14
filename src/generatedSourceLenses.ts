import * as vscode from 'vscode';
import { KBENGINE_SOURCE_REVEAL_COMMAND } from './sourceRevealCommand';
import {
  resolveEntityTypeStubSource,
  resolvePythonTypeStubSource
} from './backend/generatedSourceMap';
import { getCustomTypeInfos } from './definitionWorkspace';
import type { EntityTypeStubEntry, EntityTypeStubLineMap } from './entityTypeStubs';
import type { PythonTypeStubEntry, PythonTypeStubLineMap } from './pythonTypeStubs';

export class GeneratedSourceCodeLensProvider implements vscode.CodeLensProvider {
  private readonly _onDidChangeCodeLenses = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this._onDidChangeCodeLenses.event;

  constructor(
    private readonly fileName: string,
    private readonly pythonEntries: readonly PythonTypeStubEntry[],
    private entityEntries: readonly EntityTypeStubEntry[],
    // KR-AUD-78: real line mapping recorded at render time; without a mapping (not rendered) no lens,
    // hard-coded generated line numbers are forbidden
    private readonly pythonLines: PythonTypeStubLineMap | null = null,
    private entityLines: EntityTypeStubLineMap | null = null,
    // RUST-160: entity name -> .def file path; the def-source lens resolves jump targets through it,
    // without a mapping no lens (never jump a .def line number to types.xml -- the real defect of the old behaviour).
    private readonly entityDefFiles: ReadonlyMap<string, string> = new Map()
  ) {}

  /**
   * C-22 delivery (1) follow-up: plan for refreshing the entity face after def regeneration. Old entries/line mappings frozen at
   * activation time would point at old lines of the rewritten stub files; the update fires so that already-open
   * entity_types.pyi re-query the lenses immediately. The python face (types.xml source) has no event source
   * yet, untouched.
   */
  updateEntityPlan(
    entityEntries: readonly EntityTypeStubEntry[],
    entityLines: EntityTypeStubLineMap | null
  ): void {
    this.entityEntries = entityEntries;
    this.entityLines = entityLines;
    this._onDidChangeCodeLenses.fire();
  }

  dispose(): void {
    this._onDidChangeCodeLenses.dispose();
  }

  provideCodeLenses(document: vscode.TextDocument, token?: vscode.CancellationToken): vscode.CodeLens[] {
    // RUST-149 batch 3: the synchronous provider honours the cancellation token too (stops at entry)
    if (!!token?.isCancellationRequested || document.isClosed) {
      return [];
    }
    if (!document.fileName.endsWith(this.fileName)) {
      return [];
    }
    const workspaceRoot = vscode.workspace.getWorkspaceFolder(document.uri)?.uri.fsPath;
    if (!workspaceRoot) {
      return [];
    }
    // RUST-160: the types.xml registry is no longer the master gate -- a pure def-source workspace (no custom
    // types) still gets its entity lenses; types.xml targets are resolved per lens, a missing registry yields no such lens.
    const typesXmlPath = getCustomTypeInfos(workspaceRoot)[0]?.filePath;
    const lenses: vscode.CodeLens[] = [];
    for (let line = 0; line < document.lineCount; line += 1) {
      const source = resolvePythonTypeStubSource(this.pythonEntries, this.pythonLines, line)
        ?? resolveEntityTypeStubSource(this.entityEntries, this.entityLines, line);
      if (!source) {
        continue;
      }
      // RUST-160: targets split by source family -- types.xml lenses go through the registry file; def lenses go through the
      // entity registry defFile (resolved per entity; no mapping -> no lens, no erroneous jumps fabricated).
      let targetUri: vscode.Uri;
      let label: string;
      if (source.sourceKind === 'def') {
        const defFile = this.entityDefFiles.get(source.origin);
        if (!defFile) {
          continue;
        }
        targetUri = vscode.Uri.file(defFile);
        label = source.methodName
          // DEF-RETURN-STUB follow-up: method mirrors name the method so several faces of the
          // same entity stay distinguishable in the lens list
          ? `原始定义: ${source.origin}.${source.methodName} .def:${source.line}`
          : `原始定义: ${source.origin} .def:${source.line}`;
      } else {
        if (!typesXmlPath) {
          continue;
        }
        targetUri = vscode.Uri.file(typesXmlPath);
        label = `原始定义: ${source.origin} types.xml:${source.line}`;
      }
      lenses.push(new vscode.CodeLens(new vscode.Range(line, 0, line, 0), {
        title: label,
        command: KBENGINE_SOURCE_REVEAL_COMMAND,
        arguments: [
          targetUri,
          { selection: new vscode.Range(source.line - 1, 0, source.line - 1, 0) }
        ]
      }));
    }
    return lenses;
  }
}
