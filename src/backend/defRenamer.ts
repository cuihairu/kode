// Pure logic for renaming .def properties/methods (COMPLETED_FEATURES "refactor support"):
// Resolve renameable symbols from text and offsets (properties under top-level Properties / methods in the three method segments),
// and compute all reference edit points inside the definition tree (same-file declarations + descendant def restatements). No vscode dependency;
// the definition root is located by walking up from the target file to entities.xml (KBEngine layout: entities.xml
// sits in entity_defs' parent directory; see definitionWorkspace's layout candidates).
//
// Scope and boundaries (stated faithfully; mirrored in COMPLETED_FEATURES.md; batch 96 engine re-review alignment):
// - Symbol = a direct child element of top-level Properties (a property; all same-name Flags scope variants count as one
//   text symbol) or a direct child of a method segment (a method; a segment is a namespace, Base/Cell/Client
//   are mutually independent). Nested structures (inner fields of FIXED_DICT, etc.) are not standalone symbols.
// - Reference = a same-name symbol in the same file + same-name restatements in descendant defs. Propagation edges align with the engine load path
//   (entitydef.cpp): a Parent/interface wrapper's name is its first child node (text takes the text,
//   an element takes the tag name, like the engine's getKey; `<Parent> Hero </Parent>` and the compact
//   `<Parent><Hero/></Parent>` are both recognized, but newline/indent between tags makes the first child node whitespace
//   text → empty name produces no edge, and the engine fails to load it too), so owner-category resolution — an entity is at
//   the definition root, a component def inside components/, and interface files do not read Parent at load
//   (loadInterfaces does not go through loadParentClass); Interfaces only accepts wrapper forms
//   (interface/Interface/type/Type wrapping), always resolved into the interfaces/ subdirectory.
//   <Interfaces> child elements named directly by interface name are not loaded by the engine and produce no propagation edge;
//   dangling references likewise produce no edge.
// - Starting a rename at a restatement only updates that file and its descendants; it never re-edits the ancestor source declaration.
// - Covers only the .def face: Python-side self.x / method calls, entities.xml, types.xml,
//   database schema virtual documents and resource-manager references are out of rename scope; load conflicts of a new name
//   colliding across faces with an existing method/property/component are not checked here (engine-side addProperty/
//   addMethodDescription is a load error, which defAnalyzer's same-name check can surface).
// - When entities.xml cannot be found to locate the definition root, it degrades to same-file only; an illegal new name (not a C-style
//   identifier) or one equal to the original name yields an empty edit.
import * as fs from 'fs';
import { readFileUtf8Recorded } from './fileReadMetrics';
import * as path from 'path';
import {
  DEF_METHOD_SECTIONS,
  DefDocument,
  DefElementNode,
  DefMethodSection,
  DefTextNode,
  getDirectChildElement,
  getDirectChildElements,
  parseDefDocument
} from './defParser';
import { FLAG_TOKEN_DOMAINS, normalizeFlagTokens } from '../generated/flagDomains';

export type DefRenameSymbolKind = 'property' | 'method';

export interface DefRenameSymbol {
  kind: DefRenameSymbolKind;
  name: string;
  /** The segment a method belongs to; null for properties */
  section: DefMethodSection | null;
  /** The name range at the cursor (offset relative to the full text, ends inclusive, end exclusive), for prepareRename */
  wordStart: number;
  wordEnd: number;
}

export interface DefRenameEditRange {
  start: number;
  end: number;
}

export interface DefRenameFileEdits {
  filePath: string;
  /** All open/close tag name ranges in this file, ascending; ranges relative to text */
  edits: DefRenameEditRange[];
  /** The base text edits are computed against (consumers convert to line/column from it; no re-reading from disk) */
  text: string;
}

export interface DefRenameOptions {
  targetFilePath: string;
  targetText: string;
  symbol: DefRenameSymbol;
  newName: string;
  /** IDE-NAV-009: cross-file content read port — an in-place open document returns its full buffer text, otherwise falls back to disk;
   *  defaults to readFileOrNull. The target file itself does not go through this port (it uses targetText). */
  readCrossFileContent?: (filePath: string) => string | null | Promise<string | null>;
}

/**
 * IDE-NAV-010: version reference of each input file consumed by the rename computation — the target document is
 * {source:'document',version:<document version>}, cross-file is a snapshot {source,version}
 * (document = edit sequence number, disk = mtimeMs). Each successive computation within one rename gesture uses this to detect drift.
 */
export interface RenameInputVersionRef {
  filePath: string;
  source: 'document' | 'disk';
  version: number | undefined;
}

/**
 * IDE-NAV-010: two input version sets compared per file via {source,version} — true if any file's
 * source/version drifted, or the file sets differ (length/missing entries); otherwise false.
 */
export function renameInputsDrifted(
  previous: readonly RenameInputVersionRef[],
  current: readonly RenameInputVersionRef[]
): boolean {
  if (previous.length !== current.length) {
    return true;
  }
  const prevByPath = new Map(previous.map(ref => [ref.filePath, ref] as const));
  for (const ref of current) {
    const before = prevByPath.get(ref.filePath);
    if (!before || before.source !== ref.source || before.version !== ref.version) {
      return true;
    }
  }
  return false;
}

/** Legal shape of a def property/method name (C-style identifier; the entity-name leading-uppercase rule does not apply to members) */
export const DEF_IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Offset → 0-based line/column (vscode.TextEdit coordinates; split on \n, same convention as fake-vscode) */
export function getLineCharacterAtOffset(text: string, offset: number): { line: number; character: number } {
  const clamped = Math.max(0, Math.min(offset, text.length));
  let line = 0;
  let lineStart = 0;
  for (let index = 0; index < clamped; index += 1) {
    if (text[index] === '\n') {
      line += 1;
      lineStart = index + 1;
    }
  }
  return { line, character: clamped - lineStart };
}

const METHOD_SECTION_SET = new Set<string>(DEF_METHOD_SECTIONS);

type DefOwnerCategory = 'entity' | 'interface' | 'component';

interface DefFileEntry {
  filePath: string;
  category: DefOwnerCategory;
  name: string;
}

export interface DefFileSemantics {
  parentName: string | null;
  interfaceNames: string[];
  componentTypeNames: string[];
}

function isIdentifierChar(ch: string | undefined): boolean {
  return !!ch && /[A-Za-z0-9_]/.test(ch);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The identifier word range at the cursor (or one cell right of the word end); returns null when there is no word */
function findIdentifierAtOffset(text: string, offset: number): DefRenameEditRange | null {
  if (offset < 0 || text.length === 0) {
    return null;
  }
  let start = offset;
  if (start >= text.length || !isIdentifierChar(text[start])) {
    if (start > 0 && isIdentifierChar(text[start - 1])) {
      start -= 1;
    } else {
      return null;
    }
  }
  while (start > 0 && isIdentifierChar(text[start - 1])) {
    start -= 1;
  }
  let end = start + 1;
  while (end < text.length && isIdentifierChar(text[end])) {
    end += 1;
  }
  return { start, end };
}

/**
 * Exact range of the name inside an element tag. The tokenizer allows whitespace forms like `< hp>`/`</ hp>`,
 * so tagStart+1 cannot be taken blindly; re-match against the tag text.
 */
function getTagNameRange(
  text: string,
  element: DefElementNode,
  part: 'open' | 'close'
): DefRenameEditRange | null {
  const tagStart = part === 'open' ? element.tagStart : element.closeTagStart;
  const tagEnd = part === 'open' ? element.tagEnd : element.closeTagEnd;
  // Self-closing elements have closeTagStart === closeTagEnd and are naturally excluded
  if (tagStart < 0 || tagEnd <= tagStart || tagEnd > text.length) {
    return null;
  }
  const match = new RegExp(`^<\\s*/?\\s*${escapeRegExp(element.name)}\\b`)
    .exec(text.slice(tagStart, tagEnd));
  // Unreachable (settled in batch 62): tagStart/tagEnd/name all come from one parse of the same text
  // (obtained by defParser's tokenizeXml scanning `<`…`>`), so the slice must start with that tag name;
  // out-of-range and self-closing are already caught by the range guards above; this regex has no mismatch path.
  /* istanbul ignore start */
  if (!match) {
    return null;
  }
  /* istanbul ignore stop */
  const start = tagStart + match[0].length - element.name.length;
  return { start, end: start + element.name.length };
}

function containsRange(outer: DefRenameEditRange, inner: DefRenameEditRange): boolean {
  return inner.start >= outer.start && inner.end <= outer.end;
}

function parseDefText(text: string): DefDocument | null {
  try {
    return parseDefDocument(text);
  } catch {
    return null;
  }
}

/**
 * Resolve the renameable symbol at an offset. Requires the cursor to fall on a symbol element's name (open or close tag)
 * and that element to be a direct child of top-level Properties / a method segment; otherwise returns null.
 */
export function resolveRenameSymbolAtOffset(text: string, offset: number): DefRenameSymbol | null {
  const wordRange = findIdentifierAtOffset(text, offset);
  if (!wordRange) {
    return null;
  }
  const document = parseDefText(text);
  if (!document?.root) {
    return null;
  }
  const word = text.slice(wordRange.start, wordRange.end);

  for (const section of getDirectChildElements(document.root)) {
    const isPropertySection = section.name === 'Properties';
    const isMethodSection = METHOD_SECTION_SET.has(section.name);
    if (!isPropertySection && !isMethodSection) {
      continue;
    }
    for (const child of getDirectChildElements(section)) {
      if (child.name !== word) {
        continue;
      }
      for (const part of ['open', 'close'] as const) {
        const nameRange = getTagNameRange(text, child, part);
        if (nameRange && containsRange(nameRange, wordRange)) {
          return {
            kind: isPropertySection ? 'property' : 'method',
            name: word,
            section: isPropertySection ? null : section.name as DefMethodSection,
            wordStart: nameRange.start,
            wordEnd: nameRange.end
          };
        }
      }
    }
  }
  return null;
}

export interface DefRenameConflict {
  /** Conflict face: same-segment method (segment name) / property segment / component segment */
  surface: DefMethodSection | 'Properties' | 'Components';
  name: string;
  /** Conflicting declaration line (1-based) */
  line: number;
  /** IDE-AUD-061: file where the conflict lives (ancestor/descendant outside the declaration file); omittable only when the conflict is inside the declaration file */
  filePath?: string;
}

const offsetToLine = (text: string, offset: number): number =>
  text.slice(0, offset).split('\n').length;

/**
 * IDE-NAV-008: rename target name conflict check. Method name duplication only checks its own segment (same name across segments is legal;
 * reqPos's three segments coexisting is the engine norm); properties and components share the entity member naming face, so any
 * occupation is a conflict. Returns the conflicting declaration position (face + 1-based line) so the caller can reject the edit and state the location,
 * no conflict / illegal name / rename equal to the original → null. Only checks the target def file holding the declaration.
 */
export function findDefRenameConflict(
  text: string,
  symbol: DefRenameSymbol,
  newName: string
): DefRenameConflict | null {
  if (!DEF_IDENTIFIER_PATTERN.test(newName) || newName === symbol.name) {
    return null;
  }
  const document = parseDefText(text);
  if (!document?.root) {
    return null;
  }

  if (symbol.kind === 'method') {
    for (const section of getDirectChildElements(document.root)) {
      if (section.name !== symbol.section) {
        continue;
      }
      for (const child of getDirectChildElements(section)) {
        if (child.name === newName) {
          return {
            surface: section.name as DefMethodSection,
            name: newName,
            line: offsetToLine(text, child.tagStart)
          };
        }
      }
    }
    return null;
  }

  for (const section of getDirectChildElements(document.root)) {
    if (section.name !== 'Properties' && section.name !== 'Components') {
      continue;
    }
    for (const child of getDirectChildElements(section)) {
      if (child.name === newName) {
        return {
          surface: section.name as 'Properties' | 'Components',
          name: newName,
          line: offsetToLine(text, child.tagStart)
        };
      }
    }
  }
  return null;
}

// Member declaration face for closure dedup (renameable members that are top-level direct children of one def text).
// The engine loads parent/interface/component descriptions into the same ScriptDefModule for dedup; here we take member declarations
// on that same naming face; properties/components carry domain bits (Flags-derived) for domain-intersection dedup.
interface RenameMemberDecl {
  kind: 'method' | 'property' | 'component';
  name: string;
  section: DefMethodSection | null;
  domains: Set<string>;
  line: number;
}

// Flags text → domain-bit set (same convention as defAnalyzer.propertyFlagDomains; defRenamer
// does not import defAnalyzer — the latter reverse-depends on this module, avoiding a cycle)
const flagDomainsOfNode = (node: DefElementNode): Set<string> => {
  const flagsNode = getDirectChildElement(node, 'Flags');
  const flagsText = flagsNode?.children.find((child): child is DefTextNode => child.kind === 'text');
  const tokens = (flagsText?.text ?? '').split('|').map(token => token.trim()).filter(Boolean);
  const domains = new Set<string>();
  for (const token of normalizeFlagTokens(tokens.join('|'))) {
    for (const domain of FLAG_TOKEN_DOMAINS[token] ?? []) {
      domains.add(domain);
    }
  }
  return domains;
};

const collectOwnMemberDecls = (text: string): RenameMemberDecl[] => {
  const document = parseDefText(text);
  if (!document?.root) {
    return [];
  }
  const decls: RenameMemberDecl[] = [];
  for (const section of getDirectChildElements(document.root)) {
    if (section.name === 'Properties' || section.name === 'Components') {
      for (const child of getDirectChildElements(section)) {
        decls.push({
          kind: section.name === 'Properties' ? 'property' : 'component',
          name: child.name,
          section: null,
          domains: flagDomainsOfNode(child),
          line: offsetToLine(text, child.tagStart)
        });
      }
    } else if (METHOD_SECTION_SET.has(section.name)) {
      for (const child of getDirectChildElements(section)) {
        decls.push({
          kind: 'method',
          name: child.name,
          section: section.name as DefMethodSection,
          domains: new Set(),
          line: offsetToLine(text, child.tagStart)
        });
      }
    }
  }
  return decls;
};

const domainsOverlap = (left: Set<string>, right: Set<string>): boolean => {
  for (const domain of left) {
    if (right.has(domain)) {
      return true;
    }
  }
  return false;
};

// Engine dedup matrix (same semantics as defAnalyzer; batch 116 checked scriptdef_module.cpp):
// - A component slot goes through addComponentProperty → addPropertyDescription, and with any same-name declaration
//   conflicts unconditionally;
// - Method vs method conflicts only within the same segment (a segment is a namespace; same names in different segments coexist);
// - Method vs property/component: hasPropertyName/hasComponentName reject globally, unconditional conflict;
// - Property vs property/component: findXxxPropertyDescription looks up by domain; conflict only when domain bits intersect.
const memberConflicts = (own: RenameMemberDecl, inherited: RenameMemberDecl): boolean => {
  if (own.kind === 'component' || inherited.kind === 'component') {
    return true;
  }
  if (own.kind === 'method' && inherited.kind === 'method') {
    return own.section === inherited.section;
  }
  if (own.kind !== inherited.kind) {
    return true;
  }
  return domainsOverlap(own.domains, inherited.domains);
};

// The new declaration face after the target symbol is renamed (used to dedup against closure files): methods carry their segment, properties take
// the target declaration's own domain bits; components are not renameable symbols (see the header-note scope), so no branch needed
const resolveTargetRenameDecl = (targetText: string, symbol: DefRenameSymbol): RenameMemberDecl | null => {
  if (symbol.kind === 'method') {
    return { kind: 'method', name: symbol.name, section: symbol.section, domains: new Set(), line: 0 };
  }
  const document = parseDefText(targetText);
  if (!document?.root) {
    return null;
  }
  for (const section of getDirectChildElements(document.root)) {
    if (section.name !== 'Properties') {
      continue;
    }
    for (const child of getDirectChildElements(section)) {
      if (child.name === symbol.name) {
        return {
          kind: 'property',
          name: symbol.name,
          section: null,
          domains: flagDomainsOfNode(child),
          line: 0
        };
      }
    }
  }
  return null;
};

export interface DefRenameClosureConflictOptions {
  targetFilePath: string;
  targetText: string;
  symbol: DefRenameSymbol;
  newName: string;
  /** Cross-file read port (in-place open document returns full buffer text, otherwise falls back to disk); defaults to reading from disk */
  readCrossFileContent?: (filePath: string) => string | null | Promise<string | null>;
}

/**
 * IDE-AUD-061 (R3-F05): the rename conflict precheck now covers the affected inheritance closure. Beyond NAV-008's declaration-file
 * check, it also checks the target entity's ancestor closure (Parent chain + Interfaces mixins) and all
 * descendants (whose ancestor closure contains the target) for whether newName is already taken on the same member naming face; a taken name
 * returns the conflict position (face + 1-based line + file path) so the caller can reject the edit and state the location. The dedup matrix aligns with
 * the engine's ScriptDefModule load semantics and defAnalyzer's inherited-name-collision
 * (domain-bit intersection / same segment / component slot unconditional), unlike NAV-008's narrow face (same-segment method / property·component)
 * — this guards the "analyzer goes 0 → 1 after rename" diagnostic, using the engine's global dedup.
 * Definition root not found (no entities.xml), target unresolvable, illegal name / rename equal to the original → null
 * (the caller keeps NAV-008's declaration-file check; this only adds the closure).
 */
export async function findDefRenameConflictInClosure(
  options: DefRenameClosureConflictOptions
): Promise<DefRenameConflict | null> {
  const results = await findDefRenameConflictsInClosure({
    ...options,
    newNames: [options.newName]
  });
  return results.get(options.newName) ?? null;
}

export interface DefRenameClosureConflictBatchOptions extends Omit<DefRenameClosureConflictOptions, 'newName'> {
  /** All candidate names to check against the same inheritance closure. */
  newNames: readonly string[];
}

/**
 * Batch form of findDefRenameConflictInClosure (I18N-DRAIN spin-fix ticket):
 * the closure walk (defs-root discovery, file listing, content reads,
 * ancestor classification, descendant classification, member-decl parsing)
 * is invariant across candidate names — hoisting it once per (target,
 * symbol) turns the parity recompute's offsets x member-union quadratic into
 * one walk per symbol. Per-name semantics are byte-identical to the single
 * face: illegal names / name equal to the original resolve to null, and each
 * name keeps the first conflict in file order (never overwritten by a later
 * file). The scan stops early once every live name has a conflict, which
 * also keeps the single-name IDE path at its original cost.
 */
export async function findDefRenameConflictsInClosure(
  options: DefRenameClosureConflictBatchOptions
): Promise<Map<string, DefRenameConflict | null>> {
  const { targetFilePath, targetText, symbol, newNames } = options;
  const results = new Map<string, DefRenameConflict | null>();
  for (const name of newNames) {
    results.set(name, null);
  }
  const pending = new Set(
    newNames.filter(name => DEF_IDENTIFIER_PATTERN.test(name) && name !== symbol.name)
  );
  if (pending.size === 0) {
    return results;
  }

  const resolvedTarget = path.resolve(targetFilePath);
  const defsRoot = findEntityDefsRootFromFile(resolvedTarget);
  if (!defsRoot) {
    return results;
  }
  const targetDecl = resolveTargetRenameDecl(targetText, symbol);
  if (!targetDecl) {
    return results;
  }

  const files = await listDefFilesRecursive(defsRoot);
  const fileIndex = new Map<string, DefFileEntry>();
  for (const entry of files) {
    fileIndex.set(entry.filePath, entry);
  }
  const contentCache = new Map<string, string | null | Promise<string | null>>();
  const readContent = async (filePath: string): Promise<string | null> => {
    const resolved = path.resolve(filePath);
    if (!contentCache.has(resolved)) {
      contentCache.set(
        resolved,
        options.readCrossFileContent
          ? options.readCrossFileContent(resolved)
          : readFileOrNull(resolved)
      );
    }
    return (await contentCache.get(resolved)) ?? null;
  };
  const loadSemantics = async (filePath: string): Promise<DefFileSemantics | null> => {
    const content = await readContent(filePath);
    return content === null ? null : parseDefFileSemantics(content);
  };

  const targetEntry = classifyDefFile(defsRoot, resolvedTarget);
  const ancestorClosure = await collectOwnerClosure(targetEntry, defsRoot, fileIndex, loadSemantics);

  for (const entry of files) {
    if (entry.filePath === targetEntry.filePath) {
      continue;
    }
    // RUST-001: yield a host macrotask per file, so the closure walk no longer blocks the whole segment.
    await yieldToHost();
    const content = await readContent(entry.filePath);
    if (content === null) {
      continue;
    }
    const isAncestor = ancestorClosure.has(entry.filePath);
    const isDescendant = (
      await collectOwnerClosure(entry, defsRoot, fileIndex, loadSemantics)
    ).has(targetEntry.filePath);
    if (!isAncestor && !isDescendant) {
      continue;
    }
    for (const decl of collectOwnMemberDecls(content)) {
      if (!pending.has(decl.name)) {
        continue;
      }
      if (memberConflicts(decl, targetDecl)) {
        results.set(decl.name, {
          surface: decl.section ?? (decl.kind === 'property' ? 'Properties' : 'Components'),
          name: decl.name,
          line: decl.line,
          filePath: entry.filePath
        });
        pending.delete(decl.name);
      }
    }
    if (pending.size === 0) {
      break;
    }
  }
  return results;
}

/** Collect all name ranges of a symbol in one def text (open tags + non-self-closing close tags) */
export function collectRenameEditsInText(text: string, symbol: DefRenameSymbol): DefRenameEditRange[] {
  const document = parseDefText(text);
  if (!document?.root) {
    return [];
  }
  const ranges: DefRenameEditRange[] = [];
  for (const section of getDirectChildElements(document.root)) {
    const sectionMatches = symbol.kind === 'method'
      ? section.name === symbol.section
      : section.name === 'Properties';
    if (!sectionMatches) {
      continue;
    }
    for (const child of getDirectChildElements(section)) {
      if (child.name !== symbol.name) {
        continue;
      }
      const open = getTagNameRange(text, child, 'open');
      // Unreachable (settled in batch 68): the open side's tagStart/tagEnd come from defParser's
      // tokenizeXml — each element first builds a node, then backfills via open/self tokens, and both always satisfy
      // tagStart ≥ 0 and tagEnd > tagStart and never past the text length ⇒ the range guard is
      // always false on the open side, open is always true, the null/false arm has no trigger path (the close side is reached
      // for real via self-closing closeTagStart === closeTagEnd). Branch entries (including the covered true arm)
      // leave the denominator as the range moves out; the true arm's behavior is locked by existing rename cases.
      /* istanbul ignore start */
      if (open) {
      /* istanbul ignore stop */
        ranges.push(open);
      }
      const close = getTagNameRange(text, child, 'close');
      if (close) {
        ranges.push(close);
      }
    }
  }
  return ranges.sort((left, right) => left.start - right.start);
}

// RUST-001: def corpus read/parse made async — reads go through fs.promises, the parse stage yields the host
// per file (yieldToHost), so the closure walk no longer squeezes the defs root into a host-sync segment.
const yieldToHost = (): Promise<void> => new Promise<void>(resolve => setImmediate(resolve));

async function readFileOrNull(filePath: string): Promise<string | null> {
  try {
    // Shared source-text cache accounting entry (2026-11-24 cache closure batch): the rename-chain walk shares cached source text with the definition/reference chains
    return await readFileUtf8Recorded(filePath);
  } catch {
    return null;
  }
}

function isPathInside(baseDir: string, targetPath: string): boolean {
  const relative = path.relative(baseDir, targetPath);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/**
 * Derive the entity_defs definition root by walking up from the target file: in KBEngine's conventional layout entities.xml is in
 * entity_defs' parent directory, so after hitting a directory containing entities.xml we must confirm the target file really sits under
 * its entity_defs subtree; if entities.xml is not found return null (the caller degrades to same-file only).
 */
export function findEntityDefsRootFromFile(filePath: string): string | null {
  const resolved = path.resolve(filePath);
  let dir = path.dirname(resolved);
  for (;;) {
    if (fs.existsSync(path.join(dir, 'entities.xml'))) {
      const defsRoot = path.join(dir, 'entity_defs');
      if (isPathInside(defsRoot, resolved)) {
        return defsRoot;
      }
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return null;
    }
    dir = parent;
  }
}

/** The caller guarantees filePath is inside defsRoot (the root is derived/enumerated upward from the target file itself), so no re-check needed */
function classifyDefFile(defsRoot: string, filePath: string): DefFileEntry {
  const relative = path.relative(defsRoot, filePath).split(path.sep);
  let category: DefOwnerCategory = 'entity';
  if (relative.some(segment => segment === 'interfaces')) {
    category = 'interface';
  } else if (relative.some(segment => segment === 'components')) {
    category = 'component';
  }
  return {
    filePath: path.resolve(filePath),
    category,
    name: path.basename(filePath, '.def')
  };
}

async function listDefFilesRecursive(defsRoot: string): Promise<DefFileEntry[]> {
  const entries: DefFileEntry[] = [];
  const walk = async (dir: string): Promise<void> => {
    let dirents: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>;
    try {
      dirents = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const dirent of dirents) {
      const fullPath = path.join(dir, dirent.name);
      if (dirent.isDirectory()) {
        await walk(fullPath);
      } else if (dirent.isFile() && dirent.name.toLowerCase().endsWith('.def')) {
        entries.push(classifyDefFile(defsRoot, fullPath));
      }
    }
  };
  await walk(defsRoot);
  return entries.sort((left, right) => left.filePath.localeCompare(right.filePath));
}

/**
 * Under `<Interfaces>` the engine only recognizes these four wrapper spellings (entitydef.cpp:563-566,
 * case-sensitive); child elements named directly by interface name (e.g. `<MoveIface/>`) are not loaded by the engine,
 * and are not followed here either.
 */
export const INTERFACE_WRAPPER_NAMES = new Set(['interface', 'Interface', 'type', 'Type']);

/**
 * The engine's name-taking semantics (entitydef.cpp's value for `<Parent>`/interface wrappers:
 * after `enterNode` gets an element it takes its **first child node**, then via xml.cpp's
 * `getKey = kbe_trim(node->Value())` — a text node yields its text, an element its tag name):
 * `<Parent> Hero </Parent>` and `<Parent><Hero/></Parent>` both yield 'Hero'.
 * Batch 111 checked the tinyxml source and corrected the whitespace convention: when tinyxml parses with condenseWhiteSpace=true
 * (the default, unchanged by KBEngine), pure-whitespace text nodes between elements are dropped by TiXmlElement::Parse
 * 's Blank() branch (tinyxmlparser.cpp:1204-1213) and never become child nodes —
 * under newline/indent layout the first child node is still the first non-whitespace content, so `<Parent>` wrapping
 * `<Hero/>` with newline/indent still loads. This extension's def parser keeps whitespace text nodes; here pure-whitespace text is skipped
 * per the engine convention; mixed content still only takes the first non-whitespace child node (text preferred).
 */
export function getReferenceTargetName(node: DefElementNode): string {
  for (const child of node.children) {
    if (child.kind === 'text') {
      const text = child.text.trim();
      if (text) {
        return text;
      }
      continue;
    }
    return child.name.trim();
  }
  return '';
}

/** A def file's direct semantic face: the Parent name + Interfaces reference names (aligned with the engine load syntax).
 * Since batch 111 the navigation side reuses this too: the method-implementation candidate script closure walks the Parent/
 * Interfaces chain with the same semantics, avoiding two copies of the engine value-taking convention. */
export function parseDefFileSemantics(content: string): DefFileSemantics | null {
  const document = parseDefText(content);
  if (!document?.root) {
    return null;
  }
  const parentNode = getDirectChildElement(document.root, 'Parent');
  const parentName = parentNode ? getReferenceTargetName(parentNode) || null : null;
  const interfaceNames: string[] = [];
  for (const section of getDirectChildElements(document.root)) {
    if (section.name !== 'Interfaces') {
      continue;
    }
    for (const reference of getDirectChildElements(section)) {
      if (!INTERFACE_WRAPPER_NAMES.has(reference.name)) {
        continue;
      }
      // Self-closing/empty wrappers yield an empty name, equivalent to a dangling reference, skipped (the engine gets no name either)
      const name = getReferenceTargetName(reference);
      if (name) {
        interfaceNames.push(name);
      }
    }
  }

  // Under a component slot <Components>, each slot takes its <Type> value (the component def name), same
  // convention as parseComponentRefs; malformed slots without <Type> produce no candidate. 2026-10-12
  // User directive: component scripts under base/cell must also enter the method-implementation candidate chain.
  const componentTypeNames: string[] = [];
  for (const section of getDirectChildElements(document.root)) {
    if (section.name !== 'Components') {
      continue;
    }
    for (const slot of getDirectChildElements(section)) {
      const typeNameNode = getDirectChildElement(slot, 'Type');
      const typeName = typeNameNode ? getReferenceTargetName(typeNameNode) : '';
      if (typeName) {
        componentTypeNames.push(typeName);
      }
    }
  }
  return { parentName, interfaceNames, componentTypeNames };
}

interface DefLinkPaths {
  parentPath: string | null;
  interfacePaths: string[];
}

/**
 * The engine's edge-resolution face (entitydef.cpp): an entity's Parent is flattened at the definition root (`<root>/<P>.def`,
 * loadParentClass L890-920); interfaces are fixed under the interfaces/ subdirectory (loadInterfaces
 * L551-640, components also resolve from the original definition root, L765); a component def's Parent resolves inside components/
 * (loadComponents L774). Interface files do not read Parent at load (loadInterfaces
 * only recurses description/DetailLevel/interfaces, not loadParentClass) — their `<Parent>` declaration
 * is invisible to the engine, and no edge is produced here either.
 */
function resolveLinkPaths(defsRoot: string, entry: DefFileEntry, semantics: DefFileSemantics): DefLinkPaths {
  const interfacePaths = semantics.interfaceNames.map(name =>
    path.join(defsRoot, 'interfaces', `${name}.def`));
  let parentPath: string | null = null;
  if (semantics.parentName && entry.category !== 'interface') {
    const parentDir = entry.category === 'component'
      ? path.join(defsRoot, 'components')
      : defsRoot;
    parentPath = path.join(parentDir, `${semantics.parentName}.def`);
  }
  return { parentPath, interfacePaths };
}

/**
 * A file owner's ancestor closure (Parent chain + Interfaces mixins, transitive); the value is the hit file's
 * absolute path — resolved exactly along the engine load path; dangling references produce no edge.
 */
async function collectOwnerClosure(
  entry: DefFileEntry,
  defsRoot: string,
  fileIndex: Map<string, DefFileEntry>,
  loadSemantics: (filePath: string) => Promise<DefFileSemantics | null>
): Promise<Set<string>> {
  const closure = new Set<string>();
  const seen = new Set<string>([entry.filePath]);
  const queue: DefFileEntry[] = [entry];
  while (queue.length > 0) {
    const current = queue.shift() as DefFileEntry;
    const semantics = await loadSemantics(current.filePath);
    if (!semantics) {
      continue;
    }
    const links = resolveLinkPaths(defsRoot, current, semantics);
    for (const targetPath of [links.parentPath, ...links.interfacePaths]) {
      if (!targetPath) {
        continue;
      }
      const targetEntry = fileIndex.get(path.resolve(targetPath));
      if (!targetEntry) {
        continue;
      }
      closure.add(targetEntry.filePath);
      if (!seen.has(targetEntry.filePath)) {
        seen.add(targetEntry.filePath);
        queue.push(targetEntry);
      }
    }
  }
  return closure;
}

/**
 * Compute all edits for the rename: same-name symbols in the target file + same-name restatements in descendant defs.
 * Returns an empty array when the new name is illegal or equal to the original, or the target file cannot be resolved (the provider layer normalizes to null).
 */
export async function computeDefRenameEdits(options: DefRenameOptions): Promise<DefRenameFileEdits[]> {
  const { targetFilePath, targetText, symbol, newName } = options;
  if (!DEF_IDENTIFIER_PATTERN.test(newName) || newName === symbol.name) {
    return [];
  }

  const resolvedTarget = path.resolve(targetFilePath);
  const targetEdits = collectRenameEditsInText(targetText, symbol);
  const results: DefRenameFileEdits[] = targetEdits.length > 0
    ? [{ filePath: resolvedTarget, edits: targetEdits, text: targetText }]
    : [];
  if (targetEdits.length === 0) {
    return results;
  }

  const defsRoot = findEntityDefsRootFromFile(resolvedTarget);
  if (!defsRoot) {
    return results;
  }
  const targetEntry = classifyDefFile(defsRoot, resolvedTarget);

  const files = await listDefFilesRecursive(defsRoot);
  const fileIndex = new Map<string, DefFileEntry>();
  for (const entry of files) {
    fileIndex.set(entry.filePath, entry);
  }

  // Each file is read at most once: the semantic face and the edit face share one copy of the content (null when unreadable).
  // IDE-NAV-009: when an injected read port is present prefer it (dirty buffer), otherwise read from disk
  const contentCache = new Map<string, string | null | Promise<string | null>>();
  const readContent = async (filePath: string): Promise<string | null> => {
    if (!contentCache.has(filePath)) {
      contentCache.set(
        filePath,
        options.readCrossFileContent
          ? options.readCrossFileContent(filePath)
          : readFileOrNull(filePath)
      );
    }
    return (await contentCache.get(filePath)) ?? null;
  };
  const loadSemantics = async (filePath: string): Promise<DefFileSemantics | null> => {
    const content = await readContent(filePath);
    return content === null ? null : parseDefFileSemantics(content);
  };

  for (const entry of files) {
    if (entry.filePath === targetEntry.filePath) {
      continue;
    }
    // RUST-001: yield a host macrotask per file, so cross-file edit computation no longer blocks the whole segment.
    await yieldToHost();
    const content = await readContent(entry.filePath);
    if (content === null) {
      continue;
    }
    const closure = await collectOwnerClosure(entry, defsRoot, fileIndex, loadSemantics);
    if (!closure.has(targetEntry.filePath)) {
      continue;
    }
    const edits = collectRenameEditsInText(content, symbol);
    if (edits.length > 0) {
      results.push({ filePath: entry.filePath, edits, text: content });
    }
  }

  return results.sort((left, right) => left.filePath.localeCompare(right.filePath));
}

export function getTagNameRangeForGraph(
  text: string,
  element: DefElementNode,
  part: 'open' | 'close'
): { start: number; end: number } | null {
  return getTagNameRange(text, element, part);
}
