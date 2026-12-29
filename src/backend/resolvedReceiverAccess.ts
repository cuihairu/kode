import { pythonCodeLines, pythonStatements } from './pythonParser';

/**
 * IDE-REF-004: foreign resolved-receiver property accesses (pure core; zero
 * vscode, zero IO). The def-property references face historically covers
 * owner-file `self.<prop>` accesses only (IDE-NAV-002). This module finds the
 * other shape: `x.<prop>` in any scanned file where x's type is PROVABLY
 * annotated — a typed parameter (`def heal(target: Monster):`) or a typed
 * variable (`target: Monster = ...`). Receivers without such evidence are
 * unknown by construction and never produce a site; a resolved type that is
 * not the queried entity never matches either (the caller filters by an
 * accepted-type-name set), so unrelated same-name properties cannot enter.
 *
 * Scope model (deterministic, indentation-bracketed over masked statements):
 *   - Blocks come from joined statements (pythonStatements): a `class`/`def`
 *     statement opens a block that spans following statements with larger
 *     indent, ending at the first statement with indent <= the opener's.
 *   - Evidence lives in exactly one scope: function parameters bind inside
 *     that function block; annotated assignments bind inside their innermost
 *     enclosing block (innermost block wins, then outer blocks, then module).
 *   - A receiver resolves at a site by walking the blocks containing that
 *     site line innermost-first and taking the first annotation hit; anything
 *     that reaches module scope without a hit stays unresolved.
 */

export interface ResolvedReceiverSite {
  /** 0-based line of the access. */
  line: number;
  /** 0-based character of the property segment (the member name start). */
  character: number;
  /** Receiver variable name as written. */
  receiver: string;
  /** Property (member) name as written. */
  propName: string;
  /** Resolved annotation type (bare name or dotted tail). */
  typeName: string;
}

interface ScopeBlock {
  kind: 'class' | 'def';
  name: string;
  startLine: number;
  /** Exclusive. */
  endLine: number;
  indent: number;
}

interface AnnotationEvidence {
  /** Scope bounds the evidence is valid in (line span, end exclusive). */
  scopeStartLine: number;
  scopeEndLine: number;
  scopeIndent: number;
  varName: string;
  typeName: string;
}

/** Blocks bracketed by statement indentation; class/def statements only. */
function buildScopeBlocks(statements: Array<{ text: string; line: number; endLine: number; indent: number }>): ScopeBlock[] {
  const blocks: ScopeBlock[] = [];
  for (let index = 0; index < statements.length; index += 1) {
    const statement = statements[index];
    const defMatch = /^\s*def\s+([A-Za-z_]\w*)\s*\(/.exec(statement.text);
    const classMatch = defMatch ? null : /^\s*class\s+([A-Za-z_]\w*)\b/.exec(statement.text);
    if (!defMatch && !classMatch) { continue; }
    const opensSuite = /:\s*$/.test(statement.text) || statement.endLine > statement.line;
    if (!opensSuite) { continue; }
    // A block ends where a later statement returns to the opener's indent or
    // shallower; the last block in the file runs to its final statement.
    let endLine = statement.endLine;
    for (let scan = index + 1; scan < statements.length; scan += 1) {
      if (statements[scan].indent <= statement.indent) { break; }
      endLine = statements[scan].endLine;
    }
    blocks.push({
      kind: defMatch ? 'def' : 'class',
      name: (defMatch ?? classMatch)![1],
      startLine: statement.line,
      endLine: endLine + 1,
      indent: statement.indent
    });
  }
  return blocks;
}

/** Split a joined parameter list at top-level commas (defaults may nest brackets). */
function splitParamList(paramText: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of paramText) {
    if ('([{'.includes(ch)) { depth += 1; }
    if (')]}'.includes(ch)) { depth -= 1; }
    if (ch === ',' && depth === 0) {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) { parts.push(current); }
  return parts;
}

/** Collect annotation evidence: typed parameters and annotated assignments. */
function collectAnnotationEvidence(
  statements: Array<{ text: string; line: number; endLine: number; indent: number }>,
  blocks: ScopeBlock[]
): AnnotationEvidence[] {
  const evidence: AnnotationEvidence[] = [];
  const innermostBlock = (line: number): ScopeBlock | null => {
    let best: ScopeBlock | null = null;
    for (const block of blocks) {
      if (line < block.startLine || line >= block.endLine) { continue; }
      if (!best || block.indent > best.indent
        || (block.indent === best.indent && block.startLine > best.startLine)) {
        best = block;
      }
    }
    return best;
  };
  for (const statement of statements) {
    const defMatch = /^\s*def\s+[A-Za-z_]\w*\s*\(/.exec(statement.text);
    if (defMatch) {
      // First balanced (...) group after the def name = the parameter list.
      const open = statement.text.indexOf('(');
      let close = -1;
      let depth = 0;
      for (let cursor = open; cursor < statement.text.length; cursor += 1) {
        if (statement.text[cursor] === '(') { depth += 1; }
        if (statement.text[cursor] === ')') {
          depth -= 1;
          if (depth === 0) { close = cursor; break; }
        }
      }
      if (open >= 0 && close > open) {
        // Parameters bind to the whole def BLOCK (its bracketed span), not the
        // def statement line — sites live in the body.
        const defBlock = blocks.find(block =>
          block.kind === 'def' && block.startLine === statement.line);
        for (const part of splitParamList(statement.text.slice(open + 1, close))) {
          // Skip self/this-style receivers and untyped or *args/**kwargs arms.
          const param = /^\s*(?:\*\*?|\*)?\s*([A-Za-z_]\w*)\s*:\s*([A-Za-z_][\w.]*)\s*(?:=.*)?$/.exec(part);
          if (!param || param[1] === 'self') { continue; }
          const typeName = param[2].split('.').pop() ?? param[2];
          evidence.push({
            scopeStartLine: defBlock ? defBlock.startLine : statement.line,
            scopeEndLine: defBlock ? defBlock.endLine : statement.endLine + 1,
            scopeIndent: defBlock ? defBlock.indent : statement.indent,
            varName: param[1],
            typeName
          });
        }
      }
      continue;
    }
    // Annotated assignment: `name: Type = ...` or bare `name: Type`.
    const annAssign = /^\s*([A-Za-z_]\w*)\s*:\s*([A-Za-z_][\w.]*)\s*(?:=.*)?$/.exec(statement.text);
    if (!annAssign) { continue; }
    const block = innermostBlock(statement.line);
    evidence.push({
      scopeStartLine: block ? block.startLine : 0,
      scopeEndLine: block ? block.endLine : Number.MAX_SAFE_INTEGER,
      scopeIndent: block ? block.indent : -1,
      varName: annAssign[1],
      typeName: annAssign[2].split('.').pop() ?? annAssign[2]
    });
  }
  return evidence;
}

/** Annotation lookups walk the scopes containing the site, innermost first. */
function resolveReceiverType(
  receiver: string,
  line: number,
  blocks: ScopeBlock[],
  evidence: AnnotationEvidence[]
): string | null {
  const scopes: Array<{ startLine: number; endLine: number; indent: number }> = [];
  const containing = blocks
    .filter(block => line >= block.startLine && line < block.endLine)
    .sort((left, right) => right.indent - left.indent || right.startLine - left.startLine);
  scopes.push(...containing);
  scopes.push({ startLine: 0, endLine: Number.MAX_SAFE_INTEGER, indent: -1 }); // module scope
  for (const scope of scopes) {
    let hit: AnnotationEvidence | null = null;
    for (const item of evidence) {
      if (item.varName !== receiver) { continue; }
      if (item.scopeIndent !== scope.indent
        || item.scopeStartLine !== scope.startLine
        || item.scopeEndLine !== scope.endLine) { continue; }
      // Innermost evidence wins inside one scope (later rebinding shadows).
      if (!hit || item.scopeStartLine >= hit.scopeStartLine) { hit = item; }
    }
    if (hit) { return hit.typeName; }
  }
  return null;
}

/**
 * Scan one file for member accesses `x.<prop>` whose receiver x carries a
 * type annotation in scope. `self.<prop>` is excluded (the owner self-access
 * face owns that shape); anything unresolved is dropped here.
 */
export function scanResolvedReceiverAccesses(content: string): ResolvedReceiverSite[] {
  const maskedLines = pythonCodeLines(content);
  const statements = pythonStatements(content);
  const blocks = buildScopeBlocks(statements);
  const evidence = collectAnnotationEvidence(statements, blocks);
  if (!evidence.length) { return []; }
  const sites: ResolvedReceiverSite[] = [];
  for (const [line, masked] of maskedLines.entries()) {
    for (const match of masked.matchAll(/([A-Za-z_]\w*)\s*\.\s*([A-Za-z_]\w*)/g)) {
      const receiver = match[1];
      if (receiver === 'self') { continue; }
      const typeName = resolveReceiverType(receiver, line, blocks, evidence);
      if (!typeName) { continue; }
      // Anchor the site at the member segment (same accounting as the
      // receiver-call face: start from the full match, subtract the tail).
      const propName = match[2];
      const memberStart = match.index! + match[0].length - propName.length;
      sites.push({ line, character: memberStart, receiver, propName, typeName });
    }
  }
  return sites;
}
