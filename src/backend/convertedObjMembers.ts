/**
 * KSEM-SER-05: association and validation of converted output object members.
 *
 * Engine ground truth (entitydef/datatype.cpp, verified on tree 3082ab5): createFromStreamEx
 * stores the impl_createObjFromDict product as the property memory form; on serialization addToStreamEx
 * calls impl_getDictFromObj → PyObject_CallFunction(pygetDictFromObj_, obj)
 * — inside getDictFromObj the converted product reads **members that do not exist**, the call raises KeyError →
 * returns NULL → SCRIPT_ERROR_CHECK records a script error and parseDefaultStr("") substitutes the whole
 * (datatype.cpp:2440-2444), the entire dict serializes by defaults; .get instead silently
 * returns None.
 *
 * Structure inference (acceptance "associate parseable constructors/assignments with output object members") —
 * the return form inside the createObjFromDict body:
 *  - return {literal} / alias assigned a literal then return alias → dict form (keys=literal keys,
 *    multi-line literals joined whole; **spread/comprehension/dynamic keys → open key set; the `{1,2}` set literal
 *    is not a dict → unknown);
 *  - return parameter (not rebound) → wire form (what getDictFromObj receives is exactly the wire
 *    dict passed in originally, keys=types.xml declarations); return parameter["pure string key chain"] → nested
 *    wire container at the chain-resolved location;
 *  - constructor call/method call/attribute access/return None/no return/mixed unknown → unknown
 *    — "custom conversions that cannot be executed statically do not infer structure from function names": callee
 *    names are never structural evidence.
 * Validation face (acceptance "check converted object members"): string key reads of the obj parameter inside
 * the same-container getDictFromObj body (`obj["k"]`/`obj.get("k")`) are checked against the inferred key set — dict form
 * judges the first segment (nested literal shape belongs to the getDictFromObjReturnCheck lane, not re-judged), wire
 * form walks the container for the whole chain. Open-universe gate (same rule as cellData wrong keys): if any obj receiver in this
 * document shows dynamic key writes/non-literal subscript writes/nested writes/setdefault/update → key universe open, missing not reported;
 * literal key write points merge into the key set. Honesty boundaries: reads after rebinding not judged, nested def scopes skipped,
 * comment/string positions (masked verification) not judged, assignment target keys not judged while +=/== are judged (read first),
 * cross-file mutations not tracked (document-level rule). Raw/masked dual-line rule: expression text/literals/
 * chain keys come from raw lines (the mask wipes string content to `_`, key positions unreadable); comment/def/rebind/
 * code-position verdicts come from masked lines — equal-length mask replacement, rows and columns agree on both sides (SER-04 raw/masked
 * isomorphic).
 *
 * Pure logic layer, does not import vscode.
 */

import { l10nText } from '../nlsRuntime';
import type { CustomTypeInfo } from '../definitionWorkspace';
import { containerSource, type FixedDictConstructDiagnosticItem } from './fixedDictConstructCheck';
import { resolveWireDictSubscriptKeyFromContainer } from './fixedDictSubscript';
import {
  type ImplMethodInputBinding,
  isParamReboundAt,
  keyAccessAt,
  splitTopLevelParams,
  wireFdOfAnnotation,
  type KeyAccessMatch
} from './createObjFromDictInput';
import { pythonCodeLines } from './pythonParser';

export const FIXED_DICT_OUTPUT_MEMBER_SCHEMA_DIAGNOSTIC_CODE = 'kbengine.fixedDictOutputMemberSchema';

/** Structure inference product for a converted output object. */
export type ConvertedObjStructure =
  | {
      /** wire form: return passes the parameter through (or a pure string key chain lands there), what
       *  getDictFromObj receives is exactly the wire dict, the chain can walk containers; extraKeys=literal key write points in the body. */
      kind: 'wire';
      container: CustomTypeInfo;
      extraKeys: string[];
    }
  | {
      /** dict form: literal (direct/alias) key set; open=spread/comprehension/dynamic keys/dynamic writes,
       *  an open key set does not judge missing; source=inference origin (file:line). */
      kind: 'dict';
      keys: string[];
      open: boolean;
      source: string;
    }
  | {
      /** unknown: custom conversion/rebind/mixed returns/no return — structure is not inferred from function names. */
      kind: 'unknown';
    };

/** One mismatched converted output member read (missing from the inferred key set). */
export interface ConvertedObjMemberFinding {
  line: number;
  /** 0-based character column. */
  character: number;
  length: number;
  /** FD container type name (bound container). */
  container: string;
  /** The key in question. */
  key: string;
  /** Structure inference origin (file:line). */
  source: string;
  message: string;
}

/** Single source of the message template (converted output member face). */
export function renderFixedDictOutputMemberMessage(
  container: string,
  key: string,
  source: string
): string {
  return l10nText(
    '"{key}" is not a member of the {container} object built by createObjFromDict (structure derived from {source}); this read inside getDictFromObj fails at serialization time — the engine logs a script error and serializes defaults for the whole dict (.get silently returns None instead)',
    { container, key, source }
  );
}

// ── literal/chain parsing primitives ────────────────────────────────────────────────

/** From openLine:openCol (must be `{`) splice the balanced brace segment (raw lines — the masked
 *  line wipes string content to `_`, key positions unreadable; quote/paren aware; still unclosed
 *  at EOF → null, no guessing). */
function joinBalancedBraces(
  realLines: readonly string[],
  openLine: number,
  openCol: number
): string | null {
  let text = '';
  let depth = 0;
  let quote: string | null = null;
  for (let line = openLine; line < realLines.length; line += 1) {
    const segment = line === openLine ? realLines[openLine].slice(openCol) : realLines[line] ?? '';
    for (let i = 0; i < segment.length; i += 1) {
      const ch = segment[i];
      text += ch;
      if (quote !== null) {
        if (ch === '\\') {
          i += 1;
          text += segment[i] ?? '';
        } else if (ch === quote) {
          quote = null;
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '(' || ch === '[' || ch === '{') {
        depth += 1;
      } else if (ch === ')' || ch === ']' || ch === '}') {
        depth -= 1;
        if (depth === 0) {
          return text;
        }
      }
    }
  }
  return null;
}

/** First top-level occurrence of the given character (quote/paren aware; none → -1). */
function topLevelIndexOf(text: string, target: string): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote !== null) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1;
    } else if (ch === ')' || ch === ']' || ch === '}') {
      depth -= 1;
    } else if (depth === 0 && ch === target) {
      return i;
    }
  }
  return -1;
}

/** Top-level ` for ` token position (quote/paren aware; none → -1). */
function topLevelForIndex(text: string): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote !== null) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1;
    } else if (ch === ')' || ch === ']' || ch === '}') {
      depth -= 1;
    } else if (depth === 0 && /^for(?![\w])/.test(text.slice(i)) && (i === 0 || !/[\w]/.test(text[i - 1]))) {
      return i;
    }
  }
  return -1;
}

/**
 * dict literal key-set parsing (the literal is a joinBalancedBraces balanced product): split on
 * top-level commas then per entry — string literal keys are recorded; **spread/dict comprehension/dynamic
 * keys → open; set literal/set comprehension (entries without a colon) → null, not a dict.
 */
function dictLiteralKeysOf(literal: string): { keys: string[]; open: boolean } | null {
  const content = literal.slice(1, -1);
  const entries = splitTopLevelParams(content);
  const keys: string[] = [];
  let open = false;
  for (const entryRaw of entries) {
    const entry = entryRaw.trim();
    if (entry === '') {
      continue;
    }
    const colonIdx = topLevelIndexOf(entry, ':');
    const forIdx = topLevelForIndex(entry);
    if (forIdx >= 0 && (colonIdx < 0 || colonIdx > forIdx)) {
      return null; // set comprehension `{x for ...}`: not a dict
    }
    if (forIdx >= 0) {
      open = true; // dict comprehension: key set open
      continue;
    }
    if (entry.startsWith('**')) {
      open = true; // **spread: key set open
      continue;
    }
    const quote = entry[0];
    if (quote === '"' || quote === "'") {
      let j = 1;
      let key = '';
      let closed = false;
      while (j < entry.length) {
        const c = entry[j];
        if (c === '\\') {
          key += entry[j + 1] ?? '';
          j += 2;
          continue;
        }
        if (c === quote) {
          closed = true;
          break;
        }
        key += c;
        j += 1;
      }
      if (!closed) {
        return null; // unclosed quote (should not happen in a balanced product): honest unknown
      }
      let k = j + 1;
      while (k < entry.length && /\s/.test(entry[k])) {
        k += 1;
      }
      if (entry[k] !== ':') {
        return null; // no colon → set element, not a dict
      }
      keys.push(key);
      continue;
    }
    if (colonIdx < 0) {
      return null; // set literal `{1,2}`: not a dict
    }
    open = true; // dynamic key (number/identifier/expression)
  }
  return { keys, open };
}

/** Content of a single/double quoted pure string literal (non-string form → null). */
function stringLiteralContent(text: string): string | null {
  const trimmed = text.trim();
  const quote = trimmed[0];
  if (quote !== '"' && quote !== "'") {
    return null;
  }
  if (trimmed.length < 2 || trimmed[trimmed.length - 1] !== quote) {
    return null;
  }
  const inner = trimmed.slice(1, -1);
  if (/["']/.test(inner)) {
    return null; // mixed quote residue: not a pure literal
  }
  return inner;
}

/** Column of the balanced closing paren from pos (the `[` position) (quote/paren aware; unclosed → -1). */
function bracketCloseIndex(text: string, pos: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = pos; i < text.length; i += 1) {
    const ch = text[i];
    if (quote !== null) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1;
    } else if (ch === ')' || ch === ']' || ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

/**
 * Receiver key-growth scan (any name in names): subscript chain write points (`n[...] =`) — all-literal
 * single segment → record the key in extraKeys; non-literal segment or nested (≥2 segments) write → dynamic
 * (nested universe untrackable); `.setdefault(`/`.update(` → dynamic. Reads/comparisons not judged (a read does not prove
 * the key exists, not merged into the key set).
 */
function scanKeyAdditionSurfaces(
  masked: readonly string[],
  realLines: readonly string[],
  names: readonly string[],
  lineStart: number,
  lineEnd: number
): { extraKeys: Set<string>; dynamic: boolean } {
  const extraKeys = new Set<string>();
  let dynamic = false;
  for (const name of names) {
    const pattern = new RegExp(`(^|[^\\w.])${name}(?![\\w])`, 'g');
    for (let line = Math.max(0, lineStart); line <= Math.min(lineEnd, masked.length - 1); line += 1) {
      const m = masked[line] ?? '';
      const raw = realLines[line] ?? '';
      pattern.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(m)) !== null) {
        const start = match.index + match[1].length;
        pattern.lastIndex = start + name.length;
        let pos = start + name.length;
        while (pos < m.length && /\s/.test(m[pos])) {
          pos += 1;
        }
        if (m[pos] === '[') {
          const segments: { literal: string | null }[] = [];
          let cursor = pos;
          let chainBroken = false;
          while (cursor < m.length && m[cursor] === '[') {
            const closeIdx = bracketCloseIndex(m, cursor);
            if (closeIdx < 0) {
              chainBroken = true;
              break;
            }
            segments.push({ literal: stringLiteralContent(raw.slice(cursor + 1, closeIdx)) });
            let next = closeIdx + 1;
            while (next < m.length && /\s/.test(m[next])) {
              next += 1;
            }
            cursor = next;
          }
          if (chainBroken) {
            dynamic = true;
            continue;
          }
          // write point: after the chain (skip whitespace) a single `=` (`==`/`!=`/`+=` etc. do not count)
          if (m[cursor] === '=' && m[cursor + 1] !== '=') {
            if (segments.some(seg => seg.literal === null) || segments.length >= 2) {
              dynamic = true;
            } else if (segments.length === 1) {
              extraKeys.add(segments[0].literal ?? '');
            }
          }
          continue;
        }
        if (/^\.setdefault\s*\(/.test(m.slice(pos)) || /^\.update\s*\(/.test(m.slice(pos))) {
          dynamic = true;
        }
      }
    }
  }
  return { extraKeys, dynamic };
}

// ── structure inference ─────────────────────────────────────────────────────────

/** Return statement collection product (0-based line + expression start column). */
interface ReturnSite {
  line: number;
  exprCol: number;
}

/** Collects return statements inside the method body scope (nested def scopes skipped; scope honesty follows SER-04). */
function collectReturnSites(masked: readonly string[], input: ImplMethodInputBinding): ReturnSite[] {
  const sites: ReturnSite[] = [];
  let line = input.bodyStartLine;
  while (line <= input.bodyEndLine && line < masked.length) {
    const m = masked[line] ?? '';
    if (m.trim().length > 0) {
      if (/^\s*def\s/.test(m)) {
        const nestedIndent = m.length - m.trimStart().length;
        line += 1;
        while (line <= input.bodyEndLine && line < masked.length) {
          const inner = masked[line] ?? '';
          if (inner.trim().length > 0 && (inner.length - inner.trimStart().length) <= nestedIndent) {
            break;
          }
          line += 1;
        }
        continue;
      }
      const returnMatch = /^\s*return\b/.exec(m);
      if (returnMatch) {
        let col = returnMatch[0].length;
        while (col < m.length && /\s/.test(m[col])) {
          col += 1;
        }
        sites.push({ line, exprCol: col });
      }
    }
    line += 1;
  }
  return sites;
}

/** Alias name set: target names assigned a `{` literal inside the body scope (for the key-growth scan; nested defs
 *  not stripped, conservative toward over-broad). */
function collectAliasNames(masked: readonly string[], input: ImplMethodInputBinding): string[] {
  const names: string[] = [];
  for (let line = input.bodyStartLine; line <= input.bodyEndLine && line < masked.length; line += 1) {
    const m = masked[line] ?? '';
    const match = /^\s*([A-Za-z_]\w*)\s*=(?!=)\s*\{/.exec(m);
    if (match) {
      names.push(match[1]);
    }
  }
  return names;
}

/** Parameter rebinding before the return line inside the body scope (nested defs not stripped, conservative toward over-broad). */
function paramReboundBefore(masked: readonly string[], input: ImplMethodInputBinding, beforeLine: number): boolean {
  for (let line = input.bodyStartLine; line < beforeLine && line < masked.length; line += 1) {
    if (isParamReboundAt(masked[line] ?? '', input.paramName)) {
      return true;
    }
  }
  return false;
}

/** The alias's last assignment before the return line: literal segment / non-literal rebind / none. */
type AliasAssignment =
  | { kind: 'literal'; line: number; literal: string | null }
  | { kind: 'nonliteral' }
  | { kind: 'none' };

function lastAliasAssignment(
  masked: readonly string[],
  realLines: readonly string[],
  input: ImplMethodInputBinding,
  name: string,
  beforeLine: number
): AliasAssignment {
  let result: AliasAssignment = { kind: 'none' };
  let line = input.bodyStartLine;
  while (line < beforeLine && line < masked.length) {
    const m = masked[line] ?? '';
    if (m.trim().length > 0) {
      const literalMatch = new RegExp(`^\\s*${name}\\s*=(?!=)\\s*\\{`).exec(m);
      if (literalMatch) {
        const openCol = m.indexOf('{');
        const literal = joinBalancedBraces(realLines, line, openCol);
        result = { kind: 'literal', line, literal };
        line += 1;
        continue;
      }
      if (new RegExp(`^\\s*${name}\\s*=(?!=)`).test(m) || isParamReboundAt(m, name)) {
        result = { kind: 'nonliteral' };
      }
    }
    line += 1;
  }
  return result;
}

/** Return expression parse product. */
type ReturnResolution =
  | { kind: 'dictLiteral'; keys: string[]; open: boolean; source: string }
  | { kind: 'wire'; container: CustomTypeInfo }
  | { kind: 'unknown' };

/** Parses one return expression (raw lines supply expression/literal/chain keys, the masked line only carries
 *  row/column positioning — equal-length replacement, rows/columns agree on both sides; honesty boundaries in the module header). */
function resolveReturnExpr(
  masked: readonly string[],
  realLines: readonly string[],
  site: ReturnSite,
  input: ImplMethodInputBinding,
  customTypes: readonly CustomTypeInfo[],
  fileBase: string
): ReturnResolution {
  const rawText = realLines[site.line] ?? '';
  const trimmed = rawText.slice(site.exprCol).trim();
  if (trimmed === '') {
    return { kind: 'unknown' }; // bare return / return None: outputs None, structure unknown
  }
  // dict literal (direct return; multi-line joined whole)
  if (trimmed[0] === '{') {
    let openCol = site.exprCol;
    while (openCol < rawText.length && /\s/.test(rawText[openCol])) {
      openCol += 1;
    }
    const literal = joinBalancedBraces(realLines, site.line, openCol);
    if (!literal) {
      return { kind: 'unknown' };
    }
    const parsed = dictLiteralKeysOf(literal);
    if (!parsed) {
      return { kind: 'unknown' };
    }
    return {
      kind: 'dictLiteral',
      keys: parsed.keys,
      open: parsed.open,
      source: `${fileBase}:${site.line + 1}`
    };
  }
  // identifier (+ optional pure string key subscript chain)
  const identMatch = /^([A-Za-z_]\w*)/.exec(trimmed);
  if (!identMatch) {
    return { kind: 'unknown' }; // calls/attributes/operators etc.: not inferred from function names
  }
  const name = identMatch[1];
  let cursor = identMatch[0].length;
  while (cursor < trimmed.length && /\s/.test(trimmed[cursor])) {
    cursor += 1;
  }
  const chain: string[] = [];
  if (cursor < trimmed.length) {
    if (trimmed[cursor] !== '[') {
      return { kind: 'unknown' }; // attribute/comparison/operator suffix: structure unknown
    }
    while (cursor < trimmed.length) {
      const access = keyAccessAt(trimmed, cursor);
      if (!access || access.form !== 'subscript') {
        return { kind: 'unknown' }; // .get/expression subscript: landing place unknowable
      }
      chain.push(access.key);
      let next = access.end;
      while (next < trimmed.length && /\s/.test(trimmed[next])) {
        next += 1;
      }
      if (next >= trimmed.length) {
        cursor = next;
        break;
      }
      if (trimmed[next] !== '[') {
        return { kind: 'unknown' }; // content remains after the chain (conditional expressions etc.)
      }
      cursor = next;
    }
    if (cursor < trimmed.length) {
      return { kind: 'unknown' };
    }
  }
  if (name === input.paramName) {
    // parameter passthrough: first check rebinding before return (after a rebind it is no longer the wire dict passed in)
    if (paramReboundBefore(masked, input, site.line)) {
      return { kind: 'unknown' };
    }
    if (chain.length === 0) {
      return { kind: 'wire', container: input.container };
    }
    let container: CustomTypeInfo | null = input.container;
    for (const seg of chain) {
      if (!container) {
        return { kind: 'unknown' };
      }
      const resolution = resolveWireDictSubscriptKeyFromContainer(container, [], seg, customTypes);
      if (!resolution?.field) {
        return { kind: 'unknown' }; // undeclared chain key: landing place unknowable
      }
      container = wireFdOfAnnotation(resolution.annotation, customTypes);
      if (!container) {
        return { kind: 'unknown' }; // non-FD field: not a dict
      }
    }
    return { kind: 'wire', container };
  }
  // alias: decided by the last assignment before return
  const assignment = lastAliasAssignment(masked, realLines, input, name, site.line);
  if (assignment.kind !== 'literal') {
    return { kind: 'unknown' };
  }
  if (!assignment.literal) {
    return { kind: 'unknown' }; // literal unclosed
  }
  const parsed = dictLiteralKeysOf(assignment.literal);
  if (!parsed) {
    return { kind: 'unknown' };
  }
  return {
    kind: 'dictLiteral',
    keys: parsed.keys,
    open: parsed.open,
    source: `${fileBase}:${assignment.line + 1}`
  };
}

/**
 * Converted output structure inference: createObjFromDict binding face → verdict on the return form in the body.
 * Multiple returns all dict → key union (open wins for any); all wire same container → wire;
 * mixed wire/dict → dict union; any unknown → unknown (no guessing).
 * Body-scope key growth (subscript writes/setdefault/update on parameters/aliases): literal key writes merge into the key set,
 * dynamic writes → key set open (wire downgrades to dict-open, missing not judged).
 */
export function computeConvertedObjStructure(
  text: string,
  input: ImplMethodInputBinding | undefined,
  customTypes: readonly CustomTypeInfo[]
): ConvertedObjStructure {
  if (!input) {
    return { kind: 'unknown' };
  }
  const masked = pythonCodeLines(text);
  const realLines = text.split(/\r?\n/);
  const sites = collectReturnSites(masked, input);
  if (sites.length === 0) {
    return { kind: 'unknown' };
  }
  const fileBase = input.container.pythonFilePath
    ? input.container.pythonFilePath.split(/[\\/]/).pop() ?? 'createObjFromDict'
    : 'createObjFromDict';
  const resolutions = sites.map(site => resolveReturnExpr(masked, realLines, site, input, customTypes, fileBase));
  if (resolutions.some(resolution => resolution.kind === 'unknown')) {
    return { kind: 'unknown' };
  }
  // body-scope key growth (parameter + alias targets)
  const aliasNames = collectAliasNames(masked, input);
  const surfaces = scanKeyAdditionSurfaces(
    masked,
    realLines,
    [input.paramName, ...aliasNames],
    input.bodyStartLine,
    input.bodyEndLine
  );

  const wires = resolutions.filter(r => r.kind === 'wire') as { kind: 'wire'; container: CustomTypeInfo }[];
  if (wires.length === resolutions.length) {
    const first = wires[0].container;
    if (wires.every(wire => wire.container.name === first.name)) {
      if (surfaces.dynamic) {
        // dynamic write: the wire key universe is no longer closed → downgrade to dict-open (missing not judged)
        return {
          kind: 'dict',
          keys: [
            ...first.properties.map(property => property.name),
            ...surfaces.extraKeys
          ],
          open: true,
          source: containerSource(first)
        };
      }
      return { kind: 'wire', container: first, extraKeys: [...surfaces.extraKeys] };
    }
    // multiple wire different containers: dict union (first segment validated, chains not tracked)
    const keys = new Set<string>();
    for (const wire of wires) {
      for (const property of wire.container.properties) {
        keys.add(property.name);
      }
    }
    for (const key of surfaces.extraKeys) {
      keys.add(key);
    }
    return { kind: 'dict', keys: [...keys], open: surfaces.dynamic, source: containerSource(first) };
  }
  // mixed wire/dictLiteral: dict union
  const keys = new Set<string>();
  let open = surfaces.dynamic;
  let source = '';
  for (const resolution of resolutions) {
    if (resolution.kind === 'wire') {
      for (const property of resolution.container.properties) {
        keys.add(property.name);
      }
      if (!source) {
        source = containerSource(resolution.container);
      }
    } else if (resolution.kind === 'dictLiteral') {
      for (const key of resolution.keys) {
        keys.add(key);
      }
      if (resolution.open) {
        open = true;
      }
      if (!source) {
        source = resolution.source;
      }
    }
  }
  for (const key of surfaces.extraKeys) {
    keys.add(key);
  }
  return { kind: 'dict', keys: [...keys], open, source };
}

// ── validation face ───────────────────────────────────────────────────────────

/** Per-line scan of obj parameter member reads (raw lines supply keys, masked lines verify code positions); structure
 *  verdict in the module header. */
function objMemberReadsOnLine(
  rawLine: string,
  maskedLine: string,
  line: number,
  input: ImplMethodInputBinding,
  structure: ConvertedObjStructure,
  keys: ReadonlySet<string>,
  openUniverse: boolean,
  customTypes: readonly CustomTypeInfo[]
): ConvertedObjMemberFinding[] {
  const findings: ConvertedObjMemberFinding[] = [];
  const param = input.paramName;
  const receiverPattern = new RegExp(`(^|[^\\w.])${param}(?![\\w])`, 'g');
  let match: RegExpExecArray | null;
  while ((match = receiverPattern.exec(rawLine)) !== null) {
    const receiverStart = match.index + match[1].length;
    receiverPattern.lastIndex = receiverStart + param.length;
    // masked verification: the receiver must be a code position (same-shaped text inside comments/strings not judged)
    if (maskedLine.slice(receiverStart, receiverStart + param.length) !== param) {
      continue;
    }
    // the receiver must be immediately followed by a key access segment (`[`/`.get(` after whitespace); other attribute access breaks the chain
    let pos = receiverStart + param.length;
    while (pos < rawLine.length && /\s/.test(rawLine[pos])) {
      pos += 1;
    }
    const accesses: KeyAccessMatch[] = [];
    while (pos < rawLine.length) {
      const access = keyAccessAt(rawLine, pos);
      if (!access) {
        break;
      }
      accesses.push(access);
      let next = access.end;
      while (next < rawLine.length && /\s/.test(rawLine[next])) {
        next += 1;
      }
      if (next < rawLine.length && (rawLine[next] === '[' || /^\.get\s*\(/.test(rawLine.slice(next)))) {
        pos = next;
        continue;
      }
      pos = next;
      break;
    }
    if (accesses.length === 0) {
      continue;
    }
    // assignment target keys (after the last segment a `=` that is not ==/>=): write face not judged; `+=`/`==`/`!=`
    // comparisons and augmented forms are judged as usual — the runtime reads that key first too
    if (/^\s*=(?![=>])/.test(rawLine.slice(pos))) {
      continue;
    }
    if (structure.kind === 'dict') {
      // dict form: judge only the first segment (nested literal shape belongs to the getDictFromObjReturnCheck lane);
      // the structure itself is open (spread/comprehension/dynamic keys/dynamic writes) → missing not judged
      const access = accesses[0];
      if (!openUniverse && !structure.open && !keys.has(access.key)) {
        findings.push({
          line,
          character: access.keyCharacter,
          length: Math.max(1, access.key.length),
          container: input.container.name,
          key: access.key,
          source: structure.source,
          message: renderFixedDictOutputMemberMessage(input.container.name, access.key, structure.source)
        });
      }
      continue;
    }
    if (structure.kind !== 'wire') {
      continue; // unknown never enters this function (filtered at the call face): type narrowing
    }
    // wire form: the whole chain walks containers (first segment against the key universe — declared set + body literal key write points)
    let container: CustomTypeInfo | null = structure.container;
    let first = true;
    for (const access of accesses) {
      if (!container) {
        break; // earlier segment field not FD (scalar/array/unparseable): nested keys do not guess a container
      }
      if (first) {
        first = false;
        if (!openUniverse && !keys.has(access.key)) {
          const source = containerSource(container);
          findings.push({
            line,
            character: access.keyCharacter,
            length: Math.max(1, access.key.length),
            container: container.name,
            key: access.key,
            source,
            message: renderFixedDictOutputMemberMessage(container.name, access.key, source)
          });
          break;
        }
        const resolution = resolveWireDictSubscriptKeyFromContainer(container, [], access.key, customTypes);
        container = resolution?.field ? wireFdOfAnnotation(resolution.annotation, customTypes) : null;
        continue;
      }
      const resolution = resolveWireDictSubscriptKeyFromContainer(container, [], access.key, customTypes);
      if (!resolution?.field) {
        const source = containerSource(container);
        findings.push({
          line,
          character: access.keyCharacter,
          length: Math.max(1, access.key.length),
          container: container.name,
          key: access.key,
          source,
          message: renderFixedDictOutputMemberMessage(container.name, access.key, source)
        });
        break;
      }
      container = wireFdOfAnnotation(resolution.annotation, customTypes);
    }
  }
  return findings;
}

/**
 * Converted output member validation: string key reads of the obj parameter inside the same-container getDictFromObj body are
 * checked against the inferred key set. Document-level open-universe gate (dynamic key writes/key-growth calls on an obj receiver →
 * missing not judged document-wide; literal key write points merge into the key set); body-scope honesty boundaries (rebind/nested def/mask/
 * write targets) follow the same rule as SER-04.
 */
export function computeConvertedObjMemberFindings(
  text: string,
  createInputs: readonly ImplMethodInputBinding[],
  getInputs: readonly ImplMethodInputBinding[],
  customTypes: readonly CustomTypeInfo[]
): ConvertedObjMemberFinding[] {
  const findings: ConvertedObjMemberFinding[] = [];

  if (createInputs.length === 0 || getInputs.length === 0) {
    return findings;
  }
  const masked = pythonCodeLines(text);
  const realLines = text.split(/\r?\n/);

  for (const getInput of getInputs) {
    const createInput = createInputs.find(
      candidate => candidate.container.name === getInput.container.name
    );
    if (!createInput) {
      continue; // no same-container createObjFromDict binding: structure not inferable
    }
    const structure = computeConvertedObjStructure(text, createInput, customTypes);
    if (structure.kind === 'unknown') {
      continue; // custom conversions do not infer structure from function names
    }
    // document-level open-universe gate + literal key write points (obj receiver, document-wide conservative rule)
    const surfaces = scanKeyAdditionSurfaces(masked, realLines, [getInput.paramName], 0, masked.length - 1);
    if (surfaces.dynamic) {
      continue;
    }
    const keys = new Set<string>();
    if (structure.kind === 'wire') {
      for (const property of structure.container.properties) {
        keys.add(property.name);
      }
      for (const key of structure.extraKeys) {
        keys.add(key);
      }
    } else {
      for (const key of structure.keys) {
        keys.add(key);
      }
    }
    for (const key of surfaces.extraKeys) {
      keys.add(key);
    }
    let alive = true;
    let line = getInput.bodyStartLine;
    while (line <= getInput.bodyEndLine && line < masked.length) {
      const m = masked[line] ?? '';
      const raw = realLines[line] ?? '';
      if (m.trim().length > 0) {
        const indent = m.length - m.trimStart().length;
        if (/^\s*def\s/.test(m)) {
          // nested def blocks: inner code not judged (scope honesty), skip the whole block
          const nestedIndent = indent;
          line += 1;
          while (line <= getInput.bodyEndLine && line < masked.length) {
            const inner = masked[line] ?? '';
            if (inner.trim().length > 0 && (inner.length - inner.trimStart().length) <= nestedIndent) {
              break;
            }
            line += 1;
          }
          continue;
        }
        if (alive && isParamReboundAt(m, getInput.paramName)) {
          alive = false;
          line += 1;
          continue;
        }
      }
      if (alive) {
        findings.push(...objMemberReadsOnLine(
          raw, m, line, getInput, structure, keys, surfaces.dynamic, customTypes
        ));
      }
      line += 1;
    }
  }
  return findings;
}

/** finding → diagnostic item (pure data; the extension side converts to vscode.Diagnostic, same family same shape). */
export function convertedObjMemberFindingToItem(
  finding: ConvertedObjMemberFinding
): FixedDictConstructDiagnosticItem {
  return {
    range: {
      start: { line: finding.line, character: finding.character },
      end: { line: finding.line, character: finding.character + finding.length }
    },
    message: finding.message,
    severity: 'Warning',
    source: 'kbengine',
    code: FIXED_DICT_OUTPUT_MEMBER_SCHEMA_DIAGNOSTIC_CODE
  };
}
