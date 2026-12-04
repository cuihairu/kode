/**
 * KSEM-CFG-05 config value validation (pure core, zero vscode dependencies).
 *
 * Acceptance criteria (todo.md SEM-035, formerly KSEM-CFG-05): validate
 * types, ranges, enums and required-ness **backed by source/schema
 * evidence**; grade the engine's tolerate/ignore-unknown-key behavior versus
 * genuine errors.
 *
 * Evidence grades (on top of CFG-02's five evidence grades; only dimensions
 * the evidence supports are checked):
 *  - Type face (error): record.evidence is one of {engine-read-site,
 *    defaults-type-annotation} and valueKind decodable
 *    (integer/integer8/float/boolean) — engine read sites / comment type
 *    declarations are source-level evidence; a bad value = startup-parse
 *    failure grade -> error;
 *  - Enum face (warning): record.enumValues non-empty (comment enum-block
 *    evidence) — the engine handles unregistered values by masking/ignoring;
 *    the constraint's strength is unproven at source level -> warning;
 *  - Unknown-key face (information): CFG-03
 *    dynamic-extension/dynamic-segment-child (a custom-only segment) — the
 *    engine config layer reads only known keys (kbengine_defaults.xml is the
 *    engine's full-key dump); custom-only keys are tolerated/ignored ->
 *    information (no action needed when it is the user's own tool key);
 *  - Range/required faces: no structured evidence source (defaults comments
 *    mention these only in prose, with no machine-decidable range/required
 *    annotations) -> not implemented this batch, zero output, no invented
 *    intervals. The gap is recorded as-is in the reconciliation doc and
 *    unproven, to be wired when engine-side evidence becomes available.
 *
 * The evidence gate (the honesty face): value-only shape candidates
 * (defaults-value-only), defaults-comment, docs-only, and unrecorded paths
 * are never checked — constraints are never guessed from default-value
 * shapes. list records (<item> repetition) have no per-item evidence and are
 * not checked. string/unknown types parse any literal and are not checked.
 *
 * The grading does not overlap the existing configContractDiagnostics (the
 * workspace environment contract, KBE-CFG-001..006): that family checks the
 * workspace layer (debug.json/extraPaths/.gitignore); this family checks the
 * kbengine.xml value layer. Anchoring = the custom file's line number
 * (configPathLineIndex; comment-mask offsets stay stable; the first
 * opening-tag line).
 */
import { contractRecordByPath } from './configContract';
import type { ConfigContractExtraction, ConfigContractRecord } from './configContract';
import { normalizeRootNode } from './configFieldIdentity';
import type { ConfigFieldIdentityScan } from './configFieldIdentity';
import type { ConfigXmlNode } from '../serverConfigMerge';

/** Runtime copy templates (l10nText takes words dynamically; key = the English source string; the zh pack supplies translations) */
export const CONFIG_VALUE_MESSAGE_TEMPLATES = {
  typeMismatch:
    "{path} expects {expected}, got '{value}'; the engine parses this key at startup",
  enumMismatch:
    "'{value}' is not a documented value of {path} (documented: {values}); the engine ignores undocumented values",
  unknownKey:
    '{path} is not an engine config key (absent from kbengine_defaults.xml); the engine ignores it — fine if your own tooling reads it',
} as const;

export type ConfigValueSeverity = 'error' | 'warning' | 'information';

export type ConfigValueFindingCode =
  | 'kbengine.configValue.typeMismatch'
  | 'kbengine.configValue.enumMismatch'
  | 'kbengine.configValue.unknownKey';

export interface ConfigValueFinding {
  /** Dotted path (the <root> wrapper removed) */
  path: string;
  /** The custom XML's 1-based line number (the first opening-tag line of that path) */
  line: number;
  severity: ConfigValueSeverity;
  code: ConfigValueFindingCode;
  /** The copy template (the English source string, the l10n key); rendering uses l10nText(message, args) */
  message: string;
  args: Record<string, string>;
}

export interface ConfigValueValidationInput {
  /** The custom XML raw text (the line-anchoring face) */
  customText: string;
  /** The custom parse tree (kbengine.xml; the caller guarantees non-null) */
  customTree: ConfigXmlNode;
  /** The CFG-02 contract extraction (the defaults snapshot) */
  extraction: ConfigContractExtraction;
  /** The CFG-03 field identity scan (a dual-tree sweep over defaults+custom) */
  scan: ConfigFieldIdentityScan;
}

const TYPE_EVIDENCE: ReadonlyArray<ConfigContractRecord['evidence']> = [
  'engine-read-site',
  'defaults-type-annotation',
];

/** Type literal decoding (accepts only shapes backed by engine-read-site / type-declaration evidence) */
function literalMatches(valueKind: ConfigContractRecord['valueKind'], text: string): boolean {
  switch (valueKind) {
    case 'integer':
    case 'integer8':
      return /^[+-]?\d+$/.test(text);
    case 'float':
      return /^[+-]?(\d+(\.\d+)?|\.\d+)$/.test(text);
    case 'boolean':
      return /^(true|false)$/i.test(text);
    default:
      // string/enum/list/unknown: this function does not rule (types only; enum/list are gated upstream)
      return true;
  }
}

function expectedText(valueKind: ConfigContractRecord['valueKind']): string {
  switch (valueKind) {
    case 'integer':
    case 'integer8':
      return 'an integer';
    case 'float':
      return 'a number';
    case 'boolean':
      return 'true or false';
    default:
      return 'a literal';
  }
}

/**
 * The custom XML raw text -> a path-to-first-line table (1-based). The
 * comment mask (same-length replacement) preserves offsets; <root>-wrapped
 * segments stay out of paths; when a path repeats (dynamic keys/lists) only
 * the first line is recorded.
 */
export function configPathLineIndex(text: string): Map<string, number> {
  const masked = text.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '));
  const lines: Map<string, number> = new Map();
  const stack: string[] = [];
  let lastNewlineIdx = -1;
  let lastLineNo = 1;
  const lineAt = (offset: number): number => {
    for (let i = lastNewlineIdx + 1; i < offset; i += 1) {
      if (text[i] === '\n') {
        lastLineNo += 1;
        lastNewlineIdx = i;
      }
    }
    return lastLineNo;
  };
  const tagPattern = /<(\/?)([A-Za-z_][\w.-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g;
  let match: RegExpExecArray | null;
  while ((match = tagPattern.exec(masked)) !== null) {
    const [, closing, name, , selfClose] = match;
    if (name === 'root' && stack.length === 0) {
      continue;
    }
    if (closing) {
      const topIndex = stack.lastIndexOf(name);
      if (topIndex >= 0) {
        stack.length = topIndex;
      }
    } else if (!selfClose) {
      const path = [...stack, name].join('.');
      if (!lines.has(path)) {
        lines.set(path, lineAt(match.index));
      }
      stack.push(name);
    }
  }
  return lines;
}

/** Walks every value leaf of the custom tree (list containers are not descended; the same criteria as CFG-03 collect) */
function* walkLeaves(node: ConfigXmlNode, prefix: string): Generator<{ path: string; text: string; node: ConfigXmlNode }> {
  for (const child of node.children) {
    const path = prefix.length > 0 ? `${prefix}.${child.name}` : child.name;
    if (child.children.length > 0 && child.children.every((grandchild) => grandchild.name === 'item')) {
      // <item> list containers: no per-item evidence, not checked, not included
      continue;
    }
    if (child.children.length === 0) {
      const text = child.text.trim();
      if (text.length > 0) {
        yield { path, text, node: child };
      }
      continue;
    }
    yield* walkLeaves(child, path);
  }
}

/** The dynamic segment's boundary path: the path truncates at the first segment missing from defaults (descendants merge into it) */
function dynamicBoundary(fieldPath: string, dynamicSegments: readonly string[]): string {
  const first = dynamicSegments[0];
  if (first === undefined) {
    return fieldPath;
  }
  const segments = fieldPath.split('.');
  const index = segments.indexOf(first);
  return index >= 0 ? segments.slice(0, index + 1).join('.') : fieldPath;
}

/**
 * The value-validation main entry: the type face (error) / enum face
 * (warning) / unknown-key face (information), each finding anchored to the
 * custom file's line number. Range/required have no evidence source: zero
 * output (see the file-header honesty face).
 */
export function computeConfigValueFindings(input: ConfigValueValidationInput): ConfigValueFinding[] {
  const { customText, customTree, extraction, scan } = input;
  const lines = configPathLineIndex(customText);
  const findings: ConfigValueFinding[] = [];
  const lineOf = (path: string): number => lines.get(path) ?? 1;

  for (const leaf of walkLeaves(normalizeRootNode(customTree), '')) {
    const record = contractRecordByPath(extraction, leaf.path);
    if (record && record.enumValues.length > 0) {
      // Enum face: comment enum-block evidence; the engine handles unregistered values by ignoring/masking -> warning
      if (!record.enumValues.some((entry) => entry.value === leaf.text)) {
        findings.push({
          path: leaf.path,
          line: lineOf(leaf.path),
          severity: 'warning',
          code: 'kbengine.configValue.enumMismatch',
          message: CONFIG_VALUE_MESSAGE_TEMPLATES.enumMismatch,
          args: {
            value: leaf.text,
            path: leaf.path,
            values: record.enumValues.map((entry) => entry.value).join(', '),
          },
        });
      }
      continue;
    }
    if (
      record
      && TYPE_EVIDENCE.includes(record.evidence)
      && (record.valueKind === 'integer'
        || record.valueKind === 'integer8'
        || record.valueKind === 'float'
        || record.valueKind === 'boolean')
      && !literalMatches(record.valueKind, leaf.text)
    ) {
      // Type face: engine-read-site / type-declaration evidence; a bad value = startup-parse failure grade -> error
      findings.push({
        path: leaf.path,
        line: lineOf(leaf.path),
        severity: 'error',
        code: 'kbengine.configValue.typeMismatch',
        message: CONFIG_VALUE_MESSAGE_TEMPLATES.typeMismatch,
        args: {
          path: leaf.path,
          expected: expectedText(record.valueKind),
          value: leaf.text,
        },
      });
    }
  }

  // Unknown-key face: custom-only segments (dynamic-extension/segment-child) merge into the first missing segment
  // boundary (the same criteria as CFG-03's "record only the first missing segment"; descendants are never double-registered) -> information
  const reportedBoundaries = new Set<string>();
  for (const field of scan.fields) {
    if (field.kind !== 'dynamic-extension' && field.kind !== 'dynamic-segment-child') {
      continue;
    }
    const boundary = dynamicBoundary(field.path, field.dynamicSegments);
    if (boundary.length === 0 || reportedBoundaries.has(boundary)) {
      continue;
    }
    reportedBoundaries.add(boundary);
    findings.push({
      path: boundary,
      line: lineOf(boundary),
      severity: 'information',
      code: 'kbengine.configValue.unknownKey',
      message: CONFIG_VALUE_MESSAGE_TEMPLATES.unknownKey,
      args: { path: boundary },
    });
  }

  const severityOrder: Record<ConfigValueSeverity, number> = { error: 0, warning: 1, information: 2 };
  // Duplicate-node dedup (the CFG-11 negative-set criteria): duplicate same-named custom leaves produce findings with the same path and anchor
  // — fully identical ones (path/line/code/copy args) keep a single entry; when the values differ
  // (different args) both stay (both are genuinely bad values). The line anchor = the first line (configPathLineIndex
  // records only the first occurrence), and duplicate entries share that anchor anyway.
  const seen = new Set<string>();
  const deduped = findings.filter((f) => {
    const key = `${f.path}\u0000${f.line}\u0000${f.code}\u0000${JSON.stringify(f.args)}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
  return deduped.sort(
    (a, b) => a.line - b.line || severityOrder[a.severity] - severityOrder[b.severity] || a.path.localeCompare(b.path),
  );
}

/** The diagnostic range literal: the line's zero-based character range after trimming (for underline anchoring) */
export function configLineSpan(text: string, line: number): { start: number; end: number } {
  const lines = text.split(/\r?\n/);
  const raw = lines[line - 1] ?? '';
  const start = raw.length - raw.trimStart().length;
  const end = raw.trimEnd().length;
  return { start, end: Math.max(end, start) };
}
