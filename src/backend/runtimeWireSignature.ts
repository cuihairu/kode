/**
 * Wire↔memory signature enrichment for Pyrefly-generated user_type stubs.
 *
 * The engine's implementedBy chain proves a wire FIXED_DICT (declared in
 * types.xml, emitted as a TypedDict in kbe_types.pyi) is held in memory as a
 * different runtime class. That runtime class owns the two conversion methods:
 *
 *   - asDict(self) -> wire dict            (memory -> wire)
 *   - createFromDict(self, dictData)       (wire -> memory; dictData is the wire dict)
 *
 * Pyrefly stubgen infers those methods from source but has no knowledge of the
 * XML declaration, so the wire boundary is typed `Any`. This module reuses the
 * existing index (findRuntimeClassDefinitionForCustomType, itself built on the
 * implementedBy createObjFromDict proof) to rewrite just those two signatures
 * in the generated .pyi, adding the wire TypedDict as return / parameter and
 * the matching `from <kbe_types module> import <Wire>` header.
 *
 * Pure logic except for the workspace-facing `collectRuntimeWireBindings`,
 * which only reads the already-cached custom-type snapshot. Everything is
 * idempotent so repeated stubgen rounds never accumulate edits.
 */

import * as path from 'path';
import {
  findRuntimeClassDefinitionForCustomType,
  getCustomTypeInfos
} from '../definitionWorkspace';
import {
  groupCustomTypesByModule,
  kbeTypesModuleOfKey
} from '../pythonTypeStubs';
import { generatedStubPath } from './inferredEnrichment';

/** Minimal read/write face for applying signature enrichment to generated stubs. */
export interface GeneratedSignatureEnrichmentDeps {
  exists: (absPath: string) => boolean;
  readText: (absPath: string) => string | null;
  writeText: (absPath: string, content: string) => void;
}

/** Outcome of one workspace's signature enrichment pass (for the infer channel). */
export interface GeneratedSignatureEnrichmentResult {
  bindings: number;
  stubsWritten: number;
  reasons: string[];
}

/** One runtime class ↔ wire TypedDict signature binding. */
export interface RuntimeWireBinding {
  /** Python impl file (source .py) that owns the runtime class. */
  pythonFilePath: string;
  /** Concrete in-memory class returned by createObjFromDict (e.g. TItemInfoList). */
  runtimeClass: string;
  /** Wire FIXED_DICT name in types.xml (e.g. ITEMINFO_LIST). */
  wireTypeName: string;
  /** Dotted module path of the emitted wire TypedDict (e.g. kbe_types). */
  wireModule: string;
}

/** Result of a signature injection pass. */
export interface WireSignatureInjectResult {
  content: string;
  changed: boolean;
  /** Human-readable reasons (one per applied edit), for the infer channel. */
  reasons: string[];
}

function escapeRe(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Build runtime-class → wire-TypedDict bindings from the workspace custom-type
 * snapshot. Only types with a proven implementedBy runtime class are included;
 * plain FIXED_DICT aliases and unprovable implementations are skipped.
 */
export function collectRuntimeWireBindings(workspaceRoot: string): RuntimeWireBinding[] {
  if (!workspaceRoot) {
    return [];
  }
  const customTypes = getCustomTypeInfos(workspaceRoot);
  const moduleByName = new Map<string, string>();
  for (const [moduleKey, group] of groupCustomTypesByModule(customTypes, workspaceRoot)) {
    const modulePath = kbeTypesModuleOfKey(moduleKey);
    for (const info of group) {
      moduleByName.set(info.name, modulePath);
    }
  }
  const out: RuntimeWireBinding[] = [];
  for (const info of customTypes) {
    if (!info.pythonFilePath || !info.implementedBy) {
      continue;
    }
    const reference = findRuntimeClassDefinitionForCustomType(workspaceRoot, info.name);
    if (!reference?.runtimeClass) {
      continue;
    }
    out.push({
      pythonFilePath: info.pythonFilePath,
      runtimeClass: reference.runtimeClass,
      wireTypeName: info.name,
      wireModule: moduleByName.get(info.name) ?? 'kbe_types'
    });
  }
  return out;
}

/** Rewrite a single `def asDict(...)` line (single-line signature only). */
function rewriteAsDict(line: string, wireTypeName: string): string | null {
  const match = /^(\s*)def\s+asDict\s*\(([^)]*)\)\s*(->\s*[^:]+?)?\s*:\s*(.*)$/.exec(line);
  if (!match) {
    return null;
  }
  const [, indent, paramsRaw, returnAnnotation, body] = match;
  const params = paramsRaw.trim() || 'self';
  if (returnAnnotation && returnAnnotation.trim() === `-> ${wireTypeName}`) {
    return null; // already enriched
  }
  return `${indent}def asDict(${params}) -> ${wireTypeName}: ${body}`;
}

/** Rewrite a single `def createFromDict(...)` line (single-line signature only). */
function rewriteCreateFromDict(line: string, wireTypeName: string): string | null {
  const match = /^(\s*)def\s+createFromDict\s*\(([^)]*)\)\s*(->\s*[^:]+?)?\s*:\s*(.*)$/.exec(line);
  if (!match) {
    return null;
  }
  const [, indent, paramsRaw, returnAnnotation, body] = match;
  const params = paramsRaw.split(',').map(part => part.trim()).filter(Boolean);
  const selfParam = params.find(part => part === 'self' || part.startsWith('self:')) ?? 'self';
  const dictParam = params.find(part => !part.startsWith('self')) ?? 'dictData';
  const dictName = dictParam.split(':')[0].trim() || 'dictData';
  const newParam = `${dictName}: ${wireTypeName}`;
  if (params.length === 2 && params[1] === newParam) {
    return null; // already enriched
  }
  const returnPart = returnAnnotation ? ` ${returnAnnotation.trim()}` : '';
  return `${indent}def createFromDict(${selfParam}, ${newParam})${returnPart}: ${body}`;
}

/** Ensure `from <module> import <Wire>` is present; mutates lines in place. */
function ensureImport(lines: string[], wireTypeName: string, wireModule: string): boolean {
  const importRe = new RegExp(`^from\\s+${escapeRe(wireModule)}\\s+import\\s+(.+)$`);
  const existing = lines.findIndex(line => importRe.test(line));
  if (existing >= 0) {
    const names = lines[existing].match(importRe)![1].split(',').map(name => name.trim());
    if (names.includes(wireTypeName)) {
      return false;
    }
    names.push(wireTypeName);
    lines[existing] = `from ${wireModule} import ${names.join(', ')}`;
    return true;
  }
  let insertAt = 0;
  while (
    insertAt < lines.length &&
    (lines[insertAt].trim() === '' || lines[insertAt].trim().startsWith('#'))
  ) {
    insertAt += 1;
  }
  if (lines[insertAt]?.startsWith('from __future__')) {
    insertAt += 1;
  }
  lines.splice(insertAt, 0, `from ${wireModule} import ${wireTypeName}`);
  return true;
}

/**
 * Inject wire signatures into a generated .pyi for the given bindings.
 * Idempotent: a second pass over already-enriched text makes no change.
 */
export function injectWireMethodSignatures(
  stubText: string,
  bindings: readonly RuntimeWireBinding[]
): WireSignatureInjectResult {
  const reasons: string[] = [];
  if (!bindings.length || !stubText) {
    return { content: stubText, changed: false, reasons };
  }
  const newline = stubText.includes('\r\n') ? '\r\n' : '\n';
  const lines = stubText.split(/\r?\n/);
  const byClass = new Map<string, RuntimeWireBinding>();
  for (const binding of bindings) {
    byClass.set(binding.runtimeClass, binding);
  }

  let currentClass = '';
  let changed = false;
  for (let i = 0; i < lines.length; i += 1) {
    const classMatch = /^class\s+(\w+)\b/.exec(lines[i]);
    if (classMatch) {
      currentClass = classMatch[1];
      continue;
    }
    const binding = byClass.get(currentClass);
    if (!binding || !/^\s*def\s+/.test(lines[i])) {
      continue;
    }
    let rewritten: string | null = null;
    if (/^\s*def\s+asDict\s*\(/.test(lines[i])) {
      rewritten = rewriteAsDict(lines[i], binding.wireTypeName);
    } else if (/^\s*def\s+createFromDict\s*\(/.test(lines[i])) {
      rewritten = rewriteCreateFromDict(lines[i], binding.wireTypeName);
    }
    if (rewritten && rewritten !== lines[i]) {
      lines[i] = rewritten;
      changed = true;
      reasons.push(`${binding.runtimeClass}: ${binding.wireTypeName}`);
    }
  }

  for (const binding of bindings) {
    if (ensureImport(lines, binding.wireTypeName, binding.wireModule)) {
      changed = true;
      reasons.push(`import ${binding.wireTypeName} from ${binding.wireModule}`);
    }
  }

  return { content: lines.join(newline), changed, reasons };
}

/**
 * Apply the wire-signature enrichment to every generated user_type stub that
 * has a proven runtime class binding. Idempotent — re-running stubgen over an
 * already-enriched stub makes no write. Failures (missing types.xml, unreadable
 * stub) degrade to a no-op for that binding; they never abort the infer run.
 */
export function enrichGeneratedWireSignatures(
  workspaceRoot: string,
  managedDir: string,
  deps: GeneratedSignatureEnrichmentDeps
): GeneratedSignatureEnrichmentResult {
  const result: GeneratedSignatureEnrichmentResult = { bindings: 0, stubsWritten: 0, reasons: [] };
  if (!workspaceRoot) {
    return result;
  }
  let bindings: RuntimeWireBinding[] = [];
  try {
    bindings = collectRuntimeWireBindings(workspaceRoot);
  } catch {
    return result;
  }
  result.bindings = bindings.length;
  for (const binding of bindings) {
    const stub = generatedStubPath(workspaceRoot, managedDir, binding.pythonFilePath);
    if (!stub || !deps.exists(stub)) {
      continue;
    }
    let text: string | null = null;
    try {
      text = deps.readText(stub);
    } catch {
      text = null;
    }
    if (!text) {
      continue;
    }
    const injected = injectWireMethodSignatures(text, [binding]);
    if (injected.changed) {
      try {
        deps.writeText(stub, injected.content);
        result.stubsWritten += 1;
        result.reasons.push(...injected.reasons);
      } catch {
        // A single unwritable stub never aborts the whole enrichment pass.
      }
    }
  }
  return result;
}

/** Find the proven wire binding whose implementation file owns this document. */
export function findWireBindingForPythonFile(
  workspaceRoot: string,
  pythonFilePath: string
): RuntimeWireBinding | null {
  let bindings: RuntimeWireBinding[] = [];
  try {
    bindings = collectRuntimeWireBindings(workspaceRoot);
  } catch {
    return null;
  }
  const target = path.resolve(pythonFilePath);
  return bindings.find(item => path.resolve(item.pythonFilePath) === target) ?? null;
}

/**
 * Kode-side hover note for a `def asDict` / `def createFromDict` declaration in
 * a user_type implementation file. Reuses the same binding index as the stub
 * injection so hover shows the wire boundary signature consistent with the
 * generated .pyi and Pylance. Returns null for any other method or when no
 * proven binding exists.
 */
export function wireMethodSignatureHoverNote(
  workspaceRoot: string,
  pythonFilePath: string,
  methodName: string
): string | null {
  if (methodName !== 'asDict' && methodName !== 'createFromDict') {
    return null;
  }
  const binding = findWireBindingForPythonFile(workspaceRoot, pythonFilePath);
  if (!binding) {
    return null;
  }
  const signature = methodName === 'asDict'
    ? `def asDict(self) -> ${binding.wireTypeName}:`
    : `def createFromDict(self, dictData: ${binding.wireTypeName}):`;
  const direction = methodName === 'asDict' ? 'memory → wire' : 'wire → memory';
  return `Serialized boundary (${direction}): wire \`${binding.wireTypeName}\` (TypedDict in \`${binding.wireModule}\`), runtime class \`${binding.runtimeClass}\`.\n\n\`\`\`python\n${signature}\n\`\`\``;
}

/**
 * Compute the wire-signature inlay annotations for a single `def asDict` /
 * `def createFromDict` declaration line. Returns the labels to insert plus the
 * character offsets where they belong:
 *  - asDict: `-> <wire>` appended after the closing `)` (before the colon).
 *  - createFromDict: `: <wire>` appended right after the dict parameter name.
 * Returns null when the line is not such a declaration or no binding exists.
 */
export function wireMethodInlayAnnotations(
  workspaceRoot: string,
  pythonFilePath: string,
  line: string,
  methodName: 'asDict' | 'createFromDict'
): { returnLabel?: string; returnOffset?: number; paramLabel?: string; paramOffset?: number } | null {
  const binding = findWireBindingForPythonFile(workspaceRoot, pythonFilePath);
  if (!binding) {
    return null;
  }
  if (methodName === 'asDict') {
    const closeParen = line.indexOf(')', line.indexOf('asDict'));
    if (closeParen < 0) {
      return null;
    }
    return { returnLabel: ` -> ${binding.wireTypeName}`, returnOffset: closeParen + 1 };
  }
  // createFromDict: place the annotation after the second parameter name.
  const openParen = line.indexOf('(', line.indexOf('createFromDict'));
  const closeParen = line.indexOf(')', openParen < 0 ? 0 : openParen);
  if (openParen < 0 || closeParen < 0) {
    return null;
  }
  const params = line.slice(openParen + 1, closeParen).split(',');
  const dictParam = params.length > 1 ? params[1]! : params[0]!;
  const nameOnly = dictParam.split(':')[0]!.trim();
  if (!nameOnly) {
    return null;
  }
  const nameIndex = line.indexOf(nameOnly, openParen + 1);
  if (nameIndex < 0) {
    return null;
  }
  return { paramLabel: `: ${binding.wireTypeName}`, paramOffset: nameIndex + nameOnly.length };
}
