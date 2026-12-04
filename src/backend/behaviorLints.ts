/**
 * C-23 delivery (2): the first batch of behavior-knowledge lint rules (wired into the existing
 * diagnostics system). All three rules are pure functions (masked text + optional parsing); message
 * text and "rationale" come from the structured entries in src/behaviorKnowledge.ts (single source
 * of truth, same source as the hover notes):
 *
 * 1. fixed-dict-nested-mutation: assigning a FIXED_DICT property's sub-key only mutates the local
 *    pyDict_ (fixeddict.cpp:272 mp_ass_subscript has no owner-notification face) and never
 *    triggers property sync; only top-level assignment goes through sync -> warning + the
 *    whole-reassignment idiom CodeAction (delivery (2)); the type verdict reuses the type graph
 *    (getCustomTypeInfos aliasType===FIXED_DICT_TYPE_NAME, the same verdict as pythonTypeStubs,
 *    no second mapping).
 * 2. destroyed-entity-reference: an entity reference (self) registered into a module-level container
 *    with no onDestroy removal (the KB memory topic: garbages/3600s leak) -> warning.
 * 3. timer-leak-on-destroy: a module-level KBEngine.addTimer(interval, repeat,
 *    callback) with a self-bound callback (repeat != 0 literal) whose class's onDestroy has no
 *    KBEngine.delTimer -> warning. **Entity-level self.addTimer is never reported** — destroy()
 *    cancels everything (cellapp/entity.cpp:4002); reporting it would be a false positive running
 *    opposite to the knowledge baseline.
 *
 * Honest boundaries (no guessing, never silently claiming full coverage):
 * - Rule 1 only takes the single-line `self.<prop>[...] = / <op>=` direct form; local aliases
 *   (`d = self.p` then `d['k'] = v`) and cross-line subscripts are not detected.
 * - Rule 2 only takes same-file module-level container names (module-level `NAME =` assignments);
 *   imported containers/function-parameter containers are not detected; the removal statement must
 *   textually sit inside this class's onDestroy body.
 * - Rule 3 only takes the `KBEngine.addTimer(...)` dotted form; the `from KBEngine import
 *   addTimer` alias form and cross-line calls are not detected.
 */
import {
  behaviorEntryByCode,
  FIXED_DICT_NESTED_MUTATION_CODE,
  DESTROYED_ENTITY_REFERENCE_CODE,
  TIMER_LEAK_ON_DESTROY_CODE
} from './behaviorKnowledge';

/** Stable diagnostic codes (same source as the knowledge entries; consumers (extension/tests) take them from this module) */
export {
  FIXED_DICT_NESTED_MUTATION_CODE,
  DESTROYED_ENTITY_REFERENCE_CODE,
  TIMER_LEAK_ON_DESTROY_CODE
} from './behaviorKnowledge';
import type { PropertyDefinitionInfo } from '../entityMapping';
import type { CustomTypeInfo } from '../definitionWorkspace';
import type { ParsedPythonFile } from './pythonParser';
import { maskPythonNonCode } from './pythonLexicalMask';
import { parsePythonFile } from './pythonParser';
import { FIXED_DICT_TYPE_NAME } from './kbengineMetadata';

/** A behavior lint diagnostic item (pure data; the extension side converts to vscode.Diagnostic) */
export interface BehaviorLintFinding {
  /** 0-based line */
  line: number;
  /** 0-based column (token start) */
  character: number;
  /** The token length (the diagnostic range width) */
  length: number;
  /** Stable code (same source as the knowledge entry's detection.code) */
  code: string;
  message: string;
}

/** Entry-driven message (the phenomenon + the correct idiom + the rationale; same source as the hover notes) */
function findingMessage(code: string, subject: string): string {
  const entry = behaviorEntryByCode(code);
  if (!entry) {
    return subject;
  }
  return `${subject}:${entry.symptomZh}。正确姿势:${entry.fixZh}。(依据:${entry.sources.join('; ')})`;
}

const COMMENT_ONLY = /^\s*(#.*)?$/;

/** Top-level (bracket depth 0) comma split (argument splitting; strings in the masked line are already blanked) */
function splitTopLevelArgs(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (char === '(' || char === '[' || char === '{') { depth += 1; continue; }
    if (char === ')' || char === ']' || char === '}') { depth = Math.max(0, depth - 1); continue; }
    if (depth === 0 && char === ',') {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/** ---------------------------------------------------------------------
 * The FIXED_DICT root property name set: def properties whose direct textual type name
 * (unexpanded aliases) drills through the type graph (getCustomTypeInfos) down to
 * aliasType===FIXED_DICT_TYPE_NAME. Component slot members and FIXED_DICT sub-key entries
 * (propertyPath contains '.') never enter the set (each has its own access face).
 */
/** The verdict for a direct-text FIXED_DICT or a type-graph (alias) drill-down reaching FIXED_DICT (shared by hover/diagnostics) */
export function isFixedDictTypeName(
  typeName: string | null | undefined,
  customTypeInfos: readonly CustomTypeInfo[]
): boolean {
  const trimmed = typeName?.trim();
  if (!trimmed) { return false; }
  return trimmed === FIXED_DICT_TYPE_NAME
    || customTypeInfos.some(info => info.name === trimmed && info.aliasType === FIXED_DICT_TYPE_NAME);
}

export function fixedDictRootPropertyNames(
  properties: readonly PropertyDefinitionInfo[] | null | undefined,
  customTypeInfos: readonly CustomTypeInfo[]
): Set<string> {
  const byName = new Map(customTypeInfos.map(info => [info.name, info]));
  const names = new Set<string>();
  for (const property of properties ?? []) {
    const typeName = property.typeName?.trim();
    if (!typeName) { continue; }
    if (property.identity.componentSlotName) { continue; }
    if ((property.identity.propertyPath ?? '').includes('.')) { continue; }
    // Both a direct-text FIXED_DICT (no alias taken) and a type-graph drill-down to an aliasType FIXED_DICT hit
    if (typeName === FIXED_DICT_TYPE_NAME || byName.get(typeName)?.aliasType === FIXED_DICT_TYPE_NAME) {
      names.add(property.identity.symbolName);
    }
  }
  return names;
}

/** Rule 1: `self.<FIXED_DICT property>[sub-key] = value` / `<op>=` (masked line, single-line form) */
const SELF_SUBSCRIPT_STORE = /\bself\.([A-Za-z_]\w*)\s*\[/g;
const AUGMENTED_ASSIGN = /^(?:\*\*|\/\/|>>|<<|[+\-*/%&|^])?=/;

/**
 * Consumes the whole subscript run starting at the first `[` (supports chained `['a']['b']`,
 * whitespace between segments) and returns the position after the last `]`; cross-line/unclosed
 * returns -1 (honest boundary: not detected).
 */
function consumeSubscriptChain(line: string, openIndex: number): number {
  let index = openIndex;
  let end = -1;
  while (index < line.length) {
    if (line[index] !== '[') { break; }
    let depth = 0;
    let closed = false;
    for (let j = index; j < line.length; j += 1) {
      const char = line[j];
      if (char === '[' || char === '(' || char === '{') { depth += 1; continue; }
      if (char === ']' || char === ')' || char === '}') {
        depth -= 1;
        if (depth === 0 && char === ']') { end = j + 1; closed = true; break; }
        if (depth <= 0 && char !== ']') { return -1; } // Malformed balance (internal brackets), give up
      }
    }
    if (!closed) { return -1; }
    index = end;
    while (index < line.length && /\s/.test(line[index])) { index += 1; }
  }
  return end;
}

export function computeFixedDictNestedMutationFindings(
  maskedText: string,
  fixedDictPropertyNames: ReadonlySet<string>
): BehaviorLintFinding[] {
  if (fixedDictPropertyNames.size === 0) { return []; }
  const findings: BehaviorLintFinding[] = [];
  const lines = maskedText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    SELF_SUBSCRIPT_STORE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = SELF_SUBSCRIPT_STORE.exec(line)) !== null) {
      const propertyName = match[1];
      if (!fixedDictPropertyNames.has(propertyName)) { continue; }
      const chainEnd = consumeSubscriptChain(line, match.index + match[0].length - 1);
      if (chainEnd === -1) { continue; }
      const after = line.slice(chainEnd);
      const assignment = /^\s*/.exec(after)![0].length;
      const rest = after.slice(assignment);
      const opMatch = AUGMENTED_ASSIGN.exec(rest);
      if (!opMatch || rest[opMatch[0].length] === '=') { continue; } // == comparison does not count
      findings.push({
        line: i,
        character: match.index + 5,
        length: propertyName.length,
        code: FIXED_DICT_NESTED_MUTATION_CODE,
        message: findingMessage(
          FIXED_DICT_NESTED_MUTATION_CODE,
          `FIXED_DICT 属性 \`${propertyName}\` 的子键赋值不会触发同步`
        )
      });
    }
  }
  return findings;
}

/** Method boundaries within a class body (0-based lines, tail inclusive): method lines ascending, capped by the next method line -1 up to the class body bound */
interface MethodSpan { startLine: number; endLine: number; name: string; }

function methodSpansOf(parsed: ParsedPythonFile): Array<{ classSpan: { startLine: number; endLine: number }; methods: MethodSpan[] }> {
  return parsed.classes.map(cls => {
    const starts = [...cls.methods.entries()]
      .map(([name, loc]) => ({ name, startLine: loc.line }))
      .sort((left, right) => left.startLine - right.startLine);
    return {
      classSpan: { startLine: cls.startLine, endLine: cls.endLine },
      methods: starts.map((entry, i) => ({
        name: entry.name,
        startLine: entry.startLine,
        endLine: i + 1 < starts.length ? starts[i + 1].startLine - 1 : cls.endLine - 1
      }))
    };
  });
}

/** Module-level container names: `NAME =` / `NAME: annotated =` assignment targets outside class bodies at indent 0 */
const MODULE_LEVEL_ASSIGN = /^([A-Za-z_]\w*)\s*(?::[^=\n]+)?=(?!=)/;

function moduleLevelContainerNames(maskedText: string, parsed: ParsedPythonFile): Set<string> {
  const names = new Set<string>();
  const lines = maskedText.split(/\r?\n/);
  const inClass = new Array<boolean>(lines.length).fill(false);
  for (const cls of parsed.classes) {
    for (let i = Math.max(0, cls.startLine); i < Math.min(lines.length, cls.endLine); i += 1) {
      inClass[i] = true;
    }
  }
  for (let i = 0; i < lines.length; i += 1) {
    if (inClass[i]) { continue; }
    const match = MODULE_LEVEL_ASSIGN.exec(lines[i]);
    if (match) { names.add(match[1]); }
  }
  return names;
}

/** Rule 2: `self` registered into a module-level container (append/add/insert/setdefault/subscript store) */
const REGISTER_CALL = /\b([A-Za-z_]\w*)\.(?:append|add|insert|setdefault|push)\(\s*self\b\s*[,)]/;
const REGISTER_SUBSCRIPT = /\b([A-Za-z_]\w*)\[[^\]\n]*\]\s*=(?!=)\s*self\s*$/;
/** Removal forms inside onDestroy: remove/discard/pop calls or del NAME[...] */
const removalPatterns = (name: string): RegExp[] => [
  new RegExp(`\\b${name}\\.(?:remove|discard|pop|removeEntity|unregister)\\s*\\(`),
  new RegExp(`^\\s*del\\s+${name}\\s*\\[`)
];

export function computeDestroyedEntityReferenceFindings(
  maskedText: string,
  parsed: ParsedPythonFile
): BehaviorLintFinding[] {
  const containerNames = moduleLevelContainerNames(maskedText, parsed);
  if (containerNames.size === 0) { return []; }
  const lines = maskedText.split(/\r?\n/);
  const findings: BehaviorLintFinding[] = [];
  for (const { methods } of methodSpansOf(parsed)) {
    // This class's registration lines (accounted per container name); removals inside onDestroy offset by name
    const registrations = new Map<string, Array<{ line: number; character: number }>>();
    let onDestroySpan: MethodSpan | undefined;
    for (const method of methods) {
      if (method.name === 'onDestroy') {
        onDestroySpan = method;
        continue;
      }
      for (let i = method.startLine; i <= method.endLine && i < lines.length; i += 1) {
        const text = lines[i];
        if (COMMENT_ONLY.test(text)) { continue; }
        // Not a global regex: the first registration form per line (multiple registrations on one line are exotic; a single reminder suffices)
        const call = REGISTER_CALL.exec(text);
        if (call && containerNames.has(call[1])) {
          const list = registrations.get(call[1]) ?? [];
          list.push({ line: i, character: call.index });
          registrations.set(call[1], list);
        }
        const subscript = REGISTER_SUBSCRIPT.exec(text);
        if (subscript && containerNames.has(subscript[1])) {
          const list = registrations.get(subscript[1]) ?? [];
          list.push({ line: i, character: subscript.index });
          registrations.set(subscript[1], list);
        }
      }
    }
    if (registrations.size === 0) { continue; }
    const removed = new Set<string>();
    if (onDestroySpan) {
      for (let i = onDestroySpan.startLine; i <= onDestroySpan.endLine && i < lines.length; i += 1) {
        const text = lines[i];
        for (const name of registrations.keys()) {
          if (removalPatterns(name).some(pattern => pattern.test(text))) {
            removed.add(name);
          }
        }
      }
    }
    for (const [name, sites] of registrations) {
      if (removed.has(name)) { continue; }
      for (const site of sites) {
        findings.push({
          line: site.line,
          character: site.character,
          length: name.length,
          code: DESTROYED_ENTITY_REFERENCE_CODE,
          message: findingMessage(
            DESTROYED_ENTITY_REFERENCE_CODE,
            `\`self\` 注册进模块级容器 \`${name}\` 而本类 \`onDestroy\` 未移除——已销毁实体会被持续持有`
          )
        });
      }
    }
  }
  return findings;
}

/** Rule 3: module-level KBEngine.addTimer self-bound callback leaks (entity-level self.addTimer is never reported) */
const KBENGINE_ADD_TIMER = /\bKBEngine\.addTimer\s*\(/g;
const SINGLE_SHOT_REPEAT = /^0(?:\.0+)?$/;

export function computeTimerLeakOnDestroyFindings(
  maskedText: string,
  parsed: ParsedPythonFile
): BehaviorLintFinding[] {
  const lines = maskedText.split(/\r?\n/);
  const findings: BehaviorLintFinding[] = [];
  const allSpans = methodSpansOf(parsed);
  KBENGINE_ADD_TIMER.lastIndex = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    let match: RegExpExecArray | null;
    KBENGINE_ADD_TIMER.lastIndex = 0;
    while ((match = KBENGINE_ADD_TIMER.exec(line)) !== null) {
      // Argument bracket balancing (this line only; cross-line calls are not detected, honest boundary)
      const argsOpen = match.index + match[0].length - 1;
      let depth = 0;
      let closeIndex = -1;
      for (let j = argsOpen; j < line.length; j += 1) {
        const char = line[j];
        if (char === '(' || char === '[' || char === '{') { depth += 1; continue; }
        if (char === ')' || char === ']' || char === '}') {
          depth -= 1;
          if (depth === 0) { closeIndex = j; break; }
        }
      }
      if (closeIndex === -1) { continue; }
      const args = splitTopLevelArgs(line.slice(argsOpen + 1, closeIndex));
      if (args.length < 2) { continue; }
      const repeatArg = args[1].trim();
      if (SINGLE_SHOT_REPEAT.test(repeatArg)) { continue; } // Fire-once self-releases
      const selfBound = args.some(arg => /\bself\.\w/.test(arg));
      if (!selfBound) { continue; }
      // A call site outside the class makes self binding invalid (staticmethod/module level); conservatively not reported
      const enclosingIndex = parsed.classes.findIndex(
        cls => i >= cls.startLine && i < cls.endLine
      );
      if (enclosingIndex === -1) { continue; }
      // A KBEngine.delTimer in this class's onDestroy counts as already managed
      const onDestroy = allSpans[enclosingIndex].methods.find(method => method.name === 'onDestroy');
      if (onDestroy) {
        let managed = false;
        for (let j = onDestroy.startLine; j <= onDestroy.endLine && j < lines.length; j += 1) {
          if (/\bKBEngine\.delTimer\s*\(/.test(lines[j])) { managed = true; break; }
        }
        if (managed) { continue; }
      }
      findings.push({
        line: i,
        character: match.index,
        length: 'KBEngine.addTimer'.length,
        code: TIMER_LEAK_ON_DESTROY_CODE,
        message: findingMessage(
          TIMER_LEAK_ON_DESTROY_CODE,
          '模块级 `KBEngine.addTimer` 自绑定回调(repeat≠0)且本类 `onDestroy` 未 `KBEngine.delTimer`'
        )
      });
    }
  }
  return findings;
}

/** The cheap pre-check for rules 2/3 (no hit means no parsing; a hit is what needs ParsedPythonFile) */
const DESTROYED_ENTITY_REFERENCE_HINT =
  /\.\s*(?:append|add|insert|setdefault|push)\s*\(\s*self\b|\[[^\]\n]*\]\s*=(?!=)\s*self\s*$/m;
const TIMER_LEAK_HINT = /\bKBEngine\.addTimer\s*\(/;

/** Lazy parse provider (the diagnostics entry passes in the shared parse; null = unavailable this round) */
export type BehaviorParsedProvider =
  | ParsedPythonFile
  | null
  | (() => ParsedPythonFile | null | Promise<ParsedPythonFile | null>);

/** The three rules' configuration switch defaults (mirrored in package.json; each rule independently switchable) */
export const BEHAVIOR_LINT_DIAGNOSTICS_ENABLED_DEFAULT = true;

export interface BehaviorLintOptions {
  /** Each of the three rules' switches (all on by default; the configuration face can turn each off — the acceptance criteria) */
  fixedDictNestedMutationEnabled?: boolean;
  destroyedEntityReferenceEnabled?: boolean;
  timerLeakOnDestroyEnabled?: boolean;
  /** The FIXED_DICT root property name set (rule 1; an empty set = no properties of that type, zero output) */
  fixedDictPropertyNames?: ReadonlySet<string>;
  /** The parse (rules 2/3 class/method boundaries); defaults to parsing parsePythonFile itself */
  parsed?: BehaviorParsedProvider;
}

/** Rules 2/3 need (on pre-check hits) the parse; always goes through here (lazy + nullable) */
async function resolveParsed(
  text: string,
  filePath: string,
  provider: BehaviorParsedProvider | undefined
): Promise<ParsedPythonFile | null> {
  if (typeof provider === 'function') { return provider(); }
  if (provider !== undefined) { return provider; }
  return parsePythonFile(text, filePath);
}

/**
 * The full behavior lint computation (all three rules at once, mask/parse shared). A null return =
 * parsing is unavailable this round AND rules 2/3 have pre-check hits (abort the round, never
 * publish partial results as full — the same abort semantics as receiverNone); when rules 2/3's
 * pre-checks are all empty there is no parse need, and rule 1 produces independently of parsing.
 */
export async function computeBehaviorLintFindingsAsync(
  text: string,
  filePath: string,
  options: BehaviorLintOptions = {}
): Promise<BehaviorLintFinding[] | null> {
  const {
    fixedDictNestedMutationEnabled = true,
    destroyedEntityReferenceEnabled = true,
    timerLeakOnDestroyEnabled = true,
    fixedDictPropertyNames = new Set<string>(),
    parsed
  } = options;
  const masked = maskPythonNonCode(text);
  const findings: BehaviorLintFinding[] = [];
  if (fixedDictNestedMutationEnabled) {
    findings.push(...computeFixedDictNestedMutationFindings(masked, fixedDictPropertyNames));
  }
  const destroyedHint = destroyedEntityReferenceEnabled
    && DESTROYED_ENTITY_REFERENCE_HINT.test(masked);
  const timerHint = timerLeakOnDestroyEnabled && TIMER_LEAK_HINT.test(masked);
  if (!destroyedHint && !timerHint) {
    return findings;
  }
  const resolved = await resolveParsed(text, filePath, parsed);
  if (!resolved) {
    // Parsing unavailable but candidate forms do exist: abort the whole round (never publish partial results as full)
    return null;
  }
  if (destroyedHint) {
    findings.push(...computeDestroyedEntityReferenceFindings(masked, resolved));
  }
  if (timerHint) {
    findings.push(...computeTimerLeakOnDestroyFindings(masked, resolved));
  }
  return findings;
}

/** ---------------------------------------------------------------------
 * The whole-reassignment idiom edit (delivery (2) CodeAction pure function):
 * `self.p['k'] = v` -> `_fd = self.p` / `_fd['k'] = v` / `self.p = _fd`
 * (only top-level assignment goes through sync — the engine semantics; the temp name `_fd`
 * and the line indentation are preserved verbatim).
 */
export interface FixedDictWholeReassignEdit {
  /** The replace start line (0-based, inclusive) */
  startLine: number;
  /** The replace end line (0-based, exclusive) */
  endLine: number;
  /** The replacement text (three lines, no trailing newline) */
  text: string;
}

// The repeated unit owns the leading whitespace only: a trailing `\s*` inside the
// loop would let adjacent iterations split one whitespace run two ways and back
// track exponentially. The single `\s*` after the group is trimmed from the
// captured suffix below, so the accepted language is unchanged.
const SUBSCRIPT_STORE_LINE = /^([ \t]*)(self\.[A-Za-z_]\w*)((?:\s*\[[^\]\n]*\])+)\s*(?:(\*\*|\/\/|>>|<<|[+\-*/%&|^]))?=(?!=)(.*)$/;

export function buildFixedDictWholeReassignEdit(
  text: string,
  line: number
): FixedDictWholeReassignEdit | null {
  if (!text || line < 0) { return null; }
  const lines = text.split(/\r?\n/);
  const source = lines[line];
  if (source === undefined || !source.trim()) { return null; }
  const match = SUBSCRIPT_STORE_LINE.exec(source);
  if (!match) { return null; }
  const [, indent, base, subscripts, operator, rhs] = match;
  const suffix = subscripts.replace(/\s+$/, '');
  const tail = rhs.trim();
  return {
    startLine: line,
    endLine: line + 1,
    text: [
      `${indent}_fd = ${base}`,
      `${indent}_fd${suffix} ${operator ?? ''}= ${tail}`,
      `${indent}${base} = _fd`
    ].join('\n')
  };
}
