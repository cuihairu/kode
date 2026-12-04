/**
 * KSEM-SER-06: round-trip field correspondence of conversions (encode/decode static cross-check).
 *
 * Engine ground truth (SER-02 model §2, tree 3082ab5 measured):on the serialize side addToStreamEx
 * checks hasImpl first and calls impl_getDictFromObj (datatype.cpp:2595); a missing declared key is
 * silently replaced wholesale by parseDefaultStr (:2627/:2642); on the deserialize side createFromStreamEx
 * rebuilds the wire FixedDict in declared order and hands it to impl_createObjFromDict (:2673).
 * Round-trip chain = obj → getDictFromObj → wire (pulls keys in declared order) → createObjFromDict
 * → new obj — the difference between the encode-produced key set and the decode-read key set is the round-trip field mismatch:
 *  - encode produces k but decode does not read it:the value makes the round-trip through wire, yet the decoded
 *    object never receives it (after restore/migration this field's state is silently lost);
 *  - decode reads k but encode does not produce it:at runtime the whole-package default takes its place, so that
 *    read always yields the default value.
 *
 * Statically comparable domain (acceptance: "the encode/decode field correspondence determinable by static comparison"):
 *  - encode key set = the union of all getDictFromObj return positions that resolve to closed literals
 *    (a direct `return {…}` / a literal assigned to an alias then the alias returned; single-segment literal
 *    key writes after the literal merge into the key set);`**` spread / dynamic key write / setdefault / update /
 *    non-return shapes (constructor call / self / None / attribute / no return) → unknown; the whole container
 *    is skipped — "custom transforms not statically executable get no structure inferred from the function name" (SER-05
 *    same discipline);
 *  - decode key set = the first-segment key set of string-key reads of the parameter (including direct aliases) inside
 *    createObjFromDict;a `return param` passthrough or `{**param}` expansion → object correspondence is meaningless,
 *    skip the whole container;dynamic key writes on the parameter / non-literal subscript writes → the read domain is open, the encodeOnly
 *    direction is not reported (decodeOnly is unaffected — a read key is positive evidence).
 *
 * Non-overlapping faces: E − declared = SER-03 multi-key lane; declared − E = SER-03 missing-key lane;
 * D − declared = SER-04 lane — the round-trip face cross-checks only the difference inside the declared ∩ key set.
 * Honest boundary:value round-trip / semantic equivalence / numeric precision are **not statically asserted** (acceptance verbatim "semantic
 * equivalence and numeric round-trip need real-sample verification", belonging to the SER-14 runtime-sample lane);only first-segment keys are judged
 * (nested FD round-trips are not chased);not judged after rebinding;nested def domains are skipped;comment/string positions
 * (mask-verified) are not judged.
 *
 * Original/mask dual-line rule:key strings / literal content take the original line (the pythonCodeLines mask blanks
 * string content so key positions are unreadable);def skip / rebinding / code-position decisions take the mask line — the mask is
 * an equal-length replacement, so row/column coordinates match on both sides (SER-04/05 same-shaped trap).
 *
 * Pure logic layer; does not import vscode.
 */

import { l10nText } from '../nlsRuntime';
import {
  containerSource,
  matchDictBraces,
  parseDictPairs,
  type FixedDictConstructDiagnosticItem,
  type MatchedBraces
} from './fixedDictConstructCheck';
import {
  type ImplMethodInputBinding,
  isParamReboundAt,
  keyAccessAt
} from './createObjFromDictInput';
import { pythonCodeLines } from './pythonParser';

export const FIXED_DICT_ROUND_TRIP_SCHEMA_DIAGNOSTIC_CODE =
  'kbengine.fixedDictRoundTripSchema';

/** One round-trip field mismatch (encodeOnly = encode produces it but decode does not read; decodeOnly = the reverse). */
export interface RoundTripFieldFinding {
  line: number;
  /** 0-based character column. */
  character: number;
  length: number;
  /** FD container type name. */
  container: string;
  /** The offending key. */
  key: string;
  direction: 'encodeOnly' | 'decodeOnly';
  /** types.xml declaration position (file:line). */
  source: string;
  message: string;
}

/** Message template single source (encodeOnly face). */
export function renderRoundTripEncodeOnlyMessage(
  container: string,
  key: string,
  source: string
): string {
  return l10nText(
    '"{key}" is returned by {container}.getDictFromObj but createObjFromDict never reads it (declared in {source}) — the value travels on the wire and is silently dropped from the decoded object (lost on restore or cell migration)',
    { container, key, source }
  );
}

/** Message template single source (decodeOnly face). */
export function renderRoundTripDecodeOnlyMessage(
  container: string,
  key: string,
  source: string
): string {
  return l10nText(
    '"{key}" is read by {container}.createObjFromDict but getDictFromObj never produces it (declared in {source}) — when a declared key is missing the engine replaces the whole dict with defaults at serialization, so this read always receives the default value',
    { container, key, source }
  );
}

/** One closable literal shape:key → key position; open = spread/comprehension/dynamic key. */
export interface LiteralShape {
  keys: Map<string, { line: number; character: number }>;
  open: boolean;
}

/** encode key-set derivation result; kind 'unknown' = an unresolvable return position or a passthrough object. */
export type EncodeShape =
  | { kind: 'literal'; keys: Map<string, { line: number; character: number }> }
  | { kind: 'unknown' };

/** decode key-set derivation result; passthrough = return param / {**param}. */
export interface DecodeShape {
  reads: Map<string, { line: number; character: number }>;
  open: boolean;
  passthrough: boolean;
}

/** Literal → key-position map (spread/comprehension/dynamic key → open). */
function literalShapeOf(matched: MatchedBraces): LiteralShape {
  const { pairs, openUniverse } = parseDictPairs(matched);
  const keys = new Map<string, { line: number; character: number }>();
  const open = openUniverse;
  for (const pair of pairs) {
    if (pair.spread || pair.key === null) {
      continue; // Open items of the universe do not enter the key set
    }
    keys.set(pair.key, {
      line: pair.keyStart.line,
      character: pair.keyStart.character
    });
  }
  return { keys, open };
}

/**
 * encode key set:every return position inside the getDictFromObj body must resolve to a closed literal
 * (direct or via alias) to return literal;single-segment literal key writes after the literal merge into the key set;any
 * unknown return / open shape / dynamic key write / setdefault / update → unknown.
 */
export function encodeShapeOf(
  masked: readonly string[],
  realLines: readonly string[],
  input: ImplMethodInputBinding
): EncodeShape {
  /** Local name → literal shape (rebound to a non-literal → removed). */
  const literals = new Map<string, LiteralShape>();
  const returnSites: LiteralShape[] = [];
  let unknownReturn = false;

  let line = input.bodyStartLine;
  while (line <= input.bodyEndLine && line < masked.length) {
    const m = masked[line] ?? '';
    const raw = realLines[line] ?? '';
    if (m.trim().length > 0) {
      if (/^\s*def\s/.test(m)) {
        // Nested def block: the inner return does not return from this method; the whole block is skipped (domain honesty)
        const nestedIndent = m.length - m.trimStart().length;
        line += 1;
        while (line <= input.bodyEndLine && line < masked.length) {
          const inner = masked[line] ?? '';
          if (
            inner.trim().length > 0 &&
            inner.length - inner.trimStart().length <= nestedIndent
          ) {
            break;
          }
          line += 1;
        }
        continue;
      }
      // Local name = non-literal (voids the existing literal; == and augmented assignment excluded)
      const nonLiteralAssign = m.match(/^\s*([A-Za-z_]\w*)\s*=(?![=])\s*(?!\{)\S/);
      if (nonLiteralAssign) {
        literals.delete(nonLiteralAssign[1]);
        line += 1;
        continue;
      }
      // Local name = literal (column takes the `{` position on the mask line = the real column; pairing goes via the original line)
      const literalAssign = m.match(/^(\s*)([A-Za-z_]\w*)\s*=\s*\{/);
      if (literalAssign) {
        const braceColumn = m.indexOf('{');
        const matched = matchDictBraces(realLines, line, braceColumn);
        if (matched) {
          literals.set(literalAssign[2], literalShapeOf(matched));
          line = matched.endLine + 1;
        } else {
          line += 1;
        }
        continue;
      }
      // return of a literal (pairing via the original line)
      if (/^\s*return\s*\{/.test(m)) {
        const braceColumn = m.indexOf('{');
        const matched = matchDictBraces(realLines, line, braceColumn);
        if (matched) {
          returnSites.push(literalShapeOf(matched));
          line = matched.endLine + 1;
        } else {
          unknownReturn = true;
          line += 1;
        }
        continue;
      }
      // Bare-name return
      const returnBare = m.match(/^\s*return\s+([A-Za-z_]\w*)\s*$/);
      if (returnBare) {
        const shape = literals.get(returnBare[1]);
        if (shape) {
          returnSites.push(shape);
        } else {
          // Untracked name (the obj parameter itself / an alias / a constructor result): the engine wants a dict,
          // the returned-object shape is unresolvable → unknown; no inference from the name
          unknownReturn = true;
        }
        line += 1;
        continue;
      }
      // Other return shapes (constructor call / attribute / None / tuple…) → unknown
      if (/^\s*return\b/.test(m)) {
        unknownReturn = true;
        line += 1;
        continue;
      }
    }

    // Key-write face of tracked literals (single-segment literal keys merge into the key set; dynamic keys / setdefault /
    // update go to the body-tail open face, trimmed separately). Key string content is blanked by the mask; matching and key content
    // go via the original line, code positions verified on the mask line; at most one write merges per line.
    let writeHandled = false;
    for (const [name, shape] of literals) {
      if (shape.open || writeHandled) {
        continue;
      }
      const writePattern = new RegExp(
        `^\\s*${name}\\s*\\[\\s*(["'])((?:\\\\.|(?!\\1).)*)\\1\\s*\\]\\s*=(?![=>])`
      );
      const writeMatch = writePattern.exec(raw);
      if (!writeMatch) {
        continue;
      }
      // Name-position anchoring: `^\s*` keeps match.index at 0; the name's true position is the first name inside the match body
      //(indentation has no \w, first hit is the name); the mask line verifies code positions (comment/string positions already blanked)
      const nameAt = writeMatch.index + writeMatch[0].indexOf(name);
      if (m.slice(nameAt, nameAt + name.length) !== name) {
        continue; // comment/string position
      }
      // Key content column: the first quote occurrence + 1 (name / indentation contain no quote characters, first hit is the key's quote;
      // when name and key content are the same, indexOf(name) would land on the name position, so anchor on the quote)
      shape.keys.set(writeMatch[2], {
        line,
        character: writeMatch.index + writeMatch[0].indexOf(writeMatch[1]) + 1
      });
      writeHandled = true;
    }
    // Body-tail open face (openness only voids this container, conservative direction): tracked literals'
    // setdefault/update calls (the method name is code, the whole mask line is judged) + first-segment subscript
    // dynamic access (the mask blanks quotes; judged on the raw line, code positions verified on the mask line).
    // Anywhere in the line; not anchored to the line start.
    for (const [name, shape] of literals) {
      if (shape.open) {
        continue;
      }
      if (
        new RegExp(`[^\\w.]${name}\\s*\\.\\s*(setdefault|update)\\s*\\(`).test(m) ||
        new RegExp(`[^\\w.]${name}\\s*[+|]=`).test(m)
      ) {
        shape.open = true;
        continue;
      }
      const dynamicPattern = new RegExp(`[^\\w.]${name}\\s*\\[`, 'g');
      let dynamicMatch: RegExpExecArray | null;
      while ((dynamicMatch = dynamicPattern.exec(raw)) !== null) {
        const head = dynamicMatch.index + 1;
        if (m.slice(head, head + name.length) !== name) {
          continue; // comment/string position
        }
        let after = dynamicMatch.index + dynamicMatch[0].length;
        while (after < raw.length && /\s/.test(raw[after])) {
          after += 1;
        }
        const nextChar = raw[after] ?? '';
        if (nextChar !== '"' && nextChar !== "'") {
          shape.open = true;
          break;
        }
      }
    }
    line += 1;
  }

  if (unknownReturn || returnSites.length === 0) {
    return { kind: 'unknown' };
  }
  for (const site of returnSites) {
    if (site.open) {
      return { kind: 'unknown' };
    }
  }
  const keys = new Map<string, { line: number; character: number }>();
  for (const site of returnSites) {
    for (const [key, at] of site.keys) {
      keys.set(key, at);
    }
  }
  return { kind: 'literal', keys };
}

/**
 * decode key set:the first-segment key set of string-key reads of the parameter (and direct aliases) inside createObjFromDict;
 * passthrough return / `{**param}` → passthrough; dynamic key writes / non-literal subscript
 * writes / setdefault / update → open.
 */
export function decodeShapeOf(
  masked: readonly string[],
  realLines: readonly string[],
  input: ImplMethodInputBinding
): DecodeShape {
  const reads = new Map<string, { line: number; character: number }>();
  let open = false;
  let passthrough = false;
  /** Live receiver: param + direct aliases (rebinding removes them). */
  let alive: string[] = [input.paramName];

  let line = input.bodyStartLine;
  while (line <= input.bodyEndLine && line < masked.length) {
    const m = masked[line] ?? '';
    const raw = realLines[line] ?? '';
    if (m.trim().length > 0) {
      if (/^\s*def\s/.test(m)) {
        const nestedIndent = m.length - m.trimStart().length;
        line += 1;
        while (line <= input.bodyEndLine && line < masked.length) {
          const inner = masked[line] ?? '';
          if (
            inner.trim().length > 0 &&
            inner.length - inner.trimStart().length <= nestedIndent
          ) {
            break;
          }
          line += 1;
        }
        continue;
      }
      // Live-list upkeep: rebinding removal / `x = param` absorbs a direct alias (== excluded)
      const aliasMatch = m.match(/^\s*([A-Za-z_]\w*)\s*=\s*([A-Za-z_]\w*)\s*$/);
      if (aliasMatch && aliasMatch[2] === input.paramName && alive.includes(input.paramName)) {
        alive.push(aliasMatch[1]);
      } else {
        alive = alive.filter(name => !isParamReboundAt(m, name));
      }
      // Passthrough: return of the param / an alias (object correspondence is meaningless) or a `{**param}` spread
      const passMatch = m.match(/^\s*return\s+([A-Za-z_]\w*)\s*$/);
      if (
        (passMatch && alive.includes(passMatch[1])) ||
        /^\s*return\s*\{\s*\*\*\s*[A-Za-z_]\w*/.test(m)
      ) {
        passthrough = true;
      }
    }

    if (!passthrough) {
      // Read collection: the first segment of the receiver's chained key access (key strings via the original line, code positions mask-verified)
      for (const receiver of alive) {
        const receiverPattern = new RegExp(`(^|[^\\w.])${receiver}(?![\\w])`, 'g');
        let match: RegExpExecArray | null;
        while ((match = receiverPattern.exec(raw)) !== null) {
          const receiverStart = match.index + match[1].length;
          receiverPattern.lastIndex = receiverStart + receiver.length;
          if (m.slice(receiverStart, receiverStart + receiver.length) !== receiver) {
            continue; // comment/string position
          }
          let pos = receiverStart + receiver.length;
          while (pos < raw.length && /\s/.test(raw[pos])) {
            pos += 1;
          }
          const access = keyAccessAt(raw, pos);
          if (!access) {
            continue;
          }
          // Assignment-target keys are not judged (read-face boundary; comparison / augmented forms still judged — runtime reads first)
          let chainEnd = access.end;
          while (chainEnd < raw.length && /\s/.test(raw[chainEnd])) {
            chainEnd += 1;
          }
          if (/^\s*=(?![=>])/.test(raw.slice(chainEnd))) {
            continue;
          }
          if (!reads.has(access.key)) {
            reads.set(access.key, {
              line,
              character: access.keyCharacter
            });
          }
        }
      }
      // Write-point open face (openness only suppresses encodeOnly, conservative direction): setdefault/update
      // calls — the method name is code, the whole mask line is judged; first-segment subscript dynamic access (read/write share
      // the shape; the mask blanks string content so quotes vanish; judged on the raw line, code positions verified on the mask
      // line). Anywhere in the line; not anchored to the line start.
      for (const receiver of alive) {
        if (
          new RegExp(`[^\\w.]${receiver}\\s*\\.\\s*(setdefault|update)\\s*\\(`).test(m) ||
          new RegExp(`[^\\w.]${receiver}\\s*[+|]=`).test(m)
        ) {
          open = true;
        }
        const dynamicPattern = new RegExp(`[^\\w.]${receiver}\\s*\\[`, 'g');
        let dynamicMatch: RegExpExecArray | null;
        while ((dynamicMatch = dynamicPattern.exec(raw)) !== null) {
          const head = dynamicMatch.index + 1;
          if (m.slice(head, head + receiver.length) !== receiver) {
            continue; // comment/string position
          }
          let after = dynamicMatch.index + dynamicMatch[0].length;
          while (after < raw.length && /\s/.test(raw[after])) {
            after += 1;
          }
          const nextChar = raw[after] ?? '';
          if (nextChar !== '"' && nextChar !== "'") {
            open = true;
            break;
          }
        }
      }
    }
    line += 1;
  }
  return { reads, open, passthrough };
}

/**
 * Round-trip field cross-check entry. createInputs/getInputs are both ImplMethodInputBinding
 * (SER-04/05 share the shape, paired by container.name); no pair / encode unknown or open /
 * decode passthrough → the container yields zero output. E − declared and declared − E go to the SER-03 lanes;
 * D − declared goes to the SER-04 lane; here we only trim differences inside the declared ∩ key set.
 */
// Content-identity memo (IDX-REL-003): diagnostics re-run on unchanged
// documents (config/registry triggers re-diagnose without an edit), so the
// shape derivation must not redo its work. Keyed by the full inputs (text +
// binding scopes); bounded — when over budget the oldest entry is evicted.
const roundTripMemo = new Map<string, RoundTripFieldFinding[]>();
const ROUND_TRIP_MEMO_MAX = 128;
const roundTripMemoStats = { hits: 0, misses: 0 };

/** Memo observability (tests + diagnostics budget audits) */
export function getRoundTripMemoStats(): { hits: number; misses: number; entries: number } {
  return { hits: roundTripMemoStats.hits, misses: roundTripMemoStats.misses, entries: roundTripMemo.size };
}

export function clearRoundTripMemoForTests(): void {
  roundTripMemo.clear();
  roundTripMemoStats.hits = 0;
  roundTripMemoStats.misses = 0;
}

const bindingKey = (binding: ImplMethodInputBinding): string =>
  `${binding.container.name}@${binding.defLine}:${binding.bodyStartLine}-${binding.bodyEndLine}:${binding.paramName}`;

export function computeRoundTripFieldFindings(
  text: string,
  createInputs: readonly ImplMethodInputBinding[],
  getInputs: readonly ImplMethodInputBinding[]
): RoundTripFieldFinding[] {
  const memoKey = `${text}\u0000${createInputs.map(bindingKey).join(',')}\u0000${getInputs.map(bindingKey).join(',')}`;
  const memoHit = roundTripMemo.get(memoKey);
  if (memoHit) {
    roundTripMemoStats.hits += 1;
    return memoHit;
  }
  roundTripMemoStats.misses += 1;
  const findings = computeRoundTripFieldFindingsUncached(text, createInputs, getInputs);
  if (roundTripMemo.size >= ROUND_TRIP_MEMO_MAX) {
    const oldest = roundTripMemo.keys().next().value;
    if (oldest !== undefined) {
      roundTripMemo.delete(oldest);
    }
  }
  roundTripMemo.set(memoKey, findings);
  return findings;
}

/** Unmemoized body of computeRoundTripFieldFindings (same contract). */
function computeRoundTripFieldFindingsUncached(
  text: string,
  createInputs: readonly ImplMethodInputBinding[],
  getInputs: readonly ImplMethodInputBinding[]
): RoundTripFieldFinding[] {
  const findings: RoundTripFieldFinding[] = [];
  if (createInputs.length === 0 || getInputs.length === 0) {
    return findings;
  }
  const masked = pythonCodeLines(text);
  const realLines = text.split(/\r?\n/);

  for (const getInput of getInputs) {
    const createInput = createInputs.find(
      candidate => candidate.container.name === getInput.container.name
    );
    if (!createInput) {
      continue;
    }
    const declared = new Set(getInput.container.properties.map(property => property.name));
    const encode = encodeShapeOf(masked, realLines, getInput);
    if (encode.kind !== 'literal' || encode.keys.size === 0) {
      continue;
    }
    const decode = decodeShapeOf(masked, realLines, createInput);
    if (decode.passthrough) {
      continue;
    }
    const source = containerSource(getInput.container);

    // encodeOnly: encode produces k (within the declaration) but decode never reads it — the value round-trips yet is silently
    // lost in the decoded object. Not judged while the decode domain is open (reads not exhausted; a non-read is not a fact).
    if (!decode.open) {
      for (const [key, at] of encode.keys) {
        if (!declared.has(key) || decode.reads.has(key)) {
          continue;
        }
        findings.push({
          line: at.line,
          character: at.character,
          length: Math.max(1, key.length),
          container: getInput.container.name,
          key,
          direction: 'encodeOnly',
          source,
          message: renderRoundTripEncodeOnlyMessage(getInput.container.name, key, source)
        });
      }
    }
    // decodeOnly: decode reads k (within the declaration) but encode does not produce it — at runtime that read
    // is always replaced by the whole-package default, always yielding the default.
    for (const [key, at] of decode.reads) {
      if (!declared.has(key) || encode.keys.has(key)) {
        continue;
      }
      findings.push({
        line: at.line,
        character: at.character,
        length: Math.max(1, key.length),
        container: getInput.container.name,
        key,
        direction: 'decodeOnly',
        source,
        message: renderRoundTripDecodeOnlyMessage(getInput.container.name, key, source)
      });
    }
  }
  return findings;
}

/** finding → diagnostic item (pure data; the extension side converts to vscode.Diagnostic, same-family shape). */
export function roundTripFieldFindingToItem(
  finding: RoundTripFieldFinding
): FixedDictConstructDiagnosticItem {
  return {
    range: {
      start: { line: finding.line, character: finding.character },
      end: { line: finding.line, character: finding.character + finding.length }
    },
    message: finding.message,
    severity: 'Warning',
    source: 'kbengine',
    code: FIXED_DICT_ROUND_TRIP_SCHEMA_DIAGNOSTIC_CODE
  };
}
