import * as path from 'path';
import type { PythonProcess } from './pythonProcess';

/** Complete identity for a type fact: roots and role are part of the symbol scope. */
export interface TypeQueryKey {
  workspaceRoot: string;
  assetsRoot: string;
  process: PythonProcess;
  moduleName: string;
  qualifiedSymbol: string;
}

function normalizeRoot(root: string): string {
  const trimmed = root.trim();
  if (!trimmed) { return ''; }
  const resolved = path.resolve(trimmed).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** Stable, collision-safe key. JSON tuple encoding avoids delimiter collisions. */
export function typeQueryKeyId(key: TypeQueryKey): string {
  return JSON.stringify([
    normalizeRoot(key.workspaceRoot),
    normalizeRoot(key.assetsRoot),
    key.process,
    key.moduleName,
    key.qualifiedSymbol
  ]);
}
