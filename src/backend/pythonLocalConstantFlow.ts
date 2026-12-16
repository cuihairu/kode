import { nodeText, parsePythonAst } from './pythonAst';
import type { SyntaxNode } from '@lezer/common';

export type LocalConstantAliasResult =
  | { status: 'resolved'; alias: string }
  | { status: 'unknown'; reason: 'no-assignment' | 'dynamic' | 'branch-conflict' | 'incomplete-branch' | 'scope' };

function children(node: SyntaxNode): SyntaxNode[] {
  const result: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) result.push(child);
  return result;
}

function allNodesNamed(root: SyntaxNode, name: string): SyntaxNode[] {
  const result: SyntaxNode[] = [];
  const visit = (node: SyntaxNode): void => {
    if (node.name === name) result.push(node);
    for (let child = node.firstChild; child; child = child.nextSibling) visit(child);
  };
  visit(root);
  return result;
}

/** Resolve a local name only when every preceding assignment has the same bare constant alias. */
export function resolvePythonLocalConstantAliasAtPosition(
  source: string,
  localName: string,
  offset: number
): LocalConstantAliasResult {
  const root = parsePythonAst(source).root;
  const fn = allNodesNamed(root, 'FunctionDefinition')
    .filter(candidate => candidate.from <= offset && offset < candidate.to)
    .sort((left, right) => (left.to - left.from) - (right.to - right.from))[0];
  if (!fn) return { status: 'unknown', reason: 'scope' };
  const aliases: string[] = [];
  let hasUnconditionalAssignment = false;
  for (const assignment of allNodesNamed(fn, 'AssignStatement')) {
    if (assignment.from >= offset) continue;
    let owner = assignment.parent;
    while (owner && owner !== fn && owner.name !== 'FunctionDefinition') owner = owner.parent;
    if (owner !== fn) continue; // do not cross into a nested function
    const parts = children(assignment);
    const operator = parts.findIndex(part => part.name === 'AssignOp' && nodeText(source, part) === '=');
    if (operator < 0) continue;
    const target = parts.slice(0, operator).find(part => part.name === 'VariableName');
    if (!target || nodeText(source, target) !== localName) continue;
    let conditional = assignment.parent;
    while (conditional && conditional !== fn && conditional.name !== 'IfStatement') conditional = conditional.parent;
    if (conditional?.name === 'IfStatement') {
      const hasElse = children(conditional).some(child => child.name === 'else' || child.name === 'ElseClause');
      if (!hasElse && !hasUnconditionalAssignment) return { status: 'unknown', reason: 'incomplete-branch' };
    } else {
      hasUnconditionalAssignment = true;
    }
    const rhs = parts.slice(operator + 1).filter(part => part.name !== ',');
    if (rhs.length !== 1 || rhs[0].name !== 'VariableName') return { status: 'unknown', reason: 'dynamic' };
    aliases.push(nodeText(source, rhs[0]));
  }
  if (aliases.length === 0) return { status: 'unknown', reason: 'no-assignment' };
  if (new Set(aliases).size !== 1) return { status: 'unknown', reason: 'branch-conflict' };
  return { status: 'resolved', alias: aliases[0] };
}
