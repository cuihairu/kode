// KODE-ARCH-001 pure-move split from src/languageProviders.ts (zero behavior change).
import * as path from 'path';
import * as vscode from 'vscode';
import { getLineNumberAt } from '../backend/defParser';
import { EntityMappingManager, EntityMethodSection } from '../entityMapping';
import { METHOD_DECLARATION_PATTERN } from '../backend/rpcCodeLens';
import { METHOD_SECTIONS, parseDefAst } from './shared';
import { findDefSymbolInfo, resolveDefMethodPythonTarget } from './navigation';
export class KBEngineCallHierarchyProvider implements vscode.CallHierarchyProvider {
  constructor(private entityMappingManager: EntityMappingManager) {}

  async prepareCallHierarchy(
    document: vscode.TextDocument,
    position: vscode.Position
  ): Promise<vscode.CallHierarchyItem | vscode.CallHierarchyItem[] | null> {
    if (document.languageId === 'python') {
      const pythonMethod = await this.entityMappingManager.resolvePythonMethodAtPosition(
        document.fileName,
        position.line + 1,
        position.character
      );
      return pythonMethod ? createPythonCallHierarchyItem(pythonMethod) : null;
    }

    if (document.languageId === 'kbengine-def' || document.fileName.toLowerCase().endsWith('.def')) {
      const range = document.getWordRangeAtPosition(position, /\w+/);
      if (!range) {
        return null;
      }

      const word = document.getText(range);
      const symbolInfo = findDefSymbolInfo(document, position, word);
      if (!symbolInfo || !METHOD_SECTIONS.has(symbolInfo.section)) {
        return null;
      }

      // Unreachable (batch 62 verdict): a non-empty symbolInfo means the previous parseDefAst already got the AST
      // (getDefNodeAtWord->getDefNodeAtPosition necessarily returns null when ast is empty),
      // and this branch's languageId/file-name conditions already satisfy the parseDefAst whitelist; a synchronous repeat parse
      // of the same document cannot flip the verdict to empty.
      const ast = parseDefAst(document);
      /* istanbul ignore start */
      if (!ast) {
        return null;
      }
      /* istanbul ignore stop */

      const identity = await this.entityMappingManager.resolveDefinitionSymbolAtPosition(
        document.fileName,
        getLineNumberAt(ast, symbolInfo.symbolNode.tagStart),
        symbolInfo.symbolNode.name,
        symbolInfo.section as EntityMethodSection
      );

      // IDE-NAV-015: same chain as F12 (resolveDefMethodPythonTarget: identity
      // binding/owner + globally unique -> convention chain); the same RPC/mixin method gives the same target through both entries;
      // the empty arm is honestly null (F12's hint + registration fallback is not a python target, hierarchy does not borrow it).
      const target = await resolveDefMethodPythonTarget(
        document,
        symbolInfo.symbolNode.name,
        symbolInfo.section as EntityMethodSection,
        this.entityMappingManager,
        identity
      );
      if (!target) {
        return null;
      }

      return createPythonCallHierarchyItem({
        filePath: target.filePath,
        methodName: symbolInfo.symbolNode.name,
        line: target.line,
        character: target.character
      });
    }

    return null;
  }

  async provideCallHierarchyIncomingCalls(
    item: vscode.CallHierarchyItem, token?: vscode.CancellationToken
  ): Promise<vscode.CallHierarchyIncomingCall[]> {
    if (token?.isCancellationRequested) return [];
    const calls = await this.entityMappingManager.getIncomingPythonMethodCalls(item.uri.fsPath, item.name, token);
    if (token?.isCancellationRequested) return [];
    return calls.map(call => new vscode.CallHierarchyIncomingCall(
      createPythonCallHierarchyItem(call.caller),
      [createSelectionRange(call.callLine, call.callCharacter, item.name)]
    ));
  }

  async provideCallHierarchyOutgoingCalls(
    item: vscode.CallHierarchyItem, token?: vscode.CancellationToken
  ): Promise<vscode.CallHierarchyOutgoingCall[]> {
    if (token?.isCancellationRequested) return [];
    const calls = await this.entityMappingManager.getOutgoingPythonMethodCalls(item.uri.fsPath, item.name, token);
    if (token?.isCancellationRequested) return [];
    return calls.map(call => new vscode.CallHierarchyOutgoingCall(
      createPythonCallHierarchyItem(call),
      [createSelectionRange(call.line, call.character, call.methodName)]
    ));
  }
}

export function getPythonMethodDeclarationAtPosition(lineText: string, character: number): string | null {
  const match = METHOD_DECLARATION_PATTERN.exec(lineText);
  if (!match) {
    return null;
  }

  const methodName = match[1];
  const nameStart = lineText.indexOf(methodName);
  const nameEnd = nameStart + methodName.length;
  if (character < nameStart || character > nameEnd) {
    return null;
  }

  return methodName;
}

export function createPythonCallHierarchyItem(
  method: { filePath: string; methodName: string; line: number; character: number }
): vscode.CallHierarchyItem {
  const selectionRange = createSelectionRange(method.line, method.character, method.methodName);
  return new vscode.CallHierarchyItem(
    vscode.SymbolKind.Method,
    method.methodName,
    path.basename(method.filePath),
    vscode.Uri.file(method.filePath),
    selectionRange,
    selectionRange
  );
}

export function createSelectionRange(line: number, character: number, text: string): vscode.Range {
  return new vscode.Range(
    new vscode.Position(Math.max(line - 1, 0), Math.max(character, 0)),
    new vscode.Position(Math.max(line - 1, 0), Math.max(character, 0) + text.length)
  );
}
