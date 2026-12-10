import type { EntityMapping } from '../entityMapping';
import { l10nText } from '../nlsRuntime';
import { pythonCodeLines, pythonStatements } from './pythonParser';

/**
 * RPC method return-value lint (KBE-PY-032, user order 2026-12-10): KBE remote
 * method calls are one-way. The engine dispatches an incoming RPC by calling the
 * script method and then drops the Python result on the floor:
 *
 * - baseapp side: kbe/src/server/baseapp/entity.cpp:990/997 —
 *   `pMethodDescription->call(pyFunc, NULL)` / `pMethodDescription->call(pyFunc,
 *   pyargs)` with no result taken (MethodDescription::call returns PyObject*,
 *   entitydef/method.cpp:236-241, which is discarded here).
 * - cellapp side: kbe/src/server/cellapp/entity.cpp:1034/1041 — same shape.
 * - client side: kbe/src/lib/client_lib/entity.cpp:233/240 — same shape.
 *
 * So a non-None `return` inside a method declared in the .def exposed-method
 * sections (BaseMethods/CellMethods/ClientMethods) never reaches the caller: the
 * value is computed and thrown away. Severity:
 *
 * - Warning for a value return: silently wasted work / a misunderstanding of
 *   the RPC contract. The intended pattern is a follow-up reply RPC.
 * - Error (severe) when the returned expression is provably an ENTITY: the
 *   discarded entity reference is never destroyed, so its C++ memory is held
 *   for the lifetime of the process (engine forks without entity_garbages;
 *   a modified fork may collect it — still warn, per the user order).
 *
 * Honest boundaries (unknown is never reported):
 * - a method not declared in the mapping, or declared only in non-exposed
 *   blocks, is not a remote RPC entry — local/private calls may consume its
 *   return value;
 * - a def that never appears in the mapping's method table (the .def has no
 *   `<Exposed>` block declaring it) is not a remote-callable method at all;
 * - nested defs are analyzed on their own (their returns belong to local
 *   callbacks); only returns lexically inside each def body count;
 * - `return None` / bare `return` is the correct one-way shape — never reported;
 * - the entity face is provable-only: createEntity* results (same family as
 *   entityCreateCallSites), `KBEngine.entities[...]`/`.get(...)` queries,
 *   local variables proven to hold one of those, self attributes written with
 *   one of those anywhere in the class body, and instantiation of entity script
 *   classes. Anything else (annotations, unknown names, plain calls) stays
 *   unknown even for entity-sounding names like `target`.
 */

/** Stable diagnostic code (B-7 discipline) */
export const RPC_RETURN_VALUE_DIAGNOSTIC_CODE = 'kbengine.rpcReturnValue';

/** Switch default (same family as rpcArgCount/rpcArgType: on by default) */
export const RPC_RETURN_VALUE_DIAGNOSTICS_ENABLED_DEFAULT = true;

export interface RpcReturnValueFinding {
  /** Line (0-based, the line of the `return` keyword) */
  line: number;
  /** Column (0-based, at the `return` keyword) */
  character: number;
  /** Keyword token length (raw-text bytes, the same coordinate system as character) */
  length: number;
  methodName: string;
  /** Warning = value return discarded; Error = provable entity return (memory-leak face) */
  severity: 'Warning' | 'Error';
  message: string;
}

/** createEntity* family (same list as entityCreateCallSites.ts) */
const CREATE_ENTITY_APIS = new Set([
  'createEntity',
  'createEntityLocally',
  'createEntityAnywhere',
  'createEntityRemotely',
  'createEntityFromDBID',
  'createEntityAnywhereFromDBID',
  'createEntityRemotelyFromDBID'
]);

const DEF_HEADER = /^(\s*)(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/;
const CLASS_HEADER = /^(\s*)class\s+([A-Za-z_]\w*)\s*(?:\((.*)\))?\s*:/;
const RETURN_KEYWORD = /\breturn\b/;

/** The .def sections an exposed remote method can live in */
const RPC_SECTIONS = new Set(['BaseMethods', 'CellMethods', 'ClientMethods']);

interface Statement {
  /** Masked statement text (comments/strings blanked, offsets preserved) */
  text: string;
  line: number;
  endLine: number;
  indent: number;
}

interface Frame {
  name: string;
  indent: number;
  /** Class frame name when this is a method frame */
  className?: string;
  /** First parameter name (`self` or a callerEntityID-style alias) */
  selfAlias: string;
  /** Local name -> first write expression (findNearestWrite innermost scope) */
  writes: Map<string, string>;
  /** `self.<attr>` writes inside this frame (raw RHS text) */
  selfWrites: Map<string, string>;
  /** Return statements lexically inside this frame (nested defs own theirs) */
  returns: Array<{ line: number; character: number; expr: string | null }>;
}

interface ClassFrame {
  name: string;
  indent: number;
}

interface ScanResult {
  /** Every class name defined in the file */
  classNames: Set<string>;
  /** Method frames (def frames with a className) keyed by `Class.method` */
  methods: Map<string, Frame>;
  /** `self.<attr> = <rhs>` writes per class (union of all method frames) */
  classSelfWrites: Map<string, Array<{ attr: string; rhs: string }>>;
  /** Top-level (module scope) writes */
  moduleWrites: Map<string, string>;
}

function paramsSelfAlias(headerText: string): string {
  const open = headerText.indexOf('(');
  const close = headerText.lastIndexOf(')');
  if (open < 0 || close <= open) {
    return 'self';
  }
  const first = headerText.slice(open + 1, close).split(',')[0].trim().split('=')[0].trim();
  return /^[A-Za-z_]\w*$/.test(first) ? first : 'self';
}

/** Assignment target parse: returns { target, rhs } for `name = …` / `self.x = …` / `a.b.x = …` */
function parseAssignment(text: string): { target: string[]; rhs: string } | null {
  const match = /^\s*([A-Za-z_][\w.]*)\s*=(?!=)/.exec(text);
  if (!match) {
    return null;
  }
  return {
    target: match[1].split('.'),
    rhs: text.slice(match.index + match[0].length).trim()
  };
}

function scanFile(text: string): ScanResult {
  const maskedLines = pythonCodeLines(text);
  const statements = pythonStatements(text);
  const classNames = new Set<string>();
  const methods = new Map<string, Frame>();
  const classSelfWrites = new Map<string, Array<{ attr: string; rhs: string }>>();
  const moduleWrites = new Map<string, string>();
  const stack: Array<Frame | ClassFrame> = [];

  const currentClass = (): ClassFrame | null => {
    for (let index = stack.length - 1; index >= 0; index -= 1) {
      const frame = stack[index];
      if (!('selfAlias' in frame)) {
        return frame;
      }
    }
    return null;
  };
  const currentDef = (): Frame | null => {
    for (let index = stack.length - 1; index >= 0; index -= 1) {
      const frame = stack[index];
      if ('selfAlias' in frame) {
        return frame;
      }
    }
    return null;
  };

  for (const statement of statements) {
    while (stack.length > 0 && statement.indent <= stack[stack.length - 1].indent) {
      stack.pop();
    }
    const classMatch = CLASS_HEADER.exec(statement.text);
    if (classMatch) {
      classNames.add(classMatch[2]);
      if (!classSelfWrites.has(classMatch[2])) {
        classSelfWrites.set(classMatch[2], []);
      }
      stack.push({ name: classMatch[2], indent: classMatch[1].length });
      continue;
    }
    const defMatch = DEF_HEADER.exec(statement.text);
    if (defMatch) {
      const enclosing = currentClass();
      const frame: Frame = {
        name: defMatch[2],
        indent: defMatch[1].length,
        className: enclosing?.name,
        selfAlias: paramsSelfAlias(statement.text),
        writes: new Map(),
        selfWrites: new Map(),
        returns: []
      };
      stack.push(frame);
      if (frame.className) {
        methods.set(`${frame.className}.${frame.name}`, frame);
      }
      continue;
    }
    const frame = currentDef();
    if (!frame) {
      continue;
    }
    const assign = parseAssignment(statement.text);
    if (assign) {
      const rhs = assign.rhs;
      if (assign.target.length === 1) {
        if (!frame.writes.has(assign.target[0])) {
          frame.writes.set(assign.target[0], rhs);
        }
      } else if (assign.target[0] === frame.selfAlias && assign.target.length === 2) {
        if (!frame.selfWrites.has(assign.target[1])) {
          frame.selfWrites.set(assign.target[1], rhs);
        }
        if (frame.className && !classSelfWrites.has(frame.className)) {
          classSelfWrites.set(frame.className, []);
        }
        if (frame.className) {
          classSelfWrites.get(frame.className)!.push({ attr: assign.target[1], rhs });
        }
      } else if (frame.className && assign.target.length === 2) {
        // ClassName.field = … pattern is rare; ignore (unknown, no claim)
      }
      continue;
    }
    // tuple unpacking: `a, b = …` seeds both names with the whole RHS text
    const tuple = /^\s*\(?\s*([A-Za-z_]\w*)\s*,\s*([A-Za-z_]\w*)\s*\)?\s*=(?!=)/.exec(statement.text);
    if (tuple) {
      const rhs = statement.text.slice(tuple.index + tuple[0].length).trim();
      for (const name of [tuple[1], tuple[2]]) {
        if (!frame.writes.has(name)) {
          frame.writes.set(name, rhs);
        }
      }
      continue;
    }
    const returned = RETURN_KEYWORD.exec(statement.text);
    if (returned) {
      // locate the keyword on a real line for the diagnostic range
      let line = statement.line;
      let character = returned.index;
      for (let probe = statement.line; probe <= statement.endLine; probe += 1) {
        const hit = RETURN_KEYWORD.exec(maskedLines[probe] ?? '');
        if (hit) {
          line = probe;
          character = hit.index;
          break;
        }
      }
      const tail = statement.text.slice(returned.index + returned[0].length).trim();
      frame.returns.push({ line, character, expr: tail.length > 0 ? tail : null });
    }
  }
  // module-level writes (statements with no enclosing def/class frame)
  for (const statement of statements) {
    const enclosing = stack.length;
    void enclosing;
    const assign = parseAssignment(statement.text);
    if (assign && assign.target.length === 1 && statement.indent === 0) {
      if (!moduleWrites.has(assign.target[0])) {
        moduleWrites.set(assign.target[0], assign.rhs);
      }
    }
  }
  return { classNames, methods, classSelfWrites, moduleWrites };
}

/** Split on top-level commas only (nested parens/brackets/braces stay whole) */
function splitTopLevelCommas(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of text) {
    if ('([{'.includes(ch)) { depth += 1; }
    if (')]}'.includes(ch)) { depth = Math.max(0, depth - 1); }
    if (ch === ',' && depth === 0) {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts;
}

/**
 * Provable-entity test for one expression (raw masked text). Bounded alias
 * resolution through local first-writes; instantiation of an entity script
 * class name counts; everything else unknown.
 */
function isProvableEntity(
  expr: string,
  frame: Frame | null,
  scan: ScanResult,
  entityNames: ReadonlySet<string>
): boolean {
  const seen = new Set<string>();
  let current = expr.trim();
  for (let depth = 0; depth < 8 && current; depth += 1) {
    if (provableAtom(current, frame, scan, entityNames)) {
      return true;
    }
    const bare = /^([A-Za-z_]\w*)$/.exec(current);
    if (!bare || seen.has(bare[1])) {
      return false;
    }
    seen.add(bare[1]);
    const bound = resolveName(bare[1], frame, scan);
    if (bound === null) {
      return false;
    }
    current = bound;
  }
  return false;
}

function resolveName(name: string, frame: Frame | null, scan: ScanResult): string | null {
  if (frame?.writes.has(name)) {
    return frame.writes.get(name)!;
  }
  return scan.moduleWrites.get(name) ?? null;
}

function provableAtom(
  text: string,
  frame: Frame | null,
  scan: ScanResult,
  entityNames: ReadonlySet<string>
): boolean {
  const t = text.trim();
  if (!t || t === 'None' || /^['"]/.test(t) || /^\d/.test(t)) {
    return false;
  }
  // KBEngine.entities query face (entityReferenceTracking strict query shape)
  if (/^KBEngine\.entities\s*(?:\.[A-Za-z_]\w*\(.*\)|\[[^\]]*\])$/.test(t)) {
    return true;
  }
  // createEntity* family: KBEngine.createEntity*(...) or any <name>.createEntity*(...)
  const createCall = /^(?:[A-Za-z_]\w*\.)*([A-Za-z_]\w*)\s*\(.*\)$/.exec(t);
  if (createCall && CREATE_ENTITY_APIS.has(createCall[1])) {
    return true;
  }
  // tuple/list element-wise: any provable element makes the whole return a
  // value-return that carries an entity (top-level commas only — a comma inside
  // a nested call/paren is an argument separator of the inner call)
  if (/^\(.*\)$|^\[.*\]$/.test(t)) {
    return splitTopLevelCommas(t.slice(1, -1))
      .some(part => part.trim() && isProvableEntity(part, frame, scan, entityNames));
  }
  const dotted = t.split('.');
  // `self.<attr>` read: own write (nearest frame) or class-body write anywhere
  if (frame && dotted[0] === frame.selfAlias && dotted.length === 2) {
    const attr = dotted[1];
    const own = frame.selfWrites.get(attr);
    if (own !== undefined && isProvableEntity(own, frame, scan, entityNames)) {
      return true;
    }
    const writes = frame.className ? scan.classSelfWrites.get(frame.className) : undefined;
    return (writes ?? []).some(
      write => write.attr === attr && isProvableEntity(write.rhs, frame, scan, entityNames)
    );
  }
  // instantiation of an entity script class: `Swim(...)` / `module.Swim(...)`
  const call = /^([A-Za-z_][\w.]*)\s*\(.*\)$/.exec(t);
  if (call) {
    const callee = call[1].split('.').pop()!;
    if (entityNames.has(callee)) {
      return true;
    }
  }
  // a bare entity-class name (not a call) is a class object, not an entity — no claim
  return false;
}

/**
 * Value-shape classifier: the *returned value* is an entity when any value
 * alternative is provably one. `A or B` / `A and B` (both operands are legal
 * return values) and the ternary `A if C else B` (value arms A/B; the condition
 * C is not a value and is never probed) split recursively first; anything else
 * resolves as one expression.
 */
function classifyEntity(expr: string, frame: Frame | null, scan: ScanResult, entityNames: ReadonlySet<string>): boolean {
  const text = expr.trim();
  if (!text) {
    return false;
  }
  const ternary = /^(.+?)\s+\bif\b\s+(.+?)\s+\belse\b\s+(.+)$/.exec(text);
  if (ternary) {
    return (
      classifyEntity(ternary[1], frame, scan, entityNames) ||
      classifyEntity(ternary[3], frame, scan, entityNames)
    );
  }
  const alternatives = text.split(/\bor\b|\band\b/);
  if (alternatives.length > 1) {
    return alternatives.some(part => part.trim() && classifyEntity(part, frame, scan, entityNames));
  }
  return isProvableEntity(text, frame, scan, entityNames);
}

function whereOf(mapping: EntityMapping, methodName: string): string {
  const declarations = mapping.methods[methodName];
  const first = declarations && declarations.length > 0 ? declarations[0] : undefined;
  return first ? ` (${first.defFile}:${first.line + 1})` : '';
}

function renderReturnMessage(methodName: string, where: string): string {
  return l10nText(
    'RPC method {method} returns a value that is discarded: KBE remote method calls never send a return value back to the caller (the engine drops the Python result — baseapp/entity.cpp:990, cellapp/entity.cpp:1034; the fork keeps this contract). Reply with a follow-up RPC (self.<role>.<reply>(...)) instead of returning, or return None{where}',
    { method: methodName, where }
  );
}

function renderEntityReturnMessage(methodName: string, where: string): string {
  return l10nText(
    'RPC method {method} returns an entity — memory leak: the return value is dropped by the engine, so this entity is never destroyed and its C++ memory is held until the process exits (fork without entity_garbages; a modified engine may collect it). Store entity.id and look it up with KBEngine.entities.get(id) instead{where}',
    { method: methodName, where }
  );
}

/**
 * Full computation: Warnings for value returns of .def-declared exposed RPC
 * method implementations, Errors for provable entity returns. Pure function
 * (text + in-memory mapping snapshot), zero vscode dependency. No mapping or no
 * declared RPC method in the file yields the empty set.
 */
export function computeRpcReturnValueFindings(
  text: string,
  mapping?: EntityMapping,
  entityNames?: ReadonlySet<string>
): RpcReturnValueFinding[] {
  if (!mapping?.methods) {
    return [];
  }
  // Entity-script class universe: owner-script basenames (Avatar.py -> Avatar;
  // the entity-script base-class face already enforces module==class naming),
  // extended by the caller with the entity definition universe when available
  const entityScripts = new Set<string>();
  for (const file of mapping.pythonFiles ?? (mapping.pythonFile ? [mapping.pythonFile] : [])) {
    const base = file.split(/[\\/]/).pop() ?? '';
    const name = base.replace(/\.py$/, '');
    if (/^[A-Za-z_]\w*$/.test(name)) {
      entityScripts.add(name);
    }
  }
  for (const name of entityNames ?? []) {
    entityScripts.add(name);
  }
  const scan = scanFile(text);
  const findings: RpcReturnValueFinding[] = [];
  for (const [key, frame] of scan.methods) {
    void key;
    if (!frame.className || !entityScripts.has(frame.className)) {
      continue;
    }
    const declarations = mapping.methods[frame.name];
    if (!declarations || declarations.length === 0) {
      continue; // never declared in .def → not a remote RPC entry, unknown
    }
    const exposed = declarations.some(
      declaration => RPC_SECTIONS.has(declaration.section) && declaration.exposed
    );
    if (!exposed) {
      continue; // non-exposed block only: local calls may consume the return
    }
    const where = whereOf(mapping, frame.name);
    for (const returned of frame.returns) {
      if (returned.expr === null || returned.expr.trim() === 'None') {
        continue; // bare `return` / explicit `return None`: the correct one-way shape
      }
      const isEntity = classifyEntity(returned.expr, frame, scan, entityScripts);
      findings.push({
        line: returned.line,
        character: returned.character,
        length: 'return'.length,
        methodName: frame.name,
        severity: isEntity ? 'Error' : 'Warning',
        message: isEntity
          ? renderEntityReturnMessage(frame.name, where)
          : renderReturnMessage(frame.name, where)
      });
    }
  }
  return findings;
}

/** Exported for the test face: the exposed-section universe used by the gate */
export const RPC_METHOD_SECTIONS: ReadonlySet<string> = RPC_SECTIONS;
