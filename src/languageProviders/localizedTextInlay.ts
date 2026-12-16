import * as vscode from 'vscode';
import { descendantsNamed, lineAtOffset, lineStarts, nodeText, parsePythonAst } from '../backend/pythonAst';
import type { LocalizedConstantBindingResult } from '../backend/localizedConstantBinding';
import type { SyntaxNode } from '@lezer/common';

export const LOCALIZED_TEXT_INLAY_MAX_LABEL_CHARS = 80;
const LOCALIZED_VALUE_TEXT_BUDGET = 72;

export interface LocalizedTextReference {
  name: string;
  line: number;
  endCharacter: number;
  call?: LocalizedTextCallContext;
}

export interface LocalizedTextCallContext {
  functionName: string;
  receiver: string | null;
  argumentIndex: number;
  offset?: number;
}

function isDeclarationOrWriteTarget(node: SyntaxNode, root: SyntaxNode): boolean {
  let parent = node.parent;
  while (parent && parent !== root) {
    if (parent.name === 'ImportStatement') return true;
    // Function/method names are not localized value references (e.g. skip `print` in
    // `print(MESSAGE_ID)` while keeping the argument reference).
    if (parent.name === 'CallExpression') {
      const args = descendantsNamed(parent, 'ArgList')[0];
      if (args && node.to <= args.from) return true;
    }
    if (parent.name === 'AssignStatement' || parent.name === 'UpdateStatement') {
      const operator = descendantsNamed(parent, 'AssignOp')[0] ?? descendantsNamed(parent, 'UpdateOp')[0];
      if (operator && node.from < operator.from) return true;
    }
    if (parent.name === 'FunctionDefinition' || parent.name === 'ClassDefinition') {
      const declarationName = descendantsNamed(parent, 'VariableName')[0];
      if (declarationName?.from === node.from && declarationName.to === node.to) return true;
    }
    parent = parent.parent;
  }
  return false;
}

/** Collect only symbol references on visible lines; import/declaration/write targets are excluded. */
export function collectLocalizedTextReferences(
  source: string,
  startLine: number,
  endLine: number
): LocalizedTextReference[] {
  const ast = parsePythonAst(source);
  const starts = lineStarts(source);
  const refs: LocalizedTextReference[] = [];
  for (const node of descendantsNamed(ast.root, 'VariableName')) {
    if (isDeclarationOrWriteTarget(node, ast.root)) continue;
    const line = lineAtOffset(starts, node.from);
    if (line < startLine || line > endLine) continue;
    refs.push({ name: nodeText(source, node), line, endCharacter: node.to - (starts[line] ?? 0), call: callContext(node, source) });
  }
  return refs;
}

function callContext(reference: SyntaxNode, source: string): LocalizedTextCallContext | undefined {
  let call: SyntaxNode | null = reference.parent;
  while (call && call.name !== 'CallExpression') call = call.parent;
  if (!call) return undefined;
  let argList: SyntaxNode | null = call.firstChild;
  while (argList && argList.name !== 'ArgList') argList = argList.nextSibling;
  const callee: SyntaxNode[] = [];
  for (let child = call.firstChild; child; child = child.nextSibling) if (child.name !== 'ArgList') callee.push(child);
  if (!argList || callee.length === 0) return undefined;
  let argumentIndex = 0;
  for (let child = argList.firstChild; child; child = child.nextSibling) {
    if (child.name === ',' && child.from < reference.from) argumentIndex += 1;
  }
  const calleeText = nodeText(source, callee[0]).trim();
  const parts = calleeText.split('.');
  const functionName = parts.pop();
  if (!functionName) return undefined;
  return { functionName, receiver: parts.length ? parts.join('.') : null, argumentIndex, offset: reference.from };
}

function truncateLocalizedText(text: string, maxChars = LOCALIZED_VALUE_TEXT_BUDGET): string {
  const characters = Array.from(text);
  if (characters.length <= maxChars) return text;
  return `${characters.slice(0, Math.max(0, maxChars - 1)).join('')}…`;
}

export type LocalizedTextReferenceResolver = (
  document: vscode.TextDocument,
  symbol: string,
  token: vscode.CancellationToken,
  call?: LocalizedTextCallContext
) => Promise<LocalizedConstantBindingResult | null>;

/** Read-only, visible-range localization hints. It does not consult Pyrefly or mutate source text. */
export class LocalizedTextInlayHintsProvider implements vscode.InlayHintsProvider {
  private readonly changeEmitter = new vscode.EventEmitter<void>();
  readonly onDidChangeInlayHints = this.changeEmitter.event;
  private readonly subscription?: vscode.Disposable;

  constructor(private readonly resolve: LocalizedTextReferenceResolver = async () => null,
    changed?: vscode.Event<void>) {
    if (changed) this.subscription = changed(() => this.changeEmitter.fire());
  }

  dispose(): void {
    this.subscription?.dispose();
    this.changeEmitter.dispose();
  }

  async provideInlayHints(
    document: vscode.TextDocument,
    range: vscode.Range,
    token: vscode.CancellationToken
  ): Promise<vscode.InlayHint[]> {
    const cancelled = (): boolean => token.isCancellationRequested || document.isClosed;
    if (cancelled() || document.languageId !== 'python') return [];
    const source = document.getText();
    const references = collectLocalizedTextReferences(source, range.start.line, range.end.line);
    const resolvedByName = new Map<string, LocalizedConstantBindingResult | null>();
    const hints: vscode.InlayHint[] = [];
    for (const reference of references) {
      if (cancelled()) return [];
      const resolutionKey = JSON.stringify([reference.name, reference.call ?? null]);
      let result = resolvedByName.get(resolutionKey);
      if (!resolvedByName.has(resolutionKey)) {
        try {
          result = await this.resolve(document, reference.name, token, reference.call);
        } catch {
          result = null;
        }
        resolvedByName.set(resolutionKey, result ?? null);
      }
      if (cancelled()) return [];
      if (result?.status !== 'resolved') continue;
      const text = truncateLocalizedText(result.value);
      const suffix = result.usedFallback ? ' ↩' : '';
      const label = ` · ${text}${suffix}`;
      hints.push(new vscode.InlayHint(
        new vscode.Position(reference.line, reference.endCharacter),
        label,
        vscode.InlayHintKind.Type
      ));
    }
    return cancelled() ? [] : hints;
  }
}
