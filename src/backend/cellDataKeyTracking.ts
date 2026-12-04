/**
 * cellData script-added key tracking (KSEM-CELL-09): every key operation in
 * the document is classified into four origins — declared (def/component-slot
 * declared fields), builtin (engine built-ins), scriptAdded (new keys the
 * script explicitly writes at runtime), unknown (read-only never-written
 * unknown keys) — and each operation site gets a three-state existence
 * (present/absent/unknown). The CELL-10 wrong-key hint consumes it: only an
 * unknown key in a closed world ever gets a missing/spelling hint;
 * scriptAdded is legitimate code and is never misreported.
 *
 * Reuses the CELL-06/07 faces: scanCellDataKeyOperations (read/write/del +
 * lexical masking + constant keys + aliases), cellDataAliasState
 * (validity/escape), findNearestKeyMutation (scoped to the nearest write/del;
 * exported this batch). Delete evidence additionally carries pseudo
 * operations: `pop('literal')` = a del of that key; `clear()` = a del of
 * every known key (the key universe + previously introduced scriptAdded) —
 * recorded as pseudo and walked through the same flow as real dels.
 *
 * Honest boundaries (infer before showing; nothing is forced):
 * - write is always present (it exists after the write); read/get walk: the
 *   nearest effective write -> present, the nearest effective del (pseudo
 *   included) -> absent; neither -> the initial state;
 * - Initially: declared/builtin -> present (the engine creates them);
 *   scriptAdded -> unknown (when the introducing write sits in another scope
 *   the call order is unprovable, and same-domain ordering is also left
 *   undecided conservatively — the fact carries introducedLine and the
 *   consumer face may refine it); unknown -> unknown in an open world,
 *   absent in a closed one (cellData starts exactly as the universe keys;
 *   unwritten means absent);
 * - Open world (untrackable key-adding faces exist): dynamic-key index
 *   writes (the key is not a whole string literal), update(/setdefault( ->
 *   unknown keys are never declared absent;
 * - Aliases: operations on an invalid alias (rebound) are dropped whole (they
 *   operate on a different dict — neither evidence nor introduction); after
 *   an escape, existence is no longer provable (read -> unknown);
 * - popitem(/dynamic-key pop stay out of the evidence (which item popitem
 *   deletes is unprovable; a dynamic pop deletes a key outside the universe)
 *   — this batch's boundary; `self.cellData = {...}` whole reassignment is
 *   invisible under the same criteria as CELL-06.
 */
import { buildPythonCodeMask, findLineCommentIndex } from './globalDataIndexCore';
import { decodeStringLiteral } from './cellDataKeyAccess';
import {
  cellDataAliasNames,
  cellDataAliasState,
  findNearestKeyMutation,
  scanCellDataKeyOperations,
  type CellDataKeyOperation
} from './cellDataReadType';
import type { CellDataKeyEntry } from './cellDataCompletion';

/** The key's four origin classes. */
export type CellDataKeyClass = 'declared' | 'builtin' | 'scriptAdded' | 'unknown';

/** The operation site's three key-existence states. */
export type CellDataKeyPresence = 'present' | 'absent' | 'unknown';

/** The tracking fact of one key operation (one per effective operation). */
export interface CellDataKeyFact {
  op: CellDataKeyOperation;
  /** The four key-origin classes (consistent across all operations of one key). */
  keyClass: CellDataKeyClass;
  /** The universe entry (declared/builtin); scriptAdded/unknown -> null. */
  entry: CellDataKeyEntry | null;
  /** Existence at the operation site (write = always present after the write; read/get/del = the state before execution). */
  presence: CellDataKeyPresence;
  /** The first script-write line (zero-based); declared/builtin -> null. */
  introducedLine: number | null;
  /** An effective del happened after the last write (index del / pop('literal') / clear). */
  removedAfterWrite: boolean;
}

/** Line array + lexical mask + line-start offsets (shared by the open-world/pseudo-del scans). */
interface ScanFaces {
  lines: string[];
  mask: Uint8Array;
  lineStarts: number[];
}

function scanFacesOf(text: string): ScanFaces {
  const lineStarts: number[] = [0];
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '\n') {
      lineStarts.push(index + 1);
    }
  }
  return { lines: text.split(/\r?\n/), mask: buildPythonCodeMask(text), lineStarts };
}

/** Whether `[start,start+length)` is entirely code (the lexical mask all zero). */
function spanIsCode(mask: Uint8Array, start: number, length: number): boolean {
  for (let index = start; index < start + length; index += 1) {
    if (mask[index] !== 0) {
      return false;
    }
  }
  return true;
}

/** Regex metacharacter escaping (the receiver name `self.cellData` contains a dot). */
function escapeRegExp(name: string): string {
  return name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Strips the trailing line comment (a `#` outside quotes; none -> the original text). */
function stripLineComment(lineText: string): string {
  const at = findLineCommentIndex(lineText);
  return at === -1 ? lineText : lineText.slice(0, at);
}

/**
 * Whether the document has a dynamic key-adding face (open world): for the
 * receiver (self.cellData/alias),
 * - an index write whose key expression is not a whole string literal
 *   (variable/concatenation/f-string/number) — a write site the scan cannot
 *   resolve, so the added key is untrackable;
 * - `.update(` / `.setdefault(` — batch key addition is untrackable.
 * Single lines only (the same criteria as the operation scan); matched
 * segments must sit in the lexical code domain. Alias validity is not
 * adjudicated (conservative: a dynamic write through an invalid alias lands
 * on a different dict, which also counts as open).
 */
/**
 * Whether the document holds an untrackable key-adding face (the CELL-10
 * confidence criterion; the same verdict trackCellDataKeys uses internally,
 * so consumer faces need not each recompute it): dynamic-key index writes /
 * update( / setdefault(. Present -> open world; unknown keys never get a
 * definite missing report.
 */
export function cellDataKeyWorldOpen(text: string, extraReceivers?: readonly string[]): boolean {
  const receivers = extraReceivers && extraReceivers.length > 0
    ? extraReceivers
    : ['self.cellData', ...cellDataAliasNames(text)];
  return hasDynamicKeyAddition(text, receivers);
}

function hasDynamicKeyAddition(text: string, receivers: readonly string[]): boolean {
  const faces = scanFacesOf(text);
  for (const receiver of receivers) {
    const write = new RegExp(
      `(?<![.\\w])${escapeRegExp(receiver)}\\s*\\[([^\\]]*)\\][ \\t]*=(?!=)`,
      'g'
    );
    const mutators = new RegExp(
      `(?<![.\\w])${escapeRegExp(receiver)}\\s*\\.\\s*(?:update|setdefault)\\s*\\(`,
      'g'
    );
    for (let line = 0; line < faces.lines.length; line += 1) {
      const raw = faces.lines[line] ?? '';
      if (!raw.trim()) {
        continue;
      }
      const stripped = stripLineComment(raw);
      const lineStart = faces.lineStarts[line] ?? 0;
      for (const regex of [write, mutators]) {
        regex.lastIndex = 0;
        let match = regex.exec(stripped);
        while (match) {
          // Only the receiver head segment (word start to `[`/`.`) is checked for the code domain — the full match contains string
          // literals, which the mask marks non-code and would wrongly drop (the same criteria as scanCellDataKeyOperations)
          if (!spanIsCode(faces.mask, lineStart + match.index, receiver.length)) {
            match = regex.exec(stripped);
            continue;
          }
          if (regex === write && isWholeStringLiteral(match[1] ?? '')) {
            match = regex.exec(stripped);
            continue; // A whole-literal key -> already tracked by scan; not an open face
          }
          return true;
        }
      }
    }
  }
  return false;
}

/** Whether the key expression is exactly one string literal (same quote at both ends, no bare same quote inside). */
function isWholeStringLiteral(expr: string): boolean {
  const trimmed = expr.trim();
  const quoted = /^(['"])(?:\\.|(?!\1)[^\\])*\1$/.exec(trimmed);
  return quoted !== null && decodeStringLiteral(trimmed) !== null;
}

/** A pseudo-del operation (pop('literal') / clear(); walked through the same flow as real dels). */
interface PseudoDel extends CellDataKeyOperation {
  pseudo: true;
}

/**
 * Collects pseudo-del evidence: pop('literal') -> one del of that key;
 * clear() -> one del each for every key of the key universe plus the
 * scriptAdded keys introduced before that line (popitem/dynamic pops stay
 * out; see the module-header boundary). The receiver is recorded raw; the
 * walk adjudicates validity by alias state.
 */
function collectPseudoDels(
  faces: ScanFaces,
  receivers: readonly string[],
  universeKeys: readonly string[],
  introducedBefore: ReadonlyMap<string, number>
): PseudoDel[] {
  const out: PseudoDel[] = [];
  for (const receiver of receivers) {
    const popLiteral = new RegExp(
      `(?<![.\\w])${escapeRegExp(receiver)}\\s*\\.\\s*pop\\s*\\(\\s*(['"])(?:\\\\.|(?!\\1)[^\\\\])*\\1`,
      'g'
    );
    const clear = new RegExp(`(?<![.\\w])${escapeRegExp(receiver)}\\s*\\.\\s*clear\\s*\\(\\s*\\)`, 'g');
    for (let line = 0; line < faces.lines.length; line += 1) {
      const raw = faces.lines[line] ?? '';
      if (!raw.trim()) {
        continue;
      }
      const stripped = stripLineComment(raw);
      const lineStart = faces.lineStarts[line] ?? 0;
      popLiteral.lastIndex = 0;
      let match = popLiteral.exec(stripped);
      while (match) {
        // Only the receiver head segment is checked (the full match contains the key literal, which the mask marks non-code and would wrongly drop)
        if (spanIsCode(faces.mask, lineStart + match.index, receiver.length)) {
          const literal = match[0].slice(match[0].indexOf(match[1])).trim();
          const key = decodeStringLiteral(literal);
          if (key !== null) {
            out.push({
              key,
              line,
              kind: 'del',
              accessKind: 'get',
              receiver,
              exprStart: match.index,
              exprEnd: match.index + match[0].length,
              keyStart: match.index,
              keyEnd: match.index + match[0].length,
              defaultExpr: null,
              pseudo: true
            });
          }
        }
        match = popLiteral.exec(stripped);
      }
      clear.lastIndex = 0;
      match = clear.exec(stripped);
      while (match) {
        if (spanIsCode(faces.mask, lineStart + match.index, receiver.length)) {
          for (const key of universeKeys) {
            out.push({
              key,
              line,
              kind: 'del',
              accessKind: 'get',
              receiver,
              exprStart: match.index,
              exprEnd: match.index + match[0].length,
              keyStart: match.index,
              keyEnd: match.index + match[0].length,
              defaultExpr: null,
              pseudo: true
            });
          }
          for (const [key, introduced] of introducedBefore) {
            if (introduced < line) {
              out.push({
                key,
                line,
                kind: 'del',
                accessKind: 'get',
                receiver,
                exprStart: match.index,
                exprEnd: match.index + match[0].length,
                keyStart: match.index,
                keyEnd: match.index + match[0].length,
                defaultExpr: null,
                pseudo: true
              });
            }
          }
        }
        match = clear.exec(stripped);
      }
    }
  }
  out.sort((a, b) => (a.line - b.line) || (a.exprStart - b.exprStart));
  return out;
}

/**
 * Tracks every key operation in the document (one fact per effective
 * operation). entries is the key universe (the same shape as the Rust
 * cellDataKeys RPC: kind=defField/builtin/componentSlot). Operations on an
 * invalid alias (rebound) are dropped whole; existence walks the same CELL-06
 * walk (pseudo-dels merged in).
 */
export function trackCellDataKeys(
  text: string,
  entries: readonly CellDataKeyEntry[]
): CellDataKeyFact[] {
  const receivers = ['self.cellData', ...cellDataAliasNames(text)];
  const allOps = scanCellDataKeyOperations(text, receivers);
  const validOps: CellDataKeyOperation[] = [];
  const escapes = new Map<CellDataKeyOperation, { line: number } | null>();
  for (const op of allOps) {
    if (op.receiver === 'self.cellData') {
      escapes.set(op, null);
      validOps.push(op);
      continue;
    }
    const alias = cellDataAliasState(text, op.receiver, op.line);
    if (!alias.valid) {
      continue; // Rebound: it operates on a different dict; dropped whole
    }
    escapes.set(op, alias.escaped ? { line: alias.escapedLine ?? alias.aliasLine } : null);
    validOps.push(op);
  }

  const universe = new Map<string, CellDataKeyEntry>();
  for (const entry of entries) {
    if (!universe.has(entry.key)) {
      universe.set(entry.key, entry);
    }
  }
  const writeLinesByKey = new Map<string, number[]>();
  for (const op of validOps) {
    if (op.kind === 'write') {
      const list = writeLinesByKey.get(op.key);
      if (list) {
        list.push(op.line);
      } else {
        writeLinesByKey.set(op.key, [op.line]);
      }
    }
  }

  const keyClassOf = (key: string): CellDataKeyClass => {
    const entry = universe.get(key);
    if (entry) {
      return entry.kind === 'builtin' ? 'builtin' : 'declared';
    }
    return writeLinesByKey.has(key) ? 'scriptAdded' : 'unknown';
  };
  const introducedLineOf = (key: string): number | null => {
    if (keyClassOf(key) !== 'scriptAdded') {
      return null;
    }
    return Math.min(...(writeLinesByKey.get(key) as number[]));
  };

  const faces = scanFacesOf(text);
  const universeKeys = [...universe.keys()];
  const introducedBefore = new Map<string, number>();
  for (const [key, lines] of writeLinesByKey) {
    if (!universe.has(key)) {
      introducedBefore.set(key, Math.min(...lines));
    }
  }
  const pseudo = collectPseudoDels(faces, receivers, universeKeys, introducedBefore);
  const worldOpen = hasDynamicKeyAddition(text, receivers);

  const delLinesByKey = new Map<string, number[]>();
  for (const op of [...validOps, ...pseudo]) {
    if (op.kind === 'del') {
      const list = delLinesByKey.get(op.key);
      if (list) {
        list.push(op.line);
      } else {
        delLinesByKey.set(op.key, [op.line]);
      }
    }
  }

  const facts: CellDataKeyFact[] = [];
  for (const op of validOps) {
    const keyClass = keyClassOf(op.key);
    let presence: CellDataKeyPresence;
    if (op.kind === 'write') {
      presence = 'present';
    } else {
      const mutation = findNearestKeyMutation([...validOps, ...pseudo], op, text);
      const escape = escapes.get(op) ?? null;
      if (mutation && (!escape || mutation.line > escape.line)) {
        presence = mutation.kind === 'write' ? 'present' : 'absent';
      } else if (escape) {
        presence = 'unknown';
      } else if (keyClass === 'declared' || keyClass === 'builtin') {
        presence = 'present';
      } else if (keyClass === 'scriptAdded') {
        presence = 'unknown'; // Call order/scope unprovable; the fact carries introducedLine
      } else {
        presence = worldOpen ? 'unknown' : 'absent';
      }
    }
    const writeLines = writeLinesByKey.get(op.key);
    const lastWrite = writeLines ? Math.max(...writeLines) : null;
    const delLines = delLinesByKey.get(op.key);
    const removedAfterWrite =
      lastWrite !== null && delLines !== undefined && delLines.some(line => line > lastWrite);
    facts.push({
      op,
      keyClass,
      entry: universe.get(op.key) ?? null,
      presence,
      introducedLine: introducedLineOf(op.key),
      removedAfterWrite
    });
  }
  return facts;
}
