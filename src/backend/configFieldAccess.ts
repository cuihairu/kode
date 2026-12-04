/**
 * KSEM-CFG-07 config-read result type propagation (pure core, zero vscode dependency).
 *
 * Acceptance contract (todo.md SEM-037, the old KSEM-CFG-07): bind schemas to determinable config loaders and
 * field accesses; dict/get/alias/nested accesses keep types and default-value unions.
 *
 * Determinable config loaders (bound via .kbengine/serialization.json declarations, the SER-08 mechanism; the
 * engine has zero contract for project JSON, measured in SER-01):
 *  - json.loads(string literal) (SER-10 face continued; a type id attached since CFG-07);
 *  - json.load(open(string literal)) (consumes bindings["json.load"] since CFG-07).
 * Field-access face (read sites, same-line chains; raw/masked dual-line contract, same family):
 *  - dict subscript cfg['k']; integer subscript lst[0] (list/tuple elements);
 *  - .get('k') → field type + none union; get('k', d) → field type + d type
 *    union (default-value union); only a chain-tail get counts the union, a mid-chain get is treated as a subscript;
 *  - alias passthrough (chain-state value copied, same as SER-10); nested chains cfg['a']['b'] resolve segment
 *    by segment (ref expansion / list elements / dict literal fields).
 * Honesty boundaries (zero claims, nothing hard-fabricated):
 *  - variable keys / keyword arguments / multi-line chains / attribute receivers (self.cfg etc.) are excluded;
 *  - def-body accesses resolve by the on-entry state, but parameter shadowing, in-body write points (including
 *    nested defs), or module-level final-state drift (a global rebind after entry, dynamically visible at run time)
 *    each cause a skip on hit;
 *  - write sites (receiver[...] = / increments) are writes, not reads — excluded;
 *  - open structures (open fmt) and unknown fmt claim no key face; schema-union ambiguity (a glob hitting several) *    already dies on the SER-10 face and never reaches here.
 */

import { pythonCodeLines } from './pythonParser';
import { classifyValue, isQuotedLiteral, type DictFormat, type DictValueKind } from './dictFormatDerivation';
import type { SerializationSchema, SchemaFieldType } from './jsonChainPropagation';
import { deriveJsonChainTypedValues } from './jsonChainPropagation';

/** the type face resolved from a field access (scalar family: schema side = a SCALAR_FAMILIES name
 * (UINT32 etc.), derived side = the py scalars str/int/float/bool/none; consumers distinguish the
 * vocabulary by origin). */
export type ConfigFieldType =
  | { kind: 'scalar'; family: string }
  | { kind: 'ref'; type: string }
  | { kind: 'list'; element: ConfigFieldType | null }
  | { kind: 'tuple'; element: ConfigFieldType | null }
  | { kind: 'dict'; fields: ReadonlyMap<string, ConfigFieldType> };

export interface ConfigFieldAccess {
  /** 0-based line */
  line: number;
  /** chain base name (the module-scope chain-state name; after alias passthrough it is the alias) */
  receiver: string;
  /** quoted-key chain (integer subscript segments are not recorded) */
  keys: string[];
  /** schema binding product / SER-09 derived dict */
  origin: 'schema' | 'derived';
  /** schema root type id (non-null only when origin==='schema') */
  typeId: string | null;
  /** chain end type; null = the receiver is provable but the key/segment is not (honest gap) */
  fieldType: ConfigFieldType | null;
  /** Python semantic union members of a chain-tail get() (default-value union): no default → none;
   * with a default → the default's type (not appended when unprovable, never fabricated) */
  unionWith: ConfigFieldType[];
}

interface AccessSegment {
  key: string | null;
  index: number | null;
  isGet: boolean;
  /** get's default-argument source text (same-line source slice, trimmed; null = no default / not a get) */
  defaultText: string | null;
}

interface AccessSite {
  line: number;
  receiver: string;
  startCol: number;
  endCol: number;
  segments: AccessSegment[];
}

interface DefInfo {
  line: number;
  indent: number;
  params: ReadonlySet<string>;
  /** header line's parentheses unclosed (multi-line parameter list): the parameter set is incomplete, handled conservatively */
  headerUnparsed: boolean;
  headerReal: string;
  /** body end line (exclusive; body = [line+1, bodyEnd)) */
  bodyEnd: number;
}

const KEYWORDS = new Set([
  'if', 'elif', 'else', 'for', 'while', 'break', 'continue', 'return', 'yield',
  'in', 'is', 'and', 'or', 'not', 'with', 'as', 'del', 'pass', 'raise',
  'try', 'except', 'finally', 'assert', 'lambda', 'import', 'from', 'def',
  'class', 'global', 'nonlocal'
]);

/** chain-resolution cursor: schema root / schema field / derived dict format / derived value type. */
type ChainCursor =
  | { src: 'schema-root'; typeId: string }
  | { src: 'schema'; ft: SchemaFieldType }
  | { src: 'derived-fmt'; fmt: DictFormat }
  | { src: 'derived'; vk: DictValueKind };

/** dict-face resolution of one subscript/get segment (failure = null; get's union semantics are computed by the outer layer). */
function stepCursor(
  cursor: ChainCursor,
  key: string | null,
  index: number | null,
  schema: SerializationSchema | null
): ChainCursor | null {
  if (key === null && index === null) {
    return null;
  }
  const dictField = (fields: ReadonlyMap<string, SchemaFieldType>): ChainCursor | null => {
    if (key === null) {
      return null; // integer subscript on a dict → unprovable
    }
    const ft = fields.get(key);
    return ft !== undefined ? { src: 'schema', ft } : null;
  };
  const fmtField = (fmt: DictFormat): ChainCursor | null => {
    if (fmt.kind !== 'literal' || key === null) {
      return null; // open/unknown claims no key face; integer subscript on a dict → unprovable
    }
    const vk = fmt.required.get(key) ?? fmt.optional.get(key);
    return vk !== undefined ? { src: 'derived', vk } : null;
  };
  if (cursor.src === 'schema-root') {
    const fields = schema?.types.get(cursor.typeId);
    return fields !== undefined ? dictField(fields) : null;
  }
  if (cursor.src === 'schema') {
    if (cursor.ft.kind === 'ref') {
      const fields = schema?.types.get(cursor.ft.type);
      return fields !== undefined ? dictField(fields) : null;
    }
    if (cursor.ft.kind === 'list') {
      if (index === null) {
        return null;
      }
      return cursor.ft.element !== null ? { src: 'schema', ft: cursor.ft.element } : null;
    }
    return null; // subscripting past a scalar base → unprovable
  }
  if (cursor.src === 'derived-fmt') {
    return fmtField(cursor.fmt);
  }
  // derived value type
  if (cursor.vk.kind === 'dict') {
    return fmtField(cursor.vk.dict);
  }
  if ((cursor.vk.kind === 'list' || cursor.vk.kind === 'tuple')) {
    if (index === null) {
      return null;
    }
    return cursor.vk.element !== null ? { src: 'derived', vk: cursor.vk.element } : null;
  }
  return null; // subscripting past a scalar base → unprovable
}

/** schema field type → config type face (shared with the CFG-08 structure registry). */
export function mapSchemaType(ft: SchemaFieldType): ConfigFieldType {
  if (ft.kind === 'scalar') {
    return { kind: 'scalar', family: ft.family };
  }
  if (ft.kind === 'ref') {
    return { kind: 'ref', type: ft.type };
  }
  return { kind: 'list', element: ft.element !== null ? mapSchemaType(ft.element) : null };
}

function mapFmtFields(fmt: DictFormat): ReadonlyMap<string, ConfigFieldType> {
  const out = new Map<string, ConfigFieldType>();
  if (fmt.kind === 'literal') {
    for (const [k, vk] of fmt.required) {
      out.set(k, mapDictValueKind(vk));
    }
    for (const [k, vk] of fmt.optional) {
      if (!out.has(k)) {
        out.set(k, mapDictValueKind(vk));
      }
    }
  } else if (fmt.kind === 'open') {
    for (const [k, vk] of fmt.observed) {
      out.set(k, mapDictValueKind(vk));
    }
  }
  return out;
}

/** Derived value type -> config type face (unknown -> empty field face, no guessing; shared with CFG-08). */
export function mapDictValueKind(vk: DictValueKind): ConfigFieldType {
  if (vk.kind === 'scalar') {
    return { kind: 'scalar', family: vk.scalar };
  }
  if (vk.kind === 'list') {
    return { kind: 'list', element: vk.element !== null ? mapDictValueKind(vk.element) : null };
  }
  if (vk.kind === 'tuple') {
    return { kind: 'tuple', element: vk.element !== null ? mapDictValueKind(vk.element) : null };
  }
  if (vk.kind === 'dict') {
    return { kind: 'dict', fields: mapFmtFields(vk.dict) };
  }
  return { kind: 'dict', fields: new Map() }; // unknown -> empty field face (no guessing)
}

function cursorType(cursor: ChainCursor | null): ConfigFieldType | null {
  if (cursor === null) {
    return null;
  }
  if (cursor.src === 'schema-root') {
    return { kind: 'ref', type: cursor.typeId }; // Fallback when the segment chain is 0 (normally >= 1 segments never reach here)
  }
  if (cursor.src === 'schema') {
    return mapSchemaType(cursor.ft);
  }
  if (cursor.src === 'derived-fmt') {
    return { kind: 'dict', fields: mapFmtFields(cursor.fmt) };
  }
  return mapDictValueKind(cursor.vk);
}

/** Find the matching bracket within a masked line (nesting counted; not found -> -1; shared with CFG-08). */
export function matchBracket(line: string, openAt: number): number {
  const open = line[openAt];
  const close = open === '(' ? ')' : open === '[' ? ']' : open === '{' ? '}' : null;
  if (close === null) {
    return -1;
  }
  let depth = 0;
  for (let i = openAt; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === open) {
      depth += 1;
    } else if (ch === close) {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

/** Top-level comma positions in a line (paren depth 0; shared by get argument splitting / CFG-08 path scanning). */
export function topLevelCommas(s: string): number[] {
  const hits: number[] = [];
  let depth = 0;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1;
    } else if (ch === ')' || ch === ']' || ch === '}') {
      depth -= 1;
    } else if (ch === ',' && depth === 0) {
      hits.push(i);
    }
  }
  return hits;
}

/** Same-line chain site collection: receiver + each segment (quoted key / integer index / get with default). */
function collectSites(maskedLine: string, realLine: string, line: number): AccessSite[] {
  const sites: AccessSite[] = [];
  const id = /[A-Za-z_]\w*/g;
  let m: RegExpExecArray | null;
  while ((m = id.exec(maskedLine)) !== null) {
    const receiver = m[0];
    const startCol = m.index;
    if (KEYWORDS.has(receiver)) {
      continue;
    }
    if (startCol > 0 && /[\w.]/.test(maskedLine[startCol - 1])) {
      continue; // Attribute arm / identifier continuation segment (self.cfg / x_cfg)
    }
    const segments: AccessSegment[] = [];
    let pos = id.lastIndex;
    let endCol = pos;
    let dead = false;
    while (!dead) {
      while (pos < maskedLine.length && /\s/.test(maskedLine[pos])) {
        pos += 1;
      }
      if (pos < maskedLine.length && maskedLine[pos] === '[') {
        const close = matchBracket(maskedLine, pos);
        if (close < 0) {
          break; // Unclosed (cross-line chains not taken in v1): keep the segments already collected
        }
        const innerMasked = maskedLine.slice(pos + 1, close).trim();
        if (/^_+$/.test(innerMasked)) {
          const innerReal = realLine.slice(pos + 1, close).trim();
          segments.push({
            key: isQuotedLiteral(innerReal) ? innerReal.slice(1, -1) : innerReal,
            index: null,
            isGet: false,
            defaultText: null
          });
        } else if (/^\d+$/.test(innerMasked)) {
          segments.push({ key: null, index: Number.parseInt(innerMasked, 10), isGet: false, defaultText: null });
        } else {
          dead = true; // Variable key -> the chain ends here
        }
        pos = close + 1;
        endCol = pos;
        continue;
      }
      const getArm = /^\.\s*get\s*\(/.exec(maskedLine.slice(pos));
      if (getArm !== null) {
        const openAt = pos + getArm[0].length - 1;
        const close = matchBracket(maskedLine, openAt);
        if (close < 0) {
          break;
        }
        const innerMasked = maskedLine.slice(openAt + 1, close);
        const commas = topLevelCommas(innerMasked);
        const firstMasked = innerMasked.slice(0, commas.length > 0 ? commas[0] : innerMasked.length).trim();
        if (commas.length > 1 || !/^_+$/.test(firstMasked)) {
          dead = true; // 3+ args / keyword / variable-key shapes -> excluded
          break;
        }
        const firstReal = realLine.slice(openAt + 1, commas.length > 0 ? openAt + 1 + commas[0] : close).trim();
        if (!isQuotedLiteral(firstReal)) {
          dead = true; // Quote shape disagrees with the mask verdict (tolerant rejection, no guessing)
          break;
        }
        segments.push({
          key: firstReal.slice(1, -1),
          index: null,
          isGet: true,
          defaultText: commas.length === 1
            ? realLine.slice(openAt + 1 + commas[0] + 1, close).trim()
            : null
        });
        pos = close + 1;
        endCol = pos;
        continue;
      }
      break;
    }
    if (dead && segments.length === 0) {
      continue;
    }
    if (segments.length > 0) {
      sites.push({ line, receiver, startCol, endCol, segments });
      // Continuing the scan past collected sites re-hits identifiers inside the chain; skip this chain range
      id.lastIndex = Math.max(id.lastIndex, endCol);
    }
  }
  return sites;
}

/** def/class header and body-scope registration (indent-based; a class body is also an
 * execution scope, class-body assignments shadow module names, conservative like def; parameter set only when single-line parseable). */
function collectDefs(masked: string[], realLines: string[]): DefInfo[] {
  const defs: DefInfo[] = [];
  for (let line = 0; line < masked.length; line += 1) {
    const m = /^(\s*)(?:async\s+)?(def|class)\s+[A-Za-z_]\w*/.exec(masked[line] ?? '');
    if (m === null) {
      continue;
    }
    const indent = m[1].length;
    const isDef = m[2] === 'def';
    const openAt = isDef ? (masked[line] ?? '').indexOf('(', m.index) : -1;
    const close = openAt >= 0 ? matchBracket(masked[line] ?? '', openAt) : -1;
    const params = new Set<string>();
    let headerUnparsed = false;
    if (!isDef) {
      headerUnparsed = false; // class header has no parameter list; names in base classes go through body scanning
    } else if (close < 0) {
      headerUnparsed = true; // Multi-line parameter list: conservative rule
    } else {
      const inner = realLines[line]?.slice(openAt + 1, close) ?? '';
      for (const pieceRaw of splitPieces(inner)) {
        const piece = pieceRaw
          .replace(/=.*$/, '')
          .replace(/^\*+/, '')
          .split(':')[0]
          .trim();
        if (/^[A-Za-z_]\w*$/.test(piece)) {
          params.add(piece);
        }
      }
    }
    let bodyEnd = masked.length;
    for (let next = line + 1; next < masked.length; next += 1) {
      const text = masked[next] ?? '';
      if (text.trim().length === 0) {
        continue;
      }
      if (text.length - text.trimStart().length <= indent) {
        bodyEnd = next;
        break;
      }
    }
    defs.push({ line, indent, params, headerUnparsed, headerReal: realLines[line] ?? '', bodyEnd });
  }
  return defs;
}

function splitPieces(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let at = 0;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1;
    } else if (ch === ')' || ch === ']' || ch === '}') {
      depth -= 1;
    } else if (ch === ',' && depth === 0) {
      out.push(s.slice(at, i));
      at = i + 1;
    }
  }
  out.push(s.slice(at));
  return out;
}

/** Coarse scan for in-body write points / shadowing: receiver hit as parameter, assignment target, increment,
 * subscript write, mutating call, or for/with/import/del target -> unresolvable (honest skip). */
function shadowsReceiver(def: DefInfo, receiver: string, masked: string[], realLines: string[]): boolean {
  if (def.params.has(receiver)) {
    return true;
  }
  if (def.headerUnparsed && new RegExp(`\\b${receiver}\\b`).test(def.headerReal)) {
    return true; // Conservative multi-line parameter rule: appearing on the header line counts as possible shadowing
  }
  const word = receiver;
  for (let line = def.line + 1; line < def.bodyEnd; line += 1) {
    const m = masked[line] ?? '';
    const trimmed = m.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const eq = firstStandaloneEquals(trimmed);
    if (eq >= 0) {
      const target = trimmed.slice(0, eq);
      for (const pieceRaw of splitPieces(target)) {
        const piece = pieceRaw.trim().replace(/^\*+/, '').split(':')[0].trim();
        if (piece === word) {
          return true;
        }
      }
      if (/^\w+\s*\[/.test(target) && new RegExp(`^${word}\\s*\\[`).test(target)) {
        return true; // receiver[...] = subscript write
      }
    }
    const aug = new RegExp(`^${word}\\s*(?:\\+|-|\\*|/|%|\\||&|\\^|>>|<<|//|\\*\\*)=`).test(trimmed);
    if (aug) {
      return true;
    }
    if (new RegExp(`^${word}\\s*\\.\\s*(update|setdefault|append|add|insert|pop|clear|extend|remove|del)\\s*\\(`).test(trimmed)) {
      return true; // Mutating call (structure may drift)
    }
    if (/^for\s+/.test(trimmed)) {
      const inAt = trimmed.search(/\s+in\s/);
      if (inAt > 0) {
        const targets = trimmed.slice(3, inAt);
        for (const pieceRaw of splitPieces(targets)) {
          const piece = pieceRaw.trim().replace(/^\*+/, '').split(':')[0].trim();
          if (piece === word) {
            return true;
          }
        }
      }
    }
    if (new RegExp(`\\bas\\s+${word}\\b`).test(realLines[line] ?? '')) {
      return true; // with ... as receiver / import x as receiver
    }
    if (/^(?:import|from)\s/.test(trimmed) && new RegExp(`(^|\\s)${word}\\s*(,|$|\\.)`).test(trimmed)) {
      return true;
    }
    if (/^del\s/.test(trimmed) && new RegExp(`(^|\\s)${word}\\b`).test(trimmed)) {
      return true;
    }
  }
  return false;
}

function firstStandaloneEquals(s: string): number {
  let depth = 0;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1;
    } else if (ch === ')' || ch === ']' || ch === '}') {
      depth -= 1;
    } else if (ch === '=' && depth === 0 && s[i + 1] !== '=' && s[i - 1] !== '=' && s[i - 1] !== '!' && s[i - 1] !== '<' && s[i - 1] !== '>' && s[i - 1] !== '+') {
      return i;
    }
  }
  return -1;
}

/** Write-site verdict: the chain starts at statement head and is followed by an (augmented) assignment -> this is a write, not a read. */
function isWriteSite(maskedLine: string, site: AccessSite): boolean {
  if (maskedLine.slice(0, site.startCol).trim().length !== 0) {
    return false;
  }
  const tail = maskedLine.slice(site.endCol).trim();
  return /^(?:=(?![=>])|(?:\+|-|\*|\/|%|\||&|\^|>>|<<|\/\/|\*\*)=)/.test(tail);
}

/** Which def body the access line falls into (stack-based: line indent <= def indent exits the body). */
function enclosingDef(defs: DefInfo[], line: number, maskedLine: string): DefInfo | null {
  const text = maskedLine;
  if (text.trim().length === 0) {
    return null;
  }
  const indent = text.length - text.trimStart().length;
  let found: DefInfo | null = null;
  for (const def of defs) {
    if (def.line < line && indent > def.indent && line < def.bodyEnd) {
      if (found === null || def.indent > found.indent) {
        found = def; // innermost def
      }
    }
  }
  return found;
}

/**
 * Entry: whole-file field access sites -> type-face discovery list (line order).
 * With schema=null only the SER-09 derived dict face (zero claims on the schema loader face).
 */
export function deriveConfigFieldAccesses(
  text: string,
  schema: SerializationSchema | null
): ConfigFieldAccess[] {
  const masked = pythonCodeLines(text);
  const realLines = text.split(/\r?\n/);
  const defs = collectDefs(masked, realLines);

  const sites: AccessSite[] = [];
  for (let line = 0; line < masked.length; line += 1) {
    for (const site of collectSites(masked[line] ?? '', realLines[line] ?? '', line)) {
      if (!isWriteSite(masked[line] ?? '', site)) {
        sites.push(site);
      }
    }
  }
  if (sites.length === 0) {
    return [];
  }

  const lastLine = masked.length;
  const interest = [...new Set([...sites.map((s) => s.line), lastLine])];
  const typed = deriveJsonChainTypedValues(text, schema, interest);
  const endStates = typed.get(lastLine) ?? new Map();

  const out: ConfigFieldAccess[] = [];
  for (const site of sites) {
    const entering = typed.get(site.line)?.get(site.receiver);
    if (entering === undefined) {
      continue; // Chain state unprovable (unbound / dead / local name)
    }
    if (entering.typeId === null && entering.fmt.kind !== 'literal') {
      continue; // derived face: open/unknown structures make no key-face claims
    }
    const def = enclosingDef(defs, site.line, masked[site.line] ?? '');
    if (def !== null) {
      if (shadowsReceiver(def, site.receiver, masked, realLines)) {
        continue; // In-body shadowing / write points -> unprovable
      }
      const final = endStates.get(site.receiver);
      if (final === undefined || final.typeId !== entering.typeId || final.fmt !== entering.fmt) {
        continue; // Module-level rebind after entering the body (dynamically visible at runtime) -> unprovable
      }
    }
    const origin: 'schema' | 'derived' = entering.typeId !== null ? 'schema' : 'derived';
    let cursor: ChainCursor | null = entering.typeId !== null
      ? { src: 'schema-root', typeId: entering.typeId }
      : { src: 'derived-fmt', fmt: entering.fmt };
    let dead = false;
    const keys: string[] = [];
    const unionWith: ConfigFieldType[] = [];
    const lastIdx = site.segments.length - 1;
    site.segments.forEach((seg, i) => {
      if (seg.key !== null) {
        keys.push(seg.key);
      }
      const next = cursor === null ? null : stepCursor(cursor, seg.key, seg.index, schema);
      if (next === null) {
        dead = true; // Key/segment not derivable: the key is still recorded, endpoint type left empty (honest gap)
      } else {
        cursor = next;
      }
      if (seg.isGet && i === lastIdx) {
        if (seg.defaultText === null) {
          unionWith.push({ kind: 'scalar', family: 'none' });
        } else {
          const dv = classifyValue(seg.defaultText);
          if (dv.kind !== 'unknown') {
            unionWith.push(mapDictValueKind(dv));
          }
        }
      }
    });
    out.push({
      line: site.line,
      receiver: site.receiver,
      keys,
      origin,
      typeId: entering.typeId,
      fieldType: dead ? null : cursorType(cursor),
      unionWith
    });
  }
  return out.sort((a, b) => a.line - b.line || a.receiver.localeCompare(b.receiver));
}
