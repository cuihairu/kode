/**
 * Real-face extraction (FDREAL-02/03/04): the "real type" surface of a
 * KBEngine user_type implementation, extracted from the implementation file's
 * Python AST (NOT regex).
 *
 * The engine contract (datatype.cpp setImplModule L2383-2397) needs three
 * methods on the implementedBy object; this module answers the typing-index
 * questions those methods imply:
 *
 *  - FDREAL-02: which class does `createObjFromDict` actually return? (the real
 *    type the engine holds in memory — not the types.xml alias name)
 *  - FDREAL-03: what are that class's real fields, assigned in `__init__` as
 *    `self.<field> = ...`? (the real-face members an IDE must complete)
 *  - FDREAL-04: which class does `isSameType` accept via `isinstance(obj, X)`?
 *    (the contract guard that cross-checks the FDREAL-02 result)
 *
 * Pure logic, no vscode imports. Uses pythonAst.ts (Lezer-backed real AST).
 *
 * The two real forms of `createObjFromDict` return are both handled:
 *   1. direct:    `return SomeClass(...)`            -> SomeClass
 *   2. indirection: `inst = SomeClass(...)` ... `return inst` -> SomeClass
 *      (both demo implementations — POSITION_DATA / SKILL_SLOT_DATA — use this
 *      form; a regex pass cannot resolve it, an AST pass can).
 */

import type { SyntaxNode } from '@lezer/common';
import {
  parsePythonAst,
  collectClasses,
  collectMethods,
  descendantsNamed,
  childrenNamed,
  childNamed,
  nodeText,
  type AstClass,
  type AstFunction
} from './pythonAst';

/** A single real-face field: `self.<name> = ...`, with the raw RHS text. */
export interface RealFaceField {
  name: string;
  /** Raw source of the assigned value (verbatim, for downstream type derivation). */
  rhs: string;
  /** 0-based line of the assignment. */
  line: number;
}

/** Result of createObjFromDict return-type extraction. */
export interface CreateObjFromDictReturn {
  /** The class name actually returned (real type), or null if not statically resolvable. */
  className: string | null;
  /** How it was resolved: direct `return X()`, indirection `v = X()`, or unknown. */
  form: 'direct' | 'indirect' | 'unknown';
  /** Evidence (the matched expression text) for honest hover/verification. */
  evidence: string;
}

/** Result of isSameType extraction. */
export interface IsSameTypeTarget {
  /** The class name in `isinstance(obj, X)`, or null. */
  className: string | null;
  form: 'isinstance' | 'unknown';
  evidence: string;
}

/**
 * Extract the real class returned by `createObjFromDict`.
 *
 * Walk the method body's ReturnStatement; for `return <expr>`:
 *  - `<expr>` is a CallExpression whose callee is a bare Name -> direct form, class = name.
 *  - `<expr>` is a bare Name -> look back for `name = CallExpression(bare Name)` in the
 *    same method body (indirection form); class = that call's callee name.
 *  - otherwise -> unknown (kept honest, never guessed).
 */
export function extractCreateObjFromDictReturn(implSource: string): CreateObjFromDictReturn {
  const ast = parsePythonAst(implSource);
  const method = findMethod(ast, 'createObjFromDict');
  if (!method) {
    return { className: null, form: 'unknown', evidence: '' };
  }
  return resolveReturnClass(ast.source, method);
}

function findMethod(ast: ReturnType<typeof parsePythonAst>, name: string): AstFunction | null {
  for (const cls of collectClasses(ast)) {
    for (const m of collectMethods(ast, cls)) {
      if (m.name === name) {
        return m;
      }
    }
  }
  // Module-level function named `createObjFromDict` (function-object form).
  for (const fn of descendantsNamed(ast.root, 'FunctionDefinition')) {
    const nameNode = childNamed(fn, 'VariableName');
    const body = childNamed(fn, 'Body');
    if (nameNode && body && nodeText(ast.source, nameNode) === name) {
      return { name, node: fn, body, startLine: 0 };
    }
  }
  return null;
}

function resolveReturnClass(source: string, method: AstFunction): CreateObjFromDictReturn {
  // Collect `name = Call(...)` assignments in the method body, keyed by target name.
  const assignments = new Map<string, { callee: string; evidence: string }>();
  for (const assign of descendantsNamed(method.body, 'AssignStatement')) {
    const lhs = childNamed(assign, 'VariableName');
    const call = childNamed(assign, 'CallExpression');
    if (lhs && call) {
      const callee = childNamed(call, 'VariableName');
      if (callee) {
        assignments.set(nodeText(source, lhs), {
          callee: nodeText(source, callee),
          evidence: nodeText(source, call)
        });
      }
    }
  }

  for (const ret of descendantsNamed(method.body, 'ReturnStatement')) {
    const call = childNamed(ret, 'CallExpression');
    if (call) {
      const callee = childNamed(call, 'VariableName');
      if (callee) {
        return {
          className: nodeText(source, callee),
          form: 'direct',
          evidence: nodeText(source, call)
        };
      }
    }
    const name = childNamed(ret, 'VariableName');
    if (name) {
      const target = nodeText(source, name);
      const hit = assignments.get(target);
      if (hit) {
        return { className: hit.callee, form: 'indirect', evidence: hit.evidence };
      }
    }
    // Anything else (return expr, return self.foo(), ...) is honestly unknown.
    return { className: null, form: 'unknown', evidence: nodeText(source, ret) };
  }
  return { className: null, form: 'unknown', evidence: '' };
}

/**
 * Scan the `__init__` (and any `self.<field> = ...` assignments) of the real
 * class to list its real-face fields. Only bare `self.<name> = ...` member
 * assignments count; `self.<name>.x = ...` (nested) and other attribute writes
 * are not treated as a field of this class's own face.
 */
export function extractRealFaceFields(implSource: string, className: string): RealFaceField[] {
  const ast = parsePythonAst(implSource);
  const cls = findClass(ast, className);
  if (!cls) {
    return [];
  }

  // __init__ is the canonical field source; also accept module/other-method
  // self-assignments as a superset, but __init__ is the authority.
  const fields: RealFaceField[] = [];
  const seen = new Set<string>();

  const init = collectMethods(ast, cls).find(m => m.name === '__init__');
  const scanBody = (body: SyntaxNode): void => {
    for (const assign of descendantsNamed(body, 'AssignStatement')) {
      const member = childNamed(assign, 'MemberExpression');
      if (!member) {
        continue;
      }
      const base = childNamed(member, 'VariableName');
      if (!base || nodeText(ast.source, base) !== 'self') {
        continue;
      }
      const prop = childNamed(member, 'PropertyName');
      if (!prop) {
        continue;
      }
      const fieldName = nodeText(ast.source, prop);
      if (seen.has(fieldName)) {
        continue;
      }
      seen.add(fieldName);
      const call = childNamed(assign, 'CallExpression');
      const rhsNode =
        call ??
        childNamed(assign, 'DictionaryExpression') ??
        childNamed(assign, 'ArrayExpression') ??
        childNamed(assign, 'Number') ??
        childNamed(assign, 'String') ??
        null;
      const rhs = rhsNode ? nodeText(ast.source, rhsNode) : nodeText(ast.source, assign);
      fields.push({
        name: fieldName,
        rhs,
        line: lineOf(ast.source, assign.from)
      });
    }
  };

  if (init) {
    scanBody(init.body);
  }
  // Also scan all other methods for self-assignments done post-construction
  // (e.g. createObjFromDict itself assigns inst._slots before returning).
  for (const m of collectMethods(ast, cls)) {
    scanBody(m.body);
  }

  return fields;
}

function findClass(ast: ReturnType<typeof parsePythonAst>, name: string): AstClass | null {
  return collectClasses(ast).find(c => c.name === name) ?? null;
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

/**
 * Extract the class accepted by `isSameType`, i.e. the `X` in `isinstance(obj, X)`.
 * This is the contract guard the engine runs after createObjFromDict; it must
 * agree with the FDREAL-02 result (cross-check anchor).
 */
export function extractIsSameTypeTarget(implSource: string): IsSameTypeTarget {
  const ast = parsePythonAst(implSource);
  const method = findMethod(ast, 'isSameType');
  if (!method) {
    return { className: null, form: 'unknown', evidence: '' };
  }
  for (const call of descendantsNamed(method.body, 'CallExpression')) {
    const callee = childNamed(call, 'VariableName');
    if (!callee || nodeText(ast.source, callee) !== 'isinstance') {
      continue;
    }
    const args = childNamed(call, 'ArgList');
    if (!args) {
      continue;
    }
    // isinstance(obj, X): the last argument is the type target.
    const names = childrenNamed(args, 'VariableName');
    const last = names[names.length - 1];
    if (last) {
      return {
        className: nodeText(ast.source, last),
        form: 'isinstance',
        evidence: nodeText(ast.source, call)
      };
    }
  }
  return { className: null, form: 'unknown', evidence: '' };
}
