// SRC-002 (stage 1): standalone parse/identity helper functions moved out of the tail of entityMapping.ts
// (lines 2988..3296). Pure move: the region's text unchanged, the references to the private helpers above the manager
// are injected back through imports from this module; public exports keep the existing import
// paths via re-export in entityMapping.ts (zero consumer changes). The region is self-contained (no manager references), depending only on the vscode
// runtime and a few type imports.
import * as fs from 'fs';
import * as vscode from 'vscode';
import * as path from 'path';
import { readFileSyncUtf8Recorded } from './backend/fileReadMetrics';
import type {
  DefinitionSymbolIdentity,
  IndexedMethodDefinition,
  IndexedPythonMethodLocation,
  PythonOwnerFile
} from './entityMapping';
import type { DefMethodSection as EntityMethodSection } from './backend/defParser';
import { buildPythonSymbolsInRust } from './backend/pythonCallGraphRust';
import type { PythonSymbolCall, PythonSymbolsRustResult } from './backend/pythonCallGraphRust';
import type { DefinitionSemanticCategory } from './backend/definitionSemantics';
import { normalizeLookupPath } from './backend/definitionSemantics';
// RUST-145 batch 1: method-block parse/section inference/call hierarchy resolve decision core moved in
// backend pure library (same source as the Rust python_method_calls.rs golden parity); imported here,
// re-injected + re-exported to keep the existing import paths unchanged (zero consumer changes).
import {
  inferMethodSectionFromPythonFile,
  parsePythonMethodBlocks
} from './backend/pythonMethodCallQueries';

export { inferMethodSectionFromPythonFile, parsePythonMethodBlocks };
import { joinWorkspacePath } from './backend/workspacePath';
import { readSharedFileSnapshot } from './sharedFileSnapshot';

function buildFallbackPythonPath(entityName: string): string {
  const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '';
  return joinWorkspacePath(workspaceRoot, 'scripts/base', `${entityName}.py`);
}

/**
 * Receiver section filter (user order 2026-10-21): candidate gate for self.cell./self.base./self.client. calls --
 * when receiverSection is present only def declarations of the matching section are kept (mismatching sections are all removed, not
 * down-weighted); the filter runs before the parameter gate and the scoring; without a prefix (section default) everything passes as is.
 */
export function filterMethodDefinitionsBySection<
  T extends { section: EntityMethodSection }
>(
  definitions: readonly T[],
  receiverSection?: EntityMethodSection
): T[] {
  return receiverSection
    ? definitions.filter(item => item.section === receiverSection)
    : [...definitions];
}

export function buildMethodOwnerBindingKey(identity: {
  ownerKind: DefinitionSemanticCategory;
  ownerName: string;
  section?: EntityMethodSection;
  symbolName: string;
}): string {
  return [
    identity.ownerKind,
    identity.ownerName,
    identity.section || '',
    identity.symbolName
  ].join('::').toLowerCase();
}

export function sameIdentity(left: DefinitionSymbolIdentity, right: DefinitionSymbolIdentity): boolean {
  return left.ownerKind === right.ownerKind
    && left.ownerName === right.ownerName
    && left.sourceKind === right.sourceKind
    && left.section === right.section
    && left.symbolName === right.symbolName
    && left.componentSlotName === right.componentSlotName
    && normalizePropertyLookupPath(left.propertyPath || '') === normalizePropertyLookupPath(right.propertyPath || '')
    && left.sourceChain.join('::').toLowerCase() === right.sourceChain.join('::').toLowerCase();
}

function inferOwnerNameFromPythonFile(pythonFile: string): string {
  return path.basename(pythonFile, '.py');
}

export function inferOwnerKindFromPythonFile(
  pythonFile: string
): DefinitionSemanticCategory | undefined {
  const normalizedPath = normalizeLookupPath(pythonFile).toLowerCase();
  if (normalizedPath.includes('/components/')) {
    return 'component';
  }
  if (normalizedPath.includes('/interfaces/')) {
    return 'interface';
  }
  if (normalizedPath.endsWith('.py')) {
    return 'entity';
  }
  return undefined;
}

export function uniqueFilePaths(candidatePaths: string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const candidatePath of candidatePaths) {
    const normalized = normalizeLookupPath(candidatePath);
    if (seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    unique.push(candidatePath);
  }
  return unique;
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * C-19 diagnostics face buffer-aware existence check: readSharedFileSnapshot prefers an open buffer, falls back to
 * disk when not open; a hit on `def <name>(` (optionally async) counts as implemented. Same regex shape as findPythonMethodLine
 * (line-by-line match, never across lines), used by collectDefMethodImplementationGaps
 * as the fallback after the index existence check misses -- covers the immediate removal of "CodeAction generated but not yet saved".
 */
function hasMethodImplementationInSnapshot(filePath: string, methodName: string): boolean {
  const snapshot = readSharedFileSnapshot(filePath);
  if (!snapshot) {
    return false;
  }
  const regex = new RegExp(
    `^(\\s*)(?:async\\s+)?def\\s+(${escapeRegExp(methodName)})\\s*\\(`,
    'm'
  );
  return regex.test(snapshot.content);
}

export function getLineNumber(text: string, index: number): number {
  return text.substring(0, index).split('\n').length;
}

export function getColumnNumber(text: string, index: number): number {
  const lineStart = text.lastIndexOf('\n', index - 1);
  return index - (lineStart + 1);
}

function normalizePropertyLookupPath(value: string): string {
  return value.trim().toLowerCase();
}

/**
 * C-20: Rust symbol table -> C-19 method location (IndexedPythonMethodLocation).
 *
 * Criteria aligned (field by field with parsePythonMethodBlocks, locked by tests/pythonSymbolsParity):
 * - Rust line/character is the start of the def statement (decorator line / def keyword column), the TS criteria are the
 *   def line (1-based) and the method-name column -- so line/character/endLine are derived from the raw text with the same
 *   algorithm as TS (the def block scanned from Rust's hint line, decorator shapes align naturally; endLine is the
 *   indentation-boundary scan, including TS's "skip blank lines to the next statement" semantics).
 * - call-site line numbers Rust 0-based -> +1; the column in Rust is the start of the call expression (self column), the TS criteria
 *   are the method-name column after self. -> + the width of 'self.'. `self(...)` (no method-name chain) is never
 *   recorded by the TS regex either, filtered for alignment.
 * - module-level functions have no calls (Rust only groups by (class, method)), empty arrays aligned.
 */
export function rustSymbolsToIndexedMethodLocations(
  files: Array<{ path: string; text: string }>,
  symbols: PythonSymbolsRustResult
): IndexedPythonMethodLocation[] {
  const symbolsByPath = new Map(symbols.map(file => [file.filePath, file]));
  const methods: IndexedPythonMethodLocation[] = [];

  for (const file of files) {
    const fileSymbols = symbolsByPath.get(file.path);
    if (!fileSymbols) {
      continue;
    }
    const sourceLines = file.text.split('\n');
    const defs: Array<{ name: string; hintLine: number; calls: PythonSymbolCall[] }> = [
      ...fileSymbols.functions.map(fn => ({ name: fn.name, hintLine: fn.line, calls: [] as PythonSymbolCall[] })),
      ...fileSymbols.classes.flatMap(cls =>
        cls.methods.map(method => ({ name: method.name, hintLine: method.line, calls: method.calls }))
      )
    ];
    for (const def of defs) {
      const located = locatePythonDefBlock(sourceLines, def.name, def.hintLine);
      if (!located) {
        continue;
      }
      methods.push({
        filePath: file.path,
        methodName: def.name,
        line: located.line,
        character: located.character,
        endLine: located.endLine,
        calls: def.calls
          .filter(call => call.methodName !== 'self')
          .map(call => ({
            methodName: call.methodName,
            line: call.line + 1,
            character: call.character + 'self.'.length,
            filePath: file.path
          }))
      });
    }
  }

  return methods;
}

/**
 * Locate the `def name` block inside the raw line set, returning the TS-criteria 1-based line / method-name column /
 * indentation-boundary endLine (algorithm verbatim identical to parsePythonMethodBlocks). hintLine is the
 * def statement start reported by Rust (0-based; with decorators earlier than the def line) -- scanning starts from it instead of
 * the whole text, so multiple blocks of the same method name each land in place.
 */
function locatePythonDefBlock(
  sourceLines: string[],
  methodName: string,
  hintLine: number
): { line: number; character: number; endLine: number } | null {
  const definitionRegex = /^(\s*)(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/;

  for (let index = Math.max(hintLine, 0); index < sourceLines.length; index += 1) {
    const match = definitionRegex.exec(sourceLines[index]);
    if (!match || match[2] !== methodName) {
      continue;
    }
    const indent = match[1].length;
    let endLine = sourceLines.length;
    for (let nextLine = index + 1; nextLine < sourceLines.length; nextLine += 1) {
      const nextText = sourceLines[nextLine];
      if (!nextText.trim()) {
        continue;
      }
      const nextIndent = nextText.match(/^\s*/)?.[0].length || 0;
      if (nextIndent <= indent) {
        endLine = nextLine;
        break;
      }
    }
    return {
      line: index + 1,
      character: sourceLines[index].indexOf(methodName),
      endLine
    };
  }

  return null;
}

export { buildFallbackPythonPath, inferOwnerNameFromPythonFile, hasMethodImplementationInSnapshot, normalizePropertyLookupPath };

// ---------------------------------------------------------------------------
// SRC-002 (stage 2): Python method index building collaborator -- moved out of the manager:
// collectPythonMethods/bindPythonMethods (method bodies unchanged, only one level of class indentation removed;
// neither references this: index building = pure input/output, Rust symbol table main path + TS regex fallback + owner
// binding); the manager calls them through injected imports. The index state (hits cache/invalidation flow) still belongs to the manager,
// left for later by analysis.
// ---------------------------------------------------------------------------

export async function collectPythonMethods(
  ownerFiles: PythonOwnerFile[],
  symbols = buildPythonSymbolsInRust
): Promise<IndexedPythonMethodLocation[]> {
  const readableFiles: Array<{ path: string; text: string }> = [];
  for (const ownerFile of ownerFiles) {
    if (!fs.existsSync(ownerFile.filePath)) {
      continue;
    }
    readableFiles.push({ path: ownerFile.filePath, text: readFileSyncUtf8Recorded(ownerFile.filePath) });
  }

  // C-20: Rust symbol table main path (AST authoritative -- method enumeration and own call sites carry no comment/string
  // false positives); Rust unavailable (no gate/failure/shape violation) falls back to the TS regex build, behaviour unchanged.
  if (readableFiles.length > 0) {
    const rustSymbols = await symbols(readableFiles);
    if (rustSymbols) {
      return rustSymbolsToIndexedMethodLocations(readableFiles, rustSymbols);
    }
  }

  const methods: IndexedPythonMethodLocation[] = [];
  for (const file of readableFiles) {
    for (const method of parsePythonMethodBlocks(file.text, file.path)) {
      methods.push({
        ...method
      });
    }
  }

  return methods;
}

export function bindPythonMethods(
  methodDefinitions: IndexedMethodDefinition[],
  pythonMethods: IndexedPythonMethodLocation[]
): void {
  const byOwner = new Map<string, IndexedMethodDefinition[]>();
  for (const definition of methodDefinitions) {
    const key = buildMethodOwnerBindingKey(definition.identity);
    const list = byOwner.get(key) || [];
    list.push(definition);
    byOwner.set(key, list);
  }

  for (const method of pythonMethods) {
    const ownerBindingKeys = [
      buildMethodOwnerBindingKey({
        ownerKind: inferOwnerKindFromPythonFile(method.filePath) || 'entity',
        ownerName: inferOwnerNameFromPythonFile(method.filePath),
        section: inferMethodSectionFromPythonFile(method.filePath),
        symbolName: method.methodName
      }),
      buildMethodOwnerBindingKey({
        ownerKind: inferOwnerKindFromPythonFile(method.filePath) || 'interface',
        ownerName: inferOwnerNameFromPythonFile(method.filePath),
        section: inferMethodSectionFromPythonFile(method.filePath),
        symbolName: method.methodName
      }),
      buildMethodOwnerBindingKey({
        ownerKind: inferOwnerKindFromPythonFile(method.filePath) || 'component',
        ownerName: inferOwnerNameFromPythonFile(method.filePath),
        section: inferMethodSectionFromPythonFile(method.filePath),
        symbolName: method.methodName
      })
    ];

    const boundDefinition = ownerBindingKeys
      .map(key => byOwner.get(key)?.[0])
      .find((candidate): candidate is IndexedMethodDefinition => !!candidate);

    if (!boundDefinition) {
      continue;
    }

    method.binding = {
      identity: boundDefinition.identity,
      pythonFile: method.filePath
    };
  }
}
