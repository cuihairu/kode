/**
 * KFLOW local function-call resolution (FLOW-004, the resolution core of G2's static call paths).
*
 * Acceptance: resolve direct functions, self methods, imports, and provable receivers; output real call sites
 * and declarations, never global method-name matching. Output = flowGraphModel nodes/edges (the FLOW-003
 * protocol); expansion and workspace aggregation belong to FLOW-005, cross-process landing-point implementation
 * belongs to FLOW-007/008 (this core only stands up the role-based send edges and honestly leaves landing-point
 * declarations empty).
*
 * Resolution contracts (each backed by a FLOW-001 failure sample):
 *   - direct function: a top-level def in the file or a `from M import f` binding; when the resolve callback is
 *     missing, imported functions honestly degrade to third-party-function, no guessing;
 *   - self methods: **resolved by the enclosing class's method table** (same name within the same class only — never
 *     global name matching); a name missing from the class table = missing-declaration;
 *   - role-based receivers: self.<role>.<name> / a dynamic entity reference .<role>.<name> — the nine-face table
 *     legality gate (no .base on the base face etc., face-invalid-receiver); send edges carry a syntax anchor, landing
 *     declarations left empty for FLOW-007;
 *   - provable receivers: the assignment chain inside the enclosing method (constructor call → class name, bounded
 *     alias following, KBEngine.entities.get → an engine entity reference); unprovable = unknown-receiver;
 *   - the lexical mask (globalDataIndexCore.buildPythonCodeMask) strips pseudo-calls in comments/strings;
 *   - multi-line calls record the call point at the **opening-parenthesis line** (honestly annotated);
 *   - built-ins (native) are honestly unresolved, no fabricated frames; each edge's caller is a real call-frame node
 *     (enclosing method / module function / module pseudo-node) — caller-up queries (FLOW-005) depend on the caller's     identity, no placeholder ids.
 */

import { buildPythonCodeMask } from './globalDataIndexCore';
import {
  PYTHON_RECEIVER_FACES,
  type PythonCallerFace
} from './pythonLanguageUtils';
import {
  flowGraphEdge,
  flowGraphNode,
  type FlowEdgeCondition,
  type FlowGraphEdge,
  type FlowGraphNode,
  type FlowProcessRole,
  type FlowUnresolvedReason,
  type FlowUnresolvedReasonCode
} from './flowGraphModel';

/** single-file parse input. */
export interface FlowCallResolverInput {
  text: string;
  filePath: string;
  rootKey: string;
  /** call face (the nine-face gate basis); default derived from the scripts/<base|cell|client>/ directory */
  callerFace?: PythonCallerFace;
  /** cross-file import resolution: module name + function name → declaration position; missing = null (honest degrade) */
  resolveImportedFunction?: (
    module: string,
    name: string
  ) => { filePath: string; line: number } | null;
  /** component-slot registry (the def <Components> section, slot name → component entity): a hit → a component call edge,
   *  a miss → unknown-receiver, honestly (no guessing) */
  componentSlots?: ReadonlyMap<string, FlowComponentSlot>;
}

export interface FlowComponentSlot {
  /** component entity type name (the def Components type) */
  entity: string;
  /** the face the component entity lives on (usually cell) */
  role: FlowProcessRole;
  defFile: string;
  line: number;
}

/** broadcast receiver face (a cellapp-entity-specific API; baseapp has no such attribute) */
const BROADCAST_RECEIVERS = new Set(['allClients', 'otherClients']);

export interface FlowCallResolverResult {
  nodes: FlowGraphNode[];
  edges: FlowGraphEdge[];
}

interface MethodEntry {
  name: string;
  line: number;
  character: number;
  indent: number;
  endLine: number;
  signature: string;
}

interface ClassEntry {
  name: string;
  line: number;
  indent: number;
  methods: Map<string, MethodEntry>;
}

interface ModuleFnEntry {
  name: string;
  line: number;
  character: number;
  signature: string;
}

const ROLE_KEYWORDS = new Set(['base', 'cell', 'client']);

const FACE_TO_ROLE: Record<'base' | 'cell' | 'client', FlowProcessRole> = {
  base: 'base',
  cell: 'cell',
  client: 'client'
};

const ROLE_KEYWORD_TO_ROLE: Record<string, FlowProcessRole> = {
  base: 'base',
  cell: 'cell',
  client: 'client'
};

/** Python builtins (a sample covering common faces; a hit = native-function, honestly unresolved). */
const BUILTIN_NAMES = new Set([
  'abs', 'all', 'any', 'bool', 'dict', 'dir', 'enumerate', 'filter', 'float',
  'format', 'getattr', 'hasattr', 'id', 'int', 'isinstance', 'issubclass',
  'len', 'list', 'map', 'max', 'min', 'object', 'open', 'print', 'range',
  'repr', 'round', 'set', 'setattr', 'sorted', 'str', 'sum', 'super', 'tuple',
  'type', 'zip'
]);

const DEF_PATTERN = /^(\s*)(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/;
const CLASS_PATTERN = /^(\s*)class\s+([A-Za-z_][A-Za-z0-9_]*)\b/;
const FROM_IMPORT_PATTERN =
  /^\s*from\s+([A-Za-z_][A-Za-z0-9_.]*)\s+import\s+(.+)$/;
const IMPORT_MODULE_PATTERN = /^\s*import\s+([A-Za-z_][A-Za-z0-9_.]*)/;
const ASSIGN_PATTERN = /^(\s*)([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/;
/** dotted-chain call: `a.b.c(` — chain = all segments but the last; last segment = callee */
const DOTTED_CALL_PATTERN =
  /\b([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)\s*\.\s*([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
const BARE_CALL_PATTERN = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
/** engine entity reference shape (KBEngine.entities.get) */
const ENGINE_REF_PATTERN = /entities\s*\.\s*get\s*\(/;
/** control-flow/statement keywords (excluded from bare-name scanning) */
const KEYWORD_NAMES = new Set([
  'if', 'elif', 'else', 'for', 'while', 'def', 'class', 'return', 'yield',
  'with', 'try', 'except', 'finally', 'raise', 'assert', 'lambda', 'and',
  'or', 'not', 'in', 'is', 'del', 'global', 'nonlocal', 'pass', 'break',
  'continue', 'import', 'from', 'as', 'print'
]);

/** file path → call face (the scripts/<dir>/ layout); unprovable = null. */
export function callerFaceFromFilePath(filePath: string): PythonCallerFace | null {
  const normalized = filePath.replace(/\\/g, '/').toLowerCase();
  const marker = normalized.indexOf('/scripts/');
  if (marker < 0) {
    return null;
  }
  const rest = normalized.slice(marker + '/scripts/'.length);
  if (rest.startsWith('base/')) {
    return 'base';
  }
  if (rest.startsWith('cell/')) {
    return 'cell';
  }
  if (rest.startsWith('client/') || rest.startsWith('bots/')) {
    return 'client';
  }
  return null;
}

function splitLines(text: string): { lines: string[]; starts: number[] } {
  const lines = text.split(/\r?\n/);
  const starts: number[] = [];
  let offset = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    starts.push(offset);
    offset += line.length;
    if (index < lines.length - 1) {
      // The mask is indexed in source code units; CRLF contributes two
      // units. Assuming one newline unit shifts every later call span and
      // can make real calls disappear from the flow graph on Windows files.
      offset += text.startsWith('\r\n', offset) ? 2 : 1;
    }
  }
  return { lines, starts };
}

/** block end line (the next non-empty line with indent ≤ its own; end of file = len). */
function blockEndLine(lines: string[], startLine: number, indent: number): number {
  for (let index = startLine + 1; index < lines.length; index += 1) {
    const lineText = lines[index];
    if (!lineText.trim()) {
      continue;
    }
    const lineIndent = lineText.match(/^\s*/)?.[0].length ?? 0;
    if (lineIndent <= indent) {
      return index;
    }
  }
  return lines.length;
}

function spanIsCode(mask: Uint8Array, start: number, length: number): boolean {
  for (let index = start; index < start + length; index += 1) {
    if (mask[index] !== 0) {
      return false;
    }
  }
  return true;
}

/** Pass 1: class/module-function/import table scan (indent regions; comment/string lines skipped via the mask). */
function scanStructure(
  lines: string[],
  starts: number[],
  mask: Uint8Array
): {
  classes: ClassEntry[];
  moduleFunctions: ModuleFnEntry[];
  imports: Map<string, { module: string }>;
} {
  const classes: ClassEntry[] = [];
  const moduleFunctions: ModuleFnEntry[] = [];
  const imports = new Map<string, { module: string }>();

  for (let index = 0; index < lines.length; index += 1) {
    const lineText = lines[index];
    const lineStart = starts[index];
    const indent = lineText.match(/^\s*/)?.[0].length ?? 0;

    const fromMatch = FROM_IMPORT_PATTERN.exec(lineText);
    if (fromMatch && spanIsCode(mask, lineStart, lineText.length)) {
      for (const piece of fromMatch[2].split(',')) {
        const name = piece.trim().split(/\s+as\s+/)[0].trim();
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
          imports.set(name, { module: fromMatch[1] });
        }
      }
      continue;
    }
    const importMatch = IMPORT_MODULE_PATTERN.exec(lineText);
    if (importMatch && spanIsCode(mask, lineStart, lineText.length)) {
      imports.set(importMatch[1].split('.')[0], { module: importMatch[1] });
      continue;
    }

    if (!spanIsCode(mask, lineStart, lineText.length)) {
      continue;
    }

    const classMatch = CLASS_PATTERN.exec(lineText);
    if (classMatch && indent === 0) {
      classes.push({
        name: classMatch[2],
        line: index,
        indent,
        methods: new Map()
      });
      continue;
    }

    const defMatch = DEF_PATTERN.exec(lineText);
    if (!defMatch) {
      continue;
    }
    const nameText = defMatch[2];
    const defTokenIndex = lineText.indexOf(`def ${nameText}`);
    const character = defTokenIndex >= 0
      ? defTokenIndex + 'def '.length
      : indent;
    const entry: MethodEntry = {
      name: nameText,
      line: index,
      character,
      indent,
      endLine: blockEndLine(lines, index, indent),
      signature: lineText.trim()
    };
    if (indent === 0) {
      moduleFunctions.push({
        name: nameText,
        line: index,
        character: entry.character,
        signature: entry.signature
      });
      continue;
    }
    // class-body method: attributed to the nearest still-open class with a smaller indent
    const ownerClass = [...classes]
      .reverse()
      .find(candidate => candidate.indent < indent && candidate.line < index);
    if (ownerClass && !ownerClass.methods.has(nameText)) {
      ownerClass.methods.set(nameText, entry);
    }
  }
  return { classes, moduleFunctions, imports };
}

interface EnclosingFrame {
  kind: 'class-method' | 'module-function';
  className: string | null;
  methodName: string;
  signature: string;
  startLine: number;
  endLine: number;
}

/** enclosing-method frame lookup (the smallest interval containing the line). */
function enclosingFrameAt(
  classes: ClassEntry[],
  moduleFunctions: ModuleFnEntry[],
  lines: string[],
  line: number
): EnclosingFrame | null {
  let best: EnclosingFrame | null = null;
  const consider = (candidate: EnclosingFrame | null) => {
    if (candidate && (!best || candidate.endLine - candidate.startLine < best.endLine - best.startLine)) {
      best = candidate;
    }
  };
  for (const klass of classes) {
    for (const method of klass.methods.values()) {
      if (line > method.line && line < method.endLine) {
        consider({
          kind: 'class-method',
          className: klass.name,
          methodName: method.name,
          signature: method.signature,
          startLine: method.line,
          endLine: method.endLine
        });
      }
    }
  }
  for (const fn of moduleFunctions) {
    const end = blockEndLine(lines, fn.line, 0);
    if (line > fn.line && line < end) {
      consider({
        kind: 'module-function',
        className: null,
        methodName: fn.name,
        signature: fn.signature,
        startLine: fn.line,
        endLine: end
      });
    }
  }
  return best;
}

/**
 * branch-condition candidate (the resolution face of FLOW-005's "branch condition" acceptance): from the call
 * point scan up for the nearest if/elif header with a smaller indent; else-branch semantics are not expanded
 * (negating an elif chain is not a simple not), honestly marked other. A candidate marker — not execution order.
 */
function branchConditionAt(
  lines: string[],
  frame: EnclosingFrame | null,
  callLine: number
): FlowEdgeCondition | null {
  if (!frame) {
    return null;
  }
  const callIndent = lines[callLine].match(/^\s*/)?.[0].length ?? 0;
  let elseIndent: number | null = null;
  for (let line = callLine - 1; line > frame.startLine; line -= 1) {
    const text = lines[line];
    const indent = text.match(/^\s*/)?.[0].length ?? 0;
    if (indent >= callIndent) {
      continue;
    }
    const header = /^\s*(?:if|elif)\s+(.+):/.exec(text);
    if (header) {
      const expr = header[1].trim().slice(0, 80);
      if (elseIndent !== null && elseIndent === indent) {
        return { text: `else(否分支,语义未展开): ${expr}`, kind: 'other' };
      }
      return { text: expr, kind: 'if-branch' };
    }
    if (/^\s*else\s*:/.test(text)) {
      elseIndent = indent;
    }
  }
  return null;
}

type VarBinding =
  | { kind: 'class'; className: string }
  | { kind: 'engine-ref' }
  | { kind: 'alias'; name: string };

/** enclosing-method assignment-chain scan (before the call line). */
function collectBindings(
  lines: string[],
  starts: number[],
  mask: Uint8Array,
  frame: EnclosingFrame,
  beforeLine: number
): Map<string, VarBinding> {
  const bindings = new Map<string, VarBinding>();
  for (let index = frame.startLine + 1; index < Math.min(beforeLine, frame.endLine); index += 1) {
    const lineText = lines[index];
    const lineStart = starts[index];
    if (!spanIsCode(mask, lineStart, lineText.length)) {
      continue;
    }
    const match = ASSIGN_PATTERN.exec(lineText);
    if (!match) {
      continue;
    }
    const rhs = match[3].trim();
    const ctor = /^([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(rhs);
    if (ctor && !BUILTIN_NAMES.has(ctor[1])) {
      bindings.set(match[2], { kind: 'class', className: ctor[1] });
      continue;
    }
    if (ENGINE_REF_PATTERN.test(rhs)) {
      bindings.set(match[2], { kind: 'engine-ref' });
      continue;
    }
    const alias = /^([A-Za-z_][A-Za-z0-9_]*)$/.exec(rhs);
    if (alias && alias[1] !== match[2]) {
      bindings.set(match[2], { kind: 'alias', name: alias[1] });
    }
  }
  return bindings;
}

function resolveAlias(
  bindings: Map<string, VarBinding>,
  name: string
): VarBinding | null {
  let current: VarBinding | null = bindings.get(name) ?? null;
  for (let hops = 0; current && current.kind === 'alias' && hops < 5; hops += 1) {
    current = bindings.get(current.name) ?? null;
  }
  return current;
}

export function resolveFlowCallSites(
  input: FlowCallResolverInput
): FlowCallResolverResult {
  const { text, filePath, rootKey } = input;
  const mask = buildPythonCodeMask(text);
  const { lines, starts } = splitLines(text);
  const face = input.callerFace ?? callerFaceFromFilePath(filePath);
  const callerRole: FlowProcessRole = face ? FACE_TO_ROLE[face] : 'unknown';
  const { classes, moduleFunctions, imports } = scanStructure(lines, starts, mask);

  const nodes: FlowGraphNode[] = [];
  const edges: FlowGraphEdge[] = [];
  const nodeByKey = new Map<string, FlowGraphNode>();
  const pushNode = (node: FlowGraphNode): string => {
    if (!nodeByKey.has(node.id)) {
      nodeByKey.set(node.id, node);
      nodes.push(node);
    }
    return node.id;
  };

  /** the caller frame node (enclosing method / module function / module pseudo-node), cached per frame. */
  const callerNodeCache = new Map<string, string>();
  const callerNodeFor = (frame: EnclosingFrame | null): string => {
    if (!frame) {
      const node = flowGraphNode({
        rootKey,
        role: callerRole,
        kind: 'function',
        label: '模块顶层'
      });
      return pushNode(node);
    }
    const cacheKey = `${frame.kind}\u001f${frame.className ?? ''}\u001f${frame.methodName}\u001f${frame.startLine}`;
    const cached = callerNodeCache.get(cacheKey);
    if (cached) {
      return cached;
    }
    const node = flowGraphNode({
      rootKey,
      role: callerRole,
      kind: 'function',
      entity: frame.className ? { name: frame.className, defFile: filePath } : null,
      fn: {
        name: frame.methodName,
        filePath,
        signature: frame.signature
      },
      declaration: {
        file: filePath,
        line: frame.startLine,
        character: 0
      },
      label: `候选帧 ${frame.className ? `${frame.className}.` : ''}${frame.methodName}`
    });
    const id = pushNode(node);
    callerNodeCache.set(cacheKey, id);
    return id;
  };

  const functionNodeFor = (args: {
    name: string;
    declFile: string;
    declLine: number;
    declCharacter: number;
    signature: string;
    role: FlowProcessRole;
    className: string | null;
  }): string => pushNode(flowGraphNode({
    rootKey,
    role: args.role,
    kind: 'function',
    entity: args.className ? { name: args.className, defFile: args.declFile } : null,
    fn: {
      name: args.name,
      filePath: args.declFile,
      signature: args.signature
    },
    declaration: {
      file: args.declFile,
      line: args.declLine,
      character: args.declCharacter
    },
    label: `候选帧 ${args.className ? `${args.className}.` : ''}${args.name}`
  }));

  const unresolvedNodeFor = (args: {
    code: FlowUnresolvedReasonCode;
    detail: string;
    role: FlowProcessRole;
    nameHint: string;
  }): string => pushNode(flowGraphNode({
    rootKey,
    role: args.role,
    kind: 'unresolved',
    unresolvedCode: args.code,
    unresolvedDetail: args.detail,
    label: `未解析:${args.nameHint}(${args.code})`
  }));

  // RPC declaration node: fn carries the pending-def marker file (the implementing def file is FLOW-007 wiring)
  // — fn enters the node identity; different callees do not merge into one declaration node.
  const rpcDeclarationNodeFor = (role: FlowProcessRole, nameHint: string): string =>
    pushNode(flowGraphNode({
      rootKey,
      role,
      kind: 'rpc-declaration',
      fn: {
        name: nameHint,
        filePath: `pending-def:${role}`,
        signature: ''
      },
      label: `RPC 声明:${nameHint}(${role})`
    }));

  const unresolved = (
    code: FlowUnresolvedReasonCode,
    detail: string
  ): FlowUnresolvedReason => ({ code, detail });

  const handleSite = (args: {
    line: number;
    character: number;
    chain: string[];
    callee: string;
    frame: EnclosingFrame | null;
  }): void => {
    const callSite = {
      file: filePath,
      line: args.line,
      character: args.character
    };
    const callerId = callerNodeFor(args.frame);
    const frame = args.frame;
    const condition = branchConditionAt(lines, frame, args.line);
    const frameClass = frame?.className ?? null;
    const calleeRef = [...args.chain, args.callee].join('.');
    const syntaxEvidence = {
      type: 'syntax-anchor' as const,
      detail: calleeRef
    };
    const localDirection = {
      fromRole: callerRole,
      toRole: callerRole,
      kind: 'downstream-call' as const
    };

    // ① self.<name>( — the enclosing class's method table (no global same-name matching)
    if (args.chain.length === 1 && args.chain[0] === 'self') {
      if (!frame || frame.kind !== 'class-method' || !frameClass) {
        const target = unresolvedNodeFor({
          code: 'unknown-receiver',
          detail: 'self 调用不在可判定的方法体作用域内',
          role: callerRole,
          nameHint: `self.${args.callee}`
        });
        edges.push(flowGraphEdge({
          fromNodeId: callerId,
          toNodeId: target,
          condition,
          callSite,
          direction: localDirection,
          syncAsync: 'unknown',
          messageKind: 'unresolved',
          evidence: syntaxEvidence,
          unresolvedReason: unresolved('unknown-receiver', 'self 调用不在方法体作用域内')
        }));
        return;
      }
      const klass = classes.find(candidate => candidate.name === frameClass);
      const method = klass?.methods.get(args.callee);
      if (method) {
        const target = functionNodeFor({
          name: method.name,
          declFile: filePath,
          declLine: method.line,
          declCharacter: method.character,
          signature: method.signature,
          role: callerRole,
          className: frameClass
        });
        edges.push(flowGraphEdge({
          fromNodeId: callerId,
          toNodeId: target,
          condition,
          callSite,
          direction: localDirection,
          syncAsync: 'sync',
          messageKind: 'local-call',
          evidence: syntaxEvidence
        }));
      } else {
        const target = unresolvedNodeFor({
          code: 'missing-declaration',
          detail: `类 ${frameClass} 方法表无 ${args.callee}(动态附加属性不在静态面)`,
          role: callerRole,
          nameHint: `self.${args.callee}`
        });
        edges.push(flowGraphEdge({
          fromNodeId: callerId,
          toNodeId: target,
          condition,
          callSite,
          direction: localDirection,
          syncAsync: 'unknown',
          messageKind: 'unresolved',
          evidence: syntaxEvidence,
          unresolvedReason: unresolved(
            'missing-declaration',
            `类 ${frameClass} 无方法 ${args.callee}`
          )
        }));
      }
      return;
    }

    // ② self.<role>.<name>( — the nine-face gate + the role-based send edge
    if (
      args.chain.length === 2 &&
      args.chain[0] === 'self' &&
      ROLE_KEYWORDS.has(args.chain[1])
    ) {
      const roleKeyword = args.chain[1];
      const toRole = ROLE_KEYWORD_TO_ROLE[roleKeyword];
      const crossDirection = {
        fromRole: callerRole,
        toRole,
        kind: 'cross-process' as const
      };
      const faceValid = face
        ? PYTHON_RECEIVER_FACES[face][roleKeyword as 'base' | 'cell' | 'client'] !== null
        : true;
      if (!faceValid) {
        const target = unresolvedNodeFor({
          code: 'face-invalid-receiver',
          detail: `${face} 面实体无 .${roleKeyword} 属性(引擎九面表;运行期必 AttributeError)`,
          role: toRole,
          nameHint: `self.${roleKeyword}.${args.callee}`
        });
        edges.push(flowGraphEdge({
          fromNodeId: callerId,
          toNodeId: target,
          condition,
          callSite,
          direction: crossDirection,
          syncAsync: 'unknown',
          messageKind: 'unresolved',
          evidence: syntaxEvidence,
          unresolvedReason: unresolved(
            'face-invalid-receiver',
            `${face} 面无 .${roleKeyword} 属性`
          )
        }));
        return;
      }
      const target = rpcDeclarationNodeFor(toRole, args.callee);
      edges.push(flowGraphEdge({
        fromNodeId: callerId,
        toNodeId: target,
        condition,
        callSite,
        direction: crossDirection,
        syncAsync: 'async-send',
        messageKind: 'rpc',
        evidence: syntaxEvidence
      }));
      return;
    }

    // ③ dotted chains (non-self): broadcast / component slot / provable receiver / engine-entity-reference role send / unknown
    if (args.chain.length >= 1) {
      // broadcast receiver face: self.allClients.X / self.otherClients.X (a three-segment chain) —
      // the audience is a runtime dynamic set (AOI); do not fabricate a fixed receiving instance
      if (
        args.chain.length === 2 &&
        args.chain[0] === 'self' &&
        BROADCAST_RECEIVERS.has(args.chain[1])
      ) {
        const audienceDetail =
          args.chain[1] === 'allClients'
            ? 'allClients:AOI 范围内全部持有客户端的实体(cellapp AOI 受众)'
            : 'otherClients:AOI 内除指定实体(id 入参)外的全部持有客户端';
        const faceValidBroadcast = face !== 'base';
        if (!faceValidBroadcast) {
          const target = unresolvedNodeFor({
            code: 'face-invalid-receiver',
            detail: `${args.chain[1]} 仅 cellapp 实体有(cellapp/entity.cpp CLIENT_VIA_BASE 面);baseapp 无此属性,运行期必 AttributeError`,
            role: 'client',
            nameHint: `self.${args.chain[1]}.${args.callee}`
          });
          edges.push(flowGraphEdge({
            fromNodeId: callerId,
            toNodeId: target,
            callSite,
            direction: { fromRole: callerRole, toRole: 'client', kind: 'cross-process' },
            syncAsync: 'unknown',
            messageKind: 'unresolved',
            condition,
            evidence: syntaxEvidence,
            unresolvedReason: unresolved(
              'face-invalid-receiver',
              `${args.chain[1]} 仅 cellapp 有;base 面非法`
            )
          }));
          return;
        }
        const target = pushNode(flowGraphNode({
          rootKey,
          role: 'client',
          kind: 'rpc-declaration',
          fn: { name: args.callee, filePath: 'pending-def:client', signature: '' },
          // contract red line: broadcast never fabricates a fixed receiving instance — the candidate set stays empty
          label: `广播声明:${args.callee}(client ClientMethods;${audienceDetail})`
        }));
        edges.push(flowGraphEdge({
          fromNodeId: callerId,
          toNodeId: target,
          callSite,
          direction: { fromRole: callerRole, toRole: 'client', kind: 'cross-process' },
          syncAsync: 'async-send',
          messageKind: 'broadcast',
          condition,
          evidence: {
            type: 'syntax-anchor',
            detail: `${calleeRef}(${audienceDetail})`
          }
        }));
        return;
      }

      // component-slot call: self.<slot>.X (a registry hit → a component-entity send edge with the component-slot candidate;
      // a miss goes the generic unknown-receiver route, no guessing)
      if (
        args.chain.length === 2 &&
        args.chain[0] === 'self' &&
        !ROLE_KEYWORDS.has(args.chain[1]) &&
        input.componentSlots?.has(args.chain[1])
      ) {
        const slot = input.componentSlots.get(args.chain[1]);
        if (slot) {
          const target = pushNode(flowGraphNode({
            rootKey,
            role: slot.role,
            kind: 'rpc-declaration',
            entity: { name: slot.entity, defFile: slot.defFile },
            fn: { name: args.callee, filePath: `pending-def:${slot.role}`, signature: '' },
            instanceCandidates: [{ kind: 'component-slot', identity: args.chain[1] }],
            declaration: { file: slot.defFile, line: slot.line, character: 0 },
            label: `组件调用:${slot.entity}.${args.callee}(槽 ${args.chain[1]})`
          }));
          edges.push(flowGraphEdge({
            fromNodeId: callerId,
            toNodeId: target,
            callSite,
            direction: { fromRole: callerRole, toRole: slot.role, kind: 'cross-process' },
            syncAsync: 'async-send',
            messageKind: 'rpc',
            condition,
            evidence: {
              type: 'syntax-anchor',
              detail: `${calleeRef}(组件槽 ${args.chain[1]}→${slot.entity})`
            }
          }));
          return;
        }
      }

      // engine API call (KBEngine.entities.get etc.): the native face, not into the static tree
      // (only the *use* of its assignment result is modeled; see the engine-ref branch)
      if (args.chain[0] === 'KBEngine' || args.chain[0] === 'BigWorld') {
        const target = unresolvedNodeFor({
          code: 'native-function',
          detail: `引擎 API ${calleeRef}():native 面,静态调用树不建模`,
          role: callerRole,
          nameHint: calleeRef
        });
        edges.push(flowGraphEdge({
          fromNodeId: callerId,
          toNodeId: target,
          condition,
          callSite,
          direction: localDirection,
          syncAsync: 'unknown',
          messageKind: 'unresolved',
          evidence: syntaxEvidence,
          unresolvedReason: unresolved('native-function', `引擎 API ${calleeRef}`)
        }));
        return;
      }
      const bindings = frame
        ? collectBindings(lines, starts, mask, frame, args.line)
        : new Map<string, VarBinding>();
      const head = resolveAlias(bindings, args.chain[0]);

      // engine entity reference + role accessor: <ref>.cell.halt() — a send edge, the landing entity unknown
      if (
        head?.kind === 'engine-ref' &&
        args.chain.length === 2 &&
        ROLE_KEYWORDS.has(args.chain[1])
      ) {
        const roleKeyword = args.chain[1];
        const toRole = ROLE_KEYWORD_TO_ROLE[roleKeyword];
        const target = rpcDeclarationNodeFor(toRole, args.callee);
        edges.push(flowGraphEdge({
          fromNodeId: callerId,
          toNodeId: target,
          condition,
          callSite,
          direction: { fromRole: callerRole, toRole, kind: 'cross-process' },
          syncAsync: 'async-send',
          messageKind: 'rpc',
          evidence: syntaxEvidence,
          unresolvedReason: unresolved(
            'unknown-receiver',
            '实体引用来自 KBEngine.entities.get(运行期实体);发送边已证,落点实体未知'
          )
        }));
        return;
      }

      // provable class receiver: resolved via the enclosing class's method table (within this file), no global same-name matching
      if (head?.kind === 'class') {
        const klass = classes.find(candidate => candidate.name === head.className);
        const method = klass?.methods.get(args.callee);
        if (method) {
          const target = functionNodeFor({
            name: method.name,
            declFile: filePath,
            declLine: method.line,
            declCharacter: method.character,
            signature: method.signature,
            role: callerRole,
            className: head.className
          });
          edges.push(flowGraphEdge({
            fromNodeId: callerId,
            toNodeId: target,
            condition,
            callSite,
            direction: localDirection,
            syncAsync: 'sync',
            messageKind: 'local-call',
            evidence: syntaxEvidence
          }));
        } else {
          const target = unresolvedNodeFor({
            code: 'missing-declaration',
            detail: `类 ${head.className} 方法表无 ${args.callee}`,
            role: callerRole,
            nameHint: calleeRef
          });
          edges.push(flowGraphEdge({
            fromNodeId: callerId,
            toNodeId: target,
            condition,
            callSite,
            direction: localDirection,
            syncAsync: 'unknown',
            messageKind: 'unresolved',
            evidence: syntaxEvidence,
            unresolvedReason: unresolved(
              'missing-declaration',
              `类 ${head.className} 无方法 ${args.callee}`
            )
          }));
        }
        return;
      }

      // receiver unprovable (including mid-chain segments): honestly unresolved, no single guessed landing point
      const target = unresolvedNodeFor({
        code: 'unknown-receiver',
        detail: `接收者 ${args.chain.join('.')} 类型不可静态证明(赋值链无构造/别名/引擎引用形态)`,
        role: callerRole,
        nameHint: calleeRef
      });
      edges.push(flowGraphEdge({
        fromNodeId: callerId,
        toNodeId: target,
        condition,
        callSite,
        direction: localDirection,
        syncAsync: 'unknown',
        messageKind: 'unresolved',
        evidence: syntaxEvidence,
        unresolvedReason: unresolved(
          'unknown-receiver',
          `接收者 ${args.chain.join('.')} 不可证明`
        )
      }));
      return;
    }

    // ④ bare names: in-file top-level functions / import bindings / builtins / third-party
    const moduleFn = moduleFunctions.find(candidate => candidate.name === args.callee);
    if (moduleFn) {
      const target = functionNodeFor({
        name: moduleFn.name,
        declFile: filePath,
        declLine: moduleFn.line,
        declCharacter: moduleFn.character,
        signature: moduleFn.signature,
        role: callerRole,
        className: null
      });
      edges.push(flowGraphEdge({
        fromNodeId: callerId,
        toNodeId: target,
        condition,
        callSite,
        direction: localDirection,
        syncAsync: 'sync',
        messageKind: 'local-call',
        evidence: syntaxEvidence
      }));
      return;
    }
    const imported = imports.get(args.callee);
    if (imported) {
      const resolvedImport = input.resolveImportedFunction
        ? input.resolveImportedFunction(imported.module, args.callee)
        : null;
      if (resolvedImport) {
        const target = functionNodeFor({
          name: args.callee,
          declFile: resolvedImport.filePath,
          declLine: resolvedImport.line,
          declCharacter: 0,
          signature: `from ${imported.module} import ${args.callee}`,
          role: callerRole,
          className: null
        });
        edges.push(flowGraphEdge({
          fromNodeId: callerId,
          toNodeId: target,
          condition,
          callSite,
          direction: localDirection,
          syncAsync: 'sync',
          messageKind: 'local-call',
          evidence: syntaxEvidence
        }));
        return;
      }
      const target = unresolvedNodeFor({
        code: 'third-party-function',
        detail: `从 ${imported.module} 导入的 ${args.callee}:无跨文件解析回调,不猜实现位置`,
        role: callerRole,
        nameHint: args.callee
      });
      edges.push(flowGraphEdge({
        fromNodeId: callerId,
        toNodeId: target,
        condition,
        callSite,
        direction: localDirection,
        syncAsync: 'sync',
        messageKind: 'unresolved',
        evidence: syntaxEvidence,
        unresolvedReason: unresolved(
          'third-party-function',
          `导入函数 ${imported.module}.${args.callee} 无解析回调`
        )
      }));
      return;
    }
    if (BUILTIN_NAMES.has(args.callee)) {
      const target = unresolvedNodeFor({
        code: 'native-function',
        detail: `内建 ${args.callee}():native 帧,静态调用树不建模`,
        role: callerRole,
        nameHint: args.callee
      });
      edges.push(flowGraphEdge({
        fromNodeId: callerId,
        toNodeId: target,
        condition,
        callSite,
        direction: localDirection,
        syncAsync: 'unknown',
        messageKind: 'unresolved',
        evidence: syntaxEvidence,
        unresolvedReason: unresolved('native-function', `内建 ${args.callee}`)
      }));
      return;
    }
    const target = unresolvedNodeFor({
      code: 'third-party-function',
      detail: `裸名 ${args.callee}:文件内无 def、无导入绑定,不猜`,
      role: callerRole,
      nameHint: args.callee
    });
    edges.push(flowGraphEdge({
      fromNodeId: callerId,
      toNodeId: target,
      condition,
      callSite,
      direction: localDirection,
      syncAsync: 'unknown',
      messageKind: 'unresolved',
      evidence: syntaxEvidence,
      unresolvedReason: unresolved('third-party-function', `裸名 ${args.callee} 无绑定`)
    }));
  };

  // Pass 2: line-by-line call-point scan (the masked code region; dotted chains before bare names, avoiding double counting)
  for (let index = 0; index < lines.length; index += 1) {
    const lineText = lines[index];
    const lineStart = starts[index];
    // def/class header lines are not call points (the 'main(' of `def main():` / the 'Base(' of `class B(Base):`
    // are both declaration syntax and produce no edge — otherwise every def in the file gets a phantom self-loop)
    if (/^\s*(?:async\s+)?def\s+[A-Za-z_]/.test(lineText) || /^\s*class\s+[A-Za-z_]/.test(lineText)) {
      continue;
    }
    const frame = enclosingFrameAt(classes, moduleFunctions, lines, index);

    const dottedRegex = new RegExp(DOTTED_CALL_PATTERN.source, 'g');
    let dottedMatch: RegExpExecArray | null;
    const dottedSpans: Array<[number, number]> = [];
    while ((dottedMatch = dottedRegex.exec(lineText)) !== null) {
      if (!spanIsCode(mask, lineStart + dottedMatch.index, dottedMatch[0].length)) {
        continue;
      }
      dottedSpans.push([
        dottedMatch.index,
        dottedMatch.index + dottedMatch[0].length
      ]);
      // the callee column = after the chain segment's end (dot included) — robust against a trailing space in `halt (`
      const calleeCharacter = dottedMatch.index + dottedMatch[1].length + 1;
      handleSite({
        line: index,
        character: calleeCharacter,
        chain: dottedMatch[1].split('.'),
        callee: dottedMatch[2],
        frame
      });
    }

    const bareRegex = new RegExp(BARE_CALL_PATTERN.source, 'g');
    let bareMatch: RegExpExecArray | null;
    while ((bareMatch = bareRegex.exec(lineText)) !== null) {
      const spanStart = bareMatch.index;
      if (dottedSpans.some(([from, to]) => spanStart >= from && spanStart < to)) {
        continue;
      }
      if (KEYWORD_NAMES.has(bareMatch[1])) {
        continue;
      }
      if (!spanIsCode(mask, lineStart + spanStart, bareMatch[0].length)) {
        continue;
      }
      handleSite({
        line: index,
        // \b zero-width assertion: the bare-name start is the match start
        character: spanStart,
        chain: [],
        callee: bareMatch[1],
        frame
      });
    }

    // dynamic dispatch: getattr(...)() — the attribute name is fixed only at run time; the dispatch target is not statically provable
    // (the bare-name arm only gives getattr itself a builtin edge; if the dispatch target gets no explicit edge it silently disappears)
    // the structural tokens (the getattr head + the trailing dispatch '(') must be in the code region; a string in the
    // argument area must not be vetoed by the mask — getattr(self, 'name')() is the most common real shape, and a whole-span
    // spanIsCode would silently shoot it down (caught by the FLOW-014 fixture).
    const getattrRegex = /getattr\s*\([^()]*\)\s*\(/g;
    let getattrMatch: RegExpExecArray | null;
    while ((getattrMatch = getattrRegex.exec(lineText)) !== null) {
      const headLength = getattrMatch[0].indexOf('(') + 1;
      const tailStart = lineStart + getattrMatch.index + getattrMatch[0].length - 1;
      if (
        !spanIsCode(mask, lineStart + getattrMatch.index, headLength) ||
        !spanIsCode(mask, tailStart, 1)
      ) {
        continue;
      }
      const callerId = callerNodeFor(frame);
      const target = unresolvedNodeFor({
        code: 'dynamic-getattr',
        detail: 'getattr(...)() 动态分发:属性名运行期才定,dispatch 目标不可静态证明',
        role: callerRole,
        nameHint: 'getattr()()'
      });
      edges.push(flowGraphEdge({
        fromNodeId: callerId,
        toNodeId: target,
        callSite: { file: filePath, line: index, character: getattrMatch.index },
        direction: {
          fromRole: callerRole,
          toRole: callerRole,
          kind: 'downstream-call'
        },
        syncAsync: 'unknown',
        messageKind: 'unresolved',
        condition: branchConditionAt(lines, frame, index),
        evidence: {
          type: 'syntax-anchor',
          detail: getattrMatch[0]
        },
        unresolvedReason: unresolved(
          'dynamic-getattr',
          'getattr 动态分发目标不可静态证明'
        )
      }));
    }
  }

  return { nodes, edges };
}
