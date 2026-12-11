// KODE-ARCH-001 pure-move split from src/languageProviders.ts (zero behavior change).
import * as vscode from 'vscode';
import { DefDocument, DefElementNode, DefNode, findDeepestElementAtOffset, findTextNodeAtOffset, getDirectChildElements, parseDefDocument } from '../backend/defParser';
import { getOrParseDocumentSync } from '../backend/documentStore';
import { HOVER_ASYNC_BUDGET_MS_DEFAULT } from '../hoverBudget';
export function getLanguageFeatureConfig() {
  const config = vscode.workspace.getConfiguration('kbengine');
  return {
    enableDiagnostics: config.get<boolean>('enableDiagnostics', true),
    enableStructureDiagnostics: config.get<boolean>('enableStructureDiagnostics', true),
    diagnosticsCheckUnknownTypes: config.get<boolean>('diagnostics.checkUnknownTypes', true),
    diagnosticsCheckUnknownFlags: config.get<boolean>('diagnostics.checkUnknownFlags', true),
    diagnosticsCheckUnknownDetailLevels: config.get<boolean>('diagnostics.checkUnknownDetailLevels', true),
    diagnosticsCheckDuplicateDefinitions: config.get<boolean>('diagnostics.checkDuplicateDefinitions', true),
    diagnosticsCheckMissingPropertyFields: config.get<boolean>('diagnostics.checkMissingPropertyFields', true),
    // C-19: the def<->Python method consistency rule. Forward (def has it, Python does not) on by default; reverse
    // (Python has it, def does not) off by default (guards against false positives; still heuristic after skipping engine hooks/dunders).
    checkDefMethodMissingInPython: config.get<boolean>('diagnostics.checkDefMethodMissingInPython', true),
    checkPythonMethodNotInDef: config.get<boolean>('diagnostics.checkPythonMethodNotInDef', false),
    // C-19 delivery (2): the one-click skeleton body (the body of IDE-NAV-014's empty-method generation), pass = empty body default,
    // raise = throwing NotImplementedError.
    methodStubBody: config.get<'pass' | 'raise'>('entity.methodStubBody', 'pass'),
    hoverShowTagDocs: config.get<boolean>('hover.showTagDocs', true),
    hoverShowValueDocs: config.get<boolean>('hover.showValueDocs', true),
    hoverShowSymbolDocs: config.get<boolean>('hover.showSymbolDocs', true),
    // Batch 154 (user orders "every feature needs a config switch, on by default" and "hover also needs config switches, split the
    // features apart"): the hover face gets one independent switch per feature, no single master switch cutting across all
    hoverTypeStorage: config.get<boolean>('hover.typeStorage', true),
    hoverImplementedBy: config.get<boolean>('hover.implementedBy', true),
    hoverEntityRegistration: config.get<boolean>('hover.entityRegistration', true),
    hoverDefChain: config.get<boolean>('hover.defChain', true),
    hoverEventStats: config.get<boolean>('hover.eventStats', true),
    // CREATE-06: createNamespace timeline panel on `__init__` declarations.
    hoverCreateNamespaceTimeline: config.get<boolean>('hover.createNamespaceTimeline', true),
    // C-21: KBEngine Python API doc hover (KBEngine.<api>/lifecycle callbacks/builtin
    // property doc sections), on by default
    hoverApiDocs: config.get<boolean>('hover.apiDocs', true),
    // C-23 (delivery (3)): the KB-001 structured behavior note section (for FIXED_DICT properties / trap-prone APIs, the
    // "symptom + correct posture + basis" bilingual section), on by default
    hoverBehaviorNotes: config.get<boolean>('hover.behaviorNotes', true),
    // CodeLens gets one per provider in the same batch
    codeLensRpc: config.get<boolean>('codeLens.rpc', true),
    codeLensEventCallbacks: config.get<boolean>('codeLens.eventCallbacks', true),
    codeLensProperty: config.get<boolean>('codeLens.property', true),
    // IDE-PROP-001: the property-before-__init__ load hint mirror, same provider as the property access mirror but
    // an independent switch (turning off the access mirror does not turn off the load semantics hint)
    codeLensPropertyInitOrder: config.get<boolean>('codeLens.propertyInitOrder', true),
    codeLensTypesXml: config.get<boolean>('codeLens.typesXml', true),
    codeLensUserTypeSerialization: config.get<boolean>('codeLens.userTypeSerialization', true),
    // KODE-CFG-015: the engine SPI function annotation mirror (method names matching KODE-CFG-012's 36-method
    // table, component roles derived from configuration), an independent switch, on by default
    codeLensEngineSpi: config.get<boolean>('codeLens.engineSpi', true),
    // MRO-CHAIN: the mixin chain execution-order mirror (on the method def declaration line "chain N: A -> B -> C", shown from
    // 2+ definers on), an independent switch, on by default
    codeLensMroChain: config.get<boolean>('codeLens.mroChain', true),
    // CREATE-SITE-001: the entity-creation call-site mirror (on the entityType string literal of
    // KBEngine.createEntity("Swim", ...) family calls, showing the resolved def/script landing and
    // clicking through to it), an independent switch, on by default
    codeLensEntityCreate: config.get<boolean>('codeLens.entityCreate', true),
    // CREATE-SITE-001 reverse face: references from an entity class declaration (python) or its
    // entities.xml row to every KBEngine.<api>(entityType) call site; own independent switch,
    // on by default (per-index-face policy: each new index surface gets its own default-on gate)
    referencesEntityCreate: config.get<boolean>('references.entityCreate', true),
    // Each new entity-script feature gets its own independent switch (user order 2026-10-21: new features all need config switches,
    // on by default). builtinProperties governs builtin property hover + self. completion (the master gate for builtin-property
    // faces; inline inlays pass through it first); receiverSections governs receiver-section filtering
    // (false regresses to the old parsing unaware of sections; parameter/type gates are unaffected);
    // python.builtinTypeInlayHints governs builtin-property inline `: <type>` inlays (double-controlled by the master gate and
    // this key; false means no hint; the provider reads fresh each time, effective on the next render).
    entityBuiltinProperties: config.get<boolean>('entity.builtinProperties', true),
    entityReceiverSections: config.get<boolean>('entity.receiverSections', true),
    entityBuiltinTypeInlayHints: config.get<boolean>('python.builtinTypeInlayHints', true),
    // TYP-ARRAY (type derivation for def property accesses and array element types, the hover face): own-property type
    // hover (container annotations + for/subscript element type derivation) reuses entity.builtinProperties'
    // master gate (the registration face switch for entity-script self.<property> type hover; the package.json registration
    // key; false falls back to the plain hover chain). The inline element inlay face goes through inlayHints.typeData separately.
    // The hover async-chain total budget (user order 2026-10-22 "hover forever loading"): when >0, the def
    // method/receiver/builtin-property async chains each race under a total budget, timing out to an empty hover and logging
    // LogHub (layer name + duration); <=0 turns the budget gate off (existing behavior).
    hoverAsyncBudgetMs: config.get<number>('hover.asyncBudgetMs', HOVER_ASYNC_BUDGET_MS_DEFAULT)
  };
}

export type KBEngineSectionName =
  | 'Parent'
  | 'Interfaces'
  | 'Components'
  | 'Properties'
  | 'BaseMethods'
  | 'CellMethods'
  | 'ClientMethods'
  | 'Volatile';

export const PROPERTY_SECTIONS = new Set<KBEngineSectionName>(['Properties']);

export const METHOD_SECTIONS = new Set<KBEngineSectionName>([
  'BaseMethods',
  'CellMethods',
  'ClientMethods'
]);

export const DEF_SYMBOL_SECTIONS = new Set<KBEngineSectionName>([
  'Properties',
  'BaseMethods',
  'CellMethods',
  'ClientMethods'
]);

export const ALLOWED_TOP_LEVEL_SECTIONS = new Set<KBEngineSectionName>([
  'Parent',
  'Interfaces',
  'Components',
  'Properties',
  'BaseMethods',
  'CellMethods',
  'ClientMethods',
  'Volatile'
]);

export const TAG_HOVER_DOCS: Record<string, { detail: string; documentation: string }> = {
  root: {
    detail: 'KBEngine 实体定义根节点',
    documentation: '`.def` 文件的根标签。源码会在该节点下读取 `Properties`、方法区块和 `DetailLevels` 等实体定义信息。'
  },
  Properties: {
    detail: '玩家属性',
    documentation: '实体属性区块。字段可通过 `Persistent` 开启自动存储,`Flags` 决定同步范围;字段名可跳转到实体脚本的类实现(悬停时下方给出本工程的真实解析路径)。'
  },
  BaseMethods: {
    detail: 'BaseApp 方法(可远程调用)',
    documentation: 'BaseApp 上的方法。带 `<Exposed>true</Exposed>` 时客户端可以直接请求该方法。方法名可跳转到 scripts/base/<实体>.py 的 `def` 实现。'
  },
  CellMethods: {
    detail: 'CellApp 方法(可远程调用)',
    documentation: 'CellApp 上的方法。带 `<Exposed>true</Exposed>` 时客户端可以直接请求该方法。方法名可跳转到 scripts/cell/<实体>.py 的 `def` 实现。'
  },
  ClientMethods: {
    detail: '客户端回调方法',
    documentation: '服务端回调客户端的方法:引擎把这里的声明下发给客户端实体脚本实现。方法名可跳转到 scripts/client/<实体>.py 或官方模板 scripts/bots/<实体>.py(BotsApp)的 `def` 实现。'
  },
  DetailLevels: {
    detail: '细节等级区块',
    documentation: '源码通过 `<DetailLevels>` 读取 `NEAR`、`MEDIUM`、`FAR` 三档同步细节配置，每档都要求同时提供 `<radius>` 和 `<hyst>`。'
  },
  Type: {
    detail: '类型声明标签',
    documentation: '用于声明属性类型、方法参数类型或容器内部元素类型，例如 `UINT32`、`VECTOR3`、`ARRAY<of>UINT8</of>`。'
  },
  Arg: {
    detail: '方法参数标签',
    documentation: '用于声明方法参数类型。只应出现在 `BaseMethods`、`CellMethods`、`ClientMethods` 的方法节点内。'
  },
  Flags: {
    detail: '属性同步/存储标志标签',
    documentation: '用于描述属性的存储位置和同步范围，例如 `BASE`、`CELL_PUBLIC`、`OWN_CLIENT`。'
  },
  Default: {
    detail: '默认值标签',
    documentation: '用于声明属性的默认值。字符串、数字和布尔值都可以在这里配置。'
  },
  Persistent: {
    detail: '持久化标签',
    documentation: '用于声明属性是否持久化到数据库。源码按 `true` 识别为启用。'
  },
  Identifier: {
    detail: '标识字段标签',
    documentation: '用于标记属性是否作为索引键。源码按 `true` 识别为启用。'
  },
  Index: {
    detail: '索引类型标签',
    documentation: '用于声明属性的索引类型，源码会读取并转为大写。'
  },
  DatabaseLength: {
    detail: '数据库长度标签',
    documentation: '用于声明属性在数据库中的长度限制，对应源码中的 `DatabaseLength`。'
  },
  DetailLevel: {
    detail: '细节级别标签',
    documentation: '用于定义属性同步细节等级，可选值为 `NEAR`、`MEDIUM`、`FAR`。'
  },
  of: {
    detail: '容器元素类型标签',
    documentation: '用于 `ARRAY` 的内部类型声明，引擎源码读取 `<of>` 子节点作为元素类型。'
  },
  radius: {
    detail: '细节等级半径标签',
    documentation: '用于 `DetailLevels` 的 `NEAR`、`MEDIUM`、`FAR` 节点内，源码会读取其数值作为该档位半径。'
  },
  hyst: {
    detail: '细节等级迟滞标签',
    documentation: '用于 `DetailLevels` 的 `NEAR`、`MEDIUM`、`FAR` 节点内，源码会读取其数值作为该档位迟滞。'
  },
  Utype: {
    detail: '显式 Utype 标签',
    documentation: '用于显式指定属性或方法的 Utype；未提供时由引擎自动分配。'
  },
  Exposed: {
    detail: '暴露方法标签',
    documentation: '用于 Base/Cell 方法，表示该方法允许远端调用。'
  },
  FIXED_DICT: {
    detail: '固定字典容器',
    documentation: 'KBEngine 容器类型之一。在当前引擎版本中仅支持于 `scripts/entity_defs/types.xml` 内以别名声明(需 `<Properties>` 子节点)，`.def` 属性通过别名引用；引擎不解析 `.def` 属性内联的 `FIXED_DICT`。'
  }
};

Object.assign(TAG_HOVER_DOCS, {
  Parent: {
    detail: '父类区块',
    documentation: '对应 KBEngine 的 `loadParentClass`，用于声明当前实体或组件继承的父定义。'
  },
  Interfaces: {
    detail: '接口区块',
    documentation: '对应 KBEngine 的 `loadInterfaces`，用于组合 `entity_defs/interfaces/*.def` 中的接口定义。'
  },
  Components: {
    detail: '组件区块',
    documentation: '对应 KBEngine 的 `loadComponents`，用于声明当前实体挂载的组件属性及其组件定义类型。'
  },
  Interface: {
    detail: '接口引用标签',
    documentation: '在 `<Interfaces>` 下使用，写成 `<interface>SomeInterface</interface>`（或 Interface/type/Type 拼写，引擎按四拼写精确比对装载），KBEngine 会到 `entity_defs/interfaces/SomeInterface.def` 加载定义；直接以接口名作标签（如 `<SomeInterface/>`）引擎会静默跳过。'
  },
  Volatile: {
    detail: '易变同步区块',
    documentation: '对应 KBEngine 的 `loadVolatileInfo`，用于配置 position、yaw、pitch、roll 等实时同步参数。'
  }
});

export function visitElementNodes(node: DefElementNode, visitor: (node: DefElementNode) => void): void {
  visitor(node);

  for (const child of getDirectChildElements(node)) {
    visitElementNodes(child, visitor);
  }
}

export function getNodeValue(node: DefElementNode): string {
  return documentTextSlice(node).trim();
}

export function documentTextSlice(node: DefElementNode): string {
  return node.children
    .filter((child): child is Exclude<DefNode, DefElementNode> => child.kind === 'text')
    .map(child => child.text)
    .join('');
}

export function pushDiagnosticForNodeValue(
  document: vscode.TextDocument,
  diagnosticsList: vscode.Diagnostic[],
  node: DefElementNode,
  value: string,
  message: string,
  severity: vscode.DiagnosticSeverity,
  code?: string | number
): void {
  const offset = document.getText().indexOf(value, node.contentStart);
  const range = offset >= 0 && offset <= node.contentEnd
    ? new vscode.Range(
        document.positionAt(offset),
        document.positionAt(offset + value.length)
      )
    : createNodeValueRange(document, node);

  const diagnostic = new vscode.Diagnostic(range, message, severity);
  if (code !== undefined) {
    diagnostic.code = code;
  }
  diagnosticsList.push(diagnostic);
}

export function createNodeRange(document: vscode.TextDocument, node: DefElementNode): vscode.Range {
  return new vscode.Range(
    document.positionAt(node.tagStart),
    document.positionAt(node.closeTagEnd)
  );
}

export function createNodeValueRange(document: vscode.TextDocument, node: DefElementNode): vscode.Range {
  return new vscode.Range(
    document.positionAt(node.contentStart),
    document.positionAt(node.contentEnd)
  );
}

export function getSectionLabel(section: KBEngineSectionName): string {
  if (section === 'Parent') {
    return '父类区块';
  }

  if (section === 'Interfaces') {
    return '接口区块';
  }

  if (section === 'Components') {
    return '组件区块';
  }

  if (section === 'Properties') {
    return '属性区块';
  }

  if (section === 'Volatile') {
    return '易变同步区块';
  }

  return '方法区块';
}

export type CustomTypeResolutionStatus =
  | 'resolved'
  | 'missingTypeRegistration'
  | 'missingPythonFile'
  | 'unverifiable';

export interface CustomTypeResolution {
  status: CustomTypeResolutionStatus;
}

export function parseDefAst(document: vscode.TextDocument): DefDocument | null {
  const fileName = document.fileName.toLowerCase();
  if (!(
    document.languageId === 'kbengine-def'
    || fileName.endsWith('.def')
    || fileName.endsWith('types.xml')
    || fileName.endsWith('entities.xml')
  )) {
    return null;
  }

  // PR2 snapshot wiring: the same version parses once (documentStore's versioned cache, namespace
  // 'def-ast'); diagnostics/hover/definition and other call faces share the same result. A stand-in without a version
  // (some tests) does not cache, behaving like the previous parse-per-call.
  try {
    return getOrParseDocumentSync(
      document,
      text => parseDefDocument(text),
      'def-ast'
    ).result;
  } catch {
    return null;
  }
}

export function toSectionName(name: string): KBEngineSectionName | null {
  switch (name) {
    case 'Parent':
    case 'Interfaces':
    case 'Components':
    case 'Properties':
    case 'BaseMethods':
    case 'CellMethods':
    case 'ClientMethods':
    case 'Volatile':
      return name;
    default:
      return null;
  }
}

export function getDefNodeAtPosition(document: vscode.TextDocument, position: vscode.Position): DefNode | null {
  const ast = parseDefAst(document);
  if (!ast?.root) {
    return null;
  }

  const offset = document.offsetAt(position);
  const textNode = findTextNodeAtOffset(ast.root, offset);
  if (textNode) {
    return textNode;
  }

  return findDeepestElementAtOffset(ast.root, offset);
}

export function getDefNodeAtWord(document: vscode.TextDocument, position: vscode.Position, word: string): DefNode | null {
  // Unreachable (batch 62 verdict): all four call faces (hover/definition/callHierarchy/method implementations) first take
  // the word with the same /\w+/ rule on the same document+position and pass it through unchanged, so range always exists with
  // text === word; the two fallback arms have no trigger path on these call faces.
  const range = document.getWordRangeAtPosition(position, /\w+/);
  /* istanbul ignore start */
  if (!range) {
    return getDefNodeAtPosition(document, position);
  }
  /* istanbul ignore stop */

  const text = document.getText(range);
  /* istanbul ignore start */
  if (text !== word) {
    return getDefNodeAtPosition(document, position);
  }
  /* istanbul ignore stop */

  return getDefNodeAtPosition(document, range.start);
}

export function getSymbolNodeInfo(
  node: DefNode | null | undefined
): { section: KBEngineSectionName; symbolNode: DefElementNode } | null {
  if (!node) {
    return null;
  }

  let current: DefElementNode | null = node.kind === 'element' ? node : node.parent;

  while (current) {
    const sectionNode = current.parent;
    const sectionName = toSectionName(sectionNode?.name || '');
    if (sectionNode && sectionName && DEF_SYMBOL_SECTIONS.has(sectionName)) {
      return {
        section: sectionName,
        symbolNode: current
      };
    }
    current = current.parent;
  }

  return null;
}

export function isOffsetInsideNodeValue(node: DefElementNode, offset: number): boolean {
  return offset >= node.contentStart && offset <= node.contentEnd;
}

/** Element full span: open tag head to close tag tail; selfClosing (no close tag) to the open tag tail */
export function elementFullRange(document: vscode.TextDocument, node: DefElementNode): vscode.Range {
  return new vscode.Range(
    document.positionAt(node.tagStart),
    document.positionAt(node.selfClosing ? node.tagEnd : node.closeTagEnd)
  );
}

/** The span of the open tag containing the name (selectionRange always within range) */
export function elementTagRange(document: vscode.TextDocument, node: DefElementNode): vscode.Range {
  return new vscode.Range(
    document.positionAt(node.tagStart),
    document.positionAt(node.tagEnd)
  );
}
