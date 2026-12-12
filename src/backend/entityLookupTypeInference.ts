/**
 * TYP-ENTGET (task #74 P0-4 L1, 2026-12-11): `KBEngine.entities.get(id)` return-type
 * inference from entity-creation provenance.
 *
 * Background: `KBEngine.createEntity("Monster", ...)` (and the synchronous
 * createEntityLocally twin) returns the entity object; `.id` on it is that entity's
 * id. A later `KBEngine.entities.get(<that id>)` is therefore a Monster — but the
 * expression chain only saw an opaque int. This module recognizes the provenance
 * in two hops (the user's acceptance):
 *
 *   ① literal direct: `KBEngine.createEntity("Monster", ...).id`
 *      → EntityId[Monster] → entities.get(...) → `Monster | None`;
 *   ② variable relay: `tmp = KBEngine.createEntity("Monster", ...); self.x = tmp.id`
 *      (the same chain through bare-name / self-attribute assignment writes).
 *
 * Annotation faces (same container notation as ValuesView[X]):
 * - entity object of type T → `T` (the entity class name from the entityType literal);
 * - entity id of type T    → `EntityId[T]`.
 *
 * Honesty contract (same as TYP-DICTGET): only the synchronous create family
 * (`createEntity` / `createEntityLocally`) is typed — the callback APIs return None
 * and the entity arrives as a callback parameter (out of L1 scope). A non-literal
 * entityType, a missing assignment, or an id with no create provenance → null
 * (never a fabricated entity class).
 *
 * AST substrate (user order 2026-12-11): the matchers below read @lezer/python
 * nodes (dotted paths / call argument groups) instead of regex-matching the
 * expression text; a shape the tree does not express stays an honest null.
 */
import { ENTITY_TYPE_ARG_APIS } from './entityCreateCallSites';
import { nodeText } from './pythonAst';
import {
  argParts,
  childByName,
  childrenByName,
  dottedPath,
  expressionChildrenOf,
  stringLiteralText,
  unwrapParens,
  type ExprAstContext
} from './typeExpressionAst';
import type { SyntaxNode } from '@lezer/common';

/** APIs whose return value is the entity object itself (kbeModuleIndex returns face) */
const SYNC_CREATE_APIS: ReadonlySet<string> = new Set([
  'createEntity',
  'createEntityLocally'
]);

/** identifier-shaped entityType literal (never a f-string / expression) */
const IDENTIFIER = /^[A-Za-z_]\w*$/;

/** the callee expression of a CallExpression (the child that is not its ArgList) */
function calleeOf(node: SyntaxNode): SyntaxNode | null {
  if (node.name !== 'CallExpression') {
    return null;
  }
  return expressionChildrenOf(node).find(child => child.name !== 'ArgList') ?? null;
}

/** `KBEngine.<createApi>(<entityType literal>...)` → the type name (sync family only) */
export function matchEntityCreate(
  ctx: ExprAstContext,
  rawNode: SyntaxNode
): { entityType: string; api: string } | null {
  const node = unwrapParens(rawNode) ?? rawNode;
  const callee = calleeOf(node);
  if (!callee) {
    return null;
  }
  const path = dottedPath(ctx, callee);
  if (!path) {
    return null;
  }
  const segments = path.split('.');
  if (segments.length !== 2 || segments[0] !== 'KBEngine') {
    return null;
  }
  const api = segments[1] as string;
  if (!SYNC_CREATE_APIS.has(api)) {
    return null;
  }
  const argList = childByName(node, 'ArgList');
  if (!argList) {
    return null;
  }
  const args = argParts(argList);
  if (args.length === 0) {
    return null; // non-literal / missing entityType: never guessed
  }
  const entityType = stringLiteralText(ctx, args[0] as SyntaxNode);
  if (entityType === null || !IDENTIFIER.test(entityType)) {
    return null; // non-literal / missing entityType: never guessed
  }
  return { entityType, api };
}

/**
 * `EXPR.id` suffix → the base expression node (entity-id face). Only a trailing
 * `.id` segment counts — a trailing subscript (`x.id[0]`) or a call (`x.id()`)
 * is not peeled; `self.id` as a bare two-segment path is still peeled (an entity
 * script's own id) but the caller only accepts the result when the base resolves
 * to an entity object from create provenance.
 */
export function matchEntityIdSuffix(
  ctx: ExprAstContext,
  rawNode: SyntaxNode
): { base: SyntaxNode } | null {
  const node = unwrapParens(rawNode) ?? rawNode;
  if (node.name !== 'MemberExpression') {
    return null;
  }
  const prop = childByName(node, 'PropertyName');
  if (!prop || nodeText(ctx.source, prop) !== 'id') {
    return null;
  }
  if (childrenByName(node, 'Subscript').length > 0) {
    return null; // `x.id[0]`: the subscript breaks the trailing-`.id` shape
  }
  const base = expressionChildrenOf(node).find(child => child.name !== 'PropertyName') ?? null;
  return base ? { base } : null;
}

/**
 * `KBEngine.entities.get(ARG)` / `KBEngine.entities[ARG]` → the id argument node.
 * The `.get` call takes exactly one argument; the subscript form is the same table
 * with exactly one index expression. Anything else (`.values()`, `entities` alone,
 * other KBEngine tables, a member after the lookup) → null.
 */
export function matchEntitiesLookup(
  ctx: ExprAstContext,
  rawNode: SyntaxNode
): { arg: SyntaxNode; isSubscript: boolean } | null {
  const node = unwrapParens(rawNode) ?? rawNode;
  if (node.name === 'CallExpression') {
    const callee = calleeOf(node);
    const argList = childByName(node, 'ArgList');
    if (!callee || !argList) {
      return null;
    }
    if (dottedPath(ctx, callee) !== 'KBEngine.entities.get') {
      return null;
    }
    const args = argParts(argList);
    if (args.length !== 1) {
      return null; // exactly one top-level argument
    }
    return { arg: args[0] as SyntaxNode, isSubscript: false };
  }
  if (node.name === 'MemberExpression') {
    if (childByName(node, 'PropertyName')) {
      return null; // a member after the table is the sub-member face
    }
    const subs = childrenByName(node, 'Subscript');
    if (subs.length !== 1) {
      return null;
    }
    const base = expressionChildrenOf(node).find(child => child.name !== 'PropertyName') ?? null;
    if (!base || dottedPath(ctx, base) !== 'KBEngine.entities') {
      return null;
    }
    const inner = expressionChildrenOf(subs[0] as SyntaxNode);
    if (inner.length !== 1) {
      return null; // empty or multi-index subscript is not the lookup face
    }
    return { arg: inner[0] as SyntaxNode, isSubscript: true };
  }
  return null;
}

/** wrap an entity type name as the entity-id annotation (EntityId[T]) */
export function entityIdAnnotation(entityType: string): string {
  return `EntityId[${entityType}]`;
}

/** `EntityId[T]` → T; anything else → null */
export function peelEntityIdElement(annotation: string): string | null {
  const match = /^EntityId\[(.+)\]$/.exec(annotation.trim());
  if (!match) {
    return null;
  }
  const inner = match[1].trim();
  return inner.length > 0 ? inner : null;
}

/** export for the shared create-family pattern (tests + entityCreateCallSites parity) */
export { ENTITY_TYPE_ARG_APIS, SYNC_CREATE_APIS };
