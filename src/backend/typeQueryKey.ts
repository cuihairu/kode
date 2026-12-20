import type { PythonProcess } from './pythonProcess';
import { normalizeRootPath } from './rootPathNormalize';

/** Complete identity for a type fact: roots and role are part of the symbol scope. */
export interface TypeQueryKey {
  workspaceRoot: string;
  assetsRoot: string;
  process: PythonProcess;
  moduleName: string;
  qualifiedSymbol: string;
}

/** Stable, collision-safe key. JSON tuple encoding avoids delimiter collisions. */
export function typeQueryKeyId(key: TypeQueryKey): string {
  return JSON.stringify([
    normalizeRootPath(key.workspaceRoot),
    normalizeRootPath(key.assetsRoot),
    key.process,
    key.moduleName,
    key.qualifiedSymbol
  ]);
}
