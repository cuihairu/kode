import * as path from 'path';
import { typePublications } from './typeQueryService';
import type { PythonProcess } from './pythonProcess';

interface RootState {
  generation: number;
  invalidated: boolean;
  roles: Map<PythonProcess, boolean>;
}

/** Shared in-memory facts used by consumers; disk candidates are re-published after each valid run. */
export const pyreflyTypeQueries = typePublications.generated;
const roots = new Map<string, RootState>();
let generationClock = 1;

function rootId(root: string): string {
  const resolved = path.resolve(root).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function stateFor(root: string): RootState {
  const id = rootId(root);
  let state = roots.get(id);
  if (!state) {
    state = { generation: generationClock++, invalidated: false, roles: new Map() };
    roots.set(id, state);
  }
  return state;
}

/** Dependency edits invalidate all role facts for the workspace until each role is refreshed. */
export function invalidatePyreflyTypeQueries(workspaceRoot: string): number {
  const state = stateFor(workspaceRoot);
  state.generation = generationClock++;
  state.invalidated = true;
  state.roles.clear();
  pyreflyTypeQueries.removeWorkspace(workspaceRoot);
  return state.generation;
}

export function inferenceCurrent(root: string, generation: number): boolean {
  return stateFor(root).generation === generation;
}

export function markPyreflyTypeRoleReady(workspaceRoot: string, role: PythonProcess, generation?: number): void {
  if (generation === undefined || inferenceCurrent(workspaceRoot, generation)) {
    stateFor(workspaceRoot).roles.set(role, true);
  }
}

/** A role with no in-session invalidation may consume timestamp-verified disk artifacts. */
export function pyreflyTypeQueryVersion(workspaceRoot: string, role: PythonProcess): number | null {
  const state = stateFor(workspaceRoot);
  if (state.invalidated && state.roles.get(role) !== true) { return null; }
  return state.generation;
}
