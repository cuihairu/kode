// Task C-19: def<->Python method parity check + one-click skeleton generation.
//
// A pure logic face (the same criteria as the Rust side's `rules/def_python_parity.rs`; TS only collects the symbol
// table and lands it; set differences/verdicts live in Rust):
// - [`collectDefPythonParityInput`]: per the KBEngine standard layout
//   (`<assets>/scripts/{base,cell,client}/<Entity>.py`), collects the def file's same-named
//   entity class's implemented methods per section into the `pythonParity` input (passed straight to the Rust RPC);
// - [`buildPythonMethodSkeletonWithTypes`]: the method skeleton; signature arguments map from the def `<Arg>`
//   types (built-in types -> Python annotations, unrecognized falls back to `Any`); the body defaults to
//   `raise NotImplementedError` (`pass` configurable).
//
// Placement criteria: the def file name (minus `.def`) is the entity name, matching the same-named Python class (same
// source as entityMapping's ownerName); a section file that fails to parse / does not exist -> the section produces nothing
// (zero false positives, matching the Rust rule "missing section context is never verified").

import * as path from 'path';

import { parsePythonFile } from './pythonParser';
import { collectPythonBaseChainMethodNames } from './pythonBaseChain';
import { PYTHON_BUILTIN_TYPE_ANNOTATIONS, PYTHON_TYPE_STUB_FALLBACK } from '../pythonTypeStubs';
import { readSharedFileSnapshot } from '../sharedFileSnapshot';

/** The def method section -> section directory name (the KBEngine standard layout scripts/{base,cell,client}). */
export type ParitySectionName = 'base' | 'cell' | 'client';

export const PARITY_SECTION_NAMES: readonly ParitySectionName[] = ['base', 'cell', 'client'];

/** The JSON shape of Rust's `PythonParitySection` (camelCase; passed straight from TS). */
export interface PythonParitySectionInput {
  pythonFile: string;
  implementedMethods: string[];
}

/** The JSON shape of Rust's `PythonParityInput` (camelCase; passed straight from TS). */
export interface PythonParityInput {
  pythonClass: string;
  base?: PythonParitySectionInput;
  cell?: PythonParitySectionInput;
  client?: PythonParitySectionInput;
}

/** The generated body shape (the task criteria: raise NotImplementedError or pass; configurable). */
export type ParitySkeletonBody = 'raise' | 'pass';

/** KBEngine built-in type -> Python annotation (the same table as pythonTypeStubs; unrecognized falls back). */
export function mapDefTypeToPythonAnnotation(typeName: string): string {
  const trimmed = typeName.trim();
  return PYTHON_BUILTIN_TYPE_ANNOTATIONS[trimmed] ?? PYTHON_TYPE_STUB_FALLBACK;
}

/**
 * The method skeleton: 4-indented `def <name>(self, argN: <annotation>...)`
 * plus a body. Signature arguments map along the def `<Arg>` type sequence
 * (arg0..argN-1, the same name order as IDE-NAV-014); no arguments means
 * (self) only; the body defaults to `raise NotImplementedError` (the
 * unimplemented-method semantics).
 */
export function buildPythonMethodSkeletonWithTypes(
  methodName: string,
  argTypes: readonly string[],
  body: ParitySkeletonBody = 'raise'
): string {
  const args = argTypes.map(
    (typeName, index) => `arg${index}: ${mapDefTypeToPythonAnnotation(typeName)}`
  );
  const signature = `def ${methodName}(self${args.length ? `, ${args.join(', ')}` : ''}) -> None:`;
  const bodyLine = body === 'raise' ? 'raise NotImplementedError' : 'pass';
  return `    ${signature}\n        ${bodyLine}\n`;
}

/**
 * Resolves the assets root from a def file path (the KBEngine layout
 * `<root>/scripts/entity_defs/`), returning `<root>` (the `/scripts/` tail
 * cut off); another layout -> null (no guessing).
 */
function assetsRootOfDefFile(defFile: string): string | null {
  const normalized = defFile.replace(/\\/g, '/');
  const marker = normalized.indexOf('/scripts/entity_defs/');
  if (marker <= 0) {
    return null;
  }
  const root = normalized.slice(0, marker);
  return root.endsWith('/scripts') ? root.slice(0, -'/scripts'.length) : root;
}

/** Entity name = the def file name minus `.def` (the same-named Python class, the same source as entityMapping's ownerName). */
export function entityNameOfDefFile(defFile: string): string {
  return path.basename(defFile, '.def');
}

/**
 * Collects one def file's `pythonParity` input: for each method section,
 * locates `scripts/{section}/{entity}.py` by the standard layout, reads it
 * (open buffers first), and resolves the same-named class's implemented
 * method set. A missing/unparseable section file -> the section is omitted
 * (zero false positives). When the assets root cannot be located at all ->
 * null (the caller omits pythonParity; the Rust rule produces nothing).
 */
export function collectDefPythonParityInput(defFile: string): PythonParityInput | null {
  const assetsRoot = assetsRootOfDefFile(defFile);
  if (!assetsRoot) {
    return null;
  }
  const entityName = entityNameOfDefFile(defFile);
  const input: PythonParityInput = { pythonClass: entityName };
  for (const section of PARITY_SECTION_NAMES) {
    const pythonFile = path.join(assetsRoot, 'scripts', section, `${entityName}.py`);
    const snapshot = readSharedFileSnapshot(pythonFile);
    if (!snapshot) {
      continue;
    }
    const parsed = parsePythonFile(snapshot.content, pythonFile);
    const cls = parsed.classes.find(item => item.name === entityName);
    if (!cls) {
      continue;
    }
    // Implemented anywhere on the base chain = implemented (2026-11-24 user report "raised countless times"): KBEngine entities often
    // implement def methods in a shared base class (the real inheritance chain resolved through imports); the same-named class itself lacking it
    // does not mean the runtime lacks the implementation. The inheritance semantics merge in at the collection face; the Rust rule's set-difference verdict is unchanged;
    // unresolvable bases (engine built-ins) contribute no methods — only when the bases lack it too is it a true absence.
    input[section] = {
      pythonFile,
      implementedMethods: [...collectPythonBaseChainMethodNames(pythonFile, entityName)]
    };
  }
  return input;
}
