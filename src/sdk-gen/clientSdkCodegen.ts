/**
 * KBEngine client entity SDK pure generation logic (SRC-012 split).
 *
 * Separated from clientSdkGenerator.ts (controller: types + I/O + command orchestration): this module only holds
 * language-neutral model parsing, type mapping and per-language emission, never touching vscode/fs/workspace. Pure
 * functions are unit-testable on their own; the hub keeps the existing `from './clientSdkGenerator'` path via re-export.
 */

import {
  getElementText,
  getDirectChildElement,
  getDirectChildElements,
  getDirectChildElementsByName,
  getScalarChildValue,
  getDirectTextNodes,
  hasTruthyChildTag,
  parseDefDocument
} from '../backend/defParser';
import type { DefElementNode } from '../backend/defParser';
import { propertyFlagDomainList } from '../backend/defAnalyzer';
import type { CustomTypeInfo } from '../definitionWorkspace';
import { getReferenceTargetName, parseDefFileSemantics } from '../backend/defRenamer';
import { formatSdkEngineTraceLines, makeSdkEngineTrace } from './sdkGenerationTrace';
import type { SdkEngineTrace } from './sdkGenerationTrace';
import type {
  ClientSdkArgType,
  ClientSdkComponent,
  ClientSdkComponentDefs,
  ClientSdkEntity,
  ClientSdkFixedDictType,
  ClientSdkLanguage,
  ClientSdkMethod,
  ClientSdkProperty,
  ClientSdkTypeMap
} from './clientSdkGenerator';

/** C# output namespace; the Unity client project may change it itself */
export const CLIENT_SDK_CSHARP_NAMESPACE = 'KbEngineClient';
/** Name set covered by the SDK builtin type mapping (union of TS/C#/py keys; IDE-SDK-005 parity face) */
export function listClientSdkBuiltinTypeNames(): string[] {
  return [...new Set([
    ...Object.keys(TS_BUILTIN_TYPES),
    ...Object.keys(CS_BUILTIN_TYPES),
    ...Object.keys(PY_BUILTIN_TYPES)
  ])]
    .sort((left, right) => left.localeCompare(right));
}
/** FIXED_DICT companion file base name (no extension) */
export const CLIENT_SDK_FIXED_DICTS_BASENAME = 'ClientSdkFixedDicts';
/** Component type class companion file base name (no extension; IDE-RUST-006 component slot SDK face) */
export const CLIENT_SDK_COMPONENTS_BASENAME = 'ClientSdkComponents';
/** Engine builtin types → TypeScript */
const TS_BUILTIN_TYPES: Record<string, string> = {
  UINT8: 'number',
  UINT16: 'number',
  UINT32: 'number',
  UINT64: 'bigint',
  INT8: 'number',
  INT16: 'number',
  INT32: 'number',
  INT64: 'bigint',
  FLOAT: 'number',
  DOUBLE: 'number',
  STRING: 'string',
  UNICODE: 'string',
  VECTOR2: '[number, number]',
  VECTOR3: '[number, number, number]',
  VECTOR4: '[number, number, number, number]',
  ENTITYCALL: 'unknown',
  PYTHON: 'unknown',
  PY_DICT: 'unknown',
  PY_TUPLE: 'unknown',
  PY_LIST: 'unknown',
  BLOB: 'unknown'
};
/** Engine builtin types → C# (vectors default to Vector2/3/4, built into Unity; non-Unity projects rename on their own) */
const CS_BUILTIN_TYPES: Record<string, string> = {
  UINT8: 'byte',
  UINT16: 'ushort',
  UINT32: 'uint',
  UINT64: 'ulong',
  INT8: 'sbyte',
  INT16: 'short',
  INT32: 'int',
  INT64: 'long',
  FLOAT: 'float',
  DOUBLE: 'double',
  STRING: 'string',
  UNICODE: 'string',
  VECTOR2: 'Vector2',
  VECTOR3: 'Vector3',
  VECTOR4: 'Vector4',
  ENTITYCALL: 'object',
  PYTHON: 'object',
  PY_DICT: 'object',
  PY_TUPLE: 'object',
  PY_LIST: 'object',
  BLOB: 'object'
};
/** Engine builtin types → Python (zero-dependency skeleton: vectors use tuple generics, no dependency on the KBEngine
 * stubs Vector class; UINT64/INT64 → int, Python 3 int is unbounded with a naturally full exact domain;
 * the divergence from the stubs face PYTHON_BUILTIN_TYPE_ANNOTATIONS is intentional (IDE-AUD-063 py mirror)) */
const PY_BUILTIN_TYPES: Record<string, string> = {
  UINT8: 'int',
  UINT16: 'int',
  UINT32: 'int',
  UINT64: 'int',
  INT8: 'int',
  INT16: 'int',
  INT32: 'int',
  INT64: 'int',
  FLOAT: 'float',
  DOUBLE: 'float',
  STRING: 'str',
  UNICODE: 'str',
  VECTOR2: 'tuple[float, float]',
  VECTOR3: 'tuple[float, float, float]',
  VECTOR4: 'tuple[float, float, float, float]',
  ENTITYCALL: 'Any',
  PYTHON: 'Any',
  PY_DICT: 'dict',
  PY_TUPLE: 'tuple',
  PY_LIST: 'list',
  BLOB: 'bytes'
};
const CLIENT_SDK_TYPE_FALLBACKS: Record<ClientSdkLanguage, string> = {
  typescript: 'unknown',
  csharp: 'object',
  python: 'Any'
};
/** Read `<Type>` per the engine `ARRAY<of>Type</of>` convention: direct text + element type in two slots. */
function readDefTypeNode(typeNode: DefElementNode | undefined): { type: string; elementType: string | null } {
  if (!typeNode) {
    return { type: '', elementType: null };
  }

  const type = getDirectTextNodes(typeNode).map(node => node.text).join('').trim();
  const ofNode = getDirectChildElement(typeNode, 'of');
  if (ofNode) {
    return { type, elementType: getElementText(ofNode).trim() || null };
  }

  return { type, elementType: null };
}

function parseDefDocumentSafely(content: string): ReturnType<typeof parseDefDocument> | null {
  try {
    return parseDefDocument(content);
  } catch {
    return null;
  }
}

/** Parse the SDK generation model from def content. Names come from entities.xml/def file names, not inferred from content.
 * Component slot parsing depends on componentDefs (raw component defs, closure-collected); slots missing a def are skipped
 * (lenient, same convention as the Rust side). */
export function parseClientSdkEntity(
  content: string,
  name: string,
  componentDefs: ClientSdkComponentDefs = {},
  relatedDefs: ClientSdkComponentDefs = {}
): ClientSdkEntity | null {
  const document = parseDefDocumentSafely(content);
  if (!document || !document.root) {
    return null;
  }
  const root = document.root;
  const parent = parseDefFileSemantics(content)?.parentName ?? null;

  const properties: ClientSdkProperty[] = [];
  for (const propertyNode of getDirectChildElements(getDirectChildElement(root, 'Properties'))) {
    const { type, elementType } = readDefTypeNode(getDirectChildElement(propertyNode, 'Type'));
    const flags = getScalarChildValue(propertyNode, 'Flags') ?? '';
    properties.push({
      name: propertyNode.name,
      type,
      elementType,
      flags,
      domains: propertyFlagDomainList(flags)
    });
  }

  const components: ClientSdkComponent[] = [];
  const componentsNode = getDirectChildElement(root, 'Components');
  for (const slot of getDirectChildElements(componentsNode)) {
    const typeName = readSlotTypeName(slot);
    if (!typeName) {
      continue;
    }
    const slotProperties = parseClientSdkComponentProperties(typeName, componentDefs, new Set());
    if (slotProperties !== null) {
      components.push({ slot: slot.name, typeName, properties: slotProperties });
    }
  }

  const clientMethods = readDefMethods(root, 'ClientMethods', false);
  const exposedBaseMethods = readDefMethods(root, 'BaseMethods', true);
  const exposedCellMethods = readDefMethods(root, 'CellMethods', true);

  // KR-AUD-73: the engine loads Interfaces and Parent in order for an entity def, and merges the members of both
  // into the same module (entitydef.cpp:371-372 loadInterfaces → loadParentClass).
  // SDK skeleton mirrors the merge face: own members win (child overrides same-name members), Interfaces before Parent,
  // recursive interface/parent chains; an interface def does not load Parent (KR-AUD-72, entitydef.cpp:611-638).
  const seenProperties = new Set(properties.map(property => property.name));
  const seenClientMethods = new Set(clientMethods.map(method => method.name));
  const seenBaseMethods = new Set(exposedBaseMethods.map(method => method.name));
  const seenCellMethods = new Set(exposedCellMethods.map(method => method.name));
  const visited = new Set<string>([name]);

  const mergeFrom = (defName: string, allowParent: boolean, viaParent: boolean): void => {
    if (visited.has(defName)) {
      return;
    }
    visited.add(defName);
    const defText = relatedDefs[defName];
    if (defText === undefined) {
      return;
    }
    const defDocument = parseDefDocumentSafely(defText);
    if (!defDocument?.root) {
      return;
    }
    const defRoot = defDocument.root;

    for (const propertyNode of getDirectChildElements(getDirectChildElement(defRoot, 'Properties'))) {
      if (seenProperties.has(propertyNode.name)) {
        continue;
      }
      seenProperties.add(propertyNode.name);
      const { type, elementType } = readDefTypeNode(getDirectChildElement(propertyNode, 'Type'));
      const flags = getScalarChildValue(propertyNode, 'Flags') ?? '';
      properties.push({
        name: propertyNode.name,
        type,
        elementType,
        flags,
        domains: propertyFlagDomainList(flags),
        inheritedFrom: defName,
        inheritedViaParent: viaParent || undefined
      });
    }

    const mergeMethods = (
      sectionName: string,
      onlyExposed: boolean,
      bucket: ClientSdkMethod[],
      seen: Set<string>
    ): void => {
      for (const method of readDefMethods(defRoot, sectionName, onlyExposed)) {
        if (seen.has(method.name)) {
          continue;
        }
        seen.add(method.name);
        bucket.push({
          ...method,
          inheritedFrom: defName,
          inheritedViaParent: viaParent || undefined
        });
      }
    };
    mergeMethods('ClientMethods', false, clientMethods, seenClientMethods);
    mergeMethods('BaseMethods', true, exposedBaseMethods, seenBaseMethods);
    mergeMethods('CellMethods', true, exposedCellMethods, seenCellMethods);

    // Inside an interface def, its Interfaces are recursed further (the engine's loadInterfaces re-enters),
    // but its Parent is not recursed (KR-AUD-72: the engine does not call loadParentClass for interface defs)
    for (const iface of getDirectChildElements(getDirectChildElement(defRoot, 'Interfaces'))) {
      const refName = getReferenceTargetName(iface);
      if (refName) {
        mergeFrom(refName, false, viaParent);
      }
    }
    if (allowParent) {
      const defParentNode = getDirectChildElement(defRoot, 'Parent');
      const parentRef = defParentNode ? getReferenceTargetName(defParentNode) : '';
      if (parentRef) {
        mergeFrom(parentRef, true, true);
      }
    }
  };

  for (const iface of getDirectChildElements(getDirectChildElement(root, 'Interfaces'))) {
    const refName = getReferenceTargetName(iface);
    if (refName) {
      mergeFrom(refName, false, false);
    }
  }
  if (parent) {
    mergeFrom(parent, true, true);
  }

  return {
    name,
    parent,
    properties,
    components,
    clientMethods,
    exposedBaseMethods,
    exposedCellMethods
  };
}

/** The component slot's `<Type>` target name: direct text, fall back to the first child element name when text is missing (same as Rust slot_type_name). */
function readSlotTypeName(slot: DefElementNode): string {
  const typeNode = getDirectChildElement(slot, 'Type');
  if (!typeNode) {
    return '';
  }
  const text = getDirectTextNodes(typeNode).map(node => node.text).join('').trim();
  if (text) {
    return text;
  }
  return getDirectChildElements(typeNode)[0]?.name ?? '';
}

/** Component module client-visible properties: own + interfaces + parent classes (under components/) recursed and deduped by name
 * (first wins, i.e. own first); a missing def returns null (the caller skips that slot/that reference). */
function parseClientSdkComponentProperties(
  typeName: string,
  componentDefs: ClientSdkComponentDefs,
  visited: Set<string>
): ClientSdkProperty[] | null {
  const defText = componentDefs[typeName];
  if (defText === undefined) {
    return null;
  }
  const document = parseDefDocumentSafely(defText);
  if (!document?.root) {
    return null;
  }
  visited.add(typeName);
  const out: ClientSdkProperty[] = [];
  const seen = new Set<string>();

  const collectFrom = (def: DefElementNode): void => {
    const propertiesNode = getDirectChildElement(def, 'Properties');
    for (const propertyNode of getDirectChildElements(propertiesNode)) {
      const { type, elementType } = readDefTypeNode(getDirectChildElement(propertyNode, 'Type'));
      const flags = getScalarChildValue(propertyNode, 'Flags') ?? '';
      const domains = propertyFlagDomainList(flags);
      if (domains.includes('client') && !seen.has(propertyNode.name)) {
        seen.add(propertyNode.name);
        out.push({ name: propertyNode.name, type, elementType, flags, domains });
      }
    }
  };
  collectFrom(document.root);

  const interfacesNode = getDirectChildElement(document.root, 'Interfaces');
  for (const iface of getDirectChildElements(interfacesNode)) {
    const refName = getReferenceTargetName(iface);
    if (refName && !visited.has(refName)) {
      const ifaceProps = parseClientSdkComponentProperties(refName, componentDefs, visited);
      if (ifaceProps) {
        for (const property of ifaceProps) {
          if (!seen.has(property.name)) {
            seen.add(property.name);
            out.push(property);
          }
        }
      }
    }
  }
  const parentNode = getDirectChildElement(document.root, 'Parent');
  if (parentNode) {
    const refName = getReferenceTargetName(parentNode);
    if (refName && !visited.has(refName)) {
      const parentProps = parseClientSdkComponentProperties(refName, componentDefs, visited);
      if (parentProps) {
        for (const property of parentProps) {
          if (!seen.has(property.name)) {
            seen.add(property.name);
            out.push(property);
          }
        }
      }
    }
  }
  return out;
}

function readDefMethods(root: DefElementNode, sectionName: string, onlyExposed: boolean): ClientSdkMethod[] {
  const methods: ClientSdkMethod[] = [];
  for (const methodNode of getDirectChildElements(getDirectChildElement(root, sectionName))) {
    if (onlyExposed && !hasTruthyChildTag(methodNode, 'Exposed')) {
      continue;
    }

    methods.push({
      name: methodNode.name,
      // KR-AUD-79: walk each Arg through readDefTypeNode — the ARRAY's <of> child elements are collected too;
      // empty-text Args are dropped as before (same convention as definitionSemantics, kept 1:1)
      argTypes: getDirectChildElementsByName(methodNode, 'Arg')
        .map(argNode => readDefTypeNode(argNode))
        .filter(arg => arg.type !== '')
    });
  }
  return methods;
}

export function isClientVisibleProperty(property: ClientSdkProperty): boolean {
  return property.domains.includes('client');
}

/** Language-neutral type table: builtin tables per language; aliases, FIXED_DICT and project types.xml share one source. */
export function buildClientSdkTypeMap(
  customTypes: ReadonlyArray<CustomTypeInfo>,
  language: ClientSdkLanguage
): ClientSdkTypeMap {
  const aliases = new Map<string, string>();
  const fixedDicts = new Map<string, ClientSdkFixedDictType>();

  for (const customType of customTypes) {
    aliases.set(customType.name, customType.aliasType);
    if (customType.properties.length > 0) {
      fixedDicts.set(customType.name, {
        name: customType.name,
        sourceLine: customType.line,
        properties: customType.properties.map(property => ({
          name: property.name,
          typeName: property.typeName ?? null,
          sourceLine: property.typeLine ?? property.line
        }))
      });
    }
  }

  return {
    builtin: language === 'typescript' ? TS_BUILTIN_TYPES : language === 'python' ? PY_BUILTIN_TYPES : CS_BUILTIN_TYPES,
    aliases,
    fixedDicts,
    fallback: CLIENT_SDK_TYPE_FALLBACKS[language],
    language
  };
}

/** Type name resolution: builtin → FIXED_DICT name → alias recursion → fallback. */
export function resolveClientSdkTypeName(
  typeMap: ClientSdkTypeMap,
  type: string,
  elementType: string | null
): string {
  if (elementType) {
    const inner = resolveClientSdkTypeName(typeMap, elementType, null);
    return typeMap.language === 'python' ? `list[${inner}]` : `${inner}[]`;
  }

  const builtin = typeMap.builtin[type];
  if (builtin !== undefined) {
    return builtin;
  }

  if (typeMap.fixedDicts.has(type)) {
    return type;
  }

  const alias = typeMap.aliases.get(type);
  if (alias && alias !== type && !typeMap.aliases.has(alias)) {
    return resolveClientSdkTypeName(typeMap, alias, null);
  }

  return typeMap.fallback;
}

function resolvePropertyType(typeMap: ClientSdkTypeMap, property: ClientSdkProperty): string {
  return resolveClientSdkTypeName(typeMap, property.type, property.elementType);
}

/** Bare type name without `<of>` (FIXED_DICT fields etc.). */
function resolveNamedType(typeMap: ClientSdkTypeMap, type: string): string {
  return resolveClientSdkTypeName(typeMap, type, null);
}

function resolveArgType(typeMap: ClientSdkTypeMap, arg: ClientSdkArgType): string {
  return resolveClientSdkTypeName(typeMap, arg.type, arg.elementType);
}

function clientVisibleProperties(entity: ClientSdkEntity): ClientSdkProperty[] {
  return entity.properties.filter(isClientVisibleProperty);
}

function usedFixedDictTypes(
  entity: ClientSdkEntity,
  typeMap: ClientSdkTypeMap
): ClientSdkFixedDictType[] {
  const seen = new Set<string>();
  const used: ClientSdkFixedDictType[] = [];

  for (const property of clientVisibleProperties(entity)) {
    const name = property.type;
    if (typeMap.fixedDicts.has(name) && !seen.has(name)) {
      seen.add(name);
      used.push(typeMap.fixedDicts.get(name)!);
    }
  }

  return used;
}

/** FIXED_DICT types referenced by all entities (properties + component slot properties), deduped in types.xml order.
 * Component property references count too (same source as generateClientSdkComponentsFile's imports),
 * avoiding broken imports when a FIXED_DICT companion file is missing for component-property-only references. */
function collectClientSdkFixedDictTypes(
  entities: ReadonlyArray<ClientSdkEntity>,
  typeMap: ClientSdkTypeMap
): ClientSdkFixedDictType[] {
  const seen = new Set<string>();
  const used: ClientSdkFixedDictType[] = [];
  const add = (typeName: string): void => {
    const type = typeMap.fixedDicts.get(typeName);
    if (type && !seen.has(type.name)) {
      seen.add(type.name);
      used.push(type);
    }
  };
  for (const entity of entities) {
    for (const property of clientVisibleProperties(entity)) {
      add(property.type);
    }
    for (const component of entity.components) {
      for (const property of component.properties) {
        add(property.type);
      }
    }
  }
  return used;
}

function toPascalCase(name: string): string {
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/** A def's `<Arg>` has only a type and no name, so number them uniformly as `arg0/arg1…`. */
function formatArgTypes(
  typeMap: ClientSdkTypeMap,
  argTypes: readonly ClientSdkArgType[],
  language: ClientSdkLanguage
): string {
  return argTypes
    .map((arg, index) => {
      const resolved = resolveArgType(typeMap, arg);
      if (language === 'typescript') {
        return `_arg${index}: ${resolved}`;
      }
      if (language === 'python') {
        return `arg${index}: ${resolved}`;
      }
      return `${resolved} arg${index}`;
    })
    .join(', ');
}

function formatArgIds(argTypes: readonly ClientSdkArgType[], underscored: boolean): string {
  return argTypes
    .map((_, index) => `${underscored ? '_' : ''}arg${index}`)
    .join(', ');
}

function defHeader(
  language: ClientSdkLanguage,
  generatedAt: string,
  engineTrace?: SdkEngineTrace
): string[] {
  // The python comment prefix is `#` (replacing the leading `//` segment of GENERATED_HEADER_LINE).
  const comment = language === 'python' ? '#' : '//';
  const headerLine = language === 'python'
    ? '// 由 kode 客户端实体 SDK 生成器生成，手动修改会在下次生成时被覆盖'.replace('//', '#')
    : '// 由 kode 客户端实体 SDK 生成器生成，手动修改会在下次生成时被覆盖';
  const target = language === 'typescript' ? 'TypeScript' : language === 'python' ? 'Python' : 'C#';
  const lines = [
    headerLine,
    `${comment} 目标语言: ${target}`,
    `${comment} 生成时间: ${generatedAt}`
  ];
  // IDE-AUD-063: TS 64-bit integer representation and codec boundary — UINT64/INT64 use bigint to keep the full domain exact,
  // consumer projects need ES2020+; bigint does not go through JSON.stringify, serialization must use a BigInt-aware channel.
  if (language === 'typescript') {
    lines.push('// 64 位整数: UINT64/INT64 → bigint(全精确域);TS 编译目标需 ES2020+;bigint 不进 JSON.stringify,编解码按 BigInt 感知通道实现');
  }
  // Python-side counterpart boundary: int is unbounded with a naturally full exact domain (the py mirror convention of IDE-AUD-063).
  if (language === 'python') {
    lines.push('# 64 位整数: UINT64/INT64 → int(Python 3 int 无界,全精确域,无 bigint 特判)');
  }
  lines.push(...formatSdkEngineTraceLines(engineTrace ?? makeSdkEngineTrace(null)).map(
    line => language === 'python' ? line.replace(/^\/\//, '#') : line
  ));
  lines.push('');
  return lines;
}

function generateTypeScriptEntityFile(
  entity: ClientSdkEntity,
  typeMap: ClientSdkTypeMap,
  generatedAt: string,
  engineTrace?: SdkEngineTrace,
  knownEntities?: ReadonlySet<string>
): string {
  const lines = defHeader('typescript', generatedAt, engineTrace);
  lines.push(`// 实体: ${entity.name}${entity.parent ? ` 父类: ${entity.parent}` : ''}`);
  lines.push('');

  // KR-AUD-73: parent entity within the same SDK generation set → extends (base members carried via inheritance);
  // otherwise parent-chain members are flattened (see the parseClientSdkEntity merge); no extends, to prevent broken imports.
  const extendsName = entity.parent !== null && knownEntities?.has(entity.parent)
    ? entity.parent
    : null;
  const declaredHere = (member: { readonly inheritedViaParent?: boolean }): boolean =>
    extendsName === null || member.inheritedViaParent !== true;

  const used = usedFixedDictTypes(entity, typeMap);
  if (used.length > 0) {
    lines.push(`import { ${used.map(type => type.name).join(', ')} } from './${CLIENT_SDK_FIXED_DICTS_BASENAME}';`);
    lines.push('');
  }
  if (entity.components.length > 0) {
    lines.push(`import { ${entity.components.map(component => component.typeName).join(', ')} } from './${CLIENT_SDK_COMPONENTS_BASENAME}';`);
    lines.push('');
  }
  if (extendsName !== null) {
    lines.push(`import { ${extendsName} } from './${extendsName}';`);
    lines.push('');
  }

  lines.push(`export class ${entity.name}${extendsName !== null ? ` extends ${extendsName}` : ''} {`);
  lines.push(`  /** 实体 id（由 baseapp 分配） */`);
  lines.push(`  public readonly entityId: number;`);

  for (const property of clientVisibleProperties(entity)) {
    if (!declaredHere(property)) {
      continue;
    }
    lines.push('');
    lines.push(`  /** Flags: ${property.flags} */`);
    lines.push(`  public ${property.name}: ${resolvePropertyType(typeMap, property)};`);
  }

  for (const component of entity.components) {
    lines.push('');
    lines.push(`  /** 组件槽: ${component.typeName} */`);
    lines.push(`  public ${component.slot}: ${component.typeName};`);
  }

  lines.push('');
  lines.push(`  public constructor(entityId: number) {`);
  lines.push(`    this.entityId = entityId;`);
  lines.push(`  }`);

  for (const method of entity.clientMethods) {
    if (!declaredHere(method)) {
      continue;
    }
    lines.push('');
    lines.push(`  /** ClientMethods 回调: ${method.name}(${method.argTypes.map(type => resolveArgType(typeMap, type)).join(', ')}) */`);
    const args = formatArgTypes(typeMap, method.argTypes, 'typescript');
    lines.push(`  public ${method.name}(${args}): void {`);
    lines.push(`    // TODO: 实现客户端回调`);
    lines.push(`  }`);
  }

  for (const section of [
    { methods: entity.exposedBaseMethods, label: 'Exposed BaseMethods（客户端可请求）', seam: 'onBaseOutgoing' } as const,
    { methods: entity.exposedCellMethods, label: 'Exposed CellMethods（客户端可请求）', seam: 'onCellOutgoing' } as const
  ]) {
    for (const method of section.methods) {
      if (!declaredHere(method)) {
        continue;
      }
      lines.push('');
      lines.push(`  /** ${section.label}: ${method.name} */`);
      const args = formatArgTypes(typeMap, method.argTypes, 'typescript');
      const callArgs = formatArgIds(method.argTypes, true);
      lines.push(`  public ${section.seam === 'onBaseOutgoing' ? 'baseCall' : 'cellCall'}${toPascalCase(method.name)}(${args}): void {`);
      lines.push(`    this.${section.seam}('${method.name}', [${callArgs}]);`);
      lines.push(`  }`);
    }
  }

  lines.push('');
  lines.push(`  /** 发送接缝: 按客户端插件的 base 调用通道实现 */`);
  lines.push(`  protected onBaseOutgoing(_method: string, _args: unknown[]): void {`);
  lines.push(`  }`);
  lines.push(`  /** 发送接缝: 按客户端插件的 cell 调用通道实现 */`);
  lines.push(`  protected onCellOutgoing(_method: string, _args: unknown[]): void {`);
  lines.push(`  }`);
  lines.push('}');
  lines.push('');

  return lines.join('\n');
}

function generateCSharpEntityFile(
  entity: ClientSdkEntity,
  typeMap: ClientSdkTypeMap,
  generatedAt: string,
  engineTrace?: SdkEngineTrace,
  knownEntities?: ReadonlySet<string>
): string {
  const lines = defHeader('csharp', generatedAt, engineTrace);
  lines.push(`namespace ${CLIENT_SDK_CSHARP_NAMESPACE}`);
  lines.push('{');

  // KR-AUD-73: same as TS — when the parent entity is in the generation set, use the base class list; inherited members are not redeclared.
  const extendsName = entity.parent !== null && knownEntities?.has(entity.parent)
    ? entity.parent
    : null;
  const declaredHere = (member: { readonly inheritedViaParent?: boolean }): boolean =>
    extendsName === null || member.inheritedViaParent !== true;

  const used = usedFixedDictTypes(entity, typeMap);
  lines.push(`  /// <summary>${entity.name} 客户端实体 SDK 骨架${entity.parent ? `（父类 ${entity.parent}）` : ''}${used.length > 0 ? `（固定字典: ${used.map(type => type.name).join(', ')}）` : ''}</summary>`);
  lines.push(`  public class ${entity.name}${extendsName !== null ? ` : ${extendsName}` : ''}`);
  lines.push(`  {`);
  lines.push(`    /// <summary>实体 id（由 baseapp 分配）</summary>`);
  lines.push(`    public long EntityId { get; }`);

  for (const property of clientVisibleProperties(entity)) {
    if (!declaredHere(property)) {
      continue;
    }
    lines.push(`    /// <summary>Flags: ${property.flags}</summary>`);
    lines.push(`    public ${resolvePropertyType(typeMap, property)} ${toPascalCase(property.name)} { get; set; }`);
  }

  for (const component of entity.components) {
    lines.push(`    /// <summary>组件槽: ${component.typeName}</summary>`);
    lines.push(`    public ${component.typeName} ${toPascalCase(component.slot)} { get; set; }`);
  }

  lines.push(`    public ${entity.name}(long entityId)`);
  lines.push(`    {`);
  lines.push(`      EntityId = entityId;`);
  lines.push(`    }`);

  for (const method of entity.clientMethods) {
    if (!declaredHere(method)) {
      continue;
    }
    const args = formatArgTypes(typeMap, method.argTypes, 'csharp');
    lines.push(`    /// <summary>ClientMethods 回调: ${method.name}</summary>`);
    lines.push(`    public virtual void ${toPascalCase(method.name)}(${args})`);
    lines.push(`    {`);
    lines.push(`      // TODO: 实现客户端回调`);
    lines.push(`    }`);
  }

  for (const section of [
    { methods: entity.exposedBaseMethods, prefix: 'BaseCall', seam: 'OnBaseOutgoing' } as const,
    { methods: entity.exposedCellMethods, prefix: 'CellCall', seam: 'OnCellOutgoing' } as const
  ]) {
    for (const method of section.methods) {
      if (!declaredHere(method)) {
        continue;
      }
      const args = formatArgTypes(typeMap, method.argTypes, 'csharp');
      const callArgs = formatArgIds(method.argTypes, false);
      lines.push(`    /// <summary>${section.seam === 'OnBaseOutgoing' ? 'Exposed BaseMethods' : 'Exposed CellMethods'}: ${method.name}</summary>`);
      lines.push(`    public void ${section.prefix}${toPascalCase(method.name)}(${args})`);
      lines.push(`    {`);
      lines.push(`      ${section.seam}("${method.name}", new object[] { ${callArgs} });`);
      lines.push(`    }`);
    }
  }

  lines.push(`    /// <summary>发送接缝: 按客户端插件的 base 调用通道实现</summary>`);
  lines.push(`    protected virtual void OnBaseOutgoing(string method, object[] args)`);
  lines.push(`    {`);
  lines.push(`    }`);
  lines.push(`    /// <summary>发送接缝: 按客户端插件的 cell 调用通道实现</summary>`);
  lines.push(`    protected virtual void OnCellOutgoing(string method, object[] args)`);
  lines.push(`    {`);
  lines.push(`    }`);
  lines.push(`  }`);
  lines.push('}');
  lines.push('');

  return lines.join('\n');
}

/** Python entity skeleton (fallback mirror when Rust is unavailable, same shape as Rust generate_py_entity):
 * annotated class properties (client-visible) + `__init__` (entity_id) + ClientMethods callback stubs +
 * Exposed Base/CellMethods wrappers (the send seam) + seam empty methods. The skeleton has zero dependencies
 * (stdlib only) and e2e tests can import/instantiate it directly; FIXED_DICT/components use relative
 * imports (package-form consumption: client_entities/ as a package). */
function generatePythonEntityFile(
  entity: ClientSdkEntity,
  typeMap: ClientSdkTypeMap,
  generatedAt: string,
  engineTrace?: SdkEngineTrace,
  knownEntities?: ReadonlySet<string>
): string {
  const lines = defHeader('python', generatedAt, engineTrace);
  lines.push(`# 实体: ${entity.name}${entity.parent ? ` 父类: ${entity.parent}` : ''}`);
  lines.push('');
  lines.push('from __future__ import annotations');
  lines.push('');
  lines.push('from typing import Any');

  // KR-AUD-73: same as TS/C# — parent entity in the generation set means inheritance; inherited members are not redeclared.
  const extendsName = entity.parent !== null && knownEntities?.has(entity.parent)
    ? entity.parent
    : null;
  const declaredHere = (member: { readonly inheritedViaParent?: boolean }): boolean =>
    extendsName === null || member.inheritedViaParent !== true;

  const used = usedFixedDictTypes(entity, typeMap);
  if (used.length > 0) {
    lines.push('');
    lines.push(`from .${CLIENT_SDK_FIXED_DICTS_BASENAME} import ${used.map(type => type.name).join(', ')}`);
  }
  if (entity.components.length > 0) {
    lines.push('');
    lines.push(`from .${CLIENT_SDK_COMPONENTS_BASENAME} import ${entity.components.map(component => component.typeName).join(', ')}`);
  }
  if (extendsName !== null) {
    lines.push('');
    lines.push(`from .${extendsName} import ${extendsName}`);
  }
  lines.push('');
  lines.push('');

  lines.push(`class ${entity.name}${extendsName !== null ? `(${extendsName})` : ''}:`);
  const dictNote = used.length > 0 ? `（固定字典: ${used.map(type => type.name).join(', ')}）` : '';
  lines.push(`    """${entity.name} 客户端实体 SDK 骨架${entity.parent ? ` 父类: ${entity.parent}` : ''}${dictNote}"""`);
  lines.push('');
  lines.push('    entity_id: int  # 实体 id（由 baseapp 分配）');

  for (const property of clientVisibleProperties(entity)) {
    if (!declaredHere(property)) {
      continue;
    }
    lines.push('');
    lines.push(`    # Flags: ${property.flags}`);
    lines.push(`    ${property.name}: ${resolvePropertyType(typeMap, property)}`);
  }

  for (const component of entity.components) {
    lines.push('');
    lines.push(`    # 组件槽: ${component.typeName}`);
    lines.push(`    ${component.slot}: ${component.typeName}`);
  }

  lines.push('');
  lines.push('    def __init__(self, entity_id: int) -> None:');
  lines.push('        self.entity_id = entity_id');

  for (const method of entity.clientMethods) {
    if (!declaredHere(method)) {
      continue;
    }
    const argComment = method.argTypes.map(type => resolveArgType(typeMap, type)).join(', ');
    const args = formatArgTypes(typeMap, method.argTypes, 'python');
    const defArgs = args.length === 0 ? 'self' : `self, ${args}`;
    lines.push('');
    lines.push(`    def ${method.name}(${defArgs}) -> None:`);
    lines.push(`        """ClientMethods 回调: ${method.name}(${argComment})"""`);
    lines.push('        # TODO: 实现客户端回调');
  }

  for (const section of [
    { methods: entity.exposedBaseMethods, label: 'Exposed BaseMethods（客户端可请求）', seam: 'on_base_outgoing', prefix: 'base_call_' } as const,
    { methods: entity.exposedCellMethods, label: 'Exposed CellMethods（客户端可请求）', seam: 'on_cell_outgoing', prefix: 'cell_call_' } as const
  ]) {
    for (const method of section.methods) {
      if (!declaredHere(method)) {
        continue;
      }
      const args = formatArgTypes(typeMap, method.argTypes, 'python');
      const defArgs = args.length === 0 ? 'self' : `self, ${args}`;
      const callArgs = formatArgIds(method.argTypes, false);
      lines.push('');
      lines.push(`    def ${section.prefix}${method.name}(${defArgs}) -> None:`);
      lines.push(`        """${section.label}: ${method.name}"""`);
      lines.push(`        self.${section.seam}('${method.name}', [${callArgs}])`);
    }
  }

  lines.push('');
  lines.push('    def on_base_outgoing(self, _method: str, _args: list) -> None:');
  lines.push('        """发送接缝: 按客户端插件的 base 调用通道实现"""');
  lines.push('');
  lines.push('    def on_cell_outgoing(self, _method: str, _args: list) -> None:');
  lines.push('        """发送接缝: 按客户端插件的 cell 调用通道实现"""');
  lines.push('');

  return lines.join('\n');
}

export function generateClientSdkEntityFile(
  entity: ClientSdkEntity,
  language: ClientSdkLanguage,
  typeMap: ClientSdkTypeMap,
  generatedAt: string,
  engineTrace?: SdkEngineTrace,
  knownEntities?: ReadonlySet<string>
): string {
  if (language === 'typescript') {
    return generateTypeScriptEntityFile(entity, typeMap, generatedAt, engineTrace, knownEntities);
  }
  if (language === 'python') {
    return generatePythonEntityFile(entity, typeMap, generatedAt, engineTrace, knownEntities);
  }
  return generateCSharpEntityFile(entity, typeMap, generatedAt, engineTrace, knownEntities);
}

// ---------------------------------------------------------------------------
// IDE-AUD-062: precheck for helper fixed members colliding with business member names.
// The generator emits fixed entityId / onBaseOutgoing / onCellOutgoing (TS) and
// EntityId / OnBaseOutgoing / OnCellOutgoing (C#), plus the baseCall*/cellCall* wrappers;
// when a business property/component slot/ClientMethods callback collides with these fixed names, the output contains duplicate members
// and cannot compile (TS 2300/2687/2717). Policy = reject early before writing to disk and explain why; never silently overwrite.
// ---------------------------------------------------------------------------

/** IDE-AUD-062: one name collision. name = the emitted member name; sources = per-source descriptions. */
export interface ClientSdkMemberConflict {
  readonly entity: string;
  readonly language: ClientSdkLanguage;
  readonly name: string;
  readonly sources: readonly string[];
}

/** IDE-AUD-062: pre-generation rejection; the message names the conflicting entity, language, member and all sources. */
export class ClientSdkMemberConflictError extends Error {
  constructor(conflicts: readonly ClientSdkMemberConflict[]) {
    super(formatClientSdkMemberConflictMessage(conflicts));
    this.name = 'ClientSdkMemberConflictError';
  }
}

/** Collect all emitted members of one entity in the target language (helper fixed + business). Member name → source description. */
function collectEmittedClientSdkMembers(
  entity: ClientSdkEntity,
  language: ClientSdkLanguage
): Map<string, string[]> {
  const members = new Map<string, string[]>();
  const add = (name: string, source: string) => {
    const list = members.get(name);
    if (list) {
      list.push(source);
    } else {
      members.set(name, [source]);
    }
  };

  if (language === 'typescript') {
    add('entityId', '辅助字段 entityId（实体 id）');
    add('onBaseOutgoing', '辅助方法 onBaseOutgoing（发送接缝）');
    add('onCellOutgoing', '辅助方法 onCellOutgoing（发送接缝）');
  } else if (language === 'python') {
    // python skeleton snake_case: helper fixed members entity_id/on_base_outgoing/on_cell_outgoing,
    // wrapper prefixes base_call_/cell_call_ followed by the method's original name (business members always keep the def name unconverted).
    add('entity_id', '辅助字段 entity_id（实体 id）');
    add('on_base_outgoing', '辅助方法 on_base_outgoing（发送接缝）');
    add('on_cell_outgoing', '辅助方法 on_cell_outgoing（发送接缝）');
  } else {
    add('EntityId', '辅助字段 EntityId（实体 id）');
    add('OnBaseOutgoing', '辅助方法 OnBaseOutgoing（发送接缝）');
    add('OnCellOutgoing', '辅助方法 OnCellOutgoing（发送接缝）');
  }

  for (const property of clientVisibleProperties(entity)) {
    const name = language === 'csharp' ? toPascalCase(property.name) : property.name;
    add(name, `业务属性 ${property.name}`);
  }
  for (const component of entity.components) {
    const name = language === 'csharp' ? toPascalCase(component.slot) : component.slot;
    add(name, `组件槽 ${component.slot}`);
  }
  for (const method of entity.clientMethods) {
    const name = language === 'csharp' ? toPascalCase(method.name) : method.name;
    add(name, `ClientMethods 回调 ${method.name}`);
  }
  for (const method of entity.exposedBaseMethods) {
    const name = language === 'typescript'
      ? `baseCall${toPascalCase(method.name)}`
      : language === 'python'
        ? `base_call_${method.name}`
        : `BaseCall${toPascalCase(method.name)}`;
    add(name, `Exposed BaseMethods 包装 ${method.name}`);
  }
  for (const method of entity.exposedCellMethods) {
    const name = language === 'typescript'
      ? `cellCall${toPascalCase(method.name)}`
      : language === 'python'
        ? `cell_call_${method.name}`
        : `CellCall${toPascalCase(method.name)}`;
    add(name, `Exposed CellMethods 包装 ${method.name}`);
  }

  return members;
}

/** Check emitted-member name collisions for an entity group in each target language. Empty = safe to generate; non-empty = must reject early. */
export function findClientSdkMemberConflicts(
  entities: ReadonlyArray<ClientSdkEntity>,
  languages: ReadonlyArray<ClientSdkLanguage>
): ClientSdkMemberConflict[] {
  const conflicts: ClientSdkMemberConflict[] = [];
  for (const entity of entities) {
    for (const language of languages) {
      for (const [name, sources] of collectEmittedClientSdkMembers(entity, language)) {
        if (sources.length > 1) {
          conflicts.push({ entity: entity.name, language, name, sources });
        }
      }
    }
  }
  return conflicts;
}

export function formatClientSdkMemberConflictMessage(
  conflicts: readonly ClientSdkMemberConflict[]
): string {
  const lines = conflicts.map(conflict => {
    const lang = conflict.language === 'typescript'
      ? 'TypeScript'
      : conflict.language === 'python'
        ? 'Python'
        : 'C#';
    return `实体 ${conflict.entity} 的 ${lang} SDK 成员 "${conflict.name}" 由 ${conflict.sources.length} 个来源生成：${conflict.sources.join('、')}`;
  });
  return [
    '客户端实体 SDK 生成已拒绝：辅助成员与业务成员重名。',
    ...lines,
    '请重命名业务成员或调整 SDK 配置后重试。'
  ].join('\n');
}

export function generateClientSdkFixedDictsFile(
  entities: ReadonlyArray<ClientSdkEntity>,
  language: ClientSdkLanguage,
  typeMap: ClientSdkTypeMap,
  generatedAt: string,
  engineTrace?: SdkEngineTrace
): string | null {
  const used = collectClientSdkFixedDictTypes(entities, typeMap);

  if (used.length === 0) {
    return null;
  }

  const lines = defHeader(language, generatedAt, engineTrace);

  if (language === 'typescript') {
    for (const type of used) {
      lines.push(`/** source: types.xml:${type.sourceLine ?? 'unknown'} */`);
      lines.push(`/** ${type.name} FIXED_DICT 别名 */`);
      lines.push(`export interface ${type.name} {`);
      for (const property of type.properties) {
        lines.push(`  /** source: types.xml:${property.sourceLine ?? 'unknown'} */`);
        lines.push(`  ${property.name}: ${property.typeName ? resolveNamedType(typeMap, property.typeName) : 'unknown'};`);
      }
      lines.push('}');
      lines.push('');
    }
  } else if (language === 'python') {
    lines.push('from __future__ import annotations');
    lines.push('');
    lines.push('from dataclasses import dataclass');
    lines.push('');
    lines.push('');
    for (const type of used) {
      lines.push(`# source: types.xml:${type.sourceLine ?? 'unknown'}`);
      lines.push(`# ${type.name} FIXED_DICT 别名`);
      lines.push('@dataclass');
      lines.push(`class ${type.name}:`);
      if (type.properties.length === 0) {
        // A FIXED_DICT with empty Properties also needs a class body placeholder (a bare empty body is an IndentationError).
        lines.push('    pass');
      }
      for (const property of type.properties) {
        lines.push(`    # source: types.xml:${property.sourceLine ?? 'unknown'}`);
        lines.push(`    ${property.name}: ${property.typeName ? resolveNamedType(typeMap, property.typeName) : 'Any'}`);
      }
      lines.push('');
    }
  } else {
    lines.push(`namespace ${CLIENT_SDK_CSHARP_NAMESPACE}`);
    lines.push('{');
    for (const type of used) {
      lines.push(`  // source: types.xml:${type.sourceLine ?? 'unknown'}`);
      lines.push(`  /// <summary>${type.name} FIXED_DICT 别名</summary>`);
      lines.push(`  public class ${type.name}`);
      lines.push(`  {`);
      for (const property of type.properties) {
        lines.push(`    // source: types.xml:${property.sourceLine ?? 'unknown'}`);
        lines.push(`    public ${property.typeName ? resolveNamedType(typeMap, property.typeName) : 'object'} ${toPascalCase(property.name)} { get; set; }`);
      }
      lines.push(`  }`);
    }
    lines.push('}');
    lines.push('');
  }

  return lines.join('\n');
}

/** Component type class companion files (per language; empty references → null, no file produced).
 * Same pattern as the FIXED_DICT companion: one class per component type (client-visible properties). */
export function generateClientSdkComponentsFile(
  entities: ReadonlyArray<ClientSdkEntity>,
  language: ClientSdkLanguage,
  typeMap: ClientSdkTypeMap,
  generatedAt: string,
  engineTrace?: SdkEngineTrace
): string | null {
  const seen = new Set<string>();
  const used: ClientSdkComponent[] = [];
  for (const entity of entities) {
    for (const component of entity.components) {
      if (!seen.has(component.typeName)) {
        seen.add(component.typeName);
        used.push(component);
      }
    }
  }
  if (used.length === 0) {
    return null;
  }

  const lines = defHeader(language, generatedAt, engineTrace);

  if (language === 'typescript') {
    const dictSeen = new Set<string>();
    const fixedNames: string[] = [];
    for (const component of used) {
      for (const property of component.properties) {
        const dict = typeMap.fixedDicts.get(property.type);
        if (dict && !dictSeen.has(dict.name)) {
          dictSeen.add(dict.name);
          fixedNames.push(dict.name);
        }
      }
    }
    if (fixedNames.length > 0) {
      lines.push(`import { ${fixedNames.join(', ')} } from './${CLIENT_SDK_FIXED_DICTS_BASENAME}';`);
      lines.push('');
    }
    for (const component of used) {
      lines.push(`/** 实体组件: ${component.typeName} */`);
      lines.push(`export class ${component.typeName} {`);
      for (const property of component.properties) {
        lines.push(`  /** Flags: ${property.flags} */`);
        lines.push(`  public ${property.name}: ${resolvePropertyType(typeMap, property)};`);
      }
      lines.push('}');
      lines.push('');
    }
  } else if (language === 'python') {
    // FIXED_DICTs referenced by component properties need relative imports (same pattern for py and TS; CS uses namespaces, no import).
    const dictSeen = new Set<string>();
    const fixedNames: string[] = [];
    for (const component of used) {
      for (const property of component.properties) {
        const dict = typeMap.fixedDicts.get(property.type);
        if (dict && !dictSeen.has(dict.name)) {
          dictSeen.add(dict.name);
          fixedNames.push(dict.name);
        }
      }
    }
    lines.push('from __future__ import annotations');
    lines.push('');
    lines.push('from dataclasses import dataclass');
    if (fixedNames.length > 0) {
      lines.push('');
      lines.push(`from .${CLIENT_SDK_FIXED_DICTS_BASENAME} import ${fixedNames.join(', ')}`);
    }
    lines.push('');
    lines.push('');
    for (const component of used) {
      lines.push(`# 实体组件: ${component.typeName}`);
      lines.push('@dataclass');
      lines.push(`class ${component.typeName}:`);
      if (component.properties.length === 0) {
        // Even with no client-visible properties, a class body is still emitted (an empty body is an IndentationError).
        lines.push('    # 无客户端可见属性');
        lines.push('    pass');
      }
      for (const property of component.properties) {
        lines.push(`    # Flags: ${property.flags}`);
        lines.push(`    ${property.name}: ${resolvePropertyType(typeMap, property)}`);
      }
      lines.push('');
    }
  } else {
    lines.push(`namespace ${CLIENT_SDK_CSHARP_NAMESPACE}`);
    lines.push('{');
    for (const component of used) {
      lines.push(`  /// <summary>实体组件: ${component.typeName}</summary>`);
      lines.push(`  public class ${component.typeName}`);
      lines.push('  {');
      for (const property of component.properties) {
        lines.push(`    /// <summary>Flags: ${property.flags}</summary>`);
        lines.push(`    public ${resolvePropertyType(typeMap, property)} ${toPascalCase(property.name)} { get; set; }`);
      }
      lines.push('  }');
    }
    lines.push('}');
    lines.push('');
  }

  return lines.join('\n');
}
