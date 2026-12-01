/**
 * Engine version awareness face (todo.md "version awareness" KB-VER-001): kode needs to know the currently integrated
 * KBEngine version -- modified forks differ, different versions support different features, the knowledge base/diagnostics
 * gate on it (KB-VER-002 layered annotation / KB-VER-003 out-of-range hints are both consumers of this setting).
 *
 * Setting key `kbengine.engineVersion`, default "3.7.3" (the official latest stable baseline); a modified
 * fork fills in a custom version string (free text such as fork-3.12). Reading follows the repo's existing fault-tolerant criteria
 * (ConfigReader injection, same as readHotReloadSettings): non-string/empty string falls back to the default,
 * a broken configuration does not break assembly. Change wiring imitates kodeCoreGateWiring's
 * onDidChangeConfiguration + affectsConfiguration (exact key) pattern; a hit broadcasts the new value on the
 * internal event, consumers subscribe as needed.
 */

import * as vscode from 'vscode';

/** Setting key (same name in package.json contributes.configuration) */
export const ENGINE_VERSION_SETTING = 'kbengine.engineVersion';
/** Default version: the official 3.7.3 baseline */
export const DEFAULT_ENGINE_VERSION = '3.7.3';

/** Config read port: same shape as vscode.ConfigurationShape, tests drive it with an in-memory stand-in */
export interface ConfigReader {
  get: <T>(key: string, defaultValue: T) => T;
}

/** Common preset entries (a future quick pick feeds on label/detail directly; this task builds no UI) */
export interface EngineVersionPreset {
  /** Value written into the setting (free text; fork entries carry the fork- prefix convention) */
  readonly value: string;
  /** quick pick main line */
  readonly label: string;
  /** quick pick detail line */
  readonly detail: string;
}

/**
 * Common preset constant table: the official stable line + common modified-fork examples. For the pick panel and the
 * isKnownEnginePreset hint only; the setting itself is free text, not being in the table is not an error.
 */
export const ENGINE_VERSION_PRESETS: readonly EngineVersionPreset[] = [
  {
    value: '3.7.3',
    label: 'KBEngine 3.7.3',
    detail: '官方最新稳定基线(默认)'
  },
  {
    value: '3.7.2',
    label: 'KBEngine 3.7.2',
    detail: '官方 3.7 线前一个稳定版'
  },
  {
    value: '3.6.3',
    label: 'KBEngine 3.6.3',
    detail: '官方 3.6 线稳定版'
  },
  {
    value: 'fork-3.12',
    label: 'Fork 3.12(魔改)',
    detail: '基于上游 3.x 的魔改 fork 示例,含 fork-only 特性'
  },
  {
    value: '2.5.10',
    label: 'KBEngine 2.5.10',
    detail: '旧版基线(kbeversion.h 三宏口径)'
  }
];

/** Fault-tolerant normalisation: non-strings stripped, empty after trim falls back to the default; legal values echoed as is */
export function normalizeEngineVersion(raw: unknown): string {
  if (typeof raw !== 'string') {
    return DEFAULT_ENGINE_VERSION;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : DEFAULT_ENGINE_VERSION;
}

// key name inside the getConfiguration('kbengine') section (without the kbengine. prefix)
const ENGINE_VERSION_SETTING_KEY = 'engineVersion';

/** Fault-tolerant read: ConfigReader injected (assembly layer = vscode.workspace.getConfiguration('kbengine')) */
export function readEngineVersion(reader: ConfigReader): string {
  return normalizeEngineVersion(reader.get<string>(ENGINE_VERSION_SETTING_KEY, DEFAULT_ENGINE_VERSION));
}

/** Real assembly read port: read fresh every time, no cache invalidation (same criteria as kodeCoreGateWiring) */
export function getEngineVersion(): string {
  return readEngineVersion(vscode.workspace.getConfiguration('kbengine'));
}

/** Whether it hits a common preset (free text outside the table is legal; the caller decides whether to hint) */
export function isKnownEnginePreset(version: string): boolean {
  return ENGINE_VERSION_PRESETS.some(preset => preset.value === version);
}

/** Internal change event listener: receives the normalised current version value */
export type EngineVersionListener = (version: string) => void;

const engineVersionListeners = new Set<EngineVersionListener>();

/** Subscribe to the internal change event (returns a disposable handle, same as the repo's diffLog.subscribe) */
export function onEngineVersionChanged(listener: EngineVersionListener): { dispose(): void } {
  engineVersionListeners.add(listener);
  return {
    dispose: (): void => {
      engineVersionListeners.delete(listener);
    }
  };
}

function fireEngineVersionChanged(version: string): void {
  for (const listener of [...engineVersionListeners]) {
    listener(version);
  }
}

/**
 * Change wiring assembly: listen on the exact key kbengine.engineVersion; a hit reads the new value and broadcasts it on the
 * internal event. The handle goes into context.subscriptions; dispose withdraws both the vscode subscription and the
 * internal listeners, repeated assembly leaves no dirty listeners.
 */
export function watchEngineVersion(subscriptions: { push(disposable: unknown): void }): void {
  const configWatcher = vscode.workspace.onDidChangeConfiguration(event => {
    if (event.affectsConfiguration(ENGINE_VERSION_SETTING)) {
      fireEngineVersionChanged(getEngineVersion());
    }
  });
  subscriptions.push({
    dispose: (): void => {
      configWatcher.dispose();
      engineVersionListeners.clear();
    }
  });
}
