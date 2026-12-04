/**
 * The new-entity wizard's pure content-building face (GEN-DEF-2).
 *
 * It owns only the pure computation of "input -> text" and "project template
 * overrides" — zero vscode dependency, zero IO; the transactional faces
 * (writing/registration/rollback) are the interaction flow's job in
 * codeGenerator.ts.
 *
 * Engine conventions (reconciled against kbengine-demo-assets on a real
 * machine; never change from memory):
 *  - Entity scripts split per segment into files: scripts/base/<Name>.py /
 *    scripts/cell/<Name>.py / scripts/client/<Name>.py; the class name must
 *    match the entity name verbatim (no Cell/Base suffix).
 *  - base/cell segment classes extend KBEngine.Entity; __init__ calls
 *    KBEngine.Entity.__init__(self) first.
 *  - onTimer(id, userArg) is a script hook (paired with addTimer), not a def
 *    method — never write it into a def.
 *  - onWriteToDB(self, cellData) is a base-segment hook; the parameter is the
 *    engine's internal snapshot dict (cellDataDict_, the last backup writeback
 *    or the default value, not the self.cellData attribute), the last change
 *    point before persisting (mutated fields go straight into the serialization
 *    that follows).
 *  - The cellapp-side same-named callback takes 0 arguments (the engine
 *    dispatches different arguments per process for same-named callbacks); this
 *    wizard generates the hook only in the base segment, naturally avoiding the
 *    dual-signature trap (never hand-add it to the cell segment).
 *  - A def property's Flags decide the visible segment (BASE/CELL_PUBLIC/
 *    ALL_CLIENTS etc.); Persistent=false means a TEMP property (not persisted).
 *  - ARRAY inline: <Type> ARRAY <of> element type </of> </Type>; FIXED_DICT can
 *    only reference types.xml named types (no inlining); without implementedBy
 *    the default serialization is used and it still loads.
 */

export type EntityWizardPart = 'base' | 'cell' | 'client';

export type EntityPropertyTemplate = 'simple' | 'fixedArray' | 'fixedDict';

/** The new-entity wizard input (pure data, no vscode handles) */
export interface NewEntityWizardInput {
  name: string;
  hasBase: boolean;
  hasCell: boolean;
  /** Client existence (entities.xml hasClient) */
  hasClient: boolean;
  /** Whether to generate the client stub (only meaningful when hasClient) */
  generateClientStub: boolean;
  propertyTemplate: EntityPropertyTemplate;
  /** The optional parent entity (generates the <Parent> declaration; empty means it is not written) */
  parent?: string;
  description?: string;
}

/** Project-level template overrides (.kode/templates/); per-file, with a fallback to the builtin when absent */
export interface EntityWizardTemplateOverrides {
  def?: string;
  base?: string;
  cell?: string;
  client?: string;
}

/** The template file name (relative to .kode/templates/) */
export const ENTITY_WIZARD_TEMPLATE_FILES = {
  def: 'new-entity.def',
  base: 'new-entity.base.py',
  cell: 'new-entity.cell.py',
  client: 'new-entity.client.py'
} as const;

/** The types.xml named-type name referenced by the FIXED_DICT property template (the entity name prefixes it to prevent cross-entity name collisions) */
export function fixedDictTypeName(entityName: string): string {
  return `${entityName}State`;
}

/** Generates the entities.xml registration fragment (isomorphic to the existing generateEntityRegistration; attribute order hasCell/hasBase/hasClient) */
export function buildNewEntityRegistration(input: NewEntityWizardInput): string {
  return `  <${input.name} hasCell="${input.hasCell}" hasBase="${input.hasBase}" hasClient="${input.hasClient}" />`;
}

/**
 * Generates the types.xml named-type definition matching the FIXED_DICT
 * property template. No implementedBy (the default serialization; the engine
 * loads it directly); used only when propertyTemplate='fixedDict'.
 */
export function buildFixedDictTypeDefinition(input: NewEntityWizardInput): string {
  const typeName = fixedDictTypeName(input.name);
  const lines: string[] = [];
  lines.push(`\t<${typeName}>`);
  lines.push('\t\tFIXED_DICT');
  lines.push('\t\t<Properties>');
  lines.push('\t\t\t<value>');
  lines.push('\t\t\t\t<Type> UINT32 </Type>');
  lines.push('\t\t\t</value>');
  lines.push('\t\t</Properties>');
  lines.push(`\t</${typeName}>`);
  return lines.join('\n');
}

/** Fixed boilerplate properties (the def skeleton's common CELL_DATA examples + a TEMP property) */
function commonPropertyLines(indent: string): string[] {
  return [
    `${indent}<name>`,
    `${indent}\t<Type> STRING </Type>`,
    `${indent}\t<Flags> BASE_AND_CLIENT </Flags>`,
    `${indent}\t<Persistent> true </Persistent>`,
    `${indent}\t<DatabaseLength> 64 </DatabaseLength>`,
    `${indent}</name>`,
    `${indent}<hp>`,
    `${indent}\t<Type> UINT32 </Type>`,
    `${indent}\t<Flags> ALL_CLIENTS </Flags>`,
    `${indent}</hp>`,
    // KR-AUD-69: position/direction/spaceID are engine-restricted properties
    // (ENTITY_LIMITED_PROPERTYS, provided automatically by the Entity base class); declaring them in a def makes the engine
    // refuse to load; boilerplate must never generate them (matching defAnalyzer's restricted-name check).
    // TEMP property: Persistent=false, lost on server restart
    `${indent}<tempState>`,
    `${indent}\t<Type> UINT32 </Type>`,
    `${indent}\t<Flags> CELL_PRIVATE </Flags>`,
    `${indent}\t<Persistent> false </Persistent>`,
    `${indent}</tempState>`
  ];
}

/** Property template examples (inline def property lines; FIXED_DICT references named types) */
function templatePropertyLines(
  input: NewEntityWizardInput,
  indent: string
): string[] {
  const lines: string[] = [];
  switch (input.propertyTemplate) {
    case 'fixedArray':
      lines.push(`${indent}<skillIds>`);
      lines.push(`${indent}\t<Type>`);
      lines.push(`${indent}\t\tARRAY`);
      lines.push(`${indent}\t\t<of> UINT32 </of>`);
      lines.push(`${indent}\t</Type>`);
      lines.push(`${indent}\t<Flags> BASE </Flags>`);
      lines.push(`${indent}\t<Persistent> true </Persistent>`);
      lines.push(`${indent}</skillIds>`);
      break;
    case 'fixedDict':
      lines.push(`${indent}<state>`);
      lines.push(`${indent}\t<Type> ${fixedDictTypeName(input.name)} </Type>`);
      lines.push(`${indent}\t<Flags> CELL_PUBLIC </Flags>`);
      lines.push(`${indent}\t<Persistent> true </Persistent>`);
      lines.push(`${indent}</state>`);
      break;
    case 'simple':
    default:
      lines.push(`${indent}<level>`);
      lines.push(`${indent}\t<Type> UINT32 </Type>`);
      lines.push(`${indent}\t<Flags> BASE_AND_CLIENT </Flags>`);
      lines.push(`${indent}\t<Persistent> true </Persistent>`);
      lines.push(`${indent}</level>`);
      break;
  }
  return lines;
}

/** Generates the .def file content (the new-entity wizard's criteria) */
export function buildNewEntityDefContent(
  input: NewEntityWizardInput,
  generatedAt = new Date().toISOString()
): string {
  const lines: string[] = [];
  lines.push('<!DOCTYPE entity>');
  lines.push('<!--');
  lines.push(`  实体: ${input.name}`);
  if (input.description) {
    lines.push(`  描述: ${input.description}`);
  }
  lines.push(`  生成时间: ${generatedAt}`);
  lines.push('-->');
  lines.push('');
  lines.push('<root>');
  lines.push('');
  if (input.parent) {
    lines.push('  <Parent>');
    lines.push(`    <${input.parent}/>`);
    lines.push('  </Parent>');
    lines.push('');
  }
  lines.push('  <Properties>');
  lines.push('    <!-- 常用示例属性 -->');
  lines.push(...commonPropertyLines('    '));
  lines.push('    <!-- 属性模板示例 -->');
  lines.push(...templatePropertyLines(input, '    '));
  lines.push('  </Properties>');
  lines.push('');
  lines.push('</root>');
  return lines.join('\n');
}

/**
 * Returns the container properties a segment needs None guards for (only the
 * ARRAY/FIXED_DICT shapes, matching GEN-DEF-1's criteria: simple types get no
 * guard). A guard appears only in the property's Flags-domain segment:
 * skillIds (BASE) -> the base segment; state (CELL_PUBLIC) -> the cell
 * segment; other segments never reference the property, and generating a
 * guard there would blow up on a missing self.<prop> — never generate
 * cross-domain.
 */
export function containerGuardProperties(
  input: NewEntityWizardInput,
  part: EntityWizardPart
): Array<{ name: string; empty: string }> {
  const guards: Array<{ name: string; empty: string }> = [];
  if (input.propertyTemplate === 'fixedArray' && part === 'base') {
    guards.push({ name: 'skillIds', empty: '[]' });
  } else if (input.propertyTemplate === 'fixedDict' && part === 'cell') {
    guards.push({ name: 'state', empty: '{}' });
  }
  return guards;
}

/** Generates one segment's entity script (class name = entity name, extending KBEngine.Entity) */
export function buildEntityPartPythonContent(
  input: NewEntityWizardInput,
  part: EntityWizardPart,
  generatedAt = new Date().toISOString()
): string {
  const lines: string[] = [];
  lines.push('# -*- coding: utf-8 -*-');
  lines.push('#');
  lines.push(`# ${input.name} (${part} 段)`);
  lines.push(`# 生成时间: ${generatedAt}`);
  lines.push('#');
  lines.push('');
  lines.push('import KBEngine');
  lines.push('');
  lines.push('');
  lines.push(`class ${input.name}(KBEngine.Entity):`);
  lines.push('');
  lines.push('\tdef __init__(self):');
  lines.push('\t\tKBEngine.Entity.__init__(self)');
  for (const guard of containerGuardProperties(input, part)) {
    lines.push(`\t\tif self.${guard.name} is None:`);
    lines.push(`\t\t\tself.${guard.name} = ${guard.empty}`);
  }
  lines.push('');

  // onTimer: a script hook (paired with addTimer), not a def method
  lines.push('\tdef onTimer(self, id, userArg):');
  lines.push('\t\t"""');
  lines.push('\t\tKBEngine method.');
  lines.push('\t\t使用 addTimer 后, 当时间到达则该接口被调用');
  lines.push('\t\t@param id: addTimer 的返回值 ID');
  lines.push('\t\t@param userArg: addTimer 最后一个参数所给入的数据');
  lines.push('\t\t"""');
  lines.push('\t\tpass');
  lines.push('');

  if (part === 'base') {
    // base segment: onWriteToDB(self, cellData) — the parameter is the engine's internal snapshot dict (not
    // the self.cellData attribute; the attribute is deleted after onGetCell); the cellapp same-named callback takes 0 args —
    // never hand-add this hook to the cell segment.
    lines.push('\tdef onWriteToDB(self, cellData):');
    lines.push('\t\t"""');
    lines.push('\t\tKBEngine method.');
    lines.push('\t\t入库前最后变更点: cellData 是引擎内部快照 dict (最后一次备份');
    lines.push('\t\t回写或默认值, 不是 self.cellData 属性), 此处修改直接进序列化。');
    lines.push('\t\t仅当脚本无 cell 面时为 None; 循环内调用 writeToDB 会无限递归。');
    lines.push('\t\t"""');
    lines.push('\t\tpass');
    lines.push('');
  } else if (part === 'cell') {
    lines.push('\tdef onEnterWorld(self):');
    lines.push('\t\t"""');
    lines.push('\t\tKBEngine method.');
    lines.push('\t\t进入世界时调用(仅 Cell 段实体)。');
    lines.push('\t\t"""');
    lines.push('\t\tpass');
    lines.push('');
    lines.push('\tdef onLeaveWorld(self):');
    lines.push('\t\t"""');
    lines.push('\t\tKBEngine method.');
    lines.push('\t\t离开世界时调用(仅 Cell 段实体)。');
    lines.push('\t\t"""');
    lines.push('\t\tpass');
    lines.push('');
  } else {
    lines.push('\tdef onClientEnabled(self):');
    lines.push('\t\t"""');
    lines.push('\t\tKBEngine method.');
    lines.push('\t\t该 entity 被正式激活为可使用, 此时已建立 client 对应实体。');
    lines.push('\t\t"""');
    lines.push('\t\tpass');
    lines.push('');
  }

  return lines.join('\n');
}

/**
 * Applies the project template's placeholders. Placeholders: {{Name}} /
 * {{ClassName}} (class name = entity name). Unrecognized placeholders stay
 * verbatim (never silently swallowed, so project authors can spot typos).
 */
export function applyEntityTemplatePlaceholders(text: string, name: string): string {
  return text
    .replace(/\{\{Name\}\}/g, name)
    .replace(/\{\{ClassName\}\}/g, name);
}

/**
 * Resolves the project-level template overrides under .kode/templates/.
 * readFile is injected (returning null means absent); missing entries
 * default to undefined (falling back to the builtin).
 */
export function resolveEntityWizardTemplateOverrides(
  workspaceRoot: string,
  readFile: (absolutePath: string) => string | null
): EntityWizardTemplateOverrides {
  const join = (relative: string) => `${workspaceRoot}/.kode/templates/${relative}`;
  const overrides: EntityWizardTemplateOverrides = {};
  for (const part of ['def', 'base', 'cell', 'client'] as const) {
    const content = readFile(join(ENTITY_WIZARD_TEMPLATE_FILES[part]));
    if (content !== null) {
      overrides[part] = content;
    }
  }
  return overrides;
}

/**
 * The script segments this input needs to write (by engine convention:
 * hasBase -> base, hasCell -> cell, hasClient&&generateClientStub ->
 * client).
 */
export function entityWizardPartsToGenerate(input: NewEntityWizardInput): EntityWizardPart[] {
  const parts: EntityWizardPart[] = [];
  if (input.hasBase) parts.push('base');
  if (input.hasCell) parts.push('cell');
  if (input.hasClient && input.generateClientStub) parts.push('client');
  return parts;
}

/**
 * Builds one segment's script content; project template overrides win
 * (placeholder substitution), otherwise the builtin.
 */
export function buildEntityPartContent(
  input: NewEntityWizardInput,
  part: EntityWizardPart,
  overrides: EntityWizardTemplateOverrides,
  generatedAt = new Date().toISOString()
): string {
  const template = overrides[part];
  if (template !== undefined) {
    return applyEntityTemplatePlaceholders(template, input.name);
  }
  return buildEntityPartPythonContent(input, part, generatedAt);
}

/**
 * Builds the def content; project template overrides win, otherwise the
 * builtin.
 */
export function buildEntityDefContent(
  input: NewEntityWizardInput,
  overrides: EntityWizardTemplateOverrides,
  generatedAt = new Date().toISOString()
): string {
  if (overrides.def !== undefined) {
    return applyEntityTemplatePlaceholders(overrides.def, input.name);
  }
  return buildNewEntityDefContent(input, generatedAt);
}
