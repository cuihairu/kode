/**
 * KSEM-CFG-08 project configuration structure extraction (pure core, zero vscode dependency).
 *
 * Acceptance criteria (todo.md SEM-038, formerly KSEM-CFG-08): extract the project configuration
 * structure. Explicit schema first, then static construction and provable read constraints; dynamic
 * keys / multi-file conflicts stay open and carry provenance.
 *
 * Three evidence tiers (same order as the todo acceptance):
 *  - explicit-schema (explicit schema first): path globs declared by the .kbengine/serialization.json
 *    binding tables (the SER-08 mechanism) -> structure entries (entry order also comes first);
 *    one glob declaring different types across the loads/load tables -> no adjudication,
 *    typeId stays null, the entry is open + a binding-type conflict source;
 *  - static-construction: SER-09 module-scope dictionary literal derivation
 *    (dictFormatDerivation); same name across files: identical shape -> merge provenance; divergent
 *    shapes -> no adjudication, entry open + a literal-shape conflict source (same-named across
 *    modules are inherently different variables; the merged face is convention evidence from the
 *    project configuration view, stated explicitly in v1); modules that end unknown contribute no
 *    structure evidence (they could not even decide themselves);
 *  - provable read constraints: json.loads(string literal)/
 *    json.load(open(string literal)) concrete paths in code (v1: same-line, attribute forms; bare-name
 *    import faces are not collected in v1) hitting a binding glob -> readers registered on that
 *    entry; one concrete path hitting multiple globs of the same table with divergent types ->
 *    pathConflicts reported explicitly (the CFG-07 type face silently yields double null here;
 *    this face turns that into an explicit conflict with provenance; readers on the hit-glob
 *    entry are still registered — the hit is a fact, conflicts do not erase it).
 *
 * Honesty boundaries:
 *  - fields only collects keys "agreed by every party" (a missing key/type divergence in any party
 *    -> that key is dropped, not first-seen, not majority); the divergent overall face is expressed
 *    by open + conflicts;
 *  - dynamic-key (open) entries report only observed keys, the universe is open;
 *  - variable paths/f-strings/multi-arg loads/multi-line calls are not collected (no guessing);
 *  - schema=null: static construction only, the read face claims nothing;
 *  - the SER-09/SER-08 scope and ambiguity disciplines carry over verbatim (same-named across
 *    scopes do not merge, ambiguous faces never take the first entry).
 */

import { pythonCodeLines } from './pythonParser';
import {
  deriveDictFormats,
  isQuotedLiteral,
  type DictFormat,
  type DictValueKind
} from './dictFormatDerivation';
import type { SchemaFieldType, SerializationSchema } from './jsonChainPropagation';
import { schemaGlobMatches } from './jsonChainPropagation';
import {
  mapSchemaType,
  mapDictValueKind,
  matchBracket,
  topLevelCommas,
  type ConfigFieldType
} from './configFieldAccess';

/** Provenance file on the schema declaration side (the SER-08 fixed convention path; declarations carry no line number). */
const SCHEMA_FILE = '.kbengine/serialization.json';

/** Structure evidence provenance (a code file name or the schema convention path; lines are 0-based, SER-09 derivations and schema declarations carry no line number -> null). */
export interface ConfigStructureSource {
  file: string;
  line: number | null;
}

export interface ConfigStructureConflict {
  /** binding-type = the same glob declaring different types across loader tables;
   * literal-shape = same-named literals across files with divergent shapes. */
  kind: 'binding-type' | 'literal-shape';
  /** The party type ids of a binding-type divergence (sorted, deduplicated; empty for literal-shape). */
  typeIds: string[];
  sources: ConfigStructureSource[];
}

export interface ConfigStructureEntry {
  /** The binding glob (face='path-binding') / variable name (face='dict-literal') */
  key: string;
  /** Explicit schema first (entry order comes first), then static construction */
  tier: 'explicit-schema' | 'static-construction';
  face: 'path-binding' | 'dict-literal';
  /** path-binding: the bound type id (binding-type divergence -> null) */
  typeId: string | null;
  /** Key-level type face agreed by every party (divergent keys dropped, no guessing) */
  fields: ReadonlyMap<string, ConfigFieldType>;
  /** Dynamic key / shape divergence -> open (open universe or reserved adjudication) */
  open: boolean;
  sources: ConfigStructureSource[];
  /** Provable read points in code (registered only for face='path-binding') */
  readers: ConfigStructureSource[];
  conflicts: ConfigStructureConflict[];
}

export interface ConfigPathConflict {
  /** The concrete path literal in code */
  path: string;
  loader: 'json.loads' | 'json.load';
  /** The parties hit in the same table (glob, type) */
  matches: ReadonlyArray<{ glob: string; typeId: string }>;
  /** The read point provenance */
  sources: ConfigStructureSource[];
}

export interface ProjectConfigStructure {
  entries: ConfigStructureEntry[];
  pathConflicts: ConfigPathConflict[];
  /** A code read path covered by no binding glob (zero constraint claims; consumed by the CFG-09 path baseline face: reported explicitly, never silently dropped) */
  uncoveredReads: ReadonlyArray<{
    path: string;
    loader: 'json.loads' | 'json.load';
    sources: ConfigStructureSource[];
  }>;
  /** Read points on covered concrete paths (reads hitting a binding glob, listed per path; entries' readers is the glob aggregate face, and reads on concrete paths need path-level evidence — consumed by the CFG-10 key impact face: the impact of changing one json file = only the points reading it, never inflated to everything under the same glob) */
  pathReads: ReadonlyArray<{
    path: string;
    loader: 'json.loads' | 'json.load';
    sources: ConfigStructureSource[];
  }>;
}

/** Path read points in code (a collection-time intermediate face). */
interface PathRead {
  path: string;
  loader: 'json.loads' | 'json.load';
  file: string;
  line: number;
}

/** A quoted string literal as the call's first argument -> its content; otherwise null (variables/f-strings/mask-vs-original shape mismatch -> reject, no guessing). allowTrailing = tolerate extra arguments after the first (the open('p', encoding=...) face); the loads face is single-argument and does not tolerate them. */
function firstArgLiteral(
  maskedLine: string,
  realLine: string,
  openAt: number,
  allowTrailing: boolean
): string | null {
  const close = matchBracket(maskedLine, openAt);
  if (close < 0) {
    return null; // Multi-line calls are not collected in v1
  }
  const innerMasked = maskedLine.slice(openAt + 1, close);
  const commas = topLevelCommas(innerMasked);
  if (!allowTrailing && commas.length > 0) {
    return null;
  }
  const firstEnd = commas.length > 0 ? commas[0] : innerMasked.length;
  const seg = innerMasked.slice(0, firstEnd);
  const trimmed = seg.trim();
  if (!/^_+$/.test(trimmed)) {
    return null; // Non-literal first arguments: variables/f-strings and the like
  }
  // The mask folds string tokens into single '_' with space padding (columns preserved, lengths differ): the original must be sliced
  // by full segment span (the CFG-07 rule), not by trimmed.length
  const lead = seg.length - seg.trimStart().length;
  const startAbs = openAt + 1 + lead;
  const argReal = realLine.slice(startAbs, openAt + 1 + firstEnd).trim();
  if (!isQuotedLiteral(argReal)) {
    return null; // Re-check the original after the mask verdict (fault-tolerant rejection, the CFG-07 rule)
  }
  return argReal.slice(1, -1);
}

const JSON_CALL = /json\.(loads|load)\s*\(/g;

/** Concrete path read points in code (v1: same-line, attribute forms json.loads/json.load; the bare-name from json import face is not collected in v1 — the registry only takes unambiguous literal evidence). */
function collectPathReads(file: string, text: string): PathRead[] {
  const masked = pythonCodeLines(text);
  const realLines = text.split(/\r?\n/);
  const reads: PathRead[] = [];
  for (let line = 0; line < masked.length; line += 1) {
    const m = masked[line] ?? '';
    const real = realLines[line] ?? '';
    JSON_CALL.lastIndex = 0;
    let hit: RegExpExecArray | null;
    while ((hit = JSON_CALL.exec(m)) !== null) {
      const loader = hit[1] === 'loads' ? 'json.loads' : 'json.load';
      const callOpen = hit.index + hit[0].length - 1;
      if (loader === 'json.loads') {
        const path = firstArgLiteral(m, real, callOpen, false);
        if (path !== null) {
          reads.push({ path, loader, file, line });
        }
      } else {
        // json.load face: the first argument must be an open(...) shape; take the string literal of open's first argument
        const callClose = matchBracket(m, callOpen);
        if (callClose < 0) {
          continue;
        }
        const inner = m.slice(callOpen + 1, callClose);
        const om = /^\s*open\s*\(/.exec(inner);
        if (om === null) {
          continue;
        }
        const openParen = callOpen + 1 + om[0].length - 1;
        const path = firstArgLiteral(m, real, openParen, true);
        if (path !== null) {
          reads.push({ path, loader, file, line });
        }
      }
    }
  }
  return reads;
}

function mapSchemaFields(
  fields: ReadonlyMap<string, SchemaFieldType>
): ReadonlyMap<string, ConfigFieldType> {
  const out = new Map<string, ConfigFieldType>();
  for (const [k, ft] of fields) {
    out.set(k, mapSchemaType(ft));
  }
  return out;
}

function sameValueKind(a: DictValueKind, b: DictValueKind): boolean {
  if (a.kind !== b.kind) {
    return false;
  }
  if (a.kind === 'scalar') {
    return a.scalar === (b as typeof a).scalar;
  }
  if (a.kind === 'unknown') {
    return true;
  }
  if (a.kind === 'list' || a.kind === 'tuple') {
    const ae = a.element;
    const be = (b as typeof a).element;
    return ae === null && be === null ? true : ae !== null && be !== null ? sameValueKind(ae, be) : false;
  }
  return sameFormat(a.dict, (b as typeof a).dict);
}

function sameFormat(a: DictFormat, b: DictFormat): boolean {
  if (a.kind !== b.kind) {
    return false;
  }
  if (a.kind === 'unknown') {
    return true;
  }
  if (a.kind === 'open') {
    return sameKindMap(a.observed, (b as typeof a).observed);
  }
  return (
    sameKindMap(a.required, (b as typeof a).required) &&
    sameKindMap(a.optional, (b as typeof a).optional)
  );
}

function sameKindMap(
  a: ReadonlyMap<string, DictValueKind>,
  b: ReadonlyMap<string, DictValueKind>
): boolean {
  if (a.size !== b.size) {
    return false;
  }
  for (const [k, v] of a) {
    const bv = b.get(k);
    if (bv === undefined || !sameValueKind(v, bv)) {
      return false;
    }
  }
  return true;
}

/** A key's value face in the shape (literal required∪optional / open observed; none -> null). */
function fmtKeyKind(fmt: DictFormat, key: string): DictValueKind | null {
  if (fmt.kind === 'literal') {
    return fmt.required.get(key) ?? fmt.optional.get(key) ?? null;
  }
  if (fmt.kind === 'open') {
    return fmt.observed.get(key) ?? null;
  }
  return null;
}

/** Key-level type face agreed by every party: the key must exist in every party with identical value types (missing key/divergence -> dropped, no first-seen, no majority). */
function agreedFields(fmts: DictFormat[]): ReadonlyMap<string, ConfigFieldType> {
  const keys = new Set<string>();
  for (const fmt of fmts) {
    if (fmt.kind === 'literal') {
      for (const k of fmt.required.keys()) {
        keys.add(k);
      }
      for (const k of fmt.optional.keys()) {
        keys.add(k);
      }
    } else if (fmt.kind === 'open') {
      for (const k of fmt.observed.keys()) {
        keys.add(k);
      }
    }
  }
  const out = new Map<string, ConfigFieldType>();
  for (const key of [...keys].sort()) {
    let kind: DictValueKind | null = null;
    let agreed = true;
    for (const fmt of fmts) {
      const vk = fmtKeyKind(fmt, key);
      if (vk === null || (kind !== null && !sameValueKind(kind, vk))) {
        agreed = false;
        break;
      }
      if (kind === null) {
        kind = vk;
      }
    }
    if (agreed && kind !== null) {
      out.set(key, mapDictValueKind(kind));
    }
  }
  return out;
}

/** Whether the literal shape has >=2 variants (comparing only literal rows against each other; literal vs open is an open face, not a shape conflict; same-named cross-file divergence -> open + a conflict source). */
function literalsDiverge(rows: Array<{ fmt: DictFormat }>): boolean {
  const lits = rows.filter((r) => r.fmt.kind === 'literal');
  if (lits.length <= 1) {
    return false;
  }
  const first = lits[0].fmt;
  return lits.slice(1).some((r) => !sameFormat(first, r.fmt));
}

/**
 * Entry: multi-file project Python sources + the parsed schema -> the project configuration
 * structure registry. Entry order: explicit-schema first (explicit schema first), then by key
 * order; pathConflicts by path/loader order.
 */
export function deriveProjectConfigStructure(
  files: ReadonlyArray<{ file: string; text: string }>,
  schema: SerializationSchema | null
): ProjectConfigStructure {
  const entries: ConfigStructureEntry[] = [];
  const pathConflicts: ConfigPathConflict[] = [];
  const uncoveredReads: Array<{
    path: string;
    loader: 'json.loads' | 'json.load';
    sources: ConfigStructureSource[];
  }> = [];
  const pathReads: Array<{
    path: string;
    loader: 'json.loads' | 'json.load';
    sources: ConfigStructureSource[];
  }> = [];

  // -- Explicit schema first: binding globs -> entries (type divergence across loader tables -> open)
  if (schema !== null) {
    const globTypes = new Map<string, Set<string>>();
    const visit = (table: ReadonlyArray<{ path: string; type: string }>): void => {
      for (const b of table) {
        let set = globTypes.get(b.path);
        if (set === undefined) {
          set = new Set<string>();
          globTypes.set(b.path, set);
        }
        set.add(b.type);
      }
    };
    visit(schema.loadsBindings);
    visit(schema.loadBindings);
    const source: ConfigStructureSource = { file: SCHEMA_FILE, line: null };
    for (const glob of [...globTypes.keys()].sort()) {
      const types = [...globTypes.get(glob)!].sort();
      if (types.length === 1) {
        const fields = schema.types.get(types[0]);
        entries.push({
          key: glob,
          tier: 'explicit-schema',
          face: 'path-binding',
          typeId: types[0],
          fields: fields !== undefined ? mapSchemaFields(fields) : new Map(),
          open: false,
          sources: [source],
          readers: [],
          conflicts: []
        });
      } else {
        // Same glob, different type across tables: no adjudication, open + a conflict source
        entries.push({
          key: glob,
          tier: 'explicit-schema',
          face: 'path-binding',
          typeId: null,
          fields: new Map(),
          open: true,
          sources: [source],
          readers: [],
          conflicts: [{ kind: 'binding-type', typeIds: types, sources: [source] }]
        });
      }
    }
  }

  // -- Provable read constraints: concrete paths in code -> readers registration / pathConflicts
  const reads: PathRead[] = [];
  for (const f of files) {
    reads.push(...collectPathReads(f.file, f.text));
  }
  const byPathLoader = new Map<string, PathRead[]>();
  for (const r of reads) {
    const key = `${r.loader}\u0000${r.path}`;
    let group = byPathLoader.get(key);
    if (group === undefined) {
      group = [];
      byPathLoader.set(key, group);
    }
    group.push(r);
  }
  for (const groupKey of [...byPathLoader.keys()].sort()) {
    const group = byPathLoader.get(groupKey)!;
    const { path, loader } = group[0];
    if (schema === null) {
      continue; // No schema: the read face claims nothing
    }
    const table = loader === 'json.loads' ? schema.loadsBindings : schema.loadBindings;
    const seen = new Set<string>();
    const matches: Array<{ glob: string; typeId: string }> = [];
    for (const b of table) {
      if (schemaGlobMatches(b.path, path)) {
        const mk = `${b.path}\u0000${b.type}`;
        if (!seen.has(mk)) {
          seen.add(mk);
          matches.push({ glob: b.path, typeId: b.type });
        }
      }
    }
    const sources: ConfigStructureSource[] = group.map((r) => ({ file: r.file, line: r.line }));
    if (matches.length === 0) {
      // Unbound paths: zero constraint claims, but reported explicitly (consumed by the CFG-09 path baseline face)
      uncoveredReads.push({ path, loader, sources });
      continue;
    }
    // Covered paths: path-level read point registration (distinct from entries' glob aggregate readers;
    // the CFG-10 key impact face takes read points per concrete path)
    pathReads.push({ path, loader, sources });
    const distinctTypes = [...new Set(matches.map((m) => m.typeId))];
    if (distinctTypes.length > 1) {
      // The CFG-07 type face silently yields double null here; CFG-08 reports it explicitly with provenance
      pathConflicts.push({ path, loader, matches, sources });
    }
    for (const glob of new Set(matches.map((m) => m.glob))) {
      const entry = entries.find((e) => e.face === 'path-binding' && e.key === glob);
      if (entry !== undefined) {
        for (const s of sources) {
          if (!entry.readers.some((r) => r.file === s.file && r.line === s.line)) {
            entry.readers.push(s);
          }
        }
      }
    }
  }

  // -- Static construction: per-file SER-09 module-scope derivation -> same-named cross-file merging
  const nameRows = new Map<string, Array<{ file: string; fmt: DictFormat }>>();
  for (const f of files) {
    const fmts = deriveDictFormats(f.text);
    for (const [name, fmt] of fmts) {
      if (fmt.kind === 'unknown') {
        continue; // This module ended undecidable: no structure evidence (it could not even decide itself)
      }
      let rows = nameRows.get(name);
      if (rows === undefined) {
        rows = [];
        nameRows.set(name, rows);
      }
      rows.push({ file: f.file, fmt });
    }
  }
  for (const name of [...nameRows.keys()].sort()) {
    const rows = nameRows.get(name)!;
    const sources: ConfigStructureSource[] = rows.map((r) => ({ file: r.file, line: null }));
    const diverged = literalsDiverge(rows);
    const open = rows.some((r) => r.fmt.kind === 'open') || diverged;
    const conflicts: ConfigStructureConflict[] = diverged
      ? [{ kind: 'literal-shape', typeIds: [], sources }]
      : [];
    entries.push({
      key: name,
      tier: 'static-construction',
      face: 'dict-literal',
      typeId: null,
      fields: agreedFields(rows.map((r) => r.fmt)),
      open,
      sources,
      readers: [],
      conflicts
    });
  }

  const rank = (e: ConfigStructureEntry): number => (e.tier === 'explicit-schema' ? 0 : 1);
  entries.sort((a, b) => rank(a) - rank(b) || a.key.localeCompare(b.key));
  pathReads.sort(
    (a, b) => a.path.localeCompare(b.path) || a.loader.localeCompare(b.loader)
  );
  return { entries, pathConflicts, uncoveredReads, pathReads };
}
