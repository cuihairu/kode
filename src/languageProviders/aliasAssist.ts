import * as vscode from 'vscode';
import {
  getDirectChildElements,
  parseDefDocument,
  type DefDocument,
  type DefElementNode
} from '../backend/defParser';
import { KBENGINE_TYPES } from '../backend/kbengineMetadata';
import { getEntityCustomTypesSnapshot, getWorkspaceRootForDocument, type CustomTypeInfo } from '../definitionWorkspace';
import { scanTypeReferencesInXml } from '../typesXmlReferences';
import { findFilesAcrossRoots } from '../scanRoots';
import { readFileSyncUtf8Recorded } from '../backend/fileReadMetrics';

/**
 * alias.xml direct editing capability (KODE-SYN-003): completion and jump at the entry target position.
 *
 * Engine loading context (datatypes.cpp loadTypes single pass): alias.xml is loaded after types.xml; an entry target
 * may only resolve to builtin names, names already registered in types.xml and alias names declared **earlier in this
 * file** (forward references/cycles abort with an engine error). The two provider supply only within this resolvable domain:
 * completion never offers later names, jump lands only on resolvable declaration positions, document identity never guessed.
 *
 * Thin pure vscode provider shell: the registry goes uniformly through getEntityCustomTypesSnapshot
 * (semantic index snapshot; unsaved types.xml edits take effect immediately through the open-version advance);
 * unsaved entries in this file are parsed from the buffer text, same loading context as the
 * diagnostics face validateAliasXmlDocument.
 */

/** Target-position context of a top-level alias.xml entry (direct child of the root) */
interface AliasEntryContext {
  /** Top-level entry under the cursor */
  entry: DefElementNode;
  /** Entry name (alias name) */
  entryName: string;
}

/** Resolvable-domain entries (shared by completion/jump): entries of this file before the cursor, or the types.xml registry face */
interface ResolvableEntry {
  name: string;
  /** This file's entries: same-document range; types.xml entries: file + line */
  location:
    | { kind: 'document'; entry: DefElementNode }
    | { kind: 'registry'; info: CustomTypeInfo };
}

/** Word at the word boundary (same criteria as typesXmlReferences wordAt: identifier characters) */
function wordAt(content: string, offset: number): string {
  const isWordChar = (ch: string) => /[A-Za-z0-9_]/.test(ch);
  let start = offset;
  while (start > 0 && isWordChar(content[start - 1])) {
    start -= 1;
  }
  let end = offset;
  while (end < content.length && isWordChar(content[end])) {
    end += 1;
  }
  return content.slice(start, end);
}

/** Parse the alias.xml document (malformed returns null, same zero-finding criteria as the diagnostics face) */
function parseAliasDocument(content: string): DefDocument | null {
  try {
    const document = parseDefDocument(content);
    return document.root ? document : null;
  } catch {
    return null;
  }
}

/**
 * Whether the cursor is inside a top-level entry, giving the entry context. Target position = inside the entry body (after the opening tag);
 * cursor on the entry name / closing tag is not a target position (that is the alias declaration itself, not in this module's supply domain).
 */
function aliasEntryContextAt(document: DefDocument, offset: number): AliasEntryContext | null {
  if (!document.root) {
    return null;
  }
  for (const entry of getDirectChildElements(document.root)) {
    if (offset >= entry.tagStart && offset <= entry.closeTagEnd) {
      // the entry-name segment (inside the opening tag) is not a target position
      if (offset < entry.contentStart) {
        return null;
      }
      return { entry, entryName: entry.name.trim() };
    }
  }
  return null;
}

/** Target word at the cursor: supplied only when there is a word at the target position; ARRAY/FIXED_DICT are declaration keywords, not reference names */
function targetWordAt(content: string, document: DefDocument, offset: number): string | null {
  const context = aliasEntryContextAt(document, offset);
  if (!context) {
    return null;
  }
  const word = wordAt(content, offset);
  if (!word || word === 'ARRAY' || word === 'FIXED_DICT') {
    return null;
  }
  return word;
}

/**
 * Three sources of the resolvable domain (engine single-pass loading order):
 * (1) entries of this file before the cursor (including unsaved buffer entries; `excludeName` = the entry the cursor is in
 *   -- the engine has not registered this entry when reading the directive, self-reference and forward reference share the criteria);
 * (2) the types.xml registry face (snapshot, alias.xml sources filtered out -- alias entries only honour this file's order).
 * The builtin list is carried separately by the BUILTIN set, not listed here.
 */
function resolvableEntriesBefore(
  document: DefDocument,
  offset: number,
  registry: readonly CustomTypeInfo[],
  excludeName?: string
): ResolvableEntry[] {
  const entries: ResolvableEntry[] = [];
  const seen = new Set<string>();
  if (document.root) {
    for (const entry of getDirectChildElements(document.root)) {
      const name = entry.name.trim();
      if (
        !name ||
        name.startsWith('_') ||
        entry.contentStart >= offset ||
        name === excludeName
      ) {
        continue;
      }
      if (seen.has(name.toLowerCase())) {
        continue;
      }
      seen.add(name.toLowerCase());
      entries.push({ name, location: { kind: 'document', entry } });
    }
  }
  for (const info of registry) {
    if (info.filePath.endsWith('alias.xml') || info.name.startsWith('_')) {
      continue;
    }
    if (seen.has(info.name.toLowerCase())) {
      continue;
    }
    seen.add(info.name.toLowerCase());
    entries.push({ name: info.name, location: { kind: 'registry', info } });
  }
  return entries;
}

/** Builtin type name set (completion supply + jump negative check: builtin names have no file landing spot, returns empty) */
const BUILTIN_NAMES: ReadonlySet<string> = new Set(KBENGINE_TYPES.map(item => item.name));

export async function provideAliasXmlCompletionItems(
  document: vscode.TextDocument,
  position: vscode.Position
): Promise<vscode.CompletionItem[]> {
  const content = document.getText();
  const parsed = parseAliasDocument(content);
  if (!parsed) {
    return [];
  }
  const offset = document.offsetAt(position);
  // target-position context: the cursor must be inside a top-level entry body (after the opening tag), otherwise zero supply
  if (!aliasEntryContextAt(parsed, offset)) {
    return [];
  }
  const root = getWorkspaceRootForDocument(document) ?? '';
  const registry = root ? getEntityCustomTypesSnapshot(root) : [];
  const enclosing = aliasEntryContextAt(parsed, offset);
  const items: vscode.CompletionItem[] = [];

  // declaration keywords (engine directive branches: FIXED_DICT/ARRAY composite structure entry)
  for (const keyword of ['ARRAY', 'FIXED_DICT'] as const) {
    const item = new vscode.CompletionItem(
      keyword,
      vscode.CompletionItemKind.Keyword
    );
    item.detail = '复合类型声明关键字';
    items.push(item);
  }
  // builtin types
  for (const builtin of KBENGINE_TYPES) {
    const item = new vscode.CompletionItem(
      builtin.name,
      vscode.CompletionItemKind.Unit
    );
    item.detail = 'KBEngine 内建类型';
    items.push(item);
  }
  // resolvable-domain custom names (this file's entries before the cursor + the types.xml registry face; dedupe built in,
  // the entry the cursor is in excluded = self-reference under the same engine criteria "not yet registered when reading the directive")
  for (const entry of resolvableEntriesBefore(parsed, offset, registry, enclosing?.entryName)) {
    const item = new vscode.CompletionItem(entry.name, vscode.CompletionItemKind.Class);
    item.detail =
      entry.location.kind === 'document'
        ? '本文档先声明的别名'
        : 'types.xml 已注册类型';
    items.push(item);
  }
  return items;
}

export async function provideAliasXmlDefinition(
  document: vscode.TextDocument,
  position: vscode.Position
): Promise<vscode.Location[] | null> {
  const content = document.getText();
  const parsed = parseAliasDocument(content);
  if (!parsed) {
    return null;
  }
  const offset = document.offsetAt(position);
  const word = targetWordAt(content, parsed, offset);
  if (!word) {
    return null;
  }
  // builtin names have no declaration landing spot (the engine builtin table is not a document entity)
  if (BUILTIN_NAMES.has(word)) {
    return [];
  }
  const root = getWorkspaceRootForDocument(document) ?? '';
  const registry = root ? getEntityCustomTypesSnapshot(root) : [];
  const enclosing = aliasEntryContextAt(parsed, offset);
  const hit = resolvableEntriesBefore(parsed, offset, registry, enclosing?.entryName).find(
    entry => entry.name === word
  );
  if (!hit) {
    return [];
  }
  if (hit.location.kind === 'document') {
    const entry = hit.location.entry;
    return [
      new vscode.Location(
        document.uri,
        new vscode.Range(
          document.positionAt(entry.tagStart),
          document.positionAt(entry.closeTagEnd)
        )
      )
    ];
  }
  const info = hit.location.info;
  const targetUri = vscode.Uri.file(info.filePath);
  const startLine = Math.max(0, info.line - 1);
  return [
    new vscode.Location(
      targetUri,
      new vscode.Range(startLine, 0, startLine, Number.MAX_SAFE_INTEGER)
    )
  ];
}

/**
 * IDE-REF-006: alias-declaration references (Shift+F12) — cursor on a
 * top-level alias entry NAME resolves the use sites bound to that declaration:
 *   (1) later entries of the same alias.xml whose target region names the alias
 *       (engine single-pass load order: only later entries can bind);
 *   (2) <Type>/<Arg>/<of> value sites in .def files of the SAME assets root
 *       (the token scan shared with the types.xml reference face).
 * types.xml is excluded by construction — it loads BEFORE alias.xml, so no
 * types.xml site can bind to an alias declaration, and a same-name custom type
 * declared there is a different declaration, never mixed in. Files outside the
 * alias document's assets root are skipped entirely (cross-root same-name
 * aliases and their use sites stay out of the deterministic result).
 */
interface AliasDeclarationContext {
  entry: DefElementNode;
  name: string;
}

/** Cursor on a top-level entry's NAME segment (inside the opening tag). */
function aliasDeclarationAt(
  document: DefDocument,
  content: string,
  offset: number
): AliasDeclarationContext | null {
  if (!document.root) {
    return null;
  }
  for (const entry of getDirectChildElements(document.root)) {
    if (offset < entry.tagStart || offset >= entry.contentStart) {
      continue;
    }
    const name = entry.name.trim();
    if (!name || wordAt(content, offset) !== name) {
      return null;
    }
    return { entry, name };
  }
  return null;
}

/** Assets-root probe for an alias.xml/def file path (truncated at /scripts/). */
function assetsRootOfXmlPath(file: string): string | null {
  const normalized = file.replace(/\\/g, '/');
  const marker = normalized.indexOf('/scripts/');
  return marker > 0 ? normalized.slice(0, marker) : null;
}

/** Escape a name for an exact-word regex. */
function escapeRegexWord(name: string): string {
  return name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export async function provideAliasXmlReferences(
  document: vscode.TextDocument,
  position: vscode.Position,
  includeDeclaration: boolean,
  token?: vscode.CancellationToken
): Promise<vscode.Location[] | null> {
  if (token?.isCancellationRequested) {
    return null;
  }
  const content = document.getText();
  const parsed = parseAliasDocument(content);
  if (!parsed?.root) {
    return null;
  }
  const offset = document.offsetAt(position);
  const declaration = aliasDeclarationAt(parsed, content, offset);
  if (!declaration) {
    return null;
  }
  const sites: Array<{ uri: vscode.Uri; line: number; character: number }> = [];
  // (1) later entries of this file whose target region names the alias
  const namePattern = new RegExp(`(?:^|[^A-Za-z0-9_])(${escapeRegexWord(declaration.name)})(?=[^A-Za-z0-9_]|$)`, 'g');
  for (const entry of getDirectChildElements(parsed.root)) {
    if (entry.contentStart <= declaration.entry.contentStart) {
      continue;
    }
    const body = content.slice(entry.contentStart, entry.closeTagEnd);
    namePattern.lastIndex = 0;
    let match = namePattern.exec(body);
    while (match !== null) {
      const abs = entry.contentStart + match.index + match[0].length - match[1].length;
      const pos = document.positionAt(abs);
      sites.push({ uri: document.uri, line: pos.line, character: pos.character });
      match = namePattern.exec(body);
    }
  }
  // (2) <Type>/<Arg>/<of> value sites in same-assets-root .def files
  const assetsRoot = assetsRootOfXmlPath(document.fileName);
  if (assetsRoot !== null) {
    const defUris = await findFilesAcrossRoots('**/*.def', null, token);
    for (const uri of defUris) {
      if (token?.isCancellationRequested) {
        return null;
      }
      if (assetsRootOfXmlPath(uri.fsPath) !== assetsRoot) {
        continue;
      }
      let text: string;
      try {
        text = readAliasScanText(uri.fsPath);
      } catch {
        continue; // a single-file read failure does not drag down the lookup
      }
      for (const site of scanTypeReferencesInXml(text, uri.fsPath, declaration.name)) {
        sites.push({ uri, line: site.line, character: site.start });
      }
    }
  }
  if (token?.isCancellationRequested) {
    return null;
  }
  if (sites.length === 0) {
    return null;
  }
  const locations = sites.map(
    site => new vscode.Location(site.uri, new vscode.Position(site.line, site.character))
  );
  if (includeDeclaration) {
    locations.unshift(
      new vscode.Location(
        document.uri,
        new vscode.Range(
          document.positionAt(declaration.entry.tagStart + 1),
          document.positionAt(declaration.entry.tagStart + 1 + declaration.name.length)
        )
      )
    );
  }
  return locations;
}

/**
 * Buffer-first file read for the alias scan (open documents count by their
 * current text, closed files read from disk — same contract as the types.xml
 * reference face).
 */
function readAliasScanText(filePath: string): string {
  const openDocument = vscode.workspace.textDocuments.find(doc => doc.fileName === filePath);
  if (openDocument) {
    return openDocument.getText();
  }
  return readFileSyncUtf8Recorded(filePath);
}
