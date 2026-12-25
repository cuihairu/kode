// RW-REFS-001: `kbengine.findReferencesRW` — read/write/delete grouped
// references for languages with a native reference provider. Two paths share
// rwReferencesCore:
//   ① key families (dataDict / spaceData / cellData) reuse the existing
//      resolvers and their site kinds — no second resolver chain;
//   ② ordinary symbols align the public `executeReferenceProvider` locations
//      with per-file `executeDocumentHighlights` ranges.
//
// Nothing here changes the built-in Shift+F12 provider, forks Pyright, or
// depends on Pylance private APIs. All symbol/key comparisons are exact
// (case-sensitive); the module contains no case folding.

import * as vscode from 'vscode';
import {
  RW_HIGHLIGHT_READ,
  RW_HIGHLIGHT_WRITE,
  alignRwReferences,
  boundRwCode,
  classifyRwKeySite,
  countRwGroups,
  groupRwSites,
  isCancelled,
  mergeRwSites,
  rwSymbolAt,
  shouldYieldBetweenFiles,
  type RwCancellationTokenLike,
  type RwGroupCounts,
  type RwGroups,
  type RwHighlightLike,
  type RwRangeLike,
  type RwReferenceLike,
  type RwSite,
  type RwSourceSite
} from './backend/rwReferencesCore';
import { l10nText } from './nlsRuntime';
import {
  RW_REFERENCES_FOCUS_COMMAND,
  RW_REFERENCES_VIEW_CONTAINER_COMMAND,
  registerRwReferencesView
} from './rwReferencesView';
import { scanRwLexicalOccurrences } from './backend/rwReferencesLexical';
import { collectRwRustNetSites, type RwRustNetDeps } from './backend/rwReferencesRust';
import { getKodeCoreShadowGate } from './backend/kodeCoreShadowFaces';
import { isKeyInsideLineComment } from './globalDataIndex';
import { resolveDataDictSitesAtPosition, resolveSpaceDataSitesAtPosition } from './languageProviders/pythonDefinition';
import { isSpaceDataIndexEnabled } from './spaceDataIndex';
import {
  cellDataKeyAccessAtPosition,
  isCellDataKeyInsideLineComment,
  scanCellDataKeyAccesses
} from './backend/cellDataKeyAccess';
import {
  cellScriptRoleAndEntity,
  collectCellDataDefUniverseWithCategory,
  fetchCellDataKeys
} from './backend/cellDataCompletion';
import { findDefinitionFileByCategory, findEntityScriptFile } from './definitionWorkspace';
import { readFileSyncUtf8Recorded } from './backend/fileReadMetrics';
import * as fs from 'fs';
import * as path from 'path';

export const RW_REFERENCES_COMMAND = 'kbengine.findReferencesRW';

/** Minimal vscode surface used by the command, injected for tests. */
export interface RwVscodeApi {
  window: {
    activeTextEditor?: { document: RwDocumentLike } | undefined;
    showQuickPick(
      items: readonly RwQuickPickItem[],
      options: { placeHolder: string; matchOnDetail?: boolean; ignoreFocusOut?: boolean }
    ): Thenable<RwQuickPickItem | undefined>;
    showInformationMessage(message: string): Thenable<unknown>;
    showTextDocument(
      uri: unknown,
      options?: {
        preview?: boolean;
        /** vscode TextDocumentShowOptions.selection (Range-shaped object). */
        selection?: RwRangeLike;
      }
    ): Thenable<unknown>;
  };
  commands: {
    executeCommand(command: string, ...args: unknown[]): Thenable<unknown>;
  };
  workspace: {
    openTextDocument(uri: unknown): Thenable<{ getText(): string; lineAt(line: number): { text: string } }>;
  };
  Uri: { file(filePath: string): unknown };
  QuickPickItemKind: { Separator: number };
  languages?: unknown;
}

export interface RwDocumentLike {
  uri: unknown;
  fileName: string;
  languageId: string;
  version: number;
  isClosed?: boolean;
  getText(): string;
  lineAt(line: number): { text: string };
}

export interface RwQuickPickItem {
  label: string;
  kind?: number;
  description?: string;
  detail?: string;
  /** Navigation target; separators have none. */
  target?: { file: string; line: number; character: number };
}

export interface RwCommandDeps {
  vscode: RwVscodeApi;
  /** Shared GlobalDataDictIndex from core services (key-family face). */
  dataDictIndex?: unknown;
  token?: RwCancellationTokenLike;
  /** Test seam for the main-thread yield (>50 files, every 10). */
  yieldToHost?: () => Promise<void>;
  /**
   * Whole-workspace lexical scan seam (REF-RW-002). Present only when the
   * composition root has a workspace root; absent (or returning an empty
   * root) the scan is skipped cleanly. Tests inject fakes here. This is the
   * fallback channel: when the Rust resident-occurrence channel (`rustNet`,
   * RUST-RW-REFS-001) resolves the query, this scan is not run at all.
   */
  lexical?: {
    workspaceRoot(): string;
    listDir(path: string): readonly { name: string; isDir: boolean }[];
    readFile(path: string): string;
    managedDirName?(): string;
  };
  /**
   * Rust resident-occurrence channel (RUST-RW-REFS-001): stat-delta sync +
   * bounded name lookup on kode-server. Present only when the kode-core gate
   * is up; any failure inside the channel falls back to `lexical` unchanged.
   */
  rustNet?: RwRustNetDeps;
  /**
   * IDE-REF-008: DEF-index readiness probe. False means the initial scan is
   * still running, so an empty result may be "not ready yet" rather than a
   * settled "no references" — the two states must be distinguishable.
   */
  indexReadiness?: () => boolean;
}

export interface RwCommandResult {
  picked?: RwQuickPickItem;
  groups: RwGroups;
  counts: RwGroupCounts;
  /** Symbol/title shown in the QuickPick placeholder / tree root. */
  heading: string;
  /** True when neither face resolved and the info message was shown. */
  noFace: boolean;
  /** Provider URIs per file, so the view face can jump with the same URI. */
  referenceUris?: ReadonlyMap<string, unknown>;
  /** Symbol/key resolved at the cursor (absent on the no-face path). */
  symbol?: string;
  /** IDE-REF-008: true when the no-face result coincided with a cold index. */
  warming?: boolean;
}

type SiteResolver = {
  key: string;
  sites: RwSourceSite[];
  /** General-symbol face already aligned/classified; key face is classified here. */
  classified?: RwSite[];
  referenceUris?: ReadonlyMap<string, unknown>;
};

function lineOf(document: RwDocumentLike, line: number): string {
  try {
    return document.lineAt(line).text;
  } catch {
    return (document.getText().split(/\r?\n/)[line] ?? '');
  }
}

/** Resolve the dataDict / spaceData / cellData key family at the cursor. */
async function resolveKeyFamilySites(
  deps: RwCommandDeps,
  document: RwDocumentLike,
  position: { line: number; character: number }
): Promise<SiteResolver | null> {
  const api = deps.vscode;
  const token = deps.token;

  try {
    const hit = await resolveDataDictSitesAtPosition(
      deps.dataDictIndex as never,
      document as never,
      position as never,
      token as never
    );
    if (hit && !isKeyInsideLineComment(document.lineAt(position.line).text, hit.access.keyStart)) {
      const sites: RwSourceSite[] = [];
      for (const site of hit.sites) {
        if (isCancelled(token)) { break; }
        sites.push({
          file: site.file,
          line: site.line,
          character: site.keyStart,
          kind: site.kind
        });
      }
      return { key: hit.access.keySignature ?? '', sites };
    }
  } catch {
    // Resolver unavailable: continue to the next family.
  }
  if (isCancelled(token)) { return null; }

  try {
    if (isSpaceDataIndexEnabled()) {
      const spaceHit = await resolveSpaceDataSitesAtPosition(document as never, position as never, token as never);
      if (spaceHit) {
        const sites: RwSourceSite[] = spaceHit.sites.map(site => ({
          file: site.file,
          line: site.line,
          character: site.keyStart,
          kind: site.fn === 'setSpaceData' ? 'write' : site.fn === 'delSpaceData' ? 'delete' : 'read'
        }));
        return { key: spaceHit.call.keySignature ?? '', sites };
      }
    }
  } catch {
    // Resolver unavailable: continue to the next family.
  }
  if (isCancelled(token)) { return null; }

  try {
    const cellLine = document.lineAt(position.line).text;
    const cellHit = cellDataKeyAccessAtPosition(cellLine, position.character);
    if (cellHit && !isCellDataKeyInsideLineComment(cellLine, cellHit.keyStart)) {
      const role = cellScriptRoleAndEntity(document.fileName);
      if (role) {
        const defs = collectCellDataDefUniverseWithCategory(role.entity, (name, category) => {
          const filePath = findDefinitionFileByCategory(name, category, document as never);
          if (!filePath) { return null; }
          try {
            return readFileSyncUtf8Recorded(filePath);
          } catch {
            return null;
          }
        });
        const keys = await fetchCellDataKeys(role.entity, defs);
        if (!isCancelled(token) && keys && keys.some(entry => entry.key === cellHit.key)) {
          const scriptPath = findEntityScriptFile(role.entity, role.role, document as never);
          if (scriptPath) {
            const sameFile = path.resolve(scriptPath) === path.resolve(document.fileName);
            const scriptText = sameFile ? document.getText() : readFileSyncUtf8Recorded(scriptPath);
            return {
              key: cellHit.key,
              sites: scanCellDataKeyAccesses(scriptText)
                .filter(site => site.key === cellHit.key)
                .map(site => ({ file: scriptPath, line: site.line, character: site.keyStart }))
            };
          }
        }
      }
    }
  } catch {
    // No cellData universe: not a cellData key.
  }
  // `api` stays referenced here so mock-based callers can assert no extra
  // provider calls happen for the key-family face.
  void api;
  return null;
}

function toRwRange(value: unknown): RwRangeLike | null {
  const range = value as { start?: { line: number; character: number }; end?: { line: number; character: number } } | undefined;
  if (!range?.start || !range.end) { return null; }
  return { start: range.start, end: range.end };
}

function fileOfUri(uri: unknown): string {
  const candidate = uri as { fsPath?: string; path?: string; scheme?: string; toString(): string } | undefined;
  if (candidate?.scheme && candidate.scheme !== 'file') {
    return candidate.toString();
  }
  return candidate?.fsPath ?? candidate?.path ?? '';
}

/**
 * Bounded-concurrency map over the reference files (IDE-REF-RW-PERF-001):
 * the two per-file faces (document highlights + whole-file text) used to run
 * strictly sequentially — one provider RPC per file means the wall time of a
 * large reference set is N × round-trip, which dominates the command on big
 * workspaces. Batches of 8 keep the UI responsive and honor cancellation
 * between batches; results are re-ordered back into the input order so
 * downstream alignment (file+range keyed) stays deterministic.
 */
async function mapReferenceFiles<T>(
  fileNames: readonly string[],
  limit: number,
  worker: (file: string) => Promise<T>
): Promise<T[]> {
  const results = new Array<T>(fileNames.length);
  let next = 0;
  const runners: Array<Promise<void>> = [];
  for (let slot = 0; slot < Math.min(limit, fileNames.length); slot += 1) {
    runners.push((async () => {
      while (next < fileNames.length) {
        const index = next;
        next += 1;
        results[index] = await worker(fileNames[index]);
      }
    })());
  }
  await Promise.all(runners);
  return results;
}

/**
 * General symbol face: public reference provider for locations plus per-file
 * document highlights for Read/Write/Text. Highlight alignment is by exact
 * line/character ranges and exact symbol spelling.
 */
async function resolveGeneralSymbolSites(
  deps: RwCommandDeps,
  document: RwDocumentLike,
  position: { line: number; character: number }
): Promise<SiteResolver | null> {
  const api = deps.vscode;
  const token = deps.token;
  // Cursor may sit mid-word; use the word containing the cursor, not the
  // remainder of the line (slicing at the cursor would turn Hero into ro).
  const symbol = rwSymbolAt(lineOf(document, position.line), position.character);

  let referenceValue: unknown;
  try {
    referenceValue = await api.commands.executeCommand(
      'vscode.executeReferenceProvider',
      document.uri,
      position
    );
  } catch {
    return null;
  }
  if (isCancelled(token)) { return null; }
  if (!Array.isArray(referenceValue) || referenceValue.length === 0) { return null; }

  const references: RwReferenceLike[] = [];
  const referenceUris = new Map<string, unknown>();
  for (const raw of referenceValue) {
    const loc = raw as { uri?: unknown; range?: unknown; targetUri?: unknown; targetRange?: unknown };
    const uri = loc?.uri ?? loc?.targetUri;
    const range = toRwRange(loc?.range ?? loc?.targetRange);
    const file = fileOfUri(uri);
    if (!file || !range) { continue; }
    references.push({ file, range });
    referenceUris.set(file, uri);
  }
  if (references.length === 0) { return null; }

  const byFile = new Map<string, RwReferenceLike[]>();
  for (const reference of references) {
    const bucket = byFile.get(reference.file) ?? [];
    bucket.push(reference);
    byFile.set(reference.file, bucket);
  }
  const highlightSources: RwHighlightLike[] = [];
  const fileNames = [...byFile.keys()];
  const yieldNow = deps.yieldToHost ?? (() => new Promise<void>(resolve => setImmediate(resolve)));
  // IDE-REF-RW-PERF-001: bounded-concurrency batches instead of strictly
  // sequential per-file RPCs (>50 files: yield to the host between batches,
  // same cadence contract as the old sequential loop).
  const highlightResults = await mapReferenceFiles(fileNames, 8, async file => {
    try {
      return await api.commands.executeCommand(
        'vscode.executeDocumentHighlights',
        referenceUris.get(file),
        byFile.get(file)![0].range.start as never
      );
    } catch {
      return undefined;
    }
  });
  for (let index = 0; index < fileNames.length; index += 1) {
    if (isCancelled(token)) { return null; }
    if (shouldYieldBetweenFiles(index, fileNames.length)) { await yieldNow(); }
    const highlights = highlightResults[index];
    if (!Array.isArray(highlights)) { continue; }
    const file = fileNames[index];
    for (const raw of highlights) {
      const item = raw as { range?: unknown; kind?: number };
      const range = toRwRange(item?.range);
      if (!range) { continue; }
      highlightSources.push({
        file,
        range,
        kind: typeof item.kind === 'number' ? item.kind : 0
      });
    }
  }

  const texts = new Map<string, string>();
  const textResults = await mapReferenceFiles(fileNames, 8, file =>
    readWholeFile(api, file, referenceUris.get(file)));
  for (let index = 0; index < fileNames.length; index += 1) {
    if (isCancelled(token)) { return null; }
    if (shouldYieldBetweenFiles(index, fileNames.length)) { await yieldNow(); }
    texts.set(fileNames[index], textResults[index]);
  }
  const sites = alignRwReferences(references, highlightSources, texts);
  return sites.length > 0
    ? {
      key: symbol ?? l10nText('References'),
      sites: sites.map(site => ({
        file: site.file,
        line: site.line,
        character: site.character,
        code: site.code,
        symbol: symbol ?? undefined
      })),
      classified: sites,
      referenceUris
    }
    : null;
}

async function readWholeFile(api: RwVscodeApi, file: string, uri = api.Uri.file(file)): Promise<string> {
  try {
    const opened = await api.workspace.openTextDocument(uri);
    return opened.getText();
  } catch {
    try {
      return readFileSyncUtf8Recorded(file);
    } catch {
      return '';
    }
  }
}

/**
 * Directory listing for the lexical scan seam (REF-RW-002). Throwing on an
 * unreadable directory is intentional: the scan marks itself incomplete
 * instead of silently presenting a partial net as exhaustive.
 */
function readDirEntriesUtf8(absPath: string): { name: string; isDir: boolean }[] {
  return fs.readdirSync(absPath, { withFileTypes: true }).map(entry => ({
    name: entry.name,
    isDir: entry.isDirectory()
  }));
}

function buildQuickPickItems(groups: RwGroups): RwQuickPickItem[] {
  const items: RwQuickPickItem[] = [];
  const groupDefs: Array<{ name: keyof RwGroups; label: string }> = [
    { name: 'write', label: l10nText('WRITE') },
    { name: 'read', label: l10nText('READ') },
    { name: 'delete', label: l10nText('DELETE') },
    { name: 'other', label: l10nText('OTHER REFERENCES') }
  ];
  for (const def of groupDefs) {
    const sites = groups[def.name];
    if (sites.length === 0) { continue; }
    items.push({
      label: `${def.label} (${sites.length})`,
      kind: depsQuickPickSeparator()
    });
    for (const site of sites) {
      items.push({
        // REF-RW-002: approximate (lexical-only) sites get a '~ ' prefix —
        // coexists with the '⇄ ' dual marker; the row itself stays clickable.
        label: `${site.approximate ? '~ ' : ''}${site.dual ? '⇄ ' : ''}${site.file}:${site.line + 1}`,
        detail: site.code,
        target: { file: site.file, line: site.line, character: site.character }
      });
    }
  }
  return items;
}

let quickPickSeparatorOverride: (() => number) | undefined;
function depsQuickPickSeparator(): number {
  return quickPickSeparatorOverride?.() ?? -1;
}

/** Presentation face: the QuickPick (legacy) or the sidebar tree (REF-RW-003). */
export type RwFace = 'quickPick' | 'tree';

/**
 * Scan + classify + group at the cursor, with no presentation. Returns the
 * grouped result plus the tree-shaped site list shared by the view face.
 */
export async function resolveRwReferences(deps: RwCommandDeps): Promise<RwCommandResult> {
  const api = deps.vscode;
  const document = api.window.activeTextEditor?.document;
  if (!document || isCancelled(deps.token)) {
    const heading = l10nText('No active editor');
    api.window.showInformationMessage(l10nText('No readable reference face at the cursor'));
    return emptyResult(heading);
  }
  const position = { line: 0, character: 0 };
  const editorPosition = api.window.activeTextEditor as { selection?: { active?: { line: number; character: number } } } | undefined;
  if (editorPosition?.selection?.active) {
    position.line = editorPosition.selection.active.line;
    position.character = editorPosition.selection.active.character;
  }

  const isPython = document.languageId === 'python' && !/\.def$/i.test(document.fileName);
  const keyHit = isPython ? await resolveKeyFamilySites(deps, document, position) : null;
  const generalHit = keyHit ? null : await resolveGeneralSymbolSites(deps, document, position);
  const hit = keyHit ?? generalHit;
  if (!hit) {
    // IDE-REF-008: a cold DEF index and a settled empty result must read
    // differently from the operation output alone.
    const warming = deps.indexReadiness?.() === false;
    const heading = warming
      ? l10nText('Index warming — references are not ready yet')
      : l10nText('No readable reference face at the cursor');
    api.window.showInformationMessage(heading);
    return emptyResult(heading, warming);
  }

  const classified: RwSite[] = hit.classified !== undefined ? hit.classified.map(site => ({ ...site })) : [];
  if (keyHit) {
    for (const raw of hit.sites) {
      if (isCancelled(deps.token)) { break; }
      const allTexts = await readWholeFile(api, raw.file);
      const lineText = (allTexts.split(/\r?\n/)[raw.line] ?? '');
      classified.push(classifyRwKeySite({ ...raw, code: boundRwCode(lineText) }, lineText));
    }
  }
  // REF-RW-002: the completeness net for the general-symbol face (provider
  // misses: offline index, partial analysis). Key-family hits keep
  // provider-only truth. RUST-RW-REFS-001: the net prefers the Rust
  // resident-occurrence channel (stat-delta sync + bounded indexed lookup);
  // the pure TS lexical whole-workspace scan stays as the fallback when the
  // gate is down or the channel errors — no seam or an empty root skips the
  // net cleanly in both cases.
  let lexicalIncomplete = false;
  let netTruncated = false;
  const lexicalSymbol = rwSymbolAt(lineOf(document, position.line), position.character);
  if (isPython && generalHit && lexicalSymbol) {
    const rustNet = deps.rustNet
      ? await collectRwRustNetSites(lexicalSymbol, deps.rustNet, deps.token)
      : null;
    if (rustNet) {
      lexicalIncomplete = rustNet.incomplete;
      netTruncated = rustNet.truncated;
      const merged = mergeRwSites(classified, rustNet.sites);
      classified.length = 0;
      classified.push(...merged);
    } else if (deps.lexical) {
      const root = deps.lexical.workspaceRoot();
      if (root !== '') {
        const scan = scanRwLexicalOccurrences(lexicalSymbol, deps.lexical);
        lexicalIncomplete = scan.incomplete;
        const merged = mergeRwSites(classified, scan.sites);
        classified.length = 0;
        classified.push(...merged);
      }
    }
  }
  const groups = groupRwSites(classified);
  const counts = countRwGroups(groups);
  let heading = l10nText('{symbol} — {total} references (write {write} / read {read} / delete {delete})', {
    symbol: hit.key,
    total: counts.total,
    write: counts.write,
    read: counts.read,
    delete: counts.delete
  });
  if (counts.other > 0) {
    heading = l10nText('{symbol} — {total} references (write {write} / read {read} / delete {delete} / other {other})', {
      symbol: hit.key,
      ...counts
    });
  }
  if (lexicalIncomplete) {
    // A failed directory/file read means the net provably has holes; say so
    // instead of presenting the scan as exhaustive.
    heading += ' (scan incomplete)';
  }
  if (netTruncated) {
    // The indexed lookup cap cut the site list (huge buckets like `self`);
    // grouped rows are a prefix of the real reference set.
    heading += ' (net truncated)';
  }
  return {
    picked: undefined,
    groups,
    counts,
    heading,
    noFace: false,
    referenceUris: hit.referenceUris,
    symbol: hit.key
  };
}

/**
 * Testable command body. Pass the vscode API object explicitly. `face`
 * defaults to the QuickPick (legacy path, unchanged); `tree` skips the
 * popup entirely and returns the grouped rows for the sidebar view.
 */
export async function runFindReferencesRW(
  deps: RwCommandDeps,
  face: RwFace = 'quickPick'
): Promise<RwCommandResult> {
  const result = await resolveRwReferences(deps);
  if (face !== 'quickPick' || result.noFace) {
    return result;
  }
  const api = deps.vscode;
  const items = buildQuickPickItems(result.groups);
  const picked = items.length > 0
    ? await api.window.showQuickPick(items, {
      placeHolder: result.heading,
      matchOnDetail: true,
      ignoreFocusOut: true
    })
    : undefined;
  if (picked?.target) {
    // Jump to the referenced line, not just the file head.
    const uri = result.referenceUris?.get(picked.target.file) ?? api.Uri.file(picked.target.file);
    await api.window.showTextDocument(uri, {
      preview: false,
      selection: {
        start: { line: picked.target.line, character: picked.target.character },
        end: { line: picked.target.line, character: picked.target.character }
      }
    });
  }
  return { ...result, picked };
}

/**
 * Flattened tree payload for the sidebar view: one entry per site with its
 * group kind (a dual ⇄ site appears in both WRITE and READ, matching the
 * QuickPick rows).
 */
export function buildRwReferenceSites(
  groups: RwGroups
): Array<{ kind: 'write' | 'read' | 'delete' | 'other'; site: RwSite }> {
  const entries: Array<{ kind: 'write' | 'read' | 'delete' | 'other'; site: RwSite }> = [];
  const order: Array<'write' | 'read' | 'delete' | 'other'> = ['write', 'read', 'delete', 'other'];
  for (const key of order) {
    for (const site of groups[key]) {
      entries.push({ kind: key, site });
    }
  }
  return entries;
}

/** 0-based cursor/identity key of the active editor (undefined when none). */
export function rwActivationKey(
  editor: { document: RwDocumentLike; selection?: { active?: { line: number; character: number } } } | undefined
): string | undefined {
  if (!editor?.document) {
    return undefined;
  }
  const active = editor.selection?.active;
  return [
    editor.document.fileName,
    editor.document.version,
    active?.line ?? 0,
    active?.character ?? 0
  ].join('\u0000');
}

function emptyResult(heading: string, warming = false): RwCommandResult {
  return {
    groups: { write: [], read: [], delete: [], other: [] },
    counts: { write: 0, read: 0, delete: 0, other: 0, total: 0 },
    heading,
    noFace: true,
    ...(warming ? { warming: true } : {})
  };
}

/** Injected-API bridge onto the real vscode API (stateless per session). */
function createRwApi(): RwVscodeApi {
  return {
    window: {
      get activeTextEditor() { return vscode.window.activeTextEditor as never; },
      showQuickPick: (items, options) => vscode.window.showQuickPick(items as never, options as never) as never,
      showInformationMessage: message => vscode.window.showInformationMessage(message) as never,
      showTextDocument: (uri, options) => {
        const selection = options?.selection;
        return vscode.window.showTextDocument(uri as vscode.Uri, {
          preview: options?.preview,
          selection: selection && new vscode.Range(
            selection.start.line, selection.start.character, selection.end.line, selection.end.character
          )
        });
      }
    },
    commands: {
      executeCommand: (command, ...args) => vscode.commands.executeCommand(command, ...args) as never
    },
    workspace: {
      openTextDocument: uri => vscode.workspace.openTextDocument(uri as never) as never
    },
    Uri: vscode.Uri,
    QuickPickItemKind: vscode.QuickPickItemKind
  };
}

/**
 * Build the injected-API deps for one invocation (no face implied). The
 * lexical seam is re-resolved per invocation: the active editor (and thus the
 * workspace folder holding the corpus) changes between activations.
 */
function buildRwDeps(
  api: RwVscodeApi,
  dataDictIndex: unknown,
  token?: RwCancellationTokenLike,
  indexReadiness?: () => boolean
): RwCommandDeps {
  // REF-RW-002: real-fs lexical scan seam. No workspace folder (or an
  // untitled headless editor) means no seam — the command skips the scan.
  let lexical: RwCommandDeps['lexical'];
  let rustNet: RwCommandDeps['rustNet'];
  const activeDocument = vscode.window.activeTextEditor?.document;
  const rootFolder = activeDocument && vscode.workspace.getWorkspaceFolder(activeDocument.uri);
  if (rootFolder) {
    const fsFaces = {
      workspaceRoot: () => rootFolder.uri.fsPath,
      listDir: (absPath: string) => readDirEntriesUtf8(absPath),
      readFile: (absPath: string) => readFileSyncUtf8Recorded(absPath),
      managedDirName: () => '.kbengine'
    };
    lexical = fsFaces;
    // RUST-RW-REFS-001: the Rust channel rides the same fs handles plus a
    // stat identity (mtime+size) and the kode-core gate's top-level request
    // face. Gate down = no rustNet, the TS scan takes the query unchanged.
    const gate = getKodeCoreShadowGate();
    if (gate) {
      rustNet = {
        ...fsFaces,
        statVersion: absPath => {
          try {
            const stats = fs.statSync(absPath);
            return `${stats.mtimeMs}:${stats.size}`;
          } catch {
            return null;
          }
        },
        requestTopLevel: (method, params, opts) => gate.runInRustTopLevel(method, params, opts)
      };
    }
  }
  return { vscode: api, dataDictIndex, token, lexical, rustNet, indexReadiness };
}

/**
 * Register the command + the persistent sidebar face (composition root only).
 * `kbengine.findReferencesRW` renders the tree; the QuickPick stays reachable
 * through `kbengine.findReferencesRW.quickPick` (same scan, same rows).
 */
export function registerRwReferencesCommand(
  context: vscode.ExtensionContext,
  dataDictIndex?: unknown,
  indexReadiness?: () => boolean
): vscode.Disposable {
  quickPickSeparatorOverride = () => vscode.QuickPickItemKind.Separator;
  const api = createRwApi();
  const subscriptions: vscode.Disposable[] = [];
  // Provider URIs of the last scan, reused by the row jump (a reference may
  // live on a non-file scheme the resolver knows better than a bare path).
  let referenceUris: ReadonlyMap<string, unknown> | undefined;

  const viewHandle = registerRwReferencesView({
    // Restricted-host rule (typePreviewView / hotReloadHistoryView): hosts
    // without createTreeView fall back to registerTreeDataProvider.
    createTreeView: typeof vscode.window.createTreeView === 'function'
      ? (id, provider) => vscode.window.createTreeView(id, { treeDataProvider: provider as never })
      : undefined,
    registerTreeDataProvider: (id, provider) =>
      vscode.window.registerTreeDataProvider(id, provider as never),
    registerCommand: (id, callback) => vscode.commands.registerCommand(id, callback as never),
    cacheKey: () => rwActivationKey(vscode.window.activeTextEditor as never),
    resolve: async token => {
      const result = await resolveRwReferences(
        buildRwDeps(api, dataDictIndex, token as RwCancellationTokenLike | undefined, indexReadiness)
      );
      if (result.noFace) {
        // IDE-REF-008: a cold index keeps a warming row in the tree instead
        // of dropping it, so "not ready yet" never renders as "no references".
        return result.warming
          ? { symbol: result.heading, total: 0, groups: [], warming: true }
          : undefined;
      }
      referenceUris = result.referenceUris;
      return {
        symbol: result.symbol ?? result.heading,
        total: result.counts.total,
        groups: buildRwReferenceSites(result.groups)
      };
    },
    openSite: target => {
      // Same jump as the QuickPick pick: preview:false + selection on the
      // reference character (not the file head), and the tree stays open.
      const uri = referenceUris?.get(target.file) ?? vscode.Uri.file(target.file);
      const selection = {
        start: { line: target.line, character: target.character },
        end: { line: target.line, character: target.character }
      };
      return api.window.showTextDocument(uri, { preview: false, selection });
    },
    showView: () => {
      // Reveal the view after a scan. The host generates
      // `view.focus.<viewId>`; if it is unavailable (older host / view not
      // assembled yet) fall back to the explorer container so the tree still
      // becomes visible. The real API returns Thenable (no .catch in the
      // d.ts), so both failures are swallowed with rejection branches -- a
      // reveal problem must not fail the scan itself.
      return Promise.resolve()
        .then(() => vscode.commands.executeCommand(RW_REFERENCES_FOCUS_COMMAND))
        .then(
          () => undefined,
          () => vscode.commands.executeCommand(RW_REFERENCES_VIEW_CONTAINER_COMMAND)
        )
        .then(() => undefined, () => undefined);
    },
    quickPickBody: async token => {
      await runFindReferencesRW(
        buildRwDeps(api, dataDictIndex, token as RwCancellationTokenLike | undefined, indexReadiness)
      );
    },
    collapsibleState: {
      none: vscode.TreeItemCollapsibleState.None,
      expanded: vscode.TreeItemCollapsibleState.Expanded
    },
    createEmitter: () => new vscode.EventEmitter<void>()
  });
  subscriptions.push(viewHandle);

  subscriptions.push(
    vscode.commands.registerCommand(RW_REFERENCES_COMMAND, (...args: unknown[]) =>
      viewHandle.run({ token: args[0] })
    )
  );
  // REF-RW-003 keeps the QuickPick as the explicit fallback face; both ids are
  // declared in package.json contributes and the view id in contributes.views.

  const all: vscode.Disposable = {
    dispose: (): void => {
      for (const disposable of subscriptions) {
        disposable.dispose();
      }
    }
  };
  context.subscriptions.push(all);
  return all;
}

// Re-export highlight constants so tests can build aligned fake highlights.
export { RW_HIGHLIGHT_READ, RW_HIGHLIGHT_WRITE };
