/**
 * The KBEngine client entity SDK generator (inventory G4, decided on the user's behalf)
 *
 * The language roster is a requirements trade-off; under the user's 2026-10-16 delegated decision the
 * first batch targets two languages: TypeScript (js clients/Web/Cocos family) and C# (Unity family) —
 * classic KBEngine's two mainstream client ecosystems. GDScript/C++ wait for later increments: the
 * language-neutral model and the per-language emitters are already separated; adding a language takes
 * one mapping table plus one emitter function.
 *
 * The generation face stays strictly inside the def's existing semantics, inventing no client plugin API:
 * - properties only take items whose Flags include a client domain (same source as defAnalyzer's
 *   three-domain bit table), becoming writable fields
 * - ClientMethods become virtual callback slots (dispatched by the client plugin); Exposed Base/Cell
 *   methods become wrapper calls whose actual sending lands only on the `onBaseOutgoing`/`onCellOutgoing`
 *   two seams
 * - the type table comes from the engine registry (kbengineMetadata's same-source 17 builtin types);
 *   phantom types the engine never registered, like BOOL, get no mapping and are stopped by defAnalyzer's
 *   existing diagnostics
 */

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { PropertyFlagDomain } from '../backend/defAnalyzer';
import {
  getCustomTypeInfos,
  getDefinitionWorkspaceLayout,
  getRegisteredEntities,
  readWorkspaceTextFile
} from '../definitionWorkspace';
import { parseDefFileSemantics } from '../backend/defRenamer';
import { getKodeCoreShadowGate } from '../backend/kodeCoreShadowFaces';
import { confineAbsolutePath, containsParentTraversal, isSafeNameSegment } from '../backend/pathConfine';
import type { SdkEngineTrace } from './sdkGenerationTrace';
import {
  buildClientSdkTypeMap,
  CLIENT_SDK_COMPONENTS_BASENAME,
  CLIENT_SDK_CSHARP_NAMESPACE,
  CLIENT_SDK_FIXED_DICTS_BASENAME,
  findClientSdkMemberConflicts,
  generateClientSdkComponentsFile,
  generateClientSdkEntityFile,
  generateClientSdkFixedDictsFile,
  parseClientSdkEntity,
  ClientSdkMemberConflictError
} from './clientSdkCodegen';
import type { ClientSdkMemberConflict } from './clientSdkCodegen';

/** The first-batch target languages (decided on the user's behalf, the user may overturn and add/remove); the python arm = added 2026-11-18
 * (the e2e test vehicle: a zero-dependency skeleton importable/instantiable) */
export const CLIENT_SDK_LANGUAGES = ['typescript', 'csharp', 'python'] as const;
export type ClientSdkLanguage = typeof CLIENT_SDK_LANGUAGES[number];

/** The config section: kbengine.clientSdk.outputDir */
export const CLIENT_SDK_OUTPUT_DIR_KEY = 'clientSdk.outputDir';
export const CLIENT_SDK_DEFAULT_OUTPUT_DIR = 'scripts/client_entities';

export const CLIENT_SDK_LANGUAGE_EXTENSIONS: Record<ClientSdkLanguage, string> = {
  typescript: 'ts',
  csharp: 'cs',
  python: 'py'
};

export interface ClientSdkProperty {
  readonly name: string;
  /** `<Type>`'s direct text; ARRAY is `ARRAY` */
  readonly type: string;
  /** ARRAY's `<of>` text; null for non-containers */
  readonly elementType: string | null;
  readonly flags: string;
  readonly domains: PropertyFlagDomain[];
  /** KR-AUD-73: the source def name when merged from an interface/parent chain; own members have no such field */
  readonly inheritedFrom?: string;
  /** KR-AUD-73: true when merged via the parent chain (including each def's interfaces on the chain) — carried by the base class, not redeclared */
  readonly inheritedViaParent?: boolean;
}

/** KR-AUD-79: the `<Arg>` type face — isomorphic to properties (type + `<of>` element type).
 * The old implementation took the direct text only, so `<Arg>ARRAY<of>X</of></Arg>` yielded "ARRAY" and lost the element type. */
export interface ClientSdkArgType {
  /** `<Arg>`'s direct text; ARRAY is `ARRAY` */
  readonly type: string;
  /** ARRAY's `<of>` text; null for non-containers (nested ARRAY follows the property face's same criteria, one level only) */
  readonly elementType: string | null;
}

export interface ClientSdkMethod {
  readonly name: string;
  /** A def's `<Arg>` has only a type, no name */
  readonly argTypes: readonly ClientSdkArgType[];
  /** KR-AUD-73: the source def name when merged from an interface/parent chain; own members have no such field */
  readonly inheritedFrom?: string;
  /** KR-AUD-73: true when merged via the parent chain (including each def's interfaces on the chain) — carried by the base class, not redeclared */
  readonly inheritedViaParent?: boolean;
}

export interface ClientSdkEntity {
  readonly name: string;
  /** The def's `<Parent>` target name; null when there is no inheritance */
  readonly parent: string | null;
  readonly properties: ReadonlyArray<ClientSdkProperty>;
  /** The component slot (IDE-RUST-006): slot members + the component type class (client-visible properties) */
  readonly components: ReadonlyArray<ClientSdkComponent>;
  readonly clientMethods: ReadonlyArray<ClientSdkMethod>;
  readonly exposedBaseMethods: ReadonlyArray<ClientSdkMethod>;
  readonly exposedCellMethods: ReadonlyArray<ClientSdkMethod>;
}

/** An entity component slot: the slot name + the component type + the component module's client-visible properties (recursing through interfaces/parents). */
export interface ClientSdkComponent {
  readonly slot: string;
  readonly typeName: string;
  readonly properties: ReadonlyArray<ClientSdkProperty>;
}

/** Rust `$/kode/sdk/generate`'s defs map: component/interface name -> the def original text (collected into a closure). */
export type ClientSdkComponentDefs = Readonly<Record<string, string>>;

export interface ClientSdkFixedDictProperty {
  readonly name: string;
  readonly typeName: string | null;
  /** The property tag's declaration line in types.xml (1-based); null for the synthesized model */
  readonly sourceLine: number | null;
}

export interface ClientSdkFixedDictType {
  readonly name: string;
  readonly properties: ReadonlyArray<ClientSdkFixedDictProperty>;
  /** The type node's declaration line in types.xml (1-based); null for the synthesized model */
  readonly sourceLine: number | null;
}

export interface ClientSdkTypeMap {
  readonly builtin: Readonly<Record<string, string>>;
  readonly aliases: ReadonlyMap<string, string>;
  readonly fixedDicts: ReadonlyMap<string, ClientSdkFixedDictType>;
  readonly fallback: string;
  /** The target language (container/array emission shape branches by language: TS/CS `T[]`, Python `list[T]`) */
  readonly language: ClientSdkLanguage;
}

export interface ClientSdkGenerationOptions {
  readonly languages: ReadonlyArray<ClientSdkLanguage>;
  /** The output directory, relative to the workspace root allowed */
  readonly outputDir: string;
  readonly overwrite: boolean;
  readonly generatedAt?: string;
  /** Engine provenance (IDE-SDK-004): generated file heads record the version and commit; the default writes unknown */
  readonly engineTrace?: SdkEngineTrace;
}

export interface ClientSdkGeneratedFile {
  readonly path: string;
  readonly kind: 'entity' | 'fixedDicts' | 'components';
  readonly language: ClientSdkLanguage;
  readonly entityName: string | null;
  readonly written: boolean;
}

export interface ClientSdkGenerationResult {
  readonly files: ReadonlyArray<ClientSdkGeneratedFile>;
  readonly entities: ReadonlyArray<ClientSdkEntity>;
  readonly skipped: number;
}

interface ClientSdkLanguagePickItem extends vscode.QuickPickItem {
  readonly value: ClientSdkLanguage;
}

interface ClientSdkOverwritePickItem extends vscode.QuickPickItem {
  readonly value: 'skip' | 'overwrite';
}

export const CLIENT_SDK_LANGUAGE_CHOICES: ReadonlyArray<ClientSdkLanguagePickItem> = [
  { label: 'TypeScript', value: 'typescript' },
  { label: 'C#', value: 'csharp' },
  { label: 'Python', value: 'python' }
];

export const CLIENT_SDK_OVERWRITE_CHOICES: ReadonlyArray<ClientSdkOverwritePickItem> = [
  { label: '跳过已存在', value: 'skip' },
  { label: '覆盖已存在', value: 'overwrite' }
];

/** KR-AUD-73: the def original-text closure of the entity merge face (Interfaces/Parent chains) — entity defs are
 * pre-seeded in entities.xml registration order, then from each def's Interfaces/Parent the search recurses
 * through the entity_defs/interfaces/components three directories collecting. Missing defs are not collected
 * (the caller skips by name when merging). */
function collectClientSdkRelatedDefs(
  workspaceRoot: string,
  entitySources: ReadonlyArray<ClientSdkEntitySource>
): ClientSdkComponentDefs {
  const layout = getDefinitionWorkspaceLayout(workspaceRoot);
  const defs: Record<string, string> = {};
  const queue: string[] = [];
  const enqueued = new Set<string>();
  const enqueue = (name: string): void => {
    if (name && !enqueued.has(name)) {
      enqueued.add(name);
      queue.push(name);
    }
  };
  const readDefFor = (name: string): string | null => {
    const candidates: Array<string | null> = [
      layout.entityDefsRoot ? path.join(layout.entityDefsRoot, `${name}.def`) : null,
      layout.interfacesRoot ? path.join(layout.interfacesRoot, `${name}.def`) : null,
      layout.componentsRoot ? path.join(layout.componentsRoot, `${name}.def`) : null
    ];
    const defPath = candidates.find(candidate => candidate !== null && fs.existsSync(candidate));
    return defPath ? readWorkspaceTextFile(defPath) : null;
  };
  const visit = (name: string): void => {
    if (defs[name] !== undefined) {
      return;
    }
    const content = readDefFor(name);
    if (content === null) {
      return;
    }
    defs[name] = content;
    const semantics = parseDefFileSemantics(content);
    for (const iface of semantics?.interfaceNames ?? []) {
      enqueue(iface);
    }
    if (semantics?.parentName) {
      enqueue(semantics.parentName);
    }
  };
  for (const source of entitySources) {
    defs[source.name] = source.defText;
    const semantics = parseDefFileSemantics(source.defText);
    for (const iface of semantics?.interfaceNames ?? []) {
      enqueue(iface);
    }
    if (semantics?.parentName) {
      enqueue(semantics.parentName);
    }
  }
  while (queue.length > 0) {
    visit(queue.shift()!);
  }
  return defs;
}

/** Collects entities in entities.xml registration order, skipping registrations with no def file. */
export function collectClientSdkEntities(workspaceRoot: string): ClientSdkEntity[] {
  const sources = collectClientSdkEntitySources(workspaceRoot);
  const componentDefs = collectClientSdkComponentDefs(workspaceRoot, sources);
  const relatedDefs = collectClientSdkRelatedDefs(workspaceRoot, sources);
  const entities: ClientSdkEntity[] = [];

  for (const source of sources) {
    const entity = parseClientSdkEntity(source.defText, source.name, componentDefs, relatedDefs);
    if (entity) {
      entities.push(entity);
    }
  }

  return entities;
}

function findClientSdkDefPath(workspaceRoot: string, entityName: string): string | null {
  const layout = getDefinitionWorkspaceLayout(workspaceRoot);
  // Unreachable (same cause as defAnalyzer batch 64): the candidate list's first item is always a resolved non-empty relative path,
  // entityDefsRoot can only be a string, and the empty-value arm has no trigger path.
  /* istanbul ignore start */
  if (!layout.entityDefsRoot) {
    return null;
  }
  /* istanbul ignore stop */

  const defPath = path.join(layout.entityDefsRoot, `${entityName}.def`);
  return fs.existsSync(defPath) ? defPath : null;
}

function writeClientSdkFile(
  descriptor: Omit<ClientSdkGeneratedFile, 'written'>,
  contentOf: () => string,
  options: Pick<ClientSdkGenerationOptions, 'overwrite'>
): ClientSdkGeneratedFile {
  if (fs.existsSync(descriptor.path) && !options.overwrite) {
    return { ...descriptor, written: false };
  }

  fs.mkdirSync(path.dirname(descriptor.path), { recursive: true });
  fs.writeFileSync(descriptor.path, contentOf(), 'utf8');
  return { ...descriptor, written: true };
}

/** The Rust core's RPC input: each entity's raw def text (names in entities.xml registration order). */
interface ClientSdkEntitySource {
  readonly name: string;
  readonly defText: string;
}

/** One generated file returned by Rust `$/kode/sdk/generate`. */
interface ClientSdkRustFile {
  readonly fileName: string;
  readonly content: string;
}

/** Collects entities' raw def text in entities.xml registration order, skipping registrations with no def file.
 * Same order as collectClientSdkEntities, but keeps the raw text for the Rust core to consume. */
function collectClientSdkEntitySources(workspaceRoot: string): ClientSdkEntitySource[] {
  const sources: ClientSdkEntitySource[] = [];
  for (const info of getRegisteredEntities(workspaceRoot)) {
    const defPath = findClientSdkDefPath(workspaceRoot, info.name);
    if (!defPath) {
      continue;
    }
    sources.push({ name: info.name, defText: readWorkspaceTextFile(defPath) });
  }
  return sources;
}

/** The component def closure collection (IDE-RUST-006): starting from the entity's `<Components>` slots, the component def itself +
 * its Interfaces (interface classes) + Parent (component classes) recursed; the Rust side's component-module domain face and the SDK's
 * component visibility both look up this defs by name. Missing defs are not collected (the caller skips/reports an issue). */
function collectClientSdkComponentDefs(
  workspaceRoot: string,
  entitySources: ReadonlyArray<ClientSdkEntitySource>
): ClientSdkComponentDefs {
  const layout = getDefinitionWorkspaceLayout(workspaceRoot);
  const defs: Record<string, string> = {};
  const queue: string[] = [];
  const enqueued = new Set<string>();
  const enqueue = (name: string): void => {
    if (name && !enqueued.has(name)) {
      enqueued.add(name);
      queue.push(name);
    }
  };
  const visit = (name: string): void => {
    if (defs[name] !== undefined) {
      return;
    }
    // Components prefer components/, interfaces fall back to interfaces/ (same names in both directories are a malformed project; take the component)
    const componentPath = layout.componentsRoot
      ? path.join(layout.componentsRoot, `${name}.def`)
      : null;
    const interfacePath = layout.interfacesRoot
      ? path.join(layout.interfacesRoot, `${name}.def`)
      : null;
    const defPath = componentPath && fs.existsSync(componentPath)
      ? componentPath
      : interfacePath && fs.existsSync(interfacePath)
        ? interfacePath
        : null;
    if (!defPath) {
      return;
    }
    const content = readWorkspaceTextFile(defPath);
    defs[name] = content;
    const semantics = parseDefFileSemantics(content);
    for (const iface of semantics?.interfaceNames ?? []) {
      enqueue(iface);
    }
    if (semantics?.parentName) {
      enqueue(semantics.parentName);
    }
    for (const typeName of semantics?.componentTypeNames ?? []) {
      enqueue(typeName);
    }
  };
  for (const source of entitySources) {
    const semantics = parseDefFileSemantics(source.defText);
    for (const typeName of semantics?.componentTypeNames ?? []) {
      enqueue(typeName);
    }
  }
  while (queue.length > 0) {
    visit(queue.shift()!);
  }
  return defs;
}

/** Reads types.xml's raw text (an empty string when the file is absent; the Rust side treats it as an empty type table). */
function readTypesXmlText(workspaceRoot: string): string {
  const layout = getDefinitionWorkspaceLayout(workspaceRoot);
  return layout.typesXmlPath ? readWorkspaceTextFile(layout.typesXmlPath) : '';
}

/** Turns the Rust-returned file names back into write descriptors (entity name = the extensionless base name; fixed dicts/
 * component companions = base-name match). */
function describeRustGeneratedFile(
  fileName: string,
  filePath: string,
  language: ClientSdkLanguage
): Omit<ClientSdkGeneratedFile, 'written'> {
  const extension = CLIENT_SDK_LANGUAGE_EXTENSIONS[language];
  const fixedDictsName = `${CLIENT_SDK_FIXED_DICTS_BASENAME}.${extension}`;
  if (fileName === fixedDictsName) {
    return { path: filePath, kind: 'fixedDicts', language, entityName: null };
  }
  const componentsName = `${CLIENT_SDK_COMPONENTS_BASENAME}.${extension}`;
  if (fileName === componentsName) {
    return { path: filePath, kind: 'components', language, entityName: null };
  }
  const entityName = fileName.slice(0, fileName.length - extension.length - 1);
  return { path: filePath, kind: 'entity', language, entityName };
}

/** The main path: the Rust core generates (the single source). When Rust is unavailable (no gate/no serverPath/call failed)
 * returns null, and the caller falls back to the TS pure implementation. */
async function generateClientSdkInRust(
  root: string,
  options: ClientSdkGenerationOptions,
  generatedAt: string,
  outputDir: string
): Promise<ClientSdkGenerationResult | null> {
  const gate = getKodeCoreShadowGate();
  if (!gate) {
    return null;
  }

  const entitySources = collectClientSdkEntitySources(root);
  if (entitySources.length === 0) {
    // Same criteria as the TS path: no registered entities means no files are produced.
    return { files: [], entities: [], skipped: 0 };
  }

  const typesXml = readTypesXmlText(root);
  const componentDefs = collectClientSdkComponentDefs(root, entitySources);
  // KR-AUD-73: the engine merges Interfaces/Parent into the entity module, so
  // the Rust face needs the same interface/parent closure the TS face merges
  // from; without it the Rust path silently drops every moved member.
  const relatedDefs = collectClientSdkRelatedDefs(root, entitySources);
  const files: ClientSdkGeneratedFile[] = [];

  for (const language of options.languages) {
    const response = await gate.runInRust<ClientSdkRustFile[]>('$/kode/sdk/generate', {
      language,
      entities: entitySources,
      defs: componentDefs,
      relatedDefs,
      typesXml,
      generatedAt,
      engineTrace: options.engineTrace,
      namespace: CLIENT_SDK_CSHARP_NAMESPACE
    });
    if (!response.ok) {
      return null;
    }
    for (const item of response.result) {
      // Audit 2026-12-27: the Rust core supplies fileName; confine it too — a
      // generated name that escapes outputDir is skipped, never written.
      const filePath = path.join(outputDir, item.fileName);
      if (confineAbsolutePath(outputDir, filePath) === null) {
        continue;
      }
      files.push(
        writeClientSdkFile(
          describeRustGeneratedFile(item.fileName, filePath, language),
          () => item.content,
          options
        )
      );
    }
  }

  return { files, entities: [], skipped: files.filter(file => !file.written).length };
}

/** The fallback: the original TS pure generator. Runs only when the main path (the Rust core) is unavailable. */
function generateClientSdkEntitiesFallback(
  options: ClientSdkGenerationOptions,
  root: string,
  generatedAt: string,
  outputDir: string
): ClientSdkGenerationResult {
  const entities = collectClientSdkEntities(root);
  const customTypes = getCustomTypeInfos(root);
  const entityNames = new Set(entities.map(entity => entity.name));
  const files: ClientSdkGeneratedFile[] = [];

  for (const language of options.languages) {
    const typeMap = buildClientSdkTypeMap(customTypes, language);
    const extension = CLIENT_SDK_LANGUAGE_EXTENSIONS[language];

    for (const entity of entities) {
      // Audit 2026-12-27 (out-of-bounds write): entity.name comes from entities.xml and was
      // concatenated straight into the file name — `../../evil` in a registration
      // entry wrote outside outputDir. The name must be a single safe segment;
      // an unsafe entry is skipped (and reported by the caller's skip count).
      if (!isSafeNameSegment(entity.name)) {
        continue;
      }
      const filePath = path.join(outputDir, `${entity.name}.${extension}`);
      if (confineAbsolutePath(outputDir, filePath) === null) {
        continue;
      }
      files.push(
        writeClientSdkFile(
          { path: filePath, kind: 'entity', language, entityName: entity.name },
          () => generateClientSdkEntityFile(entity, language, typeMap, generatedAt, options.engineTrace, entityNames),
          options
        )
      );
    }

    const fixedDictsContent = generateClientSdkFixedDictsFile(
      entities, language, typeMap, generatedAt, options.engineTrace
    );
    if (fixedDictsContent !== null) {
      const filePath = path.join(outputDir, `${CLIENT_SDK_FIXED_DICTS_BASENAME}.${extension}`);
      files.push(
        writeClientSdkFile(
          { path: filePath, kind: 'fixedDicts', language, entityName: null },
          () => fixedDictsContent,
          options
        )
      );
    }

    const componentsContent = generateClientSdkComponentsFile(
      entities, language, typeMap, generatedAt, options.engineTrace
    );
    if (componentsContent !== null) {
      const filePath = path.join(outputDir, `${CLIENT_SDK_COMPONENTS_BASENAME}.${extension}`);
      files.push(
        writeClientSdkFile(
          { path: filePath, kind: 'components', language, entityName: null },
          () => componentsContent,
          options
        )
      );
    }
  }

  return { files, entities, skipped: files.filter(file => !file.written).length };
}

export async function generateClientSdkEntities(
  options: ClientSdkGenerationOptions,
  workspaceRoot?: string
): Promise<ClientSdkGenerationResult> {
  const root = workspaceRoot ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!root) {
    return { files: [], entities: [], skipped: 0 };
  }

  const generatedAt = options.generatedAt ?? new Date().toISOString();
  // Audit 2026-12-27 (out-of-bounds write, P1): an explicitly passed absolute `outputDir` is the caller's
  // intent (the command layer passes what the user picked; existing tests drive it with a temp dir
  // outside the workspace) and is honored verbatim — but a value that SPELLS a traversal is refused,
  // because `<root>/../evil` walks up out of the directory that was named. A relative value is
  // anchored to the generation root and must stay inside it.
  const rawOutputDir = typeof options.outputDir === 'string' ? options.outputDir.trim() : '';
  if (containsParentTraversal(rawOutputDir)) {
    vscode.window.showErrorMessage(
      `客户端实体 SDK 输出目录含 .. 穿越片段(${rawOutputDir}),已拒绝生成;如需指向其他目录请使用绝对路径`
    );
    return { files: [], entities: [], skipped: 0 };
  }
  let outputDir: string;
  if (path.isAbsolute(rawOutputDir)) {
    outputDir = path.normalize(rawOutputDir);
  } else {
    const confined = confineAbsolutePath(root, path.join(root, rawOutputDir));
    if (confined === null) {
      vscode.window.showErrorMessage(
        `客户端实体 SDK 输出目录越界(${rawOutputDir}),拒绝在生成根之外写入`
      );
      return { files: [], entities: [], skipped: 0 };
    }
    outputDir = confined;
  }

  // IDE-AUD-062: pre-check before writing, helper fixed members vs business member name clashes; a clash refuses early,
  // never silently generating artifacts with duplicate members (TS 2300/2687/2717). Parse failures (malformed defs etc.)
  // skip the pre-check, handed to the main/fallback path's existing criteria — existing behavior unchanged.
  let conflicts: ClientSdkMemberConflict[] = [];
  try {
    conflicts = findClientSdkMemberConflicts(collectClientSdkEntities(root), options.languages);
  } catch {
    conflicts = [];
  }
  if (conflicts.length > 0) {
    throw new ClientSdkMemberConflictError(conflicts);
  }

  // Main path: the Rust generation core; falls back to the TS pure implementation when unavailable.
  const rustResult = await generateClientSdkInRust(root, options, generatedAt, outputDir);
  if (rustResult !== null) {
    return rustResult;
  }
  return generateClientSdkEntitiesFallback(options, root, generatedAt, outputDir);
}

  /** Command orchestration: pick language -> set output dir -> set override policy -> write -> notify. A cancel at any step returns with no side effects.
   * IDE-SDK-003: profileRoot = the active profile's asset root — the entity registration order and the type data
   * all come from that root (generateClientSdkEntities' registration/type reads consume that root),
   * no workspace-root fallback; skippedSameNameFromOtherRoots = the named rejections of same-name entities from other roots
   * (computed on the assembly side via bindSdkGenerationToProfile; when non-empty the notification names them,
   * never silently swallowing cross-root ambiguity). */
export async function runClientSdkGenerateCommand(
  profileRoot?: string,
  skippedSameNameFromOtherRoots?: string[],
  engineTrace?: SdkEngineTrace
): Promise<void> {
  const workspaceRoot = profileRoot ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!workspaceRoot) {
    vscode.window.showErrorMessage('没有打开的工作区');
    return;
  }

  const languages = await vscode.window.showQuickPick<ClientSdkLanguagePickItem>(CLIENT_SDK_LANGUAGE_CHOICES, {
    canPickMany: true,
    placeHolder: '选择目标语言（可多选）'
  });
  if (!languages || languages.length === 0) {
    return;
  }

  const config = vscode.workspace.getConfiguration('kbengine');
  const outputDir = await vscode.window.showInputBox({
    prompt: '客户端实体 SDK 输出目录（相对生成根）',
    value: config.get<string>(CLIENT_SDK_OUTPUT_DIR_KEY, CLIENT_SDK_DEFAULT_OUTPUT_DIR)
  });
  if (outputDir === undefined) {
    return;
  }

  const overwriteChoice = await vscode.window.showQuickPick<ClientSdkOverwritePickItem>(CLIENT_SDK_OVERWRITE_CHOICES, {
    placeHolder: '输出目录里已存在的文件如何处理'
  });
  if (overwriteChoice === undefined) {
    return;
  }

  let result: ClientSdkGenerationResult;
  try {
    result = await generateClientSdkEntities(
      {
        languages: languages.map(choice => choice.value as ClientSdkLanguage),
        outputDir,
        overwrite: overwriteChoice.value === 'overwrite',
        engineTrace
      },
      workspaceRoot
    );
  } catch (error) {
    // IDE-AUD-062: the same-name pre-check refusal explains the reason; other errors keep the existing behavior of throwing to the command host.
    if (error instanceof ClientSdkMemberConflictError) {
      vscode.window.showErrorMessage(error.message);
      return;
    }
    throw error;
  }

  const written = result.files.filter(file => file.written);
  const writtenPath = written[0]?.path;
  const skippedNames = skippedSameNameFromOtherRoots ?? [];
  const skippedNote = skippedNames.length > 0 ? `；跨根同名未覆盖：${skippedNames.join('、')}` : '';
  vscode.window.showInformationMessage(
    `客户端实体 SDK 已生成 ${written.length} 个文件${writtenPath ? `（${writtenPath}）` : ''}，跳过 ${result.skipped} 个${skippedNote}`
  );
}

// SRC-012: the pure generation logic moved to clientSdkCodegen.ts; the re-export here keeps the existing
// `from './clientSdkGenerator'` import path unchanged (generators/test consumers).
export {
  buildClientSdkTypeMap,
  CLIENT_SDK_COMPONENTS_BASENAME,
  CLIENT_SDK_CSHARP_NAMESPACE,
  CLIENT_SDK_FIXED_DICTS_BASENAME,
  findClientSdkMemberConflicts,
  formatClientSdkMemberConflictMessage,
  generateClientSdkComponentsFile,
  generateClientSdkEntityFile,
  generateClientSdkFixedDictsFile,
  isClientVisibleProperty,
  listClientSdkBuiltinTypeNames,
  parseClientSdkEntity,
  resolveClientSdkTypeName,
  ClientSdkMemberConflictError
} from './clientSdkCodegen';
export type { ClientSdkMemberConflict } from './clientSdkCodegen';
