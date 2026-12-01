/**
 * KBEngine build TaskProvider (IDE-TSK-002): the task list (Run Task) shows
 * one script compile-check task per profile — the Task's definition (the only
 * identity besides name: {type:'kbengine.build', profileId}) / name / source /
 * execution all come from the TSK-001 spec (what you see is what runs, same
 * source). resolveTask decodes hand-written kbengine.build entries in
 * tasks.json: find the profile by profileId; when not found, honestly
 * undefined, no guessing. Execution uses ProcessExecution: the process tree
 * is managed natively by the VS Code task system — cancelling/killing the
 * task in the task panel kills the corresponding execution (kode does not
 * build its own process management and does not reinvent a wheel the platform
 * already has).
 */

import * as vscode from 'vscode';
import { KBE_COMPILEALL_MATCHER_NAME } from './backend/buildProblemMatcher';
import {
  buildScriptCheckTaskSpec,
  type BuildTaskSpec,
  type BuildTaskSpecInput
} from './backend/buildTaskSpec';

/** Task source name (the "source" column of the task list) */
export const BUILD_TASK_SOURCE = 'kode';

/** spec -> Task (execution side = ProcessExecution; the four elements map as is) */
export function buildTaskFromSpec(spec: BuildTaskSpec): vscode.Task {
  const execution = new vscode.ProcessExecution(spec.command, [...spec.args], {
    cwd: spec.cwd,
    env: { ...spec.env }
  });
  return new vscode.Task(
    { type: spec.type, profileId: spec.profileId },
    vscode.TaskScope.Workspace,
    spec.name,
    BUILD_TASK_SOURCE,
    execution,
    // TSK-003: compileall error lines (two Python formats) -> source file + line
    [`$${KBE_COMPILEALL_MATCHER_NAME}`]
  );
}

export interface BuildTaskDeps {
  /** Provided by the wiring layer: the current list stored in the profiles (pulled fresh on every provide; create/delete take effect at once) */
  getProfiles(): BuildTaskSpecInput[];
}

export class KbengineBuildTaskProvider implements vscode.TaskProvider {
  constructor(private readonly deps: BuildTaskDeps) {}

  provideTasks(): vscode.Task[] {
    return this.deps.getProfiles().map(profile => buildTaskFromSpec(buildScriptCheckTaskSpec(profile)));
  }

  resolveTask(task: vscode.Task): vscode.Task | undefined {
    const profileId = task.definition.profileId;
    if (typeof profileId !== 'string') {
      return undefined;
    }
    const profile = this.deps.getProfiles().find(item => item.id === profileId);
    if (!profile) {
      return undefined;
    }
    return buildTaskFromSpec(buildScriptCheckTaskSpec(profile));
  }
}
