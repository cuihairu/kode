// KODE-ENTITYFLOW-001: entity-typed variable bindings from creation APIs
// (pure core, zero vscode / zero IO).
//
// The KBEngine scripting flow loses the entity class at creation:
//   avatar = KBEngine.createEntity("Avatar")
//   avatar.reqAttack(...)      # receiver type should be Avatar
//   heal(avatar)               # argument type should be Avatar
// This module extracts the bindings behind those faces:
//   x = KBEngine.<createApi>("Type")   → x: Type (a create binding)
//   y = x                              → one-level alias (resolved at query
//   time, ≤2 hops, cycles guarded, latest binding before the query line wins)
// API list mirrors entityCreateCallSites.ENTITY_TYPE_ARG_APIS (that module
// pulls fs/vscode-heavy dependencies, so the list is duplicated here and
// parity-pinned by tests/entityFlowCore.test.ts). Non-literal entityType
// (variable / f-string / call) is never claimed, same stance as
// entityCreateCallSites; from-imported createEntity aliases stay unknown.
//
// Used by two faces: CALLARG argument typing (bare-name entity args) and the
// entity-receiver hover (avatar.reqAttack / avatar itself).

/** API family whose first argument is an entity TYPE NAME (parity source:
 * entityCreateCallSites.ENTITY_TYPE_ARG_APIS). */
export const ENTITY_CREATE_APIS: readonly string[] = [
  'createEntity',
  'createEntityLocally',
  'createEntityAnywhere',
  'createEntityRemotely',
  'createEntityFromDBID',
  'createEntityAnywhereFromDBID',
  'createEntityRemotelyFromDBID'
];

export interface EntityBinding {
  /** The bound variable name (bare identifier). */
  name: string;
  /** Entity class name (`Avatar`); null only when kind==='alias' and the
   * target is not yet resolved (aliases resolve at query time). */
  entityType: string | null;
  /** 0-based line of the binding statement. */
  line: number;
  kind: 'create' | 'alias';
  /** Alias only: the source variable name. */
  aliasOf?: string;
}

const CREATE_ASSIGN_PATTERN =
  /^\s*([A-Za-z_]\w*)\s*=\s*KBEngine\.([A-Za-z_]\w*)\s*\(\s*(["'])([A-Za-z_]\w*)\3/;
const ALIAS_ASSIGN_PATTERN = /^\s*([A-Za-z_]\w*)\s*=\s*([A-Za-z_]\w*)\s*$/;
const API_SET = new Set(ENTITY_CREATE_APIS);

/** Scan one document's text for create/alias bindings. Lines whose first
 * code position is masked (comments/strings) are skipped by the caller's
 * mask; here we test the full line span for being real code. */
export function extractEntityBindings(
  text: string,
  mask: Uint8Array,
  lineStarts: number[]
): EntityBinding[] {
  const bindings: EntityBinding[] = [];
  const lines = text.split(/\r?\n/);
  for (let line = 0; line < lines.length; line += 1) {
    const lineText = lines[line];
    const lineOffset = lineStarts[line] ?? 0;
    let firstCode = -1;
    for (let column = 0; column < lineText.length; column += 1) {
      if (lineText[column] !== ' ' && lineText[column] !== '\t') {
        firstCode = column;
        break;
      }
    }
    if (firstCode < 0 || mask[lineOffset + firstCode] !== 0) {
      continue; // blank / comment-only line
    }
    const create = CREATE_ASSIGN_PATTERN.exec(lineText);
    if (create && API_SET.has(create[2])) {
      bindings.push({
        name: create[1],
        entityType: create[4],
        line,
        kind: 'create'
      });
      continue;
    }
    const alias = ALIAS_ASSIGN_PATTERN.exec(lineText);
    if (alias && alias[1] !== alias[2]) {
      bindings.push({ name: alias[1], entityType: null, line, kind: 'alias', aliasOf: alias[2] });
    }
  }
  return bindings;
}

/** Resolve a variable's entity type at a line: latest binding at or before
 * the line wins (rebinding overrides; the declaration line itself counts),
 * aliases followed up to 2 hops with a cycle guard. Unknown / non-entity
 * names return null, never guessed. */
export function entityTypeOfName(
  bindings: readonly EntityBinding[],
  name: string,
  line: number,
  depth = 0
): string | null {
  if (depth > 2) {
    return null; // alias chain too deep: honest unknown
  }
  const binding = [...bindings]
    .filter(candidate => candidate.name === name && candidate.line <= line)
    .sort((a, b) => a.line - b.line)
    .pop();
  if (!binding) {
    return null;
  }
  if (binding.kind === 'create') {
    return binding.entityType;
  }
  return binding.aliasOf ? entityTypeOfName(bindings, binding.aliasOf, binding.line, depth + 1) : null;
}

/** `KBEngine.<createApi>("Type")` inline expression → Type (used for entity
 * arguments passed directly as creation calls: heal(KBEngine.createEntity("Avatar"))). */
export function entityTypeOfCreateExpression(expression: string): string | null {
  const match = /^\s*KBEngine\.([A-Za-z_]\w*)\s*\(\s*(["'])([A-Za-z_]\w*)\2/.exec(expression);
  return match && API_SET.has(match[1]) ? match[3] : null;
}
