import { declarationVersion } from './backend/typeQueryService';
import type { EntityMapping } from './entityMapping';
import {
  dedupeCustomTypesByName,
  getCustomTypeInfos,
  resolveEntityAnnotationTypeWithReason,
  resolveEntityFixedDictMember,
  runtimeDictAnnotationForTypeName,
  type CustomTypeInfo
} from './definitionWorkspace';
import { EntityMappingManager } from './entityMapping';
import {
  PYTHON_STUB_EXPORT_ENABLED_DEFAULT,
  fileSystemStubExportDeps,
  readManagedDirSetting,
  readStubDirSetting,
  resolveStubDir,
  resolveManagedDirName,
  type StubExportDeps
} from './pythonStubExport';
import {
  PYTHON_TYPE_STUB_FILE_NAME,
  PYTHON_BUILTIN_TYPE_ANNOTATIONS,
  PYTHON_TYPE_STUB_FALLBACK,
  buildPythonTypeStubPlan,
  groupCustomTypesByModule,
  kbeTypesModuleOfKey,
  resolveAnnotationTypeWithRegistry
} from './pythonTypeStubs';
import { PYTHON_FAMILY_BASE, inferPythonLiteralAnnotation } from './backend/pythonLiteralTypes';
// DEF-RETURN-STUB (user order 2026-12-12 "return inference belongs in the generated pyi typing"):
// the entity_types.pyi method face's `->` annotation comes from the def <ReturnType> face when
// declared, otherwise from the function-body inference shared with hover (DEF-RETURN-BODY task #75).
import { indexDefMethodBodies } from './backend/functionReturnBodyInference';
import { extractDefReturnAnnotation } from './backend/pythonReturnTypeInference';
import {
  childProcessPyrightRunner,
  detectPyrightCommand,
  runPyrightDiagnostics,
  summarizePyrightReport,
  type PyrightCommandRunner
} from './backend/pyrightStubGate';
import * as vscode from 'vscode';
import * as path from 'path';
import { processStubRoot } from './backend/pythonProcess';
import {
  normalizeEntityMethodAnnotationForPython37,
  publishEntityMethodReturnFacts,
  type EntityMethodReturnResolution,
  type EntityMethodReturnInput
} from './backend/entityMethodTypeFacts';

export const ENTITY_TYPE_STUB_FILE_NAME = 'entity_types.pyi';
/** Default for the method-face switch (kbengine.python.entityStubMethods, on by default) */
export const ENTITY_STUB_METHODS_ENABLED_DEFAULT = true;

export interface EntityTypePropertyEntry {
  name: string;
  annotation: string;
  /** Property .def declaration line (1-based); the unified source map forbids back-deriving generated line numbers */
  sourceLine: number;
  /** Type node line when referencing a types.xml custom type (1-based) */
  customTypeLine?: number;
  /**
   * GEN-DEF-1 (user order 2026-11-02): the is None guard reset value for container properties
   * (FIXED_DICT/ARRAY) in the generated entity class __init__ — FixedArray → '[]', FixedDict → '{}'
   * (same policy as the new-entity wizard's entityWizard.containerGuardProperties); simple types
   * and poisoned names landing on Any are always undefined (no guard, no empty __init__).
   */
  guardNoneEmpty?: '[]' | '{}';
}

export interface EntityTypeStubEntry {
  entity: string;
  properties: EntityTypePropertyEntry[];
  methods: EntityTypeMethodEntry[];
  role?: 'base' | 'cell' | 'client';
  remoteMethods?: EntityTypeMethodEntry[];
}

export interface EntityTypeMethodEntry {
  name: string;
  args: string[];
  section: 'BaseMethods' | 'CellMethods' | 'ClientMethods';
  exposed: boolean;
  sourceLine: number;
  /**
   * DEF-RETURN-STUB: the `->` annotation written for this method's stub face (both the entity class
   * and the mailbox handle class). Precedence: def <ReturnType> (raw text, resolved through the same
   * annotation chain) > source `def ... -> X` annotation > function-body inference
   * (DEF-RETURN-BODY). Missing or unresolved evidence is rendered as Any, never claimed as None.
   */
  returnAnnotation?: string;
  returnStatus?: 'missing-implementation' | 'unknown' | 'known';
  returnResolution?: EntityMethodReturnResolution;
}

export interface EntityTypeStubPlan {
  content: string | null;
  entries: EntityTypeStubEntry[];
}

export interface EntityTypeStubExportOptions {
  roots?: ReadonlySet<string>;
  listMappings?: (workspaceRoot: string) => EntityMapping[];
  listCustomTypes?: (workspaceRoot: string) => CustomTypeInfo[];
  silent?: boolean;
  /** DEF-RETURN-STUB: resolve the method-face `->` annotations before the sync plan build (real assembly layer; see buildEntityTypeMethodReturns) */
  methodReturnResolver?: (workspaceRoot: string) => Promise<ReadonlyMap<string, EntityMethodReturnResolution>>;
  /**
   * IDE-STUB-002: the pyright validation face for the generated tier. The default assembly-layer runner =
   * child_process.execFile; a test-injected runner never touches real processes. note defaults to
   * the "KBEngine Stub Pyright" output channel.
   */
  pyright?: PyrightStubGateOptions;
  validateInBackground?: boolean;
}

export interface PyrightStubGateOptions {
  runner?: PyrightCommandRunner;
  /** Override for the CLI probe candidate order (default pyright → npx --no-install pyright) */
  candidates?: readonly string[][];
  /** Line-by-line output sink (output panel); defaults to the dedicated output channel */
  note?: (line: string) => void;
}

/** Default output-panel sink: a dedicated channel, created once and reused */
let stubPyrightChannel: vscode.OutputChannel | null = null;
function defaultPyrightNote(line: string): void {
  stubPyrightChannel ??= vscode.window.createOutputChannel('KBEngine Stub Pyright');
  stubPyrightChannel.appendLine(line);
}

/**
 * IDE-STUB-002: pyright validation for the generated tier (runs only after a write; when the probe is
 * unavailable it degrades to pure generation, warning without erroring). The tier gate sits on the caller:
 * copied artifacts of the real-source tier do not pass through this validation.
 */
const validating = new Map<string, { pending?: () => Promise<void> }>();
async function backgroundValidation(targets: string[], run: () => Promise<void>) {
  const key = JSON.stringify(targets);
  const current = validating.get(key);
  if (current) { current.pending = run; return; }
  const state: { pending?: () => Promise<void> } = { pending: run };
  validating.set(key, state);
  try {
    while (state.pending) {
      const next = state.pending;
      state.pending = undefined;
      try { await next(); } catch (error) { console.warn('[kbengine] stub validation failed', error); }
    }
  } finally { validating.delete(key); }
}

async function runPyrightStubGate(
  targets: readonly string[],
  gate: PyrightStubGateOptions
): Promise<void> {
  if (targets.length === 0) {
    return;
  }
  const note = gate.note ?? defaultPyrightNote;
  const runner = gate.runner ?? childProcessPyrightRunner;
  const command = await detectPyrightCommand(runner, gate.candidates);
  if (!command) {
    note('[pyright] 未检测到可用 CLI(pyright / npx pyright),降级纯生成,跳过诊断校验');
    return;
  }
  const report = await runPyrightDiagnostics(runner, command, targets);
  for (const line of summarizePyrightReport(report)) {
    note(line);
  }
}

export async function exportEntityTypeStubs(
  mappingManager: EntityMappingManager,
  deps: StubExportDeps = fileSystemStubExportDeps,
  options: EntityTypeStubExportOptions = {}
): Promise<string[]> {
  const enabled = vscode.workspace
    .getConfiguration('kbengine')
    .get<boolean>('python.stubExport', PYTHON_STUB_EXPORT_ENABLED_DEFAULT);
  if (!enabled) {
    return [];
  }
  const folders = (vscode.workspace.workspaceFolders ?? []).filter(f => !options.roots || options.roots.has(f.uri.fsPath));
  if (folders.length === 0) {
    return [];
  }
  const listMappings = options.listMappings ?? (() => mappingManager.getAllMappings());
  const listCustomTypes = options.listCustomTypes ?? getCustomTypeInfos;
  // Independent switch for the entity method face (user order 2026-10-21): kbengine.python.entityStubMethods
  // =false means entity stubs carry only the property face and the method face stands down entirely (the master switch stubExport still runs first).
  const includeMethods = vscode.workspace
    .getConfiguration('kbengine')
    .get<boolean>('python.entityStubMethods', ENTITY_STUB_METHODS_ENABLED_DEFAULT);
  // DEF-RETURN-STUB: resolve the `->` annotations once per workspace before the sync build (the four
  // process-isolated outputs share one resolution; enrichment never fails the export — any error
  // degrades to unknown/Any and never claims an unverified None result).
  const methodReturnsByRoot = new Map<string, ReadonlyMap<string, EntityMethodReturnResolution>>();
  const methodReturnResolver = options.methodReturnResolver
    ?? ((workspaceRoot: string) => buildEntityTypeMethodReturns(
      workspaceRoot,
      listMappings(workspaceRoot),
      mappingManager,
      deps
    ));
  if (includeMethods) {
    for (const folder of folders) {
      try {
        methodReturnsByRoot.set(
          folder.uri.fsPath,
          await methodReturnResolver(folder.uri.fsPath)
        );
      } catch {
        // enrichment is best-effort: the property face and the legacy method face still export
      }
    }
  }
  const written: string[] = [];
  // Explicit validation checks all targets. Background validation follows changes.
  const validate = async (targets: string[]) => {
    const run = () => runPyrightStubGate(targets, options.pyright ?? {});
    if (!options.validateInBackground) { await run(); return; }
    // Validation reports diagnostics but supplies no stubgen inputs. Only
    // launch when an automatic export changed the published files.
    if (written.length) { void backgroundValidation(targets, run); }
  };
  for (const folder of folders) {
    const managedDirName = resolveManagedDirName(readManagedDirSetting()).name;
    const resolved = resolveStubDir(folder.uri.fsPath, {
      managedDir: managedDirName, setting: readStubDirSetting(),
      folders: [{ fsPath: folder.uri.fsPath, name: folder.name }]
    });
    const stubDir = resolved.dir;
    const isolated = deps.exists(path.join(processStubRoot(stubDir, 'base'), 'KBEngine', '__init__.pyi'));
    const outputs = isolated
      ? (['base', 'cell', 'bots', 'client'] as const).map(process => ({
        dir: processStubRoot(stubDir, process), role: process === 'bots' ? 'client' as const : process
      }))
      : [{ dir: stubDir, role: undefined }];
    const mappings = listMappings(folder.uri.fsPath);
    const customTypes = listCustomTypes(folder.uri.fsPath);
    for (const output of outputs) {
      if (options.validateInBackground) { await new Promise<void>(resolve => setImmediate(resolve)); }
      const plan = buildEntityTypeStubPlan(mappings, customTypes,
        {
          includeMethods,
          workspaceRoot: folder.uri.fsPath,
          role: output.role,
          methodReturns: methodReturnsByRoot.get(folder.uri.fsPath)
        });
      if (!plan.content) { continue; }
      const target = `${output.dir}/${ENTITY_TYPE_STUB_FILE_NAME}`;
      // RUST-166: a user-specified directory is user assets — if the target file already exists, leave it alone (same policy as the kbe_types
      // split-file gate, and it honors the config doc's promise that "any .pyi already in the directory counts as user assets and is
      // left untouched"); the default managed directory is kode's own, using content comparison for zero writes.
      if (resolved.userOwned && deps.exists(target)) { continue; }
      // Stale detection is its own segment: an error reading the existing stub (permissions/IO) = treat as stale; catch it and rewrite as usual,
      // (the contract is pinned in cov-entity-schema "read errors on existing stubs are treated as stale"); only a
      // disk-write failure is the "export failed" warning face. The two segments cannot be merged — merged, a read failure would skip the
      // write too (regression at 5200bfc0, fixed 2026-11-12).
      let unchanged = false;
      try {
        unchanged = deps.exists(target) && deps.readFile(target) === plan.content;
      } catch {
        unchanged = false;
      }
      if (unchanged) { continue; }
      try {
        deps.mkdir(output.dir);
        deps.writeFile(target, plan.content);
        if (!written.includes(folder.name)) { written.push(folder.name); }
      } catch {
        if (!options.silent) {
          await vscode.window.showWarningMessage(`实体类型桩导出失败: ${folder.name}`);
        }
      }
    }
  }
  // IDE-STUB-002: pyright validation of stubs written to disk in the generated tier (fires under the default assembly;
  // collected uniformly after the loop — only when present: entity_types.pyi + KBEngine.pyi + kbe_types
  // split-file mirrors enumerated one by one via the same groupCustomTypesByModule keys, not missing cellapp and other
  // non-entity_defs split files; when the probe is unavailable it degrades to pure generation with an output-panel note)
  {
    const pyrightTargets: string[] = [];
    for (const folder of folders) {
      const managedDirName = resolveManagedDirName(readManagedDirSetting()).name;
      const stubDir = resolveStubDir(folder.uri.fsPath, {
        managedDir: managedDirName, setting: readStubDirSetting(),
        folders: [{ fsPath: folder.uri.fsPath, name: folder.name }]
      }).dir;
      const isolated = deps.exists(path.join(processStubRoot(stubDir, 'base'), 'KBEngine', '__init__.pyi'));
      const candidates = [
        path.join(stubDir, ENTITY_TYPE_STUB_FILE_NAME),
        path.join(stubDir, 'KBEngine.pyi'),
        // The root-level kbe_types.pyi enters the candidates unconditionally: after legacy layouts or type-list changes, the on-disk
        // root-level split file must not miss validation just because the current list has no empty key
        path.join(stubDir, PYTHON_TYPE_STUB_FILE_NAME)
      ];
      for (const moduleKey of groupCustomTypesByModule(
        listCustomTypes(folder.uri.fsPath),
        folder.uri.fsPath
      ).keys()) {
        if (moduleKey === '') {
          continue;
        }
        candidates.push(path.join(stubDir, moduleKey, PYTHON_TYPE_STUB_FILE_NAME));
      }
      if (isolated) {
        const project = `${folder.uri.fsPath}/pyrightconfig.json`;
        if (deps.exists(project)) {
          const targets = ['base', 'cell', 'bots', 'client'].flatMap(role => {
            const root = processStubRoot(stubDir, role as 'base' | 'cell' | 'bots' | 'client');
            return [`${root}/${ENTITY_TYPE_STUB_FILE_NAME}`, `${root}/KBEngine`].filter(deps.exists);
          });
          if (targets.length > 0) { await validate(['--project', project, ...targets]); }
        }
        continue;
      }
      for (const candidate of candidates) {
        try {
          if (deps.exists(candidate)) {
            pyrightTargets.push(candidate);
          }
        } catch {
          // If the existence check fails, that candidate is skipped without affecting the rest
        }
      }
    }
    if (pyrightTargets.length > 0) {
      await validate(pyrightTargets);
    }
  }
  return written;
}

interface EntityStubContext {
  customTypes: ReadonlyMap<string, CustomTypeInfo>;
  /** Custom type names actually emitted by kbe_types.pyi (classes + aliases) → their split-file mirror module paths */
  customTypeModules: ReadonlyMap<string, string>;
  /** Used for alias-chain resolution in guard decisions (the pythonTypeStubs resolution chain accepts the array form) */
  customTypeList: readonly CustomTypeInfo[];
}

function annotationForDefType(
  typeName: string | undefined,
  context: EntityStubContext,
  defaultValue?: string
): {
  annotation: string;
  customTypeLine?: number;
} {
  const trimmed = typeName?.trim();
  if (!trimmed || trimmed === 'ALIAS') {
    return { annotation: PYTHON_TYPE_STUB_FALLBACK };
  }
  const customType = context.customTypes.get(trimmed);
  if (customType) {
    // Cross-file resolvability gap fix (user order 2026-10-27 pyi 3): a bare class-name reference is resolvable only when paired with
    // a kbe_types import that really exists. Only names actually emitted by kbe_types.pyi are accepted
    // (poisoned entries such as cycles/empty resolution are not emitted); anything unobtainable lands honestly on Any rather than dangling
    // a name Pylance cannot resolve.
    if (context.customTypeModules.has(trimmed)) {
      return { annotation: trimmed, customTypeLine: customType.line };
    }
    return { annotation: PYTHON_TYPE_STUB_FALLBACK };
  }
  if (trimmed === 'ARRAY') {
    // Bare ARRAY with no element declaration: the runtime container is the engine FixedArray (not a Python list); the lossy
    // result is FixedArray[Any], honestly not inventing an element type (user-reported bug closed 2026-10-27).
    return { annotation: `FixedArray[${PYTHON_TYPE_STUB_FALLBACK}]` };
  }
  // GEN-DEF-1c: refine the precise type when a PYTHON-family property carries a <Default> literal (e.g. PY_DICT
  // <Default>{'hp': 1}</Default> → dict[str,int]); no Default/failed parse falls back to the
  // table mapping. VECTORx uses the mapping table (KBEngine.Vector2/3/4), never the literal.
  if (PYTHON_FAMILY_BASE[trimmed] !== undefined) {
    return {
      annotation: inferPythonLiteralAnnotation(defaultValue, trimmed)
    };
  }
  return {
    annotation: PYTHON_BUILTIN_TYPE_ANNOTATIONS[trimmed] ?? PYTHON_TYPE_STUB_FALLBACK
  };
}

/**
 * Only names actually emitted by kbe_types.pyi (classes + aliases) → their mirror module paths:
 * stubs/scripts/entity_defs/kbe_types.pyi becomes the dotted module `scripts.entity_defs.kbe_types` under the
 * extraPaths root, while a root-level single file is just `kbe_types` (since 2026-10-27
 * pyi 4 modules are split by mirror directory, same-directory types.xml/alias.xml merge, and later same-name entries are voided per
 * the addDataType policy and not emitted — poisoned and voided names both stay out).
 */
function collectCustomTypeModules(
  customTypes: readonly CustomTypeInfo[],
  workspaceRoot: string | undefined
): Map<string, string> {
  const modules = new Map<string, string>();
  for (const [moduleKey, group] of groupCustomTypesByModule(customTypes, workspaceRoot)) {
    const modulePath = kbeTypesModuleOfKey(moduleKey);
    for (const entry of buildPythonTypeStubPlan(group).entries) {
      modules.set(entry.name, modulePath);
    }
  }
  return modules;
}

export function buildEntityTypeStubPlan(
  mappings: readonly EntityMapping[],
  customTypes: readonly CustomTypeInfo[],
  options: {
    includeMethods?: boolean;
    workspaceRoot?: string;
    role?: 'base' | 'cell' | 'client';
    /** Shared TypeFact resolution for `${entityName}.${methodName}`, applied to entity and mailbox faces. */
    methodReturns?: ReadonlyMap<string, EntityMethodReturnResolution>;
  } = {}
): EntityTypeStubPlan {
  const context: EntityStubContext = {
    // KSEM-STRUCT-08: same-name dedup shares one source with kbe_types emission (addDataType keeps the first seen) —
    // entity stub annotations no longer take a Map's later-wins override (alias.xml arriving later); with two same-name sources this matches the type stub
    customTypes: new Map(dedupeCustomTypesByName(customTypes).kept.map(info => [info.name, info])),
    customTypeModules: collectCustomTypeModules(customTypes, options.workspaceRoot),
    customTypeList: customTypes
  };
  // Method-face switch (user order 2026-10-21): the method face is included by default; with includeMethods=false
  // the method table is left empty entirely, and method-only entities drop out of the stub accordingly (the property face is unaffected).
  const includeMethods = options.includeMethods !== false;
  const entries = [...mappings]
    .sort((left, right) => left.name.localeCompare(right.name))
    .map(mapping => {
      const propertyDefinitions = new Map<string, NonNullable<EntityMapping['propertyDefinitions']>[number]>();
      for (const definition of mapping.propertyDefinitions ?? []) {
        if (options.role && !definition.domains?.includes(options.role)) { continue; }
        const name = definition.identity.propertyPath ?? definition.identity.symbolName;
        const previous = propertyDefinitions.get(name);
        if (!previous || (!options.role && !previous.domains?.includes('client') && definition.domains?.includes('client'))) {
          propertyDefinitions.set(name, definition);
        }
      }
      // ARRAY-of folding (user-reported bug 2026-10-27): parseProperties registers the
      // element/nested sub-properties of an ARRAY of as `${fullPath}[]` (foo[] and foo[].x), and toLegacyMapping
      // passes them into the properties table verbatim — the stub would then emit one row each for foo and foo[], and foo[]
      // is an illegal identifier. [] sub-paths never emit a row and fold back into the top-level property; the top-level element (exactly the `x[]`
      // entry) has its typeName resolved through the same chain, upgraded to list[element type] when resolvable, otherwise keeping
      // the top-level's own annotation (a bare ARRAY with no element declaration still list[Any], honestly not inventing one).
      const rawEntries = Object.entries(mapping.properties)
        .filter(([name]) => !options.role || propertyDefinitions.has(name));
      const elementAnnotations = new Map<string, { annotation: string; customTypeLine?: number }>();
      for (const [name] of rawEntries) {
        const cut = name.indexOf('[]');
        if (cut === -1 || cut + 2 !== name.length) { continue; }
        const parentPath = name.slice(0, cut);
        if (elementAnnotations.has(parentPath)) { continue; }
        if (!rawEntries.some(([other]) => other === parentPath)) { continue; }
        const elementInfo = propertyDefinitions.get(name);
        elementAnnotations.set(
          parentPath,
          annotationForDefType(elementInfo?.typeName, context, elementInfo?.defaultValue)
        );
      }
      return {
        entity: mapping.name,
        properties: rawEntries
          .filter(([name]) => !name.includes('[]'))
          .map(([name, location]) => {
            const propertyInfo = propertyDefinitions.get(name);
            const runtimeDictAnnotation = runtimeDictAnnotationForTypeName(
              propertyInfo?.typeName,
              context.customTypeList
            );
            let resolved = runtimeDictAnnotation
              ? { annotation: runtimeDictAnnotation }
              : annotationForDefType(
                propertyInfo?.typeName,
                context,
                propertyInfo?.defaultValue
              );
            const element = elementAnnotations.get(name);
            if (element && propertyInfo?.typeName?.trim() === 'ARRAY') {
              // ARRAY-of folding: the element type, resolved through the same chain, is wrapped in the engine FixedArray (not
              // a Python list; a def property's runtime container is FixedArray[T], GEN-DEF-1b).
              resolved = {
                annotation: `FixedArray[${element.annotation}]`,
                customTypeLine: element.customTypeLine
              };
            }
            const guardNoneEmpty = guardNoneEmptyOf(resolved.annotation, context);
            return {
              name,
              annotation: resolved.annotation,
              customTypeLine: resolved.customTypeLine,
              sourceLine: propertyInfo?.line ?? location.line,
              ...(guardNoneEmpty !== undefined ? { guardNoneEmpty } : {})
            };
          })
          .sort((left, right) => left.name.localeCompare(right.name)),
        methods: includeMethods ? applyMethodReturns(
          collectEntityTypeMethods(mapping, !!options.role).filter(method => !options.role ||
            method.section === ({ base: 'BaseMethods', cell: 'CellMethods', client: 'ClientMethods' } as const)[options.role]),
          mapping.name,
          options.methodReturns
        ) : [],
        ...(options.role ? {
          role: options.role,
          remoteMethods: includeMethods
            ? applyMethodReturns(collectEntityTypeMethods(mapping, true), mapping.name, options.methodReturns)
            : []
        } : {})
      };
    })
    .filter(entry => options.role || entry.properties.length > 0 || entry.methods.length > 0);
  return {
    content: entries.length === 0
      ? null
      : buildEntityTypeStubContent(entries, customTypes, context.customTypeModules),
    entries
  };
}

/**
 * GEN-DEF-1 (user order 2026-11-02, source verified): the __init__ is None guard reset value for container
 * properties — generated only for reference types (FIXED_DICT/ARRAY, including named aliases); simple types
 * and poisoned names landing on Any return undefined (no guard). The decision shares the annotation chain:
 * a) FixedArray[...] verbatim → '[]'; b) everything else goes through pythonTypeStubs' one alias resolution chain
 * (resolveAnnotationTypeWithRegistry; cycle detection/cascade skipping fully reused, a second chain is forbidden) —
 * a chain tail landing on FixedArray[...] (an ARRAY alias) → '[]'; a chain tail that is a FIXED_DICT class name
 * actually emitted by kbe_types.pyi (direct definition or alias target) → '{}'. The `if not self.` form is forbidden
 * (falsy tests would misjudge the engine's legal defaults 0/""/[] and rebuild them, breaking references).
 */
function guardNoneEmptyOf(
  annotation: string,
  context: EntityStubContext
): '[]' | '{}' | undefined {
  if (annotation.startsWith('FixedArray[')) {
    return '[]';
  }
  const resolved = resolveAnnotationTypeWithRegistry(annotation, context.customTypeList);
  if (resolved.startsWith('FixedArray[')) {
    return '[]';
  }
  const target = context.customTypes.get(resolved);
  if (
    target?.aliasType === 'FIXED_DICT' &&
    context.customTypeModules.has(resolved)
  ) {
    return '{}';
  }
  return undefined;
}

/**
 * DEF-RETURN-STUB: attach the resolved `->` annotation to each method entry (keyed by
 * `${entityName}.${methodName}` — the assembly layer resolves per entity, so two entities
 * sharing a method name never cross-contaminate). Entries absent from the resolver map keep
 * their legacy face (no key = no fabrication).
 */
function applyMethodReturns(
  methods: EntityTypeMethodEntry[],
  entityName: string,
  returns: ReadonlyMap<string, EntityMethodReturnResolution> | undefined
): EntityTypeMethodEntry[] {
  return methods.map(method => {
    const resolution = returns?.get([entityName, method.section, method.name].join('.')) ??
      returns?.get([entityName, method.name].join('.'));
    return {
      ...method,
      returnAnnotation: resolution?.annotation ?? 'Any',
      returnStatus: resolution?.status ?? 'unknown',
      ...(resolution ? { returnResolution: resolution } : {})
    };
  });
}

/**
 * DEF-RETURN-STUB (user order 2026-12-12 "return inference belongs in the generated pyi typing"):
 * resolve the `->` annotation for every .def method of every entity before the sync plan build.
 *
 * Precedence per method (first hit wins, honest miss at every stage):
 * 1. def `<ReturnType>` (declaration face, resolved through the same annotation chain as the
 *    property face — `resolveEntityAnnotationTypeWithReason`, Any with reason = no hit);
 * 2. the python implementation's own `def ... -> X` signature annotation;
 * 3. function-body inference (DEF-RETURN-BODY task #75 — `inferDefReturnFromBody`, the same engine
 *    hover uses: TYP-DICTGET/TYP-DICTVIEW chains, list comprehension, tuple, arithmetic,
 *    multi-return union, accumulation, parameter-dict reverse inference).
 *
 * Missing implementation, unknown value and known None stay distinct in each versioned TypeFact.
 * Missing/unknown values render as Any. Keys are `${entityName}.${methodName}` and cover the
 * entity class and mailbox class alike (same snapshot and evidence).
 */
export async function buildEntityTypeMethodReturns(
  workspaceRoot: string,
  mappings: readonly EntityMapping[],
  manager: EntityMappingManager,
  deps: { readFile: (path: string) => string }
): Promise<ReadonlyMap<string, EntityMethodReturnResolution>> {
  const inputs: EntityMethodReturnInput[] = [];
  const customNames = new Set(getCustomTypeInfos(workspaceRoot).map(info => info.name));
  const entityNames = new Set(mappings.map(mapping => mapping.name));
  const safeAnnotation = (raw: string): string | null => normalizeEntityMethodAnnotationForPython37(
    raw, customNames, entityNames
  );
  const versions = new Map<string, number>();
  const add = (
    mapping: EntityMapping,
    method: string,
    declaration: EntityMapping['methods'][string][number],
    processPath: string,
    resolution: Omit<EntityMethodReturnInput, 'entity' | 'method' | 'processPath'>
  ): void => {
    const folder = path.dirname(declaration.defFile);
    const assetsRoot = path.dirname(path.dirname(folder));
    if (resolution.source === 'engine' && !versions.has(declaration.defFile)) {
      const declarationText = readSource(declaration.defFile);
      if (declarationText !== null) {
        versions.set(declaration.defFile, declarationVersion(declarationText,
          readSource(path.join(folder, 'types.xml')) ?? '', readSource(path.join(folder, 'alias.xml')) ?? ''));
      }
    }
    inputs.push({
      entity: mapping.name, method, processPath, assetsRoot, section: declaration.section,
      declarationVersion: resolution.source === 'engine' ? versions.get(declaration.defFile) : undefined, ...resolution
    });
  };
  // one read per implementation file per export (several methods share one script)
  const sourceCache = new Map<string, string | null>();
  const readSource = (filePath: string): string | null => {
    const cached = sourceCache.get(filePath);
    if (cached !== undefined) {
      return cached;
    }
    let content: string | null = null;
    try {
      content = deps.readFile(filePath);
    } catch {
      content = null;
    }
    sourceCache.set(filePath, content);
    return content;
  };
  const annotate = (raw: string) => resolveEntityAnnotationTypeWithReason(workspaceRoot, raw);
  const dictValue = (containerAnnotation: string, keyLiteral?: string | null): string | null => {
    if (keyLiteral != null) {
      const fieldType = resolveEntityFixedDictMember(workspaceRoot, containerAnnotation, keyLiteral, false);
      if (fieldType !== null) {
        return fieldType;
      }
    }
    const withNone = resolveEntityFixedDictMember(workspaceRoot, containerAnnotation, 'get', true);
    return withNone !== null && withNone.endsWith(' | None')
      ? withNone.slice(0, -' | None'.length)
      : null;
  };
  let sliceStart = Date.now();
  for (const mapping of mappings) {
    // Bound AST retention to one entity, even on a full workspace export.
    const modules = new Map<string, ReturnType<typeof indexDefMethodBodies>>();
    // The property locator must resolve against the entity's own script index (the same handle
    // hover uses: the calling document's file); the workspace root alone never owns an index.
    const locatorFile = mapping.pythonFile || mapping.pythonFiles[0];
    const locator = (fullPath: string, rootSymbol: string) =>
      !locatorFile || typeof manager.resolvePropertyDefinitionInfo !== 'function'
        ? Promise.resolve(null)
        : manager.resolvePropertyDefinitionInfo(locatorFile, fullPath, rootSymbol);
    const methodNames = [...new Set(Object.keys(mapping.methods))].sort();
    if (methodNames.length === 0) {
      continue;
    }
    for (const { name: methodName, section } of collectEntityTypeMethods(mapping, true)) {
      if (Date.now() - sliceStart >= 6) {
        await new Promise<void>(resolve => setImmediate(resolve));
        sliceStart = Date.now();
      }
      const declaration = mapping.methods[methodName].find(item => item.section === section)!;
      // The def return contract remains useful even when its Python implementation is missing.
      const declared = declaration.declaredReturnType?.trim();
      const declaredAnnotation = declared
        ? resolveEntityAnnotationTypeWithReason(workspaceRoot, declared).annotation
        : null;
      const safeDeclared = declaredAnnotation && declaredAnnotation !== PYTHON_TYPE_STUB_FALLBACK
        ? safeAnnotation(declaredAnnotation)
        : null;
      const implementation = await manager.resolveMethodImplementation(
        mapping.name, methodName, declaration.section
      );
      if (!implementation) {
        add(mapping, methodName, declaration, mapping.pythonFile || mapping.defFile, {
          status: 'missing-implementation', source: 'engine',
          uri: vscode.Uri.file(declaration.defFile).toString(), line: Math.max(0, declaration.line - 1),
          ...(safeDeclared ? { annotation: safeDeclared } : {}),
          reason: 'no Python implementation was found'
        });
        continue;
      }
      // Stage 1: def <ReturnType> declaration face.
      if (safeDeclared) {
        add(mapping, methodName, declaration, implementation.filePath, {
          status: 'known', annotation: safeDeclared, source: 'engine',
          uri: vscode.Uri.file(declaration.defFile).toString(), line: Math.max(0, declaration.line - 1)
        });
        continue;
      }
      // Stages 2/3: the python implementation source — its own `-> X`, else body inference.
      const source = readSource(implementation.filePath);
      if (source === null) {
        add(mapping, methodName, declaration, implementation.filePath, {
          status: 'unknown', source: 'inference', reason: 'Python implementation source could not be read'
        });
        continue;
      }
      const signature = extractDefReturnAnnotation(source, methodName);
      if (signature) {
        const annotation = safeAnnotation(signature);
        add(mapping, methodName, declaration, implementation.filePath, annotation
          ? { status: 'known', annotation, source: 'annotation', uri: vscode.Uri.file(implementation.filePath).toString(), line: Math.max(0, implementation.line - 1) }
          : { status: 'unknown', source: 'annotation', uri: vscode.Uri.file(implementation.filePath).toString(), line: Math.max(0, implementation.line - 1), reason: `return annotation is not importable under Python 3.7: ${signature}` });
        continue;
      }
      let infer = modules.get(implementation.filePath);
      if (!infer) {
        infer = indexDefMethodBodies(source.split(/\r?\n/));
        modules.set(implementation.filePath, infer);
      }
      const inferred = await infer(methodName, locator, annotate, dictValue);
      const inferredAnnotation = inferred ? safeAnnotation(inferred.annotation) : null;
      if (inferredAnnotation && inferred) {
        add(mapping, methodName, declaration, implementation.filePath, {
          status: 'known', annotation: inferredAnnotation, source: 'inference',
          uri: vscode.Uri.file(implementation.filePath).toString(), line: inferred.returnLines[0] ?? Math.max(0, implementation.line - 1)
        });
      } else {
        add(mapping, methodName, declaration, implementation.filePath, {
          status: 'unknown', source: 'inference',
          uri: vscode.Uri.file(implementation.filePath).toString(), line: Math.max(0, implementation.line - 1),
          reason: inferred ? `return annotation is not importable under Python 3.7: ${inferred.annotation}` : 'function body return type was not resolved'
        });
      }
    }
  }
  return publishEntityMethodReturnFacts(workspaceRoot, inputs);
}

function collectEntityTypeMethods(mapping: EntityMapping, allSections = false): EntityTypeMethodEntry[] {
  const result: EntityTypeMethodEntry[] = [];
  for (const name of Object.keys(mapping.methods).sort((left, right) => left.localeCompare(right))) {
    for (const section of ['BaseMethods', 'CellMethods', 'ClientMethods'] as const) {
      const declaration = mapping.methods[name]?.find(item => item.section === section);
      if (!declaration) { continue; }
      result.push({
        name, section, args: declaration.declaredArgs ?? [],
        exposed: declaration.exposed, sourceLine: declaration.line
      });
      if (!allSections) { break; }
    }
  }
  return result;
}

export function buildEntityTypeStubContent(
  entries: readonly EntityTypeStubEntry[],
  customTypes: readonly CustomTypeInfo[] = [],
  customTypeModules: ReadonlyMap<string, string> = new Map()
): string {
  return renderEntityTypeStub(entries, customTypes, customTypeModules, null);
}

/** KR-AUD-78: generated-document line map — entity name → property name → property line (0-based).
 * The source mirror maps lines exactly; no more hard-coded 0/2. */
export interface EntityTypeStubLineMap {
  readonly propertyLines: ReadonlyMap<string, Readonly<Record<string, number>>>;
  /**
   * DEF-RETURN-STUB follow-up: entity name → `${section}.${name}` → generated method-face
   * `def` line (0-based). The same method renders on several faces (mailbox classes +
   * the entity class) at different lines; a lookup takes the first face whose def line
   * matches, so the source mirror stays unique per document line.
   */
  readonly methodLines: ReadonlyMap<string, Readonly<Record<string, number>>>;
}

export function buildEntityTypeStubLineMap(
  entries: readonly EntityTypeStubEntry[],
  customTypes: readonly CustomTypeInfo[] = [],
  customTypeModules: ReadonlyMap<string, string> = new Map()
): EntityTypeStubLineMap {
  const propertyLines = new Map<string, Record<string, number>>();
  const methodLines = new Map<string, Record<string, number>>();
  const recordPropertyLine = (entity: string, property: string, line: number): void => {
    const bucket = propertyLines.get(entity) ?? {};
    bucket[property] = line;
    propertyLines.set(entity, bucket);
  };
  const recordMethodLine = (entity: string, key: string, line: number): void => {
    const bucket = methodLines.get(entity) ?? {};
    if (bucket[key] === undefined) {
      bucket[key] = line;
      methodLines.set(entity, bucket);
    }
  };
  renderEntityTypeStub(entries, customTypes, customTypeModules, recordPropertyLine, recordMethodLine);
  return { propertyLines, methodLines };
}

function renderEntityTypeStub(
  entries: readonly EntityTypeStubEntry[],
  customTypes: readonly CustomTypeInfo[],
  customTypeModules: ReadonlyMap<string, string>,
  recordPropertyLine: ((entity: string, property: string, line: number) => void) | null,
  // DEF-RETURN-STUB follow-up: the def line of each emitted method face (0-based); keyed
  // `${section}.${name}`, first face wins when the same method renders on several faces.
  recordMethodLine: ((entity: string, key: string, line: number) => void) | null = null
): string {
  // mailbox face (pyi 4 task 1): entities with a method face get an <Entity>MB(EntityCall)
  // remote handle class; its method signatures share source and chain with the entity class (the same methodArgAnnotation).
  const anyMailbox = entries.some(entry => entry.methods.length > 0 || entry.role);
  // KBEngine import face (GEN-DEF-1b/1c): when an ARRAY container appears in the annotation face, FixedArray is imported from
  // KBEngine as well (the runtime container's real type, defined in KBEngine.pyi); method parameter annotations going through
  // ARRAY aliases on the same chain can also land on FixedArray and are scanned too. VECTOR2/3/4 property annotations use
  // KBEngine.Vector2/3/4, imported the same way by real reference.
  const kbeAnnotationNames = new Set<string>();
  const collectKbeNames = (annotation: string): void => {
    for (const name of ['FixedArray', 'Vector2', 'Vector3', 'Vector4']) {
      if (new RegExp(`\\b${name}\\b`).test(annotation)) {
        kbeAnnotationNames.add(name);
      }
    }
  };
  for (const entry of entries) {
    for (const property of entry.properties) {
      collectKbeNames(property.annotation);
    }
    for (const method of [...entry.methods, ...(entry.remoteMethods ?? [])]) {
      for (const arg of method.args) {
        collectKbeNames(methodArgAnnotation(arg, customTypes));
      }
      if (method.returnAnnotation) { collectKbeNames(method.returnAnnotation); }
    }
  }
  const kbeImportSuffix = [
    ...(anyMailbox ? ['EntityCall'] : []),
    ...[...kbeAnnotationNames].sort()
  ].join(', ');
  const lines = [
    '# Entity stubs generated by kode from *.def and types.xml.',
    '# Manual edits are overwritten. Source comments preserve original lines;',
    '# generated line numbers must never be used to infer source locations.',
    // The import set matches kbe_types.pyi (fixed full set): the annotation face may use
    // VECTORx→Vector2/3/4、PY_DICT→dict、PY_LIST→list、FIXED_DICT→TypedDict
    // and other typing names; with the import missing, Pylance reports them undefined outright (user-confirmed).
    'from typing import Any, Callable, Dict, FrozenSet, Iterable, Iterator, List, Mapping, MutableMapping, Optional, Sequence, Set, Tuple, TypedDict, Type, Union',
    // Inheritance face (pyi 4 task 1): entity classes extend the KBEngine stub Entity; with a mailbox
    // face, EntityCall is imported from KBEngine too; when the annotation face references FixedArray/Vector,
    // those are imported as well (only names the annotation face really references).
    `from KBEngine import Entity${kbeImportSuffix ? `, ${kbeImportSuffix}` : ''}`
  ];
  // kbe_types cross-file imports (user order 2026-10-27 pyi 3): custom type names referenced by the annotation face
  // are imported group by group via their split-file mirror modules (root-level kbe_types / the mirror scripts.entity_defs.
  // kbe_types); only names the annotation face really references are imported — cross-file same-name annotations must be truly resolvable.
  // Method parameter annotations are scanned the same way: the MB face and the entity method face share one annotation set; missing one leaves a bare name dangling.
  const referenced = new Set<string>();
  const identifierOf = (annotation: string): void => {
    for (const name of customTypeModules.keys()) {
      if (new RegExp(`\\b${name}\\b`).test(annotation)) {
        referenced.add(name);
      }
    }
  };
  for (const entry of entries) {
    for (const property of entry.properties) {
      identifierOf(property.annotation);
    }
    for (const method of [...entry.methods, ...(entry.remoteMethods ?? [])]) {
      for (const arg of method.args) {
        identifierOf(methodArgAnnotation(arg, customTypes));
      }
      if (method.returnAnnotation) { identifierOf(method.returnAnnotation); }
    }
  }
  if (referenced.size > 0) {
    const byModule = new Map<string, string[]>();
    for (const name of [...referenced].sort()) {
      const modulePath = customTypeModules.get(name)!;
      const list = byModule.get(modulePath) ?? [];
      list.push(name);
      byModule.set(modulePath, list);
    }
    for (const [modulePath, names] of [...byModule.entries()]
      .sort((left, right) => left[0].localeCompare(right[0]))) {
      lines.push(`from ${modulePath} import ${names.join(', ')}`);
    }
  }
  for (const entry of entries) {
    if (entry.role) {
      const channels = ['base', 'cell', 'client'] as const;
      for (const channel of channels) {
        if (channel === entry.role) { continue; }
        lines.push('', `class ${entry.entity}${channel[0].toUpperCase()}${channel.slice(1)}MB(EntityCall):`);
        const section = ({ base: 'BaseMethods', cell: 'CellMethods', client: 'ClientMethods' } as const)[channel];
        const methods = (entry.remoteMethods ?? []).filter(m => m.section === section &&
          (entry.role !== 'client' || m.exposed));
        if (methods.length === 0) { lines.push('    pass'); }
        for (const method of methods) {
          lines.push(...methodFaceLines(method, customTypes));
          recordMethodLine?.(entry.entity, `${method.section}.${method.name}`, lines.length - 1);
        }
      }
    }
    // The mailbox class precedes entity classes: entity base/cell/client annotations reference it by name
    // (.pyi annotations are not evaluated, so either order works; the adjacent placement is for readability).
    if (!entry.role && entry.methods.length > 0) {
      lines.push('', `# Mailbox face: ${entry.entity} 远端句柄,.def 方法面(Base/Cell/Client)`);
      lines.push(`class ${entry.entity}MB(EntityCall):`);
      for (const method of entry.methods) {
        lines.push(...methodFaceLines(method, customTypes));
        recordMethodLine?.(entry.entity, `${method.section}.${method.name}`, lines.length - 1);
      }
    }
    lines.push('', `class ${entry.entity}(Entity):`);
    if (!entry.role && entry.properties.length === 0 && entry.methods.length === 0) {
      lines.push('    pass');
      continue;
    }
    if (entry.role) {
      for (const channel of ['base', 'cell', 'client'] as const) {
        if (channel === entry.role) { continue; }
        lines.push(`    ${channel}: Union[${entry.entity}${channel[0].toUpperCase()}${channel.slice(1)}MB, None]`);
      }
    } else if (entry.methods.length > 0) {
      // The engine Entity base class has client/base/cell semantics but no per-entity types; here
      // they are narrowed by this entity's MB (trade-off in docs/design/def-pyi-stubs.md §8.4).
      lines.push(`    # mailbox handles: Union[${entry.entity}MB, None]`);
      lines.push(`    base: Union[${entry.entity}MB, None]`);
      lines.push(`    cell: Union[${entry.entity}MB, None]`);
      lines.push(`    client: Union[${entry.entity}MB, None]`);
    }
    for (const property of entry.properties) {
      const sourceParts = [`.def:${property.sourceLine}`];
      if (property.customTypeLine !== undefined) {
        sourceParts.push(`types.xml:${property.customTypeLine}`);
      }
      lines.push(`    # source: ${sourceParts.join(' -> ')}`);
      lines.push(`    ${property.name}: ${property.annotation}`);
      recordPropertyLine?.(entry.entity, property.name, lines.length - 1);
    }
    // GEN-DEF-1 (user order 2026-11-02): entity class __init__ initialization guard — only container properties
    // (FIXED_DICT/ARRAY) get an is None guard (still guarding after the engine's creation path fills newDefaultVal, against
    // manual DB edits/migrations missing columns/external delattr/stubs running outside the engine); simple types get none, and the guard is always
    // the `if self.<prop> is None:` form, never `if not self.` (falsy misjudgment would rebuild).
    // No container properties means no empty __init__; the property face comes first and the line map is unaffected by the guard section.
    const guardProperties = entry.properties.filter(property => property.guardNoneEmpty !== undefined);
    if (guardProperties.length > 0) {
      lines.push('', '    def __init__(self) -> None:');
      for (const property of guardProperties) {
        lines.push(`        if self.${property.name} is None:`);
        lines.push(`            self.${property.name} = ${property.guardNoneEmpty}`);
      }
    }
    for (const method of entry.methods) {
      lines.push('', ...methodFaceLines(method, customTypes));
      recordMethodLine?.(entry.entity, `${method.section}.${method.name}`, lines.length - 1);
    }
  }
  lines.push('');
  return lines.join('\n');
}

/** Shared by the two method-face sites (entity class declaration + mailbox handle class): same source, same annotation chain */
function methodFaceLines(method: EntityTypeMethodEntry, customTypes: readonly CustomTypeInfo[]): string[] {
  const parameters = method.args.map((arg, index) =>
    `${pythonParameterName(arg, index)}: ${methodArgAnnotation(arg, customTypes)}`
  );
  // Only a resolved fact gets its concrete annotation. Missing or unknown evidence degrades to Any,
  // while the explicit `None` annotation is reserved for a confirmed empty return.
  const returnAnnotation = method.returnAnnotation ?? 'Any';
  return [
    `    # source: .def:${method.sourceLine} (${method.section})`,
    `    def ${method.name}(${parameters.join(', ')}) -> ${returnAnnotation}: ...`
  ];
}

function pythonParameterName(typeName: string, index: number): string {
  return `arg${index + 1}`;
}

/**
 * Method-face parameter annotations (closed per user order 2026-10-21): no more single-table direct lookup; the hover
 * signature's resolveAnnotationTypeWithRegistry chain is shared — types.xml custom types drill down level by level to
 * builtins (e.g. TIMESTAMP→int); a broken chain/cycle/unknown still lands on Any rather than being invented. ARRAY loses its special case:
 * an unregistered bare ARRAY falls to Any just like unknown.
 */
function methodArgAnnotation(typeName: string, customTypes: readonly CustomTypeInfo[]): string {
  return resolveAnnotationTypeWithRegistry(typeName, customTypes);
}
