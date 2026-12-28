import type { ConfigSourceInput, ConfigDataSettings } from '../configDataMutation';
import { solveConfigFlow, type ConfigFlowSnapshot } from './configFlow';
import {
  collectShadowPyiSources,
  collectConfigTypedDicts,
  renderConfigTypedDictPyi,
  fileToImportModule,
  type ConfigShadowPyiPlan,
  type ConfigTypedDict
} from './configTypedDict';
import {
  applyMergedConfigSchemas,
  configTypedDictSchema,
  declaredConfigSchema,
  mergeConfigSchemas
} from './configSchema';
/**
 * One planned shadow stub for a config-directory source: target path on disk
 * plus the `.pyi` text. Pure: no IO; the assembly layer decides landing +
 * write discipline.
 */
export type ConfigShadowStubTarget = ConfigShadowPyiPlan;

/**
 * Build the per-source shadow-stub plans for the given sources (pure: no IO).
 * One plan per config-directory source that yielded TypedDicts; sources with no
 * emittable binding get no plan (no file). A root `__main__.py` source is
 * skipped — nothing can `from __main__ import …` from another file, so a
 * re-export line there could only name a module that does not exist.
 */
export function buildConfigShadowStubTargets(
  sources: readonly ConfigSourceInput[],
  settings: ConfigDataSettings,
  records?: readonly ConfigTypedDict[]
): ConfigShadowStubTarget[] {
  return collectShadowPyiSources(sources, settings, records).filter(
    target => fileToImportModule(target.stubFile) !== '__main__'
  );
}

export interface ConfigTypedDictStubPlan {
  /** Merged summary module text under the stub dir; null when nothing is emittable. */
  content: string | null;
  typedDicts: ConfigTypedDict[];
}

/**
 * Build the merged summary `.pyi` module text for the config dict literals
 * collected from the given sources (pure: no IO). Returns null content when
 * nothing is emittable. The merged face is a summary only — consumers get
 * their types from the managed per-module shadow stubs (see file header).
 */
export function buildConfigTypedDictStubContent(
  sources: readonly ConfigSourceInput[],
  settings: ConfigDataSettings,
  declarations: Parameters<typeof declaredConfigSchema>[0] = []
): ConfigTypedDictStubPlan {
  const literalTypedDicts = collectConfigTypedDicts(sources, settings);
  const schemas = mergeConfigSchemas(configTypedDictSchema(literalTypedDicts), declaredConfigSchema(declarations));
  const typedDicts = applyMergedConfigSchemas(literalTypedDicts, schemas);
  if (typedDicts.length === 0) {
    return { content: null, typedDicts: [] };
  }
  return { content: renderConfigTypedDictPyi(typedDicts), typedDicts };
}

const flowStates = new Map<string, ConfigFlowSnapshot>();

export interface ProjectionJob {
  root: string;
  sources: readonly ConfigSourceInput[];
  settings: ConfigDataSettings;
  declarations: Parameters<typeof declaredConfigSchema>[0];
}
export type ProjectionStats = Pick<ConfigFlowSnapshot, 'issues' | 'rounds' | 'recomputed' | 'annotations'>;

export function forgetProjection(root: string) { flowStates.delete(root); }

export async function projectConfig(job: ProjectionJob, cancelled: () => boolean) {
  if (cancelled()) { throw new Error('config-flow cancelled'); }
  const { root, sources, settings, declarations } = job;
  const plan = buildConfigTypedDictStubContent(sources, settings, declarations);
  const shadowTargets = buildConfigShadowStubTargets(sources, settings, plan.typedDicts);
  const texts = new Map(sources.map(source => [source.file, source.text]));
  const inputs = new Map<string, string>();
  for (const target of shadowTargets) {
    const file = target.stubFile.slice(0, -1);
    const text = texts.get(file);
    if (text !== undefined) { inputs.set(file, text); }
  }
  const state = await solveConfigFlow(root, inputs, plan.typedDicts, flowStates.get(root), { cancelled });
  if (cancelled()) { throw new Error('config-flow cancelled'); }
  flowStates.set(root, state);
  // Keep ASTs and graph in this thread. Never clone them into the host.
  const { annotations, issues, rounds, recomputed } = state;
  return { content: plan.content, shadowTargets, snapshot: { annotations, issues, rounds, recomputed } };
}
