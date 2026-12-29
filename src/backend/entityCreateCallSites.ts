import { ENTITY_TYPE_ARG_APIS } from './entityTypeArgApis';
// CREATE-SITE-001 (user order 2026-12-10): entity-creation call-site index face.
//
// `KBEngine.createEntity("Swim", ...)` (and the whole entityType-argument family —
// the seven create APIs plus deleteEntityByDBID / lookUpEntityByDBID since the P0
// extension, design doc system-call-index-coverage.md §3) takes the
// entity TYPE NAME as its first argument — a string literal that semantically
// points at `class Swim(KBEngine.Entity)` (plus its .def / entities.xml
// registration). Before this face the literal was opaque text: no jump and no
// CodeLens. This module provides the shared call-site extraction and resolution:
//
//   ① discovery: `KBEngine.<api>(` calls with the entityType slot's string
//      literal → { line, character, length, entityType, api, ... };
//   ② definition: entityType literal → every registration landing point — the
//      .def declaration AND the entity script class line (both faces for a
//      registered entity, user order 2026-12-12 "jump to the class too";
//      the same engine registration semantics as the class-base layer:
//      entities.xml chain first, scripts/{base,cell,client}/<Name>.py
//      fallback), honest empty/null when nothing is registered (no fake jump);
//   ③ reverse references (task #70): collectEntityCreateCallSitesForType returns
//      every workspace literal naming one entity type — the entity-class
//      declaration face (Shift+F12 on `class Swim(...)`) and the entities.xml
//      registration face both resolve through this one collector.
//
// Scope is deliberately narrow (same stance as collectCreationParamsKeys):
// only the `KBEngine.<api>(` shape is recognized — `from KBEngine import
// createEntity` call sites stay unknown (import aliasing would guess wrong),
// and a non-literal entityType (variable/f-string) is never claimed.
// The entityType slot is always the FIRST argument (verified
// against kbeModuleIndex's signatures for the whole family); the params slot differs
// per API and is recorded but not interpreted here (createNamespaceTimeline's
// params-key face owns that).
//
// Layers: the extraction/resolution core below is pure logic (no vscode runtime
// import beyond types); collectEntityCreateSitesForType adds the reverse-reference
// workspace scan on top (shared KBEngine-surface discovery + shared snapshot read).

import type * as vscode from 'vscode';
import * as fs from 'fs';
import {
  findEntityDefinitionFile,
  getEntityRuntimeProfile
} from '../definitionWorkspace';
import { findFilesForKbengineSurfaces } from '../scanRoots';
import { PY_SCAN_EXCLUDE } from './pythonScanRules';
import { readSharedFileSnapshotAsync } from '../sharedFileSnapshot';
import { normalizeFileIdentity } from './pathIdentity';

/** The API names whose first argument is an entity type name (kbeModuleIndex CREATE family +
 * deleteEntityByDBID/lookUpEntityByDBID — the entityType-literal family after CREATE-SITE-001's
 * P0 extension, design doc system-call-index-coverage.md §3 P0: same literal→entity-definition
 * mapping, only the semantic action differs). */
export { ENTITY_TYPE_ARG_APIS };

const CREATION_CALL_PATTERN = new RegExp(
  `\\bKBEngine\\.(${ENTITY_TYPE_ARG_APIS.join('|')})\\s*\\(`,
  'g'
);

/** One recognized entity-creation call site with a string-literal entityType */
export interface EntityCreateCallSite {
  /** 0-based line of the call */
  line: number;
  /** 0-based column of the entityType literal's opening quote */
  character: number;
  /** Highlight length of the literal including quotes */
  length: number;
  /** The entity type name inside the literal */
  entityType: string;
  /** Which creation API was called */
  api: string;
}

/**
 * Scan one Python source for entity-creation call sites. Multi-line calls are
 * supported (the literal may sit on a following line); only a quoted string
 * literal at the entityType slot (the first argument, optionally after a
 * keyword `entityType=`) counts — everything else is unknown, never guessed.
 * String/comment masking state is tracked inline so a call-looking sequence
 * inside a string or comment is never claimed.
 */
export function findEntityCreateCallSites(source: string): EntityCreateCallSite[] {
  // Most scripts have no creation API. Avoid building a per-character
  // mask unless the exact same matcher can produce a candidate.
  CREATION_CALL_PATTERN.lastIndex = 0;
  if (!CREATION_CALL_PATTERN.test(source)) { return []; }
  CREATION_CALL_PATTERN.lastIndex = 0;
  const sites: EntityCreateCallSite[] = [];
  const lines = source.split(/\r?\n/);
  // Join with '\n' so offsets map back to (line, column) through lineStarts
  const text = lines.join('\n');
  const lineStarts: number[] = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\n') { lineStarts.push(i + 1); }
  }
  const offsetToPosition = (offset: number): { line: number; character: number } => {
    let low = 0;
    let high = lineStarts.length - 1;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (lineStarts[mid] <= offset) { low = mid; } else { high = mid - 1; }
    }
    return { line: low, character: offset - lineStarts[low] };
  };

  // Lexical mask walk: skip strings (incl. triple-quoted) and comments before
  // accepting any call match (a call inside a docstring is not a call site).
  let inString: string | null = null;
  let tripleString = false;
  const codeMask = new Array<boolean>(text.length).fill(true);
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      codeMask[i] = false;
      if (ch === '\\') {
        if (i + 1 < text.length) { codeMask[i + 1] = false; i += 1; }
      } else if (tripleString) {
        if (text.startsWith(inString.repeat(3), i)) {
          codeMask[i + 1] = false;
          codeMask[i + 2] = false;
          inString = null;
          tripleString = false;
          i += 2;
        }
      } else if (ch === inString) {
        inString = null;
      }
    } else if (ch === '#') {
      codeMask[i] = false;
      while (i + 1 < text.length && text[i + 1] !== '\n') { i += 1; codeMask[i] = false; }
    } else if (ch === '\'' || ch === '"') {
      codeMask[i] = false;
      inString = ch;
      tripleString = text.startsWith(ch.repeat(3), i);
      if (tripleString) {
        codeMask[i + 1] = false;
        codeMask[i + 2] = false;
        i += 2;
      }
    }
  }

  CREATION_CALL_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CREATION_CALL_PATTERN.exec(text)) !== null) {
    if (!codeMask[match.index]) { continue; }
    const api = match[1];
    let i = CREATION_CALL_PATTERN.lastIndex; // just past '('
    // Skip whitespace/newlines and an optional `entityType=` keyword
    while (i < text.length && /\s/.test(text[i])) { i += 1; }
    const keyword = /^entityType\s*=\s*/.exec(text.slice(i, i + 32));
    if (keyword) {
      i += keyword[0].length;
      while (i < text.length && /\s/.test(text[i])) { i += 1; }
    }
    const quote = text[i];
    if (quote !== '\'' && quote !== '"') { continue; } // non-literal entityType: unknown
    let j = i + 1;
    let value = '';
    let terminated = false;
    while (j < text.length) {
      const ch = text[j];
      if (ch === '\\') {
        // keep escapes verbatim-adjacent (entity names never contain them;
        // an escape makes the literal non-decidable only when unterminated)
        if (j + 1 < text.length) { value += text[j + 1]; j += 2; continue; }
        break;
      }
      if (ch === quote) { terminated = true; break; }
      if (ch === '\n') { break; } // a literal does not span lines
      value += ch;
      j += 1;
    }
    if (!terminated || value.length === 0) { continue; }
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) { continue; } // non-identifier entity names: unknown
    const pos = offsetToPosition(i);
    sites.push({
      line: pos.line,
      character: pos.character,
      length: j - i + 1,
      entityType: value,
      api
    });
  }
  return sites;
}

/** Is (line, character) inside the entityType literal of one of the call sites? */
export function entityCreateCallAtPosition(
  sites: readonly EntityCreateCallSite[],
  line: number,
  character: number
): EntityCreateCallSite | null {
  for (const site of sites) {
    if (site.line !== line) { continue; }
    if (character >= site.character && character <= site.character + site.length) {
      return site;
    }
  }
  return null;
}

/**
 * entityType literal → its primary (def-first) landing point. Kept for
 * back-compat callers that want ONE jump; both providers use
 * resolveEntityCreateTargets (def + script class) instead.
 */
export function resolveEntityCreateTarget(
  entityType: string,
  document: vscode.TextDocument
): EntityCreateTarget | null {
  return resolveEntityCreateTargets(entityType, document)[0] ?? null;
}

/** Read the script and anchor the `class <entityType>(` line (0-based). Exported 2026-12-21: the entities.xml F12 arm anchors the same class line. */
export function findEntityClassLine(
  scriptPath: string,
  entityType: string
): { line: number; className: string } | null {
  try {
    const source = fs.readFileSync(scriptPath, 'utf8');
    const lines = source.split(/\r?\n/);
    const pattern = new RegExp(`^\\s*class\\s+${entityType}\\b`);
    const line = lines.findIndex(text => pattern.test(text));
    return line >= 0 ? { line, className: entityType } : null;
  } catch {
    return null;
  }
}

/** One resolved landing point of an entityType literal (def face and/or script class face) */
export interface EntityCreateTarget {
  filePath: string;
  /** 0-based landing line */
  line: number;
  /** 0-based landing column */
  character: number;
  detail: string;
}

/**
 * entityType literal → EVERY registration landing point, in click order: the
 * .def declaration (the entity's declared shape) and the entity script class
 * `class <Name>(...)` (the runtime class). Both faces co-exist for a registered
 * entity — user order 2026-12-12 ("createEntity only jumps to the def file;
 * there is no jump to the corresponding class yet") — so the F12 face can
 * offer both and the CodeLens face can show both. An unregistered name
 * resolves to [] — no fake jump. `resolveEntityCreateTarget` keeps the
 * historical def-first single landing (back-compat callers), this resolver is
 * the face both providers use.
 */
export function resolveEntityCreateTargets(
  entityType: string,
  document: vscode.TextDocument
): EntityCreateTarget[] {
  const targets: EntityCreateTarget[] = [];
  const defPath = findEntityDefinitionFile(entityType, document);
  if (defPath) {
    targets.push({ filePath: defPath, line: 0, character: 0, detail: 'entity def' });
  }
  const profile = getEntityRuntimeProfile(entityType, document);
  const scriptPath =
    profile?.base.scriptPath || profile?.cell.scriptPath || profile?.client.scriptPath;
  if (scriptPath) {
    // Land on the `class <Name>(...)` line when the file has it (engine loads
    // the same-named class via GetAttrString); file head otherwise.
    const target = findEntityClassLine(scriptPath, entityType);
    targets.push({ filePath: scriptPath, line: target?.line ?? 0, character: 0,
      detail: target ? `entity script class ${target.className}` : 'entity script' });
  }
  return targets;
}

/** The distinct entity types referenced by a set of call sites (CodeLens roster) */
export function entityTypesOfSites(sites: readonly EntityCreateCallSite[]): string[] {
  return [...new Set(sites.map(site => site.entityType))];
}

/**
 * CodeLens title for a resolved call site: `创建实体 Swim → Hero.def:1`
 * (basename by either separator, 1-based line). Pure formatting — the
 * presentation layer wraps it into the lens; unregistered names use
 * formatEntityCreateMissTitle instead.
 */
export function formatEntityCreateLensTitle(
  entityType: string,
  target: { filePath: string; line: number; detail: string }
): string {
  const segments = target.filePath.split(/[\\/]/);
  return `创建实体 ${entityType} → ${segments[segments.length - 1]}:${target.line + 1}`;
}

/** CodeLens title for an unregistered entity type (honest miss mirror, click shows the miss info) */
export function formatEntityCreateMissTitle(entityType: string): string {
  return `创建实体 ${entityType} · 未注册`;
}

/** Miss-mirror command id (click explains the miss instead of a dead jump) */
export const ENTITY_CREATE_MISS_COMMAND = 'kbengine.python.showEntityCreateMiss';

/** One workspace-wide entityType-literal call site resolved for the reverse-reference face */
export interface EntityCreateTypeCallSite {
  /** Platform path of the caller script */
  filePath: string;
  /** 0-based line of the entityType literal's opening quote */
  line: number;
  /** 0-based column of the entityType literal's opening quote */
  character: number;
  /** Highlight length of the literal including quotes */
  length: number;
  /** Which entityType-argument API was called */
  api: string;
}

/** The python scan scope of the reverse-reference face (shared KBEngine-surface discovery) */
const REVERSE_REFERENCE_GLOB = '**/*.py';

/**
 * Task #70 reverse references: every `KBEngine.<api>("<entityType>", ...)` literal in the
 * workspace naming one entity type. Discovery goes through the shared KBEngine-surface entry
 * (findFilesForKbengineSurfaces: anchor scan roots first, zero files honestly on a
 * misconfigured workspace, bare-glob only for a genuine non-KBEngine repo); text reads go
 * through the shared snapshot (open buffer first, disk backfill, zero openTextDocument).
 * Cancellation is checked before every file; results are ordered deterministically
 * (filePath → line → character).
 */
export async function collectEntityCreateCallSitesForType(
  entityType: string,
  token?: vscode.CancellationToken
): Promise<EntityCreateTypeCallSite[]> {
  const candidates = await findFilesForKbengineSurfaces(REVERSE_REFERENCE_GLOB, PY_SCAN_EXCLUDE, {
    token
  });
  const sites: EntityCreateTypeCallSite[] = [];
  // Bound pending disk operations and yield between batches. An editor
  // cancellation never publishes a partial workspace reference set.
  const width = 6;
  for (let i = 0; i < candidates.length; i += width) {
    if (token?.isCancellationRequested) { return []; }
    const snapshots = await Promise.all(candidates.slice(i, i + width).map(uri =>
      readSharedFileSnapshotAsync(uri.fsPath)));
    for (const snapshot of snapshots) {
      if (token?.isCancellationRequested) { return []; }
      if (!snapshot) { continue; }
      for (const site of findEntityCreateCallSites(snapshot.content)) {
        if (site.entityType !== entityType) { continue; }
        sites.push({
          filePath: snapshot.fsPath,
          line: site.line,
          character: site.character,
          length: site.length,
          api: site.api
        });
      }
    }
  }
  sites.sort((left, right) =>
    normalizeFileIdentity(left.filePath).localeCompare(normalizeFileIdentity(right.filePath))
    || left.line - right.line
    || left.character - right.character
  );
  return sites;
}
