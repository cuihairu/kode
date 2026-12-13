// SRC-012 partial split from hover.ts: module-level hover builders and value
// docs faces moved verbatim (zero behavior change). Class providers and the
// in-flight memo infra remain in hover.ts; hover.ts re-exports every name
// moved here so './hover' import paths are unchanged.

import * as path from 'path';
import * as vscode from 'vscode';
import { DefElementNode, findDeepestElementAtOffset, findTextNodeAtOffset, getDirectChildElement, getScalarChildValue, getScalarChildValues, hasTruthyChildTag } from '../backend/defParser';
import { buildDefChain } from '../backend/defChain';
import { findMethodLocationsInPythonBaseChain, walkPythonBaseChain } from '../backend/pythonBaseChain';
import { defFullTypeTable, fullTypeOfDefDeclaration, fullTypeOfDefProperty, type DefFullTypeDecl } from '../backend/defFullType';
import { describePropertyDatabaseStoragePublished, getTypeStorageShape, TypeStorageShape } from '../databaseSchema';
import { buildPropertyDatabaseStorageHover, describeBuiltinTypeCapacity } from '../databaseSimulator';
import { findCustomTypeInfo, findTypesXmlImplementedByReference, findDefinitionFileByCategory, findEntityDefinitionFile, findEntityScriptFile, getEntityCustomTypesSnapshot, getEntityRuntimeProfile, getRegisteredEntities, getWorkspaceRootForDocument } from '../definitionWorkspace';
import { describeMethodCallDirection, describePropertySyncDirection } from '../backend/entityFlowGraph';
import { renderUserTypeContractHoverSection, userTypeContractStatusForName, implementedByBindingForWorkspace } from '../backend/userTypeContractSource';
import { renderImplementedByBindingSection } from '../backend/implementedByBinding';
import { HOOK_CATEGORY_NAMES, hookCopyPair, pickHookCopy } from '../hooks';
import { pickEntryHookCopy } from '../backend/entryHooks';
import { renderHookSequencingSection, renderEntrySpiSequencingSection, TIMING_ANCHORS } from '../backend/hookSequencing';
import { getHoverLanguage } from '../hoverLocale';
import { engineApiVersionAnnotation, summaryForLanguage, renderKbeParamsSection, renderKbeReturnsSection } from '../kbeModuleIndex';
import { getEngineVersion } from '../engineVersion';
import { KBEngineSectionName, METHOD_SECTIONS, PROPERTY_SECTIONS, getSectionLabel, getSymbolNodeInfo, parseDefAst } from './shared';
import { METHOD_SECTION_SCRIPT_ROLES, describeExpectedScriptPaths, findCustomTypeAtPosition, findEnclosingSymbol, formatWorkspaceRelativePath, isPositionInsideTagValue } from './navigation';
import { formatDefMethodSignature } from './completion';
import { l10nText } from '../nlsRuntime';

export interface SymbolHoverInfo {
  name: string;
  section: KBEngineSectionName;
  type?: string;
  /** Element type of <of> under <Type> (for RUST-136 increment 3 fullType expansion) */
  typeOf?: string;
  flags?: string;
  defaultValue?: string;
  detailLevel?: string;
  database?: string;
  identifier?: string;
  persistent: boolean;
  args: string[];
  exposed?: boolean;
}

// RUST-136 increment 3: production hover follows the Rust-side `**Full Type**` addition (types.xml declaration table
// expanded, same algorithm as expand_type_token in crates/kode-server hover). The root-keyed table
// cache is defFullType; recomputed whenever the snapshot entries reference changes generation.
const customTypeTableFor = (document: vscode.TextDocument): Map<string, DefFullTypeDecl> | null => {
  const workspaceRoot = getWorkspaceRootForDocument(document);
  if (!workspaceRoot) {
    return null;
  }
  return defFullTypeTable(workspaceRoot, getEntityCustomTypesSnapshot(workspaceRoot));
};

const propertyFullType = (
  document: vscode.TextDocument,
  info: Pick<SymbolHoverInfo, 'type' | 'typeOf'>
): string | null => {
  const table = customTypeTableFor(document);
  return table ? fullTypeOfDefProperty(table, info.type, info.typeOf) : null;
};

const declarationFullType = (
  document: vscode.TextDocument,
  info: NonNullable<ReturnType<typeof findCustomTypeInfo>>
): string | null => {
  const table = customTypeTableFor(document);
  return table ? fullTypeOfDefDeclaration(table, info.name) : null;
};

export function getSymbolHover(
  document: vscode.TextDocument,
  position: vscode.Position,
  word: string
): vscode.Hover | null {
  const symbolInfo = findEnclosingSymbol(document, position, word);
  if (!symbolInfo) {
    return null;
  }

  const markdown = new vscode.MarkdownString();
  markdown.appendMarkdown(`**${symbolInfo.name}**\n\n`);
  markdown.appendMarkdown(`${getSectionLabel(symbolInfo.section)}中的自定义定义。\n\n`);

  if (PROPERTY_SECTIONS.has(symbolInfo.section)) {
    if (symbolInfo.type) {
      markdown.appendMarkdown(`**Type**: \`${symbolInfo.type}\`\n\n`);
      // RUST-136 increment 3: **Full Type** comes right after **Type** (same position as the Rust render_markdown
      // property section). Expansion = raw text (built-in / alias chain tail / no types.xml at root) renders no line.
      const fullType = propertyFullType(document, symbolInfo);
      if (fullType) {
        markdown.appendMarkdown(`**Full Type**: \`${fullType}\`\n\n`);
      }
    }
    if (symbolInfo.flags) {
      markdown.appendMarkdown(`**Flags**: \`${symbolInfo.flags}\`\n\n`);
    }
    // GEN-DEF-1e item 3: property data-flow direction (sync source -> audience), sharing the entityFlowGraph main-graph
    // flag semantics; with no flags it states "registers no domain" and invents no direction.
    const syncDirection = describePropertySyncDirection(symbolInfo.flags);
    if (syncDirection) {
      markdown.appendMarkdown(`**同步方向**: ${syncDirection}\n\n`);
    }
    if (symbolInfo.defaultValue) {
      markdown.appendMarkdown(`**Default**: \`${symbolInfo.defaultValue}\`\n\n`);
    }
    if (symbolInfo.detailLevel) {
      markdown.appendMarkdown(`**DetailLevel**: \`${symbolInfo.detailLevel}\`\n\n`);
    }
    if (symbolInfo.database) {
      markdown.appendMarkdown(`**DatabaseLength**: \`${symbolInfo.database}\`\n\n`);
    }
    if (symbolInfo.identifier) {
      markdown.appendMarkdown(`**Identifier**: \`${symbolInfo.identifier}\`\n\n`);
    }
    // Database landing for Persistent fields (user order 2026-10-13): hover shows the table and column names;
    // types.xml alias types expand along the snapshot alias chain; the full table structure goes through kbengine.database.open.
    if (symbolInfo.persistent) {
      const storageLine = describePropertyDatabaseStorageHover(document, symbolInfo.name);
      if (storageLine) {
        markdown.appendMarkdown(`\n\n**数据库存储**: ${storageLine}`);
      }
    }
  }

  if (METHOD_SECTIONS.has(symbolInfo.section)) {
    // GEN-DEF-1e item 3: method-section call direction (baseapp/cellapp methods / client callbacks).
    const methodDirection = describeMethodCallDirection(symbolInfo.section);
    if (methodDirection) {
      markdown.appendMarkdown(`**调用方向**: ${methodDirection}\n\n`);
    }
    markdown.appendMarkdown(`**参数个数**: ${symbolInfo.args.length}\n\n`);
    if (symbolInfo.args.length > 0) {
      markdown.appendMarkdown(`**Args**: \`${symbolInfo.args.join(', ')}\``);
    }
    if (symbolInfo.exposed) {
      markdown.appendMarkdown(`\n\n**Exposed**: \`true\`\n\n`);
      markdown.appendMarkdown('该方法可被客户端远程调用。');
    }
  }

  return new vscode.Hover(markdown);
}

/**
 * Database storage description line for property hover (batch 131 user order upgrade: full db.table.column +
 * engine DDL fragment + concrete size limits; table names escaped, ready to paste into an external MySQL client).
 * Non-persistent properties have no target and return null; the hover shows no line.
 */
export function describePropertyDatabaseStorageHover(
  document: vscode.TextDocument,
  propertyName: string
): string | null {
  const entityName = path.basename(document.fileName, '.def');
  // IDE-REV-012: hover reads only published snapshots — a cold/invalidated miss does not synchronously build the whole thing; it schedules
  // a background build (yielding to the host between stages, cancellable); this hover shows no storage line, the next hover after publication does
  return buildPropertyDatabaseStorageHover(
    describePropertyDatabaseStoragePublished(entityName, propertyName, document)
  );
}

export function createHookHover(hook: import('../hooks').KBEngineHook): vscode.Hover {
  const markdown = new vscode.MarkdownString();
  const language = getHoverLanguage();
  const zh = language.startsWith('zh');
  // Category label: zh takes the l10n bundle translation, en the English source string (no bundle lookup).
  const categoryName = zh ? vscode.l10n.t(HOOK_CATEGORY_NAMES[hook.category]) : HOOK_CATEGORY_NAMES[hook.category];
  markdown.appendMarkdown(`**${hook.name}** - ${categoryName}\n\n`);
  markdown.appendMarkdown(pickHookCopy(language, hookCopyPair(hook, 'description')) + '\n\n');
  markdown.appendMarkdown((zh ? '**调用时机**: ' : '**When invoked**: ') + pickHookCopy(language, hookCopyPair(hook, 'timing')) + '\n\n');
  markdown.appendMarkdown(zh ? '**函数签名**:\n' : '**Signature**:\n');
  markdown.appendCodeblock(hook.signature, 'python');
  markdown.appendMarkdown(zh ? '\n**详细说明**:\n' : '\n**Details**:\n');
  markdown.appendMarkdown(pickHookCopy(language, hookCopyPair(hook, 'documentation')));
  // Unreachable (batch 64 ruling): all 36 hooks in KBENGINE_HOOKS carry sourceLocation
  // and example (a data invariant of src/hooks.ts; engine-side cases also lock sourceLocation),
  // so the false arms of both ifs are unreachable. The precise single-line range only removes the branch entries; the hover text keeps counting as covered in the denominator.
  /* istanbul ignore start */
  if (hook.sourceLocation) {
  /* istanbul ignore stop */
    markdown.appendMarkdown((zh ? '\n\n**源码位置**: `' : '\n\n**Source**: `') + hook.sourceLocation + '`');
  }
  /* istanbul ignore start */
  if (hook.example) {
  /* istanbul ignore stop */
    markdown.appendMarkdown(zh ? '\n\n**使用示例**:\n' : '\n\n**Example**:\n');
    markdown.appendCodeblock(hook.example, 'python');
  }
  // HOOK-TIMING-001: timing section (stages + monospace arrow chain + trigger source); all 36 are included, so the section always exists.
  const sequencing = renderHookSequencingSection(hook.name, language);
  if (sequencing) {
    markdown.appendMarkdown('\n\n' + sequencing);
  }
  return new vscode.Hover(markdown);
}

// GEN-DEF-1e item 2 + ruling 1: when user_type has an impl, the hover adds the three contract method states and the
// bidirectional serialization contract. Workspace root unavailable / no implementedBy / not registered -> null
// (leaving contract-less type hovers undisturbed).
/**
 * SP-5: cellappIndex semantics for createCellEntityInNewSpace.
 * Sources: baseapp/Entity.md:144; cellappmgr.cpp:348-351 ((index-1)%size);
 * baseapp.cpp:2473-2479 (0 => load balancer).
 */
export function createCellappIndexHover(word: string): vscode.Hover | null {
  if (word !== 'cellappIndex' && word !== 'createCellEntityInNewSpace') {
    return null;
  }
  const markdown = new vscode.MarkdownString();
  if (word === 'cellappIndex') {
    markdown.appendMarkdown('**cellappIndex** - createCellEntityInNewSpace 的目标 cellapp 序号\n\n');
  } else {
    markdown.appendMarkdown('**createCellEntityInNewSpace**(cellappIndex) - 新建 Space 并把本实体 cell 放入\n\n');
  }
  markdown.appendMarkdown('**语义**:\n');
  markdown.appendMarkdown('- `0`/`None`:由引擎负载均衡动态选择 cellapp(推荐,副本 space 默认用法)\n');
  markdown.appendMarkdown('- `N > 0`:固定选第 N 个 cellapp;索引溢出取模轮转——预期 4 个实际只有 3 个时,`4→1`、`5→2`(cellappmgr.cpp:348-351 `(N-1) % cellappSize`)\n\n');
  markdown.appendMarkdown('**搭配**:`KBEngine.setAppFlags(KBEngine.APP_FLAGS_NOT_PARTCIPATING_LOAD_BALANCING)` 把大地图钉在固定 cellapp,副本用 `cellappIndex=0` 走机动进程,互不抢负载。\n\n');
  markdown.appendMarkdown('**示例**:\n');
  markdown.appendCodeblock(['# 大地图:固定到第 2 个 cellapp(需先对该 cellapp 设 NOT_PARTCIPATING_LOAD_BALANCING)', 'self.createCellEntityInNewSpace(2)', '', '# 副本:自动均衡', 'self.createCellEntityInNewSpace(0)'].join('\n'), 'python');
  markdown.appendMarkdown('\n**源码**: `baseapp.cpp:2462` → `cellappmgr.cpp:310`\n');
  return new vscode.Hover(markdown);
}

/** SP-1: entrance script (kbemain) module-level SPI hover - no self, scoped by component entry path */
export function createEntryHookHover(hook: import('../backend/entryHooks').KBEngineEntryHook): vscode.Hover {
  const markdown = new vscode.MarkdownString();
  const language = getHoverLanguage();
  const zh = language.startsWith('zh');
  markdown.appendMarkdown(`**${hook.name}** - Entry Script (${hook.component})\n\n`);
  markdown.appendMarkdown(pickEntryHookCopy(language, hook, 'description') + '\n\n');
  markdown.appendMarkdown((zh ? '**调用时机**: ' : '**When invoked**: ') + pickEntryHookCopy(language, hook, 'timing') + '\n\n');
  markdown.appendMarkdown(zh ? '**函数签名**:\n' : '**Signature**:\n');
  markdown.appendCodeblock(hook.signature, 'python');
  markdown.appendMarkdown(zh ? '\n**详细说明**:\n' : '\n**Details**:\n');
  markdown.appendMarkdown(pickEntryHookCopy(language, hook, 'documentation'));
  markdown.appendMarkdown((zh ? '\n\n**源码位置**: `' : '\n\n**Source**: `') + hook.sourceLocation + '`');
  if (hook.example) {
    markdown.appendMarkdown(zh ? '\n\n**使用示例**:\n' : '\n\n**Example**:\n');
    markdown.appendCodeblock(hook.example, 'python');
  }
  // HOOK-TIMING-001: timing section for the entry SPI geometry loading chain (3 cellapp space/navigation entries).
  const sequencing = renderEntrySpiSequencingSection(hook.name, language);
  if (sequencing) {
    markdown.appendMarkdown('\n\n' + sequencing);
  }
  return new vscode.Hover(markdown);
}

/** SP-2: kbe/KBEngine module symbol hover - knowledge summary + typings anchor */
export function createKbeSymbolHover(
  entry: import('../kbeModuleIndex').KbeSymbolEntry,
  options?: {
    /** API-PARAM-HOVER-001: entityType->runtime class mapping (built from the workspace entity registry). */
    entityTypeHints?: ReadonlyArray<import('../kbeModuleIndex').EntityTypeRuntimeHint>;
  }
): vscode.Hover {
  const markdown = new vscode.MarkdownString();
  const language = vscode.env.language;
  markdown.appendMarkdown(`**${entry.name}** - ${entry.signature}\n\n`);
  markdown.appendMarkdown(summaryForLanguage(entry, language) + '\n\n');
  // API-PARAM-HOVER-001: params section + return value section (data lives in kbeModuleIndex; this only wires it up).
  const paramsSection = renderKbeParamsSection(entry, language);
  if (paramsSection) {
    markdown.appendMarkdown(paramsSection + '\n\n');
  }
  const returnsSection = renderKbeReturnsSection(entry, language, options?.entityTypeHints);
  if (returnsSection) {
    markdown.appendMarkdown(returnsSection + '\n\n');
  }
  markdown.appendMarkdown('原始声明: `' + entry.sourceFile + ':' + entry.sourceLine + '`');
  // API-PARAM-HOVER-001: the create-entity family attaches the cellData timing anchor (reusing the params dict's
  // cell property key routing semantics and HOOK-TIMING-001 data; nothing newly invented).
  if (entry.params?.some(param => param.name === 'params')) {
    const cellDataAnchor = TIMING_ANCHORS['cellData-就位'];
    markdown.appendMarkdown('\n\n注入时序: ' + cellDataAnchor.anchors.map(a => '`' + a + '`').join('  \n'));
  }
  const note = engineApiVersionAnnotation(entry, getEngineVersion(), language);
  if (note) {
    markdown.appendMarkdown('\n\n' + note);
  }
  return new vscode.Hover(markdown);
}

export function resolveUserTypeContractSection(
  document: vscode.TextDocument,
  customTypeInfo: NonNullable<ReturnType<typeof findCustomTypeInfo>>
): string | null {
  if (!customTypeInfo.implementedBy) {
    return null;
  }
  const workspaceRoot = getWorkspaceRootForDocument(document);
  if (!workspaceRoot) {
    return null;
  }
  const status = userTypeContractStatusForName(workspaceRoot, customTypeInfo.name);
  if (!status) {
    return null;
  }
  return renderUserTypeContractHoverSection(status);
}

// KSEM-STRUCT-06: implementedBy binding true-shape section (shape / landing spot / reason unknown).
// No implementedBy / doc not in workspace -> null (same gate as the contract section); an unknown binding still
// gets a section (the unknown reason is stated honestly); what is missing is the surface, not the binding.
export function resolveImplementedByBindingSection(
  document: vscode.TextDocument,
  customTypeInfo: NonNullable<ReturnType<typeof findCustomTypeInfo>>
): string | null {
  if (!customTypeInfo.implementedBy) {
    return null;
  }
  const workspaceRoot = getWorkspaceRootForDocument(document);
  if (!workspaceRoot) {
    return null;
  }
  const binding = implementedByBindingForWorkspace(workspaceRoot, customTypeInfo.implementedBy);
  return binding ? renderImplementedByBindingSection(binding) : null;
}

export function getCustomTypeHover(
  document: vscode.TextDocument,
  position: vscode.Position,
  word: string
): vscode.Hover | null {
  if (isPositionInsideTagValue(document, position, 'Type')) {
    return null;
  }

  const customTypeTarget = findCustomTypeAtPosition(document, position, word);
  if (!customTypeTarget) {
    return null;
  }

  return createCustomTypeHover(
    customTypeTarget.info,
    'Custom type from `types.xml`',
    // Batch 134: declaration-line hover adds the storage shape; hover on an implementedBy value only talks references, not storage
    customTypeTarget.isImplementedByValue ? null : getTypeStorageShapeMarkdown(document, word),
    resolveUserTypeContractSection(document, customTypeTarget.info),
    resolveImplementedByBindingSection(document, customTypeTarget.info),
    declarationFullType(document, customTypeTarget.info)
  );
}

// Batch 134: storage-shape section for types.xml type declaration line hovers. Shape determination uses the schema
// builder's alias/column expansion semantics (getTypeStorageShape shares the engine loading source); this translates the shape
// into prose; the hover target is the types.xml file itself, so resolve directly by document path
export function getTypeStorageShapeMarkdown(document: vscode.TextDocument, word: string): string | null {
  const shapeLines = describeTypeStorageShape(getTypeStorageShape(document.fileName, word));
  return `**落库形态**:\n${shapeLines.map(line => `- ${line}`).join('\n')}\n\n`;
}

export function describeTypeStorageShape(shape: TypeStorageShape): string[] {
  if (shape.kind === 'builtin') {
    // IDE-DB-001: built-in shapes get a capacity note (specifiable or not / engine default 255 / limit and who validates)
    const capacity = describeBuiltinTypeCapacity(shape.typeName);
    return [
      `主表单列${shape.columnType ? `（\`${shape.columnType}\`）` : ''}`,
      ...(capacity ? [`容量：${capacity}`] : [])
    ];
  }
  if (shape.kind === 'fixedDict') {
    const keys = shape.topLevelKeys.length > 0
      ? `；顶层键各占一列：${shape.topLevelKeys.join('、')}`
      : '';
    return [
      `平铺成列，不成表${keys}`,
      '容量：逐键按其键类型——STRING 键可配长度（未配置引擎默认 255），整型/浮点键为显示宽度，blob 族键不可配'
    ];
  }
  if (shape.kind === 'array') {
    const element = shape.element
      ? `元素落列：${describeTypeStorageElement(shape.element)}`
      : '缺 <of>，元素类型未知';
    return [
      `成子表 \`tbl_<实体>_<属性>\`，元素各占一行；${element}`,
      '容量：逐元素按其元素类型，规则同主表单列'
    ];
  }
  return ['未知类型，引擎装载 types.xml 会失败'];
}

export function describeTypeStorageElement(element: TypeStorageShape): string {
  if (element.kind === 'builtin') {
    return `\`sm_value\`${element.columnType ? `（\`${element.columnType}\`）` : ''}`;
  }
  if (element.kind === 'fixedDict') {
    return element.topLevelKeys.length > 0
      ? `键平铺：${element.topLevelKeys.join('、')}`
      : '键平铺';
  }
  if (element.kind === 'array') {
    return element.element ? '`sm_value`（套更深层子表）' : '`sm_value`';
  }
  return '未知元素类型';
}

// types.xml implementedBy reverse-jump hint (python side): when the cursor is on the referenced symbol,
// show the referencer and landing spot; click-to-jump (F12/Ctrl+click) goes through PythonDefinitionProvider's
// reverse chain; hint and jump share one resolution, not two
export function getImplementedByReverseHover(
  document: vscode.TextDocument,
  position: vscode.Position,
  word: string
): vscode.Hover | null {
  if (!document.fileName.toLowerCase().endsWith('.py')) {
    return null;
  }

  const workspaceRoot = getWorkspaceRootForDocument(document);
  if (!workspaceRoot) {
    return null;
  }

  const reference = findTypesXmlImplementedByReference(workspaceRoot, document.fileName, word);
  if (!reference) {
    return null;
  }

  const markdown = new vscode.MarkdownString();
  markdown.appendMarkdown(`**${word}**\n\n`);
  markdown.appendMarkdown(
    `types.xml 自定义类型 \`${reference.typeName}\` 以 \`implementedBy\` 引用此符号。\n\n`
  );
  markdown.appendMarkdown(
    `F12 / Ctrl+点击 跳回 \`${path.basename(reference.filePath)}\` 第 ${reference.line} 行。`
  );
  return new vscode.Hover(markdown);
}

export function getTypeValueHover(
  document: vscode.TextDocument,
  position: vscode.Position,
  word: string
): vscode.Hover | null {
  if (!isPositionInsideTagValue(document, position, 'Type')) {
    return null;
  }

  const customTypeInfo = findCustomTypeInfo(word, document);
  if (customTypeInfo) {
    return createCustomTypeHover(
      customTypeInfo,
      'Referenced custom type from `types.xml`',
      null,
      resolveUserTypeContractSection(document, customTypeInfo),
      null,
      declarationFullType(document, customTypeInfo)
    );
  }

  const componentPath = findDefinitionFileByCategory(word, 'component', document);
  if (componentPath) {
    return createDefinitionReferenceHover(word, 'Component type', componentPath);
  }

  const entityPath = findEntityDefinitionFile(word, document);
  if (entityPath) {
    const extraLines = getEntityRuntimeHoverLines(document, word);
    return createDefinitionReferenceHover(word, 'Entity type', entityPath, extraLines);
  }

  return null;
}

export function createCustomTypeHover(
  customTypeInfo: NonNullable<ReturnType<typeof findCustomTypeInfo>>,
  summary: string,
  shapeMarkdown: string | null = null,
  contractSection: string | null = null,
  bindingSection: string | null = null,
  // RUST-136 increment 3: declaration body expansion (optional param at the end; existing positional call sites unchanged)
  fullType: string | null = null
): vscode.Hover {
  const markdown = new vscode.MarkdownString();
  markdown.appendMarkdown(`**${customTypeInfo.name}**\n\n`);
  markdown.appendMarkdown(`${summary}\n\n`);
  // RUST-136 increment 3: **Full Type** before **AliasType** (same relative order as the Rust typesXml
  // surface's TypeKind->Full Type->AliasType).
  if (fullType) {
    markdown.appendMarkdown(`**Full Type**: \`${fullType}\`\n\n`);
  }
  markdown.appendMarkdown(`**AliasType**: \`${customTypeInfo.aliasType}\`\n\n`);

  if (customTypeInfo.rawValue && customTypeInfo.rawValue !== customTypeInfo.aliasType) {
    markdown.appendMarkdown(`**Raw**: \`${customTypeInfo.rawValue}\`\n\n`);
  }

  if (customTypeInfo.implementedBy) {
    markdown.appendMarkdown(`**implementedBy**: \`${customTypeInfo.implementedBy}\`\n\n`);
  }

  if (customTypeInfo.pythonFilePath) {
    markdown.appendMarkdown(`**Python**: \`${path.basename(customTypeInfo.pythonFilePath)}\`\n\n`);
  }

  if (customTypeInfo.properties.length > 0) {
    // KSEM-STRUCT-07: implementedBy types — the Properties key holds the transport/storage form
    // (used after the engine restores it via getDictFromObj); the in-memory form is redefined by the implementing class (see the binding section),
    // the title distinguishes the two representations; never treat the implementing object as a TypedDict.
    markdown.appendMarkdown(
      customTypeInfo.implementedBy
        ? '**Properties(传输/存储形式)**:\n'
        : '**Properties**:\n'
    );
    for (const property of customTypeInfo.properties) {
      markdown.appendMarkdown(`- \`${property.name}\`: \`${property.typeName || 'UNKNOWN'}\`\n`);
    }
    if (customTypeInfo.implementedBy) {
      markdown.appendMarkdown(
        '\n内存形式由实现类重定义,下标/访问面以实现类为准(字典键位不适用于内存形式)。\n'
      );
    }
  }

  // KSEM-STRUCT-06: the binding true-shape section (shape / landing spot / reason unknown) comes before the contract section —
  // first where it binds, then what the contract requires.
  if (bindingSection) {
    markdown.appendMarkdown(bindingSection);
  }

  // GEN-DEF-1e item 2 + ruling 1: when user_type has an impl, add the three contract method states and the bidirectional serialization contract
  if (contractSection) {
    markdown.appendMarkdown(contractSection);
  }

  if (shapeMarkdown) {
    markdown.appendMarkdown(shapeMarkdown);
  }

  return new vscode.Hover(markdown);
}

export function createDefinitionReferenceHover(
  name: string,
  summary: string,
  filePath: string,
  extraLines: string[] = []
): vscode.Hover {
  const markdown = new vscode.MarkdownString();
  markdown.appendMarkdown(`**${name}**\n\n`);
  markdown.appendMarkdown(`${summary}\n\n`);
  markdown.appendMarkdown(`**Definition**: \`${path.basename(filePath)}\`\n\n`);

  for (const line of extraLines) {
    markdown.appendMarkdown(`${line}\n\n`);
  }

  return new vscode.Hover(markdown);
}

export function getEntityRegistrationHover(
  document: vscode.TextDocument,
  position: vscode.Position,
  word: string
): vscode.Hover | null {
  if (!document.fileName.endsWith('entities.xml')) {
    return null;
  }

  const ast = parseDefAst(document);
  const root = ast?.root;
  if (!root) {
    return null;
  }

  const offset = document.offsetAt(position);
  const textNode = findTextNodeAtOffset(root, offset);
  const elementNode = textNode?.parent || findDeepestElementAtOffset(root, offset);
  if (!elementNode || elementNode.parent !== root || elementNode.name !== word) {
    return null;
  }

  const defPath = findEntityDefinitionFile(word, document);
  const extraLines = getEntityRuntimeHoverLines(document, word);
  const utypeLine = getEntityUtypeLine(document, word);
  if (utypeLine) {
    extraLines.unshift(utypeLine);
  }
  return createDefinitionReferenceHover(
    word,
    'Entity registration from `entities.xml`',
    defPath || `${word}.def`,
    extraLines
  );
}

// Manifest index line (source-analysis design D3): the engine assigns utype by entities.xml child node order
// (entitydef.cpp:253-265, 2382-2396); the registration snapshot keeps manifest order,
// and the first occurrence position is the index (the engine merges same-name duplicates by first entry; duplicate entries get their own diagnostic).
export function getEntityUtypeLine(
  document: vscode.TextDocument,
  entityName: string
): string | null {
  const workspaceRoot = getWorkspaceRootForDocument(document);
  if (!workspaceRoot) {
    return null;
  }

  const entities = getRegisteredEntities(workspaceRoot);
  const index = entities.findIndex(entity => entity.name === entityName);
  if (index < 0) {
    return null;
  }

  return `**Utype**: \`${index + 1}\`(entities.xml 清单顺序,共 \`${entities.length}\` 个实体)`;
}

// def chain merged presentation (source-analysis design D5 remaining part): hovering the root-level
// <Parent> element in a def document (including its value text) presents the def's inheritance closure on three faces — the Parent chain
// recursion + interfaces/ flattening + components/ attachment, matching the engine's merge semantics
// (entitydef.cpp:890-924, 551-639, 642-771). The engine's loadParentClass shows no
// cycle guard; buildDefChain truncates with visited and says so honestly.
export function getDefChainHover(
  document: vscode.TextDocument,
  position: vscode.Position
): vscode.Hover | null {
  const fileName = document.fileName.toLowerCase();
  if (document.languageId !== 'kbengine-def' && !fileName.endsWith('.def')) {
    return null;
  }

  const ast = parseDefAst(document);
  const root = ast?.root;
  if (!root) {
    return null;
  }

  const offset = document.offsetAt(position);
  const node = findTextNodeAtOffset(root, offset)?.parent
    || findDeepestElementAtOffset(root, offset);
  if (!node || node.parent !== root || node.name !== 'Parent') {
    return null;
  }

  const entityName = path.basename(document.fileName, '.def');
  const info = buildDefChain(document.fileName);
  const describe = (item: { name: string; defPath: string | null }): string =>
    `\`${item.name}\`${item.defPath ? '' : '(def 缺失)'}`;

  const markdown = new vscode.MarkdownString();
  markdown.appendMarkdown(`**${entityName} 的 def 链**(引擎归并口径)\n\n`);
  if (info.parentChain.length > 0) {
    const chainText = info.parentChain.map(describe).join(' → ');
    const cycleNote = info.cycleTruncated ? ';检测到环,已截断' : '';
    markdown.appendMarkdown(`- **Parent 链**: ${chainText}(共 ${info.parentChain.length} 层${cycleNote})\n\n`);
  }
  if (info.interfaces.length > 0) {
    const list = info.interfaces.map(describe).join('、');
    markdown.appendMarkdown(`- **Interfaces 平铺**: ${list}(接口 def 不跟随 Parent)\n\n`);
  }
  if (info.components.length > 0) {
    const list = info.components.map(describe).join('、');
    markdown.appendMarkdown(`- **Components 挂接**: ${list}\n\n`);
  }
  if (info.parentChain.length === 0 && info.interfaces.length === 0 && info.components.length === 0) {
    markdown.appendMarkdown('无 Parent、接口与组件声明。');
  }

  return new vscode.Hover(markdown);
}

// def method parent-chain implementation face (user asked 2026-11-24 "does hover show the inheritance relation of the implementation"):
// hovering a def method declaration presents three things — the signature, the implementation landing spot (own class / nearest declaring ancestor, same
// parent chain as jump), and the inheritance chain. No implementation in the whole chain means this face does not take over (the missing-implementation
// face belongs to the def-method-missing-in-python diagnostic; hover does not compete with it); root-level <Parent> belongs to
// getDefChainHover (runs before this face, and getSymbolNodeInfo cannot get sections for root-level elements — double safety).
// The switch is the same hover.defChain (chain semantics face); no new setting gate.
export function getDefMethodInheritanceHover(
  document: vscode.TextDocument,
  position: vscode.Position
): vscode.Hover | null {
  const fileName = document.fileName.toLowerCase();
  if (document.languageId !== 'kbengine-def' && !fileName.endsWith('.def')) {
    return null;
  }

  const ast = parseDefAst(document);
  const root = ast?.root;
  if (!root) {
    return null;
  }

  const offset = document.offsetAt(position);
  const node = findTextNodeAtOffset(root, offset)?.parent
    || findDeepestElementAtOffset(root, offset);
  const symbolInfo = getSymbolNodeInfo(node);
  if (!symbolInfo) {
    return null;
  }
  const role = METHOD_SECTION_SCRIPT_ROLES[symbolInfo.section];
  if (!role) {
    return null; // Non-method sections (properties / identifiers / loaders etc.) do not take this face
  }

  const methodName = symbolInfo.symbolNode.name;
  const entityName = path.basename(document.fileName, '.def');
  const ownerScript = findEntityScriptFile(entityName, role, document);
  if (!ownerScript) {
    return null; // Missing section script follows the same rule as parity: no verdict, no hover
  }

  const hits = findMethodLocationsInPythonBaseChain(ownerScript, entityName, methodName);
  if (hits.length === 0) {
    return null; // No implementation in the whole chain -> the missing implementation belongs to the diagnostic face
  }

  const workspaceRoot = getWorkspaceRootForDocument(document);
  const nearest = hits[0];
  // pythonBaseChain landing spots are 0-based; display/jump always +1 (same as entityMapping)
  const location = `\`${formatWorkspaceRelativePath(nearest.filePath, workspaceRoot)}:${nearest.line + 1}\``;
  const implText = nearest.filePath === ownerScript
    ? l10nText('implemented in own class `{className}`', { className: nearest.className })
    : l10nText('inherited from `{className}`', { className: nearest.className });

  const markdown = new vscode.MarkdownString();
  markdown.appendMarkdown(
    `**${formatDefMethodSignature(workspaceRoot ?? undefined, methodName, getScalarChildValues(symbolInfo.symbolNode, 'Arg'))}**\n\n`
  );
  markdown.appendMarkdown(`**${l10nText('Implementation')}**: ${implText} — ${location}\n\n`);
  if (hits.length > 1) {
    markdown.appendMarkdown(
      `${l10nText('{count} implementations on the chain, showing the nearest', { count: hits.length })}\n\n`
    );
  }

  // Inheritance chain (self first, declaration-order BFS): only resolved classes form the chain; when all bases are engine built-ins
  // (self only) no chain line is emitted — with no resolved inheritance relation, draw no empty chain.
  const chain = walkPythonBaseChain(ownerScript, entityName);
  if (chain.length >= 2) {
    const chainText = chain.map(link => `\`${link.className}\``).join(' → ');
    markdown.appendMarkdown(`**${l10nText('Inheritance chain')}**: ${chainText}\n`);
  }

  return new vscode.Hover(markdown);
}

export function getRegisteredEntityInfo(
  document: vscode.TextDocument,
  entityName: string
) {
  const workspaceRoot = getWorkspaceRootForDocument(document);
  if (!workspaceRoot) {
    return null;
  }

  return getRegisteredEntities(workspaceRoot).find(entity => entity.name === entityName) || null;
}

export function getEntityRuntimeHoverLines(
  document: vscode.TextDocument,
  entityName: string
): string[] {
  const entityInfo = getRegisteredEntityInfo(document, entityName);
  const runtimeProfile = getEntityRuntimeProfile(entityName, document);
  if (!entityInfo) {
    return [];
  }

  const renderFacet = (
    label: 'Base' | 'Cell' | 'Client',
    facet: ReturnType<typeof getEntityRuntimeProfile> extends infer T
      ? T extends { base: infer F } ? F : never
      : never,
    declaredValue: boolean
  ): string => {
    const state = facet.enabled ? 'enabled' : 'disabled';
    if (facet.declared) {
      return `**${label}**: \`${declaredValue}\` (declared, ${state})`;
    }

    if (facet.scriptExists) {
      return `**${label}**: \`${facet.enabled}\` (inferred from script)`;
    }

    return `**${label}**: \`false\` (not declared, no script)`;
  };

  // Unreachable (batch 62 ruling): entityInfo and runtimeProfile both come from the same workspaceRoot's
  // getRegisteredEntities snapshot; !entityInfo above already early-returned, so profile here is never null.
  /* istanbul ignore start */
  if (!runtimeProfile) {
    return [
      `**Base**: \`${entityInfo.hasBase}\``,
      `**Cell**: \`${entityInfo.hasCell}\``,
      `**Client**: \`${entityInfo.hasClient}\``
    ];
  }
  /* istanbul ignore stop */

  const extraLines = [
    renderFacet('Base', runtimeProfile.base, entityInfo.hasBase),
    renderFacet('Cell', runtimeProfile.cell, entityInfo.hasCell),
    renderFacet('Client', runtimeProfile.client, entityInfo.hasClient),
    `**Runtime**: \`${runtimeProfile.runtimeRoles.join(' / ') || 'None'}\``,
    `**Visibility**: ${runtimeProfile.visibilitySummary}`,
    `**Registration**: ${runtimeProfile.registrationSummary}`
  ];

  if (!runtimeProfile.client.enabled) {
    extraLines.push('**Meaning**: client SDK will not create this entity type on the client side.');
  } else {
    extraLines.push('**Meaning**: client SDK may generate and instantiate this entity type on the client side.');
  }

  return extraLines;
}

// Root-fix order 3: section label hover carries this project's real implementation resolution — a hit gives the actual script path,
// a miss lists every expected location, never a curly-brace template.
export function describeImplementationForHover(
  document: vscode.TextDocument,
  sectionWord: string
): string | null {
  const sectionRoles: Partial<Record<string, Array<'base' | 'cell' | 'client'>>> = {
    Properties: ['base', 'cell', 'client'],
    BaseMethods: ['base'],
    CellMethods: ['cell'],
    ClientMethods: ['client']
  };
  const roles = sectionRoles[sectionWord];
  if (!roles) {
    return null;
  }

  const entityName = path.basename(document.fileName, '.def');
  for (const role of roles) {
    const scriptPath = findEntityScriptFile(entityName, role, document);
    if (scriptPath) {
      return `当前实现:${formatWorkspaceRelativePath(scriptPath, getWorkspaceRootForDocument(document))}`;
    }
  }
  return `未找到实体脚本,期望位置:${describeExpectedScriptPaths(document, entityName, roles).join('、')}`;
}

export function buildSymbolHoverInfo(
  section: KBEngineSectionName,
  symbolNode: DefElementNode
): SymbolHoverInfo {
  const typeNode = getDirectChildElement(symbolNode, 'Type');
  return {
    name: symbolNode.name,
    section,
    type: getScalarChildValue(symbolNode, 'Type'),
    // RUST-136 increment 3: the ARRAY guideline's element type lives in <Type>'s <of> child (attribute-style
    // <of> attribute form does not enter snapshot rawValue; left unexpanded as written, see defFullType's residual case).
    typeOf: getScalarChildValue(typeNode, 'of'),
    flags: getScalarChildValue(symbolNode, 'Flags'),
    defaultValue: getScalarChildValue(symbolNode, 'Default'),
    detailLevel: getScalarChildValue(symbolNode, 'DetailLevel'),
    database: getScalarChildValue(symbolNode, 'DatabaseLength'),
    identifier: getScalarChildValue(symbolNode, 'Identifier'),
    // Engine loading semantics: a Properties field persists only when its text is exactly "true" (case-insensitive),
    // matching databaseSchema's isTruePersistent (loadDefPropertys).
    persistent: getScalarChildValue(symbolNode, 'Persistent')?.trim().toLowerCase() === 'true',
    args: getScalarChildValues(symbolNode, 'Arg'),
    exposed: hasTruthyChildTag(symbolNode, 'Exposed')
  };
}
