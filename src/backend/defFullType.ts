// RUST-136 increment (3): the TS production hover follows the Rust-side
// `**Full Type**` added surface.
// The algorithm mirrors expand_type_token / full_type_of_property in
// crates/kode-server/src/hover.rs (FULL_TYPE_MAX_DEPTH=3, the same guard
// constant), with the input surface swapped for the production snapshot:
// CustomTypeInfo entries from getEntityCustomTypesSnapshot replace the Rust
// root_types_table (types.xml declarations). The parity comparison source of
// truth remains tests/kodeHoverParity.test.ts (corpus-surface golden); this
// module only serves hover rendering and establishes no separate verdict.
// Pure logic: no vscode/fs dependency, type-only imports (from
// definitionWorkspace type-only, so there is no runtime cycle; same contract as
// definitionWorkspaceXml.ts).
import type { CustomTypeInfo, CustomTypeStructureNode } from '../definitionWorkspace';

/** Expansion depth guard: >= 3 levels keep the raw token (cycle/explosion guard; same constant as Rust) */
export const FULL_TYPE_MAX_DEPTH = 3;

export interface DefFullTypeField {
  name: string;
  /** First token of the <Type> direct text (same criteria as Rust type_name/directive) */
  directive: string;
  /** <of> element type of <Type> (Rust of_ref) */
  ofRef: string | null;
}

export interface DefFullTypeDecl {
  kind: 'fixedDict' | 'array' | 'builtin';
  fields: DefFullTypeField[];
  element: string | null;
}

const firstToken = (value: string | null | undefined): string | null => {
  const head = (value ?? '').trim().split(/\s+/)[0];
  return head || null;
};

/** First token of the inlined child element of the structure tree (<of> element type); null without that child */
const structureChildToken = (
  structure: CustomTypeStructureNode | undefined,
  tag: string
): string | null => {
  const child = structure?.children.find(candidate => candidate.tag === tag);
  if (!child) {
    return null;
  }
  return firstToken(child.value.rawValue) ?? firstToken(child.value.name);
};

/** Declaration entry -> expansion table entry; FIXED_DICT fields restored to document order by raw line number
 * (the snapshot's parseCustomTypeProperties sorts by name with localeCompare, diverging from Rust document order) */
const toFullTypeDecl = (info: CustomTypeInfo): DefFullTypeDecl => {
  const directive = firstToken(info.structure.name) ?? firstToken(info.aliasType) ?? '';
  if (directive === 'FIXED_DICT') {
    return {
      kind: 'fixedDict',
      fields: info.properties
        .filter(property => property.typeStructure !== undefined)
        .sort((left, right) => left.line - right.line)
        .map(property => ({
          name: property.name,
          directive: firstToken(property.typeName) ?? '',
          ofRef: structureChildToken(property.typeStructure, 'of')
        })),
      element: null
    };
  }
  if (directive === 'ARRAY') {
    // remainder = attribute-style <of> fallback: Rust parse_types falls back to the `of` attribute when the <of> element is missing,
    // while the snapshot rawValue merges only text and rendered children, attributes do not enter the value -> an attribute-style ARRAY
    // expands to the raw token on this face (no Full Type line rendered), honest, no guessing.
    return {
      kind: 'array',
      fields: [],
      element: structureChildToken(info.structure, 'of')
    };
  }
  return { kind: 'builtin', fields: [], element: null };
};

/** types.xml declaration table inside the root: alias.xml entries are not included (Rust root_types_table reads only
 * types_files); the first same-named entry wins (same criteria as BTreeMap entry/or_insert) */
export function buildDefFullTypeTable(entries: readonly CustomTypeInfo[]): Map<string, DefFullTypeDecl> {
  const table = new Map<string, DefFullTypeDecl>();
  for (const info of entries) {
    const fileName = info.filePath.split(/[/\\]/).pop()?.toLowerCase() ?? '';
    if (fileName === 'alias.xml') {
      continue;
    }
    if (!table.has(info.name)) {
      table.set(info.name, toFullTypeDecl(info));
    }
  }
  return table;
}

/** FD key field display: ARRAY fields go through <of> element expansion (no of = `ARRAY`),
 * other tokens expand directly (depth reuses the caller's already +1 level).
 * remainder = the parity mirror tests/kodeHoverParity.test.ts expands fields at this level's depth (Rust uses
 * depth+1); the two agree before the guard level (>= 3 levels of nesting); this module follows the Rust production criteria */
function expandDefTypeField(
  table: Map<string, DefFullTypeDecl>,
  field: DefFullTypeField,
  depth: number
): string {
  if (field.directive === 'ARRAY') {
    return field.ofRef
      ? `ARRAY<${expandDefTypeToken(table, field.ofRef, depth + 1)}>`
      : 'ARRAY';
  }
  return expandDefTypeToken(table, field.directive, depth);
}

/** Token expanded recursively through the declaration table: FD -> `FIXED_DICT { name: display, ... }`, ARRAY ->
 * `ARRAY<expanded>`; builtin / absent / empty FIXED_DICT / ARRAY without of / depth >= guard -> raw token */
export function expandDefTypeToken(
  table: Map<string, DefFullTypeDecl>,
  token: string,
  depth: number
): string {
  if (depth >= FULL_TYPE_MAX_DEPTH) {
    return token;
  }
  const decl = table.get(token);
  if (!decl || decl.kind === 'builtin') {
    return token;
  }
  if (decl.kind === 'array') {
    const element = decl.element;
    return element
      ? `ARRAY<${expandDefTypeToken(table, element, depth + 1)}>`
      : token;
  }
  if (decl.fields.length === 0) {
    return token;
  }
  const inner = decl.fields
    .map(field => `${field.name}: ${expandDefTypeField(table, field, depth + 1)}`)
    .join(', ');
  return `FIXED_DICT { ${inner} }`;
}

/** def property face: ARRAY directives go through <of> expansion; expansion = raw -> null (line not rendered) */
export function fullTypeOfDefProperty(
  table: Map<string, DefFullTypeDecl>,
  token: string | null | undefined,
  ofRef: string | null | undefined
): string | null {
  const head = firstToken(token);
  if (!head) {
    return null;
  }
  let expanded: string | null;
  if (head === 'ARRAY') {
    const of = firstToken(ofRef);
    expanded = of ? `ARRAY<${expandDefTypeToken(table, of, 1)}>` : null;
  } else {
    expanded = expandDefTypeToken(table, head, 0);
  }
  return expanded !== null && expanded !== head ? expanded : null;
}

/** Type declaration body face (types.xml declaration line): expansion = original name -> null */
export function fullTypeOfDefDeclaration(
  table: Map<string, DefFullTypeDecl>,
  name: string
): string | null {
  const expanded = expandDefTypeToken(table, name, 0);
  return expanded === name ? null : expanded;
}

// ---- root-keyed cache: same entries reference of the snapshot = table reused (hover calls do not recompute) ----

const EMPTY_TABLE: Map<string, DefFullTypeDecl> = Object.freeze(new Map());

interface TableSlot {
  entries: readonly CustomTypeInfo[];
  table: Map<string, DefFullTypeDecl>;
}

const tableSlots = new Map<string, TableSlot>();

/** Expansion table per workspace root; recomputed when the entries reference changes generation (snapshot rebuilt) */
export function defFullTypeTable(
  workspaceRoot: string,
  entries: readonly CustomTypeInfo[]
): Map<string, DefFullTypeDecl> {
  if (!workspaceRoot) {
    return EMPTY_TABLE;
  }
  const slot = tableSlots.get(workspaceRoot);
  if (slot && slot.entries === entries) {
    return slot.table;
  }
  const table = buildDefFullTypeTable(entries);
  tableSlots.set(workspaceRoot, { entries, table });
  return table;
}

/** Test teardown: clear the root-keyed table cache (no cross-case reference residue) */
export function resetDefFullTypeTables(): void {
  tableSlots.clear();
}
