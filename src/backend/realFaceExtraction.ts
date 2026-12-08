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

/** The runtime dict value shape proven by createFromDict's wire-list loop. */
export interface DictSubclassValueBinding {
  /** Wire FixedDict field iterated from dictData["..."] (e.g. values). */
  wireField: string;
  /** Element key read from each wire record (e.g. uuid). */
  keyField: string;
  /** Element object stored as the dict value (must be the loop's record variable). */
  valueIsLoopRecord: true;
  /** Exact picker class returned by createObjFromDict. */
  pickerClass: string;
  /** Dict subclass returned by createObjFromDict and implementing createFromDict. */
  runtimeClass: string;
  evidence: string;
}

export type RuntimeClassShape = 'dict' | 'list' | 'object';

export interface UserTypeSerializationLensSpec {
  method: string;
  line: number;
  ownerClass: string;
  title: string;
}

/**
 * The in-memory class actually produced by an implementedBy object.
 *
 * `types.xml` declares the wire type; `implementedBy` points at a picker, and
 * `createObjFromDict` returns a different Python class. Navigation needs the
 * concrete runtime class so a value typed as the wire type can resolve its
 * methods (`asDict`, etc.) in the user_type implementation.
 */
export interface RuntimeClassBinding {
  /** Picker class that owns createObjFromDict (possibly reached through a module-level instance). */
  pickerClass: string;
  /** Runtime class returned by createObjFromDict. */
  runtimeClass: string;
  /** 0-based line of the runtime class declaration. */
  runtimeClassLine: number;
  /** Runtime container shape, derived from the class bases. */
  shape: RuntimeClassShape;
  /** Source evidence for the returned class. */
  evidence: string;
}

/** Resolve the runtime class behind an implementedBy value (assignment instance or class/function object). */
export function extractRuntimeClassBinding(
  implSource: string,
  implementedBy: string
): RuntimeClassBinding | null {
  const symbol = implementedBy.trim().split('.').at(-1);
  if (!symbol) { return null; }
  const ast = parsePythonAst(implSource);
  const symbolClasses = collectClasses(ast).filter(cls => cls.name === symbol);
  let pickerClass = symbol;
  if (symbolClasses.length !== 1) {
    const assignments = descendantsNamed(ast.root, 'AssignStatement').filter(assign => {
      const target = childNamed(assign, 'VariableName');
      if (!target || nodeText(ast.source, target) !== symbol) { return false; }
      let parent = assign.parent;
      while (parent && parent.name !== 'ClassDefinition' && parent.name !== 'Script') {
        parent = parent.parent;
      }
      return parent?.name === 'Script' || parent === ast.root;
    });
    if (assignments.length !== 1) { return null; }
    const pickerCall = childNamed(assignments[0]!, 'CallExpression');
    const pickerNameNode = pickerCall && childNamed(pickerCall, 'VariableName');
    if (!pickerNameNode) { return null; }
    pickerClass = nodeText(ast.source, pickerNameNode);
  }
  const pickerReturn = extractCreateObjFromDictReturn(implSource, pickerClass);
  if (!pickerReturn.className || pickerReturn.form === 'unknown') { return null; }
  const runtimeClassInfo = collectClasses(ast).find(cls => cls.name === pickerReturn.className);
  if (!runtimeClassInfo) { return null; }
  const isSameType = extractIsSameTypeTarget(implSource, pickerClass);
  if (isSameType.className && isSameType.className !== pickerReturn.className) { return null; }
  const shape = runtimeClassShape(ast.source, runtimeClassInfo.node);
  return {
    pickerClass,
    runtimeClass: pickerReturn.className,
    runtimeClassLine: runtimeClassInfo.startLine,
    shape,
    evidence: pickerReturn.evidence
  };
}

function runtimeClassShape(source: string, classNode: SyntaxNode): RuntimeClassShape {
  const bases = childNamed(classNode, 'ArgList');
  const baseNames = bases ? childrenNamed(bases, 'VariableName').map(node => nodeText(source, node)) : [];
  return baseNames.includes('dict') ? 'dict' : baseNames.includes('list') ? 'list' : 'object';
}

/** Build explanatory method lenses from an implementedBy picker and its runtime class. */
export function extractUserTypeSerializationLensSpecs(
  source: string,
  wireTypeName: string,
  implementedBy: string
): UserTypeSerializationLensSpec[] {
  const binding = extractRuntimeClassBinding(source, implementedBy);
  if (!binding) { return []; }
  const ast = parsePythonAst(source);
  const { pickerClass, runtimeClass, shape } = binding;
  const memoryLabel = `${runtimeClass} (${shape})`;
  const specs: UserTypeSerializationLensSpec[] = [];
  const addMethods = (owner: AstClass, methods: readonly string[], titleFor: (method: string) => string): void => {
    for (const method of collectMethods(ast, owner)) {
      if (!methods.includes(method.name)) { continue; }
      specs.push({ method: method.name, line: method.startLine, ownerClass: owner.name, title: titleFor(method.name) });
    }
  };
  const picker = collectClasses(ast).find(cls => cls.name === pickerClass);
  if (!picker) { return []; }
  addMethods(picker, ['createObjFromDict', 'getDictFromObj', 'isSameType'], method => {
    if (method === 'createObjFromDict') { return `wire ${wireTypeName} → memory ${memoryLabel}`; }
    if (method === 'getDictFromObj') { return `memory ${memoryLabel} → wire ${wireTypeName}`; }
    return `类型判定 · isinstance(obj, ${runtimeClass})`;
  });
  const runtime = collectClasses(ast).find(cls => cls.name === runtimeClass);
  if (runtime) {
    addMethods(runtime, ['createFromDict', 'asDict'], method => method === 'createFromDict'
      ? `反序列化 · wire ${wireTypeName} → ${memoryLabel}`
      : `序列化 · ${memoryLabel} → wire ${wireTypeName}`);
  }
  return specs;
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
export function extractCreateObjFromDictReturn(implSource: string, ownerClassName?: string): CreateObjFromDictReturn {
  const ast = parsePythonAst(implSource);
  const method = findMethod(ast, 'createObjFromDict', ownerClassName);
  if (!method) {
    return { className: null, form: 'unknown', evidence: '' };
  }
  return resolveReturnClass(ast.source, method);
}

function findMethod(ast: ReturnType<typeof parsePythonAst>, name: string, ownerClassName?: string): AstFunction | null {
  for (const cls of collectClasses(ast)) {
    if (ownerClassName && cls.name !== ownerClassName) {
      continue;
    }
    for (const m of collectMethods(ast, cls)) {
      if (m.name === name) {
        return m;
      }
    }
  }
  // Module-level function named `createObjFromDict` (function-object form).
  if (ownerClassName) {
    return null;
  }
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
      // Chained constructor form: `return TItemInfoList().createFromDict(data)`.
      // Resolve only when the receiver itself is a direct, zero-arg class call.
      const member = childNamed(call, 'MemberExpression');
      const receiverCall = member && childNamed(member, 'CallExpression');
      const receiverClass = receiverCall && childNamed(receiverCall, 'VariableName');
      const receiverArgs = receiverCall && childNamed(receiverCall, 'ArgList');
      if (receiverClass && receiverArgs && childrenNamed(receiverArgs, 'VariableName').length === 0) {
        return {
          className: nodeText(source, receiverClass),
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

function classHasBase(source: string, classNode: SyntaxNode, expected: string): boolean {
  const argList = childNamed(classNode, 'ArgList');
  if (!argList) { return false; }
  return childrenNamed(argList, 'VariableName').some(node => nodeText(source, node) === expected);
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
export function extractRuntimeDictValueBinding(
  implSource: string,
  implementedBy: string
): DictSubclassValueBinding | null {
  const symbol = implementedBy.trim().split('.').at(-1);
  if (!symbol) { return null; }
  const ast = parsePythonAst(implSource);
  const objectAssignments = descendantsNamed(ast.root, 'AssignStatement').filter(assign => {
    const target = childNamed(assign, 'VariableName');
    if (!target || nodeText(ast.source, target) !== symbol) { return false; }
    let parent = assign.parent;
    while (parent && parent.name !== 'ClassDefinition' && parent.name !== 'Script') {
      parent = parent.parent;
    }
    return parent?.name === 'Script' || parent === ast.root;
  });
  if (objectAssignments.length !== 1) { return null; }
  const objectAssignment = objectAssignments[0];
  if (!objectAssignment) { return null; }
  const pickerCall = childNamed(objectAssignment, 'CallExpression');
  const pickerName = pickerCall && childNamed(pickerCall, 'VariableName');
  if (!pickerName) { return null; }
  const pickerClass = nodeText(ast.source, pickerName);
  const pickerClassCount = collectClasses(ast).filter(cls => cls.name === pickerClass).length;
  if (pickerClassCount !== 1) { return null; }
  const pickerReturn = extractCreateObjFromDictReturn(implSource, pickerClass);
  const realClass = pickerReturn.className;
  if (!realClass || pickerReturn.form === 'unknown') { return null; }
  const isSameType = extractIsSameTypeTarget(implSource, pickerClass);
  if (isSameType.className !== realClass) { return null; }
  const runtimeClassInfo = collectClasses(ast).find(cls => cls.name === realClass);
  if (!runtimeClassInfo || !classHasBase(ast.source, runtimeClassInfo.node, 'dict')) { return null; }
  const method = findMethod(ast, 'createFromDict', realClass);
  if (!method) { return null; }
  const params = childNamed(method.node, 'ParamList') ?? childNamed(method.node, 'ArgList');
  const parameterNames = params ? descendantsNamed(params, 'VariableName').map(node => nodeText(ast.source, node)) : [];
  const dictParam = parameterNames.find(name => name !== 'self' && name !== 'cls');
  if (!dictParam) { return null; }
  for (const loop of descendantsNamed(method.body, 'ForStatement')) {
    const loopVarNode = childNamed(loop, 'VariableName');
    const iterable = childNamed(loop, 'MemberExpression');
    const iterableBase = iterable && childNamed(iterable, 'VariableName');
    const iterableKey = iterable && childNamed(iterable, 'Subscript');
    const wireFieldNode = iterableKey && descendantsNamed(iterableKey, 'String')[0];
    if (!loopVarNode || !iterable || !iterableBase || !wireFieldNode
        || nodeText(ast.source, iterableBase) !== dictParam) { continue; }
    const wireField = nodeText(ast.source, wireFieldNode).slice(1, -1);
    const loopVar = nodeText(ast.source, loopVarNode);
    for (const assign of descendantsNamed(childNamed(loop, 'Body') ?? loop, 'AssignStatement')) {
      const target = childNamed(assign, 'MemberExpression');
      const targetBase = target && childNamed(target, 'VariableName');
      const targetSubscript = target && childNamed(target, 'Subscript');
      const keyExpr = targetSubscript && childNamed(targetSubscript, 'MemberExpression');
      const keyBase = keyExpr && childNamed(keyExpr, 'VariableName');
      const keySubscript = keyExpr && childNamed(keyExpr, 'Subscript');
      const keyName = keySubscript && descendantsNamed(keySubscript, 'String')[0];
      const value = childNamed(assign, 'VariableName');
      if (targetBase && targetSubscript && keyBase && keyName && value
          && nodeText(ast.source, targetBase) === 'self'
          && nodeText(ast.source, keyBase) === loopVar
          && nodeText(ast.source, value) === loopVar) {
        return {
          wireField,
          keyField: nodeText(ast.source, keyName).slice(1, -1),
          valueIsLoopRecord: true,
          pickerClass,
          runtimeClass: realClass,
          evidence: nodeText(ast.source, assign)
        };
      }
    }
  }
  return null;
}

export function extractIsSameTypeTarget(implSource: string, ownerClassName?: string): IsSameTypeTarget {
  const ast = parsePythonAst(implSource);
  const method = findMethod(ast, 'isSameType', ownerClassName);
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
