/**
 * FIXED_DICT sub-field subscript chain (KSEM-STRUCT-02): receiver + access-segment probing and per-level type
 * resolution for the `data["pos"]["x"]` / `self.<FD property>.get("pos")["x"]` shapes.
 *
 * Engine ground truth (fixeddict.h:pyscript::Map, anchored by the 2026-11-13 STRUCT-01 inventory):
 * a runtime FixedDict is a dict subclass; mp_subscript string subscripts and the items/keys/
 * values/get dict methods are the read surface the engine actually supports; integer subscripts with key-type
 * mismatch and string keys on arrays are likewise not followed. Probing accepts only these two shapes (`[...]` subscript
 * and `.get(...)`); content is a key segment only when a string literal; numbers/slices/expressions are always index segments, resolving to an honest broken chain).
 *
 * Pure logic module: reads no files, reads no config, does not import vscode -- line text plus a type registry
 * (definitionWorkspace CustomTypeInfo snapshot) in; context/resolution result out.
 * Data fidelity relies on CustomTypeInfo's high-fidelity surface (field names / typeStructure inline array
 * tree / declaration lines); the low-fidelity field_refs surface carries no layout (STRUCT-01 §4 agreement).
 */
import type { CustomTypeInfo, CustomTypePropertyInfo } from '../definitionWorkspace';
import { FIXED_DICT_TYPE_NAME } from './kbengineMetadata';
import {
  PYTHON_TYPE_STUB_FALLBACK,
  resolveAnnotationTypeWithReason,
  resolveCustomTypePropertyAnnotation
} from '../pythonTypeStubs';

/** Access segment: string key (subscript/get forms) or subscript (number/slice/unknown expression). */
export type FixedDictChainSegment =
  | {
      kind: 'key';
      key: string;
      /** Key string content range (quotes excluded, zero-based columns): closed segment [keyStart, keyEnd); open segment keyEnd=null */
      keyStart: number;
      keyEnd: number | null;
      /** Access form: `[K]` subscript / `.get(K)` method */
      form: 'subscript' | 'get';
    }
  | {
      kind: 'index';
      /** Access form: `[i]` subscript / `.get(i)` method (content statically unknowable, always an index segment) */
      form: 'subscript' | 'get';
    };

/** Subscript chain context at the cursor. */
export interface FixedDictSubscriptChainContext {
  /** Receiver expression (`self.<property>` or a bare local name; whitespace normalized) */
  receiver: string;
  /** Receiver first column (zero-based) */
  receiverStart: number;
  /** Access segments before the cursor (including the cursor segment), in order of appearance */
  segments: FixedDictChainSegment[];
  /** Caret state: inside an unterminated quoted key (completion face) / resting on that quoted text (hover-jump face) */
  cursor: 'open-key' | 'key';
  /** Replacement start for open-key (zero-based column; end = cursor column) */
  replaceStart: number;
}

/** In-line comment position check (line-level heuristic, same semantics as the isKeyInsideLineComment family): track
 * quote state; anything after # is a comment; triple-quoted multi-line shapes are outside the line-level probing surface. */
function positionInsideLineComment(lineText: string, character: number): boolean {
  let quote: string | null = null;
  for (let i = 0; i < character; i += 1) {
    const ch = lineText[i];
    if (quote !== null) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#') {
      return true;
    }
  }
  return false;
}

/** Skip the string literal starting at column i (to the closing quote; \\ escapes supported), returning the column after the closing quote;
 * return -1 when unclosed within the line (chain parse gives up, honest, no guessing). */
function skipStringLiteral(lineText: string, i: number): number {
  const quote = lineText[i];
  let j = i + 1;
  while (j < lineText.length) {
    const ch = lineText[j];
    if (ch === '\\') {
      j += 2;
      continue;
    }
    if (ch === quote) {
      return j + 1;
    }
    j += 1;
  }
  return -1;
}

/** Candidate receivers: the whole `self.<property>` shape or a bare identifier; mid-dot segments (property
 * paths) are not receivers. Returned in order of appearance. */
function receiverCandidates(lineText: string): Array<{ start: number; end: number }> {
  const candidates: Array<{ start: number; end: number }> = [];
  const identifier = /[A-Za-z_]\w*/g;
  let match: RegExpExecArray | null;
  while ((match = identifier.exec(lineText)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    const name = match[0];
    const isSelfProp = name === 'self' && /^\.([A-Za-z_]\w*)/.test(lineText.slice(end));
    if (isSelfProp) {
      // the whole self.<prop> as receiver (one property level only: the def property surface; the engine does not support
      // property pass-through on deeper dot chains, so not accepted)
      const prop = /^\.([A-Za-z_]\w*)/.exec(lineText.slice(end)) as RegExpExecArray;
      candidates.push({ start, end: end + 1 + prop[1].length });
      identifier.lastIndex = end;
      continue;
    }
    // previous non-whitespace char is '.' -> mid-property segment (the self shape was fully taken above), skip
    const before = lineText.slice(0, start).trimEnd();
    if (before.endsWith('.')) {
      continue;
    }
    candidates.push({ start, end });
  }
  return candidates;
}

interface ParsedChainAtom {
  segment: FixedDictChainSegment;
  /** Column after this segment (where chain parsing continues) */
  end: number;
  /** Quoted-text origin when the quote stays unterminated at line end: the quoted fragment begins here and runs to the caret */
  contentStart: number | null;
  /** Bare open segment (after `[`/`.get(` no quote and no content to line end): counts as a key position only
   * when the cursor directly follows the opening bracket (typed expression fragments are not taken over, avoiding key completion at expression positions) */
  bare: boolean;
}

/** Parse one access segment starting at column pos (`[K]` / `[i]` / `.get(K)`); return null when not
 * an access segment. Open key string segments (no closing quote before line end, or the empty segment with the
 * cursor right after `[`/`.get(`) record contentStart for the caller to classify against the cursor. The line-end
 * shape with closing quote typed but closing bracket missing is accepted as closed (chain stops there) -- the cursor can still be classified inside the key string. */
function parseChainAtomAt(lineText: string, pos: number): ParsedChainAtom | null {
  // Form one: `[ ... ]` subscript
  if (lineText[pos] === '[') {
    let i = pos + 1;
    while (i < lineText.length && /\s/.test(lineText[i])) {
      i += 1;
    }
    const quote = lineText[i];
    if (quote === '"' || quote === "'") {
      let j = i + 1;
      while (j < lineText.length && lineText[j] !== quote && lineText[j] !== '\\') {
        j += 1;
      }
      if (j < lineText.length && lineText[j] === quote) {
        let k = j + 1;
        while (k < lineText.length && /\s/.test(lineText[k])) {
          k += 1;
        }
        if (k >= lineText.length) {
          // Line-end shape with the closing quote typed but `]` missing: accepted as a closed segment, chain ends at line end
          return {
            segment: { kind: 'key', key: lineText.slice(i + 1, j), keyStart: i + 1, keyEnd: j, form: 'subscript' },
            end: lineText.length,
            contentStart: null,
            bare: false
          };
        }
        if (lineText[k] !== ']') {
          return null;
        }
        return {
          segment: { kind: 'key', key: lineText.slice(i + 1, j), keyStart: i + 1, keyEnd: j, form: 'subscript' },
          end: k + 1,
          contentStart: null,
          bare: false
        };
      }
      // Open key string (unclosed at line end)
      return {
        segment: { kind: 'key', key: '', keyStart: i + 1, keyEnd: null, form: 'subscript' },
        end: lineText.length,
        contentStart: i + 1,
        bare: false
      };
    }
    // Non-string content: number/slice/expression -> index segment (statically unknowable, broken chain at resolve time)
    let depth = 1;
    let j = i;
    while (j < lineText.length) {
      const ch = lineText[j];
      if (ch === '[') {
        depth += 1;
      } else if (ch === ']') {
        depth -= 1;
        if (depth === 0) {
          break;
        }
      } else if (ch === '"' || ch === "'") {
        const after = skipStringLiteral(lineText, j);
        if (after < 0) {
          return null;
        }
        j = after;
        continue;
      }
      j += 1;
    }
    if (j >= lineText.length) {
      // `[` unclosed: counts as a key position only when the cursor directly follows the opening bracket (empty fragment); typed expression fragments are not taken over
      return {
        segment: { kind: 'key', key: '', keyStart: i, keyEnd: null, form: 'subscript' },
        end: lineText.length,
        contentStart: i,
        bare: true
      };
    }
    return { segment: { kind: 'index', form: 'subscript' }, end: j + 1, contentStart: null, bare: false };
  }
  // Form two: `.get(...)` method
  const getForm = /^\.get\s*\(/.exec(lineText.slice(pos));
  if (!getForm) {
    return null;
  }
  let i = pos + getForm[0].length;
  while (i < lineText.length && /\s/.test(lineText[i])) {
    i += 1;
  }
  const quote = lineText[i];
  if (quote === '"' || quote === "'") {
    let j = i + 1;
    while (j < lineText.length && lineText[j] !== quote && lineText[j] !== '\\') {
      j += 1;
    }
    if (j < lineText.length && lineText[j] === quote) {
      let k = j + 1;
      while (k < lineText.length && /\s/.test(lineText[k])) {
        k += 1;
      }
      if (k >= lineText.length) {
        // Line-end shape with the closing quote typed but `)` missing: accepted as a closed segment, chain ends at line end
        return {
          segment: { kind: 'key', key: lineText.slice(i + 1, j), keyStart: i + 1, keyEnd: j, form: 'get' },
          end: lineText.length,
          contentStart: null,
          bare: false
        };
      }
      if (lineText[k] !== ')') {
        return null;
      }
      return {
        segment: { kind: 'key', key: lineText.slice(i + 1, j), keyStart: i + 1, keyEnd: j, form: 'get' },
        end: k + 1,
        contentStart: null,
        bare: false
      };
    }
    return {
      segment: { kind: 'key', key: '', keyStart: i + 1, keyEnd: null, form: 'get' },
      end: lineText.length,
      contentStart: i + 1,
      bare: false
    };
  }
  if (i >= lineText.length) {
    // Completion shape with the cursor right after `.get(`: empty open segment
    return {
      segment: { kind: 'key', key: '', keyStart: i, keyEnd: null, form: 'get' },
      end: lineText.length,
      contentStart: i,
      bare: true
    };
  }
  // .get(variable/expression): key statically unknowable -> index segment
  let depth = 1;
  let j = i;
  while (j < lineText.length) {
    const ch = lineText[j];
    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        break;
      }
    } else if (ch === '"' || ch === "'") {
      const after = skipStringLiteral(lineText, j);
      if (after < 0) {
        return null;
      }
      j = after;
      continue;
    }
    j += 1;
  }
  if (j >= lineText.length) {
    return null;
  }
  return { segment: { kind: 'index', form: 'get' }, end: j + 1, contentStart: null, bare: false };
}

/**
 * FIXED_DICT subscript chain context at the cursor (same-line probing, same semantics as the cellData key family):
 * cursor on key string content -> cursor='key' (hover/goto surface); cursor inside an open key string
 * fragment -> cursor='open-key' (completion surface). No key position on the chain (integer/expression subscript positions,
 * the receiver itself, outside the closing bracket) or inside a line comment -> null (not taken over; handed back to the existing chain).
 */
export function fixedDictSubscriptContextAt(
  lineText: string,
  character: number
): FixedDictSubscriptChainContext | null {
  if (character < 0 || character > lineText.length) {
    return null;
  }
  if (positionInsideLineComment(lineText, character)) {
    return null;
  }
  for (const candidate of receiverCandidates(lineText)) {
    // Parse segment by segment from the receiver's end
    const atoms: ParsedChainAtom[] = [];
    let pos = candidate.end;
    for (;;) {
      while (pos < lineText.length && /\s/.test(lineText[pos])) {
        pos += 1;
      }
      const atom = pos < lineText.length ? parseChainAtomAt(lineText, pos) : null;
      if (!atom) {
        break;
      }
      atoms.push(atom);
      if (atom.contentStart !== null) {
        break; // An open segment is always at line end; chain parsing stops here
      }
      pos = atom.end;
    }
    if (atoms.length === 0) {
      continue;
    }
    const receiver = lineText.slice(candidate.start, candidate.end).replace(/\s+/g, '');
    for (let s = 0; s < atoms.length; s += 1) {
      const atom = atoms[s];
      if (atom.segment.kind !== 'key') {
        continue;
      }
      if (atom.contentStart === null) {
        // Closed key string: cursor inside the content range -> key state (up to this segment; later segments are irrelevant to the cursor)
        if (character >= atom.segment.keyStart && character < (atom.segment.keyEnd ?? -1)) {
          return {
            receiver,
            receiverStart: candidate.start,
            segments: atoms.slice(0, s + 1).map(entry => entry.segment),
            cursor: 'key',
            replaceStart: -1
          };
        }
        continue;
      }
      // Open key string: cursor at or after the content start and the fragment has no quote/backslash -> open-key; a bare open segment
      // (no quote after `[`/`.get(`) accepts only an empty fragment -- expressions being typed are not taken over
      if (character >= atom.contentStart) {
        const fragment = lineText.slice(atom.contentStart, character);
        const fragmentOk = atom.bare ? fragment.length === 0 : /^[^"'\\]*$/.test(fragment);
        if (fragmentOk) {
          return {
            receiver,
            receiverStart: candidate.start,
            segments: [
              ...atoms.slice(0, s).map(entry => entry.segment),
              { ...atom.segment, key: fragment, keyStart: atom.contentStart }
            ],
            cursor: 'open-key',
            replaceStart: character - fragment.length
          };
        }
      }
    }
  }
  return null;
}

/** Integer/slice/unknown-expression subscript segments inside the chain: an integer subscript on an array = element position (STRUCT-03 receiver
 * typing and the resolver's array state consumption); an unknown expression subscript inside the chain = an honest broken chain. */

/** Chain state being resolved: a FIXED_DICT container or an array whose elements are FIXED_DICT. */
type FixedDictChainState =
  | { kind: 'fd'; info: CustomTypeInfo }
  | { kind: 'array'; element: CustomTypeInfo };

/** Python annotation -> chain state: FIXED_DICT class name -> fd; FixedArray[X] (X a FIXED_DICT
 * class name) -> array; everything else (scalars/list/array elements that are not FD) -> null = this surface does not take over.
 * KSEM-STRUCT-07: implementedBy types produce no chain state -- the in-memory form is the implementing class's structure,
 * Properties keys belong to the transport form, and dict key surfaces do not take over the in-memory form (same for array elements). */
function chainStateFromAnnotation(
  annotation: string,
  customTypes: readonly CustomTypeInfo[]
): FixedDictChainState | null {
  const fd = customTypes.find(
    info =>
      info.name === annotation &&
      info.aliasType === FIXED_DICT_TYPE_NAME &&
      !info.implementedBy
  );
  if (fd) {
    return { kind: 'fd', info: fd };
  }
  const array = /^FixedArray\[(.+)\]$/.exec(annotation);
  if (array) {
    const element = customTypes.find(
      info =>
        info.name === array[1] &&
        info.aliasType === FIXED_DICT_TYPE_NAME &&
        !info.implementedBy
    );
    if (element) {
      return { kind: 'array', element };
    }
  }
  return null;
}

/** Chain depth is bounded (honest limit: deeper chains are a pathological type graph, not followed). */
const FIXED_DICT_CHAIN_MAX_SEGMENTS = 8;

/**
 * KSEM-STRUCT-07: implementedBy FD container recognition (matched directly after annotation resolution).
 *
 * Engine ground truth (customtypes.md/types.md, anchored by the 2026-11-13 inventory): implementedBy
 * redefines the **in-memory form** of a FIXED_DICT -- whatever createObjFromDict returns is what the
 * script side sees (the official example is a list subclass, with keys/access defined by the implementing
 * class); the engine only restores the FIXED_DICT dict at storage and network transport (getDictFromObj
 * boundary). So Properties keys describe only the **transport/storage form**; subscript keys of the
 * in-memory form are unknowable, and dict key surfaces (completion/hover/goto/construction checks)
 * never take over -- implementing objects are not treated as TypedDict. Non-FD custom types cannot
 * pass chainStateFromAnnotation's aliasType gate anyway, so likewise not taken over.
 */
export function implementedByFixedDictOfAnnotation(
  annotation: string | null | undefined,
  customTypes: readonly CustomTypeInfo[]
): CustomTypeInfo | null {
  const trimmed = annotation?.trim();
  if (!trimmed) {
    return null;
  }
  return customTypes.find(
    info =>
      info.name === trimmed &&
      info.aliasType === FIXED_DICT_TYPE_NAME &&
      !!info.implementedBy
  ) ?? null;
}

/** Key resolution result: container = the FIXED_DICT type the key lives in; field/annotation are the key hit surfaces. */
export interface FixedDictKeyResolution {
  container: CustomTypeInfo;
  /** The field hit by the key (a types.xml Properties child element); null on miss (the completion surface
   * then offers all fields, and hover/goto miss accordingly and hand back) */
  field: CustomTypePropertyInfo | null;
  /** The hit field's Python annotation (Any/unresolvable -> null; shown only when inferable) */
  annotation: string | null;
}

/**
 * Resolve the subscript chain's key level by level: after all prefixSegments resolve they must land on a FIXED_DICT
 * container, then the key field is looked up. Honest boundaries: non-FD root, unknown key in the chain, integer subscript
 * on an FD, string key on an array (engine Map keys are strings, array subscripts are integers; neither direction is followed),
 * over-deep chain -> null; root/field resolution reuses pythonTypeStubs' single resolution chain (alias cycles and inline array
 * trees already have cycle detection and the FixedArray shape at that layer).
 */
export function resolveFixedDictSubscriptKey(
  rootTypeName: string | null | undefined,
  prefixSegments: readonly FixedDictChainSegment[],
  key: string,
  customTypes: readonly CustomTypeInfo[]
): FixedDictKeyResolution | null {
  const trimmedRoot = rootTypeName?.trim();
  if (!trimmedRoot) {
    return null;
  }
  const rootResolved = resolveAnnotationTypeWithReason(trimmedRoot, customTypes);
  // KSEM-STRUCT-03: the root may be an already-semanticized annotation shape (subscript RHS / iteration typing produces
  // `FixedArray[<element>]`), and when no type name resolves, retry once with the original annotation text
  const state = chainStateFromAnnotation(rootResolved.annotation, customTypes) ??
    chainStateFromAnnotation(trimmedRoot, customTypes);
  return walkFixedDictChainKeys(state, prefixSegments, key, customTypes, chainStateFromAnnotation);
}

/**
 * Key stepping core (walk one prefix segment, place the final key): shared by two resolution surfaces --
 * - in-memory form (resolveFixedDictSubscriptKey): implementedBy containers yield no chain
 *   state (STRUCT-07 semantics; implementing objects are not treated as TypedDict);
 * - wire form (resolveWireDictSubscriptKeyFromContainer, KSEM-SER-04):
 *   the argument is itself the transport dict, so implementedBy containers are accepted (nested fields too).
 * Broken-chain boundaries are identical on both surfaces: unknown key in the chain, integer subscript on
 * an FD, string key on an array, over-deep chain, prefix exhausted without landing on an FD -> null.
 */
export function walkFixedDictChainKeys(
  initialState: FixedDictChainState | null,
  prefixSegments: readonly FixedDictChainSegment[],
  key: string,
  customTypes: readonly CustomTypeInfo[],
  stateFromAnnotation: (annotation: string, customTypes: readonly CustomTypeInfo[]) => FixedDictChainState | null
): FixedDictKeyResolution | null {
  if (prefixSegments.length > FIXED_DICT_CHAIN_MAX_SEGMENTS) {
    return null;
  }
  let state = initialState;
  for (const segment of prefixSegments) {
    if (!state) {
      return null;
    }
    if (segment.kind === 'key') {
      if (state.kind !== 'fd') {
        return null; // String key on an array: an access the engine does not support, broken chain
      }
      const field = state.info.properties.find(property => property.name === segment.key);
      if (!field) {
        return null; // Unknown key in the chain: honest broken chain (open-world keys are not guessed)
      }
      const annotation = resolveCustomTypePropertyAnnotation(field, customTypes);
      state = stateFromAnnotation(annotation, customTypes);
    } else {
      if (state.kind !== 'array') {
        return null; // Integer/expression subscript on a FIXED_DICT: key type mismatch, broken chain
      }
      state = { kind: 'fd', info: state.element };
    }
  }
  if (!state || state.kind !== 'fd') {
    return null;
  }
  const field = state.info.properties.find(property => property.name === key) ?? null;
  if (!field) {
    return { container: state.info, field: null, annotation: null };
  }
  const annotation = resolveCustomTypePropertyAnnotation(field, customTypes);
  return {
    container: state.info,
    field,
    annotation: annotation === PYTHON_TYPE_STUB_FALLBACK ? null : annotation
  };
}

/**
 * Wire-form chain state (KSEM-SER-04): FIXED_DICT class name -> fd, FixedArray[X] (X a
 * FIXED_DICT) -> array, **no implementedBy gate** -- createObjFromDict's argument
 * is the transport dict already built recursively by createFromStreamEx (datatype.cpp:2673 nested FD fields
 * are wire FixedDicts too), so the keys of a nested implementedBy container are its types.xml declared
 * fields, accepted as-is; this and the in-memory chainStateFromAnnotation (STRUCT-07 no-takeover semantics)
 * are two sets of semantics over the same registry; do not mix them.
 */
function wireChainStateFromAnnotation(
  annotation: string,
  customTypes: readonly CustomTypeInfo[]
): FixedDictChainState | null {
  const fd = customTypes.find(
    info => info.name === annotation && info.aliasType === FIXED_DICT_TYPE_NAME
  );
  if (fd) {
    return { kind: 'fd', info: fd };
  }
  const array = /^FixedArray\[(.+)\]$/.exec(annotation);
  if (array) {
    const element = customTypes.find(
      info => info.name === array[1] && info.aliasType === FIXED_DICT_TYPE_NAME
    );
    if (element) {
      return { kind: 'array', element };
    }
  }
  return null;
}

/**
 * KSEM-SER-04: resolve subscript chain keys from an already-given FD container (wire form) --
 * the key surface of createObjFromDict's argument dict. The container may be an implementedBy FD (the argument
 * is the transport form itself); nested fields step in wire form. Broken-chain boundaries match the in-memory form.
 */
export function resolveWireDictSubscriptKeyFromContainer(
  container: CustomTypeInfo,
  prefixSegments: readonly FixedDictChainSegment[],
  key: string,
  customTypes: readonly CustomTypeInfo[]
): FixedDictKeyResolution | null {
  return walkFixedDictChainKeys(
    { kind: 'fd', info: container },
    prefixSegments,
    key,
    customTypes,
    wireChainStateFromAnnotation
  );
}

/** Upper bound on lines looked back for an alias receiver (a bounded window of the same order as the assignment local-variable continuation surface). */
export const FIXED_DICT_CHAIN_ALIAS_LOOKBACK_LINES = 200;

/** Alias indirection depth limit (receiver -> assignment source -> one more level; deeper is honestly not followed). */
const FIXED_DICT_CHAIN_ALIAS_MAX_DEPTH = 2;

/** Subscript atom classification: integer/variable subscript / string key / slice; undecidable -> null (broken chain). */
type SubscriptAtomKind = 'index' | 'key' | 'slice';

/** Bracket pairing (quote-aware): position of the `]` matching the `[` at open; return -1 when unclosed. */
function matchBracket(text: string, open: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (quote !== null) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '[') {
      depth += 1;
    } else if (ch === ']') {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

/** Subscript content classification: a top-level `:` (quote-aware) -> slice; the whole segment exactly one string literal ->
 * key; empty/undecidable -> null; everything else (number/variable/expression) -> integer subscript. */
function classifySubscriptContent(content: string): SubscriptAtomKind | null {
  const trimmed = content.trim();
  if (!trimmed) {
    return null;
  }
  let quote: string | null = null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (quote !== null) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ':') {
      return 'slice';
    }
  }
  if (/^"(?:[^"\\]|\\.)*"$/.test(trimmed) || /^'(?:[^'\\]|\\.)*'$/.test(trimmed)) {
    return 'key';
  }
  return 'index';
}

/**
 * RHS/iteration expression -> base + subscript atom chain (e.g. `self.bag[0]`, `bags[1:]`,
 * `matrix[0][1]`). base must be exactly `self.<prop>` or a bare identifier; only whitespace between groups;
 * `.x`/operators or other debris after a group -> null (not a simple chain, honestly not followed). No subscript returns null
 * (the caller handles the simple shape itself).
 */
function parseSubscriptChain(expr: string): { base: string; atoms: SubscriptAtomKind[] } | null {
  let quote: string | null = null;
  let baseEnd = -1;
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
    if (quote !== null) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '[') {
      baseEnd = i;
      break;
    }
  }
  if (baseEnd < 0) {
    return null;
  }
  const base = expr.slice(0, baseEnd).trim();
  if (!/^self\s*\.\s*[A-Za-z_]\w*$/.test(base) && !/^[A-Za-z_]\w*$/.test(base)) {
    return null;
  }
  const atoms: SubscriptAtomKind[] = [];
  let pos = baseEnd;
  for (;;) {
    while (pos < expr.length && /\s/.test(expr[pos])) {
      pos += 1;
    }
    if (pos >= expr.length) {
      break;
    }
    if (expr[pos] !== '[') {
      return null;
    }
    const close = matchBracket(expr, pos);
    if (close < 0) {
      return null;
    }
    const atom = classifySubscriptContent(expr.slice(pos + 1, close));
    if (atom === null) {
      return null;
    }
    atoms.push(atom);
    pos = close + 1;
  }
  return atoms.length > 0 ? { base, atoms } : null;
}

/** Array annotation -> element annotation (`FixedArray[X]`/`list[X]` -> X, peeling one nesting level);
 * non-array (integer subscript on FIXED_DICT = illegal subscript type) or element without a declaration (Any) -> null. */
function takeArrayElementAnnotation(annotation: string): string | null {
  const match = /^(?:FixedArray|list)\[(.+)\]$/.exec(annotation.trim());
  if (!match) {
    return null;
  }
  const element = match[1].trim();
  if (!element || element === PYTHON_TYPE_STUB_FALLBACK) {
    return null;
  }
  return element;
}

/** Recursively produced root text -> annotation: `FixedArray[…]`/`list[…]` pass through verbatim (the resolver side
 * has a native fallback arm); everything else goes through the resolution chain by type name. */
function annotateRootText(raw: string, customTypes: readonly CustomTypeInfo[]): string {
  const trimmed = raw.trim();
  if (/^(?:FixedArray|list)\[/.test(trimmed)) {
    return trimmed;
  }
  return resolveAnnotationTypeWithReason(trimmed, customTypes).annotation;
}

/** Assignment RHS / for iteration expression -> root annotation or type name. Simple shapes (self.<prop>/bare name) keep the
 * old contract (return the def <Type> verbatim/recursive result); subscript chain shapes (KSEM-STRUCT-03) peel by
 * atom level by level: integer subscript = take the element, slice = keep the array shape, string key = broken chain (illegal
 * on arrays; the FD field alias surface is not in this batch); call/operator and other dynamic shapes do not enter the chain. Without a registry
 * (customTypes absent) the subscript chain is not followed -- old caller behavior unchanged. */
async function resolveRootExprFromRhs(
  expr: string,
  lines: readonly string[],
  lineIndex: number,
  resolveSelfPropertyType: (propertyName: string) => Promise<string | null | undefined>,
  customTypes: readonly CustomTypeInfo[] | undefined,
  depth: number
): Promise<string | null> {
  const trimmed = expr.trim();
  const selfProp = /^self\s*\.\s*([A-Za-z_]\w*)$/.exec(trimmed);
  if (selfProp) {
    return (await resolveSelfPropertyType(selfProp[1])) ?? null;
  }
  if (/^[A-Za-z_]\w*$/.test(trimmed)) {
    return fixedDictChainRootType(trimmed, lines, lineIndex, resolveSelfPropertyType, customTypes, depth + 1);
  }
  const chain = parseSubscriptChain(trimmed);
  if (!chain || !customTypes) {
    return null;
  }
  let current: string | null;
  const baseSelf = /^self\s*\.\s*([A-Za-z_]\w*)$/.exec(chain.base);
  if (baseSelf) {
    const typeName = await resolveSelfPropertyType(baseSelf[1]);
    if (!typeName) {
      return null;
    }
    current = resolveAnnotationTypeWithReason(typeName, customTypes).annotation;
  } else {
    const baseRoot = await fixedDictChainRootType(
      chain.base, lines, lineIndex, resolveSelfPropertyType, customTypes, depth + 1
    );
    if (!baseRoot) {
      return null;
    }
    current = annotateRootText(baseRoot, customTypes);
  }
  if (current === PYTHON_TYPE_STUB_FALLBACK) {
    return null;
  }
  for (const atom of chain.atoms) {
    if (!current) {
      return null;
    }
    if (atom === 'index') {
      current = takeArrayElementAnnotation(current);
    } else if (atom === 'slice') {
      if (!/^(?:FixedArray|list)\[.+\]$/.test(current)) {
        return null;
      }
    } else {
      return null; // String key: honest broken chain
    }
  }
  return current;
}

/**
 * Receiver expression -> root type name/annotation. `self.<property>` locates directly; a bare local name walks up to the nearest
 * binding (200-line window, depth <= 2):
 * - `x = self.<property>` / `x = y` assignment (old surface, contract unchanged);
 * - `for x in ITER:` iteration target (KSEM-STRUCT-03): peel one `FixedArray[…]` level off ITER's
 *   annotation to get the element annotation -- array iteration inherits the element structure; iterating an FD (dict)
 *   yields key strings, anything non-array honestly misses;
 * - `x = self.<property>[0]` subscript RHS (KSEM-STRUCT-03): integer subscript takes the element, slice
 *   keeps the array shape, string keys/calls/operators are not followed.
 * The result may be def `<Type>` verbatim or a semantic annotation (`FixedArray[…]`); both resolver sides
 * accept either. The locator is injected by the caller (EntityMappingManager.resolvePropertyDefinitionInfo);
 * the registry snapshot (5 params) supports element/slice typing; when absent the new shapes are not followed (pure logic, testable).
 */
export async function fixedDictChainRootType(
  receiver: string,
  lines: readonly string[],
  lineIndex: number,
  resolveSelfPropertyType: (propertyName: string) => Promise<string | null | undefined>,
  customTypes?: readonly CustomTypeInfo[],
  depth = 0
): Promise<string | null> {
  if (receiver.startsWith('self.')) {
    const propertyName = receiver.slice('self.'.length);
    if (!/^[A-Za-z_]\w*$/.test(propertyName)) {
      return null;
    }
    return (await resolveSelfPropertyType(propertyName)) ?? null;
  }
  if (depth >= FIXED_DICT_CHAIN_ALIAS_MAX_DEPTH || !/^[A-Za-z_]\w*$/.test(receiver)) {
    return null;
  }
  for (
    let line = Math.min(lineIndex, lines.length) - 1;
    line >= Math.max(0, lineIndex - FIXED_DICT_CHAIN_ALIAS_LOOKBACK_LINES);
    line -= 1
  ) {
    const assign = /^\s*([A-Za-z_]\w*)\s*=\s*(?!=)(.+?)\s*$/.exec(lines[line]);
    if (assign && assign[1] === receiver) {
      return resolveRootExprFromRhs(assign[2], lines, line, resolveSelfPropertyType, customTypes, depth);
    }
    const forMatch = /^\s*for\s+([A-Za-z_]\w*)\s+in\s+(.+?)\s*:\s*(?:#.*)?$/.exec(lines[line]);
    if (forMatch && forMatch[1] === receiver) {
      const iterable = await resolveRootExprFromRhs(
        forMatch[2], lines, line, resolveSelfPropertyType, customTypes, depth
      );
      // simple self.<prop> iterables resolve to def-Type text (e.g. POS_BAG);
      // normalize to annotation form (FixedArray[...]) before taking the element
      return iterable && customTypes
        ? takeArrayElementAnnotation(annotateRootText(iterable, customTypes))
        : null;
    }
  }
  return null;
}
