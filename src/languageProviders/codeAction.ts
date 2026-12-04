// KODE-ARCH-001 pure-move split from src/languageProviders.ts (zero behavior change).
import * as vscode from 'vscode';
import { DefElementNode, getDirectChildElements, getElementText, getLineNumberAt } from '../backend/defParser';
import { DEF_METHOD_MISSING_DIAGNOSTIC_CODE, KBENGINE_DEF_METHOD_CONSISTENCY_REVALIDATE_COMMAND, buildMethodStubCode, type MethodStubBody } from '../backend/defMethodConsistency';
import { EntityMappingManager, EntityMethodSection } from '../entityMapping';
import { buildPythonMethodSkeletonWithTypes, entityNameOfDefFile } from '../backend/defPythonParity';
import { readSharedFileSnapshot } from '../sharedFileSnapshot';
import { RECEIVER_NONE_DIAGNOSTIC_CODE, buildReceiverNoneGuardEdit, buildReceiverNoneWrapEdit } from '../backend/receiverNoneDiagnostics';
import { KBEngineSectionName, METHOD_SECTIONS, getLanguageFeatureConfig, getNodeValue, parseDefAst } from './shared';
import { UNKNOWN_TYPE_DIAGNOSTIC_CODE } from './validation';
import { findDefSymbolInfo } from './navigation';
import { FIXED_DICT_NESTED_MUTATION_CODE } from '../backend/behaviorKnowledge';
import { buildFixedDictWholeReassignEdit } from '../backend/behaviorLints';
import { findRegisteredTypeSuggestions, getKnownTypeContext } from './completion';
import {
  serveCodeActionsFromRust,
  type CodeActionDiagnosticParam,
  type CodeActionFace
} from '../backend/kodeCoreShadowFaces';

/** The diagnostic input projection (vscode.Diagnostic -> wire face; code reconciliation already filtered at each provider) */
function diagnosticParamOf(diagnostic: vscode.Diagnostic): CodeActionDiagnosticParam {
  return {
    code: String(diagnostic.code),
    range: {
      start: { line: diagnostic.range.start.line, character: diagnostic.range.start.character },
      end: { line: diagnostic.range.end.line, character: diagnostic.range.end.character }
    },
    relatedFile: diagnostic.relatedInformation?.[0]?.location.uri.fsPath ?? null,
    relatedMessage: diagnostic.relatedInformation?.[0]?.message || null
  };
}

/** The Rust face -> vscode edits (the three-state EditFace projected straight; target faces in the same document use the original URI) */
function workspaceEditOfFace(document: vscode.TextDocument, face: CodeActionFace): vscode.WorkspaceEdit {
  const edit = new vscode.WorkspaceEdit();
  const target = face.edit.file === document.uri.fsPath ? document.uri : vscode.Uri.file(face.edit.file);
  switch (face.edit.type) {
    case 'replaceRange':
      edit.set(target, [
        new vscode.TextEdit(
          new vscode.Range(
            new vscode.Position(face.edit.range.startLine, face.edit.range.startChar),
            new vscode.Position(face.edit.range.endLine, face.edit.range.endChar)
          ),
          face.edit.newText
        )
      ]);
      break;
    case 'insertLine':
      edit.insert(target, new vscode.Position(face.edit.line, 0), face.edit.text);
      break;
    case 'replaceLines':
      edit.replace(target, new vscode.Range(face.edit.startLine, 0, face.edit.endLine, 0), face.edit.text);
      break;
  }
  return edit;
}

/** The l10n title picks a template per family and interpolates titleParams positionally (all string slots; the zh bundle never goes through the en interpolation string) */
function faceTitle(family: string, face: CodeActionFace): string {
  switch (family) {
    case 'typeReplacement':
      return vscode.l10n.t('Replace with registered type {name}', { name: face.titleParams[0] ?? '' });
    case 'parityMethod':
      return vscode.l10n.t('Generate method {name} → {file}:{line}', {
        name: face.titleParams[0] ?? '',
        file: face.titleParams[1] ?? '',
        line: face.titleParams[2] ?? ''
      });
    case 'receiverNone':
      return face.edit.type === 'replaceLines'
        ? vscode.l10n.t('Wrap with null guard (if self.{receiver}:)', { receiver: face.titleParams[0] ?? '' })
        : vscode.l10n.t('Insert None guard (if not self.{receiver}: return)', { receiver: face.titleParams[0] ?? '' });
    default:
      return vscode.l10n.t('Whole reassign: rewrite FIXED_DICT sub-key assignment as top-level assignment');
  }
}

function faceKind(face: CodeActionFace): vscode.CodeActionKind {
  return face.kind === 'Refactor' ? vscode.CodeActionKind.Refactor : vscode.CodeActionKind.QuickFix;
}

/**
 * face.diagnosticStartLine -> diagnostic pairing: same-line diagnostics pair 1:1 in face order; when faces outnumber
 * diagnostics (the receiver family's wrap-style + early-exit two faces on one diagnostic) it clamps and reuses the
 * first — the semantics are "which diagnostic this action fixes" metadata, the same shape as TS's per-diagnostic output.
 */
function pairedDiagnostics(
  faces: readonly CodeActionFace[],
  diagnostics: readonly vscode.Diagnostic[]
): (vscode.Diagnostic | undefined)[] {
  const byLine = new Map<number, vscode.Diagnostic[]>();
  for (const diagnostic of diagnostics) {
    const line = diagnostic.range.start.line;
    const bucket = byLine.get(line) ?? [];
    bucket.push(diagnostic);
    byLine.set(line, bucket);
  }
  const usedPerLine = new Map<number, number>();
  return faces.map(face => {
    const bucket = byLine.get(face.diagnosticStartLine);
    if (!bucket || bucket.length === 0) {
      return undefined;
    }
    const used = usedPerLine.get(face.diagnosticStartLine) ?? 0;
    usedPerLine.set(face.diagnosticStartLine, used + 1);
    return bucket[Math.min(used, bucket.length - 1)];
  });
}

/** The Rust faces -> vscode.CodeAction[] (title/kind/edits/paired diagnostics, all four projected) */
function facesToCodeActions(
  document: vscode.TextDocument,
  family: string,
  faces: readonly CodeActionFace[],
  matched: readonly vscode.Diagnostic[]
): vscode.CodeAction[] {
  const paired = pairedDiagnostics(faces, matched);
  return faces.map((face, index) => {
    const action = new vscode.CodeAction(faceTitle(family, face), faceKind(face));
    const diagnostic = paired[index];
    if (diagnostic) {
      action.diagnostics = [diagnostic];
    }
    action.edit = workspaceEditOfFace(document, face);
    return action;
  });
}

export class KBEngineTypeCodeActionProvider implements vscode.CodeActionProvider {
  /**
   * IDE-NAV-013: correction candidates for the unregistered-type diagnostic — only near-miss replacement edits of
   * already-registered types (builtin + types.xml custom + entities) are offered (QuickFix); candidates reconcile
   * with the diagnostic on code; no automatic types.xml declaration creation (a hard boundary — no command-style/
   * cross-file actions of any kind).
   * Rust-first (RUST-143 batch 3): assembly decisions go through the textDocument/codeAction typeReplacement
   * family (the registered near-miss universe is still TS getKnownTypeContext's assembly input); gate-closed/
   * malformed faces fall back to TS's existing implementation (never partially adopted).
   */
  async provideCodeActions(
    document: vscode.TextDocument,
    range: vscode.Range,
    context: vscode.CodeActionContext,
    token?: vscode.CancellationToken
  ): Promise<vscode.CodeAction[]> {
    if (token?.isCancellationRequested) {
      return [];
    }
    const known = getKnownTypeContext(document);
    const registered = [...known.builtins, ...known.customTypes, ...known.entityTypes];
    const matched = context.diagnostics.filter(
      diagnostic =>
        diagnostic.code === UNKNOWN_TYPE_DIAGNOSTIC_CODE &&
        diagnosticRangeIntersects(diagnostic.range, range) &&
        !!document.getText(diagnostic.range).trim()
    );
    const faces = await serveCodeActionsFromRust(
      document,
      {
        family: 'typeReplacement',
        range: { start: range.start, end: range.end },
        diagnostics: matched.map(diagnosticParamOf),
        registered,
        snapshotText: null
      },
      () => token?.isCancellationRequested ?? false
    );
    if (faces !== null) {
      if (token?.isCancellationRequested) {
        return [];
      }
      return facesToCodeActions(document, 'typeReplacement', faces, matched);
    }
    const actions: vscode.CodeAction[] = [];
    for (const diagnostic of context.diagnostics) {
      if (diagnostic.code !== UNKNOWN_TYPE_DIAGNOSTIC_CODE) {
        continue;
      }
      if (!diagnosticRangeIntersects(diagnostic.range, range)) {
        continue;
      }
      const unknownName = document.getText(diagnostic.range).trim();
      if (!unknownName) {
        continue;
      }
      for (const candidate of findRegisteredTypeSuggestions(unknownName, registered)) {
        const edit = new vscode.WorkspaceEdit();
        edit.set(document.uri, [new vscode.TextEdit(diagnostic.range, candidate)]);
        const action = new vscode.CodeAction(
          vscode.l10n.t('Replace with registered type {name}', { name: candidate }),
          vscode.CodeActionKind.QuickFix
        );
        action.diagnostics = [diagnostic];
        action.edit = edit;
        actions.push(action);
      }
    }
    return actions;
  }
}

/** The diagnostic range intersects the request range (line/col compared directly; the stand-in Range has no intersection face) */
export function diagnosticRangeIntersects(left: vscode.Range, right: vscode.Range): boolean {
  const positionValue = (position: vscode.Position): number => position.line * 1_000_000 + position.character;
  return positionValue(left.start) <= positionValue(right.end)
    && positionValue(right.start) <= positionValue(left.end);
}

/**
 * IDE-NAV-014: the Python class block's insertion point. From the class header (`class <name>` at column 0) to the first
 * non-blank line with indent <4 is the class body; the insertion point = the line after the body's last non-blank
 * line (an empty body = the line after the class header, no blank-line prefix; a non-empty body adds one blank line as
 * separation). A class block that cannot be found returns null — no guessing.
 */
export function findPythonClassInsertionPoint(
  content: string,
  className: string
): { line: number; blankPrefix: boolean } | null {
  const lines = content.split('\n');
  const classRegex = new RegExp(`^class\\s+${className}(\\s|\\(|:|$)`);
  let classLine = -1;
  for (let index = 0; index < lines.length; index += 1) {
    if (classRegex.test(lines[index])) {
      classLine = index;
      break;
    }
  }
  if (classLine < 0) {
    return null;
  }

  let lastBodyLine = classLine;
  for (let index = classLine + 1; index < lines.length; index += 1) {
    const text = lines[index];
    if (!text.trim()) {
      continue;
    }
    const indent = text.match(/^\s*/)?.[0].length ?? 0;
    if (indent < 4) {
      break;
    }
    lastBodyLine = index;
  }
  return { line: lastBodyLine + 1, blankPrefix: lastBodyLine > classLine };
}

/** The empty method skeleton: the def name (self, parameters mapped from the <Arg> types) + a body (pass/raise configurable).
 * C-19 delivery 2: signature parameters map from the def's types (builtin annotations int/float/str/bool/bytes;
 * the other bare argN never emit an unimported name); the body is configurable via kbengine.entity.methodStubBody. */
export function buildPythonMethodSkeleton(
  methodName: string,
  argTypes: string[],
  body: MethodStubBody
): string {
  return buildMethodStubCode(methodName, argTypes, body);
}

export class KBEngineMethodImplementationCodeActionProvider implements vscode.CodeActionProvider {
  /**
   * IDE-NAV-014: empty-method generation for a def's missing implementations. The acceptance criteria: a same-named
   * implementation already existing (the same query face as Go to Implementations) is never generated twice; the action
   * shows the target file and insertion point; the insertion point is computed from the target file's current text
   * (open buffers preferred); the edit is only an insertion inside the target script — no file creation, the def never
   * touched; property sections/non-defs/cancel yield nothing.
   */
  constructor(private entityMappingManager: EntityMappingManager) {}

  async provideCodeActions(
    document: vscode.TextDocument,
    range: vscode.Range,
    _context: vscode.CodeActionContext,
    token?: vscode.CancellationToken
  ): Promise<vscode.CodeAction[]> {
    if (token?.isCancellationRequested) {
      return [];
    }
    if (
      document.languageId !== 'kbengine-def' &&
      !document.fileName.toLowerCase().endsWith('.def')
    ) {
      return [];
    }
    const wordRange = document.getWordRangeAtPosition(range.start, /\w+/);
    if (!wordRange) {
      return [];
    }
    const symbolInfo = findDefSymbolInfo(document, range.start, document.getText(wordRange));
    if (!symbolInfo || !METHOD_SECTIONS.has(symbolInfo.section)) {
      return [];
    }
    const ast = parseDefAst(document);
    if (!ast) {
      return [];
    }
    const identity = await this.entityMappingManager.resolveDefinitionSymbolAtPosition(
      document.fileName,
      getLineNumberAt(ast, symbolInfo.symbolNode.tagStart),
      symbolInfo.symbolNode.name,
      symbolInfo.section as EntityMethodSection
    );
    if (!identity || token?.isCancellationRequested) {
      return [];
    }

    // A same-named implementation exists: never generated twice (the same implementation query face as Go to Implementations)
    const implementations =
      await this.entityMappingManager.listMethodImplementationsByIdentity(identity, token);
    if (token?.isCancellationRequested) {
      return [];
    }
    if (implementations.length > 0) {
      return [];
    }

    const ownerFiles =
      await this.entityMappingManager.listOwnerScriptFilesForIdentity(identity, token);
    if (token?.isCancellationRequested || ownerFiles.length === 0) {
      return [];
    }
    const targetFile = ownerFiles[0];

    const snapshot = readSharedFileSnapshot(targetFile);
    if (!snapshot) {
      return [];
    }
    const insertion = findPythonClassInsertionPoint(snapshot.content, identity.ownerName);
    if (!insertion) {
      return [];
    }

    // C-19 delivery 2: parameters map from the def's <Arg> text (the same source as the index's declaredArgs, a single
    // source of truth), and the body goes through config (pass by default / raise configurable).
    const argTypes = getDirectChildElements(symbolInfo.symbolNode)
      .filter(node => node.name === 'Arg')
      .map(node => getElementText(node).trim());
    const skeleton = buildPythonMethodSkeleton(
      symbolInfo.symbolNode.name,
      argTypes,
      getLanguageFeatureConfig().methodStubBody
    );

    const edit = new vscode.WorkspaceEdit();
    edit.insert(
      vscode.Uri.file(targetFile),
      new vscode.Position(insertion.line, 0),
      insertion.blankPrefix ? `\n${skeleton}` : skeleton
    );
    const action = new vscode.CodeAction(
      vscode.l10n.t('Generate empty implementation {name} → {file}:{line}', {
        name: symbolInfo.symbolNode.name,
        file: targetFile,
        line: insertion.line + 1
      }),
      vscode.CodeActionKind.Refactor
    );
    action.edit = edit;
    // C-19 delivery 2: after the edit applies, recompute the source def document's missing-implementation diagnostics
    // (the diagnostics go away). VS Code applies action.edit before running action.command; the command recomputes
    // consistency keyed on the def URI, never depending on the Python file being open (editing an on-disk file does not necessarily fire events).
    action.command = {
      command: KBENGINE_DEF_METHOD_CONSISTENCY_REVALIDATE_COMMAND,
      title: 'Revalidate def method consistency',
      arguments: [document.uri.toString()]
    };
    return [action];
  }
}

/**
 * The C-19 def<->Python consistency diagnostic's code (the single source of truth = defMethodConsistency's
 * DEF_METHOD_MISSING_DIAGNOSTIC_CODE = the Rust lint rule id `def-method-missing-in-python`).
 * KODE-AUD-002: all three parties (the TS producer/the Provider CodeAction/the Rust lint) share one value, otherwise the
 * CodeAction's strict comparison never matches -> forever empty. The reverse rule (python-method-not-in-def) has no
 * CodeAction hookup and stays outside this reconciliation.
 */
export const DEF_PYTHON_PARITY_DIAGNOSTIC_CODE = DEF_METHOD_MISSING_DIAGNOSTIC_CODE;

/**
 * C-19 delivery 2: the one-click generation CodeAction for the def-method-missing-in-python diagnostic.
 * Appears only on "def has it, Python doesn't" methods (the diagnostic code reconciles), generating a method
 * skeleton at the target Python class's end (signature parameters mapped from the def's `<Arg>` types; the body
 * defaults to raise NotImplementedError, configurable to pass); after generation consistency recomputes automatically
 * (diagnostics cleared, via the existing observeRustDefFindings rescan). The target file comes from the diagnostic's
 * bidirectional location face (relatedInformation), under the same resolution criteria as the lint rule — never re-guessed.
 */
export class KBEngineDefPythonParityCodeActionProvider implements vscode.CodeActionProvider {
  /**
   * C-19 delivery 2: the one-click generation CodeAction for the def-method-missing-in-python diagnostic.
   * Appears only on "def has it, Python doesn't" methods (the diagnostic code reconciles), generating a method
   * skeleton at the target Python class's end (signature parameters mapped from the def's `<Arg>` types; the body
   * defaults to raise NotImplementedError, configurable to pass); after generation consistency recomputes automatically
   * (diagnostics cleared, via the existing observeRustDefFindings rescan). The target file comes from the diagnostic's
   * bidirectional location face (relatedInformation), under the same resolution criteria as the lint rule — never re-guessed.
   * Rust-first (RUST-143 batch 3): the parityMethod family's assembly goes through textDocument/codeAction
   * (the target python's readSharedFileSnapshot snapshot as input); the snapshot face is a single-snapshot contract
   * — Rust runs only when every diagnostic targets the same file (multi-target per-diagnostic snapshots stay on the
   * TS lane); gate-closed/malformed faces fall back to TS's existing implementation (never partially adopted).
   */
  async provideCodeActions(
    document: vscode.TextDocument,
    range: vscode.Range,
    context: vscode.CodeActionContext,
    token?: vscode.CancellationToken
  ): Promise<vscode.CodeAction[]> {
    if (token?.isCancellationRequested) {
      return [];
    }
    if (
      document.languageId !== 'kbengine-def' &&
      !document.fileName.toLowerCase().endsWith('.def')
    ) {
      return [];
    }
    const matched = context.diagnostics.filter(
      diagnostic =>
        diagnostic.code === DEF_PYTHON_PARITY_DIAGNOSTIC_CODE &&
        diagnosticRangeIntersects(diagnostic.range, range)
    );
    const targets = matched.map(
      diagnostic => diagnostic.relatedInformation?.[0]?.location.uri.fsPath
    );
    const singleTarget = targets[0];
    const snapshotText =
      singleTarget !== undefined && targets.every(target => target === singleTarget)
        ? readSharedFileSnapshot(singleTarget)?.content ?? null
        : null;
    const faces = await serveCodeActionsFromRust(
      document,
      {
        family: 'parityMethod',
        range: { start: range.start, end: range.end },
        diagnostics: matched.map(diagnosticParamOf),
        registered: [],
        snapshotText
      },
      () => token?.isCancellationRequested ?? false
    );
    if (faces !== null) {
      if (token?.isCancellationRequested) {
        return [];
      }
      return facesToCodeActions(document, 'parityMethod', faces, matched);
    }
    const actions: vscode.CodeAction[] = [];
    const seen = new Set<string>();
    for (const diagnostic of context.diagnostics) {
      if (diagnostic.code !== DEF_PYTHON_PARITY_DIAGNOSTIC_CODE) {
        continue;
      }
      if (!diagnosticRangeIntersects(diagnostic.range, range)) {
        continue;
      }
      // The bidirectional location face: the target Python file + class name (the lint rule's same resolution criteria).
      const related = diagnostic.relatedInformation?.[0];
      if (!related) {
        continue;
      }
      const targetFile = related.location.uri.fsPath;
      const className = related.message || entityNameOfDefFile(document.fileName);
      const methodName = document.getText(diagnostic.range).trim();
      if (!methodName) {
        continue;
      }
      const dedupeKey = `${targetFile}:${methodName}`;
      if (seen.has(dedupeKey)) {
        continue;
      }
      seen.add(dedupeKey);

      const argTypes = collectMethodArgTypes(document, methodName);
      const snapshot = readSharedFileSnapshot(targetFile);
      if (!snapshot) {
        continue;
      }
      const insertion = findPythonClassInsertionPoint(snapshot.content, className);
      if (!insertion) {
        continue;
      }
      const skeleton = buildPythonMethodSkeletonWithTypes(methodName, argTypes);

      const edit = new vscode.WorkspaceEdit();
      edit.insert(
        vscode.Uri.file(targetFile),
        new vscode.Position(insertion.line, 0),
        insertion.blankPrefix ? `\n${skeleton}` : skeleton
      );
      const action = new vscode.CodeAction(
        vscode.l10n.t('Generate method {name} → {file}:{line}', {
          name: methodName,
          file: targetFile,
          line: insertion.line + 1
        }),
        vscode.CodeActionKind.QuickFix
      );
      action.diagnostics = [diagnostic];
      action.edit = edit;
      actions.push(action);
    }
    return actions;
  }
}

/**
 * Takes the same-named method node's `<Arg>` type sequence from the def document (the signature type mapping's
 * input); unresolvable (a same-named property section/the position not on a method name) -> an empty array
 * (a (self)-only signature).
 */
export function collectMethodArgTypes(document: vscode.TextDocument, methodName: string): string[] {
  const ast = parseDefAst(document);
  if (!ast?.root) {
    return [];
  }
  const methodNode = findMethodElementByName(ast.root, methodName);
  if (!methodNode) {
    return [];
  }
  return getDirectChildElements(methodNode)
    .filter(node => node.name === 'Arg')
    .map(getNodeValue);
}

/** DFS finds the same-named method element inside the method sections (BaseMethods/CellMethods/ClientMethods). */
export function findMethodElementByName(root: DefElementNode, name: string): DefElementNode | null {
  const stack: DefElementNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (METHOD_SECTIONS.has(node.name as KBEngineSectionName)) {
      for (const child of node.children) {
        if (child.kind === 'element' && child.name === name) {
          return child;
        }
      }
    }
    for (const child of node.children) {
      if (child.kind === 'element') {
        stack.push(child);
      }
    }
  }
  return null;
}

/**
 * IDE-LINT-012: picks the receiver on the diagnostic line by interval ownership — scans `self.<cell|base|client>.<method>`
 * calls and takes the receiver whose method-name token intersects the diagnostic range `[startChar, endChar)`;
 * returns its role, or null (the range covers no self.<receiver>.<method>, no guessing). A real diagnostic
 * range hugs the method-name token (the intersection is unique); a loose range also assigns by the first intersection,
 * so two different receivers on one line never cross-contaminate.
 */
export function receiverFromDiagnosticLine(
  lineText: string,
  startChar: number,
  endChar: number
): 'cell' | 'base' | 'client' | null {
  const callRe = /\bself\.(cell|base|client)\s*\.\s*([A-Za-z_][A-Za-z0-9_]*)/g;
  let match: RegExpExecArray | null;
  while ((match = callRe.exec(lineText)) !== null) {
    const methodStart = match.index + match[0].length - match[2].length;
    const methodEnd = methodStart + match[2].length;
    if (startChar < methodEnd && endChar > methodStart) {
      return match[1] as 'cell' | 'base' | 'client';
    }
  }
  return null;
}

export class KBEngineReceiverNoneGuardCodeActionProvider implements vscode.CodeActionProvider {
  /**
   * B-7 (the 2026-10-29 user order): the receiver-none diagnostic's quick fix — insert an early-exit guard
   * `if not self.<receiver>:\n    return` before the using line (the guard text is produced by
   * receiverNoneDiagnostics.buildReceiverNoneGuardEdit, a pure function; the form is exactly the diagnostic face's
   * own early-exit guard family, and after insertion a recompute at that spot no longer reports). The code reconciles
   * kbengine.receiverNone: a section-mismatched code/a codeless diagnostic stays out (routing problems are not
   * null-check problems); the receiver is extracted from the diagnostic line's text (self.<cell|base|client>.);
   * if it cannot be extracted, no guessing; same-line same-code diagnostics dedupe to one action; it touches only this
   * document, no command-style actions.
   * Rust-first (RUST-143 batch 3): the receiverNone family's assembly (receiver interval ownership +
   * wrap-style preferred/early-exit second) goes through textDocument/codeAction; gate-closed/malformed faces fall
   * back to TS's existing implementation (never partially adopted).
   */
  async provideCodeActions(
    document: vscode.TextDocument,
    range: vscode.Range,
    context: vscode.CodeActionContext,
    token?: vscode.CancellationToken
  ): Promise<vscode.CodeAction[]> {
    if (token?.isCancellationRequested) {
      return [];
    }
    const matched = context.diagnostics.filter(
      diagnostic =>
        diagnostic.code === RECEIVER_NONE_DIAGNOSTIC_CODE &&
        diagnosticRangeIntersects(diagnostic.range, range)
    );
    const faces = await serveCodeActionsFromRust(
      document,
      {
        family: 'receiverNone',
        range: { start: range.start, end: range.end },
        diagnostics: matched.map(diagnosticParamOf),
        registered: [],
        snapshotText: null
      },
      () => token?.isCancellationRequested ?? false
    );
    if (faces !== null) {
      if (token?.isCancellationRequested) {
        return [];
      }
      return facesToCodeActions(document, 'receiverNone', faces, matched);
    }
    const actions: vscode.CodeAction[] = [];
    const seen = new Set<string>();
    for (const diagnostic of context.diagnostics) {
      if (diagnostic.code !== RECEIVER_NONE_DIAGNOSTIC_CODE) {
        continue;
      }
      if (!diagnosticRangeIntersects(diagnostic.range, range)) {
        continue;
      }
      const line = diagnostic.range.start.line;
      // IDE-LINT-012: the receiver comes from the call the diagnostic anchors — the diagnostic range covers
      // the method-name token of `self.<r>.<method>`; with two different receivers on one line (e.g. `self.cell.a(); self.base.b()`)
      // the corresponding receiver must be picked by interval ownership, never the line's first self.<r>. Otherwise the first
      // receiver's fix would be mis-applied to the second's diagnostic. No receiver locatable inside the range means none is offered (no guessing).
      const receiver = receiverFromDiagnosticLine(
        document.lineAt(line).text,
        diagnostic.range.start.character,
        diagnostic.range.end.character
      );
      if (receiver === null) {
        continue;
      }
      const dedupeKey = `${receiver}:${line}`;
      if (seen.has(dedupeKey)) {
        continue;
      }
      const text = document.getText();
      const wrap = buildReceiverNoneWrapEdit(text, line, receiver);
      const guard = buildReceiverNoneGuardEdit(text, line, receiver);
      if (!wrap && !guard) {
        continue;
      }
      seen.add(dedupeKey);
      // The wrap style (the 2026-10-30 user order): continue after the not-None verdict; the common operation; preferred, ranked first
      if (wrap) {
        const lines = text.split(/\r?\n/);
        const trailingNewline =
          wrap.endLine < lines.length || (wrap.endLine === lines.length && text.endsWith('\n'));
        const wrapEdit = new vscode.WorkspaceEdit();
        wrapEdit.replace(
          document.uri,
          new vscode.Range(wrap.startLine, 0, wrap.endLine, 0),
          trailingNewline ? `${wrap.text}\n` : wrap.text
        );
        const wrapAction = new vscode.CodeAction(
          vscode.l10n.t('Wrap with null guard (if self.{receiver}:)', { receiver }),
          vscode.CodeActionKind.QuickFix
        );
        wrapAction.diagnostics = [diagnostic];
        wrapAction.edit = wrapEdit;
        actions.push(wrapAction);
      }
      // The early-exit style: keeps B-7's existing criteria; second choice
      if (guard) {
        const edit = new vscode.WorkspaceEdit();
        edit.insert(document.uri, new vscode.Position(guard.line, 0), guard.text);
        const action = new vscode.CodeAction(
          vscode.l10n.t('Insert None guard (if not self.{receiver}: return)', { receiver }),
          vscode.CodeActionKind.QuickFix
        );
        action.diagnostics = [diagnostic];
        action.edit = edit;
        actions.push(action);
      }
    }
    return actions;
  }
}

/**
 * C-23 (delivery 2): the quick fix for the FIXED_DICT sub-key assignment diagnostic (kbengine.fixedDictNestedMutation)
 * — rewrites the whole-line sub-key assignment into the whole-reassign idiom (`_fd = self.<prop>` ->
 * `_fd[subkey] = value` -> `self.<prop> = _fd`; the edit is produced by behaviorLints'
 * buildFixedDictWholeReassignEdit, a pure function; after the replacement the top-level assignment takes the engine's
 * sync path, and a recompute at that spot no longer reports). The code reconciles: other codes stay out; a line-text
 * shape mismatch (multi-statement lines/cross-line) stays out (no guessing); only this document's line is touched.
 */
export class KBEngineFixedDictWholeReassignCodeActionProvider implements vscode.CodeActionProvider {
  /**
   * C-23 (delivery 2): the quick fix for the FIXED_DICT sub-key assignment diagnostic (kbengine.fixedDictNestedMutation)
   * — rewrites the whole-line sub-key assignment into the whole-reassign idiom (`_fd = self.<prop>` ->
   * `_fd[subkey] = value` -> `self.<prop> = _fd`; the edit is produced by behaviorLints'
   * buildFixedDictWholeReassignEdit, a pure function; after the replacement the top-level assignment takes the engine's
   * sync path, and a recompute at that spot no longer reports). The code reconciles: other codes stay out; a line-text
   * shape mismatch (multi-statement lines/cross-line) stays out (no guessing); only this document's line is touched.
   * Rust-first (RUST-143 batch 3): the fixedDict family's assembly (shape discrimination + whole-line segment
   * replacement) goes through textDocument/codeAction; gate-closed/malformed faces fall back to TS's existing
   * implementation (never partially adopted).
   */
  async provideCodeActions(
    document: vscode.TextDocument,
    range: vscode.Range,
    context: vscode.CodeActionContext,
    token?: vscode.CancellationToken
  ): Promise<vscode.CodeAction[]> {
    if (token?.isCancellationRequested) {
      return [];
    }
    const matched = context.diagnostics.filter(
      diagnostic =>
        diagnostic.code === FIXED_DICT_NESTED_MUTATION_CODE &&
        diagnosticRangeIntersects(diagnostic.range, range)
    );
    const faces = await serveCodeActionsFromRust(
      document,
      {
        family: 'fixedDict',
        range: { start: range.start, end: range.end },
        diagnostics: matched.map(diagnosticParamOf),
        registered: [],
        snapshotText: null
      },
      () => token?.isCancellationRequested ?? false
    );
    if (faces !== null) {
      if (token?.isCancellationRequested) {
        return [];
      }
      return facesToCodeActions(document, 'fixedDict', faces, matched);
    }
    const actions: vscode.CodeAction[] = [];
    const seen = new Set<number>();
    for (const diagnostic of context.diagnostics) {
      if (diagnostic.code !== FIXED_DICT_NESTED_MUTATION_CODE) {
        continue;
      }
      if (!diagnosticRangeIntersects(diagnostic.range, range)) {
        continue;
      }
      const line = diagnostic.range.start.line;
      if (seen.has(line)) {
        continue;
      }
      const edit = buildFixedDictWholeReassignEdit(document.getText(), line);
      if (!edit) {
        continue;
      }
      seen.add(line);
      const workspaceEdit = new vscode.WorkspaceEdit();
      const lines = document.getText().split(/\r?\n/);
      const trailingNewline = edit.endLine < lines.length;
      workspaceEdit.replace(
        document.uri,
        new vscode.Range(edit.startLine, 0, edit.endLine, 0),
        trailingNewline ? `${edit.text}\n` : edit.text
      );
      const action = new vscode.CodeAction(
        vscode.l10n.t('Whole reassign: rewrite FIXED_DICT sub-key assignment as top-level assignment'),
        vscode.CodeActionKind.QuickFix
      );
      action.diagnostics = [diagnostic];
      action.edit = workspaceEdit;
      actions.push(action);
    }
    return actions;
  }
}
