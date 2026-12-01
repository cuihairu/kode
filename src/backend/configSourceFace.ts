/**
 * KSEM-CFG-06 configuration source face (pure core, zero vscode dependency).
 *
 * Acceptance (todo.md SEM-036, formerly KSEM-CFG-06): jumping from a config key in code lands on the effective
 * value and the schema/default declaration; hover shows the overriding source and the unit, sensitive values masked.
 *
 * Three capabilities:
 *  - `configSourceInfo`: the override source layer of one config path (custom override / engine default),
 *    the effective value (.custom leaf first, falling back to the defaults leaf), the unit (CFG-02 comment unit evidence),
 *    sensitive-key detection and masking;
 *  - `renderSourceEvidenceBlock`: the hover evidence block (source/effective value/unit; sensitive values appear only
 *    in masked form, plaintext never enters the hover text), bilingual;
 *  - `configPathAtText`: text + offset -> config dotted path (reuses the CFG-04 context parse:
 *    tag-name state / value state / closing-tag line recovery; attribute region = null).
 *
 * Jump face (default declaration = kbengine_defaults.xml line, effective value = final-config virtual document line)
 * line lookup reuses CFG-05 configPathLineIndex (comment mask keeps offsets, first occurrence wins).
 */
import { contractRecordByPath } from './configContract';
import type { ConfigContractExtraction } from './configContract';
import { normalizeRootNode } from './configFieldIdentity';
import { parseConfigCompletionContext } from './configCompletion';
import { configPathLineIndex } from './configValueValidation';
import type { ConfigXmlNode } from '../serverConfigMerge';

/** Sensitive leaf keys (password/passwd/pwd/secret/token/credential/access, api key) */
const SENSITIVE_LEAF = /(?:password|passwd|pwd|secret|token|credential|access_?key|api_?key)/i;

export function isSensitiveConfigKey(path: string): boolean {
  const leaf = path.split('.').pop() ?? '';
  return SENSITIVE_LEAF.test(leaf);
}

/** Masked form: keep the first character (length > 1), everything else ***; empty/single character -> *** as a whole */
export function maskSensitiveValue(value: string): string {
  if (value.length <= 1) {
    return '***';
  }
  return `${value[0]}***`;
}

export type ConfigSourceLayer = 'custom' | 'defaults';

export interface ConfigSourceInfo {
  path: string;
  /** Path found in neither tree = false (honest face: no block rendered when it does not exist) */
  exists: boolean;
  /** Effective value (custom override first; container section / empty text = null) */
  effectiveValue: string | null;
  /** Override source layer: custom = overridden by the project kbengine.xml; defaults = engine default in effect */
  sourceLayer: ConfigSourceLayer | null;
  /** CFG-02 comment unit evidence (seconds/milliseconds/...), null without evidence */
  unit: string | null;
  /** Sensitive key (hover gives the masked form only) */
  sensitive: boolean;
}

function leafAtPath(tree: ConfigXmlNode, path: string): ConfigXmlNode | null {
  let node = normalizeRootNode(tree);
  for (const segment of path.split('.')) {
    const child = node.children.find((candidate) => candidate.name === segment);
    if (child === undefined) {
      return null;
    }
    node = child;
  }
  return node;
}

/**
 * Source information of one config path. extraction is used for unit evidence only (CFG-02 record);
 * unit=null without a record / without unit evidence, no guessing.
 */
export function configSourceInfo(
  path: string,
  customTree: ConfigXmlNode | null,
  defaultsTree: ConfigXmlNode | null,
  extraction: ConfigContractExtraction | null,
): ConfigSourceInfo {
  const customLeaf = customTree !== null ? leafAtPath(customTree, path) : null;
  const defaultsLeaf = defaultsTree !== null ? leafAtPath(defaultsTree, path) : null;
  const effectiveNode = customLeaf ?? defaultsLeaf;
  const text = effectiveNode !== null ? effectiveNode.text.trim() : '';
  const record = extraction !== null ? contractRecordByPath(extraction, path) : undefined;
  return {
    path,
    exists: effectiveNode !== null,
    effectiveValue: effectiveNode !== null && text.length > 0 ? text : null,
    sourceLayer: customLeaf !== null ? 'custom' : defaultsLeaf !== null ? 'defaults' : null,
    unit: record?.unit ?? null,
    sensitive: isSensitiveConfigKey(path),
  };
}

/** Hover evidence block copy (pure formatting, bilingual; sensitive values appear only in masked form) */
export function renderSourceEvidenceBlock(
  info: ConfigSourceInfo,
  language: 'en' | 'zh',
): string | null {
  if (!info.exists || info.sourceLayer === null) {
    return null;
  }
  const lines: string[] = ['---'];
  if (language === 'en') {
    lines.push(
      info.sourceLayer === 'custom'
        ? 'Source: overridden by the project `kbengine.xml` (engine default superseded)'
        : 'Source: engine default (`kbengine_defaults.xml` in effect, no project override)',
    );
    if (info.effectiveValue !== null) {
      const shown = info.sensitive
        ? `${maskSensitiveValue(info.effectiveValue)} (masked)`
        : `\`${info.effectiveValue}\``;
      lines.push(`Effective value: ${shown}`);
    }
    if (info.unit !== null) {
      lines.push(`Unit: ${info.unit}`);
    }
  } else {
    lines.push(
      info.sourceLayer === 'custom'
        ? '来源:元件配置 `kbengine.xml` 覆盖(引擎默认被顶替)'
        : '来源:引擎默认生效(`kbengine_defaults.xml`,未被元件配置覆盖)',
    );
    if (info.effectiveValue !== null) {
      const shown = info.sensitive
        ? `${maskSensitiveValue(info.effectiveValue)}(已脱敏)`
        : `\`${info.effectiveValue}\``;
      lines.push(`生效值:${shown}`);
    }
    if (info.unit !== null) {
      lines.push(`单位:${info.unit}`);
    }
  }
  return lines.join('\n');
}

/**
 * text + offset -> config dotted path (<root> removed). Three states: value state = valuePath; tag-name state =
 * parentPath.tagPrefix; cursor at the end of a closing-tag line (after parentPath popped) recovered by the in-line
 * closing tag name; attribute region / no context = null.
 */
export function configPathAtText(text: string, offset: number): string | null {
  const context = parseConfigCompletionContext(text, offset);
  // closing-tag line recovery goes first: when the cursor is after `</name>` the stack has already popped name, and the value
  // state would mistake the parent path for valuePath -- put name back from the in-line closing tag before returning
  const lineStart = text.lastIndexOf('\n', Math.max(0, offset - 1)) + 1;
  const before = text.slice(lineStart, offset);
  const closeMatch = /<\/([\w.-]+)>\s*$/.exec(before);
  if (closeMatch !== null) {
    const name = closeMatch[1];
    return context.parentPath.length > 0 ? `${context.parentPath}.${name}` : name;
  }
  if (context.valuePath !== null) {
    return context.valuePath;
  }
  if (context.tagPrefix !== null && context.tagPrefix.length > 0) {
    // hover/jump semantics: the tag is already fully written in the document; when the cursor sits inside the name take the
    // complete in-line tag name (completion's cursor prefix != hover's whole tag)
    const lineStart = text.lastIndexOf('\n', Math.max(0, offset - 1)) + 1;
    const line = text.slice(lineStart);
    const tagMatch = /<([\w.-]+)/.exec(line);
    const name = tagMatch !== null && context.tagPrefix.length > 0
      && tagMatch[1].startsWith(context.tagPrefix)
      ? tagMatch[1]
      : context.tagPrefix;
    return context.parentPath.length > 0 ? `${context.parentPath}.${name}` : name;
  }
  return null;
}

/**
 * Jump line lookup: the path's line (1-based) in the defaults text / the final-config rendered text (reuses the CFG-05
 * line table; comment mask keeps offsets, first opening-tag line wins). null when not found, no guessing.
 */
export function configDeclarationLine(text: string, path: string): number | null {
  return configPathLineIndex(text).get(path) ?? null;
}
