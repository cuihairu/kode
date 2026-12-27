/**
 * KBEngine code generator
 * Quickly generates .def files and Python scripts from templates
 */

import { findFilesAcrossRoots } from './scanRoots';
import * as vscode from 'vscode';

/** Panel category copy goes through vscode.l10n: evaluated at call time, default English source string, zh-cn bundle produces Chinese */
const l10nText = (message: string): string => vscode.l10n.t(message);
import * as path from 'path';
import * as fs from 'fs';
import { findEntitiesXmlFile, findEntityDefinitionsRoot, getDefinitionWorkspaceLayout } from './definitionWorkspace';
import { joinWorkspacePath } from './backend/workspacePath';
import { confineAbsolutePath, containsParentTraversal, isSafeNameSegment } from './backend/pathConfine';
import { writeFileAtomic } from './backend/atomicFileWrite';
import { readSharedFileSnapshot } from './sharedFileSnapshot';
import { confirmGenerationPlanItems, type GenerationPlanItem } from './generationConfirm';
import { activeProfileSwitchCount, onDidChangeActiveProfile, resolveActiveProfile } from './activeProfile';
import {
  buildEntityDefContent,
  buildEntityPartContent,
  buildFixedDictTypeDefinition,
  buildNewEntityRegistration,
  entityWizardPartsToGenerate,
  fixedDictTypeName,
  resolveEntityWizardTemplateOverrides,
  type EntityWizardPart,
  type NewEntityWizardInput
} from './backend/entityWizard';

import {
  generateDefContent,
  generatePythonContent,
  generateEntityRegistration,
  getEmptyTemplate,
  getAccountTemplate,
  getAvatarTemplate,
  getNpcTemplate,
  getItemTemplate,
  getMonsterTemplate,
  getSpaceTemplate,
  getGuildTemplate,
  getTeamTemplate,
  getMailTemplate
} from './backend/codeGeneratorRender';
import { formatGeneratedPython, runRuffFormat } from './backend/ruffFormat';
import { ensureRuffConfigShared } from './backend/ruffConfigEnsure';

/**
 * Entity type configuration
 */
export interface EntityTypeConfig {
  /** Entity name */
  name: string;
  /** Whether it has Base */
  hasBase: boolean;
  /** Whether it has Cell */
  hasCell: boolean;
  /** Whether it has Client */
  hasClient: boolean;
  /** Parent entity */
  parent?: string;
  /** Description */
  description?: string;
}

/**
 * Attribute definitions
 */
export interface PropertyDefinition {
  /** Attribute name */
  name: string;
  /** Type */
  type: string;
  /** Flags */
  flags: string;
  /** Default value */
  default?: string;
  /** Database length */
  dbLength?: number;
  /** Detail level */
  detailLevel?: string;
  /** Whether persisted to the database */
  persistent?: boolean;
  /** Identifier */
  identifier?: boolean;
}

/**
 * Method definitions
 */
export interface MethodDefinition {
  /** Method name */
  name: string;
  /** Whether it is an exposed method */
  exposed?: boolean;
  /** Parameters */
  args?: Array<{ name: string; type: string }>;
  /** Return type */
  returnType?: string;
}

/**
 * Entity definition
 */
export interface EntityDefinition {
  /** Entity config */
  config: EntityTypeConfig;
  /** Base attributes */
  baseProperties?: PropertyDefinition[];
  /** Cell attributes */
  cellProperties?: PropertyDefinition[];
  /** Client attributes */
  clientProperties?: PropertyDefinition[];
  /** Base methods */
  baseMethods?: MethodDefinition[];
  /** Cell methods */
  cellMethods?: MethodDefinition[];
  /** Client methods */
  clientMethods?: MethodDefinition[];
}

/**
 * Code generator configuration
 */
export interface GeneratorConfig {
  /** .def file output directory */
  defOutputPath: string;
  /** Python file output directory */
  pythonOutputPath: string;
  /** Whether to generate Python files */
  generatePython: boolean;
  /** Whether to register in entities.xml */
  registerInEntitiesXml: boolean;
}

/**
 * Rollback ledger for a single generation call (AUD-064): each wizard/template call holds its own,
 * overlapping calls never overwrite each other — an instance-level shared ledger would let the later call's reset/rollback wrongly delete the earlier
 * call's successful files (R3-F08). AUD-030: buffer-registry insert is single-accounted (bufferEdits); rollback only undoes this insert, never
 * writes buffer content back as the on-disk previous value.
 */
export interface GenerationRollbackLedger {
  createdFiles: string[];
  overwrittenFiles: Array<{ filePath: string; previous: string }>;
  bufferEdits: Array<{ filePath: string; uri: vscode.Uri; offset: number; text: string }>;
}

/** New empty rollback ledger (independently created per call). */
export function createGenerationRollbackLedger(): GenerationRollbackLedger {
  return { createdFiles: [], overwrittenFiles: [], bufferEdits: [] };
}

/** WorkspaceState key for the committed transaction ledger (RUST-179 user-initiated undo) */
const LAST_GENERATION_LEDGER_KEY = 'kbengine.generation.lastLedger';

/** Ledger persistence shape: bufferEdits uris collapsed to fsPath, rebuilt via Uri.file at rollback time */
interface SerializedGenerationLedger {
  createdFiles: string[];
  overwrittenFiles: Array<{ filePath: string; previous: string }>;
  bufferEdits: Array<{ filePath: string; offset: number; text: string }>;
}

/**
 * Code generator
 */
export class KBEngineCodeGenerator {
  private config: GeneratorConfig;
  private readonly profileSwitchSubscription: vscode.Disposable;

  constructor(private context: vscode.ExtensionContext) {
    this.config = this.loadConfig();
    // IDE-PRJ-013: profile switch live-reloads output config (next preview/write uses the new
    // root); the opened preview is voided by confirmGenerationPlan's switch-count guard and recomputed
    this.profileSwitchSubscription = onDidChangeActiveProfile(() => {
      this.config = this.loadConfig();
    });
  }

  /**
 * Load configuration
 */
  private loadConfig(): GeneratorConfig {
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
    if (!workspaceFolder) {
      return this.getDefaultConfig();
    }

    const config = vscode.workspace.getConfiguration('kbengine.generator');

    // IDE-PRJ-013: the active profile's asset root takes priority — def/python output roots all parse by the selected
    // profile (shared discovery chain based on the asset root, unrecognized layouts fall back to <asset root>/scripts
    // convention); preview and write share the same source; path items do not fall back to the settings chain (profile is authoritative input),
    // switch items (generatePython/registration) still read settings
    const profileAssetsRoot = resolveActiveProfile(this.context.workspaceState)?.assetsRoot;
    if (profileAssetsRoot) {
      return {
        defOutputPath: findEntityDefinitionsRoot(profileAssetsRoot)
          || joinWorkspacePath(profileAssetsRoot, 'scripts', 'entity_defs'),
        // Unreachable fallback (batch 64 invariant): entityScriptsRoot is always a non-empty string (the discovery chain gives a preferred-candidate join path
        // for any root), in type it is still string | null
        /* istanbul ignore next */
        pythonOutputPath: getDefinitionWorkspaceLayout(profileAssetsRoot).entityScriptsRoot
          ?? joinWorkspacePath(profileAssetsRoot, 'scripts'),
        generatePython: config.get<boolean>('generatePython') ?? true,
        registerInEntitiesXml: config.get<boolean>('registerInEntitiesXml') ?? true
      };
    }

    const configuredDefOutputPath = config.get<string>('defOutputPath') || 'scripts/entity_defs';
    return {
      defOutputPath: this.resolveDefOutputPath(configuredDefOutputPath, workspaceFolder.uri.fsPath),
      // Batch 125 auto discovery: when config is the default, derive the python root from the discovered def root (def root parent directory)
      pythonOutputPath: this.resolvePythonOutputPath(
        config.get<string>('pythonOutputPath') || 'scripts',
        workspaceFolder.uri.fsPath
      ),
      generatePython: config.get<boolean>('generatePython') ?? true,
      registerInEntitiesXml: config.get<boolean>('registerInEntitiesXml') ?? true
    };
  }

  /**
 * Get default configuration
 */
  private getDefaultConfig(): GeneratorConfig {
    return {
      defOutputPath: 'scripts/entity_defs',
      pythonOutputPath: 'scripts',
      generatePython: true,
      registerInEntitiesXml: true
    };
  }

  private resolveDefOutputPath(configuredPath: string, workspaceRoot: string): string {
    if (path.isAbsolute(configuredPath)) {
      return configuredPath;
    }

    const normalizedConfiguredPath = configuredPath.replace(/\\/g, '/');
    if (normalizedConfiguredPath !== 'scripts/entity_defs') {
      return configuredPath;
    }

    // Unreachable (batch 67 qualification): the return value of findEntityDefinitionsRoot is
    // getDefinitionWorkspaceLayout(workspaceRoot).entityDefsRoot, always a
    // non-empty string — the candidate list's first item is generated by path.join, the smallest-result relative path is
    // '.',''(batch 62/64 have already judged the empty arm unreachable off this same fact); when the directory does not exist it returns
    // the preferred-candidate join path, not null ⇒ the `|| configuredPath` fallback has no trigger path.
    // The statement and the two branch entries leave the denominator per the interval (TESTING.md denominator accounting registers truthfully);
    // the real-arm behavior is locked by the existing "resolve definition root" cases and tests/codeGeneratorBranches'
    // bare workspace cases.
    /* istanbul ignore start */
    return findEntityDefinitionsRoot(workspaceRoot) || configuredPath;
    /* istanbul ignore stop */
  }

  private resolvePythonOutputPath(configuredPath: string, workspaceRoot: string): string {
    if (configuredPath !== 'scripts') {
      return configuredPath;
    }
    const scriptsRoot = getDefinitionWorkspaceLayout(workspaceRoot).entityScriptsRoot;
    // Unreachable (batch 64 qualification): entityScriptsRoot is layout's entityDefsRoot parent directory,
    // entityDefsRoot is always a non-empty string ⇒ scriptsRoot is always truthy (the null arm has no trigger path).
    /* istanbul ignore start */
    if (!scriptsRoot) {
      return configuredPath;
    }
    /* istanbul ignore stop */
    const relative = path.relative(workspaceRoot, scriptsRoot);
    // def root outside the workspace or exactly at the workspace root keeps the default, never producing ../ or empty-segment paths
    if (!relative || relative.startsWith('..')) {
      return configuredPath;
    }
    return relative.split(path.sep).join('/');
  }

  /**
 * Resolve def output root (generation/precheck/plan-preview share the same source, preview path = write path)
 */
  private resolveDefOutputRoot(workspaceRoot: string): string {
    return this.resolveOutputRoot('defOutputPath', this.config.defOutputPath, workspaceRoot);
  }

  /** Honest log line for a rejected output-path setting (audit 2026-12-27). */
  private reportEscapingOutputPath(settingName: string, raw: string, fallbackRoot: string): void {
    console.warn(
      `[kbengine] kbengine.generator.${settingName} 含 .. 穿越片段(${raw}),已改用 ${fallbackRoot};如需指向其他目录请使用绝对路径`
    );
  }

  /**
   * Shared output-root resolution (audit 2026-12-27, out-of-bounds write).
   *
   * The line that matters is traversal, not "inside the workspace":
   * - a value that SPELLS `..` is refused outright — `<root>/../../..` used to escape and mkdir/write
   *   anywhere, and there is no reading under which that is intent;
   * - an EXPLICIT ABSOLUTE value is honored verbatim. That covers both the profile lane, where the
   *   active profile's assets root is authoritative and deliberately outside the open workspace
   *   folder (IDE-PRJ-013, locked by tests/generatorProfileSwitch), and a user who configured an
   *   absolute output directory (monorepo layouts). Refusing those would break documented intent;
   * - a RELATIVE value (the settings chain, default `scripts/entity_defs`) is anchored to the
   *   workspace root and must stay inside it.
   */
  private resolveOutputRoot(
    settingName: 'defOutputPath' | 'pythonOutputPath',
    raw: string,
    workspaceRoot: string
  ): string {
    const profileAssetsRoot = resolveActiveProfile(this.context.workspaceState)?.assetsRoot;
    const fallbackRoot = profileAssetsRoot && profileAssetsRoot.trim().length > 0
      ? profileAssetsRoot
      : workspaceRoot;
    const value = typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : '';
    if (value.length === 0) {
      return workspaceRoot;
    }
    if (containsParentTraversal(value)) {
      this.reportEscapingOutputPath(settingName, raw, fallbackRoot);
      return fallbackRoot;
    }
    if (path.isAbsolute(value)) {
      return path.normalize(value);
    }
    const confined = confineAbsolutePath(workspaceRoot, joinWorkspacePath(workspaceRoot, value));
    if (confined === null) {
      this.reportEscapingOutputPath(settingName, raw, fallbackRoot);
      return fallbackRoot;
    }
    return confined;
  }

  /**
 * Resolve python output root (IDE-PRJ-013): in profile mode it is an absolute root (the profile's
 * scripts root), used directly; the settings chain keeps relative values based at the workspace root
 */
  private resolvePythonOutputRoot(workspaceRoot: string): string {
    return this.resolveOutputRoot('pythonOutputPath', this.config.pythonOutputPath, workspaceRoot);
  }

  /**
 * Resolve entities.xml landing point (registration and plan preview share the same source, preview path = write path).
 * IDE-PRJ-013: the active profile's asset root takes priority — the discovery chain is based on the asset root, unrecognized
 * falls back to <asset root>/scripts/entities.xml; read-time resolution, takes effect immediately on switch
 */
  private resolveEntitiesXmlPath(workspaceRoot: string): string {
    const profileAssetsRoot = resolveActiveProfile(this.context.workspaceState)?.assetsRoot;
    if (profileAssetsRoot) {
      return findEntitiesXmlFile(profileAssetsRoot)
        || joinWorkspacePath(profileAssetsRoot, 'scripts', 'entities.xml');
    }
    // entitiesXmlPath has no independent config item (2026-11-23 user order: fixed dirs computed by assetsRoot,
    // engine convention {assets}/scripts/entities.xml)
    return findEntitiesXmlFile() || joinWorkspacePath(workspaceRoot, 'scripts', 'entities.xml');
  }

  /**
 * Reclaim the items added by this run (IDE-GEN-006): first restore rewritten files (entities.xml registration entry),
 * then delete the files added by this run in reverse write order; a single-item reclaim failure does not mask the original error.
 * AUD-030: buffer-registry undo comes first — only retract this insert, and only touch the buffer if it still exactly holds
 * that insert (the user has not changed it again), to avoid wrongly deleting others' later edits.
 * AUD-064: the ledger is passed in by the caller (independent per call), never share instance state.
 */
  private async rollbackGeneration(ledger: GenerationRollbackLedger): Promise<void> {
    for (const item of [...ledger.bufferEdits].reverse()) {
      try {
        const doc = vscode.workspace.textDocuments.find(candidate => candidate.uri.fsPath === item.filePath);
        if (!doc) {
          continue;
        }
        const start = doc.positionAt(item.offset);
        const end = doc.positionAt(item.offset + item.text.length);
        if (doc.getText(new vscode.Range(start, end)) !== item.text) {
          continue;
        }
        const edit = new vscode.WorkspaceEdit();
        edit.replace(item.uri, new vscode.Range(start, end), '');
        await vscode.workspace.applyEdit(edit);
      } catch {
        // Reclaim failure does not mask the original error
      }
    }
    for (const item of [...ledger.overwrittenFiles].reverse()) {
      try {
        writeFileAtomic(item.filePath, item.previous);
      } catch {
        // Reclaim failure does not mask the original error
      }
    }
    for (const filePath of [...ledger.createdFiles].reverse()) {
      // Audit 2026-12-27 (out-of-bounds delete): the ledger's paths are absolute and are also
      // read back from workspaceState (undoLastGeneration). A path that does not
      // sit inside one of the open workspace folders is never deleted — the
      // ledger may predate this fix or have been produced by a traversing
      // setting. Zero deletion always wins over a "complete" rollback.
      const confinedTarget = this.confinedDeletionTarget(filePath);
      if (confinedTarget === null) {
        console.warn(`[kbengine] 跳过疑似越界的回滚删除(不在任何工作区内,零删除): ${filePath}`);
        continue;
      }
      try {
        if (fs.existsSync(confinedTarget)) {
          fs.unlinkSync(confinedTarget);
        }
      } catch {
        // Reclaim failure does not mask the original error
      }
    }
  }

  /**
   * Resolve a ledger path to something inside an open workspace folder, or null
   * (audit 2026-12-27). Used before every rollback/undo deletion.
   */
  private confinedDeletionTarget(filePath: string): string | null {
    if (typeof filePath !== 'string' || filePath.trim().length === 0) {
      return null;
    }
    const folders = vscode.workspace.workspaceFolders ?? [];
    for (const folder of folders) {
      const confined = confineAbsolutePath(folder.uri.fsPath, filePath);
      if (confined !== null && confined !== confineAbsolutePath(folder.uri.fsPath, folder.uri.fsPath)) {
        return confined;
      }
    }
    return null;
  }

  /**
 * Precheck all generation targets (IDE-GEN-003): report conflicts item by item (def/python),
 * the caller aborts the whole write before writing any file, leaving no half set
 */
  private collectGenerationConflicts(entity: EntityTypeConfig): string[] {
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
    if (!workspaceFolder) {
      throw new Error('没有打开的工作区');
    }

    const conflicts: string[] = [];
    const defFilePath = joinWorkspacePath(
      this.resolveDefOutputRoot(workspaceFolder.uri.fsPath),
      `${entity.name}.def`
    );
    if (fs.existsSync(defFilePath)) {
      conflicts.push(`def 文件已存在，保留原文件未覆盖: ${defFilePath}`);
    }

    if (this.config.generatePython) {
      // KR-AUD-74: segment paths prechecked segment by segment (any segment conflict aborts the whole thing, no half set)
      for (const part of this.entityScriptParts(entity)) {
        const partFilePath = joinWorkspacePath(
          this.resolvePythonOutputRoot(workspaceFolder.uri.fsPath),
          part,
          `${entity.name}.py`
        );
        if (fs.existsSync(partFilePath)) {
          conflicts.push(`Python 文件已存在，保留原代码未覆盖: ${partFilePath}`);
        }
      }
    }

    return conflicts;
  }

  /**
 * Generate plan preview and confirm (IDE-GEN-004): before confirming, list the def/Python
 * and registration items to add with exact paths; only on "Confirm Generation" does it continue to disk.
 * IDE-PRJ-013: switching the active profile during preview opening voids it — the old preview's paths are no
 * longer trusted, recompute the plan per the reloaded config and require re-confirmation, never write along old preview paths
 */
  private async confirmGenerationPlan(config: EntityTypeConfig): Promise<boolean> {
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
    if (!workspaceFolder) {
      throw new Error('没有打开的工作区');
    }

    for (;;) {
      const epochAtPreview = activeProfileSwitchCount();
      // IDE-GEN-008: shares the same confirm face with the form wizard
      const confirmed = await confirmGenerationPlanItems(
        this.buildGenerationPlanItems(config, workspaceFolder.uri.fsPath)
      );
      if (!confirmed) {
        return false;
      }
      if (activeProfileSwitchCount() === epochAtPreview) {
        return true;
      }
      vscode.window.showInformationMessage('活动 profile 已切换，生成路径已按新 profile 重算，请重新确认');
    }
  }

  /**
 * Plan preview items (IDE-GEN-004/PRJ-013): exact paths of def/Python/registration items,
 * sharing the write source (the same resolveDefOutputRoot/resolvePythonOutputRoot/
 * resolveEntitiesXmlPath)
 */
  private buildGenerationPlanItems(config: EntityTypeConfig, workspaceRoot: string): GenerationPlanItem[] {
    const planItems: GenerationPlanItem[] = [
      {
        label: '新增 .def',
        description: joinWorkspacePath(
          this.resolveDefOutputRoot(workspaceRoot),
          `${config.name}.def`
        )
      }
    ];

    if (this.config.generatePython) {
      // KR-AUD-74: segment paths listed segment by segment (engine scripts/<part>/ layout)
      for (const part of this.entityScriptParts(config)) {
        planItems.push({
          label: `新增 Python (${part} 段)`,
          description: joinWorkspacePath(
            this.resolvePythonOutputRoot(workspaceRoot),
            part,
            `${config.name}.py`
          )
        });
      }
    }

    if (this.config.registerInEntitiesXml) {
      planItems.push({
        label: '注册 entities.xml',
        description: `${this.resolveEntitiesXmlPath(workspaceRoot)}: ${generateEntityRegistration(config).trim()}`
      });
    }

    return planItems;
  }

  /**
 * Generate a .def file
 */
  async generateDefFile(entity: EntityDefinition): Promise<string> {
    return this.generateDefFileWithContent(entity, generateDefContent(entity));
  }

  /**
 * Generate a .def file with explicit content (GEN-DEF-2 new-entity wizard: content provided by
 * entityWizard.buildEntityDefContent, project templates may override).
 * Same conflict precheck/atomic write/dir guarantee as generateDefFile.
 */
  async generateDefFileWithContent(
    entity: { config: { name: string } },
    content: string
  ): Promise<string> {
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
    if (!workspaceFolder) {
      throw new Error('没有打开的工作区');
    }

    const outputRoot = this.resolveDefOutputRoot(workspaceFolder.uri.fsPath);
    const defFilePath = joinWorkspacePath(outputRoot, `${entity.config.name}.def`);

    // IDE-GEN-001: refuse overwrite when a same-name def exists — original bytes preserved as-is,
    // the conflict message carries the target path; both generation entries (wizard/template) go through here first
    if (fs.existsSync(defFilePath)) {
      throw new Error(`def 文件已存在，保留原文件未覆盖: ${defFilePath}`);
    }

    // Ensure the directory exists
    const dir = path.dirname(defFilePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    // Write file (IDE-GEN-005: atomic replace, no partial write on interrupt)
    writeFileAtomic(defFilePath, content);

    return defFilePath;
  }

  /**
 * Generate .def file content
 */
  async generatePythonFile(entity: EntityDefinition, ledger?: GenerationRollbackLedger): Promise<string[]> {
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
    if (!workspaceFolder) {
      throw new Error('没有打开的工作区');
    }

    const pythonOutputRoot = this.resolvePythonOutputRoot(workspaceFolder.uri.fsPath);
    const partPaths = this.entityScriptParts(entity.config).map(part =>
      joinWorkspacePath(pythonOutputRoot, part, `${entity.config.name}.py`)
    );

    // IDE-GEN-002: refuse overwrite when a same-name implementation exists — preserve the user's code,
    // Must not overwrite implementation files as a side effect of def generation; both generation entries enforce this
    for (const partFilePath of partPaths) {
      if (fs.existsSync(partFilePath)) {
        throw new Error(`Python 文件已存在，保留原代码未覆盖: ${partFilePath}`);
      }
    }

    const written: string[] = [];
    // Batch A2: first generation triggers [tool.ruff] config onboarding (shared session, the same
    // "ask once then remember" as the lint/format commands); fire-and-forget, never blocks generation - ruff without
    // config already uses the default 88 columns, same as the onboarded value; the first artifact never waits on a prompt.
    void ensureRuffConfigShared();
    for (const [index, part] of this.entityScriptParts(entity.config).entries()) {
      const partFilePath = partPaths[index];
      // Batch A generator passthrough (2026-11-18 patrol ticket kode-ruff-format-statusbar.md):
      // generated content is multi-lined via ruff format (long FIXED_DICT/ARRAY defaults no longer crammed onto one line).
      // gate not wired (unit-test surface)/ruff missing/any failure -> return as-is, never block generation.
      const content = await formatGeneratedPython(
        generatePythonContent(entity, part),
        partFilePath,
        {
          runFormat: async (source, fileName) => {
            const call = await runRuffFormat(source, fileName);
            return call.status === 'ok' ? call.result : { available: false };
          }
        }
      );

      // Ensure the directory exists
      const dir = path.dirname(partFilePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }

      // Write the file (IDE-GEN-005: atomic replace, no half-written file left on interruption)
      writeFileAtomic(partFilePath, content);
      written.push(partFilePath);
      // KR-AUD-74 segments are ledgered as soon as they hit disk: when a segment fails and throws, segments already written are reclaimed by the transaction rollback
      // (registering only after all segments succeed would miss deleting the written segments, violating IDE-GEN-006 no half-set)
      ledger?.createdFiles.push(partFilePath);
    }

    return written;
  }

  /**
   * Generate one entity script file segment (GEN-DEF-2): scripts/<part>/<Name>.py, class name = entity name;
   * conflict pre-check/atomic write same as generatePythonFile.
   */
  async generateEntityPartFile(
    name: string,
    part: EntityWizardPart,
    content: string
  ): Promise<string> {
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
    if (!workspaceFolder) {
      throw new Error('没有打开的工作区');
    }

    const partFilePath = joinWorkspacePath(
      this.resolvePythonOutputRoot(workspaceFolder.uri.fsPath),
      part,
      `${name}.py`
    );

    // IDE-GEN-002 same guard: refuse to overwrite when an implementation of the same name already exists
    if (fs.existsSync(partFilePath)) {
      throw new Error(`Python 文件已存在，保留原代码未覆盖: ${partFilePath}`);
    }

    const dir = path.dirname(partFilePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    writeFileAtomic(partFilePath, content);
    return partFilePath;
  }

  /**
   * Resolve the types.xml target (same source chain as entities.xml: asset root first).
   */
  private resolveTypesXmlPath(workspaceRoot: string): string {
    const profileAssetsRoot = resolveActiveProfile(this.context.workspaceState)?.assetsRoot;
    if (profileAssetsRoot) {
      return joinWorkspacePath(profileAssetsRoot, 'scripts', 'entity_defs', 'types.xml');
    }
    return joinWorkspacePath(workspaceRoot, 'scripts', 'entity_defs', 'types.xml');
  }

  /**
   * Append FIXED_DICT named types to types.xml (GEN-DEF-2 fixedDict property template).
   * Append only when the type name is absent; open documents go through buffer writes,
   * closed ones through atomic disk writes (same rules as registerInEntitiesXml).
   */
  async appendFixedDictTypeToTypesXml(
    input: NewEntityWizardInput,
    ledger: GenerationRollbackLedger
  ): Promise<void> {
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
    if (!workspaceFolder) {
      throw new Error('没有打开的工作区');
    }

    const typesXmlPath = this.resolveTypesXmlPath(workspaceFolder.uri.fsPath);
    const typeName = fixedDictTypeName(input.name);

    const snapshot = readSharedFileSnapshot(typesXmlPath);
    if (!snapshot) {
      throw new Error(`types.xml 不存在: ${typesXmlPath}`);
    }

    if (snapshot.content.includes(`<${typeName}>`)) {
      // Same-name type already exists: neither append nor rewrite; reference the existing definition (idempotent)
      return;
    }

    const typeDefinition = buildFixedDictTypeDefinition(input);
    const insertIndex = snapshot.content.lastIndexOf('</root>');
    if (insertIndex === -1) {
      throw new Error('types.xml 格式错误：找不到 </root> 标签');
    }

    if (snapshot.source === 'document') {
      const openDoc = vscode.workspace.textDocuments.find(doc => doc.uri.fsPath === typesXmlPath);
      if (!openDoc) {
        throw new Error(`types.xml 缓冲区已关闭: ${typesXmlPath}`);
      }
      const edit = new vscode.WorkspaceEdit();
      edit.insert(openDoc.uri, openDoc.positionAt(insertIndex), `${typeDefinition}\n\n`);
      const applied = await vscode.workspace.applyEdit(edit);
      if (!applied || !openDoc.getText().includes(typeDefinition)) {
        vscode.window.showWarningMessage(`types.xml 缓冲区写入未生效,类型 ${typeName} 未登记`);
        return;
      }
      ledger.bufferEdits.push({
        filePath: typesXmlPath,
        uri: openDoc.uri,
        offset: insertIndex,
        text: `${typeDefinition}\n\n`
      });
      return;
    }

    const nextContent =
      snapshot.content.substring(0, insertIndex) + typeDefinition + '\n\n' + snapshot.content.substring(insertIndex);
    writeFileAtomic(typesXmlPath, nextContent);
    ledger.overwrittenFiles.push({ filePath: typesXmlPath, previous: snapshot.content });
  }

  /**
   * GEN-DEF-1 (user order 2026-11-02): property type -> __init__ is None guard reset value.
   * Generated only for container-reference types: ARRAY (inline or bare <of>) -> '[]'; the FIXED_DICT named
   * type this entity registered in types.xml (entityWizard.fixedDictTypeName:<Entity>State)
   * -> '{}'; everything else (builtin/alias/unknown name) stays null with no guard - with no
   * registry to rely on, do not guess; same convention as the wizard's containerGuardProperties. Known trade-off: at runtime this
   * generator has no types.xml registry (the FIXED_DICT named type is registered for the first time
   * by appendFixedDictTypeToTypesXml in this very transaction), so the <Entity>State test is coupled to a naming
   * convention - a missed guard (a differently named FIXED_DICT) fails safe; a false guard only shows up in the edge
   * case where the user manually registers the same name as a simple alias (recorded honestly in the docs/review audit report).
   */
  private entityScriptParts(config: EntityTypeConfig): EntityWizardPart[] {
    const parts: EntityWizardPart[] = [];
    if (config.hasBase) parts.push('base');
    if (config.hasCell) parts.push('cell');
    if (config.hasClient) parts.push('client');
    return parts;
  }

  /**
   * Generate Python method code
   */
  async registerInEntitiesXml(entity: EntityTypeConfig, ledger: GenerationRollbackLedger): Promise<void> {
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
    if (!workspaceFolder) {
      throw new Error('没有打开的工作区');
    }

    const entitiesXmlPath = this.resolveEntitiesXmlPath(workspaceFolder.uri.fsPath);

    // IDE-GEN-007: when the file is open in the editor, the buffer's current text is the base - other
    // unsaved registration changes from the user flow into this write, not clobbered by stale disk content; closed files fall back to disk
    const snapshot = readSharedFileSnapshot(entitiesXmlPath);
    if (!snapshot) {
      throw new Error(`entities.xml 不存在: ${entitiesXmlPath}`);
    }

    const content = snapshot.content;

    // Check whether already registered
    const entityPattern = new RegExp(`<${entity.name}(?=[\\s>/])`, 'i');
    if (entityPattern.test(content)) {
      vscode.window.showWarningMessage(`实体 ${entity.name} 已经在 entities.xml 中注册`);
      return;
    }

    // Generate the registration code
    const registration = generateEntityRegistration(entity);

    // Insert before </root>
    const insertIndex = content.lastIndexOf('</root>');
    if (insertIndex === -1) {
      throw new Error('entities.xml 格式错误：找不到 </root> 标签');
    }

    // AUD-030: open documents go through buffer writes (same
    // rules as generatorForms.registerSpaceEntity) - reading the buffer through applyEdit is one snapshot (no await between here and applyEdit),
    // duplicate-name check and insertion point both locate against the buffer's current text; only closed files do an atomic disk write.
    if (snapshot.source === 'document') {
      const openDoc = vscode.workspace.textDocuments.find(doc => doc.uri.fsPath === entitiesXmlPath);
      if (!openDoc) {
        throw new Error(`entities.xml 缓冲区已关闭: ${entitiesXmlPath}`);
      }
      const edit = new vscode.WorkspaceEdit();
      edit.insert(openDoc.uri, openDoc.positionAt(insertIndex), `${registration}\n`);
      const applied = await vscode.workspace.applyEdit(edit);
      if (!applied || !openDoc.getText().includes(registration)) {
        vscode.window.showWarningMessage(`entities.xml 缓冲区写入未生效,实体 ${entity.name} 未登记`);
        return;
      }
      ledger.bufferEdits.push({
        filePath: entitiesXmlPath,
        uri: openDoc.uri,
        offset: insertIndex,
        text: `${registration}\n`
      });
      return;
    }

    // Not open: write back to the file (IDE-GEN-005: atomic replace, the old registration stays intact on interruption)
    writeFileAtomic(entitiesXmlPath, content.substring(0, insertIndex) + registration + '\n' + content.substring(insertIndex));
    ledger.overwrittenFiles.push({ filePath: entitiesXmlPath, previous: content });
  }

  /**
   * Generate entity registration code
   */
  async showWizard(): Promise<void> {
    // Step 1: enter the entity name
    const entityName = await vscode.window.showInputBox({
      prompt: '输入实体名称',
      placeHolder: 'MyEntity',
      validateInput: (value) => {
        if (!value || !/^[A-Z][a-zA-Z0-9_]*$/.test(value)) {
          return '实体名称必须以大写字母开头，只能包含字母、数字和下划线';
        }
        return null;
      }
    });

    if (!entityName) {
      return;
    }

    // Step 2: pick the entity type
    const typeOptions = [
      { label: 'Base', description: l10nText('BaseApp entity'), hasBase: true, hasCell: false, hasClient: false },
      { label: 'Cell', description: l10nText('CellApp entity'), hasBase: false, hasCell: true, hasClient: false },
      { label: 'Client', description: l10nText('Client entity'), hasBase: false, hasCell: false, hasClient: true },
      { label: 'Base + Cell', description: l10nText('Includes Base and Cell'), hasBase: true, hasCell: true, hasClient: false },
      { label: 'Base + Client', description: l10nText('Includes Base and Client'), hasBase: true, hasCell: false, hasClient: true },
      { label: 'Cell + Client', description: l10nText('Includes Cell and Client'), hasBase: false, hasCell: true, hasClient: true },
      { label: 'Base + Cell + Client', description: l10nText('Complete entity'), hasBase: true, hasCell: true, hasClient: true }
    ];

    const selectedType = await vscode.window.showQuickPick(typeOptions, {
      placeHolder: l10nText('Select entity type')
    });

    if (!selectedType) {
      return;
    }

    // Step 3: pick the parent entity (optional)
    const parentEntity = await vscode.window.showQuickPick(
      this.getExistingEntities(),
      {
        placeHolder: l10nText('Select parent entity (optional)'),
        canPickMany: false
      }
    );

    // Step 4: choose whether to generate properties
    const addProperties = await vscode.window.showQuickPick(
      [
        { label: l10nText('Yes'), value: true, description: l10nText('Add sample properties') },
        { label: l10nText('No'), value: false, description: l10nText('No properties') }
      ],
      { placeHolder: l10nText('Add sample properties?') }
    );

    // Build the entity definition
    const entity: EntityDefinition = {
      config: {
        name: entityName,
        hasBase: selectedType.hasBase,
        hasCell: selectedType.hasCell,
        hasClient: selectedType.hasClient,
        parent: parentEntity?.label,
        description: `自动生成的 ${entityName} 实体`
      }
    };

    if (addProperties?.value) {
      const sampleFlags = selectedType.hasBase
        ? 'BASE'
        : selectedType.hasCell
          ? 'CELL_PRIVATE'
          : 'OTHER_CLIENTS';

      const sampleProperties: PropertyDefinition[] = [
        {
          // Do not use 'id': engine-restricted name (ENTITY_LIMITED_PROPERTYS); declaring it makes the entity
          // fail to load; the entity id is provided automatically by the engine
          name: 'entityID',
          type: 'UINT64',
          flags: sampleFlags,
          default: '0',
          persistent: selectedType.hasBase,
          identifier: selectedType.hasBase
        },
        {
          name: 'name',
          type: 'STRING',
          flags: sampleFlags,
          default: '""',
          dbLength: selectedType.hasBase ? 50 : undefined,
          persistent: selectedType.hasBase
        }
      ];

      const sampleMethod: MethodDefinition = {
        name: 'getName',
        exposed: false,
        returnType: 'STRING'
      };

      if (selectedType.hasBase) {
        entity.baseProperties = sampleProperties;
        entity.baseMethods = [sampleMethod];
      } else if (selectedType.hasCell) {
        entity.cellProperties = sampleProperties;
        entity.cellMethods = [sampleMethod];
      // Unreachable (batch 67 finding): the step 2 type options are 7 fixed literals, each one having
      // at least one of hasBase/hasCell/hasClient true; when the chained tests can reach this arm the first two fields
      // are necessarily false, and the option table guarantees hasClient is true => the false arm (not assigning
      // clientProperties) has no trigger path. The branch entry (with the already-covered true arm) moves out of the denominator along with the interval;
      // the true arm's behavior is pinned by the existing Client-only wizard cases; the block body stays
      // in the denominator.
      /* istanbul ignore start */
      } else if (selectedType.hasClient) {
      /* istanbul ignore stop */
        entity.clientProperties = sampleProperties;
      }
    }

    // Independent transaction per call (AUD-064): the ledger is local to this call, overlapping wizards do not clobber each other.
    const ledger = createGenerationRollbackLedger();
    let defFile = '';

    // Generate the files
    try {
      // IDE-GEN-003: pre-check all targets before disk writes; any conflict aborts the whole thing, no half-set written
      const conflicts = this.collectGenerationConflicts(entity.config);
      if (conflicts.length > 0) {
        for (const conflict of conflicts) {
          vscode.window.showErrorMessage(conflict);
        }
        return;
      }

      // IDE-GEN-004: before confirming, list the def/Python files and registrations to be added with exact paths
      if (!(await this.confirmGenerationPlan(entity.config))) {
        return;
      }

      defFile = await this.generateDefFile(entity);
      ledger.createdFiles.push(defFile);
      vscode.window.showInformationMessage(`✅ 已生成 .def 文件: ${defFile}`);

      if (this.config.generatePython) {
        // Per-segment ledgering, see generatePythonFile (segments written before the failed one are reclaimed with the transaction)
        const pythonFiles = await this.generatePythonFile(entity, ledger);
        vscode.window.showInformationMessage(`✅ 已生成 Python 文件: ${pythonFiles.join(', ')}`);
      }

      if (this.config.registerInEntitiesXml) {
        // IDE-GEN-006/AUD-030: pre-rollback values are ledgered by registerInEntitiesXml according to the actual write
        // surface (buffer inserts go into bufferEdits, disk-write overwrites into overwrittenFiles), avoiding
        // mistaking an open document's buffer content for the on-disk previous value
        await this.registerInEntitiesXml(entity.config, ledger);
        vscode.window.showInformationMessage(`✅ 已在 entities.xml 中注册 ${entityName}`);
      }

    } catch (error) {
      // IDE-GEN-006: reclaim the files and registrations added this run, no half-set left behind
      await this.rollbackGeneration(ledger);
      vscode.window.showErrorMessage(`生成失败: ${error}`);
      return;
    }

    // Commit boundary (AUD-064): def/python disk writes and the entities.xml registration are all complete, the transaction
    // is committed; "open generated files" after this point is UI follow-up on a committed transaction, failure only reports the open
    // failure and never rolls back - the old implementation kept the open step inside the rollback try, and an open failure deleted already
    // successful artifacts and, on overlapping calls, wrongly deleted the other call's files (R3-F08).
    // RUST-179: a committed transaction registers the undo ledger for kbengine.generator.undoLast
    this.persistGenerationLedger(ledger);
    const openFile = await vscode.window.showInformationMessage(
      '是否打开生成的文件？',
      '是',
      '否'
    );

    if (openFile === '是') {
      try {
        const document = await vscode.workspace.openTextDocument(vscode.Uri.file(defFile));
        await vscode.window.showTextDocument(document);
      } catch (error) {
        vscode.window.showErrorMessage(`打开生成文件失败: ${error}`);
      }
    }
  }

  /**
   * New entity wizard (GEN-DEF-2): 3 steps (name -> property template -> entity shape) produce an
   * entity the engine can load directly - def plus per-part py (base/cell/client stubs) +
   * FIXED_DICT types.xml registration + entities.xml entry; conflict pre-check/plan confirm/failure
   * rollback follow the old wizard's discipline. Project templates (.kode/templates/) take precedence over the builtin skeleton.
   */
  async runNewEntityWizard(folderUri?: string): Promise<void> {
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
    if (!workspaceFolder) {
      vscode.window.showErrorMessage('没有打开的工作区');
      return;
    }
    const workspaceRoot = workspaceFolder.uri.fsPath;

    // Context-menu entry: only runs when confined to the entity_defs directory (or inside it); otherwise prompt and abort;
    // the command palette entry has no uri and goes straight by the resolved root
    if (folderUri) {
      const defRoot = this.resolveDefOutputRoot(workspaceRoot);
      const rel = path.relative(defRoot, folderUri);
      const insideDefRoot = rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
      if (!insideDefRoot) {
        vscode.window.showInformationMessage('请在 entity_defs 目录上使用「New KBEngine Entity」');
        return;
      }
    }

    // Step 1: entity name
    const name = await vscode.window.showInputBox({
      prompt: '输入实体名称',
      placeHolder: 'MyEntity',
      validateInput: (value) => {
        if (!value || !/^[A-Z][a-zA-Z0-9_]*$/.test(value)) {
          return '实体名称必须以大写字母开头，只能包含字母、数字和下划线';
        }
        return null;
      }
    });
    if (!name) {
      return;
    }

    // Step 2: property template
    const templateChoices = [
      {
        label: l10nText('Simple type properties'),
        description: l10nText('UINT32 sample, no guard'),
        value: 'simple' as const
      },
      {
        label: l10nText('FixedArray properties'),
        description: l10nText('ARRAY<UINT32> sample, generated py gets an is None guard'),
        value: 'fixedArray' as const
      },
      {
        label: l10nText('FixedDict properties'),
        description: l10nText('FIXED_DICT named type, auto-registered in types.xml'),
        value: 'fixedDict' as const
      }
    ];
    const templatePick = await vscode.window.showQuickPick(templateChoices, {
      placeHolder: l10nText('Select property template')
    });
    if (!templatePick) {
      return;
    }

    // Step 3: entity shape (including Client also generates the client stub)
    const formChoices = [
      { label: 'Base', description: l10nText('BaseApp entity'), hasBase: true, hasCell: false, hasClient: false },
      { label: 'Cell', description: l10nText('CellApp entity'), hasBase: false, hasCell: true, hasClient: false },
      { label: 'Client', description: l10nText('Client entity'), hasBase: false, hasCell: false, hasClient: true },
      { label: 'Base + Cell', description: l10nText('Includes Base and Cell'), hasBase: true, hasCell: true, hasClient: false },
      { label: 'Base + Client', description: l10nText('Includes Base and Client'), hasBase: true, hasCell: false, hasClient: true },
      { label: 'Cell + Client', description: l10nText('Includes Cell and Client'), hasBase: false, hasCell: true, hasClient: true },
      { label: 'Base + Cell + Client', description: l10nText('Complete entity (generates client stub)'), hasBase: true, hasCell: true, hasClient: true }
    ];
    const formPick = await vscode.window.showQuickPick(formChoices, {
      placeHolder: l10nText('Select entity form (generates the client stub when Client is included)')
    });
    if (!formPick) {
      return;
    }

    const input: NewEntityWizardInput = {
      name,
      hasBase: formPick.hasBase,
      hasCell: formPick.hasCell,
      hasClient: formPick.hasClient,
      generateClientStub: true,
      propertyTemplate: templatePick.value,
      description: `自动生成的 ${name} 实体`
    };

    // Independent transaction per call (same convention as AUD-064)
    const ledger = createGenerationRollbackLedger();
    let defFile = '';

    try {
      // Same convention as IDE-GEN-003: pre-check all targets before disk writes, any conflict aborts everything
      const conflicts = this.collectNewEntityConflicts(input, workspaceRoot);
      if (conflicts.length > 0) {
        for (const conflict of conflicts) {
          vscode.window.showErrorMessage(conflict);
        }
        return;
      }

      // Same convention as IDE-GEN-004: list every target before confirming
      if (!(await this.confirmNewEntityPlan(input, workspaceRoot))) {
        return;
      }

      // Project template overrides (.kode/templates/) take precedence over builtin
      const overrides = resolveEntityWizardTemplateOverrides(workspaceRoot, p =>
        fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null
      );

      defFile = await this.generateDefFileWithContent(
        { config: { name: input.name } },
        buildEntityDefContent(input, overrides)
      );
      ledger.createdFiles.push(defFile);

      for (const part of entityWizardPartsToGenerate(input)) {
        const partFile = await this.generateEntityPartFile(
          input.name,
          part,
          buildEntityPartContent(input, part, overrides)
        );
        ledger.createdFiles.push(partFile);
      }

      if (input.propertyTemplate === 'fixedDict') {
        await this.appendFixedDictTypeToTypesXml(input, ledger);
      }

      if (this.config.registerInEntitiesXml) {
        await this.registerInEntitiesXml(input, ledger);
      }

      vscode.window.showInformationMessage(`✅ 已生成实体 ${name}: ${defFile}`);
    } catch (error) {
      await this.rollbackGeneration(ledger);
      vscode.window.showErrorMessage(`生成失败: ${error}`);
      return;
    }

    // Commit boundary (same convention as AUD-064): what follows is UI follow-up on a committed transaction; failures do not roll back
    // RUST-179: a committed transaction registers the undo ledger for kbengine.generator.undoLast
    this.persistGenerationLedger(ledger);
    // (4) def registry sync: new files enter the index automatically via the fs watcher; here we proactively refresh
    // the entity tree so the new entity is visible immediately (silently skipped when the command is unregistered; does not affect the generation result)
    try {
      await vscode.commands.executeCommand('kbengine.refreshExplorer');
    } catch {
      // A missing refresh surface does not count as a generation failure
    }

    const openFile = await vscode.window.showInformationMessage('是否打开生成的 def 文件？', '是', '否');
    if (openFile === '是') {
      try {
        const document = await vscode.workspace.openTextDocument(vscode.Uri.file(defFile));
        await vscode.window.showTextDocument(document);
      } catch (error) {
        vscode.window.showErrorMessage(`打开生成文件失败: ${error}`);
      }
    }
  }

  /**
   * Conflict pre-check for the new entity wizard: def/per-part py/types.xml (registration surface existence).
   */
  private collectNewEntityConflicts(input: NewEntityWizardInput, workspaceRoot: string): string[] {
    const conflicts: string[] = [];

    const defPath = joinWorkspacePath(this.resolveDefOutputRoot(workspaceRoot), `${input.name}.def`);
    if (fs.existsSync(defPath)) {
      conflicts.push(`def 文件已存在: ${defPath}`);
    }

    for (const part of entityWizardPartsToGenerate(input)) {
      const partPath = joinWorkspacePath(
        this.resolvePythonOutputRoot(workspaceRoot),
        part,
        `${input.name}.py`
      );
      if (fs.existsSync(partPath)) {
        conflicts.push(`${part} 段脚本已存在: ${partPath}`);
      }
    }

    if (input.propertyTemplate === 'fixedDict') {
      const typesXmlPath = this.resolveTypesXmlPath(workspaceRoot);
      if (!fs.existsSync(typesXmlPath)) {
        conflicts.push(`types.xml 不存在(FIXED_DICT 模板需登记命名类型): ${typesXmlPath}`);
      }
    }

    return conflicts;
  }

  /**
   * Plan confirmation checklist for the new entity wizard (same convention as IDE-GEN-004, lists every target).
   */
  private async confirmNewEntityPlan(input: NewEntityWizardInput, workspaceRoot: string): Promise<boolean> {
    const items: GenerationPlanItem[] = [
      {
        label: '新增 .def',
        description: joinWorkspacePath(this.resolveDefOutputRoot(workspaceRoot), `${input.name}.def`)
      }
    ];

    for (const part of entityWizardPartsToGenerate(input)) {
      items.push({
        label: `新增 ${part} 段脚本`,
        description: joinWorkspacePath(
          this.resolvePythonOutputRoot(workspaceRoot),
          part,
          `${input.name}.py`
        )
      });
    }

    if (input.propertyTemplate === 'fixedDict') {
      items.push({
        label: '登记 FIXED_DICT 类型',
        description: `${this.resolveTypesXmlPath(workspaceRoot)}: <${fixedDictTypeName(input.name)}>`
      });
    }

    if (this.config.registerInEntitiesXml) {
      items.push({
        label: '注册 entities.xml',
        description: `${this.resolveEntitiesXmlPath(workspaceRoot)}: ${buildNewEntityRegistration(input).trim()}`
      });
    }

    return confirmGenerationPlanItems(items);
  }

  /**
   * Get the list of existing entities
   */
  private async getExistingEntities(): Promise<Array<{ label: string; description: string }>> {
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
    if (!workspaceFolder) {
      return [];
    }

    const defFiles = await findFilesAcrossRoots('**/*.def', null);
    const entities: Array<{ label: string; description: string }> = [];

    for (const defFile of defFiles) {
      const name = path.basename(defFile.fsPath, '.def');
      entities.push({
        label: name,
        description: defFile.fsPath
      });
    }

    return entities;
  }

  /**
   * Show the template list
   */
  async showTemplates(): Promise<void> {
    const templates = [
      {
        label: l10nText('Account entity'),
        description: l10nText('Player account entity: login authentication, character selection, etc.'),
        value: 'account'
      },
      {
        label: l10nText('Character entity'),
        description: l10nText('Game character entity: position, attributes, skills, etc.'),
        value: 'avatar'
      },
      {
        label: l10nText('NPC entity'),
        description: l10nText('Non-player character entity'),
        value: 'npc'
      },
      {
        label: l10nText('Item entity'),
        description: l10nText('Game item/prop entity'),
        value: 'item'
      },
      {
        label: l10nText('Monster entity'),
        description: l10nText('Game monster entity: health, movement and attacks'),
        value: 'monster'
      },
      {
        label: l10nText('Scene entity'),
        description: l10nText('Scene/space entity with enter/leave scene callbacks'),
        value: 'space'
      },
      {
        label: l10nText('Guild entity'),
        description: l10nText('Player guild entity: announcements and member management'),
        value: 'guild'
      },
      {
        label: l10nText('Team entity'),
        description: l10nText('Player team entity: member list and leader'),
        value: 'team'
      },
      {
        label: l10nText('Mail entity'),
        description: l10nText('Game mail entity: send, receive and read state'),
        value: 'mail'
      },
      {
        label: l10nText('Empty entity'),
        description: l10nText('Blank entity template'),
        value: 'empty'
      }
    ];

    const selected = await vscode.window.showQuickPick(templates, {
      placeHolder: l10nText('Select entity template')
    });

    if (!selected) {
      return;
    }

    const entity = this.getTemplateEntity(selected.value);
    await this.generateFromTemplate(entity);
  }

  /**
   * Get the template entity
   */
  private getTemplateEntity(templateType: string): EntityDefinition {
    switch (templateType) {
      case 'account':
        return getAccountTemplate();
      case 'avatar':
        return getAvatarTemplate();
      case 'npc':
        return getNpcTemplate();
      case 'item':
        return getItemTemplate();
      case 'monster':
        return getMonsterTemplate();
      case 'space':
        return getSpaceTemplate();
      case 'guild':
        return getGuildTemplate();
      case 'team':
        return getTeamTemplate();
      case 'mail':
        return getMailTemplate();
      case 'empty':
      default:
        return getEmptyTemplate();
    }
  }

  /**
   * Generate from a template
   */
  private async generateFromTemplate(entity: EntityDefinition): Promise<void> {
    // Step 1: enter the entity name
    // Audit 2026-12-27 (out-of-bounds write, P1): this prompt used to have NO validator —
    // the wizard (line 757) and the defs-dir command (line 968) both enforce
    // `^[A-Z][a-zA-Z0-9_]*$`, but here the raw text went straight into
    // `${name}.def` / `${name}.py`, so `../../evil` wrote outside the output
    // root. Same validator as the other two entry points, plus a post-check on
    // the joined path below.
    const entityName = await vscode.window.showInputBox({
      prompt: '输入实体名称',
      placeHolder: entity.config.name,
      value: entity.config.name,
      validateInput: (value) => {
        if (!value || !/^[A-Z][a-zA-Z0-9_]*$/.test(value)) {
          return '实体名称必须以大写字母开头，只能包含字母、数字和下划线';
        }
        return null;
      }
    });

    if (!entityName) {
      return;
    }
    // Belt and braces: the input box validator is UI-only (a programmatic or
    // injected value can still arrive here), so the name is re-checked before
    // it ever becomes a file name.
    if (!isSafeNameSegment(entityName) || !/^[A-Z][a-zA-Z0-9_]*$/.test(entityName)) {
      vscode.window.showErrorMessage(`实体名称不合法，已拒绝生成: ${entityName}`);
      return;
    }

    entity.config.name = entityName;

    // Independent transaction per call (AUD-064): the ledger is local to this call, overlapping template calls do not clobber each other.
    const ledger = createGenerationRollbackLedger();

    // Generate the files
    try {
      // IDE-GEN-003: pre-check all targets before disk writes; any conflict aborts the whole thing, no half-set written
      const conflicts = this.collectGenerationConflicts(entity.config);
      if (conflicts.length > 0) {
        for (const conflict of conflicts) {
          vscode.window.showErrorMessage(conflict);
        }
        return;
      }

      // IDE-GEN-004: before confirming, list the def/Python files and registrations to be added with exact paths
      if (!(await this.confirmGenerationPlan(entity.config))) {
        return;
      }

      const defFile = await this.generateDefFile(entity);
      ledger.createdFiles.push(defFile);
      vscode.window.showInformationMessage(`✅ 已生成 .def 文件: ${defFile}`);

      if (this.config.generatePython) {
        // Per-segment ledgering, see generatePythonFile (segments written before the failed one are reclaimed with the transaction)
        const pythonFiles = await this.generatePythonFile(entity, ledger);
        vscode.window.showInformationMessage(`✅ 已生成 Python 文件: ${pythonFiles.join(', ')}`);
      }

      if (this.config.registerInEntitiesXml) {
        // IDE-GEN-006/AUD-030: pre-rollback values are ledgered by registerInEntitiesXml according to the actual write
        // surface (buffer inserts go into bufferEdits, disk-write overwrites into overwrittenFiles), avoiding
        // mistaking an open document's buffer content for the on-disk previous value
        await this.registerInEntitiesXml(entity.config, ledger);
        vscode.window.showInformationMessage(`✅ 已在 entities.xml 中注册 ${entityName}`);
      }

      // Commit boundary (RUST-179): all template artifacts are on disk; register the undo ledger (catch has no return,
      // so registration must stay inside the try - placing it after catch would treat the post-rollback empty ledger as success)
      this.persistGenerationLedger(ledger);
    } catch (error) {
      // IDE-GEN-006: reclaim the files and registrations added this run, no half-set left behind
      await this.rollbackGeneration(ledger);
      vscode.window.showErrorMessage(`生成失败: ${error}`);
    }
  }

  /**
   * Get the empty entity template
   */
  dispose(): void {
    // Clean up resources
    this.profileSwitchSubscription.dispose();
  }

  /**
   * Wizard target path creation (RUST-179): the shared source path used by the three creation
   * commands (RPC/component/type alias) and the plan preview - preview path = write path,
   * same resolution chain as the existing generation surfaces (config/profile aware, not the discovery chain).
   */
  resolveCreationTargetPaths(): { workspaceRoot: string; defRoot: string; pythonRoot: string; typesXmlPath: string } {
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
    if (!workspaceFolder) {
      throw new Error('没有打开的工作区');
    }
    return {
      workspaceRoot: workspaceFolder.uri.fsPath,
      defRoot: this.resolveDefOutputRoot(workspaceFolder.uri.fsPath),
      pythonRoot: this.resolvePythonOutputRoot(workspaceFolder.uri.fsPath),
      typesXmlPath: this.resolveTypesXmlPath(workspaceFolder.uri.fsPath)
    };
  }

  /**
   * Committed transaction ledger registration (AUD-064): the success boundary serializes the rollback ledger into
   * workspaceState for kbengine.generator.undoLast user-driven undo; failure paths
   * already rolled back in place and cleared, not registered here. bufferEdits uris are rebuilt by
   * fsPath, aligning with the textDocuments fsPaths at rollback time.
   */
  persistGenerationLedger(ledger: GenerationRollbackLedger): void {
    const hasEntries =
      ledger.createdFiles.length > 0 ||
      ledger.overwrittenFiles.length > 0 ||
      ledger.bufferEdits.length > 0;
    if (!hasEntries) {
      return;
    }
    // Host gave no workspaceState (embedding/smoke-test stand-in, same convention as quickActionManager's first-install scan
    // convention): nowhere to register, give up honestly - do not ledger a stand-in host as a successful transaction
    if (!this.context.workspaceState) {
      return;
    }
    const serialized: SerializedGenerationLedger = {
      createdFiles: [...ledger.createdFiles],
      overwrittenFiles: ledger.overwrittenFiles.map(item => ({ filePath: item.filePath, previous: item.previous })),
      bufferEdits: ledger.bufferEdits.map(item => ({
        filePath: item.filePath,
        offset: item.offset,
        text: item.text
      }))
    };
    void this.context.workspaceState.update(LAST_GENERATION_LEDGER_KEY, JSON.stringify(serialized));
  }

  /**
   * Roll back a given ledger (RUST-179): the reclamation channel when the command layer's apply fails midway -
   * rollbackGeneration is the only transaction reclamation implementation; the command layer must not carry a second deletion logic of its own.
   */
  async rollbackLedger(ledger: GenerationRollbackLedger): Promise<void> {
    await this.rollbackGeneration(ledger);
  }

  /**
   * Undo the most recent generation (RUST-179): read the workspaceState ledger back and reuse
   * rollbackGeneration (buffer inserts are withdrawn under the "exactly contains that insert" guard, overwritten files
   * get their previous value back, new files are deleted in reverse order); the ledger is cleared after undo - one-shot, no repeat undo.
   * With no ledger (nothing generated / already undone) return false honestly, no fake success.
   */
  async undoLastGeneration(): Promise<boolean> {
    if (!this.context.workspaceState) {
      return false;
    }
    const raw = this.context.workspaceState.get<string>(LAST_GENERATION_LEDGER_KEY);
    if (!raw) {
      return false;
    }
    let serialized: SerializedGenerationLedger;
    try {
      serialized = JSON.parse(raw) as SerializedGenerationLedger;
    } catch {
      // Corrupt ledger: clear it; do not treat bad data as a rollbackable fact
      void this.context.workspaceState.update(LAST_GENERATION_LEDGER_KEY, undefined);
      return false;
    }
    const ledger = createGenerationRollbackLedger();
    ledger.createdFiles.push(...serialized.createdFiles);
    ledger.overwrittenFiles.push(...serialized.overwrittenFiles);
    for (const item of serialized.bufferEdits) {
      ledger.bufferEdits.push({ filePath: item.filePath, uri: vscode.Uri.file(item.filePath), offset: item.offset, text: item.text });
    }
    await this.rollbackGeneration(ledger);
    void this.context.workspaceState.update(LAST_GENERATION_LEDGER_KEY, undefined);
    return true;
  }
}
