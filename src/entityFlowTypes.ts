// KODE-ENTITYFLOW-001: entity receiver resolution for the hover face.
//
// `avatar.reqAttack` should resolve to Avatar's def method even though the
// receiver is "just a variable". Resolution is two-armed and honest:
//   ① creation bindings in this file (x = KBEngine.createEntity("Avatar"),
//     one-level aliases, latest binding before the line wins);
//   ② CALLARG-inferred parameter types: `def heal(target)` with every call
//     site passing an Avatar → target is a candidate entity class (a single
//     merged type, bare identifier shape, not a builtin/literal type).
// Anything else (multiple merged types, literal types, unknown names) stays
// unresolved — the ordinary hover chain answers instead, never a guess.
import {
  buildPythonCodeMask
} from './backend/globalDataIndexCore';
import {
  entityTypeOfName,
  extractEntityBindings,
  type EntityBinding
} from './backend/entityFlowCore';
import { getCallArgTypeStore } from './callArgTypes';

export interface EntityFlowDocumentLike {
  uri: { fsPath: string };
  version: number;
  getText(): string;
}

interface BindingEntry {
  version: number;
  bindings: EntityBinding[];
}

const bindingCache = new Map<string, BindingEntry>();
const fileKey = (fsPath: string): string => fsPath.replace(/\\/g, '/');

function bindingsForDocument(document: EntityFlowDocumentLike): EntityBinding[] {
  const key = fileKey(document.uri.fsPath);
  const cached = bindingCache.get(key);
  if (cached && cached.version === document.version) {
    return cached.bindings;
  }
  const text = document.getText();
  const lineStarts: number[] = [0];
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '\n') {
      lineStarts.push(index + 1);
    }
  }
  const bindings = extractEntityBindings(text, buildPythonCodeMask(text), lineStarts);
  bindingCache.set(key, { version: document.version, bindings });
  return bindings;
}

/** Literal/builtin types are never entity classes (CALLARG literals). */
const NON_ENTITY_TYPE_NAMES = new Set([
  'int', 'float', 'str', 'bool', 'None', 'bytes', 'list', 'dict', 'set', 'tuple', 'Any'
]);

function isEntityClassCandidate(type: string): boolean {
  return /^[A-Za-z_]\w*$/.test(type) && !NON_ENTITY_TYPE_NAMES.has(type);
}

/** Resolve a variable/parameter's entity class at a line (see file header). */
export function resolveEntityTypeOfName(
  document: EntityFlowDocumentLike,
  name: string,
  line: number
): string | null {
  const direct = entityTypeOfName(bindingsForDocument(document), name, line);
  if (direct) {
    return direct;
  }
  // parameter arm: nearest def above the line that declares this parameter
  const store = getCallArgTypeStore();
  const analysis = store.syncDocument(document);
  const fn = [...analysis.functions]
    .filter(candidate => candidate.line < line)
    .sort((a, b) => a.line - b.line)
    .pop();
  const param = fn?.params.find(candidate => candidate.name === name);
  if (!fn || !param) {
    return null;
  }
  const query = store.queryParameterAt(document, param.line, param.nameStart);
  if (!query || query.types.length !== 1) {
    return null;
  }
  return isEntityClassCandidate(query.types[0]) ? query.types[0] : null;
}

/** Test-only: drop the per-document binding cache. */
export function resetEntityFlowBindingsForTests(): void {
  bindingCache.clear();
}
