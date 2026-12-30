import { onFirstDisplay } from './diagnosticVisibility';
// C-23 delivery (2) wiring layer: the publication face of the three behavior-knowledge rules (KBE-PY-015/016/017).
// Each rule's pure logic lives in its own module (fixedDictMutationDiagnostics /
// destroyedEntityCaptureDiagnostics / timerCleanupDiagnostics); the data source =
// KB-001 structured entries (src/knowledge/trapsKnowledge.ts). This module only does:
//   - an independent diagnostic collection kbengine-trap-lints (same pattern as each existing rule's own independent collection);
//   - self-held event listeners (onDidOpen/onDidChange/onDidClose; same style as
//     configContractDiagnostics, not entering extension.ts's main dispatch chain);
//   - FIXED_DICT shape verdict: listPropertyDefinitionsForFile's property face +
//     getTypeStorageShape (the types.xml type graph, same source as hover/stubs);
//   - a quick fix provider: sub-key assignment -> the whole-reassignment idiom (direct assignment of single-segment keys only).
// Switches (on by default; a changed value takes effect on the next read): kbengine.fixedDictMutationDiagnostics /
// kbengine.destroyedEntityReferenceDiagnostics / kbengine.timerCleanupDiagnostics。
// Non-entity scripts (a double miss on the path face and def attribution) are not taken over, never guessed.

import * as path from 'path';
import * as vscode from 'vscode';
import type { EntityMappingManager } from './entityMapping';
import { getTypeStorageShape } from './databaseSchema';
import { getDefinitionWorkspaceLayout } from './definitionWorkspace';
import { resolveEntityComponentFaceFromPath } from './backend/entityBuiltinProperties';
import { getKodeCoreShadowGate } from './backend/kodeCoreShadowFaces';
import { isManagedDirSourceDocument } from './indexWatcherScope';
import {
  analyzeFixedDictMutations,
  buildFixedDictWholeReassignText,
  renderFixedDictMutationMessage,
  FIXED_DICT_MUTATION_DIAGNOSTIC_CODE
} from './backend/fixedDictMutationDiagnostics';
import {
  analyzeDestroyedEntityCaptures,
  renderDestroyedEntityReferenceMessage,
  DESTROYED_ENTITY_REFERENCE_DIAGNOSTIC_CODE
} from './backend/destroyedEntityCaptureDiagnostics';
import {
  analyzeTimerCleanupOnDestroy,
  renderTimerCleanupMessage,
  TIMER_CLEANUP_ON_DESTROY_DIAGNOSTIC_CODE
} from './backend/timerCleanupDiagnostics';

/** Independent diagnostic collection name (extension.test registration-face reconciliation) */
export const TRAP_LINT_DIAGNOSTIC_COLLECTION = 'kbengine-trap-lints';

/** quick fix title */
const WHOLE_REASSIGN_TITLE = 'Reassign the whole FIXED_DICT property';

/** The diagnostic-face shape of one produced item (pure data; tests skip vscode) */
export interface TrapDiagnosticItem {
  code: string;
  severity: 'Warning' | 'Information';
  line: number;
  character: number;
  length: number;
  message: string;
}

/** Build-time dependencies (injectable for tests) */
export interface TrapLintComputeDeps {
  /** FIXED_DICT property table: property name -> top-level key set (rule 1's verdict face) */
  fixedDictProperties: ReadonlyMap<string, readonly string[]>;
  /** The three rules' switch states */
  enabled: {
    fixedDictMutation: boolean;
    destroyedEntityReference: boolean;
    timerCleanup: boolean;
  };
}

/** Pure build: the three rules' items for one python text (shared by the diagnostic collection publication/tests) */
export function buildTrapDiagnosticItems(
  text: string,
  deps: TrapLintComputeDeps
): TrapDiagnosticItem[] {
  const items: TrapDiagnosticItem[] = [];
  if (deps.enabled.fixedDictMutation) {
    for (const finding of analyzeFixedDictMutations(text, deps.fixedDictProperties)) {
      items.push({
        code: FIXED_DICT_MUTATION_DIAGNOSTIC_CODE,
        severity: 'Warning',
        line: finding.line,
        character: finding.character,
        length: finding.length,
        message: finding.message
      });
    }
  }
  if (deps.enabled.destroyedEntityReference) {
    for (const finding of analyzeDestroyedEntityCaptures(text)) {
      items.push({
        code: DESTROYED_ENTITY_REFERENCE_DIAGNOSTIC_CODE,
        severity: 'Warning',
        line: finding.line,
        character: finding.character,
        length: finding.length,
        message: finding.message
      });
    }
  }
  if (deps.enabled.timerCleanup) {
    for (const finding of analyzeTimerCleanupOnDestroy(text)) {
      items.push({
        code: TIMER_CLEANUP_ON_DESTROY_DIAGNOSTIC_CODE,
        severity: 'Information',
        line: finding.line,
        character: finding.character,
        length: finding.length,
        message: finding.message
      });
    }
  }
  return items;
}

// ---- Rust face (AUDIT-005 B2 lane's first batch: the trap three rules absorbed) -----------------------
// `$/kode/lint/analyzeTraps` runs through gate.runInRust (the command face, same criteria as analyzeDef):
// Rust returns only the structural face (code/line/character/length + l10n parameter fields); message rendering
// stays in TS (the template's single source = the three analyzers' render*Message). Rust unavailable
// (no gate / serverPath unconfigured / call failed) or a malformed answer (any item missing a structural field / missing l10n
// parameters) voids the whole face back to the TS sync path — partial adoption is forbidden (silently losing capability).

/** One item of the Rust structural face (the `$/kode/lint/analyzeTraps` answer) */
interface RustTrapItem {
  code: string;
  line: number;
  character: number;
  length: number;
  /** fixedDictNestedMutation's l10n parameters (property name; the message assembles `self.<name>`) */
  property?: string;
  /** destroyedEntityReference's l10n parameters (container name) */
  container?: string;
}

const TRAP_LINT_RUST_METHOD = '$/kode/lint/analyzeTraps';

/** Structural face -> diagnostic face (message rendering + severity mapping); missing l10n parameters = malformed, returns null */
function renderRustTrapItem(item: RustTrapItem): TrapDiagnosticItem | null {
  if (
    typeof item?.code !== 'string'
    || typeof item.line !== 'number'
    || typeof item.character !== 'number'
    || typeof item.length !== 'number'
  ) {
    return null;
  }
  switch (item.code) {
    case FIXED_DICT_MUTATION_DIAGNOSTIC_CODE:
      if (typeof item.property !== 'string') {
        return null;
      }
      return {
        code: item.code,
        severity: 'Warning',
        line: item.line,
        character: item.character,
        length: item.length,
        message: renderFixedDictMutationMessage(item.property)
      };
    case DESTROYED_ENTITY_REFERENCE_DIAGNOSTIC_CODE:
      if (typeof item.container !== 'string') {
        return null;
      }
      return {
        code: item.code,
        severity: 'Warning',
        line: item.line,
        character: item.character,
        length: item.length,
        message: renderDestroyedEntityReferenceMessage(item.container)
      };
    case TIMER_CLEANUP_ON_DESTROY_DIAGNOSTIC_CODE:
      return {
        code: item.code,
        severity: 'Information',
        line: item.line,
        character: item.character,
        length: item.length,
        message: renderTimerCleanupMessage()
      };
    default:
      return null;
  }
}

/**
 * Structural face array -> diagnostic face array (message rendering + severity mapping); any malformed item returns null
 * (whole face voided, the caller falls back to TS — partial adoption is forbidden). Shared by the parity tests.
 */
export function renderRustTrapItems(items: readonly unknown[]): TrapDiagnosticItem[] | null {
  const rendered: TrapDiagnosticItem[] = [];
  for (const item of items) {
    const renderedItem = renderRustTrapItem(item as RustTrapItem);
    if (!renderedItem) {
      return null;
    }
    rendered.push(renderedItem);
  }
  return rendered;
}

/**
 * Rust-first three-rule items: gate.runInRust runs `$/kode/lint/analyzeTraps`, the structural face renders
 * through renderRustTrapItems; unavailable/failed/malformed falls back to the TS
 * buildTrapDiagnosticItems (existing behavior unchanged).
 */
export async function buildTrapDiagnosticItemsWithRust(
  text: string,
  deps: TrapLintComputeDeps
): Promise<TrapDiagnosticItem[]> {
  const gate = getKodeCoreShadowGate();
  if (!gate) {
    return buildTrapDiagnosticItems(text, deps);
  }
  const result = await gate.runInRust<unknown>(TRAP_LINT_RUST_METHOD, {
    text,
    fixedDictProperties: Object.fromEntries(deps.fixedDictProperties),
    enabled: deps.enabled
  });
  if (!result.ok) {
    return buildTrapDiagnosticItems(text, deps);
  }
  const rustItems = (result.result as { items?: unknown }).items;
  if (!Array.isArray(rustItems)) {
    return buildTrapDiagnosticItems(text, deps);
  }
  return renderRustTrapItems(rustItems) ?? buildTrapDiagnosticItems(text, deps);
}

/** Workspace types.xml location (python file -> owning root -> layout; multiple roots never mixed, missing root falls back to the first) */
function resolveTypesXmlPathForFile(fileName: string): string | null {
  const folder = vscode.workspace.workspaceFolders?.find(candidate =>
    fileName.startsWith(`${candidate.uri.fsPath}${path.sep}`) ||
    fileName.startsWith(`${candidate.uri.fsPath}/`)
  );
  const root = folder?.uri.fsPath ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  return root ? getDefinitionWorkspaceLayout(root).typesXmlPath : null;
}

/** FIXED_DICT property table build (listPropertyDefinitionsForFile + the type graph) */
async function collectFixedDictProperties(
  manager: EntityMappingManager,
  fileName: string
): Promise<Map<string, readonly string[]>> {
  const result = new Map<string, readonly string[]>();
  const properties = await manager.listPropertyDefinitionsForFile(fileName);
  let typesXmlPath: string | null | undefined;
  for (const property of properties) {
    const name = property.identity.propertyPath || property.identity.symbolName;
    if (name.includes('.') || property.identity.componentSlotName) {
      continue;
    }
    if (!property.typeName || result.has(name)) {
      continue;
    }
    if (typesXmlPath === undefined) { typesXmlPath = resolveTypesXmlPathForFile(fileName); }
    const shape = getTypeStorageShape(typesXmlPath, property.typeName);
    if (shape.kind === 'fixedDict') {
      result.set(name, shape.topLevelKeys);
    }
  }
  return result;
}

/** Entity script verdict: a path-face hit, or a def-attribution hit (same criteria as postDestroy) */
async function resolveEntityScriptFace(
  manager: EntityMappingManager,
  fileName: string
): Promise<boolean> {
  if (resolveEntityComponentFaceFromPath(fileName)) {
    return true;
  }
  try {
    const faces = await manager.getEntityComponentFacesForPythonFile(fileName);
    return Array.isArray(faces) && faces.length > 0;
  } catch {
    return false;
  }
}

export function wireTrapLintDiagnostics(
  context: vscode.ExtensionContext,
  entityMappingManager: EntityMappingManager
): void {
  const collection = vscode.languages.createDiagnosticCollection(TRAP_LINT_DIAGNOSTIC_COLLECTION);
  context.subscriptions.push(collection);

  const compute = async (document: vscode.TextDocument): Promise<void> => {
    if (document.languageId !== 'python') {
      return;
    }
    if (isManagedDirSourceDocument(document)) {
      collection.delete(document.uri);
      return;
    }
    const config = vscode.workspace.getConfiguration('kbengine');
    const enabled = {
      fixedDictMutation: config.get<boolean>('fixedDictMutationDiagnostics', true),
      destroyedEntityReference: config.get<boolean>('destroyedEntityReferenceDiagnostics', true),
      timerCleanup: config.get<boolean>('timerCleanupDiagnostics', true)
    };
    if (!enabled.fixedDictMutation && !enabled.destroyedEntityReference && !enabled.timerCleanup) {
      collection.delete(document.uri);
      return;
    }
    if (!(await resolveEntityScriptFace(entityMappingManager, document.fileName))) {
      collection.delete(document.uri);
      return;
    }
    const fixedDictProperties = enabled.fixedDictMutation
      ? await collectFixedDictProperties(entityMappingManager, document.fileName)
      : new Map<string, readonly string[]>();
    const items = await buildTrapDiagnosticItemsWithRust(document.getText(), {
      fixedDictProperties,
      enabled
    });
    collection.set(
      document.uri,
      items.map(item => {
        const diagnostic = new vscode.Diagnostic(
          new vscode.Range(item.line, item.character, item.line, item.character + item.length),
          item.message,
          item.severity === 'Warning'
            ? vscode.DiagnosticSeverity.Warning
            : vscode.DiagnosticSeverity.Information
        );
        diagnostic.source = 'kbengine';
        diagnostic.code = item.code;
        return diagnostic;
      })
    );
  };

  // No full sweep during activation (same criteria as postDestroy: the first use event counts)
  context.subscriptions.push(
    onFirstDisplay(document => { void compute(document); }),
    vscode.workspace.onDidChangeTextDocument(event => { if (event.contentChanges?.length === 0) return; void compute(event.document); }),
    vscode.workspace.onDidCloseTextDocument(document => { collection.delete(document.uri); })
  );

  context.subscriptions.push(
    vscode.languages.registerCodeActionsProvider(
      { language: 'python', scheme: 'file' },
      new FixedDictWholeReassignCodeActionProvider()
    )
  );
}

/**
 * quick fix: FIXED_DICT sub-key assignment -> the whole-reassignment idiom. Direct assignment of single-segment keys
 * only; augmented assignment/deep chains never impersonate (the pure-logic verdict lives in fixedDictMutationDiagnostics).
 */
export class FixedDictWholeReassignCodeActionProvider implements vscode.CodeActionProvider {
  provideCodeActions(
    document: vscode.TextDocument,
    range: vscode.Range,
    context: vscode.CodeActionContext
  ): vscode.CodeAction[] {
    const actions: vscode.CodeAction[] = [];
    for (const diagnostic of context.diagnostics) {
      if (diagnostic.code !== FIXED_DICT_MUTATION_DIAGNOSTIC_CODE) {
        continue;
      }
      const statementLine = document.lineAt(diagnostic.range.start.line).text.trim();
      const target = parseFixedDictTarget(statementLine);
      if (!target) {
        continue;
      }
      const replacement = buildFixedDictWholeReassignText(
        statementLine,
        target.property,
        target.key
      );
      if (!replacement) {
        continue;
      }
      const lineText = document.lineAt(diagnostic.range.start.line).text;
      const indent = lineText.length - lineText.trimStart().length;
      const edit = new vscode.WorkspaceEdit();
      edit.set(document.uri, [
        new vscode.TextEdit(
          new vscode.Range(diagnostic.range.start.line, 0, diagnostic.range.start.line, lineText.length),
          `${' '.repeat(indent)}${replacement}`
        )
      ]);
      const action = new vscode.CodeAction(WHOLE_REASSIGN_TITLE, vscode.CodeActionKind.QuickFix);
      action.diagnostics = [diagnostic];
      action.edit = edit;
      actions.push(action);
    }
    return actions;
  }
}

/** Statement -> {property, key} (quick fix target resolution; returns null on mismatch) */
function parseFixedDictTarget(
  statement: string
): { property: string; key: string } | null {
  const attr = /^\s*self\.(\w+)\.(\w+)\s*(?:=[^=])/.exec(statement);
  if (attr) {
    return { property: attr[1], key: attr[2] };
  }
  const subscript = /^\s*self\.(\w+)\[(?:'([^']+)'|"([^"]+)")\]\s*(?:=[^=])/.exec(statement);
  if (subscript) {
    return { property: subscript[1], key: subscript[2] ?? subscript[3] ?? '' };
  }
  return null;
}
