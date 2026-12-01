/**
 * IDE-NAV-017: types.xml symbol reference lookup (Shift+F12).
 *
 * Current gap: KBEngineReferencesProvider only attaches to defDocumentSelector and returns null early for non-.def --
 * types.xml symbols (custom types/aliases) have no reference face. This module fills it:
 *
 * 1. symbol recognition `resolveTypesXmlSymbolName`: when the cursor lands on a
 *    - top-level type declaration name (the element name of `<Foo>...</Foo>`), or
 *    - a type name reference inside a `<Type>`/`<Arg>`/`<of>` value
 *    return that type name; container literals (ARRAY/FIXED_DICT) and implementedBy
 *    (a Python symbol, not a type reference) are not treated as type symbols.
 * 2. reference scan `scanTypeReferencesInXml`: traverses the parse tree, and for `<Type>` value text
 *    (container literals removed) + its `<of>` child text, `<Arg>` value text, free `<of>`
 *    value text, records a reference position for every token equal to the target type name (token-by-token location,
 *    same criteria as collectTypeReferences).
 *
 * Reference positions reconcile with the definition side (findTypeValueDefinitionReference's same-name resolution chain):
 * the definition side resolves by name to the types.xml declaration, the reference side collects all usages by name, consistent both ways.
 * includeDeclaration semantics same as the def face (the flag ignored, reference positions only);
 * an empty result is honestly null, never fabricated (caller convention).
 */

import * as vscode from 'vscode';
import { readFileSyncUtf8Recorded } from './backend/fileReadMetrics';
import {
  DefDocument,
  DefElementNode,
  tryParseDefDocument,
  getLineNumberAt,
  findDeepestElementAtOffset,
  findTextNodeAtOffset
} from './backend/defParser';
import { findFilesAcrossRoots } from './scanRoots';
import { findCustomTypeInfo, getWorkspaceRootForDocument } from './definitionWorkspace';
import { FIXED_DICT_TYPE_NAME } from './backend/kbengineMetadata';

export interface TypesXmlRefSite {
  /** Absolute path of the file containing the reference */
  file: string;
  /** 0-based line number */
  line: number;
  /** In-line character offset (name start) */
  start: number;
  /** In-line character offset (name end, half-open) */
  end: number;
}

/** Container literals are not type references (same criteria as collectTypeReferences) */
const CONTAINER_LITERALS = new Set(['ARRAY', FIXED_DICT_TYPE_NAME]);

/** absolute offset -> in-line character offset (binary search on lineStarts for the line, then derive the column back) */
function charOffsetFor(document: DefDocument, offset: number): number {
  const line0 = getLineNumberAt(document, offset) - 1;
  return offset - document.lineStarts[line0];
}

/**
 * Locate the whitespace-separated tokens of the [startOffset,endOffset) value range one by one;
 * tokens equal to target are recorded as reference positions; with excludeContainers ARRAY/FIXED_DICT are not recorded.
 */
function collectTokenSites(
  document: DefDocument,
  file: string,
  startOffset: number,
  endOffset: number,
  target: string,
  sites: TypesXmlRefSite[],
  excludeContainers: boolean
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
    if (!(excludeContainers && CONTAINER_LITERALS.has(token)) && token === target) {
      sites.push({
        file,
        line: getLineNumberAt(document, idx) - 1,
        start: charOffsetFor(document, idx),
        end: charOffsetFor(document, idx) + token.length
      });
    }
    searchFrom = idx + token.length;
  }
}

function walkElements(node: DefElementNode, visit: (el: DefElementNode) => void): void {
  visit(node);
  for (const child of node.children) {
    if (child.kind === 'element') {
      walkElements(child, visit);
    }
  }
}

/**
 * Scan a .def / types.xml content for reference positions of the target type name.
 * `<Type>` value text (container literals removed) + its `<of>` children, `<Arg>` value text and
 * free `<of>` value text not under a `<Type>` child are all included.
 */
export function scanTypeReferencesInXml(
  content: string,
  file: string,
  target: string
): TypesXmlRefSite[] {
  const document = tryParseDefDocument(content);
  if (!document?.root) {
    return [];
  }
  const sites: TypesXmlRefSite[] = [];
  walkElements(document.root, el => {
    if (el.name === 'Type') {
      for (const child of el.children) {
        if (child.kind === 'text') {
          collectTokenSites(document, file, child.startOffset, child.endOffset, target, sites, true);
        }
      }
      for (const child of el.children) {
        if (child.kind === 'element' && child.name === 'of') {
          collectTokenSites(document, file, child.contentStart, child.contentEnd, target, sites, false);
        }
      }
    } else if (el.name === 'Arg') {
      for (const child of el.children) {
        if (child.kind === 'text') {
          collectTokenSites(document, file, child.startOffset, child.endOffset, target, sites, false);
        }
      }
    } else if (el.name === 'of' && el.parent?.name !== 'Type') {
      collectTokenSites(document, file, el.contentStart, el.contentEnd, target, sites, false);
    }
  });
  return sites;
}

/** word at offset (same rule as vscode's getWordRangeAtPosition /\w+/) */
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
 * Recognise the type name of the symbol at the types.xml cursor: a top-level type declaration name, or a type name reference inside a
 * `<Type>/<Arg>/<of>` value. Returns null when not a type context (container literal/implementedBy/other tags).
 */
export function resolveTypesXmlSymbolName(content: string, offset: number): string | null {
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
  // top-level type declaration name: cursor on the opening tag, parent is root, the name is the word
  if (element.parent?.name === 'root' && element.name === word && offset < element.contentStart) {
    return word;
  }
  // reference inside a Type/Arg/of value: cursor inside the corresponding tag's value range
  if (
    (element.name === 'Type' || element.name === 'Arg' || element.name === 'of') &&
    offset >= element.contentStart &&
    offset <= element.contentEnd
  ) {
    return word;
  }
  return null;
}

/**
 * Read the file content, preferring the open document buffer (same criteria as the navigation landing readScriptLinesForNavigation:
 * references in unsaved edits count by the buffer too).
 */
function readFileContentForScan(filePath: string): string {
  const openDocument = vscode.workspace.textDocuments.find(doc => doc.fileName === filePath);
  // the disk leg goes through the shared raw-text cache booking entry (2026-11-24 cache close-out batch): the full reference scan of
  // unopened files shares the same cached raw text with the hover/definition chain, disk reads no longer repeat per face.
  return openDocument ? openDocument.getText() : readFileSyncUtf8Recorded(filePath);
}

/**
 * Workspace-level types.xml symbol reference lookup: enumerates all .def and
 * types.xml in the workspace (+ external roots), scans target's reference positions file by file; returns null once the cancellation token is set.
 * An empty result returns null (caller convention, never fabricated).
 */
export async function provideTypesXmlReferences(
  document: vscode.TextDocument,
  position: vscode.Position,
  token?: vscode.CancellationToken
): Promise<vscode.Location[] | null> {
  if (token?.isCancellationRequested) {
    return null;
  }
  const name = resolveTypesXmlSymbolName(document.getText(), document.offsetAt(position));
  if (!name) {
    return null;
  }
  const workspaceRoot = getWorkspaceRootForDocument(document);
  if (!workspaceRoot) {
    return null;
  }
  // references only for custom types/aliases already declared in types.xml; builtin types (UINT32 etc.)
  // are not types.xml symbols, no reference face (avoids the huge noise of same-named builtin usages across the repo).
  if (!findCustomTypeInfo(name, document)) {
    return null;
  }
  const [defFiles, typesXmlFiles] = await Promise.all([
    findFilesAcrossRoots('**/*.def', null, token),
    findFilesAcrossRoots('**/types.xml', null, token)
  ]);
  const files = [...defFiles.map(uri => uri.fsPath), ...typesXmlFiles.map(uri => uri.fsPath)];
  const sites: TypesXmlRefSite[] = [];
  for (const file of files) {
    if (token?.isCancellationRequested) {
      return null;
    }
    try {
      sites.push(...scanTypeReferencesInXml(readFileContentForScan(file), file, name));
    } catch {
      // a single-file read failure does not drag down the whole reference lookup (the other files collected as usual)
    }
  }
  if (token?.isCancellationRequested) {
    return null;
  }
  if (sites.length === 0) {
    return null;
  }
  return sites.map(
    site =>
      new vscode.Location(
        vscode.Uri.file(site.file),
        new vscode.Position(site.line, site.start)
      )
  );
}
