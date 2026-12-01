/**
 * KBEngine 定义形态生成器(盘点 G7)
 *
 * 实体向导(codeGenerator.showWizard)只覆盖「实体」一种形态,工程里另外三种
 * 定义形态仍要手写:代理实体(scripts/proxy_defs/<实体名>Proxy.def)、组件
 * (entity_defs/components/<名>.def)、固定字典类型(types.xml 里的 FIXED_DICT),
 * 空间实体(entity_defs/<名>.def + entities.xml 登记)。本模块按形态出内容
 * 并落盘,再按引擎装载口径做必要的附带改写(空间登记、组件挂载、类型入库)。
 *
 * 口径说明(不写码之外的承诺):
 * - 生成物是骨架,不是成品:属性/方法段照形态给出最小可装载样例,业务字段
 *   留给使用者填。
 * - 代理的方法段(`BaseMethods` / `CellMethods`)由命令内选择,不替引擎断言
 *   版本差异。
 * - The proxy form's `<Parent>` names the proxied entity. The engine resolves a
 *   Parent tag as `entity_defs/<Parent>.def` and recurses into it
 *   (entitydef.cpp loadParentClass), so a Parent naming the proxy file itself
 *   would recurse without end; the engine also reads defs from `entity_defs/`
 *   only, so the file has to move there (and into entities.xml) before it is
 *   loaded. The generated header and the outcome notes both say so.
 * - 组件挂载走实体 def 的 `<Properties>` 里加一条 `<Type> COMPONENT </Type>`
 *   属性,实体没有 `<Properties>` 段时如实报告不硬插。
 */

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

/** 分类选择器文案走 vscode.l10n:调用期求值,默认英文源串,zh-cn bundle 出中文 */
const l10nText = (message: string): string => vscode.l10n.t(message);

/** 选择器选项就地本地化(label/description 按当前语言求值,value 原样透传) */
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

/** 代理方法段:引擎按版本装载面不同,由使用者在命令内选,生成器不替引擎断言 */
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
  /** 代理对应的实体名(决定 def 文件名与 `<Parent>` 标签名) */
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

/** 组件示例属性:与官方模板的 CELL_PUBLIC 组件属性同口径 */
export const COMPONENT_SAMPLE_PROPERTY: GeneratorFormPropertyInput = {
  name: 'value',
  type: 'UINT32',
  flags: 'CELL_PUBLIC'
};

/** 固定字典示例字段:types.xml 的键只带 `<Type>` */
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

/** 空间 def:父类 Space + 进出空间回调(CellMethods) */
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

/** entities.xml 里的空间登记行:空间实体必同时有 Base 与 Cell */
export function buildSpaceRegistrationLine(name: string): string {
  return `  <${name} hasBase="true" hasCell="true" />`;
}

/** 组件 def:属性段 + 方法段,两段都可为空 */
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

/** 挂到实体上的组件属性:`COMPONENT` 类型 + 可见域 */
export function buildComponentPropertySnippet(propertyName: string, flags = 'CELL_PUBLIC'): string {
  return [
    `    <${propertyName}>`,
    '      <Type>COMPONENT</Type>',
    `      <Flags>${flags}</Flags>`,
    `    </${propertyName}>`
  ].join('\n');
}

/** types.xml 里的 FIXED_DICT 类型块(缩进一格,插入点在 </root> 前) */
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
  /** 主产物路径;目录未能定位时为 null */
  filePath: string | null;
}

/** 按形态解析主产物落点(合成布局可注入,便于覆盖目录缺失面) */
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

/** 取 def 里 `<Properties>` 段的插入偏移与既有属性名(结构不合时返回 null) */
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

/** 在 </root> 前插入一行;找不到闭合标签时返回 null */
function rootTailInsert(content: string, snippet: string): string | null {
  const index = content.lastIndexOf('</root>');
  if (index === -1) {
    return null;
  }

  return `${content.slice(0, index)}${snippet}\n${content.slice(index)}`;
}

export interface GenerateGeneratorFormOptions {
  /** 已存在的主产物是否覆盖(默认跳过) */
  overwrite?: boolean;
  /** 生成时间戳(测试可注入固定值) */
  generatedAt?: string;
  /** 组件挂载的目标实体名(其余形态忽略) */
  attachTo?: string | null;
  /** 布局注入(默认按工作区根发现) */
  layout?: DefinitionWorkspaceLayout;
}

export interface GeneratorFormOutcome {
  kind: GeneratorFormKind;
  filePath: string | null;
  /** 主产物是否真的写入 */
  written: boolean;
  /** 附带说明(跳过、目录未定、登记/挂载未做等) */
  notes: string[];
  /** 被改写的已有文件(entities.xml / types.xml / 实体 def) */
  touchedFiles: string[];
  /** IDE-GEN-008:目标冲突整体未写(def 已存在/类型重名) */
  conflict?: boolean;
}

/**
 * 主产物冲突判定(IDE-GEN-008):def 类形态看目标文件,fixedDict 看
 * types.xml 里是否已有同名类型;与实体向导同规则——冲突即整体不写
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

/** AUD-030:一次落在打开文档缓冲区里的登记插入(回滚撤销记账) */
interface BufferEditRecord {
  filePath: string;
  uri: vscode.Uri;
  /** 插入点 0 基字符偏移(按当时缓冲文本) */
  offset: number;
  text: string;
}

/** 按落盘路径查打开中的文档(含脏;登记改写走缓冲而非盘的判定面) */
function findOpenTextDocument(filePath: string): vscode.TextDocument | undefined {
  return vscode.workspace.textDocuments.find(doc => doc.uri.fsPath === filePath);
}

/**
 * AUD-031:本次生成的全部写入记账(新增盘文件/盘写覆盖前值/缓冲插入)。
 * 各写点按实际写入面自记(AUD-030 起),回滚只撤回本次编辑。
 */
interface FormWriteLedger {
  createdFiles: string[];
  overwrittenFiles: Array<{ filePath: string; previous: string }>;
  bufferEdits: BufferEditRecord[];
}

/**
 * AUD-031:把插入写进打开文档缓冲区,返回是否真的落进缓冲。落进的编辑
 * 记入账本 bufferEdits 供回滚撤销;applyEdit 抛错但文本已进缓冲的边缘按
 * 实文复核(仍算落地),抛错且未落地才上抛交回滚。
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
 * 回收本次新增与改写(IDE-GEN-008 与实体向导同规则):先还原被改写文件,
 * 再按写入逆序删除本次新增;单项回收失败不掩盖原始错误。
 * AUD-030:缓冲登记撤销优先——只撤回本次插入,且缓冲仍恰好含该插入才动
 * (用户未再改动),避免误删他人后续改动。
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
      // 回收失败不掩盖原始错误
    }
  }
  for (const item of [...overwrittenFiles].reverse()) {
    try {
      writeFileAtomic(item.filePath, item.previous);
    } catch {
      // 回收失败不掩盖原始错误
    }
  }
  for (const filePath of [...createdFiles].reverse()) {
    try {
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
    } catch {
      // 回收失败不掩盖原始错误
    }
  }
}

function writeOrSkip(filePath: string, content: string, overwrite: boolean): boolean {
  // 「存在且不覆盖」臂无触发输入——generateGeneratorForm 的冲突闸
  // (hasGeneratorFormConflict)对非 fixedDict 形态的判定与这里完全同源
  // (都是 existsSync(filePath)),且闸查与此查之间无 await:闸放行时文件
  // 必不存在(或 overwrite=true,条件恒假);fixedDict 形态不经此函数
  // (registerFixedDictType 落库)。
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
 * 空间登记:entities.xml 存在则插一行,缺失/已登记/结构异常各记一条说明。
 * AUD-030(R2-F07):entities.xml 已在编辑器打开(含脏)时,登记进缓冲区而
 * 非盘——重名检查与插入点都按缓冲区当前文本定位(读缓冲到 applyEdit 是
 * 同一同步快照,即版本守卫),用户未保存改动原样保留,撤销/关闭语义与普通
 * 编辑一致;applyEdit 未落地(被拒/内容未现)时如实说明。未打开才原子写盘。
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

/** 固定字典入库:types.xml 存在则插块,不存在则新建一份最小根。
 *  AUD-031(R2-F07):types.xml 已在编辑器打开(含脏)时入库进缓冲区而非盘,
 *  重名检查与 </root> 插入点按缓冲区当前文本定位,用户未保存改动原样保留;
 *  未打开才原子写盘(写点自记盘写覆盖/新增,供回滚只撤本次编辑)。
 *  返回是否真的改写了 types.xml(重名/结构异常时只记说明,不算生成) */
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
    // 同名重检臂无触发输入——generateGeneratorForm 的冲突闸与这里重读
    // 同一 types.xml 且闸读与此读之间无 await(内容不变):闸已确认文件
    // 不含同名类型才放行到此,此处正则重检恒假。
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

/** 组件挂载:在目标实体 def 的 `<Properties>` 段末插一条 COMPONENT 属性。
 *  AUD-031(R2-F07):目标 def 已在编辑器打开(含脏)时挂载进缓冲区而非盘,
 *  段解析与插入点按缓冲区当前文本定位,用户未保存改动原样保留;未打开才
 *  原子写盘(写点自记盘写覆盖,供回滚只撤本次编辑)。 */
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

/** 按形态生成定义文件并做引擎装载口径的附带改写(AUD-030 起登记面可异步进缓冲) */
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

  // IDE-GEN-008:主产物冲突即整体不写——不先落 def 也不做附带改写
  // (entities.xml 登记/组件挂载),与实体向导的预检规则同源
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
      // AUD-031:固定字典入库即主产物,写点自记盘写覆盖/新增/缓冲插入
      // (重名/结构异常时只有说明,不算已生成;重名已被冲突闸拦下,这里
      // 剩缺 </root> 的结构异常面)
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
      // 冲突闸已拦下「存在且不覆盖」;到达此处要么新建(记新增)要么
      // overwrite=true 改写既有文件(记原内容供回收)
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
        // AUD-031:挂载写点自记(缓冲插入入 bufferEdits,盘写覆盖记原内容),
        // 挂载本身的各未做面说明仍由 attachComponentToEntity 如实给出
        await attachComponentToEntity(input.value.name, attachTo, layout, notes, touchedFiles, ledger);
      }
    }

    return { kind: input.kind, filePath, written, notes, touchedFiles };
  } catch (error) {
    // IDE-GEN-008:任一步失败回收本次新增与改写,不留半套(AUD-031:只撤
    // 本次编辑——缓冲插入仅当缓冲仍恰好含该插入才撤销)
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

/** 表单生成的计划项(IDE-GEN-008):主产物准确路径 + 附带改写目标 */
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
 * 命令入口:勾形态 → 填参数 → 落盘 + 附带改写 → 逐条播报说明。
 * options.workspaceState 传入后落盘布局响应活动 profile(IDE-PRJ-013)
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
    // IDE-GEN-008:与实体向导同规则——冲突不进预览直接交落盘层播报,
    // 无冲突先出计划确认(准确路径+附带改写项),确认后才写。
    // IDE-PRJ-013:落盘布局按当前活动 profile 的资产根解析(预览与写入
    // 同源);预览打开期间 profile 切换即作废,重算路径要求重新确认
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