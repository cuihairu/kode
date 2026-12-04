import { FIXED_DICT_TYPE_NAME } from './backend/kbengineMetadata';
/**
 * Composition-root derivation (the user's 2026-10-16 correction: "assuming
 * only the Avatar file is mixin-ed is wrong — the objects behind the fields
 * in an entities.xml file may all be mixin-ed; all of them need looking
 * up").
 *
 * Three inputs cross-referenced:
 *  - entities.xml: the entity list -> each entity is a composition root;
 *  - each entity's .def: the Parent chain / Interfaces / Components -> into
 *    that root's def-declared mixin list; Properties field types (ARRAY OF
 *    chains included) -> resolved through types.xml to the implementedBy
 *    field-object classes -> those object classes are composition roots too;
 *  - Python class inheritance is cross-referenced by the consumer
 *    (PythonClassIndex) with this table, yielding "which composition roots
 *    collect class X".
 *
 * This module is pure functions (file contents injected) for easy unit
 * testing; file enumeration lives on the PythonClassIndex side. The parsing
 * entry reuses defParser's XML parsing (defParser.ts:58 parseDefDocument).
 */

import {
  getDirectChildElement,
  getDirectChildElements,
  getElementText,
  getScalarChildValue,
  tryParseDefDocument,
  type DefElementNode
} from './backend/defParser';

/** The entity names of entities.xml (the root's direct element children; comments are text nodes and naturally excluded) */
export function parseEntityNames(content: string): string[] {
  const document = tryParseDefDocument(content);
  if (!document?.root) {
    return [];
  }
  return getDirectChildElements(document.root).map(element => element.name);
}

/** One entity .def's composition info: the parent chain, interfaces, components, field-type reference names */
export interface DefComposition {
  parent: string | null;
  interfaces: string[];
  components: string[];
  /** The type names referenced by <Type> in Properties (ARRAY elements collected via <of>; the 'ARRAY' literal is not) */
  fieldTypes: string[];
}

/** The interface tag's four spellings (the engine wraps them in <Interfaces>; batch 118's same criteria) */
const INTERFACE_TAG_NAMES = new Set(['interface', 'Interface', 'type', 'Type']);

/** <Type> node reference names: direct text + <of> child text; container literals stay out of the table */
function collectTypeReferences(typeNode: DefElementNode): string[] {
  const names: string[] = [];
  const direct = getElementText(typeNode)
    .split(/\s+/)
    .map(token => token.trim())
    .filter(token => token.length > 0);
  for (const token of direct) {
    if (token !== 'ARRAY' && token !== FIXED_DICT_TYPE_NAME) {
      names.push(token);
    }
  }
  for (const child of getDirectChildElements(typeNode)) {
    if (child.name === 'of') {
      const ofName = getElementText(child).trim();
      if (ofName) {
        names.push(ofName);
      }
    }
  }
  return names;
}

export function parseDefComposition(content: string): DefComposition | null {
  const document = tryParseDefDocument(content);
  if (!document?.root) {
    return null;
  }
  const root = document.root;
  const composition: DefComposition = { parent: null, interfaces: [], components: [], fieldTypes: [] };

  const parentNode = getDirectChildElement(root, 'Parent');
  if (parentNode) {
    const parentName = getElementText(parentNode).trim();
    if (parentName) {
      composition.parent = parentName;
    }
  }

  const interfacesNode = getDirectChildElement(root, 'Interfaces');
  if (interfacesNode) {
    for (const child of getDirectChildElements(interfacesNode)) {
      if (INTERFACE_TAG_NAMES.has(child.name)) {
        const name = getElementText(child).trim();
        if (name) {
          composition.interfaces.push(name);
        }
      }
    }
  }

  const componentsNode = getDirectChildElement(root, 'Components');
  if (componentsNode) {
    for (const componentNode of getDirectChildElements(componentsNode)) {
      const typeName = getScalarChildValue(componentNode, 'Type');
      if (typeName) {
        composition.components.push(typeName.trim());
      }
    }
  }

  const propertiesNode = getDirectChildElement(root, 'Properties');
  if (propertiesNode) {
    for (const propertyNode of getDirectChildElements(propertiesNode)) {
      const typeNode = getDirectChildElement(propertyNode, 'Type');
      if (typeNode) {
        composition.fieldTypes.push(...collectTypeReferences(typeNode));
      }
    }
  }

  return composition;
}

/** One types.xml type declaration (aligned with the engine's DataTypes::loadTypes: the entry tag is the type name) */
export interface TypeDeclaration {
  kind: 'fixedDict' | 'array' | 'builtin';
  /** The FIXED_DICT serialization implementer: MODULE.Symbol -> the implementer symbol Symbol (an instance; the class is resolved on the Python side by the consumer) */
  implementedBySymbol: string | null;
  /** The FIXED_DICT key-field type references (for recursive resolution) */
  fieldRefs: string[];
  /** The ARRAY element type reference */
  elementRef: string | null;
}

/**
 * Parses types.xml: the alias/composite type tables. FIXED_DICT ->
 * implementedBy and the key fields; ARRAY -> the <of> element; other text ->
 * builtin.
 */
export function parseTypesXml(content: string): Map<string, TypeDeclaration> {
  const table = new Map<string, TypeDeclaration>();
  const document = tryParseDefDocument(content);
  if (!document?.root) {
    return table;
  }
  for (const item of getDirectChildElements(document.root)) {
    const textDirective = getElementText(item).trim().split(/\s+/)[0] ?? '';
    // attribute-style entries (`<JSONDATA type="UINT32"/>`): with no text guide, fall back to the `type` attribute value
    // (the same criteria as Rust parse_types; PR-012 gate section 1.3-(1) closed the attribute-style registration face).
    const directive = textDirective || (item.attributes['type'] ?? '').trim();
    if (directive === FIXED_DICT_TYPE_NAME) {
      const implementedBy = getScalarChildValue(item, 'implementedBy');
      const symbol = implementedBy
        ? ((implementedBy.trim().split('.').pop() ?? '').trim() || null)
        : null;
      const fieldRefs: string[] = [];
      const propertiesNode = getDirectChildElement(item, 'Properties');
      if (propertiesNode) {
        for (const propertyNode of getDirectChildElements(propertiesNode)) {
          const typeNode = getDirectChildElement(propertyNode, 'Type');
          if (typeNode) {
            fieldRefs.push(...collectTypeReferences(typeNode));
          }
        }
      }
      table.set(item.name, { kind: 'fixedDict', implementedBySymbol: symbol, fieldRefs, elementRef: null });
    } else if (directive === 'ARRAY') {
      const ofNode = getDirectChildElement(item, 'of');
      const ofText = ofNode ? getElementText(ofNode).trim() || null : null;
      table.set(item.name, {
        kind: 'array',
        implementedBySymbol: null,
        fieldRefs: [],
        // An attribute-style ARRAY's element type falls back to the `of` attribute (the same criteria as Rust parse_types).
        elementRef: ofText ?? ((item.attributes['of'] ?? '').trim() || null)
      });
    } else if (directive) {
      table.set(item.name, { kind: 'builtin', implementedBySymbol: null, fieldRefs: [], elementRef: null });
    }
  }
  return table;
}

/**
 * A field-type reference name -> the implementedBy implementer symbol
 * (the field object; the engine instance shape) resolved recursively through
 * the types table. Alias chains/nested ARRAY/FD key fields all expand; rings
 * and over-depth degrade to returning what was collected.
 */
export function resolveFieldClassSymbols(typeNames: string[], table: Map<string, TypeDeclaration>): string[] {
  const symbols: string[] = [];
  const seen = new Set<string>();
  const visit = (name: string, depth: number): void => {
    if (depth > 8 || seen.has(name)) {
      return;
    }
    seen.add(name);
    const declaration = table.get(name);
    if (!declaration || declaration.kind === 'builtin') {
      return;
    }
    if (declaration.implementedBySymbol) {
      symbols.push(declaration.implementedBySymbol);
    }
    if (declaration.kind === 'array' && declaration.elementRef) {
      visit(declaration.elementRef, depth + 1);
    }
    for (const ref of declaration.fieldRefs) {
      visit(ref, depth + 1);
    }
  };
  for (const name of typeNames) {
    visit(name, 0);
  }
  return [...new Set(symbols)];
}

export interface CompositionRootDerivationInput {
  /** All entities.xml contents (a workspace may hold several at once) */
  entitiesXmlContents: string[];
  /** Entity .def files (paths containing components/ or interfaces/ are not included) */
  entityDefs: Array<{ entity: string; content: string }>;
  /**
   * Interface def files (entity_defs/interfaces/). The engine merges their
   * members into every entity that declares them (entitydef.cpp
   * loadInterfaces -> loadAllDefDescriptions), so their field types and
   * components feed the entity's roots, and the interface names join the
   * entity's defMixins. Interface defs themselves are not roots, and they
   * do not follow Parent; nested interface declarations recurse.
   */
  interfaceDefs?: Array<{ name: string; content: string }>;
  /** All types.xml contents (merged in order; the first occurrence wins) */
  typesXmlContents: string[];
}

export interface CompositionRootMap {
  /** Composition-root class names: entities (entities.xml order) -> field-object classes -> components; deduped, order kept */
  roots: string[];
  /** Composition root -> the mixin class names declared by that root's .def (Parent -> Interfaces -> Components) */
  defMixins: Map<string, string[]>;
}

export function deriveCompositionRoots(input: CompositionRootDerivationInput): CompositionRootMap {
  const roots: string[] = [];
  const seenRoots = new Set<string>();
  const pushRoot = (name: string): void => {
    if (name && !seenRoots.has(name)) {
      seenRoots.add(name);
      roots.push(name);
    }
  };

  const typeTable = new Map<string, TypeDeclaration>();
  for (const content of input.typesXmlContents) {
    for (const [name, declaration] of parseTypesXml(content)) {
      if (!typeTable.has(name)) {
        typeTable.set(name, declaration);
      }
    }
  }

  const entityNames: string[] = [];
  for (const content of input.entitiesXmlContents) {
    for (const name of parseEntityNames(content)) {
      if (!entityNames.includes(name)) {
        entityNames.push(name);
      }
    }
  }
  for (const name of entityNames) {
    pushRoot(name);
  }

  const defMixins = new Map<string, string[]>();
  const appendMixins = (root: string, names: string[]): void => {
    const current = defMixins.get(root) ?? [];
    for (const name of names) {
      if (name && name !== root && !current.includes(name)) {
        current.push(name);
      }
    }
    defMixins.set(root, current);
  };

  // Interface defs merge into the entities that declare them (engine
  // loadInterfaces); an interface may itself declare nested interfaces.
  // Parse each interface def once, then expand per-entity closures below.
  const interfaceCompositions = new Map<string, DefComposition>();
  for (const { name, content } of input.interfaceDefs ?? []) {
    const composition = parseDefComposition(content);
    if (composition) {
      interfaceCompositions.set(name, composition);
    }
  }
  // BFS over declared interface names (cycle-safe). Interfaces do not
  // follow Parent (engine loadInterfaces reads no Parent). Names without
  // a def file contribute nothing beyond the raw mixin name.
  const expandInterfaceClosure = (
    declared: string[]
  ): { names: string[]; fieldTypes: string[]; components: string[] } => {
    const seen = new Set<string>();
    const names: string[] = [];
    const fieldTypes: string[] = [];
    const components: string[] = [];
    const queue = [...declared];
    while (queue.length > 0) {
      const name = queue.shift() as string;
      if (seen.has(name)) {
        continue;
      }
      seen.add(name);
      const composition = interfaceCompositions.get(name);
      if (!composition) {
        continue;
      }
      names.push(name);
      fieldTypes.push(...composition.fieldTypes);
      components.push(...composition.components);
      queue.push(...composition.interfaces);
    }
    return { names, fieldTypes, components };
  };

  for (const { entity, content } of input.entityDefs) {
    const composition = parseDefComposition(content);
    if (!composition) {
      continue;
    }
    // Interface members land on this entity's face (engine loadInterfaces),
    // so their field objects / components become roots of it too.
    const closure = expandInterfaceClosure(composition.interfaces);
    // field-object classes = composition roots (the user named it: the objects behind fields may all be mixin-ed)
    for (const symbol of resolveFieldClassSymbols(
      [...composition.fieldTypes, ...closure.fieldTypes],
      typeTable
    )) {
      pushRoot(symbol);
    }
    // component instances compose with the entity (component details)
    for (const component of [...composition.components, ...closure.components]) {
      pushRoot(component);
    }
    // def-declared mixins go to that entity's root
    appendMixins(entity, [
      ...(composition.parent ? [composition.parent] : []),
      ...composition.interfaces,
      ...closure.names,
      ...composition.components,
      ...closure.components
    ]);
  }

  // Parent-chain inheritance closure: the engine's loadParentClass (entitydef.cpp:915) reloads the parent class's def together with its
  // Interfaces/Components wholesale into the child class's module — a child entity's collection face includes the parent chain (grandparents included)
  // with all its mixins, not just the direct declarations. Example: Monster no longer re-declares ROLE (a duplicate declaration
  // is a dual-registration error engine-side); ROLE reaches Monster's composition face through the Parent->Avatar chain.
  // Direct declarations book first, then propagate along Parent edges to a fixed point.
  let propagated = true;
  while (propagated) {
    propagated = false;
    for (const { entity, content } of input.entityDefs) {
      const composition = parseDefComposition(content);
      const parent = composition?.parent;
      if (!parent) {
        continue;
      }
      const parentMixins = defMixins.get(parent);
      if (!parentMixins || parentMixins.length === 0) {
        continue;
      }
      const before = (defMixins.get(entity) ?? []).length;
      appendMixins(entity, [...parentMixins]);
      if ((defMixins.get(entity) ?? []).length !== before) {
        propagated = true;
      }
    }
  }

  return { roots, defMixins };
}
