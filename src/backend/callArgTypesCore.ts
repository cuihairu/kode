// KODE-CALLARG-001: call-site argument → parameter type inference (pure core,
// zero vscode / zero IO; conventions follow dictValueTypeCore).
//
// Direction: the OPPOSITE of pythonReturnTypeInference (which reads `-> X`
// annotations). An un-annotated `def f(x)` gains facts from what callers
// actually pass: `f(1)` contributes int to x, `f("s")` contributes str.
// This module only extracts per-file facts:
//   - def signatures (module functions + class methods, multi-line headers
//     included): parameter names, positions, annotation/default flags;
//   - call sites (`f(...)`, `M.f(...)`, `self.m(...)`, `C.m(...)`) with their
//     argument expressions, keyword names and inferred argument types.
// The store (callArgTypes) resolves each callee to a concrete def — same
// file, from-import, plain module import — and merges argument facts per
// parameter. Instance calls `obj.m(...)` (receiver class unknown), `*args` /
// `**kwargs` unpackings and non-literal argument expressions are honest
// unknowns, never guessed. Arguments that are not directly inferable
// (calls, non-constant names, complex expressions) count as unknown.
//
// Argument typing reuses inferDataDictValueType (same single judgment chain
// as the dict faces): int / float / str / bool / None / List[T] / Tuple[...] /
// Dict[K, V] literals only. Module constant bindings are NOT resolved in this
// batch (documented boundary — the argument must be a literal expression).
//
// prove-red anchors (tests/callArgTypes.test.ts header):
//   R1 signature parsing removed → single-call case fails.
//   R2 union merge reduced to last-write-wins → two-call union case fails.
//   R3 keyword mapping dropped → keyword-argument case fails.
import {
  buildPythonCodeMask,
  inferDataDictValueType
} from './globalDataIndexCore';
import { parsePythonImports } from './pythonParser';
import {
  entityTypeOfCreateExpression,
  entityTypeOfName,
  extractEntityBindings,
  type EntityBinding
} from './entityFlowCore';

/** One parameter of a def signature. */
export interface CallParamFact {
  name: string;
  /** 0-based line of the parameter name. */
  line: number;
  /** 0-based character span of the parameter name within that line. */
  nameStart: number;
  nameEnd: number;
  /** `x: int` — an annotated parameter has its declaration type already and
   * is not an inference face. */
  annotated: boolean;
  /** `x=1` — default present (the default literal is NOT used as a type
   * source in this batch: only real call arguments count). */
  hasDefault: boolean;
  /** self/cls of a method: never inferred, never mapped from calls. */
  selfParam: boolean;
  /** '*args' / '**kwargs' — excluded from positional mapping and inference. */
  variadic: boolean;
  /** After a bare `*` in the signature: keyword-only (keyword args only). */
  keywordOnly: boolean;
}

export interface CallFunctionDef {
  name: string;
  /** Enclosing class for methods; null for module-level functions. */
  className: string | null;
  /** 0-based line of the `def` keyword. */
  line: number;
  params: CallParamFact[];
  /** Mappable positional parameters in declaration order (self/cls,
   * variadics, separators and keyword-only params excluded). */
  positional: CallParamFact[];
}

export interface CallArgumentFact {
  /** Argument expression text (trimmed; for `name=expr` just the expr). */
  text: string;
  /** Keyword name for `name=expr`, else null (positional). */
  keyword: string | null;
  /** `*args` / `**kwargs` unpacking: positional mapping is uncertain → the
   * whole call is skipped honestly by the aggregation face. */
  unpacking: boolean;
  /** Inferred argument type; null = not inferable (counted, never guessed). */
  type: string | null;
  /** 0-based line of the argument expression (provenance site). */
  line: number;
}

export interface CallSiteFact {
  /** Callee source form: `f`, `M.f`, `pkg.mod.f`, `self.m`, `C.m`. */
  callee: string;
  /** 0-based line of the callee. */
  line: number;
  args: CallArgumentFact[];
}

export interface CallArgTypeAnalysis {
  file: string;
  functions: CallFunctionDef[];
  calls: CallSiteFact[];
  /** Module-level import bindings (parser-backed, same as dictValueTypeCore). */
  imports: Map<string, { module: string; symbol?: string }>;
  /** Analysis internals reused by the position query face. */
  lineStarts: number[];
  /** Nearest enclosing class name per line (null outside classes). */
  classAtLine: Array<string | null>;
}

/** Identity key of one def inside one analysis (`module::f` / `self:C:m`). */
export function callFunctionKey(className: string | null, name: string): string {
  return className ? `self:${className}:${name}` : `module::${name}`;
}

export function findCallFunctionDef(
  analysis: CallArgTypeAnalysis,
  className: string | null,
  name: string
): CallFunctionDef | null {
  return (
    analysis.functions.find(fn => fn.name === name && fn.className === className) ?? null
  );
}

function lineStartOffsets(text: string): number[] {
  const starts: number[] = [0];
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '\n') {
      starts.push(index + 1);
    }
  }
  return starts;
}

function lineOfOffset(lineStarts: number[], offset: number): number {
  let line = 0;
  for (let index = 1; index < lineStarts.length; index += 1) {
    if (lineStarts[index] <= offset) {
      line = index;
    } else {
      break;
    }
  }
  return line;
}

function columnOfOffset(lineStarts: number[], offset: number): number {
  return offset - (lineStarts[lineOfOffset(lineStarts, offset)] ?? 0);
}

/** Matching `)` of the `(` at `open` (mask-skipped: strings/comments carry no
 * structure); -1 when unbalanced. */
function findMatchingParen(text: string, mask: Uint8Array, open: number): number {
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    if (mask[index] !== 0) {
      continue;
    }
    const ch = text[index];
    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
  }
  return -1;
}

interface Segment {
  start: number;
  end: number;
}

/** Split [start,end) at top-level commas (all of ()[]{} tracked; masked
 * positions never carry structure). Trailing empty segments are dropped. */
function splitTopLevelSegments(
  text: string,
  mask: Uint8Array,
  start: number,
  end: number
): Segment[] {
  const segments: Segment[] = [];
  let depth = 0;
  let current = start;
  for (let index = start; index < end; index += 1) {
    if (mask[index] !== 0) {
      continue;
    }
    const ch = text[index];
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1;
    } else if (ch === ')' || ch === ']' || ch === '}') {
      depth -= 1;
    } else if (ch === ',' && depth === 0) {
      segments.push({ start: current, end: index });
      current = index + 1;
    }
  }
  segments.push({ start: current, end });
  return segments;
}

function trimSegment(text: string, segment: Segment): Segment | null {
  let lo = segment.start;
  let hi = segment.end;
  while (lo < hi && /\s/.test(text[lo])) {
    lo += 1;
  }
  while (hi > lo && /\s/.test(text[hi - 1])) {
    hi -= 1;
  }
  return lo >= hi ? null : { start: lo, end: hi };
}

/** Parse the parameter list between the parens of one def header. */
function parseParams(
  text: string,
  mask: Uint8Array,
  lineStarts: number[],
  open: number,
  close: number,
  isMethod: boolean
): CallParamFact[] {
  const params: CallParamFact[] = [];
  let keywordOnly = false;
  for (const raw of splitTopLevelSegments(text, mask, open + 1, close)) {
    const segment = trimSegment(text, raw);
    if (!segment) {
      continue;
    }
    const body = text.slice(segment.start, segment.end);
    if (body === '/') {
      continue; // positional-only marker: mapping already positional, no-op
    }
    if (body === '*') {
      keywordOnly = true;
      continue;
    }
    const variadic = body.startsWith('*');
    const nameMatch = /^(?:\*\*?)?([A-Za-z_]\w*)/.exec(body);
    if (!nameMatch) {
      continue; // exotic segment: no param name, no facts
    }
    const name = nameMatch[1];
    const nameOffset = segment.start + body.indexOf(name);
    const annotated = /^\**[A-Za-z_]\w*\s*:/.test(body);
    const hasDefault = /^\**[A-Za-z_]\w*(?:\s*:[^=]+)?\s*=(?!=)/.test(body);
    const selfParam =
      isMethod && params.length === 0 && !variadic && (name === 'self' || name === 'cls');
    params.push({
      name,
      line: lineOfOffset(lineStarts, nameOffset),
      nameStart: columnOfOffset(lineStarts, nameOffset),
      nameEnd: columnOfOffset(lineStarts, nameOffset) + name.length,
      annotated,
      hasDefault,
      selfParam,
      variadic,
      keywordOnly: keywordOnly && !variadic
    });
  }
  return params;
}

/** Callee names that are Python syntax, never resolvable defs. */
const NON_CALL_KEYWORDS = new Set([
  'if', 'elif', 'for', 'while', 'with', 'return', 'yield', 'except', 'assert',
  'del', 'lambda', 'not', 'and', 'or', 'in', 'is', 'else', 'try', 'finally',
  'raise', 'pass', 'break', 'continue', 'import', 'from', 'as', 'global',
  'nonlocal', 'async', 'await', 'class', 'def', 'print'
]);

const DEF_HEADER_PATTERN = /(?<![\w.])def[ \t]+([A-Za-z_]\w*)[ \t]*\(/g;
const CLASS_HEADER_PATTERN = /^class[ \t]+([A-Za-z_]\w*)/;
const CALL_PATTERN = /(?<![\w.])((?:[A-Za-z_]\w*\.)*[A-Za-z_]\w*)[ \t]*\(/g;
const KEYWORD_ARG_PATTERN = /^([A-Za-z_]\w*)[ \t]*=(?!=)/;

/**
 * Extract one file's def signatures and call sites. Both faces scan the full
 * masked text with balanced-paren matching, so multi-line headers/calls parse
 * the same as single-line ones. Calls nested in default values or inside
 * other calls are real calls and are collected independently.
 */
export function analyzeCallArgTypesFile(text: string, file: string): CallArgTypeAnalysis {
  const mask = buildPythonCodeMask(text);
  const lineStarts = lineStartOffsets(text);
  const imports = text.includes('import') ? parsePythonImports(text) : new Map();
  const lines = text.split(/\r?\n/);
  const classAtLine = new Array<string | null>(lines.length).fill(null);
  const classFrames: Array<{ name: string; indent: number }> = [];
  for (let line = 0; line < lines.length; line += 1) {
    const lineText = lines[line];
    const lineOffset = lineStarts[line] ?? 0;
    let codeCol = -1;
    for (let column = 0; column < lineText.length; column += 1) {
      const ch = lineText[column];
      if (ch !== ' ' && ch !== '\t') {
        codeCol = mask[lineOffset + column] === 0 ? column : -1;
        break;
      }
    }
    if (codeCol < 0) {
      const enclosing = classFrames[classFrames.length - 1];
      classAtLine[line] = enclosing?.name ?? null;
      continue;
    }
    while (classFrames.length > 0 && classFrames[classFrames.length - 1].indent >= codeCol) {
      classFrames.pop();
    }
    const classHeader = CLASS_HEADER_PATTERN.exec(lineText.slice(codeCol));
    if (classHeader) {
      classFrames.push({ name: classHeader[1], indent: codeCol });
    }
    classAtLine[line] = classFrames[classFrames.length - 1]?.name ?? null;
  }

  const analysis: CallArgTypeAnalysis = {
    file,
    functions: [],
    calls: [],
    imports,
    lineStarts,
    classAtLine
  };
  // KODE-ENTITYFLOW-001: creation-API entity bindings of this file, used to
  // type bare-name entity arguments (`heal(avatar)` → Avatar) and inline
  // creation expressions (`heal(KBEngine.createEntity("Avatar"))`).
  const entityBindings: EntityBinding[] = extractEntityBindings(text, mask, lineStarts);

  DEF_HEADER_PATTERN.lastIndex = 0;
  let defMatch: RegExpExecArray | null;
  while ((defMatch = DEF_HEADER_PATTERN.exec(text)) !== null) {
    const open = defMatch.index + defMatch[0].length - 1;
    if (mask[defMatch.index] !== 0) {
      continue;
    }
    const close = findMatchingParen(text, mask, open);
    if (close < 0) {
      continue; // unbalanced header: no facts, no guessing
    }
    const line = lineOfOffset(lineStarts, defMatch.index);
    const className = classAtLine[line];
    const params = parseParams(text, mask, lineStarts, open, close, className !== null);
    analysis.functions.push({
      name: defMatch[1],
      className,
      line,
      params,
      positional: params.filter(
        param => !param.selfParam && !param.variadic && !param.keywordOnly
      )
    });
  }

  CALL_PATTERN.lastIndex = 0;
  let callMatch: RegExpExecArray | null;
  while ((callMatch = CALL_PATTERN.exec(text)) !== null) {
    if (mask[callMatch.index] !== 0) {
      continue;
    }
    const callee = callMatch[1];
    const firstName = callee.split('.')[0];
    if (NON_CALL_KEYWORDS.has(firstName)) {
      continue;
    }
    // a def/class header is not a call site (the def face owns it)
    const before = text.slice(Math.max(0, callMatch.index - 8), callMatch.index);
    if (/(?:^|[^\w])(?:async[ \t]+)?def[ \t]*$/.test(before) || /(?:^|[^\w])class[ \t]*$/.test(before)) {
      continue;
    }
    const open = callMatch.index + callMatch[0].length - 1;
    const close = findMatchingParen(text, mask, open);
    if (close < 0) {
      continue;
    }
    const args: CallArgumentFact[] = [];
    for (const raw of splitTopLevelSegments(text, mask, open + 1, close)) {
      const segment = trimSegment(text, raw);
      if (!segment) {
        continue;
      }
      const body = text.slice(segment.start, segment.end);
      const unpacking = body.startsWith('*');
      const keywordMatch = unpacking ? null : KEYWORD_ARG_PATTERN.exec(body);
      const valueText = keywordMatch ? body.slice(keywordMatch[0].length).trim() : body;
      const argLine = lineOfOffset(lineStarts, segment.start);
      const type = unpacking
        ? null
        : inferDataDictValueType(valueText) ??
          // KODE-ENTITYFLOW-001: entity-typed arguments (creation call or a
          // variable bound by one) keep the entity class, not "unknown"
          entityTypeOfCreateExpression(valueText) ??
          (/^[A-Za-z_]\w*$/.test(valueText)
            ? entityTypeOfName(entityBindings, valueText, argLine)
            : null);
      args.push({
        text: valueText,
        keyword: keywordMatch?.[1] ?? null,
        unpacking,
        type,
        line: argLine
      });
    }
    analysis.calls.push({ callee, line: lineOfOffset(lineStarts, callMatch.index), args });
  }
  return analysis;
}
