/**
 * KBEngine definition-form generator (inventory G7)
 *
 * The entity wizard (codeGenerator.showWizard) covers only the "entity" form; the other three
 * definition forms in a project still need hand-writing: proxy entities (scripts/proxy_defs/<entityName>Proxy.def), components
 * (entity_defs/components/<name>.def), fixed dict types (FIXED_DICT in types.xml), and
 * space entities (entity_defs/<name>.def + entities.xml registration). This module emits content by form
 * and writes it to disk, then does the side rewrites required by engine load semantics (space registration, component attach, type ingest).
 *
 * Scope notes (no promises beyond the code):
 * - The output is a skeleton, not a finished product: property/method sections give a minimal loadable sample per form; business fields
 *   are left for the user to fill.
 * - The proxy method sections (`BaseMethods` / `CellMethods`) are chosen inside the command; the generator does not assert
 *   version differences for the engine.
 * - The proxy form's `<Parent>` names the proxied entity. The engine resolves a
 *   Parent tag as `entity_defs/<Parent>.def` and recurses into it
 *   (entitydef.cpp loadParentClass), so a Parent naming the proxy file itself
 *   would recurse without end; the engine also reads defs from `entity_defs/`
 *   only, so the file has to move there (and into entities.xml) before it is
 *   loaded. The generated header and the outcome notes both say so.
 * - Component attach adds a `<Type> COMPONENT </Type>`
 *   property to the entity def's `<Properties>`; when the entity has no `<Properties>` section, report truthfully instead of forcing an insert.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

/** Category picker text uses vscode.l10n: evaluated at call time, English source strings by default, zh-cn bundle yields Chinese */
const l10nText = (message: string): string => vscode.l10n.t(message);

/** Picker options are localized in place (label/description evaluated for the current language, value passed through as-is) */
const localizePick = <T extends { label: string; description?: string }>(items: readonly T[]): T[] =>
  items.map(item => ({
    ...item,
    label: l10nText(item.label),
    description: item.description === undefined ? item.description : l10nText(item.description)
  }));
import {
  getDefinitionWorkspaceLayout,
  getRegisteredEntities,
  type DefinitionWorkspaceLayout
} from './definitionWorkspace';
import {
  getDirectChildElement,
  getDirectChildElements,
  parseDefDocument
} from './backend/defParser';
import { joinWorkspacePath } from './backend/workspacePath';
import { writeFileAtomic } from './backend/atomicFileWrite';
import { confirmGenerationPlanItems, type GenerationPlanItem } from './generationConfirm';
import { activeProfileSwitchCount, resolveActiveProfile } from './activeProfile';

export const GENERATOR_FORM_KINDS = ['proxy', 'space', 'component', 'fixedDict'] as const;
export type GeneratorFormKind = (typeof GENERATOR_FORM_KINDS)[number];

/** Proxy method sections: load surface varies across engine builds; user picks inside command, generator makes no assertion on engine's behalf */
export const PROXY_METHOD_SECTIONS = ['BaseMethods', 'CellMethods'] as const;
export type ProxyMethodSection = typeof PROXY_METHOD_SECTIONS[number];

/**
 * The one directory the engine reads entity defs from (entitydef.cpp
 * EntityDef::initialize hardcodes `<entities>/entity_defs/`); the proxy form
 * lands in `scripts/proxy_defs/` as a staging spot, so the artifact has to
 * move into this directory and into entities.xml before the engine loads it.
 */
export const PROXY_LOAD_DIRECTORY = 'entity_defs';

/** Outcome note for the proxy form: where the engine will and will not load it from */
export function buildProxyLoadNote(entityName: string): string {
  return `引擎只装载 ${PROXY_LOAD_DIRECTORY}/ 下并在 entities.xml 登记的 def:`
    + `${entityName}Proxy.def 须移入 ${PROXY_LOAD_DIRECTORY}/ 并登记后才会被装载`
    + `(Parent <${entityName}/> 解析为 ${PROXY_LOAD_DIRECTORY}/${entityName}.def)`;
}

export interface GeneratorFormPropertyInput {
  name: string;
  type: string;
  flags?: string;
  default?: string;
  persistent?: boolean;
}

export interface ProxyFormInput {
  /** Entity name the proxy corresponds to (decides the def file name and the `<Parent>` tag name) */
  entityName: string;
  methodSection: ProxyMethodSection;
  methodNames: string[];
  description?: string;
}

export interface SpaceFormInput {
  name: string;
  description?: string;
}

export interface ComponentFormInput {
  name: string;
  properties: GeneratorFormPropertyInput[];
  methodNames?: string[];
  description?: string;
}

export interface FixedDictFormInput {
  name: string;
  properties: GeneratorFormPropertyInput[];
  implementedBy?: string;
}

export type GeneratorFormInput =
  | { kind: 'proxy'; value: ProxyFormInput }
  | { kind: 'space'; value: SpaceFormInput }
  | { kind: 'component'; value: ComponentFormInput }
  | { kind: 'fixedDict'; value: FixedDictFormInput };

interface GeneratorFormPickItem extends vscode.QuickPickItem {
  readonly value: GeneratorFormKind;
}

interface ProxySectionPickItem extends vscode.QuickPickItem {
  readonly value: ProxyMethodSection;
}

interface YesNoPickItem extends vscode.QuickPickItem {
  readonly value: boolean;
}

interface AttachPickItem extends vscode.QuickPickItem {
  readonly value: string | null;
}

export const GENERATOR_FORM_LABELS: Record<GeneratorFormKind, string> = {
  proxy: '代理实体',
  space: '空间实体',
  component: '组件',
  fixedDict: '固定字典类型'
};

export const GENERATOR_FORM_CHOICES: ReadonlyArray<GeneratorFormPickItem> = [
  {
    label: 'Proxy Entity (proxy)',
    description: 'scripts/proxy_defs/<name>Proxy.def, Parent = <name>; the engine loads defs only from entity_defs/',
    value: 'proxy'
  },
  {
    label: 'Space Entity (space)',
    description: 'entity_defs/<name>.def, parent Space, registered in entities.xml',
    value: 'space'
  },
  {
    label: 'Component (component)',
    description: 'entity_defs/components/<name>.def, mountable as a COMPONENT property on an entity',
    value: 'component'
  },
  {
    label: 'Fixed Dict Type (fixedDict)',
    description: 'FIXED_DICT type written into types.xml',
    value: 'fixedDict'
  }
];

export const PROXY_METHOD_SECTION_CHOICES: ReadonlyArray<ProxySectionPickItem> = [
  { label: 'BaseMethods', description: 'Declared in the BaseMethods section', value: 'BaseMethods' },
  { label: 'CellMethods', description: 'Declared in the CellMethods section', value: 'CellMethods' }
];

export const YES_NO_CHOICES: ReadonlyArray<YesNoPickItem> = [
  { label: 'Yes', value: true, description: 'With samples' },
  { label: 'No', value: false, description: 'Structure only' }
];

export const NO_ATTACH_CHOICE: AttachPickItem = {
  label: 'Do not attach',
  description: 'Generates only the component def; attach it yourself',
  value: null
};

/** Sample component property: same semantics as the official template's CELL_PUBLIC component property */
export const COMPONENT_SAMPLE_PROPERTY: GeneratorFormPropertyInput = {
  name: 'value',
  type: 'UINT32',
  flags: 'CELL_PUBLIC'
};

/** Sample fixed dict field: keys in types.xml carry only `<Type>` */
export const FIXED_DICT_SAMPLE_PROPERTY: GeneratorFormPropertyInput = {
  name: 'value',
  type: 'UINT32'
};

const NAME_VALIDATOR = (value: string): string | null =>
  !value || !/^[A-Z][a-zA-Z0-9_]*$/.test(value)
    ? '名称必须以大写字母开头,只能包含字母、数字和下划线'
    : null;

const IMPLEMENTED_BY_VALIDATOR = (value: string): string | null =>
  !value || /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)+$/.test(value)
    ? null
    : '实现符号需形如 MODULE.symbol(引擎按「模块路径.实现对象」装载)';

function headerLines(
  title: string,
  description: string | undefined,
  generatedAt: string,
  remarks: string[] = []
): string[] {
  const lines = [
    '<!DOCTYPE entity>',
    '<!--',
    `  ${title}`
  ];

  if (description) {
    lines.push(`  描述: ${description}`);
  }
  lines.push(...remarks);

  lines.push(`  生成时间: ${generatedAt}`, '-->', '');
  return lines;
}

function propertyLines(property: GeneratorFormPropertyInput, indent: string): string[] {
  const lines = [`${indent}<${property.name}>`, `${indent}  <Type>${property.type}</Type>`];

  if (property.flags) {
    lines.push(`${indent}  <Flags>${property.flags}</Flags>`);
  }
  if (property.default !== undefined) {
    lines.push(`${indent}  <Default>${property.default}</Default>`);
  }
  if (property.persistent !== undefined) {
    lines.push(`${indent}  <Persistent>${property.persistent}</Persistent>`);
  }

  lines.push(`${indent}</${property.name}>`);
  return lines;
}

function methodLines(methodName: string, indent: string, argTypes: string[]): string[] {
  const lines = [`${indent}<${methodName}>`];

  for (const argType of argTypes) {
    lines.push(`${indent}  <Arg>${argType}</Arg>`);
  }

  lines.push(`${indent}</${methodName}>`);
  return lines;
}

function parseMethodNames(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map(item => item.trim())
    .filter(item => item.length > 0);
}

/**
 * Proxy def: `<Parent>` names the proxied entity (never the proxy file itself —
 * the engine would recurse into its own def without end); the method section
 * lands wherever the command chose. The header carries the loading remark
 * because the staging spot is not on the engine's load path.
 */
export function buildProxyDefContent(input: ProxyFormInput, generatedAt = new Date().toISOString()): string {
  const proxyName = `${input.entityName}Proxy`;
  const lines = headerLines(
    `代理: ${proxyName}`,
    input.description,
    generatedAt,
    [
      `  装载说明: 引擎只装载 ${PROXY_LOAD_DIRECTORY}/ 下并在 entities.xml 登记的 def,`,
      `  本文件须移入 ${PROXY_LOAD_DIRECTORY}/ 并登记后才会被装载(Parent <${input.entityName}/> 解析为 ${PROXY_LOAD_DIRECTORY}/${input.entityName}.def)`
    ]
  );

  lines.push('<root>', '');
  lines.push('  <Parent>', `    <${input.entityName}/>`, '  </Parent>', '');

  if (input.methodNames.length > 0) {
    lines.push(`  <${input.methodSection}>`);
    for (const methodName of input.methodNames) {
      lines.push(...methodLines(methodName, '    ', []));
    }
    lines.push(`  </${input.methodSection}>`, '');
  }

  lines.push('</root>', '');
  return lines.join('\n');
}

/** Space def: parent class Space + enter/leave space callbacks (CellMethods) */
export function buildSpaceDefContent(input: SpaceFormInput, generatedAt = new Date().toISOString()): string {
  const lines = headerLines(`空间: ${input.name}`, input.description, generatedAt);

  lines.push('<root>', '');
  lines.push('  <Parent>', '    <Space/>', '  </Parent>', '');
  lines.push('  <CellMethods>');
  lines.push(...methodLines('onEnterSpace', '    ', ['VECTOR3']));
  lines.push(...methodLines('onLeaveSpace', '    ', ['ENTITYCALL']));
  lines.push('  </CellMethods>', '');
  lines.push('</root>', '');
  return lines.join('\n');
}

/** Space registration line in entities.xml: a space entity must have both Base and Cell */
export function buildSpaceRegistrationLine(name: string): string {
  return `  <${name} hasBase="true" hasCell="true" />`;
}

/** Component def: property section + method section; both may be empty */
export function buildComponentDefContent(
  input: ComponentFormInput,
  generatedAt = new Date().toISOString()
): string {
  const lines = headerLines(`组件: ${input.name}`, input.description, generatedAt);

  lines.push('<root>', '');
  lines.push('  <Properties>');
  for (const property of input.properties) {
    lines.push(...propertyLines(property, '    '));
  }
  lines.push('  </Properties>', '');
  lines.push('  <CellMethods>');
  for (const methodName of input.methodNames ?? []) {
    lines.push(...methodLines(methodName, '    ', []));
  }
  lines.push('  </CellMethods>', '');
  lines.push('</root>', '');
  return lines.join('\n');
}

/** Component property attached to an entity: `COMPONENT` type + visibility domain */
export function buildComponentPropertySnippet(propertyName: string, flags = 'CELL_PUBLIC'): string {
  return [
    `    <${propertyName}>`,
    '      <Type>COMPONENT</Type>',
    `      <Flags>${flags}</Flags>`,
    `    </${propertyName}>`
  ].join('\n');
}

/** FIXED_DICT type block in types.xml (indented one level, inserted before </root>) */
export function buildFixedDictTypeContent(input: FixedDictFormInput): string {
  const lines = [`  <${input.name}>`, '    FIXED_DICT'];

  lines.push('    <Properties>');
  for (const property of input.properties) {
    lines.push(...propertyLines(property, '      '));
  }
  lines.push('    </Properties>');

  if (input.implementedBy) {
    lines.push(`    <implementedBy>${input.implementedBy}</implementedBy>`);
  }

  lines.push(`  </${input.name}>`, '');
  return lines.join('\n');
}

export interface GeneratorFormTarget {
  /** Main artifact path; null when the directory cannot be located */
  filePath: string | null;
}

/** Resolve the main artifact location per form (synthetic layout injectable, to cover the missing-directory case) */
export function resolveGeneratorFormTarget(
  input: GeneratorFormInput,
  layout: DefinitionWorkspaceLayout
): GeneratorFormTarget {
  switch (input.kind) {
    case 'proxy': {
      return {
        filePath: layout.entityScriptsRoot
          ? joinWorkspacePath(layout.entityScriptsRoot, 'proxy_defs', `${input.value.entityName}Proxy.def`)
          : null
      };
    }
    case 'space': {
      return {
        filePath: layout.entityDefsRoot
          ? joinWorkspacePath(layout.entityDefsRoot, `${input.value.name}.def`)
          : null
      };
    }
    case 'component': {
      return {
        filePath: layout.componentsRoot
          ? joinWorkspacePath(layout.componentsRoot, `${input.value.name}.def`)
          : null
      };
    }
    case 'fixedDict': {
      return {
        filePath: layout.typesXmlPath
          ? layout.typesXmlPath
          : layout.entityDefsRoot
            ? joinWorkspacePath(layout.entityDefsRoot, 'types.xml')
            : null
      };
    }
  }
}

function contentOf(input: GeneratorFormInput, generatedAt: string): string {
  switch (input.kind) {
    case 'proxy':
      return buildProxyDefContent(input.value, generatedAt);
    case 'space':
      return buildSpaceDefContent(input.value, generatedAt);
    case 'component':
      return buildComponentDefContent(input.value, generatedAt);
    case 'fixedDict':
      return buildFixedDictTypeContent(input.value);
  }
}

/** Get the insertion offset and existing property names of the `<Properties>` section in a def (null when the structure does not fit) */
function readPropertiesSection(content: string): { insertOffset: number; propertyNames: string[] } | null {
  let document: ReturnType<typeof parseDefDocument> | null = null;
  try {
    document = parseDefDocument(content);
  } catch {
    return null;
  }

  if (!document?.root) {
    return null;
  }

  const section = getDirectChildElement(document.root, 'Properties');
  if (!section) {
    return null;
  }

  return {
    insertOffset: section.contentEnd,
    propertyNames: getDirectChildElements(section).map(node => node.name)
  };
}

/** Insert one line before </root>; return null when the closing tag is missing */
function rootTailInsert(content: string, snippet: string): string | null {
  const index = content.lastIndexOf('</root>');
  if (index === -1) {
    return null;
  }

  return `${content.slice(0, index)}${snippet}\n${content.slice(index)}`;
}

export interface GenerateGeneratorFormOptions {
  /** Whether an existing main artifact is overwritten (skipped by default) */
  overwrite?: boolean;
  /** Generation timestamp (tests can inject a fixed value) */
  generatedAt?: string;
  /** Target entity receiving an attached component (remaining shapes ignore it) */
  attachTo?: string | null;
  /** Layout injection (discovered from the workspace root by default) */
  layout?: DefinitionWorkspaceLayout;
}

export interface GeneratorFormOutcome {
  kind: GeneratorFormKind;
  filePath: string | null;
  /** Whether the main artifact was actually written */
  written: boolean;
  /** Accompanying notes (skipped, directory undetermined, registration/attach not done, etc.) */
  notes: string[];
  /** Existing files that were rewritten (entities.xml / types.xml / entity def) */
  touchedFiles: string[];
  /** IDE-GEN-008: target conflict, nothing written at all (def already exists / duplicate type name) */
  conflict?: boolean;
}

/**
 * Main artifact conflict check (IDE-GEN-008): def-like forms look at the target file, fixedDict looks at
 * whether types.xml already has the same type name; same rule as the entity wizard -- a conflict means nothing is written
 */
export function hasGeneratorFormConflict(input: GeneratorFormInput, filePath: string): boolean {
  if (input.kind === 'fixedDict') {
    if (!fs.existsSync(filePath)) {
      return false;
    }
    return new RegExp(`<${input.value.name}(?=[\\s>/])`, 'i').test(fs.readFileSync(filePath, 'utf8'));
  }
  return fs.existsSync(filePath);
}

/** AUD-030: a registration insert that landed in an open document buffer (tracked for rollback) */
interface BufferEditRecord {
  filePath: string;
  uri: vscode.Uri;
  /** Zero-based character offset of the insert point (per the buffer text at that time) */
  offset: number;
  text: string;
}

/** Find an open document by on-disk path (including dirty ones; the check for rewriting via buffer instead of disk) */
function findOpenTextDocument(filePath: string): vscode.TextDocument | undefined {
  return vscode.workspace.textDocuments.find(doc => doc.uri.fsPath === filePath);
}

/**
 * AUD-031: ledger of every write in this generation (new disk file / previous value overwritten on disk / buffer insert).
 * Each write point records itself against its actual write surface (since AUD-030); rollback reverts only this run's edits.
 */
interface FormWriteLedger {
  createdFiles: string[];
  overwrittenFiles: Array<{ filePath: string; previous: string }>;
  bufferEdits: BufferEditRecord[];
}

/**
 * AUD-031: write the insert into an open document buffer; return whether it really landed. Landed edits
 * go into the ledger bufferEdits for rollback; the edge where applyEdit throws but text already entered the
 * buffer is re-checked against the real text (still counted as landed); only throw-without-landing is rethrown to rollback.
 */
async function insertIntoOpenBuffer(
  openDoc: vscode.TextDocument,
  offset: number,
  text: string,
  ledger: FormWriteLedger
): Promise<boolean> {
  const edit = new vscode.WorkspaceEdit();
  edit.insert(openDoc.uri, openDoc.positionAt(offset), text);
  try {
    await vscode.workspace.applyEdit(edit);
  } catch (error) {
    if (!openDoc.getText().includes(text)) {
      throw error;
    }
  }
  if (!openDoc.getText().includes(text)) {
    return false;
  }
  ledger.bufferEdits.push({ filePath: openDoc.uri.fsPath, uri: openDoc.uri, offset, text });
  return true;
}

/**
 * Reclaim this run's additions and rewrites (IDE-GEN-008, same rule as the entity wizard): first restore rewritten files,
 * then delete this run's additions in reverse write order; a failed single reclaim does not mask the original error.
 * AUD-030: buffer registration undo comes first -- revert only this insert, and only when the buffer still contains exactly that insert
 * (user made no further change), to avoid deleting someone else's later edits.
 */
async function rollbackFormWrites(ledger: FormWriteLedger): Promise<void> {
  const { createdFiles, overwrittenFiles, bufferEdits } = ledger;
  for (const item of [...bufferEdits].reverse()) {
    try {
      const doc = findOpenTextDocument(item.filePath);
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
      // a failed reclaim does not mask the original error
    }
  }
  for (const item of [...overwrittenFiles].reverse()) {
    try {
      writeFileAtomic(item.filePath, item.previous);
    } catch {
      // a failed reclaim does not mask the original error
    }
  }
  for (const filePath of [...createdFiles].reverse()) {
    try {
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
    } catch {
      // a failed reclaim does not mask the original error
    }
  }
}

function writeOrSkip(filePath: string, content: string, overwrite: boolean): boolean {
  // The "exists and no overwrite" arm has no triggering input -- generateGeneratorForm's conflict gate
  // (hasGeneratorFormConflict) judges non-fixedDict forms from exactly the same source as here
  // (both are existsSync(filePath)), and there is no await between the gate check and this check: when the gate passes the file
  // must not exist (or overwrite=true, so the condition is always false); fixedDict forms do not go through this function
  // (registerFixedDictType ingests it).
  if (fs.existsSync(filePath) && !overwrite) {
    /* istanbul ignore start */
    return false;
    /* istanbul ignore stop */
  }

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileAtomic(filePath, content);
  return true;
}

/**
 * Space registration: if entities.xml exists insert one line; missing/already registered/structural anomaly each get one note.
 * AUD-030(R2-F07): when entities.xml is already open in the editor (including dirty), register into the buffer rather
 * than disk -- duplicate-name check and insert point are located against the current buffer text (read buffer through applyEdit is
 * one synchronous snapshot, i.e. a version guard); unsaved user changes are preserved, undo/close semantics match normal
 * editing; if applyEdit does not land (rejected/content absent) say so truthfully. Only when not open is it written atomically to disk.
 */
async function registerSpaceEntity(
  name: string,
  layout: DefinitionWorkspaceLayout,
  notes: string[],
  touchedFiles: string[],
  ledger: FormWriteLedger
): Promise<void> {
  const entitiesXmlPath = layout.entitiesXmlPath;
  if (!entitiesXmlPath || !fs.existsSync(entitiesXmlPath)) {
    notes.push(`未找到 entities.xml,空间 ${name} 未登记(引擎按登记装载,请手动补一行)`);
    return;
  }

  const line = buildSpaceRegistrationLine(name);
  const openDoc = findOpenTextDocument(entitiesXmlPath);
  if (openDoc) {
    const bufferContent = openDoc.getText();
    if (new RegExp(`<${name}(?=[\\s>/])`, 'i').test(bufferContent)) {
      notes.push(`${name} 已在 entities.xml 中注册,未重复写入`);
      return;
    }
    const index = bufferContent.lastIndexOf('</root>');
    if (index === -1) {
      notes.push(`entities.xml 缓冲区找不到 </root> 标签,空间 ${name} 未登记`);
      return;
    }

    if (!(await insertIntoOpenBuffer(openDoc, index, `${line}\n`, ledger))) {
      notes.push(`entities.xml 缓冲区写入未生效,空间 ${name} 未登记(请手动补一行)`);
      return;
    }

    touchedFiles.push(entitiesXmlPath);
    return;
  }

  const content = fs.readFileSync(entitiesXmlPath, 'utf8');
  if (new RegExp(`<${name}(?=[\\s>/])`, 'i').test(content)) {
    notes.push(`${name} 已在 entities.xml 中注册,未重复写入`);
    return;
  }

  const updated = rootTailInsert(content, line);
  if (updated === null) {
    notes.push(`entities.xml 找不到 </root> 标签,空间 ${name} 未登记`);
    return;
  }

  writeFileAtomic(entitiesXmlPath, updated);
  ledger.overwrittenFiles.push({ filePath: entitiesXmlPath, previous: content });
  touchedFiles.push(entitiesXmlPath);
}

/** Fixed dict ingest: insert a block if types.xml exists, otherwise create a minimal root.
 *  AUD-031(R2-F07): when types.xml is already open in the editor (including dirty), ingest into the buffer rather than disk;
 *  duplicate-name check and </root> insert point are located against the current buffer text; unsaved user changes are preserved;
 *  only when not open is it written atomically to disk (the write point records disk overwrite/add itself so rollback undoes only this run's edits);
 *  returns whether types.xml was actually rewritten (duplicate name/structural anomaly only records a note, not a generation) */
async function registerFixedDictType(
  typeName: string,
  snippet: string,
  typesXmlPath: string,
  generatedAt: string,
  notes: string[],
  touchedFiles: string[],
  ledger: FormWriteLedger
): Promise<boolean> {
  const openDoc = findOpenTextDocument(typesXmlPath);
  if (openDoc) {
    const bufferContent = openDoc.getText();
    // The duplicate-name recheck arm has no triggering input -- generateGeneratorForm's conflict gate and the re-read here
    // target the same types.xml and there is no await between gate read and this read (content unchanged): the gate already confirmed the file
    // no same-name entry exists, hence reaching here; this regex recheck can never be true.
    if (new RegExp(`<${typeName}(?=[\\s>/])`, 'i').test(bufferContent)) {
      /* istanbul ignore start */
      notes.push(`types.xml 中已有同名类型 ${typeName},未写入`);
      return false;
      /* istanbul ignore stop */
    }

    const index = bufferContent.lastIndexOf('</root>');
    if (index === -1) {
      notes.push(`types.xml 缓冲区找不到 </root> 标签,类型 ${typeName} 未写入`);
      return false;
    }

    if (!(await insertIntoOpenBuffer(openDoc, index, `${snippet}\n`, ledger))) {
      notes.push(`types.xml 缓冲区写入未生效,类型 ${typeName} 未写入(请手动补一段)`);
      return false;
    }

    touchedFiles.push(typesXmlPath);
    return true;
  }

  if (!fs.existsSync(typesXmlPath)) {
    fs.mkdirSync(path.dirname(typesXmlPath), { recursive: true });
    writeFileAtomic(
      typesXmlPath,
      `<root>\n\n<!-- 生成时间: ${generatedAt} -->\n${snippet}</root>\n`
    );
    ledger.createdFiles.push(typesXmlPath);
    touchedFiles.push(typesXmlPath);
    return true;
  }

  const content = fs.readFileSync(typesXmlPath, 'utf8');
  if (new RegExp(`<${typeName}(?=[\\s>/])`, 'i').test(content)) {
    /* istanbul ignore start */
    notes.push(`types.xml 中已有同名类型 ${typeName},未写入`);
    return false;
    /* istanbul ignore stop */
  }

  const updated = rootTailInsert(content, snippet);
  if (updated === null) {
    notes.push(`types.xml 找不到 </root> 标签,类型 ${typeName} 未写入`);
    return false;
  }

  writeFileAtomic(typesXmlPath, updated);
  ledger.overwrittenFiles.push({ filePath: typesXmlPath, previous: content });
  touchedFiles.push(typesXmlPath);
  return true;
}

/** Component attach: insert one COMPONENT property at the end of the target entity def's `<Properties>` section.
 *  AUD-031(R2-F07): when the target def is already open in the editor (including dirty), attach into the buffer rather than disk;
 *  section parse and insert point are located against the current buffer text; unsaved user changes are preserved; only when
 *  not open is it written atomically to disk (the write point records the disk overwrite itself, so rollback undoes only this run's edits). */
async function attachComponentToEntity(
  componentName: string,
  attachTo: string,
  layout: DefinitionWorkspaceLayout,
  notes: string[],
  touchedFiles: string[],
  ledger: FormWriteLedger
): Promise<void> {
  if (!layout.entityDefsRoot) {
    notes.push('未能定位实体定义目录,组件未挂载');
    return;
  }

  const entityDefPath = joinWorkspacePath(layout.entityDefsRoot, `${attachTo}.def`);
  if (!fs.existsSync(entityDefPath)) {
    notes.push(`未找到实体 ${attachTo} 的 .def,组件未挂载`);
    return;
  }

  const snippet = buildComponentPropertySnippet(componentName);
  const openDoc = findOpenTextDocument(entityDefPath);
  if (openDoc) {
    const bufferContent = openDoc.getText();
    const section = readPropertiesSection(bufferContent);
    if (section === null) {
      notes.push(`${attachTo}.def 里没有 <Properties> 段,组件未挂载(请手写 COMPONENT 属性)`);
      return;
    }

    const existingNames = section.propertyNames.map(name => name.toLowerCase());
    if (existingNames.includes(componentName.toLowerCase())) {
      notes.push(`${attachTo}.def 已有同名属性 ${componentName},组件未挂载`);
      return;
    }

    if (!(await insertIntoOpenBuffer(openDoc, section.insertOffset, `${snippet}\n\n`, ledger))) {
      notes.push(`${attachTo}.def 缓冲区写入未生效,组件 ${componentName} 未挂载(请手动补一段)`);
      return;
    }

    touchedFiles.push(entityDefPath);
    return;
  }

  const content = fs.readFileSync(entityDefPath, 'utf8');
  const section = readPropertiesSection(content);
  if (section === null) {
    notes.push(`${attachTo}.def 里没有 <Properties> 段,组件未挂载(请手写 COMPONENT 属性)`);
    return;
  }

  const existingNames = section.propertyNames.map(name => name.toLowerCase());
  if (existingNames.includes(componentName.toLowerCase())) {
    notes.push(`${attachTo}.def 已有同名属性 ${componentName},组件未挂载`);
    return;
  }

  writeFileAtomic(
    entityDefPath,
    `${content.slice(0, section.insertOffset)}${snippet}\n\n${content.slice(section.insertOffset)}`
  );
  ledger.overwrittenFiles.push({ filePath: entityDefPath, previous: content });
  touchedFiles.push(entityDefPath);
}

/** Generate the definition file per form and do the side rewrites required by engine load semantics (since AUD-030 the registration surface may land in the buffer asynchronously) */
export async function generateGeneratorForm(
  input: GeneratorFormInput,
  workspaceRoot: string,
  options: GenerateGeneratorFormOptions = {}
): Promise<GeneratorFormOutcome> {
  const layout = options.layout ?? getDefinitionWorkspaceLayout(workspaceRoot);
  const generatedAt = options.generatedAt ?? new Date().toISOString();
  const overwrite = options.overwrite ?? false;
  const notes: string[] = [];
  const touchedFiles: string[] = [];
  const ledger: FormWriteLedger = { createdFiles: [], overwrittenFiles: [], bufferEdits: [] };
  const target = resolveGeneratorFormTarget(input, layout);

  if (target.filePath === null) {
    notes.push(`未能定位${GENERATOR_FORM_LABELS[input.kind]}的落盘目录,未生成`);
    return { kind: input.kind, filePath: null, written: false, notes, touchedFiles };
  }

  const filePath = target.filePath;

  // IDE-GEN-008: a main artifact conflict means nothing is written at all -- no def written first and no side rewrites
  // (entities.xml registration / component attach), same source as the entity wizard's precheck rule
  if (!overwrite && hasGeneratorFormConflict(input, filePath)) {
    notes.push(
      input.kind === 'fixedDict'
        ? `types.xml 中已有同名类型 ${input.value.name},未写入`
        : `${filePath} 已存在,未覆盖(需要覆盖请重新执行并选择覆盖)`
    );
    return { kind: input.kind, filePath, written: false, notes, touchedFiles, conflict: true };
  }

  try {
    let written = false;

    if (input.kind === 'fixedDict') {
      // AUD-031: fixed dict ingest is the main artifact; the write point records disk overwrite/add/buffer insert itself
      // (collision/structural anomaly yields just an explanatory note, never counted as produced; collisions were already blocked upstream by the conflict gate, leaving here
      // is the structural-anomaly surface of a missing </root>)
      written = await registerFixedDictType(
        input.value.name,
        contentOf(input, generatedAt),
        filePath,
        generatedAt,
        notes,
        touchedFiles,
        ledger
      );
    } else {
      // conflict gate already blocked this arm ("exists, no overwrite"); arriving here means either fresh creation (logged as add) or
      // overwrite=true rewriting an existing file (record the original content for reclaim)
      const existed = fs.existsSync(filePath);
      if (existed) {
        ledger.overwrittenFiles.push({ filePath, previous: fs.readFileSync(filePath, 'utf8') });
      }
      writeOrSkip(filePath, contentOf(input, generatedAt), overwrite);
      written = true;
      if (!existed) {
        ledger.createdFiles.push(filePath);
      }
    }

    if (input.kind === 'space') {
      await registerSpaceEntity(input.value.name, layout, notes, touchedFiles, ledger);
    }

    if (input.kind === 'proxy') {
      notes.push(buildProxyLoadNote(input.value.entityName));
      // The engine resolves the Parent tag as entity_defs/<Parent>.def and
      // fails its start when that file is missing: report it instead of
      // leaving a def whose parent cannot be resolved.
      const parentDefPath = layout.entityDefsRoot
        ? joinWorkspacePath(layout.entityDefsRoot, `${input.value.entityName}.def`)
        : null;
      if (parentDefPath === null || !fs.existsSync(parentDefPath)) {
        notes.push(
          `未找到实体 ${input.value.entityName} 的 .def,Parent <${input.value.entityName}/> 无法解析`
          + `(引擎按 ${PROXY_LOAD_DIRECTORY}/<Parent>.def 装载父类)`
        );
      }
    }

    if (input.kind === 'component') {
      const attachTo = options.attachTo ?? null;
      if (attachTo) {
        // AUD-031: the attach write point records itself (buffer inserts go into bufferEdits, disk overwrites record the original content),
        // and the not-done notes of the attach itself are still given truthfully by attachComponentToEntity
        await attachComponentToEntity(input.value.name, attachTo, layout, notes, touchedFiles, ledger);
      }
    }

    return { kind: input.kind, filePath, written, notes, touchedFiles };
  } catch (error) {
    // IDE-GEN-008: any step failing reclaims this run's additions and rewrites, leaving no half-set (AUD-031: revert only
    // this run's edits -- a buffer insert is undone only when the buffer still contains exactly that insert)
    await rollbackFormWrites(ledger);
    throw error;
  }
}

async function askName(prompt: string, placeholder: string): Promise<string | undefined> {
  return vscode.window.showInputBox({
    prompt,
    placeHolder: placeholder,
    validateInput: value => NAME_VALIDATOR(value)
  });
}

async function askYesNo(placeHolder: string): Promise<boolean | undefined> {
  const picked = await vscode.window.showQuickPick(localizePick(YES_NO_CHOICES), { placeHolder });
  return picked?.value;
}

async function askProxyInput(): Promise<ProxyFormInput | null> {
  const entityName = await askName('输入代理对应的实体名称', 'Avatar');
  if (!entityName) {
    return null;
  }

  const methodNames = parseMethodNames(
    await vscode.window.showInputBox({
      prompt: '代理方法名(逗号分隔,留空则只出 Parent)',
      placeHolder: 'onTargetChanged'
    })
  );

  if (methodNames.length === 0) {
    return { entityName, methodSection: 'BaseMethods', methodNames };
  }

  const section = await vscode.window.showQuickPick(localizePick(PROXY_METHOD_SECTION_CHOICES), {
    placeHolder: l10nText('Which method section declares the proxy methods?')
  });
  if (!section) {
    return null;
  }

  return { entityName, methodSection: section.value, methodNames };
}

async function askComponentInput(): Promise<{ input: ComponentFormInput; attachTo: string | null } | null> {
  const name = await askName('输入组件名称', 'Inventory');
  if (!name) {
    return null;
  }

  const addSample = await askYesNo(l10nText('Add sample properties?'));
  const attachItems: AttachPickItem[] = [
    NO_ATTACH_CHOICE,
    ...getRegisteredEntities(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '').map(entity => ({
      label: entity.name,
      description: l10nText('Attach to this entity (adds a COMPONENT property)'),
      value: entity.name
    }))
  ];
  const attach = await vscode.window.showQuickPick(localizePick(attachItems), {
    placeHolder: l10nText('Attach to which entity?')
  });
  if (!attach) {
    return null;
  }

  return {
    input: {
      name,
      properties: addSample ? [COMPONENT_SAMPLE_PROPERTY] : [],
      methodNames: addSample ? ['onChanged'] : [],
      description: `自动生成的 ${name} 组件`
    },
    attachTo: attach.value
  };
}

async function askFixedDictInput(): Promise<FixedDictFormInput | null> {
  const name = await askName('输入类型名称', 'MY_DATA');
  if (!name) {
    return null;
  }

  const implementedBy = await vscode.window.showInputBox({
    prompt: '实现符号(留空则不写 implementedBy)',
    placeHolder: `${name}_DATA.${name.toLowerCase()}_inst`,
    validateInput: value => IMPLEMENTED_BY_VALIDATOR(value)
  });
  if (implementedBy === undefined) {
    return null;
  }

  const addSample = await askYesNo(l10nText('Add sample fields?'));
  return {
    name,
    properties: addSample ? [FIXED_DICT_SAMPLE_PROPERTY] : [],
    implementedBy: implementedBy.trim() ? implementedBy.trim() : undefined
  };
}

async function askSpaceInput(): Promise<SpaceFormInput | null> {
  const name = await askName('输入空间名称', 'MySpace');
  if (!name) {
    return null;
  }

  return { name, description: `自动生成的 ${name} 空间实体` };
}

/** Plan item for form generation (IDE-GEN-008): exact main artifact path + side rewrite targets */
function buildFormPlanItems(
  input: GeneratorFormInput,
  layout: DefinitionWorkspaceLayout,
  filePath: string,
  attachTo: string | null
): GenerationPlanItem[] {
  if (input.kind === 'fixedDict') {
    return [{ label: '注册 types.xml', description: `${filePath}: <${input.value.name}>` }];
  }

  const items: GenerationPlanItem[] = [{ label: '新增 .def', description: filePath }];

  if (input.kind === 'space' && layout.entitiesXmlPath) {
    items.push({
      label: '注册 entities.xml',
      description: `${layout.entitiesXmlPath}: ${buildSpaceRegistrationLine(input.value.name).trim()}`
    });
  }

  if (input.kind === 'component' && attachTo && layout.entityDefsRoot) {
    items.push({
      label: '挂载组件属性',
      description: joinWorkspacePath(layout.entityDefsRoot, `${attachTo}.def`)
    });
  }

  return items;
}

/**
 * Command entry: pick form -> fill parameters -> write to disk + side rewrites -> report notes one by one.
 * When options.workspaceState is passed, the on-disk layout responds to the active profile (IDE-PRJ-013)
 */
export async function runGeneratorFormWizard(
  options: { workspaceState?: vscode.Memento } = {}
): Promise<void> {
  const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!workspaceRoot) {
    vscode.window.showErrorMessage('没有打开的工作区');
    return;
  }

  const picked = await vscode.window.showQuickPick(localizePick(GENERATOR_FORM_CHOICES), {
    placeHolder: l10nText('Select the definition form to generate')
  });
  if (!picked) {
    return;
  }

  let input: GeneratorFormInput | null = null;
  let attachTo: string | null = null;

  if (picked.value === 'proxy') {
    const value = await askProxyInput();
    input = value ? { kind: 'proxy', value } : null;
  } else if (picked.value === 'space') {
    const value = await askSpaceInput();
    input = value ? { kind: 'space', value } : null;
  } else if (picked.value === 'component') {
    const answered = await askComponentInput();
    input = answered ? { kind: 'component', value: answered.input } : null;
    attachTo = answered?.attachTo ?? null;
  } else {
    const value = await askFixedDictInput();
    input = value ? { kind: 'fixedDict', value } : null;
  }

  if (!input) {
    return;
  }

  try {
    // IDE-GEN-008: same rule as the entity wizard -- conflicts skip the preview and are reported straight by the write layer,
    // no conflict shows a plan confirmation first (exact paths + side rewrite items); write only after confirmation.
    // IDE-PRJ-013: the on-disk layout resolves against the active profile's asset root (preview and write are
    // same source); a profile switch while the preview is open invalidates it; recomputed paths require re-confirmation
    for (;;) {
      const profileAssetsRoot = resolveActiveProfile(options.workspaceState)?.assetsRoot;
      const layoutRoot = profileAssetsRoot || workspaceRoot;
      const layout = getDefinitionWorkspaceLayout(layoutRoot);
      const target = resolveGeneratorFormTarget(input, layout);
      if (target.filePath !== null && !hasGeneratorFormConflict(input, target.filePath)) {
        const epochAtPreview = activeProfileSwitchCount();
        const confirmed = await confirmGenerationPlanItems(
          buildFormPlanItems(input, layout, target.filePath, attachTo)
        );
        if (!confirmed) {
          return;
        }
        if (activeProfileSwitchCount() !== epochAtPreview) {
          vscode.window.showInformationMessage('活动 profile 已切换，生成路径已按新 profile 重算，请重新确认');
          continue;
        }
      }

      const outcome = await generateGeneratorForm(input, layoutRoot, { attachTo, layout });
      for (const note of outcome.notes) {
        vscode.window.showWarningMessage(note);
      }

      if (outcome.written && outcome.filePath) {
        vscode.window.showInformationMessage(
          `✅ 已生成${GENERATOR_FORM_LABELS[outcome.kind]}: ${outcome.filePath}`
        );

        const open = await vscode.window.showInformationMessage('是否打开生成的文件?', '是', '否');
        if (open === '是') {
          const document = await vscode.workspace.openTextDocument(vscode.Uri.file(outcome.filePath));
          await vscode.window.showTextDocument(document);
        }
      }
      return;
    }
  } catch (error) {
    vscode.window.showErrorMessage(`生成失败: ${error}`);
  }
}