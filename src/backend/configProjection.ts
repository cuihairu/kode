import { ConfigDataIndex, type ConfigDataFinding, type ConfigSourceInput, type ConfigDataSettings } from '../configDataMutation';
import { solveConfigFlow, type ConfigFlowSnapshot } from './configFlow';
import {
  collectShadowPyiSources,
  collectConfigTypedDicts,
  collectDictLiteralRecords,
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
  return projectTables(collectConfigTypedDicts(sources, settings), declarations);
}
function projectTables(literalTypedDicts: ConfigTypedDict[], declarations: Parameters<typeof declaredConfigSchema>[0]) {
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

interface Analysis {
  options: string;
  index: ConfigDataIndex;
  findings: Map<string, ConfigDataFinding[]>;
  files: Map<string, { text: string; tables: ConfigTypedDict[] }>;
}
const analysisByRoot = new Map<string, Analysis>();
export function forgetProjection(root: string) {
  flowStates.delete(root);
  analysisByRoot.delete(root);
}

function analyzeSources({ root, sources, settings }: ProjectionJob) {
  const options = JSON.stringify(settings);
  let analysis = analysisByRoot.get(root);
  if (!analysis || analysis.options !== options) {
    analysis = { options, index: new ConfigDataIndex(settings), findings: new Map(), files: new Map() };
    analysisByRoot.set(root, analysis);
  }
  const cache = analysis.files;
  const files = new Set(sources.map(source => source.file));
  const removed = [...analysis.files.keys()].filter(file => !files.has(file));
  for (const file of removed) { analysis.files.delete(file); }
  const updated = sources.filter(s => cache.get(s.file)?.text !== s.text);
  for (const source of updated) {
    cache.set(source.file, { text: source.text, tables: settings.enabled ? [] : collectConfigTypedDicts([source], settings) });
  }
  const changes = analysis.index.update(updated, removed, (source, masked) => {
    cache.get(source.file)!.tables = collectDictLiteralRecords(source.text, source.file, masked);
  });
  for (const [file, findings] of changes) {
    if (findings.length) { analysis.findings.set(file, findings); } else { analysis.findings.delete(file); }
  }
  return {
    tables: sources.flatMap(s => cache.get(s.file)!.tables),
    diagnostics: { schema: analysis.index.schema, findings: new Map(analysis.findings), parsed: updated.length }
  };
}

export async function projectConfig(job: ProjectionJob, cancelled: () => boolean) {
  if (cancelled()) { throw new Error('config-flow cancelled'); }
  const { root, sources, settings, declarations } = job;
  const { tables, diagnostics } = analyzeSources(job);
  const plan = projectTables(tables, declarations);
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
  return { content: plan.content, shadowTargets, diagnostics, snapshot: { annotations, issues, rounds, recomputed } };
}
