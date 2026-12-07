/**
 * FDREAL-05: the bidirectional field-correspondence index between the
 * *real face* (the class actually returned by createObjFromDict, with its
 * `self.<member> = ...` members) and the *wire face* (the FIXED_DICT keys
 * declared in types.xml `<Properties>`).
 *
 * This is the missing layer posited in docs/analysis/fixed-dict-implementedby-
 * type-index.md §4: the real face and the wire face are two names for the same
 * data, joined by the pickler's two conversion methods. The engine contract
 * (datatype.cpp setImplModule L2362-2464) says:
 *
 *   - createObjFromDict(dictData) : wire dict -> real object   (dictData keys
 *     are the declared `<Properties>` keys)
 *   - getDictFromObj(obj)         : real object -> wire dict   (returned dict
 *     keys must be the declared `<Properties>` keys, else the engine silently
 *     substitutes default values)
 *
 * So each declared property has *two* reachable names:
 *
 *   wire key (in dictData / the returned dict)  <->  real member (obj._slots)
 *
 * Two real-world shapes exist (both fixtures in templates/assets/scripts/
 * user_type), and this index distinguishes them:
 *
 *   - **rename** (SKILL_SLOT): `inst._slots = list(dictData.get("slot_list", []))`
 *     and `return {"slot_list": list(obj._slots), ...}` — one member maps to one
 *     wire key under a different name (`_slots` <-> `slot_list`).
 *   - **pack/unpack** (POSITION): `self._dict = {"x":...}`. Here a single real
 *     member (`_dict`) packs *all* wire keys; the correspondence is read from
 *     the `getDictFromObj` body `return dict(obj._dict)` which is an *renamed
 *     whole-object export* (the member itself is the dict), not a per-key map.
 *
 * The index is built AST-first (Lezer via pythonAst.ts) — never regex — from
 * the bodies of `createObjFromDict` and `getDictFromObj`, then cross-checked in
 * both directions. Findings capture: a wire key whose real member is missing
 * (missing key), a real member written but undeclared (extra key), and a
 * createObjFromDict input read of an undeclared wire key (undeclared key read).
 *
 * Pure logic; no vscode imports. Consumers are the diagnostics lanes
 * (getDictFromObjReturnCheck.ts / createObjFromDictInput.ts) and, later, the
 * generator that emits the real-face TypedDict/Protocol (FDREAL-06).
 */

import type { SyntaxNode } from '@lezer/common';
import {
  parsePythonAst,
  collectClasses,
  collectMethods,
  descendantsNamed,
  childNamed,
  nodeText,
  type AstFunction
} from './pythonAst';
import { containerSource } from './fixedDictConstructCheck';
import { extractCreateObjFromDictReturn, type CreateObjFromDictReturn } from './realFaceExtraction';
import type { CustomTypeInfo } from '../definitionWorkspace';

/** The wire key as extracted from a `dictData.get("k")` / `dictData["k"]` read. */
export interface WireKeyRead {
  /** The wire key name (string content, quotes stripped). */
  key: string;
  /** `get` / `subscript` — the access form (for evidence fidelity). */
  form: 'get' | 'subscript';
  /** 0-based line of the read. */
  line: number;
  /** 0-based character column of the key string's opening quote. */
  character: number;
  /** The key string's source length (quotes included). */
  length: number;
}

/** A real-member -> wire-key correspondence derived from one assignment. */
export interface RealFaceWireLink {
  /** The real-face member name (`_slots`, `_count`, `_dict`, ...). */
  member: string;
  /** The wire key it is built from (the `get("k")`/`["k"]` key), or null when
   * the RHS carries no single key at the top level (e.g. `self._dict = {...}`). */
  wireKey: string | null;
  /** The declared `<Properties>` field matched by wireKey (null on miss). */
  declared: CustomTypeInfo['properties'][number] | null;
  /** Evidence: the assignment's verbatim text. */
  evidence: string;
  /** 0-based line of the assignment. */
  line: number;
}

/** A key/member returned by getDictFromObj (`"slot_list": obj._slots`). */
export interface ExportEntry {
  /** The wire key the export produces. */
  wireKey: string;
  /** The real member read on `obj.<member>` (null when the value is opaque). */
  member: string | null;
  /** Evidence: the entry's verbatim text. */
  evidence: string;
  /** 0-based line. */
  line: number;
  /** 0-based character column of the wire key string. */
  character: number;
}

/** One correspondence anomaly. */
export interface RealFaceWireFinding {
  kind: 'missing-member' | 'extra-member' | 'undeclared-key' | 'missing-key' | 'mismatch';
  /** The involved real member (may be empty for pure wire-key findings). */
  member: string;
  /** The involved wire key (may be empty for pure member findings). */
  wireKey: string;
  /** The FD container type name. */
  container: string;
  /** types.xml declaration location (file:line). */
  source: string;
  /** 0-based line of the offending construct. */
  line: number;
  /** 0-based character column. */
  character: number;
  length: number;
  message: string;
}

/** The complete real-face <-> wire-face correspondence for one FD container. */
export interface RealFaceWireIndex {
  /** The FD container (types.xml alias, e.g. SKILL_SLOT/POSITION). */
  container: CustomTypeInfo;
  /** The real class name createObjFromDict returns (the real face). */
  realClass: string | null;
  /** createObjFromDict return resolution (form + evidence). */
  realClassResolution: CreateObjFromDictReturn;
  /** Member -> wire-key links seen in createObjFromDict (deduped per member). */
  createLinks: RealFaceWireLink[];
  /** wire-key -> member entries returned by getDictFromObj. */
  exportEntries: ExportEntry[];
  /** The declared property names (ordered). */
  declaredKeys: string[];
  /** Cross-check findings in both directions. */
  findings: RealFaceWireFinding[];
}

/** A declared-member set lookup (name -> property). */
type PropertyByName = Map<string, CustomTypeInfo['properties'][number]>;

/**
 * Parse the `createObjFromDict` / `getDictFromObj` method of a class by name.
 * Returns the AstFunction or null.
 */
function findMethod(ast: ReturnType<typeof parsePythonAst>, className: string, method: string): AstFunction | null {
  const cls = collectClasses(ast).find(c => c.name === className) ?? null;
  if (!cls) {
    return null;
  }
  return collectMethods(ast, cls).find(m => m.name === method) ?? null;
}

/**
 * Extract a `obj.<member> = <expr>` member-write from an AssignStatement.
 * Only a bare-name base (`inst`, `self`, `obj` ...) with a `.<member>` LHS counts;
 * nested attribute writes (`self.a.b = ...`) are not a member of this face.
 */
function memberWriteOf(
  assign: SyntaxNode,
  ast: ReturnType<typeof parsePythonAst>
): { member: string; rhs: SyntaxNode | null } | null {
  const member = childNamed(assign, 'MemberExpression');
  if (!member) {
    return null;
  }
  const base = childNamed(member, 'VariableName');
  const prop = childNamed(member, 'PropertyName');
  if (!base || !prop) {
    return null;
  }
  // Find the RHS: the last non-operator child after the assignment target.
  const rhs = childNamed(assign, 'CallExpression')
    ?? childNamed(assign, 'DictionaryExpression')
    ?? childNamed(assign, 'ArrayExpression')
    ?? childNamed(assign, 'Subscript')
    ?? null;
  return { member: nodeText(ast.source, prop), rhs };
}

/**
 * Find a single string wire key inside the RHS expression: `dictData.get("k", ...)`
 * or `dictData["k"]` at any nesting depth (skipping the wrapper `list(...)` /
 * `int(...)` calls). Returns the first String leaf that is a subscript key or a
 * `.get` first argument; the receiver must be the dict parameter.
 */
/** All nodes named `name` strictly inside `root` (children, grandchildren, ...),
 * but NOT `root` itself — unlike descendantsNamed which short-circuits when the
 * starting node already matches. Used when `root` may itself be the target
 * (e.g. a wrapper `list(...)` CallExpression). */
function descendantsStrict(root: SyntaxNode, name: string): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  let child = root.firstChild;
  while (child) {
    collectSelfAndDescendants(child, name, out);
    child = child.nextSibling;
  }
  return out;
}

function collectSelfAndDescendants(node: SyntaxNode, name: string, out: SyntaxNode[]): void {
  if (node.name === name) {
    out.push(node);
    return;
  }
  let child = node.firstChild;
  while (child) {
    collectSelfAndDescendants(child, name, out);
    child = child.nextSibling;
  }
}

function wireKeyInExpr(expr: SyntaxNode, dictParam: string, ast: ReturnType<typeof parsePythonAst>): WireKeyRead | null {
  // A `.get("k", ...)` on the dict parameter: prefer the innermost call whose
  // receiver is `dictParam.<get>` with a first String argument.
  const getCalls = expr.name === 'CallExpression' && isDictGetCall(expr, dictParam, ast)
    ? [expr]
    : descendantsStrict(expr, 'CallExpression');
  for (const call of getCalls) {
    const member = childNamed(call, 'MemberExpression');
    if (!member) {
      continue;
    }
    const base = childNamed(member, 'VariableName');
    const prop = childNamed(member, 'PropertyName');
    if (!base || !prop) {
      continue;
    }
    if (nodeText(ast.source, base) === dictParam && nodeText(ast.source, prop) === 'get') {
      const args = childNamed(call, 'ArgList');
      const str = args ? childNamed(args, 'String') : null;
      if (str) {
        const raw = nodeText(ast.source, str);
        const key = unquote(raw);
        if (key !== null) {
          return {
            key,
            form: 'get',
            line: lineOf(ast.source, str.from),
            character: str.from - lineStart(ast.source, str.from),
            length: raw.length
          };
        }
      }
    }
  }
  // Fall back to a subscript on the dict parameter: `dictParam["k"]`.
  const subs = expr.name === 'Subscript' ? [expr] : descendantsStrict(expr, 'Subscript');
  for (const sub of subs) {
    const parent = sub.parent;
    const member = parent && parent.name === 'MemberExpression' ? parent : null;
    if (!member) {
      continue;
    }
    const base = childNamed(member, 'VariableName');
    if (!base || nodeText(ast.source, base) !== dictParam) {
      continue;
    }
    const str = childNamed(sub, 'String');
    if (str) {
      const raw = nodeText(ast.source, str);
      const key = unquote(raw);
      if (key !== null) {
        return {
          key,
          form: 'subscript',
          line: lineOf(ast.source, str.from),
          character: str.from - lineStart(ast.source, str.from),
          length: raw.length
        };
      }
    }
  }
  return null;
}

/** Whether `node` is a `dictParam.get(...)` CallExpression (bare member receiver). */
function isDictGetCall(node: SyntaxNode, dictParam: string, ast: ReturnType<typeof parsePythonAst>): boolean {
  const member = childNamed(node, 'MemberExpression');
  if (!member) {
    return false;
  }
  const base = childNamed(member, 'VariableName');
  const prop = childNamed(member, 'PropertyName');
  return !!base && !!prop && nodeText(ast.source, base) === dictParam && nodeText(ast.source, prop) === 'get';
}

/** Strip matching quotes from a Python string literal; null when not a plain `"..."`/`'...'`. */
function unquote(raw: string): string | null {
  const q = raw[0];
  if ((q !== '"' && q !== "'") || raw.length < 2 || raw[raw.length - 1] !== q) {
    return null;
  }
  return raw.slice(1, -1);
}

function lineOf(source: string, offset: number): number {
  let line = 0;
  for (let i = 0; i < offset; i += 1) {
    if (source.charCodeAt(i) === 10) {
      line += 1;
    }
  }
  return line;
}

function lineStart(source: string, offset: number): number {
  let i = offset;
  while (i > 0 && source.charCodeAt(i - 1) !== 10) {
    i -= 1;
  }
  return i;
}

/**
 * Extract the real-member -> wire-key links from `createObjFromDict`'s body.
 * Each `inst.<member> = <expr with dictData key>` write yields one link; the
 * dict parameter name is the method's second formal parameter.
 */
function collectCreateLinks(
  ast: ReturnType<typeof parsePythonAst>,
  method: AstFunction,
  dictParam: string,
  declared: PropertyByName
): RealFaceWireLink[] {
  const links: RealFaceWireLink[] = [];
  const seen = new Map<string, RealFaceWireLink>();
  for (const assign of descendantsNamed(method.body, 'AssignStatement')) {
    const write = memberWriteOf(assign, ast);
    if (!write) {
      continue;
    }
    const linkKey = write.member;
    if (seen.has(linkKey)) {
      continue; // first write wins (the canonical member build)
    }
    // pack-form: the RHS is a dict literal (or `dict(...)`) — the member itself
    // packs all wire keys, so there is no single top-level wire key to judge.
    const isDictLiteral = !!write.rhs && write.rhs.name === 'DictionaryExpression';
    const wireKey = !isDictLiteral && write.rhs
      ? wireKeyInExpr(write.rhs, dictParam, ast)?.key ?? null
      : null;
    const link: RealFaceWireLink = {
      member: write.member,
      wireKey,
      declared: wireKey ? declared.get(wireKey) ?? null : null,
      evidence: nodeText(ast.source, assign),
      line: lineOf(ast.source, assign.from)
    };
    seen.set(linkKey, link);
    links.push(link);
  }
  return links;
}

/**
 * Extract the wire-key -> member entries from `getDictFromObj`'s returned dict
 * literal (`return {"slot_list": obj._slots, ...}`). Each String key + its value
 * MemberExpression (base `obj.<member>`) yields one export entry.
 */
function collectExportEntries(ast: ReturnType<typeof parsePythonAst>, method: AstFunction): ExportEntry[] {
  const entries: ExportEntry[] = [];
  for (const ret of descendantsNamed(method.body, 'ReturnStatement')) {
    const dict = childNamed(ret, 'DictionaryExpression');
    if (!dict) {
      continue;
    }
    // Walk direct key:value pairs (DictionaryElement children).
    let child = dict.firstChild;
    while (child) {
      if (child.name === 'String') {
        const raw = nodeText(ast.source, child);
        const key = unquote(raw);
        // The value node is the sibling after the `:` separator; find a MemberExpression
        // among the next siblings with an object base.
        let member: SyntaxNode | null = null;
        let sib = child.nextSibling;
        while (sib) {
          if (sib.name === 'MemberExpression') {
            member = sib;
            break;
          }
          // descend into the immediate value expression if it wraps the member
          const inner = descendantsNamed(sib, 'MemberExpression')[0];
          if (inner) {
            member = inner;
            break;
          }
          sib = sib.nextSibling;
        }
        if (key !== null) {
          entries.push({
            wireKey: key,
            member: member ? unwrapMember(ast, member) : null,
            evidence: raw,
            line: lineOf(ast.source, child.from),
            character: child.from - lineStart(ast.source, child.from)
          });
        }
      }
      child = child.nextSibling;
    }
  }
  return entries;
}

/**
 * Detect a whole-object export: `return dict(obj.<member>)` (the pack-form
 * POSITION shape). When present, the single real member carries the whole wire
 * dict, so the export covers *all* declared keys and per-key missing judgment is
 * voided (a missing-key finding would be a false positive).
 */
function wholeObjectExportMember(ast: ReturnType<typeof parsePythonAst>, method: AstFunction): string | null {
  for (const ret of descendantsNamed(method.body, 'ReturnStatement')) {
    const call = childNamed(ret, 'CallExpression');
    if (!call) {
      continue;
    }
    const callee = childNamed(call, 'VariableName');
    if (!callee || nodeText(ast.source, callee) !== 'dict') {
      continue;
    }
    const args = childNamed(call, 'ArgList');
    const member = args ? childNamed(args, 'MemberExpression') : null;
    if (member) {
      const prop = childNamed(member, 'PropertyName');
      if (prop) {
        return nodeText(ast.source, prop);
      }
    }
  }
  return null;
}

/** The `obj.<member>` member name of a MemberExpression (base not self). */
function unwrapMember(ast: ReturnType<typeof parsePythonAst>, member: SyntaxNode): string | null {
  const prop = childNamed(member, 'PropertyName');
  return prop ? nodeText(ast.source, prop) : null;
}

/**
 * Build the bidirectional real-face <-> wire-face correspondence index for one
 * FD container, given its implementation source. Returns an index with links in
 * both directions and cross-check findings. Honest boundaries: no binding, no
 * resolvable real class, or a missing contract method yield an empty index (no
 * guessing).
 */
export function buildRealFaceWireIndex(
  implSource: string,
  container: CustomTypeInfo
): RealFaceWireIndex {
  const empty: RealFaceWireIndex = {
    container,
    realClass: null,
    realClassResolution: { className: null, form: 'unknown', evidence: '' },
    createLinks: [],
    exportEntries: [],
    declaredKeys: container.properties.map(p => p.name),
    findings: []
  };

  const real = extractCreateObjFromDictReturn(implSource);
  if (!real.className) {
    return empty;
  }
  empty.realClass = real.className;
  empty.realClassResolution = real;

  const ast = parsePythonAst(implSource);
  const createMethod = findMethod(ast, real.className, 'createObjFromDict');
  const getMethod = findMethod(ast, real.className, 'getDictFromObj');
  if (!createMethod || !getMethod) {
    return empty;
  }

  const declared: PropertyByName = new Map(container.properties.map(p => [p.name, p]));
  const dictParam = dictParamNameOf(ast, createMethod);
  if (!dictParam) {
    return empty;
  }

  empty.createLinks = collectCreateLinks(ast, createMethod, dictParam, declared);
  empty.exportEntries = collectExportEntries(ast, getMethod);
  const wholeMember = wholeObjectExportMember(ast, getMethod);

  empty.findings = crossCheck(empty, declared, wholeMember);
  return empty;
}

/** The createObjFromDict dict parameter name (first formal parameter besides self/cls). */
function dictParamNameOf(ast: ReturnType<typeof parsePythonAst>, method: AstFunction): string | null {
  const params = childNamed(method.node, 'ParamList') ?? childNamed(method.node, 'ArgList');
  if (!params) {
    return null;
  }
  const names: string[] = [];
  for (const v of descendantsNamed(params, 'VariableName')) {
    names.push(nodeText(ast.source, v));
  }
  const filtered = names.filter(n => n !== 'self' && n !== 'cls');
  return filtered.length > 0 ? filtered[0] : null;
}

/**
 * Cross-check both directions and emit findings:
 * - missing-key:    a declared key never produced by getDictFromObj (missing key).
 * - extra-member:   a real member written but mapped to a wire key not declared (extra key).
 * - undeclared-key: a createObjFromDict input read of a key not declared (undeclared key read).
 * - mismatch:       createLinks wireKey != the exportEntries wireKey for the same member.
 */
function crossCheck(
  index: RealFaceWireIndex,
  declared: PropertyByName,
  wholeMember: string | null
): RealFaceWireFinding[] {
  const findings: RealFaceWireFinding[] = [];
  const source = containerSource(index.container);
  const declaredSet = new Set(index.declaredKeys);

  // Direction 1: getDictFromObj export must cover every declared key exactly once.
  // A whole-object export (`return dict(obj.<member>)`) covers all keys: void the
  // per-key missing judgment (the pack-form member is the dict itself).
  const exported = new Set(index.exportEntries.map(e => e.wireKey));
  if (wholeMember === null) {
    for (const key of index.declaredKeys) {
      if (!exported.has(key)) {
        findings.push({
          kind: 'missing-key',
          member: '',
          wireKey: key,
          container: index.container.name,
          source,
          line: 0,
          character: 0,
          length: key.length,
          message: `${index.container.name}.getDictFromObj never returns declared key "${key}"; the engine silently substitutes a default value on wire`
        });
      }
    }
  }
  for (const entry of index.exportEntries) {
    if (!declaredSet.has(entry.wireKey)) {
      findings.push({
        kind: 'undeclared-key',
        member: entry.member ?? '',
        wireKey: entry.wireKey,
        container: index.container.name,
        source,
        line: entry.line,
        character: entry.character,
        length: entry.wireKey.length,
        message: `"${entry.wireKey}" is not a field of ${index.container.name} (declared in ${source}); getDictFromObj must return only declared fields`
      });
    }
  }

  // Direction 2: createObjFromDict input reads must reference declared keys only.
  for (const link of index.createLinks) {
    if (link.wireKey === null) {
      continue; // pack-form member (_dict = {...}): no top-level wire key to judge
    }
    if (!link.declared) {
      findings.push({
        kind: 'undeclared-key',
        member: link.member,
        wireKey: link.wireKey,
        container: index.container.name,
        source,
        line: link.line,
        character: 0,
        length: link.wireKey.length,
        message: `"${link.wireKey}" is not a field of ${index.container.name} (declared in ${source}); createObjFromDict reads an undeclared key`
      });
    }
  }

  // Direction 3: a member written but never exported as a wire key (extra member).
  const exportedMembers = new Set(
    index.exportEntries.map(e => e.member).filter((m): m is string => m !== null)
  );
  for (const link of index.createLinks) {
    if (link.wireKey === null) {
      continue; // pack-form member carries the whole dict; can't be judged as extra
    }
    if (!exportedMembers.has(link.member)) {
      findings.push({
        kind: 'extra-member',
        member: link.member,
        wireKey: link.wireKey ?? '',
        container: index.container.name,
        source,
        line: link.line,
        character: 0,
        length: link.member.length,
        message: `${index.container.name} member "${link.member}" is built from wire key "${link.wireKey}" but getDictFromObj never exports it back; the round-trip loses data`
      });
    }
  }

  return findings;
}
