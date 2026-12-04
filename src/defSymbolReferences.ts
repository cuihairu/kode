/**
 * IDE-NAV-018: reference lookup (Shift+F12) for type / entity / interface
 * names inside a def.
 *
 * User feedback (2026-10-30): Shift+F12 inside a def showed no references.
 * NAV-001/002/003 already cover method names (implementations + receiver
 * calls) and property names (self accesses), but type names (<Type>/<Arg>/<of>
 * values), entity names (<Parent> values) and interface names (<Interface>
 * values) were not on the reference chain — findDefSymbolInfo only knows the
 * Properties/method sections, so those symbols fell to null (see
 * languageProviders.getSymbolNodeInfo). This module adds:
 *
 *  - type name (types.xml custom type) -> every .def/.types.xml use across
 *    the workspace (reuses scanTypeReferencesInXml, same scan contract as
 *    NAV-017);
 *  - type name (entity type) -> <Parent>/<Type> uses across all workspace .def;
 *  - entity name (<Parent> value) -> <Parent>/<Type> uses across all workspace
 *    .def plus the entity def;
 *  - interface name (<Interface> value) -> <Interface> uses across all
 *    workspace .def plus the interface def.
 *
 * Built-in types (UINT32 etc.) and container literals (ARRAY/FIXED_DICT) have
 * no reference face (same as NAV-017). includeDeclaration semantics match the
 * def face (true keeps the declaration, false returns reference locations
 * only); an empty result faithfully returns null (caller contract, nothing is
 * fabricated).
 */

import * as vscode from 'vscode';
import { readFileSyncUtf8Recorded } from './backend/fileReadMetrics';
import {
  DefDocument,
  DefElementNode,
  tryParseDefDocument,
  getLineNumberAt,
  findTextNodeAtOffset,
  findDeepestElementAtOffset
} from './backend/defParser';
import { findFilesAcrossRoots } from './scanRoots';
import { KBENGINE_TYPES, FIXED_DICT_TYPE_NAME } from './backend/kbengineMetadata';
import {
  findCustomTypeInfo,
  findCustomTypeDeclarationInfo,
  findDefinitionFileByCategory,
  findEntityDefinitionFile,
  getWorkspaceRootForDocument
} from './definitionWorkspace';
import { scanTypeReferencesInXml, type TypesXmlRefSite } from './typesXmlReferences';
import { INTERFACE_WRAPPER_NAMES } from './backend/defRenamer';

/** Container literals are not type symbols (same contract as scanTypeReferencesInXml) */
const CONTAINER_LITERALS = new Set(['ARRAY', FIXED_DICT_TYPE_NAME]);

export type DefSymbolReferenceKind = 'type' | 'parent' | 'interface';

export interface DefSymbolReferenceTarget {
  kind: DefSymbolReferenceKind;
  name: string;
}

/** The word at the offset (same rule as vscode getWordRangeAtPosition /\w+/) */
function wordAt(content: string, offset: number): string {
  let start = offset;
  let end = offset;
  while (start > 0 && /\w/.test(content[start - 1])) {
    start -= 1;
  }
  while (end < content.length && /\w/.test(content[end])) {
    end += 1;
  }
  return content.slice(start, end);
}

/**
 * Classifies the reference kind of the symbol under the def cursor: inside a
 * <Type>/<Arg>/<of> value it is a type name, inside a <Parent> value a parent
 * entity name, inside an <Interface> value under <Interfaces> an interface
 * name. Tag names / container literals / other contexts return null.
 */
export function resolveDefSymbolReferenceTarget(
  content: string,
  offset: number
): DefSymbolReferenceTarget | null {
  const document = tryParseDefDocument(content);
  if (!document?.root) {
    return null;
  }
  const textNode = findTextNodeAtOffset(document.root, offset);
  const element = textNode?.parent ?? findDeepestElementAtOffset(document.root, offset);
  if (!element) {
    return null;
  }
  const word = wordAt(content, offset);
  if (!word || CONTAINER_LITERALS.has(word)) {
    return null;
  }

  let node: DefElementNode | null = element;
  while (node) {
    // KR-AUD-77: the engine accepts four wrapper spellings under <Interfaces> (interface/Interface/
    // type/Type, entitydef.cpp:563-566) — a wrapper hanging directly under <Interfaces> takes priority over
    // the Type branch below and is judged an interface reference; a same-named <Type> outside <Interfaces> stays a property type.
    if (
      INTERFACE_WRAPPER_NAMES.has(node.name) &&
      node.parent?.name === 'Interfaces' &&
      offset >= node.contentStart &&
      offset <= node.contentEnd
    ) {
      return { kind: 'interface', name: word };
    }
    if (
      (node.name === 'Type' || node.name === 'Arg' || node.name === 'of') &&
      offset >= node.contentStart &&
      offset <= node.contentEnd
    ) {
      return { kind: 'type', name: word };
    }
    if (node.name === 'Parent' && offset >= node.contentStart && offset <= node.contentEnd) {
      return { kind: 'parent', name: word };
    }
    if (node.name === 'Interfaces' && offset >= node.contentStart && offset <= node.contentEnd) {
      return { kind: 'interface', name: word };
    }
    node = node.parent;
  }
  return null;
}

/** Reads file content, preferring open document buffers (same contract as the navigation landing); the disk leg goes through the shared raw-text cache accounting entry (2026-11-24 cache closure batch) */
function readFileContentForScan(filePath: string): string {
  const openDocument = vscode.workspace.textDocuments.find(doc => doc.fileName === filePath);
  return openDocument ? openDocument.getText() : readFileSyncUtf8Recorded(filePath);
}

function walkElements(node: DefElementNode, visit: (el: DefElementNode) => void): void {
  visit(node);
  for (const child of node.children) {
    if (child.kind === 'element') {
      walkElements(child, visit);
    }
  }
}

/** Locates each whitespace-separated token in the [startOffset,endOffset) value range and records the ones equal to target */
function collectTokenSites(
  document: DefDocument,
  file: string,
  startOffset: number,
  endOffset: number,
  target: string,
  sites: TypesXmlRefSite[]
): void {
  const raw = document.text.slice(startOffset, endOffset);
  let searchFrom = startOffset;
  for (const token of raw.split(/\s+/)) {
    if (token.length === 0) {
      continue;
    }
    const idx = document.text.indexOf(token, searchFrom);
    if (idx === -1 || idx >= endOffset) {
      break;
    }
    if (token === target) {
      sites.push({
        file,
        line: getLineNumberAt(document, idx) - 1,
        start: idx - document.lineStarts[getLineNumberAt(document, idx) - 1],
        end: idx - document.lineStarts[getLineNumberAt(document, idx) - 1] + token.length
      });
    }
    searchFrom = idx + token.length;
  }
}

/** Scans one def's content for every reference location where a <tagName> value equals target */
function scanDefTagValueSites(
  content: string,
  file: string,
  tagName: string,
  target: string,
  onlyDirectInterfacesChild = false
): TypesXmlRefSite[] {
  const document = tryParseDefDocument(content);
  if (!document?.root) {
    return [];
  }
  const sites: TypesXmlRefSite[] = [];
  walkElements(document.root, el => {
    if (el.name !== tagName) {
      return;
    }
    // KR-AUD-77: an interface wrapper counts as an interface reference only when hanging directly under <Interfaces>
    if (onlyDirectInterfacesChild && el.parent?.name !== 'Interfaces') {
      return;
    }
    collectTokenSites(document, file, el.contentStart, el.contentEnd, target, sites);
  });
  return sites;
}

async function enumerateDefFiles(
  token?: vscode.CancellationToken
): Promise<string[]> {
  const uris = await findFilesAcrossRoots('**/*.def', null, token);
  return uris.map(uri => uri.fsPath);
}

/** Uses of the target type name across workspace .def + types.xml (reuses the NAV-017 scan) */
async function collectCustomTypeSites(
  name: string,
  token?: vscode.CancellationToken
): Promise<TypesXmlRefSite[]> {
  const [defFiles, typesXmlFiles] = await Promise.all([
    findFilesAcrossRoots('**/*.def', null, token),
    findFilesAcrossRoots('**/types.xml', null, token)
  ]);
  const files = [...defFiles.map(uri => uri.fsPath), ...typesXmlFiles.map(uri => uri.fsPath)];
  const sites: TypesXmlRefSite[] = [];
  for (const file of files) {
    if (token?.isCancellationRequested) {
      return sites;
    }
    try {
      sites.push(...scanTypeReferencesInXml(readFileContentForScan(file), file, name));
    } catch {
      // A single failed file read never drags down the whole reference query
    }
  }
  return sites;
}

/** Reference locations of the target entity name across workspace .def: <Parent> child entities + <Type>/<Arg>/<of> entity references */
async function collectEntitySites(
  name: string,
  token?: vscode.CancellationToken
): Promise<TypesXmlRefSite[]> {
  const defFiles = await enumerateDefFiles(token);
  const sites: TypesXmlRefSite[] = [];
  for (const file of defFiles) {
    if (token?.isCancellationRequested) {
      return sites;
    }
    let content: string;
    try {
      content = readFileContentForScan(file);
    } catch {
      continue;
    }
    sites.push(...scanDefTagValueSites(content, file, 'Parent', name));
    sites.push(...scanTypeReferencesInXml(content, file, name));
  }
  return sites;
}

/** Reference locations of the target interface name across workspace .def: <Interface> values */
async function collectInterfaceSites(
  name: string,
  token?: vscode.CancellationToken
): Promise<TypesXmlRefSite[]> {
  const defFiles = await enumerateDefFiles(token);
  const sites: TypesXmlRefSite[] = [];
  for (const file of defFiles) {
    if (token?.isCancellationRequested) {
      return sites;
    }
    let content: string;
    try {
      content = readFileContentForScan(file);
    } catch {
      continue;
    }
    // KR-AUD-77: the engine accepts four wrapper spellings (reuses defRenamer.INTERFACE_WRAPPER_NAMES,
    // entitydef.cpp:563-566); only wrappers hanging directly under <Interfaces> count as interface references,
    // same-named elements such as property <Type> are never miscounted.
    sites.push(
      ...[...INTERFACE_WRAPPER_NAMES].flatMap(tag =>
        scanDefTagValueSites(content, file, tag, name, true)
      )
    );
  }
  return sites;
}

function toLocation(site: TypesXmlRefSite): vscode.Location {
  return new vscode.Location(
    vscode.Uri.file(site.file),
    new vscode.Position(site.line, site.start)
  );
}

/**
 * Entry for reference lookups of type / entity / interface names inside a
 * def. Returns null when the cursor is not on one of those symbols (or the
 * symbol cannot be resolved); an empty result also returns null (caller
 * contract, nothing is fabricated).
 */
export async function provideDefSymbolReferences(
  document: vscode.TextDocument,
  position: vscode.Position,
  includeDeclaration: boolean,
  token?: vscode.CancellationToken
): Promise<vscode.Location[] | null> {
  if (token?.isCancellationRequested) {
    return null;
  }
  const target = resolveDefSymbolReferenceTarget(document.getText(), document.offsetAt(position));
  if (!target) {
    return null;
  }
  const builtIns = new Set(KBENGINE_TYPES.map(type => type.name));
  if (builtIns.has(target.name)) {
    return null;
  }
  const workspaceRoot = getWorkspaceRootForDocument(document);
  if (!workspaceRoot) {
    return null;
  }

  let declarationLocation: vscode.Location | null = null;
  let sites: TypesXmlRefSite[] = [];

  if (target.kind === 'type') {
    // Custom types (types.xml) -> workspace-wide uses + the types.xml declaration
    if (findCustomTypeInfo(target.name, document)) {
      sites = await collectCustomTypeSites(target.name, token);
      const decl = findCustomTypeDeclarationInfo(target.name, workspaceRoot);
      if (decl) {
        declarationLocation = new vscode.Location(
          vscode.Uri.file(decl.filePath),
          new vscode.Position(decl.line - 1, 0)
        );
      }
    } else if (findEntityDefinitionFile(target.name, document)) {
      // Entity types -> entity references + the entity def
      sites = await collectEntitySites(target.name, token);
      const entityPath = findEntityDefinitionFile(target.name, document);
      if (entityPath) {
        declarationLocation = new vscode.Location(vscode.Uri.file(entityPath), new vscode.Position(0, 0));
      }
    } else {
      return null;
    }
  } else if (target.kind === 'parent') {
    const entityPath = findEntityDefinitionFile(target.name, document);
    if (!entityPath) {
      return null;
    }
    sites = await collectEntitySites(target.name, token);
    declarationLocation = new vscode.Location(vscode.Uri.file(entityPath), new vscode.Position(0, 0));
  } else {
    // interface
    sites = await collectInterfaceSites(target.name, token);
    const ifacePath = findDefinitionFileByCategory(target.name, 'interface', document);
    if (ifacePath) {
      declarationLocation = new vscode.Location(vscode.Uri.file(ifacePath), new vscode.Position(0, 0));
    }
  }

  if (token?.isCancellationRequested) {
    return null;
  }

  const locations: vscode.Location[] = [];
  const seen = new Set<string>();
  if (includeDeclaration && declarationLocation) {
    const key = `${declarationLocation.uri.fsPath}:${declarationLocation.range.start.line}`;
    seen.add(key);
    locations.push(declarationLocation);
  }
  for (const site of sites) {
    const key = `${site.file}:${site.line}:${site.start}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    locations.push(toLocation(site));
  }
  if (locations.length === 0) {
    return null;
  }
  return locations;
}
