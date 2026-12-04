/**
 * The cellData wrong-key hint (KSEM-CELL-10): turns KSEM-CELL-09's key-tracking facts into the hint face.
 * It reports only when "the key can be proven absent" or "the key name is clearly a typo of some declared key",
 * and stays silent otherwise — this face's whole error budget is staked on false positives (a miss is merely no
 * help; a false positive interrupts legal code).
 *
 * Each acceptance's own criteria:
 * - **missing/spelling candidates** = a deterministic hint only with deterministic evidence; candidates compare
 *   only against declared keys.
 * - **get never errors on an inevitable KeyError** = `.get(k)` is a legal retrieval form (neither the engine nor
 *   Python semantics throws KeyError), so get read points **never give deterministic hints**; but a typo like
 *   `.get("hpe")` silently takes None/the default, a real defect, so it gets only a **low-confidence suggestion**.
 *
 * The world's openness sets the confidence (CELL-09's fact face provides worldOpen):
 * - closed (no untraceable key-adding face inside the document) -> a bare-subscript read proven absent reports a
 *   **deterministic miss**;
 * - open (dynamic-key subscript writes / update( / setdefault() present) -> only a **low-confidence suggestion**,
 *   never a deterministic miss: the key-adding face is unprovable in exhaustiveness, and reporting a miss interrupts legal code.
 *
 * Honest boundaries (never fabricated):
 * - presence=unknown (scriptAdded cross-scope call order unprovable / alias escape unprovable /
 *   an open-world unknown key) -> no deterministic hint;
 * - declared and builtin keys exist from the start, never reported missing — even if deleted mid-way, that is the
 *   "deleted then read" lifecycle fact face (KSEM-CELL-12), whose cause this face never guesses;
 * - candidates come only from within the key universe (declared ∪ builtin); a distance over the cap or a tie -> no suggestion.
 *
 * Pure logic, no vscode / no engine dependency: entries is the key universe (the Rust cellDataKeys RPC's shape);
 * text enters this face after trackCellDataKeys turns it into facts; directly testable.
 */
import type { CellDataKeyFact } from './cellDataKeyTracking';
import type { CellDataKeyEntry, CellDataRelatedLocation } from './cellDataCompletion';
import type { CellDataKeyOperation } from './cellDataReadType';

/** The hint codes this face produces (in lockstep with lintRuleRegistry). */
export const CELL_DATA_WRONG_KEY_CODE = 'kbengine.cellDataWrongKey';

/** The edit-distance cap: candidates over this threshold are never collected (key names too far apart are not typos). */
const CANDIDATE_DISTANCE_MAX = 3;

/** The hint form: confirmed = the absence is provable (a bare-subscript read proven absent, a closed world);
 * hint = a low-confidence suggestion (an open world / a get form / spelling-suspicion only). */
export type CellDataKeySuggestionKind = 'confirmed' | 'hint';

/** One wrong-key hint (pure data; the extension side converts to vscode.Diagnostic). */
export interface CellDataWrongKeyFinding {
  /** The read point's line (0-based). */
  line: number;
  /** The key content's start column (a 0-based in-line character column, quotes excluded). */
  character: number;
  /** The key content's length (the hint range = the key literal itself). */
  length: number;
  key: string;
  kind: CellDataKeySuggestionKind;
  /** The candidate key (no reliable candidate -> an empty string). */
  candidate: string;
  /** The candidate's declaration origin (given when there is a candidate, easing "jump to the declaration"). */
  candidateSource: string;
  /** The candidate's declaring file name (`{from}.def`; absent -> null; resolved by KSEM-CELL-14's related jump). */
  candidateFile: string | null;
  /** The candidate's declaring line (the Rust sourceLine, a 1-based human line number; absent -> null). */
  candidateLine: number | null;
  /** Whether it is a get carrying a default (the message distinguishes "does not throw on a miss"). */
  hasDefault: boolean;
  message: string;
}

/**
 * The Levenshtein edit distance (with common prefix/suffix trimming). Key names are short, so quadratic is enough;
 * trimming compresses typos like "differing by one trailing character" to constant level and avoids wasting work on
 * candidates with a long common prefix.
 */
function editDistance(a: string, b: string): number {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) {
    start += 1;
  }
  const aTail = a.slice(start);
  const bTail = b.slice(start);
  let end = 0;
  while (
    end < aTail.length &&
    end < bTail.length &&
    aTail[aTail.length - 1 - end] === bTail[bTail.length - 1 - end]
  ) {
    end += 1;
  }
  const left = aTail.slice(0, aTail.length - end);
  const right = bTail.slice(0, bTail.length - end);
  if (left.length === 0) {
    return right.length;
  }
  if (right.length === 0) {
    return left.length;
  }
  let previous: number[] = new Array(right.length + 1);
  let current: number[] = new Array(right.length + 1);
  for (let column = 0; column <= right.length; column += 1) {
    previous[column] = column;
  }
  for (let row = 1; row <= left.length; row += 1) {
    current[0] = row;
    for (let col = 1; col <= right.length; col += 1) {
      const cost = left[row - 1] === right[col - 1] ? 0 : 1;
      current[col] = Math.min(previous[col] + 1, current[col - 1] + 1, previous[col - 1] + cost);
    }
    const swap = previous;
    previous = current;
    current = swap;
  }
  return previous[right.length];
}

/**
 * Takes the nearest candidate key: the smallest edit distance and <= the cap; a tie or over the cap -> null (uniqueness is never fabricated).
 * Candidates come only from the passed key universe (declared ∪ builtin; scriptAdded/unknown keys never become candidates).
 */
function candidateOf(key: string, universe: Map<string, CellDataKeyEntry>): CellDataKeyEntry | null {
  let best: CellDataKeyEntry | null = null;
  let bestDistance = Infinity;
  let tie = false;
  for (const [candidateKey, entry] of universe) {
    if (candidateKey === key) {
      continue;
    }
    const distance = editDistance(key, candidateKey);
    if (distance > CANDIDATE_DISTANCE_MAX) {
      continue;
    }
    if (distance < bestDistance) {
      bestDistance = distance;
      best = entry;
      tie = false;
    } else if (distance === bestDistance) {
      tie = true;
    }
  }
  if (tie || best === null || bestDistance > CANDIDATE_DISTANCE_MAX) {
    return null;
  }
  return best;
}

/** The "declaration origin" segment in the assembled message (absent -> an empty string; a location is never fabricated). */
function sourceSegment(entry: CellDataKeyEntry): string {
  const file = entry.sourceFile ?? '';
  if (!file) {
    return '';
  }
  // sourceLine is already a 1-based human line number (kode-parser LineMap::line_of's `lo+1`;
  // the CELL-05 jump/completion detail's same criteria); displayed as-is. The old code's `+1` was an off-by-one display,
  // fixed in passing by KSEM-CELL-14 (the message and the related jump must agree).
  return entry.sourceLine !== null && entry.sourceLine !== undefined
    ? `${file}:${entry.sourceLine}`
    : file;
}

/**
 * Picks the read points worth hinting from CELL-09's key facts.
 *
 * @param worldOpen whether the document contains an untraceable key-adding face (dynamic-key writes / update /
 *   setdefault) — when true, only low-confidence suggestions are produced, never a deterministic miss.
 */
export function cellDataWrongKeyFindings(
  facts: readonly CellDataKeyFact[],
  entries: readonly CellDataKeyEntry[],
  worldOpen: boolean
): CellDataWrongKeyFinding[] {
  const universe = new Map<string, CellDataKeyEntry>();
  for (const entry of entries) {
    if (!universe.has(entry.key)) {
      universe.set(entry.key, entry);
    }
  }
  if (facts.length === 0 || universe.size === 0) {
    return [];
  }
  const findings: CellDataWrongKeyFinding[] = [];
  for (const fact of facts) {
    const op: CellDataKeyOperation = fact.op;
    // only a "read" can have a miss problem: a write introduces the key (scriptAdded is a legal addition),
    // and del is a write-point face that never reads keys.
    if (op.kind !== 'read') {
      continue;
    }
    // declared/builtin keys exist from the start: an absent state can only mean deletion mid-way (the lifecycle fact face),
    // whose cause this face never guesses, so it does not report.
    if (fact.keyClass === 'declared' || fact.keyClass === 'builtin') {
      continue;
    }
    const candidate = candidateOf(op.key, universe);
    if (op.accessKind === 'get') {
      // get never gives a deterministic hint (never errors on an inevitable KeyError); a typo deserves a low-confidence
      // suggestion, and with no candidate it stays silent (no "unknown key" noise).
      if (candidate) {
        findings.push(makeFinding(op, op.key, candidate, 'hint'));
      }
      continue;
    }
    // a bare-subscript read: a deterministic hint only when "proven absent" and the world is closed.
    if (fact.presence === 'absent' && !worldOpen) {
      findings.push(makeFinding(op, op.key, candidate, 'confirmed'));
      continue;
    }
    // an open world / unprovable (absent but the world is open, presence=unknown): a suggestion only.
    if (candidate && fact.presence !== 'present') {
      findings.push(makeFinding(op, op.key, candidate, 'hint'));
    }
  }
  return findings;
}

function makeFinding(
  op: CellDataKeyOperation,
  key: string,
  candidate: CellDataKeyEntry | null,
  kind: CellDataKeySuggestionKind
): CellDataWrongKeyFinding {
  const hasDefault = op.defaultExpr !== null;
  const source = candidate ? sourceSegment(candidate) : '';
  // The graded copy: a deterministic hint says "does not exist"; low confidence only says "not found among the declared fields" —
  // the wording itself is the confidence — an unprovable inference is never written as a conclusion.
  const head =
    kind === 'confirmed'
      ? `cellData 键「${key}」不存在于该实体已声明的字段`
      : `cellData 键「${key}」未在已声明字段中出现`;
  const candidatePart =
    kind === 'confirmed' && candidate
      ? `;最接近的声明键是「${candidate.key}」`
      : candidate
        ? `;最接近的声明键疑似「${candidate.key}」`
        : '';
  const sourcePart = source ? `(声明来源 ${source})` : '';
  const defaultPart = hasDefault ? '(get 带默认值,不会因缺失抛错)' : '';
  return {
    line: op.line,
    character: op.keyStart,
    length: Math.max(0, op.keyEnd - op.keyStart),
    key,
    kind,
    candidate: candidate?.key ?? '',
    candidateSource: source,
    candidateFile: candidate?.sourceFile ?? null,
    candidateLine: candidate?.sourceLine ?? null,
    hasDefault,
    message: `${head}${candidatePart}${sourcePart}${defaultPart}`
  };
}
/** A diagnostic item (pure data; the extension side converts to vscode.Diagnostic, tests need no vscode).
 * The same shape as CELL-08's item, easing shared assembly faces. related = the declaration anchor (KSEM-CELL-14's
 * related jump; the assembly face passes it in after resolveCellDataDeclAnchor resolves). */
export interface CellDataWrongKeyDiagnosticItem {
  range: {
    start: { line: number; character: number };
    end: { line: number; character: number };
  };
  message: string;
  severity: 'Warning';
  source: 'kbengine';
  code: string;
  related?: CellDataRelatedLocation;
}

/** A wrong-key hint -> a diagnostic item (the range = the key literal itself, quotes excluded). */
export function cellDataWrongKeyFindingToItem(
  finding: CellDataWrongKeyFinding,
  related?: CellDataRelatedLocation
): CellDataWrongKeyDiagnosticItem {
  return {
    range: {
      start: { line: finding.line, character: finding.character },
      end: { line: finding.line, character: finding.character + finding.length }
    },
    message: finding.message,
    severity: 'Warning',
    source: 'kbengine',
    code: CELL_DATA_WRONG_KEY_CODE,
    ...(related ? { related } : {})
  };
}

/** The switch's default (the same criteria as CELL-08: on by default). */
export const CELL_DATA_WRONG_KEY_DIAGNOSTICS_ENABLED_DEFAULT = true;
