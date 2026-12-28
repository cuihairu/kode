/**
 * TYP-ARRAY: type inference for `self.<def property>` on the python side plus array element types.
 *
 * Background (2026-10-30 user report): the def declares `equip_track_list` as EQUIP_TRACK_LIST, yet `self.equip_track_list`
 * is still Any in python; EQUIP_TRACK_LIST is an array — reading an element should infer the element type, not Any.
 * Status quo: the stub face / builtin face can already expand ARRAY→FixedArray[element] (pythonTypeStubs.resolveStructureElement),
 * but hover/variable inference for `self.<def property>` inside python scripts never consumed that expansion — hover shows only
 * the builtin property face; `for x in self.a` / `x = self.a[i]` cannot get the `<of>` element type.
 *
 * This module is a pure analysis layer (no vscode import): input document lines + hover position + self-access context,
 * output "the def property annotation (container) or array element annotation for that expression"; the type registry
 * (def property type name → Python annotation) and the def property locator (entityMappingManager) are injected by the caller.
 *
 * Honesty face (④): empty `<of>` / alias-chain cycle / missing type → annotation Any + reason, never fabricated.
 * Depth bound: one level of variable indirection (assignment/iteration target → chase its source expression one more level),
 * with cycle and long-chain guards.
 *
 * Boundaries (honest, no overstatement):
 * - only `self.<property>` read shapes and `for x in ...` / `x = ...[i]` variable continuation are recognized;
 *   `self.<FIXED_DICT>.<field>` sub-members (member access after a subscript) belong to the FIXED_DICT sub-member face
 *   (inlay resolveFixedDictMember), not adopted here (honest null).
 * - when the element type is itself a FIXED_DICT the annotation lands on its TypedDict class name (e.g. EQUIP_INFO), with
 *   no member-face expansion — element member access is another inference chain, out of this task's acceptance scope.
 *
 * TYP-DICTGET (2026-11-24 user order): peel the call layer off an `EXPR.get(...)` shape on an assignment RHS to get the
 * dict value type — `funnel = self.funnel_list.get(id)` → funnel infers FUNNEL (the FIXED_DICT TypedDict value union,
 * `| None` peeled via the injection face; `Dict[K, V]` text shape takes V). The get key may be absent (value may be None):
 * variable inference marks the value type and the reason notes the honesty face. A container annotation yielding no value
 * type (builtin `dict` / PY_DICT declares no key/value) → null, no guessing.
 *
 * OR-UNION (2026-12-10 user report: `init_funnedl_id = self.funnel_skin or self.funnel_id` — both operands are int
 * yet nothing inferred; "even for different types it should be `A | B`"): a top-level `or` in an expression is split
 * into operands (subscript binds tighter — the split happens before the subscript peel so `self.a or self.b[0]`
 * stays `self.a or (self.b[0])`), each operand resolves through the same chain, and the annotations union
 * (atoms deduped, joined ` | `). All operands must resolve — any miss is an honest null (never a partial union);
 * one operand honestly Any degrades the whole union to Any. The union is the operands' type upper bound
 * (Python's falsy-branch narrowing of `or` is not modeled).
 *
 * AST substrate (user order 2026-12-11: "why is this regex-matching statements when we already have the AST"):
 * statement/expression structure is read from the @lezer/python tree via typeExpressionAst (assignments, for-targets,
 * scopes, dotted paths, call/member peels) instead of per-line regex. Word-shaped hover entries parse their word
 * through the same parser, so the whole chain evaluates real syntax nodes; unrecognized shapes stay honest nulls.
 */
import { PYTHON_TYPE_STUB_FALLBACK } from './pythonTypeFallback';
import type { PythonSelfAccess } from './pythonLanguageUtils';
import {
  matchEntityCreate,
  matchEntityIdSuffix,
  matchEntitiesLookup,
  entityIdAnnotation,
  peelEntityIdElement
} from './entityLookupTypeInference';
import { nodeText } from './pythonAst';
import {
  buildExprContext,
  parseSingleExpr,
  expressionChildrenOf,
  childByName,
  childrenByName,
  dottedPath,
  splitMember,
  findNearestWriteAst,
  lineOfNode,
  unwrapParens,
  argParts,
  stringLiteralText,
  type ExprAstContext
} from './typeExpressionAst';
import type { SyntaxNode } from '@lezer/common';

/** used by the hoverMarkdown formatting-only layer to judge Any (hoverMarkdown must not import the vscode chain) */
export { PYTHON_TYPE_STUB_FALLBACK };

/** def property location result (.def declaration face) */
export interface DefPropertyLocation {
  /** registry key name (inline FIXED_DICT gets a synthetic name, IDX-REL-004) */
  typeName?: string | null;
  /** def <Type> literal text (inline FIXED_DICT is 'FIXED_DICT'; used for shape detection) */
  rawTypeName?: string | null;
  /** Proven Python in-memory class for this Property's wire type. */
  runtimeTypeName?: string | null;
  line: number;
  defFile: string;
}

/** def property locator (caller-injected): (full path, root segment) → .def declaration position */
export type DefPropertyLocator = (
  fullPath: string,
  rootSymbol: string
) => Promise<DefPropertyLocation | null>;

/** type name → Python annotation + honest Any reason (caller injects the workspace registry snapshot) */
export type AnnotationResolver = (raw: string) => { annotation: string; reason: string | null };

/**
 * container annotation → dict value-type annotation (TYP-DICTGET `.get(...)` value face). The optional
 * `keyLiteral` is the `.get("key")` bare string-literal key when present; the caller uses it to resolve the
 * exact FIXED_DICT field type (via resolveEntityFixedDictMember's field face) instead of the whole value union.
 * When `keyLiteral` is null (variable/non-literal key) the caller falls back to the value union (the `| None`
 * tail peeled via the resolveEntityFixedDictMember 'get' face `${union} | None`); non-FIXED_DICT / builtin dict →
 * null (honest, no guessing). The `Dict[K, V]` text shape takes V directly in this module, without the injection.
 */
export type DictValueResolver = (containerAnnotation: string, keyLiteral?: string | null) => string | null;
/** Wire value type -> proven Python runtime class, when implementedBy establishes a conversion. */
export type RuntimeValueTypeResolver = (wireTypeName: string) => string | null;

/** resolution result (container or element) */
export interface SelfPropertyResolved {
  /** final Python annotation (container or element) */
  annotation: string;
  /** honest Any reason (④); or the "key may be absent" note for the dict.get value face; otherwise always null when not Any */
  reason: string | null;
  /** def-property = the container annotation; element = the <of> element annotation */
  kind: 'def-property' | 'element';
  /** Named record stored in a proven runtime dictionary. */
  valueTypeName?: string;
  /** property name (.def declaration) */
  propertyName: string;
  /** .def file and declaration line (source annotation) */
  defFile: string;
  defLine: number;
  /** target expression text (hover target; source annotation) */
  expr: string;
  /** def <Type> literal text (def-property face only; for the C-23 hover behavior note; inline FD is a synthetic name) */
  typeName?: string | null;
  /** def <Type> literal text (inline FIXED_DICT is 'FIXED_DICT'; preferred for shape detection) */
  rawTypeName?: string | null;
  /** Proven Python in-memory class for this Property's wire type. */
  runtimeTypeName?: string | null;
}

/** OR-UNION atom merge: annotations split on top-level ` | ` (bracket-aware — `Dict[str, A | B]`
 * keeps its inner `|`), atoms deduped first-seen order, re-joined ` | `
 * (`int` ∪ `int` = `int`; `A | B` ∪ `int` = `A | B | int`). */
function unionAnnotations(annotations: readonly string[]): string {
  const atoms: string[] = [];
  for (const annotation of annotations) {
    for (const atom of splitTopLevelPipe(annotation)) {
      if (!atoms.includes(atom)) {
        atoms.push(atom);
      }
    }
  }
  return atoms.join(' | ');
}

/** split on top-level ` | ` only (paren/bracket/brace depth zero) */
function splitTopLevelPipe(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '(' || ch === '[' || ch === '{') { depth += 1; continue; }
    if (ch === ')' || ch === ']' || ch === '}') { depth = Math.max(0, depth - 1); continue; }
    if (depth === 0 && ch === '|') {
      const part = text.slice(start, i).trim();
      if (part.length > 0) { parts.push(part); }
      start = i + 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail.length > 0) { parts.push(tail); }
  return parts;
}

/** OR-UNION merge of per-alternative resolutions (all-alternatives-must-resolve honesty) */
function mergeOrResolved(
  arms: readonly SelfPropertyResolved[],
  word: string
): SelfPropertyResolved | null {
  if (arms.length === 0) {
    return null;
  }
  // one operand honestly Any degrades the whole union to Any (the value could be anything)
  const anyArm = arms.find(arm => arm.annotation === PYTHON_TYPE_STUB_FALLBACK);
  if (anyArm) {
    return {
      ...anyArm,
      reason: anyArm.reason ?? 'or 表达式一侧类型未解析,并集整链回退 Any',
      expr: word
    };
  }
  const distinct = <T>(values: readonly (T | null | undefined)[]): T[] =>
    values.filter((value): value is T => value != null).filter((value, index, all) => all.indexOf(value) === index);
  const kinds = distinct(arms.map(arm => arm.kind));
  const reasons = distinct(arms.map(arm => arm.reason));
  const typeNames = distinct(arms.map(arm => arm.typeName ?? null));
  const runtimeNames = distinct(arms.map(arm => arm.runtimeTypeName ?? null));
  const valueNames = distinct(arms.map(arm => arm.valueTypeName ?? null));
  return {
    annotation: unionAnnotations(arms.map(arm => arm.annotation)),
    reason: reasons.length > 0 ? reasons.join('；') : null,
    kind: kinds.length === 1 ? kinds[0] : 'def-property',
    ...(valueNames.length === 1 ? { valueTypeName: valueNames[0] } : {}),
    propertyName: arms[0].propertyName,
    defFile: arms[0].defFile,
    defLine: arms[0].defLine,
    expr: word,
    ...(typeNames.length === 1 ? { typeName: typeNames[0] } : {}),
    ...(runtimeNames.length === 1 ? { runtimeTypeName: runtimeNames[0] } : {})
  };
}

/** max variable-indirection depth (assignment/iteration target → chase its source one more level; cycle/long-chain guard) */
const MAX_VAR_INDIRECTION = 2;

/**
 * hover position → def property/element annotation (①-④). Hovered word is a `self.<property>` segment → container
 * annotation (①); a plain variable → scan up for the nearest write (for-target takes the element / assignment takes
 * the RHS annotation), the element type peeled via a subscript suffix or a for-iterable (②); assignment locals
 * continue the inference (one level of variable indirection); empty <of>/cycle/missing → Any + reason (④). Shape
 * mismatch (not a def property/element position) or unresolvable → null (the caller falls back to the plain hover chain).
 *
 * AST substrate: one shared @lezer/python parse of `lines` drives the whole chain. A word-shaped entry the document
 * tree cannot resolve (fragment inputs / torn parses) is retried as a single-expression parse of the word itself —
 * still the same node chain, never a regex statement scan.
 */
export async function resolveSelfPropertyAnnotation(
  lines: readonly string[],
  hoverLine: number,
  word: string,
  selfAccess: PythonSelfAccess | null,
  locator: DefPropertyLocator,
  annotate: AnnotationResolver,
  resolveDictValue?: DictValueResolver,
  resolveRuntimeValueType?: RuntimeValueTypeResolver
): Promise<SelfPropertyResolved | null> {
  const ctx = buildExprContext(lines);
  const gate = await resolveSelfPropertyAnnotationAst(
    ctx, hoverLine, word, selfAccess, locator, annotate, resolveDictValue, resolveRuntimeValueType
  );
  if (gate) {
    return gate;
  }
  // fragment fallback: a bare word the document tree has no write for (or a
  // fragment document) still goes through the node chain via a single-expression
  // parse of the word — no statement regex anywhere.
  if (selfAccess || !/^[A-Za-z_]\w*$/.test(word)) {
    return null;
  }
  const parsed = parseSingleExpr(word);
  if (!parsed) {
    return null;
  }
  const resolved = await resolveExprNode(
    parsed.ctx, parsed.node, 0, locator, annotate, resolveDictValue
  );
  if (!resolved) {
    return null;
  }
  const runtimeValue = resolved.valueTypeName && resolveRuntimeValueType?.(resolved.valueTypeName);
  return {
    ...resolved,
    annotation: runtimeValue ? `${runtimeValue} | None` : resolved.annotation,
    expr: word
  };
}

/**
 * Arbitrary expression node → annotation (the DEF-RETURN-BODY entry into the TYP
 * chain). Unlike resolveSelfPropertyAnnotation this takes a parsed expression
 * directly (a return expression / comprehension iterable / for iterable) and
 * runs the full node chain (or-union, TYP-ENTGET/ENTID/ENTCREATE, subscripts,
 * dict get/view peels, base write chase). Unresolvable → null (honest).
 */
export async function resolveExpressionAnnotation(
  ctx: ExprAstContext,
  rawNode: SyntaxNode,
  locator: DefPropertyLocator,
  annotate: AnnotationResolver,
  resolveDictValue?: DictValueResolver,
  resolveRuntimeValueType?: RuntimeValueTypeResolver
): Promise<SelfPropertyResolved | null> {
  const resolved = await resolveExprNode(ctx, rawNode, 0, locator, annotate, resolveDictValue);
  if (!resolved) {
    return null;
  }
  const runtimeValue = resolved.valueTypeName && resolveRuntimeValueType?.(resolved.valueTypeName);
  return {
    ...resolved,
    annotation: runtimeValue ? `${runtimeValue} | None` : resolved.annotation
  };
}

/** document-tree entry (the word/selfAccess gate on a shared parse) — see resolveSelfPropertyAnnotation. */
async function resolveSelfPropertyAnnotationAst(
  ctx: ExprAstContext,
  hoverLine: number,
  word: string,
  selfAccess: PythonSelfAccess | null,
  locator: DefPropertyLocator,
  annotate: AnnotationResolver,
  resolveDictValue?: DictValueResolver,
  resolveRuntimeValueType?: RuntimeValueTypeResolver
): Promise<SelfPropertyResolved | null> {
  // the hovered word is a self.<property> segment → container annotation (①; a subscript suffix belongs to the outer
  // expression — hovering the base name always yields the container type; the element type comes from the variable continuation face; the ambiguity is not guessed, the base name's own type is given).
  if (selfAccess) {
    return resolveSelfAccess(selfAccess, ctx, hoverLine, locator, annotate);
  }
  if (!/^[A-Za-z_]\w*$/.test(word)) {
    return null;
  }
  // the hovered word is a plain variable → nearest write in the same scope (for-target / assignment)
  const write = findNearestWriteAst(ctx, hoverLine, word, false);
  if (!write) {
    return null;
  }
  if (write.kind === 'for') {
    // `for word in ITER:` → take the <of> element after the ITER container annotation
    const container = await resolveExprNode(
      ctx, write.iterable, 0, locator, annotate, resolveDictValue
    );
    if (!container) {
      return null;
    }
    return takeElement(container, word);
  }
  // `word = RHS` → RHS's own annotation (subscript suffix / .get call layer resolved inside the RHS); the source
  // annotation expression uses the hovered target word itself (not the RHS text), matching what the user hovered.
  const resolved = await resolveExprNode(ctx, write.rhs, 0, locator, annotate, resolveDictValue);
  if (!resolved) {
    return null;
  }
  const runtimeValue = resolved.valueTypeName && resolveRuntimeValueType?.(resolved.valueTypeName);
  return {
    ...resolved,
    annotation: runtimeValue ? `${runtimeValue} | None` : resolved.annotation,
    expr: word
  };
}

/** self.<path> access → def property container annotation (or create-provenance id face) */
async function resolveSelfAccess(
  selfAccess: PythonSelfAccess,
  ctx: ExprAstContext,
  searchLine: number,
  locator: DefPropertyLocator,
  annotate: AnnotationResolver
): Promise<SelfPropertyResolved | null> {
  const fullPath = selfAccess.fullPath;
  const root = fullPath.split('.')[0];
  const location = await locator(fullPath, root);
  if (!location) {
    // not a def property: a plain `self.X = <create call>.id` attribute still gets
    // the entity-id face (TYP-ENTID path ②); anything else stays an honest miss
    const idAnnotation = await resolveEntityIdProvenanceNode(
      ctx, searchLine, null, `self.${fullPath}`, 0
    );
    if (idAnnotation) {
      return {
        annotation: idAnnotation,
        reason: 'self.X 来自创建调用点 .id(ENTITY_TYPE_ARG_APIS 字面量),推导为该实体 id',
        kind: 'element',
        propertyName: fullPath.split('.').pop()!,
        defFile: '',
        defLine: searchLine,
        expr: `self.${fullPath}`
      };
    }
    return null;
  }
  if (!location.typeName) {
    // def property with no declared <Type>: honest Any, never fabricated
    return {
      annotation: PYTHON_TYPE_STUB_FALLBACK,
      reason: 'def 属性未声明 <Type> 类型,回退 Any',
      kind: 'def-property',
      propertyName: fullPath.split('.').pop()!,
      defFile: location.defFile,
      defLine: location.line,
      expr: `self.${fullPath}`
    };
  }
  const resolved = annotate(location.typeName);
  return {
    annotation: location.runtimeTypeName ?? resolved.annotation,
    reason: location.runtimeTypeName ? null : resolved.reason,
    kind: 'def-property',
    propertyName: fullPath.split('.').pop()!,
    defFile: location.defFile,
    defLine: location.line,
    expr: `self.${fullPath}`,
    // C-23 hover behavior note: the <Type> literal text (the caller checks the FIXED_DICT shape with it;
    // an inline FD's literal text lives in rawTypeName, the synthetic name in typeName)
    typeName: location.typeName,
    rawTypeName: location.rawTypeName,
    runtimeTypeName: location.runtimeTypeName
  };
}

/**
 * expression node → annotation (OR-UNION split, TYP-ENTGET/ENTID/ENTCREATE faces,
 * subscript suffix peeling the element per level, TYP-DICTGET / TYP-DICTVIEW call
 * peels, then the base write chase). Every step reads the @lezer/python tree; a
 * shape the tree does not express is an honest null.
 */
async function resolveExprNode(
  ctx: ExprAstContext,
  rawNode: SyntaxNode,
  depth: number,
  locator: DefPropertyLocator,
  annotate: AnnotationResolver,
  resolveDictValue?: DictValueResolver
): Promise<SelfPropertyResolved | null> {
  if (depth > MAX_VAR_INDIRECTION) {
    return null;
  }
  const node = unwrapParens(rawNode) ?? rawNode;
  const searchLine = lineOfNode(ctx, node);
  // OR-UNION (2026-12-10): `a or b[0]` splits before the subscript peel (subscript binds
  // tighter) and each alternative resolves through the same chain; all must resolve —
  // any miss is an honest null (never a partial union). Parens are unwrapped first so
  // `(a or b)` splits too (and `(a)` alone resolves as `a` below).
  if (node.name === 'BinaryExpression' && childByName(node, 'or')) {
    const arms: SelfPropertyResolved[] = [];
    for (const operand of expressionChildrenOf(node)) {
      // alternatives run at the parent depth (they are parallel operands, not an
      // extra variable indirection; real hops still consume depth in resolveBase)
      const arm = await resolveExprNode(ctx, operand, depth, locator, annotate, resolveDictValue);
      if (!arm) {
        return null;
      }
      arms.push(arm);
    }
    return arms.length >= 2 ? mergeOrResolved(arms, arms[0].expr) : null;
  }
  // TYP-ENTGET: `KBEngine.entities.get(ARG)` / `KBEngine.entities[ARG]` — the whole
  // expression is the lookup (checked before the subscript peel, so the table's own
  // index never counts as an element suffix).
  const entitiesLookup = matchEntitiesLookup(ctx, node);
  if (entitiesLookup) {
    return resolveEntitiesLookup(
      ctx, entitiesLookup.arg, entitiesLookup.isSubscript, node, depth
    );
  }
  // TYP-ENTID: `EXPR.id` on create-call provenance → EntityId[T] (a miss falls through
  // to the normal chain — a TypedDict field named `id` is not an entity id).
  const idSuffix = matchEntityIdSuffix(ctx, node);
  if (idSuffix) {
    const entityType = await resolveEntityObjectProvenanceNode(
      ctx, idSuffix.base, depth + 1
    );
    if (entityType) {
      return {
        annotation: entityIdAnnotation(entityType),
        reason: 'entity.id 来自创建调用点(ENTITY_TYPE_ARG_APIS 字面量),推导为该实体 id',
        kind: 'element',
        propertyName: nodeText(ctx.source, idSuffix.base),
        defFile: '',
        defLine: searchLine,
        expr: nodeText(ctx.source, node)
      };
    }
  }
  // TYP-ENTCREATE: `KBEngine.createEntity("Type", ...)` (sync family) → the entity object
  const created = matchEntityCreate(ctx, node);
  if (created) {
    return {
      annotation: created.entityType,
      reason: 'KBEngine 创建调用点 entityType 字面量,推导为该实体类',
      kind: 'element',
      propertyName: created.entityType,
      defFile: '',
      defLine: searchLine,
      expr: nodeText(ctx.source, node)
    };
  }
  // peel trailing subscripts: `X[i][j]` is MemberExpression{base, Subscript} layers with
  // no PropertyName; a member after a subscript (`a[0].b`) carries a PropertyName and is
  // not adopted here (the sub-member face handles it).
  let current = node;
  let subscripts = 0;
  while (
    current.name === 'MemberExpression'
    && !childByName(current, 'PropertyName')
    && childrenByName(current, 'Subscript').length > 0
  ) {
    const base = expressionChildrenOf(current).find(child => child.name !== 'PropertyName') ?? null;
    if (!base) {
      return null;
    }
    subscripts += 1;
    current = base;
  }
  // TYP-DICTGET: an `EXPR.get(...)` call shape first peels the call layer to resolve the container, then takes the
  // dict value type; the combined shape `self.a.get(x)[i]` peels subscripts above and the get here,
  // composed in order with the existing subscript loop. A non-get call tail goes through resolveBase as usual.
  // TYP-DICTVIEW: `EXPR.values()/keys()/items()` peels the same way and lands on the typing view annotation
  // (ValuesView[X]/KeysView[X]/ItemsView[K,V]); a subsequent for-target / subscript then peels the element via takeElement.
  const peeled = unwrapParens(current) ?? current;
  const getCall = peelGetCall(ctx, peeled);
  const viewCall = getCall === null ? peelDictViewCall(ctx, peeled) : null;
  let baseResolved: SelfPropertyResolved | null;
  if (getCall !== null) {
    baseResolved = await resolveDictGet(ctx, getCall.container, getCall.keyLiteral, depth, locator, annotate, resolveDictValue);
  } else if (viewCall !== null) {
    baseResolved = await resolveDictView(ctx, viewCall.container, viewCall.method, depth, locator, annotate, resolveDictValue);
  } else {
    baseResolved = await resolveBase(ctx, peeled, depth, locator, annotate, resolveDictValue);
  }
  if (!baseResolved) {
    return null;
  }
  let resolved = baseResolved;
  for (let i = 0; i < subscripts; i += 1) {
    const element = takeElement(resolved, resolved.expr);
    if (!element) {
      // for non-array subscripts: not adopted (honest, no fabricated element type)
      return null;
    }
    resolved = element;
  }
  return resolved;
}

/** base expression node → annotation: `self.<path>` resolves directly; `<var>` chases up to the nearest write (depth-capped) */
async function resolveBase(
  ctx: ExprAstContext,
  rawNode: SyntaxNode,
  depth: number,
  locator: DefPropertyLocator,
  annotate: AnnotationResolver,
  resolveDictValue?: DictValueResolver
): Promise<SelfPropertyResolved | null> {
  const node = unwrapParens(rawNode) ?? rawNode;
  const searchLine = lineOfNode(ctx, node);
  const path = dottedPath(ctx, node);
  if (path === null) {
    return null; // calls / subscripts / unknown shapes are not a base name
  }
  const selfMatch = /^self\.(.+)$/.exec(path);
  if (selfMatch) {
    return resolveSelfAccess(
      { rootSymbol: selfMatch[1].split('.')[0], currentSymbol: selfMatch[1], fullPath: selfMatch[1] },
      ctx,
      searchLine,
      locator,
      annotate
    );
  }
  if (!/^[A-Za-z_]\w*$/.test(path)) {
    return null;
  }
  const write = findNearestWriteAst(ctx, searchLine, path, false);
  if (!write) {
    return null;
  }
  if (write.kind === 'for') {
    const container = await resolveExprNode(ctx, write.iterable, depth + 1, locator, annotate, resolveDictValue);
    if (!container) {
      return null;
    }
    return takeElement(container, path);
  }
  return resolveExprNode(ctx, write.rhs, depth + 1, locator, annotate, resolveDictValue);
}

/**
 * `EXPR.get(...)` call shape → the container expression node EXPR (TYP-DICTGET call-layer
 * peel). Only a trailing `.get(...)` call counts — a bare attribute (`d.get` without a
 * call) is not peeled (the method face belongs to the FIXED_DICT_DICT_METHODS chain), and
 * a call with a non-`get` method tail goes through resolveBase as usual.
 *
 * The literal key is extracted alongside the container: `.get("key")` → keyLiteral="key"
 * (the bare string literal, quotes stripped); a non-literal key (variable / expression /
 * f-string / missing) → keyLiteral=null. The literal key lets the caller resolve the
 * exact FIXED_DICT field type instead of the whole value union; a non-literal key
 * honestly falls back to the union (never guesses).
 */
function peelGetCall(
  ctx: ExprAstContext,
  node: SyntaxNode
): { container: SyntaxNode; keyLiteral: string | null } | null {
  if (node.name !== 'CallExpression') {
    return null;
  }
  const callee = expressionChildrenOf(node).find(child => child.name !== 'ArgList');
  if (!callee) {
    return null;
  }
  const split = splitMember(ctx, callee);
  if (split.prop !== 'get' || !split.base) {
    return null;
  }
  const argList = childByName(node, 'ArgList');
  if (!argList) {
    return null;
  }
  // Extract the first argument (the key); only a bare string literal yields a literal key.
  const args = argParts(argList);
  const keyLiteral = args.length > 0 ? stringLiteralText(ctx, args[0] as SyntaxNode) : null;
  return { container: split.base, keyLiteral };
}

/**
 * `EXPR.values()/keys()/items()` call shape → the container expression node EXPR + the view
 * method name (TYP-DICTVIEW call-layer peel, same honesty contract as peelGetCall). Only a
 * trailing `()` call of one of the three dict view methods counts (an argument list that is
 * not empty is not peeled — `values(1)` belongs to no view face); a bare attribute
 * (`d.values` without call) is not peeled (the method face belongs to the
 * FIXED_DICT_DICT_METHODS chain).
 */
function peelDictViewCall(
  ctx: ExprAstContext,
  node: SyntaxNode
): { container: SyntaxNode; method: 'values' | 'keys' | 'items' } | null {
  if (node.name !== 'CallExpression') {
    return null;
  }
  const callee = expressionChildrenOf(node).find(child => child.name !== 'ArgList');
  if (!callee) {
    return null;
  }
  const split = splitMember(ctx, callee);
  if (!split.prop || !split.base) {
    return null;
  }
  const method = split.prop;
  if (method !== 'values' && method !== 'keys' && method !== 'items') {
    return null;
  }
  const argList = childByName(node, 'ArgList');
  if (!argList || argParts(argList).length > 0) {
    return null; // the call must take no arguments
  }
  return { container: split.base, method };
}

/**
 * dict view call value face (TYP-DICTVIEW): `self.a.values()` → `ValuesView[V]`, `.keys()` → `KeysView[K]`,
 * `.items()` → `ItemsView[K, V]`. The container resolves first via the existing chain; the view annotation is
 * then derived from the container annotation (`Dict[K, V]` text takes K/V directly; a FIXED_DICT TypedDict
 * name / runtime dict goes through the same injection face as TYP-DICTGET). Unrecognized container → null
 * (honest, never fabricates a view type).
 */
async function resolveDictView(
  ctx: ExprAstContext,
  containerNode: SyntaxNode,
  method: 'values' | 'keys' | 'items',
  depth: number,
  locator: DefPropertyLocator,
  annotate: AnnotationResolver,
  resolveDictValue?: DictValueResolver
): Promise<SelfPropertyResolved | null> {
  const container = await resolveExprNode(
    ctx, containerNode, depth, locator, annotate, resolveDictValue
  );
  if (!container) {
    return null;
  }
  const operationAnnotation = container.runtimeTypeName && container.typeName
    ? annotate(container.typeName).annotation
    : container.annotation;
  const view = dictViewAnnotation(operationAnnotation, method, resolveDictValue);
  if (!view) {
    return null;
  }
  return {
    annotation: view,
    reason: container.reason ?? null,
    kind: 'element',
    propertyName: container.propertyName,
    defFile: container.defFile,
    defLine: container.defLine,
    expr: container.expr
  };
}

/** container annotation + view method → the typing view annotation; unrecognized → null (honest) */
function dictViewAnnotation(
  containerAnnotation: string,
  method: 'values' | 'keys' | 'items',
  resolveDictValue?: DictValueResolver
): string | null {
  const dictGeneric = /^Dict\[(.+)\]$/.exec(containerAnnotation.trim());
  if (dictGeneric) {
    const parts = splitTopLevelComma(dictGeneric[1]);
    if (parts.length !== 2) {
      return null;
    }
    const key = parts[0].trim();
    const value = parts[1].trim();
    if (method === 'keys') {
      return key.length > 0 ? `KeysView[${key}]` : null;
    }
    if (method === 'values') {
      return value.length > 0 ? `ValuesView[${value}]` : null;
    }
    return key.length > 0 && value.length > 0 ? `ItemsView[${key}, ${value}]` : null;
  }
  if (!resolveDictValue) {
    return null;
  }
  // FIXED_DICT / runtime dict: reuse the TYP-DICTGET value face for the value union; the key face is the
  // dict-literal key type (str — the engine's FIXED_DICT dict methods type keys as str, same as
  // FIXED_DICT_DICT_METHODS). A miss stays null (honest).
  const value = resolveDictValue(containerAnnotation.trim(), null);
  if (!value) {
    return null;
  }
  if (method === 'keys') {
    return 'KeysView[str]';
  }
  if (method === 'values') {
    return `ValuesView[${value}]`;
  }
  return `ItemsView[str, ${value}]`;
}

/**
 * .get(...) call value face (TYP-DICTGET; `funnel = self.funnel_list.get(id)` → funnel infers FUNNEL): the container
 * expression first resolves its annotation via the existing chain, and the container annotation yields the dict value
 * type (Dict[K, V] text takes V / a FIXED_DICT TypedDict name takes the value union via the injection face) → the
 * value-type annotation (kind stays 'element', the same-level value face; no third state just for display). When
 * `keyLiteral` is present (`.get("key")`) it is passed through to the injection face so the exact field type resolves
 * instead of the whole union. The get key may be absent (the value may be None): variable inference marks the value
 * type and the reason notes the honesty face. Container unresolvable / value type unrecognized (builtin `dict` /
 * PY_DICT declares no key/value) → null (show only what can be inferred, never guess).
 */
async function resolveDictGet(
  ctx: ExprAstContext,
  containerNode: SyntaxNode,
  keyLiteral: string | null,
  depth: number,
  locator: DefPropertyLocator,
  annotate: AnnotationResolver,
  resolveDictValue?: DictValueResolver
): Promise<SelfPropertyResolved | null> {
  if (!resolveDictValue) {
    // value-type injection missing → not adopted (honest; same contract as a missing locator injection)
    return null;
  }
  const container = await resolveExprNode(
    ctx, containerNode, depth, locator, annotate, resolveDictValue
  );
  if (!container) {
    return null;
  }
  // The class name is the display type. Resolve operations from the property's declared type.
  const operationAnnotation = container.runtimeTypeName && container.typeName
    ? annotate(container.typeName).annotation
    : container.annotation;
  // A proven runtime class (implementedBy) means the Python side sees a real dict
  // subclass: `.get()` may miss → `| None` tail (the same honesty face as the
  // Dict[K,V] structural approximation). The value itself is resolved through the
  // injection face either way (TypedDict name → value union / runtime dict member).
  const hasRuntime = Boolean(container.runtimeTypeName);
  const runtimeDict = Boolean(container.runtimeTypeName && /^Dict\[/.test(operationAnnotation));
  const value = dictValueAnnotation(operationAnnotation, keyLiteral, resolveDictValue);
  if (!value) {
    return null;
  }
  return {
    annotation: hasRuntime ? `${value} | None` : value,
    reason: value === PYTHON_TYPE_STUB_FALLBACK
      ? 'dict 值型解析为 Any,回退 Any(dict.get 键可能不存在,亦可能 None)'
      : 'dict.get 键可能不存在，返回值可能为 None',
    kind: 'element',
    ...(runtimeDict && /^[A-Za-z_]\w*$/.test(value) ? { valueTypeName: value } : {}),
    propertyName: container.propertyName,
    defFile: container.defFile,
    defLine: container.defLine,
    expr: container.expr
  };
}

/** container annotation → dict value type: `Dict[K, V]` text takes V (top-level comma split, nested parentheses
 *  not mis-split); other shapes go to the injection face (a TypedDict name → the value union, or the exact field
 *  type when `keyLiteral` is present). Unrecognized → null (honest). */
function dictValueAnnotation(
  containerAnnotation: string,
  keyLiteral: string | null,
  resolveDictValue: DictValueResolver
): string | null {
  const dictGeneric = /^Dict\[(.+)\]$/.exec(containerAnnotation.trim());
  if (dictGeneric) {
    const parts = splitTopLevelComma(dictGeneric[1]);
    if (parts.length !== 2) {
      return null;
    }
    const value = parts[1].trim();
    return value.length > 0 ? value : null;
  }
  return resolveDictValue(containerAnnotation.trim(), keyLiteral);
}

/** top-level comma split (split only where parenthesis depth is zero; no string awareness — a mis-split only under-infers) */
function splitTopLevelComma(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '[' || ch === '(' || ch === '{') {
      depth += 1;
    } else if (ch === ']' || ch === ')' || ch === '}') {
      depth -= 1;
    } else if (ch === ',' && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/**
 * TYP-ENTGET lookup result: `entities.get(ARG)` → `T | None` (the id may be gone);
 * `entities[ARG]` → `T` (subscript raises when absent). ARG must resolve through
 * the create-provenance id chain (① literal direct / ② variable relay) — a bare
 * int with no provenance is an honest null.
 */
async function resolveEntitiesLookup(
  ctx: ExprAstContext,
  argNode: SyntaxNode,
  isSubscript: boolean,
  exprNode: SyntaxNode,
  depth: number
): Promise<SelfPropertyResolved | null> {
  const searchLine = lineOfNode(ctx, exprNode);
  const idAnnotation = await resolveEntityIdProvenanceNode(ctx, searchLine, argNode, null, depth);
  if (!idAnnotation) {
    return null;
  }
  const entityType = peelEntityIdElement(idAnnotation);
  if (!entityType) {
    return null;
  }
  return {
    annotation: isSubscript ? entityType : `${entityType} | None`,
    reason: isSubscript
      ? 'KBEngine.entities[id] 按 id 取实体(缺席则 KeyError);id 来自创建调用点'
      : 'KBEngine.entities.get(id) 可能缺席(返回 None);id 来自创建调用点',
    kind: 'element',
    propertyName: 'entities',
    defFile: '',
    defLine: searchLine,
    expr: nodeText(ctx.source, exprNode)
  };
}

/**
 * Resolve an expression node to `EntityId[T]` via create-call provenance (the two
 * acceptance paths). Only assignment writes are chased (self-attr / bare name) —
 * a def property's declared `uint64` type is NOT used here (it would erase the
 * entity class); the whole point is the create-site literal. Depth-capped.
 *
 * `selfName` is the full `self.<attr>` target text when the expression is a
 * plain bare name and a self-attribute write should also be adopted
 * (`self.x = tmp.id`); the expression's own dotted path is used when absent.
 */
async function resolveEntityIdProvenanceNode(
  ctx: ExprAstContext,
  fromLine: number,
  rawNode: SyntaxNode | null,
  selfName: string | null,
  depth: number
): Promise<string | null> {
  if (depth > MAX_VAR_INDIRECTION) {
    return null;
  }
  const node = rawNode ? (unwrapParens(rawNode) ?? rawNode) : null;
  if (!node) {
    // self-attribute entry with no expression node: chase the write directly.
    // classScope=true: a self.X write in an earlier sibling method of the same
    // class is visible here (self attributes are instance state, batch 160).
    const write = selfName
      ? findNearestWriteAst(ctx, fromLine, selfName.slice('self.'.length), true, false, true)
      : null;
    if (write && write.kind === 'assignment') {
      return resolveEntityIdProvenanceNode(ctx, write.line, write.rhs, null, depth + 1);
    }
    return null;
  }
  const idSuffix = matchEntityIdSuffix(ctx, node);
  if (idSuffix) {
    const objectType = await resolveEntityObjectProvenanceNode(
      ctx, idSuffix.base, depth + 1
    );
    return objectType ? entityIdAnnotation(objectType) : null;
  }
  // a bare / self name whose write RHS is a create call's `.id`
  const write = findProvenanceWriteNode(ctx, fromLine, node, selfName);
  if (write) {
    return resolveEntityIdProvenanceNode(ctx, write.line, write.rhs, null, depth + 1);
  }
  return null;
}

/**
 * Resolve an expression node to the entity class name T (create-call provenance).
 * Shapes: the create call itself (terminal, not depth-charged), or a name whose
 * write RHS is one (optionally through more name hops, depth-capped).
 */
async function resolveEntityObjectProvenanceNode(
  ctx: ExprAstContext,
  rawNode: SyntaxNode,
  depth: number
): Promise<string | null> {
  const node = unwrapParens(rawNode) ?? rawNode;
  const created = matchEntityCreate(ctx, node);
  if (created) {
    return created.entityType;
  }
  if (depth > MAX_VAR_INDIRECTION) {
    return null;
  }
  const path = dottedPath(ctx, node);
  if (path === null) {
    return null;
  }
  const searchLine = lineOfNode(ctx, node);
  const write = findProvenanceWriteNode(ctx, searchLine, node, null);
  if (write) {
    return resolveEntityObjectProvenanceNode(ctx, write.rhs, depth + 1);
  }
  return null;
}

/**
 * Assignment write for a provenance name: `name = RHS` (bare) or `self.name = RHS`.
 * Deliberately narrower than findNearestWrite (no for-target) — entity create
 * results are assigned, not iterated. Node-based: the target must be a plain
 * name or a `self.<attr>` dotted path (AST shapes only).
 */
function findProvenanceWriteNode(
  ctx: ExprAstContext,
  fromLine: number,
  rawNode: SyntaxNode,
  selfName: string | null
): { line: number; rhs: SyntaxNode } | null {
  const node = unwrapParens(rawNode) ?? rawNode;
  const path = selfName ?? dottedPath(ctx, node);
  if (path === null) {
    return null;
  }
  const isSelf = path.startsWith('self.');
  const matchSelf = isSelf || Boolean(selfName);
  const name = isSelf ? path.slice('self.'.length) : path;
  if (isSelf && name.length === 0) {
    return null;
  }
  // classScope only for the self.<attr> shape: sibling-method writes of the same
  // class become visible (batch 160); bare-name writes keep strict LEGB.
  const write = findNearestWriteAst(ctx, fromLine, name, matchSelf, false, isSelf);
  return write && write.kind === 'assignment' ? { line: write.line, rhs: write.rhs } : null;
}

/**
 * container annotation → iteration element annotation. Containers:
 * - `FixedArray[X]` / `list[X]` → X (ARRAY <of> face)
 * - `ValuesView[X]` / `KeysView[X]` → X (dict view face; `for v in d.values()` / `for k in d.keys()`)
 * - `ItemsView[K, V]` → `tuple[K, V]` (the `for k, v in d.items()` pair; a single target takes the pair whole)
 * Non-container → null (not adopted, honest).
 */
function takeElement(
  container: SelfPropertyResolved,
  target: string
): SelfPropertyResolved | null {
  const arrayMatch = /^(?:FixedArray|list)\[(.+)\]$/.exec(container.annotation);
  if (arrayMatch) {
    const element = arrayMatch[1].trim();
    const emptyOf = element === PYTHON_TYPE_STUB_FALLBACK;
    return {
      annotation: emptyOf ? PYTHON_TYPE_STUB_FALLBACK : element,
      reason: emptyOf
        ? 'ARRAY 缺 <of> 元素声明,元素型回退 Any'
        : (container.reason ?? null),
      kind: 'element',
      propertyName: container.propertyName,
      defFile: container.defFile,
      defLine: container.defLine,
      expr: target
    };
  }
  // dict view face (TYP-DICTGET family): ValuesView[X]/KeysView[X] iterate to X; ItemsView[K,V] iterates to tuple[K,V]
  const simpleView = /^(?:ValuesView|KeysView)\[(.+)\]$/.exec(container.annotation);
  if (simpleView) {
    const element = simpleView[1].trim();
    return {
      annotation: element.length > 0 ? element : PYTHON_TYPE_STUB_FALLBACK,
      reason: container.reason ?? null,
      kind: 'element',
      propertyName: container.propertyName,
      defFile: container.defFile,
      defLine: container.defLine,
      expr: target
    };
  }
  const itemsView = /^ItemsView\[(.+)\]$/.exec(container.annotation);
  if (itemsView) {
    const parts = splitTopLevelComma(itemsView[1]);
    if (parts.length !== 2) {
      return null;
    }
    const key = parts[0].trim();
    const value = parts[1].trim();
    return {
      annotation: `tuple[${key}, ${value}]`,
      reason: container.reason ?? null,
      kind: 'element',
      propertyName: container.propertyName,
      defFile: container.defFile,
      defLine: container.defLine,
      expr: target
    };
  }
  return null;
}
