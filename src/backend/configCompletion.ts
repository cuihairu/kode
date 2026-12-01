/**
 * KSEM-CFG-04 config key and enum completion (pure core, zero vscode dependency).
 *
 * Acceptance (todo.md SEM-034, formerly KSEM-CFG-04): available keys limited by parent path, values
 * completed by definite enums/types; existing providers reused, no conflicting duplicate registrations.
 *
 * Three sources (on top of CFG-02/CFG-03):
 *  - key completion: the CFG-03 field identity scan (scanConfigFieldIdentities) takes the child fields exactly one level
 *    below the parent path (both fixed and dynamic-extension may be suggested -- adding leaves under a known section is
 *    legitimate practice in projects; details carry the CFG-02 contract evidence);
 *  - value completion: **only by definite evidence** -- the CFG-02 enum block (default XML comments) gives per-value suggestions;
 *    a `Type: Boolean` annotation gives true/false (only these two values under a boolean annotation, safe); all other
 *    types never get value suggestions (no default backfill, no guessing);
 *  - context parsing: pure text stack scan (comment mask keeps offsets, tag stack push/pop), three states:
 *    tag-name completion ('<xx') / value inside element text / attribute region (no suggestions, honestly empty).
 *
 * The provider shell (src/configCompletionProvider.ts) only reads the switch + document ->
 * text/offset conversion + CompletionItem mapping; registration face = the config XML document selector
 * (kbengine*.xml / messages_fixed*.xml), zero intersection with the existing def/python/shell completion
 * selectors, no conflicting duplicate registrations.
 */
import type { ConfigContractExtraction, ConfigContractRecord } from './configContract';
import { contractRecordByPath } from './configContract';
import type { ConfigFieldIdentityScan } from './configFieldIdentity';

export interface ConfigCompletionContext {
  /** Dotted path of the element under the cursor ('' = root level) */
  parentPath: string;
  /** Tag-name completion state: the partially typed tag name ('<xx' shape); otherwise null */
  tagPrefix: string | null;
  /** Value state: the complete path of the containing element; otherwise null */
  valuePath: string | null;
  /** Current word prefix (tag name or value word; empty string = no word before the cursor) */
  prefix: string;
}

export interface ConfigCompletionItem {
  label: string;
  kind: 'key' | 'enum-value' | 'boolean-value';
  /** Evidence/semantic detail (plain text, mapped to CompletionItem.detail) */
  detail: string;
}

/**
 * Context parsing: comment mask (same-length space replacement, offsets undistorted) -> tag stack scan.
 * An attribute-region context (inside 'xx="yy"') returns the attribute state -- neither key nor value suggestions
 * apply, the caller yields nothing (honest no-suggestion).
 */
export function parseConfigCompletionContext(
  text: string,
  offset: number,
): ConfigCompletionContext {
  const masked = maskComments(text);
  const bounded = Math.max(0, Math.min(offset, masked.length));

  const stack: string[] = [];
  const tagPattern = /<(\/?)([A-Za-z_][\w.-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g;
  let lastTagEnd = 0;
  let tagMatch: RegExpExecArray | null;
  while ((tagMatch = tagPattern.exec(masked)) !== null) {
    const [, closing, name, , selfClose] = tagMatch;
    const tagEnd = tagMatch.index + tagMatch[0].length;
    if (tagEnd > bounded) {
      // cursor inside this tag: no push/pop, left to the trailing fragment parse (tag-name completion state)
      break;
    }
    if (name === 'root' && stack.length === 0) {
      // <root> is the config root wrapper, not part of the path (same criteria as catalog/contract)
      lastTagEnd = tagEnd;
      continue;
    }
    if (closing) {
      // pop to the same-named opening tag (exact hit on well-formed config; tolerates a mismatch by popping one extra level)
      const topIndex = stack.lastIndexOf(name);
      if (topIndex >= 0) {
        stack.length = topIndex;
      }
    } else if (!selfClose) {
      stack.push(name);
    }
    lastTagEnd = tagEnd;
  }

  // fragment between the cursor and the last complete tag: possibly an incomplete tag or element text
  const tail = masked.slice(lastTagEnd, bounded);
  const openBracket = tail.lastIndexOf('<');
  const closeBracket = tail.lastIndexOf('>');

  let tagPrefix: string | null = null;
  let valuePath: string | null = null;
  let prefix = '';

  if (openBracket > closeBracket) {
    // after '<': tag-name completion state; no suggestions once inside the attribute region (space/= seen)
    const partial = tail.slice(openBracket + 1);
    if (/^[A-Za-z_][\w.-]*$/.test(partial)) {
      tagPrefix = partial;
      prefix = partial;
    } else {
      return { parentPath: stack.join('.'), tagPrefix: null, valuePath: null, prefix: '' };
    }
  } else {
    // inside element text: value state (an element exists only with a non-empty stack; prefix = trailing word characters)
    const wordMatch = tail.match(/[A-Za-z_][\w.-]*$/);
    prefix = wordMatch ? wordMatch[0] : '';
    if (stack.length > 0) {
      valuePath = stack.join('.');
    }
  }

  return {
    parentPath: stack.join('.'),
    tagPrefix,
    valuePath,
    prefix,
  };
}

/** Comment mask: <!-- --> sections replaced by same-length spaces (offsets stay stable relative to the rest of the text) */
function maskComments(text: string): string {
  const chars = text.split('');
  const commentPattern = /<!--[\s\S]*?-->/g;
  let match: RegExpExecArray | null;
  while ((match = commentPattern.exec(text)) !== null) {
    for (let i = match.index; i < match.index + match[0].length; i += 1) {
      if (chars[i] !== '\n') {
        chars[i] = ' ';
      }
    }
  }
  return chars.join('');
}

function recordDetail(record: ConfigContractRecord): string {
  const parts: string[] = [record.valueKind];
  if (record.unit !== null) {
    parts.push(`unit:${record.unit}`);
  }
  if (record.enumValues.length > 0) {
    parts.push(`${record.enumValues.length} 值枚举`);
  }
  parts.push(record.valueOnlyCandidate ? '仅值形态候选' : record.evidence);
  return parts.join(' · ');
}

/** Parent-path-limited key completion: CFG-03 scan takes child fields exactly one level down, CFG-02 records attach details, deduplicated. */
export function suggestConfigKeys(
  scan: ConfigFieldIdentityScan,
  extraction: ConfigContractExtraction,
  parentPath: string,
  prefix: string,
): ConfigCompletionItem[] {
  const childPrefix = parentPath.length > 0 ? `${parentPath}.` : '';
  const seen = new Set<string>();
  const items: ConfigCompletionItem[] = [];
  for (const field of scan.fields) {
    if (!field.path.startsWith(childPrefix)) {
      continue;
    }
    const rest = field.path.slice(childPrefix.length);
    if (rest.length === 0 || rest.includes('.')) {
      continue;
    }
    if (seen.has(rest)) {
      continue;
    }
    seen.add(rest);
    const record = contractRecordByPath(extraction, field.path);
    items.push({
      label: rest,
      kind: 'key',
      detail: record ? recordDetail(record) : 'section',
    });
  }
  const filtered = prefix.length > 0
    ? items.filter((item) => item.label.toLowerCase().startsWith(prefix.toLowerCase()))
    : items;
  return filtered.sort((a, b) => a.label.localeCompare(b.label));
}

/**
 * Value completion: only by definite evidence -- enum block per value; `Type: Boolean` annotation true/false;
 * empty for other types (no default backfill, no guessing).
 */
export function suggestConfigValues(
  extraction: ConfigContractExtraction,
  valuePath: string,
  prefix: string,
): ConfigCompletionItem[] {
  const record = contractRecordByPath(extraction, valuePath);
  if (!record) {
    return [];
  }
  let items: ConfigCompletionItem[];
  if (record.enumValues.length > 0) {
    items = record.enumValues.map((entry) => ({
      label: entry.value,
      kind: 'enum-value' as const,
      detail: entry.meaning,
    }));
  } else if (record.evidence === 'defaults-type-annotation' && record.valueKind === 'boolean') {
    items = [
      { label: 'true', kind: 'boolean-value', detail: 'Type: Boolean 注解' },
      { label: 'false', kind: 'boolean-value', detail: 'Type: Boolean 注解' },
    ];
  } else {
    items = [];
  }
  return prefix.length > 0
    ? items.filter((item) => item.label.toLowerCase().startsWith(prefix.toLowerCase()))
    : items;
}

/** Entry (shaped like provideStartupScriptCompletions): text + offset -> completion items. */
export function provideConfigCompletions(
  text: string,
  offset: number,
  scan: ConfigFieldIdentityScan,
  extraction: ConfigContractExtraction,
): ConfigCompletionItem[] {
  const context = parseConfigCompletionContext(text, offset);
  if (context.tagPrefix !== null) {
    return suggestConfigKeys(scan, extraction, context.parentPath, context.prefix);
  }
  if (context.valuePath !== null) {
    return suggestConfigValues(extraction, context.valuePath, context.prefix);
  }
  return [];
}
