/**
 * CFG-HOVER-FIX-002 config data member-chain type direct-read (pure core,
 * zero IO): hovering hp in `Config.MOBILES[0].hp` or the key name in
 * `TABLE['k'].hp` walks the chain through ConfigSchemaEntry's direct-read
 * typeText to resolve the member type. All types come from
 * collectConfigSchema's literal direct-read (not inference): binding
 * typeText = literal inference; class typeText = `field: type` joined by
 * commas; this module only walks the algebra and invents no types.
 *
 * Root resolution has two shapes: (1) a direct entry-name match
 * (binding/class); (2) a module root — the chain's first identifier is a
 * module name in the config directory (file basename), and the `.attr` step
 * = the same-named entry inside that module (the excel-generated
 * `Config.MOBILES` shape).
 */

export interface MemberChainStep {
  kind: 'attr' | 'subscript';
  /** The attr step: a property name */
  name?: string;
  /** The subscript step: the literal key's raw text (quotes stripped, when statically known) */
  key?: string;
}

export interface MemberChainQuery {
  root: string;
  steps: MemberChainStep[];
  /** The hover target: the chain's trailing attr, or a dict string key (the excel-generated subscript direct-read) */
  target: { kind: 'attr'; name: string } | { kind: 'dict-key'; key: string };
}

export interface MemberChainResolution {
  /** The target member's direct-read type text; class references render as `Name(field...)` */
  typeText: string;
  /** The root entry (for showing the definition location) */
  rootName: string;
  rootFile: string;
  rootLine: number;
}

/** The input dependency face (shared by tests and providers; the entry shape is ConfigSchemaEntry) */
export interface ChainSchemaEntry {
  name: string;
  kind: 'class' | 'binding';
  typeText: string;
  file: string;
  line: number;
}

/** Type shapes: a top-level bracket-aware split (nested list[dict[...]] keeps its shape); the bracket generic form
 * (the same source as inferLiteralType's typeText: `dict[str, int]`/`list[T]`/`set[T]`) */
export function parseTypeShape(typeText: string):
  | { shape: 'dict'; key: string; value: string }
  | { shape: 'list'; elem: string }
  | { shape: 'set'; elem: string }
  | { shape: 'name'; name: string }
  | { shape: 'scalar' } {
  const text = typeText.trim();
  const lt = text.indexOf('[');
  if (lt < 0 || !text.endsWith(']')) {
    return /^[A-Za-z_]\w*$/.test(text) ? { shape: 'name', name: text } : { shape: 'scalar' };
  }
  const head = text.slice(0, lt).trim();
  const inner = text.slice(lt + 1, -1);
  const topComma = findTopLevelComma(inner);
  if (head === 'dict' && topComma >= 0) {
    return { shape: 'dict', key: inner.slice(0, topComma).trim(), value: inner.slice(topComma + 1).trim() };
  }
  if (head === 'list') {
    return { shape: 'list', elem: inner.trim() };
  }
  if (head === 'set') {
    return { shape: 'set', elem: inner.trim() };
  }
  return { shape: 'scalar' };
}

function findTopLevelComma(text: string): number {
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === '<' || c === '[' || c === '(') {
      depth += 1;
    } else if (c === '>' || c === ']' || c === ')') {
      depth -= 1;
    } else if (c === ',' && depth === 0) {
      return i;
    }
  }
  return -1;
}

/** A class entry's typeText (`hp: int, name: str`) -> a field-name-to-type table */
export function parseClassFieldTypes(typeText: string): Map<string, string> {
  const out = new Map<string, string>();
  const parts = typeText.split(',');
  for (const part of parts) {
    const m = /^\s*([A-Za-z_]\w*)\s*:\s*(.+?)\s*$/.exec(part);
    if (m) {
      out.set(m[1], m[2]);
    }
  }
  return out;
}

const basenameOf = (file: string): string => {
  const segs = file.split('/');
  const last = segs[segs.length - 1];
  return last.endsWith('.py') ? last.slice(0, -3) : last;
};

/** Common dict/list/set method names: the attr direct-read face stays out of them (excel-generated property-style access
 * collides with method names like `.get`; guards against false hits) */
const CONTAINER_METHOD_NAMES = new Set([
  'get', 'keys', 'values', 'items', 'pop', 'popitem', 'setdefault', 'update',
  'copy', 'clear', 'fromkeys', 'append', 'extend', 'insert', 'remove', 'sort',
  'reverse', 'index', 'count', 'add', 'discard', 'union', 'difference',
  'intersection', 'symmetric_difference'
]);

interface ClassNode {
  kind: 'class';
  entry: ChainSchemaEntry;
}
interface TypeNode {
  kind: 'type';
  typeText: string;
}
type ChainNode = ClassNode | TypeNode;

/** Extracts a member-chain query from the line prefix; when no chain forms (no `.`/`['` prefix at the hover point) returns null */
export function extractMemberChainQuery(
  line: string,
  wordStart: number,
  word: string
): MemberChainQuery | null {
  const before = line.slice(0, wordStart);
  // Target shape one: a trailing attr — the prefix ends at a `.`
  const attrMatch = /([A-Za-z_]\w*)((?:\s*\.\s*[A-Za-z_]\w*|\s*\[[^\][]*\])*)\s*\.\s*$/.exec(before);
  // Target shape two: a dict string key — the prefix ends at `['` or `["`
  const keyMatch = /([A-Za-z_]\w*)((?:\s*\.\s*[A-Za-z_]\w*|\s*\[[^\][]*\])*)\s*\[\s*['"]$/.exec(before);
  const match = attrMatch ?? keyMatch;
  if (!match) {
    return null;
  }
  // The chain head must be a standalone identifier (the previous character must not be a word character/`.`/`]` — that would mean what matched
  // is not the real root, e.g. `a.b.hp` should root at a, not a middle segment; the regex's leftmost match already guarantees this, so here we only
  // refuse shapes where the prefix hugs tightly, like `x_config.` where the match start lands mid-identifier)
  const prev = before[match.index - 1];
  if (prev && /[\w.$]/.test(prev)) {
    return null;
  }
  const steps = parseStepText(match[2] ?? '');
  if (keyMatch && !attrMatch) {
    return { root: match[1], steps, target: { kind: 'dict-key', key: word } };
  }
  return { root: match[1], steps, target: { kind: 'attr', name: word } };
}

function parseStepText(text: string): MemberChainStep[] {
  const steps: MemberChainStep[] = [];
  const re = /\s*\.\s*([A-Za-z_]\w*)|\s*\[([^\][]*)\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m[1] !== undefined) {
      steps.push({ kind: 'attr', name: m[1] });
    } else {
      const raw = m[2].trim();
      const key = /^['"](.*)['"]$/.exec(raw)?.[1];
      steps.push(key !== undefined ? { kind: 'subscript', key } : { kind: 'subscript' });
    }
  }
  return steps;
}

/**
 * Walks the chain to resolve the target member's type. A hit returns the
 * direct-read typeText plus the root entry's location; any step landing
 * empty (unknown member/method name/unsupported shape) returns null — the
 * provider face produces nothing and never competes with other hover faces.
 */
export function resolveConfigMemberChain(
  query: MemberChainQuery,
  entries: readonly ChainSchemaEntry[]
): MemberChainResolution | null {
  let node = resolveRootNode(query.root, entries);
  if (!node) {
    return null;
  }
  const rootEntry = node.kind === 'class' ? node.entry : rootBindingEntry(query.root, entries);
  if (!rootEntry) {
    return null;
  }
  const path: string[] = [query.root];
  for (const step of query.steps) {
    const next = walkStep(node, step, entries, path);
    if (!next) {
      return null;
    }
    node = next;
  }
  const typeText = resolveTarget(node, query.target, entries, path);
  if (typeText === null) {
    return null;
  }
  return { typeText, rootName: rootEntry.name, rootFile: rootEntry.file, rootLine: rootEntry.line };
}

function resolveRootNode(root: string, entries: readonly ChainSchemaEntry[]): ChainNode | null {
  const byName = entries.find(e => e.name === root);
  if (byName) {
    return byName.kind === 'class' ? { kind: 'class', entry: byName } : { kind: 'type', typeText: byName.typeText };
  }
  // Module root: the chain head = a config-directory module name (file basename); a zero-step direct target is
  // handled by resolveTarget (an attr target on the module = the same-named entry inside that module)
  return { kind: 'type', typeText: `#module:${root}` };
}

function rootBindingEntry(root: string, entries: readonly ChainSchemaEntry[]): ChainSchemaEntry | null {
  return entries.find(e => e.name === root) ?? moduleProxyEntry(root, entries, '');
}

function moduleProxyEntry(root: string, entries: readonly ChainSchemaEntry[], attr: string): ChainSchemaEntry | null {
  const inModule = entries.filter(e => basenameOf(e.file) === root);
  if (inModule.length === 0) {
    return null;
  }
  if (attr) {
    return inModule.find(e => e.name === attr) ?? null;
  }
  // The module root itself: the display spot takes the module's first entry (a pointer to the defining file)
  return inModule[0];
}

function walkStep(
  node: ChainNode,
  step: MemberChainStep,
  entries: readonly ChainSchemaEntry[],
  path: string[]
): ChainNode | null {
  if (step.kind === 'subscript') {
    path.push(`[${step.key ?? ''}]`);
    if (node.kind === 'class') {
      return null;
    }
    const shape = parseTypeShape(node.typeText);
    if (shape.shape === 'list') {
      return { kind: 'type', typeText: shape.elem };
    }
    if (shape.shape === 'dict') {
      return { kind: 'type', typeText: shape.value };
    }
    return null;
  }
  // The attr step
  path.push(`.${step.name}`);
  if (node.kind === 'class') {
    const fieldType = parseClassFieldTypes(node.entry.typeText).get(step.name!);
    if (fieldType === undefined) {
      return null;
    }
    const asClass = entries.find(e => e.kind === 'class' && e.name === fieldType);
    return asClass ? { kind: 'class', entry: asClass } : { kind: 'type', typeText: fieldType };
  }
  const text = node.typeText;
  if (text.startsWith('#module:')) {
    // module.attr = the same-named entry inside that module
    const mod = text.slice('#module:'.length);
    const attrEntry = moduleProxyEntry(mod, entries, step.name!);
    if (!attrEntry) {
      return null;
    }
    return attrEntry.kind === 'class'
      ? { kind: 'class', entry: attrEntry }
      : { kind: 'type', typeText: attrEntry.typeText };
  }
  const shape = parseTypeShape(text);
  if (shape.shape === 'name') {
    const asClass = entries.find(e => e.kind === 'class' && e.name === shape.name);
    if (asClass) {
      const fieldType = parseClassFieldTypes(asClass.typeText).get(step.name!);
      if (fieldType === undefined) {
        return null;
      }
      return { kind: 'type', typeText: fieldType };
    }
  }
  // Excel-generated property-style access: `.attr` on a dict[str, V] -> V (the key name is not in
  // the typeText; a direct type read; container method names are excluded, so dict.get never false-hits)
  if (shape.shape === 'dict' && !CONTAINER_METHOD_NAMES.has(step.name!)) {
    return { kind: 'type', typeText: shape.value };
  }
  // Property access on list/set/scalars is unsupported — zero output
  return null;
}

function resolveTarget(
  node: ChainNode,
  target: MemberChainQuery['target'],
  entries: readonly ChainSchemaEntry[],
  path: string[]
): string | null {
  if (target.kind === 'dict-key') {
    path.push(`["${target.key}"]`);
    if (node.kind === 'class') {
      return null;
    }
    const shape = parseTypeShape(node.typeText);
    return shape.shape === 'dict' ? shape.value : null;
  }
  const pseudo: MemberChainStep = { kind: 'attr', name: target.name };
  const walked = walkStep(node, pseudo, entries, path);
  if (!walked) {
    return null;
  }
  if (walked.kind === 'class') {
    return `${walked.entry.name}(${walked.entry.typeText})`;
  }
  return walked.typeText;
}
