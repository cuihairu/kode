// C-19: the pure-logic half of the def<->Python method consistency rule (diagnostics + one-click skeleton).
//
// Boundary: the **verdict and location** of the cross-file set difference (def methods vs the same-named entity class's Python implementations)
// belongs to this module (pure functions, no vscode dependency, unit-testable); data collection (reading defs / scanning the Python symbol
// index) lives in entityMapping's query face; diagnostics/CodeAction wiring lives in languageProviders and
// extension. The set-difference criteria share the same implementation-query face as Go to Implementations / IDE-NAV-014
// (listMethodImplementationsByIdentity) — diagnostics, CodeAction and jump stay three-way consistent.
//
// Two rules:
//  - def-method-missing-in-python (a def method has no implementation in the matching entity class) -> warning, located on
//    the def method line, with related info naming the target Python file and class name. On by default.
//  - python-method-not-in-def (Python has the method, def does not) -> off by default (guards against false positives, configurable); skips
//    engine hooks (KBENGINE_HOOKS) and dunders, leaving only true "implemented but undeclared" candidates.
//
// Rule identifiers (todo naming): `def-method-missing-in-python` / `python-method-not-in-def`.
// The forward rule's diagnostic code = the Rust lint rule id `def-method-missing-in-python` (it must equal
// languageProviders' DEF_PYTHON_PARITY_DIAGNOSTIC_CODE and the Rust lint rule id,
// otherwise CodeAction's strict comparison never matches -> always empty; unified in KODE-AUD-002); the reverse rule
// has no Rust/CodeAction counterpart and follows the convention `kbengine.<camelCase>` (same as kbengine.receiverNone).

import { PYTHON_BUILTIN_TYPE_ANNOTATIONS } from '../pythonTypeStubs';

/** Diagnostic code: the def method has no implementation in the matching entity class's Python script (on by default) */
export const DEF_METHOD_MISSING_DIAGNOSTIC_CODE = 'def-method-missing-in-python';
/** Diagnostic code: a Python entity-class method has no declaration in the def (off by default, guards against false positives) */
export const PYTHON_METHOD_NOT_IN_DEF_DIAGNOSTIC_CODE = 'kbengine.pythonMethodNotInDef';
/** Command that recomputes missing-implementation diagnostics by def URI after a CodeAction applies (diagnostics clear after the edit) */
export const KBENGINE_DEF_METHOD_CONSISTENCY_REVALIDATE_COMMAND =
  'kbengine.defMethodConsistency.revalidate';

/** One-click skeleton body kind: pass (empty body) or raise (NotImplementedError), configurable */
export type MethodStubBody = 'pass' | 'raise';

/** Builtin annotations only (can appear directly in a method signature without importing typing): int/float/str/bool/bytes */
const BUILTIN_ANNOTATIONS = new Set(['int', 'float', 'str', 'bool', 'bytes']);

/**
 * def argument type (<Arg> text) -> Python signature annotation. Maps **builtin name** annotations
 * only (same source as PYTHON_BUILTIN_TYPE_ANNOTATIONS, single source of truth): typing generic
 * names like Tuple/Dict/List/Any need an import to evaluate safely, and the skeleton is a pure
 * insertion edit (never touches the file head), so unimported names are never emitted; returns
 * undefined -> the caller degrades to bare parameter names (argN).
 */
export function defArgTypeToPythonAnnotation(typeText: string): string | undefined {
  const trimmed = (typeText || '').trim();
  if (!trimmed) {
    return undefined;
  }
  const annotation = PYTHON_BUILTIN_TYPE_ANNOTATIONS[trimmed];
  if (!annotation || !BUILTIN_ANNOTATIONS.has(annotation)) {
    return undefined;
  }
  return annotation;
}

/**
 * Generates the method skeleton (4-space indent, same output shape as IDE-NAV-014, parameters
 * mapped from the def <Arg> types). body='pass' gives an empty body; body='raise' throws NotImplementedError.
 */
export function buildMethodStubCode(
  methodName: string,
  argTypes: string[],
  body: MethodStubBody
): string {
  const params = argTypes.map((typeText, index) => {
    const annotation = defArgTypeToPythonAnnotation(typeText);
    return annotation ? `arg${index}: ${annotation}` : `arg${index}`;
  });
  const signature = params.length > 0 ? `self, ${params.join(', ')}` : 'self';
  const bodyLine = body === 'raise' ? '        raise NotImplementedError' : '        pass';
  return `    def ${methodName}(${signature}):\n${bodyLine}\n`;
}

/** Record of a def method missing its implementation (from the entityMapping query face) */
export interface DefMethodGap {
  name: string;
  /** 1-based line number (the def method declaration line) */
  line: number;
  section: string;
  declaredArgs: string[];
  ownerName: string;
  ownerFile: string;
  /**
   * C-19-MRO: class names along the inheritance chain the MRO arm already checked (MRO order,
   * including the owner itself). Attached only when the arm took effect and the chain has no
   * implementation (the note lists only the genuinely checked chain); when the arm did not take
   * effect (injection missing / chain unresolvable) it is omitted and the diagnostic keeps its
   * current criteria.
   */
  mroChainClassNames?: string[];
}

/** Missing-implementation diagnostic items (pure data; the wiring side converts to vscode.Diagnostic) */
export interface DefMethodMissingItem {
  message: string;
  /** 0-based byte offset and method-name length (diagnostic location) */
  startOffset: number;
  endOffset: number;
  related: { targetFile: string; label: string };
}

const SECTION_LABELS: Record<string, string> = {
  BaseMethods: 'base',
  CellMethods: 'cell',
  ClientMethods: 'client'
};

const basenameOf = (filePath: string): string => filePath.split(/[\\/]/).pop() || filePath;

/**
 * Diagnostics for def methods missing implementations (pure function): given the def source text
 * and the missing-implementation records, locates each method name's byte range and assembles the
 * message and related targets. The method name is located within its declaration line (first
 * `<name` occurrence); falls back to the whole line range when not found.
 */
export function collectDefMethodMissingItems(
  defText: string,
  gaps: DefMethodGap[]
): DefMethodMissingItem[] {
  if (gaps.length === 0) {
    return [];
  }
  const lineStarts = computeLineStarts(defText);
  const items: DefMethodMissingItem[] = [];
  for (const gap of gaps) {
    const lineIndex = gap.line - 1;
    if (lineIndex < 0 || lineIndex >= lineStarts.length) {
      continue;
    }
    const lineStart = lineStarts[lineIndex];
    const lineEnd = lineStarts[lineIndex + 1] ?? defText.length;
    const sectionLabel = SECTION_LABELS[gap.section] ?? gap.section;
    const fileBase = basenameOf(gap.ownerFile);
    // C-19-MRO: when the arm checked the inheritance chain and found no implementation, note the checked chain (parents also lack implementations),
    // chain class names in MRO order; when the arm did not take effect the message stays byte-identical to the old criteria.
    const mroNote =
      gap.mroChainClassNames && gap.mroChainClassNames.length > 0
        ? `;继承链 ${gap.mroChainClassNames.join(' → ')} 亦无实现`
        : '';
    const message =
      `方法 ${gap.name} 声明于 ${sectionLabel} 段,但实体类 ${gap.ownerName} 的 ` +
      `Python 脚本未实现(目标 ${fileBase} 无 def ${gap.name}${mroNote})——运行时调用无处理函数,` +
      `可一键生成实现骨架`;
    const match = new RegExp(`<${escapeRegExp(gap.name)}[\\s/>]`).exec(
      defText.slice(lineStart, lineEnd)
    );
    const nameStart = match ? lineStart + match.index + 1 : lineStart;
    const nameEnd = match ? nameStart + gap.name.length : lineEnd;
    items.push({
      message,
      startOffset: nameStart,
      endOffset: nameEnd,
      related: {
        targetFile: gap.ownerFile,
        label: `实体类 ${gap.ownerName}(${fileBase})`
      }
    });
  }
  return items;
}

/** Reverse record: a Python entity-class method with no declaration in the def (off by default) */
export interface PythonMethodNotInDefGap {
  methodName: string;
  line: number;
  character: number;
}

/** Reverse diagnostic item (located on the Python method line) */
export interface PythonMethodNotInDefItem {
  message: string;
  line: number;
  character: number;
  /** Method name length (0-based) */
  length: number;
}

export function collectPythonMethodNotInDefItems(
  gaps: PythonMethodNotInDefGap[]
): PythonMethodNotInDefItem[] {
  return gaps.map(gap => ({
    message:
      `方法 ${gap.methodName} 在实体类 Python 脚本中已实现,但对应 .def 未声明——` +
      `引擎不识别该 RPC(仅当 def 声明才可被调用方远程触发)`,
    line: gap.line,
    character: gap.character,
    length: gap.methodName.length
  }));
}

function computeLineStarts(text: string): number[] {
  const starts: number[] = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\n') {
      starts.push(i + 1);
    }
  }
  return starts;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
