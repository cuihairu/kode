import { readFileSyncUtf8Recorded } from './fileReadMetrics';
import { l10nText } from '../nlsRuntime';
import * as path from 'path';
import {
  DEF_METHOD_SECTIONS,
  DefDocument,
  DefElementNode,
  DefTextNode,
  getDirectChildElement,
  getDirectChildElements,
  getDirectChildElementsByName,
  getLineNumberAt,
  parseDefDocument,
  tryParseDefDocument
} from './defParser';
import { findEntityDefsRootFromFile, parseDefFileSemantics } from './defRenamer';
import { getKodeCoreShadowGate } from './kodeCoreShadowFaces';

// .def static analysis suggestions (performance analysis suggestions; the COMPLETED_FEATURES "future enhancements" entry).
// Positioning differs from language-side live diagnostics (syntax checks, languageProviders): this module only produces
// "optimization suggestions" — three kinds: engine registration alignment, sync overhead, redundant definitions; it does not do duplicate-definition or other
// structural checks already covered by existing live diagnostics. Check items are finalized in the same-named
// COMPLETED_FEATURES.md entry and the README "performance analysis" section.
// After the batch-96 engine re-review each check's semantics align with source: client-visible flags take the ENTITY_CLIENT_DATA_FLAGS
// truth (common.h); method/property same-name and phantom types are phrased as load failures; Python keywords are
// phrased as "engine does not fail, scripts cannot access it syntactically"; duplicate <Type> follows the engine's first-wins semantics.

export interface DefAnalysisFinding {
  /** Check item identifier (see the CHECK describable constants and docs) */
  check: DefAnalysisCheck;
  severity: DefAnalysisSeverity;
  /** 1-based line number (for report display) */
  line: number;
  /** 0-based offset and length (for diagnostic positioning) */
  offset: number;
  length: number;
  /** Involved property/method name (omitted when absent) */
  name?: string;
  message: string;
  /** Bidirectional positioning plane (C-19 def↔Python consistency): target Python file + class name. */
  related?: { file: string; className: string };
}

export type DefAnalysisSeverity = 'error' | 'warning' | 'info';

export type DefAnalysisCheck =
  | 'phantom-type'
  | 'missing-type'
  | 'duplicate-type-tag'
  | 'heavy-sync-broadcast'
  | 'redundant-detail-level'
  | 'invalid-identifier'
  | 'method-property-collision'
  | 'engine-limited-name'
  | 'inherited-name-collision'
  // Rust lint registry structural-check plane (diagnostics.rs corpus subset): the validateDocument
  // side only consumes analysis suggestions; these codes are produced by the Rust side, not by the TS fallback implementation.
  | 'unknown-type-reference'
  | 'unknown-flag-value'
  | 'unknown-detail-level'
  | 'duplicate-definition'
  | 'missing-flags';

export const DEF_ANALYSIS_SEVERITY_ORDER: Record<DefAnalysisSeverity, number> = {
  error: 0,
  warning: 1,
  info: 2
};

/** Declaration aggregate for one name over the ancestor closure (union across ancestors; batch-116 inherited-chain same-name check). */
export interface InheritedNameInfo {
  /** Union of domain bits hit by ancestor properties (base/cell/client) */
  propertyDomains: Set<string>;
  /** Union of domain bits hit by ancestor component slots (component slots go through addComponentProperty, the same property registration plane) */
  componentDomains: Set<string>;
  /** Sections holding ancestor methods (base/cell/client) */
  methodSections: Set<string>;
  /** Source defs of each kind of declaration (paths relative to the definition root, deduped, at most 3, for hint text) */
  propertySources: string[];
  componentSources: string[];
  methodSources: string[];
}

/** Ancestor closure plane: name -> declaration aggregate; optional input of analyzeDefDocument. */
export type InheritedNames = Map<string, InheritedNameInfo>;

// Single source for the flag -> three-domain-bit mapping = Rust (generated mirror src/generated/flagDomains.ts,
// source crates/kode-parser/src/model.rs flag_domains; common.h L19-45 truth).
// Same-name property dedup is by domain-bit intersection — the engine allows same names on different domain bits to coexist (addPropertyDescription
// looks up findXxxPropertyDescription per domain). CELL alias merging: see the generated mirror.
import { FLAG_TOKEN_DOMAINS, normalizeFlagTokens, type FlagDomain } from '../generated/flagDomains';
import { FIXED_DICT_TYPE_NAME } from './kbengineMetadata';

export type PropertyFlagDomain = FlagDomain;

export const PROPERTY_FLAG_DOMAIN_ORDER: PropertyFlagDomain[] = ['base', 'cell', 'client'];

const flagDomainsOfTokens = (tokens: string[]): Set<string> => {
  const domains = new Set<string>();
  for (const token of normalizeFlagTokens(tokens.join('|'))) {
    for (const domain of FLAG_TOKEN_DOMAINS[token] ?? []) {
      domains.add(domain);
    }
  }
  return domains;
};

// Flags text -> ordered three-domain-bit list (used by the batch-135 property-access CodeLens display plane). Shares the same table as the dedup
// set; it only narrows the unordered set into the engine domain-bit order so display does not depend on Set iteration order.
export const propertyFlagDomainList = (flags: string | undefined): PropertyFlagDomain[] => {
  const domains = flagDomainsOfTokens(
    (flags ?? '').split('|').map(token => token.trim()).filter(Boolean)
  );
  return PROPERTY_FLAG_DOMAIN_ORDER.filter(domain => domains.has(domain));
};

// Flags values are split tolerantly on '|' with the same semantics as analyzePropertyNode (the engine compares the whole string and rejects
// combined flags; language-side live diagnostics intercept that case, and analyzer-side tolerance only affects the suggestion plane)
const propertyFlagDomains = (node: DefElementNode): Set<string> => {
  const flagsNode = getDirectChildElement(node, 'Flags');
  const flagsText = flagsNode?.children.find((child): child is DefTextNode => child.kind === 'text');
  return flagDomainsOfTokens((flagsText?.text ?? '').split('|').map(flag => flag.trim()).filter(Boolean));
};

// Type names that are NOT valid <Type> text in types.xml / .def — writing one always fails to load.
// Engine truth: DataTypes::loadTypes (datatypes.cpp L135/L152) recognizes exactly two structural text directives,
// "FIXED_DICT" and "ARRAY"; every other token resolves via getDataType (L171) and a miss means "can't fount type" → load
// aborts. So the four BOOL/BOOLEAN/TUPLE/MAP are names the engine's addDataType registry never registers at all. FIXED_ARRAY
// is a different case: it IS the real engine type FixedArrayType, but under the name "ARRAY" — "FIXED_ARRAY" is the .def
// DefContext enum spelling DC_TYPE_FIXED_ARRAY (py_entitydef.h:31), which never appears as XML <Type> text. It is kept here
// because writing `<Type>FIXED_ARRAY</Type>` genuinely fails to load, but it is a misspelling of the existing ARRAY type, not
// a nonexistent type — the truthful guidance is "use ARRAY <of>…</of>", the same engine type FixedArrayType.
const PHANTOM_TYPE_NAMES = new Set(['BOOL', 'BOOLEAN', 'TUPLE', 'MAP', 'FIXED_ARRAY']);

// Heavy-payload types: sync overhead is significant when broadcasting to all clients (strings by length, containers per element,
// synced on every change).
const HEAVY_SYNC_TYPE_NAMES = new Set([
  'STRING',
  'UNICODE',
  'BLOB',
  'ARRAY',
  FIXED_DICT_TYPE_NAME,
  'PY_DICT',
  'PY_LIST',
  'PY_TUPLE',
  'VECTOR2',
  'VECTOR3',
  'VECTOR4'
]);

// Client-visible flags: engine truth is the ENTITY_CLIENT_DATA_FLAGS bit set (kbengine
// common.h L45 = ED_FLAG_BASE_AND_CLIENT | ALL_CLIENTS | CELL_PUBLIC_AND_OWN
// | OTHER_CLIENTS | OWN_CLIENT; the flag list is in common.cpp stringToEntityDataFlags,
// 8 total, no ANY_CLIENT). DetailLevel only affects AOI detail sync under these flags;
// pairing a server-only flag (CELL_PUBLIC/CELL_PRIVATE/BASE) with DetailLevel is a redundant field.
const CLIENT_SYNC_FLAGS = new Set([
  'ALL_CLIENTS',
  'CELL_PUBLIC_AND_OWN',
  'OWN_CLIENT',
  'BASE_AND_CLIENT',
  'OTHER_CLIENTS'
]);

// Property/method names become member names of Python entity classes: the defParser tag charset
// ([A-Za-z_][A-Za-z0-9_]*) already guarantees identifier shape, so this only needs to block Python keywords —
// the engine's C-level setattr with a keyword name does not error (loading does not fail), but Python script syntax
// cannot write accesses like self.class, so the member is effectively unusable.
const PYTHON_KEYWORDS = new Set([
  'False', 'None', 'True', 'and', 'as', 'assert', 'async', 'await', 'break',
  'class', 'continue', 'def', 'del', 'elif', 'else', 'except', 'finally',
  'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'nonlocal',
  'not', 'or', 'pass', 'raise', 'return', 'try', 'while', 'with', 'yield'
]);

const isPythonKeyword = (name: string): boolean => PYTHON_KEYWORDS.has(name);

// Engine-restricted property names: validDefPropertyName (entitydef.cpp L967) rejects
// name by name against ENTITY_LIMITED_PROPERTYS (entitydef/common.h L125-158). The same
// list constrains three places: def property registration (PyEntityDef::registerDefPropertys), the DefContext of
// property/method/client-method construction for script entity classes (registerDefContext, which throws
// AssertionError), and Components slot names (loadComponents) — a rejection means module load
// failure and entity loading fails. FIXED_DICT keys are exempt (the engine DC_TYPE_FIXED_ITEM
// branch comment states this restriction is lifted). The engine also rejects existing property names of KBEngine.Entity
// (queried at runtime via PyObject_GetAttrString); that property surface is not statically derivable from the engine repo,
// so this check only covers the restricted-list arm.
// In the engine source list, "component" lacks a trailing comma and concatenates with the next line "databaseID" into one entry,
// "componentdatabaseID" (C string-literal concatenation semantics) — the two names alone are not rejected;
// "interface" concatenated with the terminating sentinel "" stays "interface", so it is on the list. This check records the
// post-compilation truth.
const ENTITY_LIMITED_PROPERTYS = new Set([
  'id',
  'position',
  'direction',
  'spaceID',
  'autoLoad',
  'cell',
  'base',
  'client',
  'cellData',
  'className',
  'componentdatabaseID',
  'isDestroyed',
  'shouldAutoArchive',
  'shouldAutoBackup',
  '__ACCOUNT_NAME__',
  '__ACCOUNT_PASSWORD__',
  'clientAddr',
  'clientEnabled',
  'hasClient',
  'roundTripTime',
  'timeSinceHeardFromClient',
  'allClients',
  'hasWitness',
  'isWitnessed',
  'otherClients',
  'topSpeed',
  'topSpeedY',
  'interface'
]);

const describeLimitedName = (kind: string, name: string): string =>
  l10nText(
    '{kind} {name} is an engine-limited name (ENTITY_LIMITED_PROPERTYS): the engine rejects it by name and the entity will fail to load; rename it',
    { kind, name }
  );

const finding = (
  check: DefAnalysisCheck,
  severity: DefAnalysisSeverity,
  node: { offset: number; length: number },
  line: number,
  message: string,
  name: string
): DefAnalysisFinding => ({
  check,
  severity,
  line,
  offset: node.offset,
  length: node.length,
  name,
  message
});

const textNodeSpan = (node: DefTextNode): { offset: number; length: number } => ({
  offset: node.startOffset,
  length: Math.max(node.endOffset - node.startOffset, 1)
});

const nameSpan = (node: DefElementNode): { offset: number; length: number } => ({
  offset: node.tagStart + 1,
  length: node.name.length
});

const describeKeywordProblem = (name: string): string =>
  l10nText(
    'The name {name} is a Python keyword: the engine still loads, but scripts cannot reach the member via self.{name}; rename it',
    { name }
  );

const analyzePropertyNode = (
  document: DefDocument,
  propertyNode: DefElementNode,
  findings: DefAnalysisFinding[]
): void => {
  const lineAtNode = (node: DefElementNode): number =>
    getLineNumberAt(document, node.tagStart);

  // Naming legality (Python member names must not be keywords)
  if (isPythonKeyword(propertyNode.name)) {
    findings.push(
      finding(
        'invalid-identifier',
        'error',
        nameSpan(propertyNode),
        lineAtNode(propertyNode),
        describeKeywordProblem(propertyNode.name),
        propertyNode.name
      )
    );
  }

  // Engine-restricted names: the validDefPropertyName list arm; rejected at def property registration
  if (ENTITY_LIMITED_PROPERTYS.has(propertyNode.name)) {
    findings.push(
      finding(
        'engine-limited-name',
        'error',
        nameSpan(propertyNode),
        lineAtNode(propertyNode),
        describeLimitedName(l10nText('Property'), propertyNode.name),
        propertyNode.name
      )
    );
  }

  const typeNodes = getDirectChildElementsByName(propertyNode, 'Type');
  const typeNode = typeNodes[0];
  const typeText = typeNode?.children.find((child): child is DefTextNode => child.kind === 'text');
  const typeValue = typeText ? typeText.text.trim() : '';

  // Type missing or empty: engine load fails outright (loadDefPropertys errors out and returns when Type is absent)
  if (!typeNode || !typeValue) {
    findings.push(
      finding(
        'missing-type',
        'error',
        nameSpan(propertyNode),
        lineAtNode(propertyNode),
        l10nText(
          'Property {name} has no valid <Type>; the entity will fail to load',
          { name: propertyNode.name }
        ),
        propertyNode.name
      )
    );
  }

  // Phantom type the engine never registered: loading always fails
  if (typeText && PHANTOM_TYPE_NAMES.has(typeValue)) {
    findings.push(
      finding(
        'phantom-type',
        'error',
        textNodeSpan(typeText),
        lineAtNode(typeNode),
        l10nText(
          'Property {name} has unregistered type {type}; the entity will fail to load; use a type from the registry',
          { name: propertyNode.name, type: typeValue }
        ),
        propertyNode.name
      )
    );
  }

  // Duplicate <Type>: the engine enterNode takes only the first; the rest are silently ignored (ambiguous from the reader's view)
  if (typeNodes.length > 1) {
    findings.push(
      finding(
        'duplicate-type-tag',
        'warning',
        nameSpan(propertyNode),
        lineAtNode(propertyNode),
        l10nText(
          'Property {name} declares {count} <Type> nodes; the engine loads only the first and ignores the rest, keep exactly one',
          { name: propertyNode.name, count: typeNodes.length }
        ),
        propertyNode.name
      )
    );
  }

  const flagsNode = getDirectChildElement(propertyNode, 'Flags');
  const flagsText = flagsNode?.children.find((child): child is DefTextNode => child.kind === 'text');
  const flags = (flagsText?.text ?? '')
    .split('|')
    .map(flag => flag.trim())
    .filter(Boolean);

  // Large field broadcast to all clients: sync overhead scales linearly with change frequency
  if (
    flagsText &&
    typeValue &&
    flags.includes('ALL_CLIENTS') &&
    HEAVY_SYNC_TYPE_NAMES.has(typeValue)
  ) {
    findings.push(
      finding(
        'heavy-sync-broadcast',
        'warning',
        textNodeSpan(flagsText),
        lineAtNode(propertyNode),
        l10nText(
          'Property {name} ({type}) syncs to every client via ALL_CLIENTS; for large fields narrow the flags or use tag/DetailLevel to reduce sync cost',
          { name: propertyNode.name, type: typeValue }
        ),
        propertyNode.name
      )
    );
  }

  // DetailLevel only applies to AOI detail of client-visible properties; on server-only properties it has no effect
  const detailNode = getDirectChildElement(propertyNode, 'DetailLevel');
  if (detailNode && !flags.some(flag => CLIENT_SYNC_FLAGS.has(flag))) {
    findings.push(
      finding(
        'redundant-detail-level',
        'info',
        nameSpan(propertyNode),
        lineAtNode(propertyNode),
        l10nText(
          'Property {name} has no client visibility in Flags, so <DetailLevel> has no effect (redundant field)',
          { name: propertyNode.name }
        ),
        propertyNode.name
      )
    );
  }
};

const MAX_LISTED_SOURCES = 3;

const readFileOrNull = (filePath: string): string | null => {
  try {
    // Shared source-text cache bookkeeping entry (2026-11-24 cache closure batch): definition analysis shares cached source text with the def/reference chains
    return readFileSyncUtf8Recorded(filePath);
  } catch {
    return null;
  }
};

const relativeDefLabel = (defsRoot: string, filePath: string): string =>
  path.relative(defsRoot, filePath).split(path.sep).join('/');

const mergeInheritedName = (
  inherited: InheritedNames,
  name: string,
  defsRoot: string,
  filePath: string,
  mark: 'property' | 'component' | 'method',
  domains: Set<string> | null,
  section: string | null
): void => {
  let info = inherited.get(name);
  if (!info) {
    info = {
      propertyDomains: new Set(),
      componentDomains: new Set(),
      methodSections: new Set(),
      propertySources: [],
      componentSources: [],
      methodSources: []
    };
    inherited.set(name, info);
  }
  const label = relativeDefLabel(defsRoot, filePath);
  const sources = mark === 'property' ? info.propertySources : mark === 'component' ? info.componentSources : info.methodSources;
  if (!sources.includes(label) && sources.length < MAX_LISTED_SOURCES) {
    sources.push(label);
  }
  if (mark === 'property' && domains) {
    for (const domain of domains) {
      info.propertyDomains.add(domain);
    }
  }
  if (mark === 'component' && domains) {
    for (const domain of domains) {
      info.componentDomains.add(domain);
    }
  }
  if (mark === 'method' && section) {
    info.methodSections.add(section);
  }
};

/**
 * Collect the ancestor-closure declaration plane of the analyzed def (Parent chain + Interfaces mixins, transitive).
 * The engine loads parent/interface descriptions into the same ScriptDefModule (entitydef.cpp loadDefInfo:
 * own description -> loadInterfaces -> loadComponents -> loadParentClass recursion); same-name
 * conflicts are rejected module-globally at load time — this plane is the input to that dedup. When the definition root cannot be located (no
 * entities.xml) or the closure is unreadable, return an empty plane (degrade to single-file checks only; no ancestors invented).
 * Cycles stop at seen; interface files do not follow Parent (loadInterfaces does not go through loadParentClass),
 * and a component def's Parent resolves inside components/ (same semantics as defRenamer.resolveLinkPaths,
 * per its convention).
 */
export function collectInheritedNames(
  entryPath: string,
  readText: (filePath: string) => string | null = readFileOrNull
): InheritedNames {
  const defsRoot = findEntityDefsRootFromFile(entryPath);
  const inherited: InheritedNames = new Map();
  if (!defsRoot) {
    return inherited;
  }

  const categoryOf = (filePath: string): 'entity' | 'component' | 'interface' => {
    const relative = path.relative(defsRoot, filePath).split(path.sep);
    if (relative.includes('interfaces')) {
      return 'interface';
    }
    if (relative.includes('components')) {
      return 'component';
    }
    return 'entity';
  };

  const entryResolved = path.resolve(entryPath);
  const seen = new Set([entryResolved]);
  const queue: string[] = [entryResolved];
  while (queue.length > 0) {
    const filePath = queue.shift() as string;
    const content = readText(filePath);
    if (content === null) {
      continue;
    }
    // Ancestor files that cannot be parsed (malformed XML throws/empty document has no root) are skipped: a missing closure plane does not affect
    // the other ancestors, matching the tolerance semantics of defRenamer.parseDefText
    let document: DefDocument;
    try {
      document = parseDefDocument(content);
    } catch {
      continue;
    }
    const root = document.root;
    if (!root) {
      continue;
    }

    // The entry itself only walks outgoing edges; its own declarations do not enter the ancestor plane (same-file dedup is covered by existing check items)
    if (filePath !== entryResolved) {
      const propertiesSection = getDirectChildElement(root, 'Properties');
      if (propertiesSection) {
        for (const propertyNode of getDirectChildElements(propertiesSection)) {
          mergeInheritedName(inherited, propertyNode.name, defsRoot, filePath, 'property', propertyFlagDomains(propertyNode), null);
        }
      }
      const componentsSection = getDirectChildElement(root, 'Components');
      if (componentsSection) {
        for (const componentNode of getDirectChildElements(componentsSection)) {
          mergeInheritedName(inherited, componentNode.name, defsRoot, filePath, 'component', propertyFlagDomains(componentNode), null);
        }
      }
      for (const sectionName of DEF_METHOD_SECTIONS) {
        const sectionNode = getDirectChildElement(root, sectionName);
        if (!sectionNode) {
          continue;
        }
        const section = sectionName === 'BaseMethods' ? 'base' : sectionName === 'CellMethods' ? 'cell' : 'client';
        for (const methodNode of getDirectChildElements(sectionNode)) {
          mergeInheritedName(inherited, methodNode.name, defsRoot, filePath, 'method', null, section);
        }
      }
    }

    const semantics = parseDefFileSemantics(content);
    /* istanbul ignore start: parseDefFileSemantics runs the same parser on the same text internally
       (parseDefText = parseDefDocument wrapped in try/catch); when root is non-empty it must be non-empty,
       this arm is kept defensively only (start/stop take effect under the v8 coverage semantics) */
    if (!semantics) {
      continue;
    }
    /* istanbul ignore stop */
    const category = categoryOf(filePath);
    const edges: string[] = [];
    if (semantics.parentName && category !== 'interface') {
      const parentDir = category === 'component' ? path.join(defsRoot, 'components') : defsRoot;
      edges.push(path.join(parentDir, `${semantics.parentName}.def`));
    }
    for (const name of semantics.interfaceNames) {
      edges.push(path.join(defsRoot, 'interfaces', `${name}.def`));
    }
    for (const edge of edges) {
      const resolved = path.resolve(edge);
      if (!seen.has(resolved)) {
        seen.add(resolved);
        queue.push(resolved);
      }
    }
  }
  return inherited;
}

/**
 * Inherited-chain same-name dedup (batch 116; engine dedup semantics in scriptdef_module.cpp):
 * - own property vs ancestor method: hasMethodName rejects globally, unconditional failure;
 * - own property vs ancestor property/component slot: findXxxPropertyDescription looks up per domain and rejects only on
 *   domain-bit intersection (same names on different domain bits may coexist; not reported);
 * - own method vs ancestor property/component: hasPropertyName/hasComponentName reject globally,
 *   unconditional failure;
 * - own method vs ancestor method: rejected only within the same section (the section is the namespace; same names across sections may coexist);
 * - own component slot vs any same-named ancestor declaration: component slots go through addComponentProperty into
 *   addPropertyDescription; hasComponentName checks componentDescr_ globally,
 *   unconditional failure.
 * Returns null when there is no conflict (different domain bits / different sections coexisting is a legal engine shape).
 */
// Source annotation for hint text: the hit plane is built by mergeInheritedName; a branch is entered only when some list is non-empty,
// and sources always have at least one def, so no empty-check arm is needed
const cite = (sources: string[]): string => l10nText('(inherited from {sources})', { sources: sources.join(', ') });

const describePropertyCollision = (
  document: DefDocument,
  node: DefElementNode,
  ownDomains: Set<string>,
  info: InheritedNameInfo
): DefAnalysisFinding | null => {
  if (info.methodSources.length > 0) {
    return finding(
      'inherited-name-collision',
      'error',
      nameSpan(node),
      getLineNumberAt(document, node.tagStart),
      l10nText(
        'Property {name} clashes with a method on the inheritance chain: parent/interface descriptions load into one ScriptDefModule and hasMethodName rejects globally; the entity will fail to load{cite}',
        { name: node.name, cite: cite(info.methodSources) }
      ),
      node.name
    );
  }
  const overlaps = [...info.propertyDomains, ...info.componentDomains].some(domain => ownDomains.has(domain));
  if (overlaps) {
    return finding(
      'inherited-name-collision',
      'error',
      nameSpan(node),
      getLineNumberAt(document, node.tagStart),
      l10nText(
        'Property {name} clashes with a property/component slot of the same domain on the inheritance chain: addPropertyDescription dedupe rejects in the same module; the entity will fail to load{cite}',
        { name: node.name, cite: cite([...info.propertySources, ...info.componentSources]) }
      ),
      node.name
    );
  }
  return null;
};

const describeMethodCollision = (
  document: DefDocument,
  node: DefElementNode,
  section: string,
  info: InheritedNameInfo
): DefAnalysisFinding | null => {
  if (info.methodSections.has(section)) {
    return finding(
      'inherited-name-collision',
      'error',
      nameSpan(node),
      getLineNumberAt(document, node.tagStart),
      l10nText(
        'Method {name} clashes with a same-section method on the inheritance chain: same-module same-section dedupe rejects; the entity will fail to load{cite}',
        { name: node.name, cite: cite(info.methodSources) }
      ),
      node.name
    );
  }
  if (info.propertySources.length > 0 || info.componentSources.length > 0) {
    return finding(
      'inherited-name-collision',
      'error',
      nameSpan(node),
      getLineNumberAt(document, node.tagStart),
      l10nText(
        'Method {name} clashes with a property/component on the inheritance chain: addXxxMethodDescription hasPropertyName/hasComponentName rejects globally; the entity will fail to load{cite}',
        { name: node.name, cite: cite([...info.propertySources, ...info.componentSources]) }
      ),
      node.name
    );
  }
  return null;
};

// Component-slot dedup is unconditional (rules above); it always produces a finding, no null arm
const describeComponentCollision = (
  document: DefDocument,
  node: DefElementNode,
  info: InheritedNameInfo
): DefAnalysisFinding => {
  const sources = [...info.propertySources, ...info.componentSources, ...info.methodSources];
  return finding(
    'inherited-name-collision',
    'error',
    nameSpan(node),
    getLineNumberAt(document, node.tagStart),
    l10nText(
      'Component slot {name} clashes with a declaration on the inheritance chain: slots go through addComponentProperty → addPropertyDescription and dedupe rejects; the entity will fail to load{cite}',
      { name: node.name, cite: cite(sources) }
    ),
    node.name
  );
};

/**
 * Statically analyze a .def text and return the optimization suggestion list (in document order).
 * inheritedNames is the ancestor-closure declaration plane (produced by collectInheritedNames); when absent this degrades to
 * single-file checks only (existing behavior unchanged).
 */
export function analyzeDefDocument(
  text: string,
  inheritedNames: InheritedNames = new Map()
): DefAnalysisFinding[] {
  const document = tryParseDefDocument(text);
  const findings: DefAnalysisFinding[] = [];
  if (!document?.root) {
    return findings;
  }
  const root = document.root;

  const propertyNames = new Set<string>();
  const propertiesSection = getDirectChildElement(root, 'Properties');
  if (propertiesSection) {
    for (const propertyNode of getDirectChildElements(propertiesSection)) {
      analyzePropertyNode(document, propertyNode, findings);
      propertyNames.add(propertyNode.name);

      // Inherited-chain same names (batch 116): when the ancestor closure plane is non-empty and the name is declared by an ancestor, report per the engine dedup
      // rules — method same-name rejects globally; property/component-slot same-name by domain-bit intersection (same names on different
      // domain bits may coexist in the engine; not reported)
      const info = inheritedNames.get(propertyNode.name);
      if (info) {
        const inheritedFinding = describePropertyCollision(
          document,
          propertyNode,
          propertyFlagDomains(propertyNode),
          info
        );
        if (inheritedFinding) {
          findings.push(inheritedFinding);
        }
      }
    }
  }

  for (const sectionName of DEF_METHOD_SECTIONS) {
    const sectionNode = getDirectChildElement(root, sectionName);
    if (!sectionNode) {
      continue;
    }
    for (const methodNode of getDirectChildElements(sectionNode)) {
      if (isPythonKeyword(methodNode.name)) {
        findings.push(
          finding(
            'invalid-identifier',
            'error',
            nameSpan(methodNode),
            getLineNumberAt(document, methodNode.tagStart),
            describeKeywordProblem(methodNode.name),
            methodNode.name
          )
        );
      }
      // Method names go through the same restricted list (the DefContext construction of
      // DC_TYPE_METHOD/DC_TYPE_CLIENT_METHOD both pass validDefPropertyName; rejection throws AssertionError)
      if (ENTITY_LIMITED_PROPERTYS.has(methodNode.name)) {
        findings.push(
          finding(
            'engine-limited-name',
            'error',
            nameSpan(methodNode),
            getLineNumberAt(document, methodNode.tagStart),
            describeLimitedName(l10nText('Method'), methodNode.name),
            methodNode.name
          )
        );
      }
      if (propertyNames.has(methodNode.name)) {
        findings.push(
          finding(
            'method-property-collision',
            'error',
            nameSpan(methodNode),
            getLineNumberAt(document, methodNode.tagStart),
            l10nText(
              'Method {name} has the same name as a property: the engine rejects the name clash at load time (scriptdef_module); the entity will fail to load',
              { name: methodNode.name }
            ),
            methodNode.name
          )
        );
      }
      // Inherited-chain same names (batch 116): a method clashing with an ancestor property/component rejects globally; a clash with an ancestor method
      // rejects only within the same section (the section is the namespace; the engine allows same names across sections)
      const inheritedInfo = inheritedNames.get(methodNode.name);
      if (inheritedInfo) {
        const section = sectionName === 'BaseMethods' ? 'base' : sectionName === 'CellMethods' ? 'cell' : 'client';
        const inheritedFinding = describeMethodCollision(document, methodNode, section, inheritedInfo);
        if (inheritedFinding) {
          findings.push(inheritedFinding);
        }
      }
    }
  }

  // Components slot names are bound by the same restricted-name rule (loadComponents runs
  // validDefPropertyName on each slot name; a rejection fails the whole module load)
  const componentsSection = getDirectChildElement(root, 'Components');
  if (componentsSection) {
    for (const componentNode of getDirectChildElements(componentsSection)) {
      if (ENTITY_LIMITED_PROPERTYS.has(componentNode.name)) {
        findings.push(
          finding(
            'engine-limited-name',
            'error',
            nameSpan(componentNode),
            getLineNumberAt(document, componentNode.tagStart),
            describeLimitedName(l10nText('Component slot'), componentNode.name),
            componentNode.name
          )
        );
      }
      // Inherited-chain same names (batch 116): component slots go through addComponentProperty into
      // addPropertyDescription and clash with any same-named declaration on the chain (hasComponentName
      // checks componentDescr_ globally, no domain-bit exemption), reported unconditionally
      const inheritedInfo = inheritedNames.get(componentNode.name);
      if (inheritedInfo) {
        findings.push(describeComponentCollision(document, componentNode, inheritedInfo));
      }
    }
  }

  return findings;
}

// ---- Rust lint registry command plane (uv/ruff-style closure) -----------------------------
// `$/kode/lint/analyzeDef` dispatches via a single `$/kode/rpc` arm (command-plane runInRust):
// input `{text, inheritedNames?, knownTypes?}`, output `{findings:[...]}`. Each
// finding shares the TS-plane shape (plus a `code`/`range` redundant plane). The TS fallback (ok:false /
// no gate / serverPath unset) falls back to synchronous analyzeDefDocument — existing behavior unchanged.

/** One finding of the Rust analyzeDef response (same shape as the TS plane; code/range are a redundant plane). */
interface RustAnalyzeDefFinding {
  check: DefAnalysisCheck;
  severity: DefAnalysisSeverity;
  line: number;
  offset: number;
  length: number;
  name?: string;
  message: string;
  related?: { file: string; className: string };
}

const toDefAnalysisFinding = (item: RustAnalyzeDefFinding): DefAnalysisFinding => ({
  check: item.check,
  severity: item.severity,
  line: item.line,
  offset: item.offset,
  length: item.length,
  ...(item.name !== undefined ? { name: item.name } : {}),
  message: item.message,
  ...(item.related !== undefined ? { related: item.related } : {})
});

/** InheritedNames (Map+Set) -> JSON shape (Set narrowed to an array; Rust deserializes camelCase). */
const serializeInheritedNames = (inherited: InheritedNames): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const [name, info] of inherited) {
    out[name] = {
      propertyDomains: [...info.propertyDomains],
      componentDomains: [...info.componentDomains],
      methodSections: [...info.methodSections],
      propertySources: info.propertySources,
      componentSources: info.componentSources,
      methodSources: info.methodSources
    };
  }
  return out;
};

const buildAnalyzeDefParams = (
  text: string,
  inheritedNames: InheritedNames,
  options: { knownTypes?: readonly string[]; pythonParity?: unknown }
): Record<string, unknown> => {
  const params: Record<string, unknown> = {
    text,
    inheritedNames: serializeInheritedNames(inheritedNames)
  };
  if (options.knownTypes && options.knownTypes.length > 0) {
    params.knownTypes = options.knownTypes;
  }
  if (options.pythonParity !== undefined) {
    params.pythonParity = options.pythonParity;
  }
  return params;
};

/**
 * Rust-only plane: run `$/kode/lint/analyzeDef` via gate.runInRust. When Rust is unavailable
 * (no gate / serverPath unset / call failure) return null and let the caller fall back itself — same as
 * shadowObserveDefDocument's "Rust failure never surfaces" convention. knownTypes is an optional
 * type corpus (used by the unknown-type-reference rule); when absent it degrades to built-in types only.
 */
export async function analyzeDefDocumentInRust(
  text: string,
  inheritedNames: InheritedNames = new Map(),
  options: { knownTypes?: readonly string[]; pythonParity?: unknown } = {}
): Promise<DefAnalysisFinding[] | null> {
  const gate = getKodeCoreShadowGate();
  if (!gate) {
    return null;
  }
  const result = await gate.runInRust<{ findings: RustAnalyzeDefFinding[] }>(
    '$/kode/lint/analyzeDef',
    buildAnalyzeDefParams(text, inheritedNames, options)
  );
  if (!result.ok) {
    return null;
  }
  return (result.result.findings ?? []).map(toDefAnalysisFinding);
}

/**
 * Analysis-suggestion plane is Rust-first: run the full lint registry via `$/kode/lint/analyzeDef`;
 * when Rust is unavailable (ok:false) fall back to synchronous analyzeDefDocument (TS fallback).
 * knownTypes is an optional type corpus (used by the unknown-type-reference rule).
 */
export async function analyzeDefDocumentWithRust(
  text: string,
  inheritedNames: InheritedNames = new Map(),
  options: { knownTypes?: readonly string[] } = {}
): Promise<DefAnalysisFinding[]> {
  const rustFindings = await analyzeDefDocumentInRust(text, inheritedNames, options);
  return rustFindings ?? analyzeDefDocument(text, inheritedNames);
}

const SEVERITY_LABELS: Record<DefAnalysisSeverity, string> = {
  error: 'errors',
  warning: 'warnings',
  info: 'infos'
};

/**
 * Format single-file analysis results into an output-panel report (per-suggestion lines plus a summary line).
 */
export function formatDefAnalysisReport(label: string, findings: DefAnalysisFinding[]): string {
  if (findings.length === 0) {
    return l10nText('{label}: nothing to optimize', { label });
  }

  const lines = findings.map(item =>
    `  [${l10nText(SEVERITY_LABELS[item.severity])}] L${item.line} ${item.check}: ${item.message}`
  );
  const counts = { error: 0, warning: 0, info: 0 } as Record<DefAnalysisSeverity, number>;
  for (const item of findings) {
    counts[item.severity] += 1;
  }
  lines.push(
    l10nText('{label}: {total} suggestion(s) (errors {errors} / warnings {warnings} / infos {infos})', {
      label,
      total: findings.length,
      errors: counts.error,
      warnings: counts.warning,
      infos: counts.info
    })
  );
  return lines.join('\n');
}
