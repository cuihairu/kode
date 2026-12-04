// RUST-173 Engine profile: a unified reporting model over four faces — official
// version, fork, commit, feature probing. The primitives all reuse existing
// parts (nothing rebuilt): setting value / presets / normalization go through
// engineVersion; version macro + git commit/describe come from
// engineApiMetadata.readEngineApiMetadata's result (the unknown sentinel is
// faithfully passed through); layered feature aggregation uses kbeModuleIndex.KBE_SYMBOLS' KB-VER-002 three tiers, and the "needs fork" annotation state recomputes engineApiVersionAnnotation.

import {
  ENGINE_VERSION_PRESETS,
  isKnownEnginePreset,
  normalizeEngineVersion
} from '../engineVersion';
import {
  KBE_SYMBOLS,
  engineApiVersionAnnotation,
  type KbeSymbolEntry
} from '../kbeModuleIndex';
import { UNKNOWN_ENGINE_VALUE, type EngineApiMetadata } from './engineApiMetadata';

/** The version-setting tier classification: aligned with engineApiVersionAnnotation's fork criteria. */
export type EngineVersionClassification = 'official' | 'fork' | 'custom';

/**
 * Version classification: a preset hit without a fork prefix = official; a
 * fork- prefix (case-insensitive, same criteria as engineApiVersionAnnotation)
 * = fork; any other free string = custom — never guessing whether it is an
 * old official version or a modified fork, faithfully labeled "uncategorized
 * custom".
 */
export function classifyEngineVersion(version: string): EngineVersionClassification {
  const normalized = normalizeEngineVersion(version);
  if (normalized.trim().toLowerCase().startsWith('fork')) {
    return 'fork';
  }
  return isKnownEnginePreset(normalized) ? 'official' : 'custom';
}

/** KB-VER-002 three-tier symbol count aggregation (undefined counts as baseline, consistent with the annotation criteria). */
export interface EngineFeatureCounts {
  baseline: number;
  fork: number;
  pending: number;
}

export function countEngineFeatures(
  symbols: readonly Pick<KbeSymbolEntry, 'version'>[] = KBE_SYMBOLS
): EngineFeatureCounts {
  const counts: EngineFeatureCounts = { baseline: 0, fork: 0, pending: 0 };
  for (const symbol of symbols) {
    const layer = symbol.version ?? 'baseline';
    if (layer === 'fork' || layer === 'pending') {
      counts[layer] += 1;
    } else {
      counts.baseline += 1;
    }
  }
  return counts;
}

/** One engine-profile report: each face records facts only; unknown is never fabricated. */
export interface EngineProfileReport {
  /** The normalized kbengine.engineVersion setting value */
  settingVersion: string;
  /** The matched preset label; null for a free string (faithfully unmatched) */
  presetLabel: string | null;
  /** Setting-version classification (official/fork/custom) */
  classification: EngineVersionClassification;
  /** Version macro probe (readEngineApiMetadata.version; unknown -> null, never fabricated) */
  detectedVersion: string | null;
  /** git rev-parse HEAD (unknown -> null; no git / not a repo is faithfully unknown) */
  commit: string | null;
  /** git describe --tags --always --dirty(unknown → null) */
  describe: string | null;
  /** KB-VER-002 three-tier symbol counts (a curated subset, not a full engine API catalog) */
  featureCounts: EngineFeatureCounts;
  /** Whether fork-tier symbols carry the "needs fork" annotation under the current setting (false = the fork context already includes it) */
  forkLayerAnnotated: boolean;
}

export function buildEngineProfileReport(input: {
  /** Raw setting value (non-strings/empty strings fall back to the default through normalize) */
  settingVersion: unknown;
  /** readEngineApiMetadata result (injected; the assembly side owns real probing) */
  metadata: EngineApiMetadata;
  /** Feature symbol table (defaults to the curated KBE_SYMBOLS; tests inject a small table) */
  symbols?: readonly Pick<KbeSymbolEntry, 'version'>[];
}): EngineProfileReport {
  const settingVersion = normalizeEngineVersion(input.settingVersion);
  const preset = ENGINE_VERSION_PRESETS.find(candidate => candidate.value === settingVersion) ?? null;
  return {
    settingVersion,
    presetLabel: preset ? preset.label : null,
    classification: classifyEngineVersion(settingVersion),
    detectedVersion: input.metadata.version === UNKNOWN_ENGINE_VALUE ? null : input.metadata.version,
    commit: input.metadata.commit === UNKNOWN_ENGINE_VALUE ? null : input.metadata.commit,
    describe: input.metadata.describe === UNKNOWN_ENGINE_VALUE ? null : input.metadata.describe,
    featureCounts: countEngineFeatures(input.symbols),
    forkLayerAnnotated: engineApiVersionAnnotation({ version: 'fork' }, settingVersion) !== null
  };
}

/** Display word for the classification (the classification value itself is a technical term; the display layer renders it in human language per locale). */
export function describeClassification(
  classification: EngineVersionClassification,
  ideLanguage?: string
): string {
  const zh = ideLanguage?.startsWith('zh');
  if (classification === 'official') {
    return zh ? '官方预设版本' : 'official preset version';
  }
  if (classification === 'fork') {
    return zh ? 'fork 版本（fork- 前缀）' : 'fork version (fork- prefix)';
  }
  return zh
    ? '自定义版本（未归类——不猜官方也不猜 fork）'
    : 'custom version (not classified — neither guessed official nor fork)';
}

/**
 * Profile text rendering (for the output channel, the whole block is
 * copyable): one line per face; unknown faces faithfully say
 * "not probed / unknown" — never a fabricated placeholder.
 */
export function renderEngineProfileReport(report: EngineProfileReport, ideLanguage?: string): string {
  const zh = ideLanguage?.startsWith('zh');
  const lines: string[] = [];
  lines.push(zh ? 'KBEngine 引擎档案' : 'KBEngine engine profile');
  lines.push('======================================');
  lines.push(
    `${zh ? '设置 kbengine.engineVersion' : 'kbengine.engineVersion setting'}: ${report.settingVersion}`
  );
  lines.push(
    report.presetLabel
      ? `${zh ? '命中预设' : 'preset match'}: ${report.presetLabel}`
      : (zh ? '未命中预设（自由串版本，合法）' : 'no preset match (free-form version string, valid)')
  );
  lines.push(
    `${zh ? '分类' : 'classification'}: ${describeClassification(report.classification, ideLanguage)}`
  );
  lines.push(
    report.detectedVersion
      ? `${zh ? '探测到的版本标记' : 'detected version marker'}: ${report.detectedVersion}`
      : (zh ? '未探测到版本标记（不伪造版本）' : 'version marker not detected (no fabricated version)')
  );
  lines.push(
    report.commit
      ? `commit: ${report.commit}`
      : (zh ? 'commit 未知（非 git 仓或探测失败）' : 'commit unknown (no git repository or probe failed)')
  );
  lines.push(
    report.describe
      ? `describe: ${report.describe}`
      : (zh ? 'describe 未知' : 'describe unknown')
  );
  const { baseline, fork, pending } = report.featureCounts;
  lines.push(
    zh
      ? `特性分层（策展子集，非完整引擎 API 目录）：baseline ${baseline} / fork ${fork} / 待取证 ${pending}`
      : `feature layers (curated subset, not a complete engine API catalog): baseline ${baseline} / fork ${fork} / pending ${pending}`
  );
  lines.push(
    report.forkLayerAnnotated
      ? (zh
        ? 'fork 层标注：启用——当前版本下 fork 档符号带「需 fork」提示'
        : 'fork-layer annotation: enabled — fork symbols carry a "requires fork" hint at the current version')
      : (zh
        ? 'fork 层标注：关闭——当前版本按 fork 语境'
        : 'fork-layer annotation: suppressed — current version reads as fork context')
  );
  return lines.join('\n');
}
