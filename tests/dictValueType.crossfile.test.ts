/**
 * KODE-DICTTYPE-002: cross-file ordinary-dict value types (import merge).
 *
 * prove-red perturbations (restore after each run):
 *   R4: drop buildReadQuery's imported-stub refusal in dictValueTypeCore →
 *       case 1 (bare stub never answers) fails with the stub's partial facts.
 *   R5: drop the store-side importer union (mergedContainer's stub merge) →
 *       case 2 (cross-file union + provenance) fails: only defining-file
 *       facts remain, or nothing resolves at all.
 *
 * Harness: open documents are registered into vscode.workspace.textDocuments
 * so readSharedFileSnapshot resolves the import target buffer-first (no disk
 * IO); case 7 instead uses a real temp directory plus a findFiles override to
 * exercise the lazy workspace import scan (GLOBDATA lifecycle pattern).
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import * as vscode from 'vscode';
import {
  analyzeDictValueTypeFile,
  queryDictValueTypeAtPosition
} from '../src/backend/dictValueTypeCore';
import { DictValueTypeStore } from '../src/dictValueTypes';
import { KBEngineHoverProvider } from '../src/languageProviders/hover';
import { KBEngineCompletionProvider } from '../src/languageProviders/completion';

const CFG = '/demo/scripts/cell/cfg.py';
const USE = '/demo/scripts/cell/use.py';
const CFG_TEXT = 'CONFIG = {"PORT": 7000}\np = CONFIG["PORT"]\n';
const USE_WRITE_TEXT = 'from cfg import CONFIG\nCONFIG["PORT"] = "fast"\nx = CONFIG["PORT"]\n';
const USE_READ_TEXT = 'from cfg import CONFIG\nx = CONFIG["PORT"]\n';

const stores: DictValueTypeStore[] = [];
const originalDocuments = vscode.workspace.textDocuments;
const originalFindFiles = vscode.workspace.findFiles;

function makeDoc(fileName: string, text: string): vscode.TextDocument {
  return vscode.makeTextDocument(text, { fileName, languageId: 'python', version: 1 });
}

function openDocs(...docs: vscode.TextDocument[]): void {
  (vscode.workspace as { textDocuments: unknown }).textDocuments = [...docs];
}

function makeStore(): DictValueTypeStore {
  const store = new DictValueTypeStore();
  stores.push(store);
  return store;
}

afterEach(() => {
  for (const store of stores.splice(0)) {
    store.reset();
  }
  (vscode.workspace as { textDocuments: unknown }).textDocuments = originalDocuments;
  vscode.workspace.findFiles = originalFindFiles;
});

describe('KODE-DICTTYPE-002 cross-file dict value types', () => {
  it('1. R4: a bare imported stub never answers a read (partial facts are not the truth)', () => {
    const analysis = analyzeDictValueTypeFile(USE_WRITE_TEXT, USE);
    const stub = analysis.containers.get('imported::CONFIG');
    expect(stub?.imported).toBe(true);
    expect(stub?.importTarget).toEqual({ module: 'cfg', containerName: 'CONFIG' });
    // local partial facts exist (the importer's own write)...
    expect(stub?.keys.get('PORT')?.types).toEqual(['str']);
    expect(stub?.defLine).toBe(-1);
    // ...but the read query refuses them: the defining file's facts are missing
    const query = queryDictValueTypeAtPosition(analysis, 'x = CONFIG["PORT"]', 2, 14);
    expect(query).toBeNull();
  });

  it('2. R5: read in the importing file merges defining + importer facts (union + provenance)', async () => {
    const cfgDoc = makeDoc(CFG, CFG_TEXT);
    const useDoc = makeDoc(USE, USE_WRITE_TEXT);
    openDocs(cfgDoc, useDoc);
    const store = makeStore();
    await store.ensureStarted();
    const query = store.queryAt(useDoc, 'x = CONFIG["PORT"]', 2, 14);
    expect(query).not.toBeNull();
    expect(query?.types).toEqual(['int', 'str']);
    expect(query?.frozen).toBe(false);
    expect(query?.container.imported).toBe(false); // merged, never a bare stub
    expect(query?.container.importTarget?.module).toBe('cfg');
    expect(query?.entry.sites).toEqual([
      { file: cfgDoc.uri.fsPath, line: 0, kind: 'init', type: 'int' },
      { file: useDoc.uri.fsPath, line: 1, kind: 'write', type: 'str' }
    ]);
  });

  it('3. reverse leg: a remote write breaks frozen in the DEFINING file too', async () => {
    const cfgDoc = makeDoc(CFG, CFG_TEXT);
    const useDoc = makeDoc(USE, USE_WRITE_TEXT);
    openDocs(cfgDoc, useDoc);
    const store = makeStore();
    await store.ensureStarted();
    // sanity: without the importer write the defining container would be frozen
    const localOnly = analyzeDictValueTypeFile(CFG_TEXT, CFG);
    expect(localOnly.containers.get('module::CONFIG')?.frozen).toBe(true);
    // the importer must be synced (open-document face) for the reverse index
    // to know it; disk-only importers are covered by the scan case below
    store.syncDocument(useDoc);
    const query = store.queryAt(cfgDoc, 'p = CONFIG["PORT"]', 1, 14);
    expect(query?.types).toEqual(['int', 'str']);
    expect(query?.frozen).toBe(false);
    expect(query?.entry.sites.some(site => site.kind === 'write' && site.file === useDoc.uri.fsPath)).toBe(true);
  });

  it('4. importer that only reads keeps frozen; converged scan upgrades frozenScope', async () => {
    const cfgDoc = makeDoc(CFG, CFG_TEXT);
    const useDoc = makeDoc(USE, USE_READ_TEXT);
    openDocs(cfgDoc, useDoc);
    const store = makeStore();
    await store.ensureStarted();
    const query = store.queryAt(useDoc, 'x = CONFIG["PORT"]', 1, 14);
    expect(query?.types).toEqual(['int']);
    expect(query?.frozen).toBe(true);
    expect(query?.frozenScope).toBe('workspace');
    expect(query?.entry.sites).toEqual([{ file: cfgDoc.uri.fsPath, line: 0, kind: 'init', type: 'int' }]);
    const hover = await new KBEngineHoverProvider(undefined, undefined, store).provideHover(
      useDoc,
      new vscode.Position(1, 14)
    );
    const md = String((hover?.contents as vscode.MarkdownString)?.value ?? '');
    expect(md).toContain('固定类型(config 只写,本文件及全部导入文件内无再写)');
    expect(md).toContain('cfg.py:1');
  });

  it('5. key completion in the importing file offers the defining file keys', async () => {
    const cfgDoc = makeDoc(CFG, CFG_TEXT);
    const useDoc = makeDoc(USE, 'from cfg import CONFIG\nx = CONFIG["PO');
    openDocs(cfgDoc, useDoc);
    const store = makeStore();
    await store.ensureStarted();
    const provider = new KBEngineCompletionProvider(undefined, undefined, store);
    const items = await provider.provideCompletionItems(useDoc, new vscode.Position(1, 14));
    const list = Array.isArray(items) ? items : [];
    const port = list.find(item => item.label === 'PORT');
    expect(port).toBeDefined();
    expect(port?.detail).toContain('int');
    expect(port?.detail).toContain('frozen');
  });

  it('6. unresolved import target is stripped, never guessed', async () => {
    const useDoc = makeDoc(USE, 'from nowhere import NOPE\nNOPE["K"] = 1\nx = NOPE["K"]\n');
    openDocs(useDoc);
    const store = makeStore();
    await store.ensureStarted();
    const query = store.queryAt(useDoc, 'x = NOPE["K"]', 2, 12);
    expect(query).toBeNull();
    const view = store.syncDocument(useDoc);
    expect(view.containers.get('imported::NOPE')).toBeUndefined();
  });

  it('7. dotted receiver `import M` / `M.C[...]` resolves through the import table', async () => {
    const cfgDoc = makeDoc(CFG, CFG_TEXT);
    const useDoc = makeDoc(
      USE,
      'import cfg\ncfg.CONFIG["PORT"] = "fast"\nx = cfg.CONFIG["PORT"]\n'
    );
    openDocs(cfgDoc, useDoc);
    const store = makeStore();
    await store.ensureStarted();
    const query = store.queryAt(useDoc, 'x = cfg.CONFIG["PORT"]', 2, 18);
    expect(query?.types).toEqual(['int', 'str']);
    expect(query?.frozen).toBe(false);
    expect(query?.container.importTarget).toEqual({ module: 'cfg', containerName: 'CONFIG' });
  });

  it('8. key signatures stay case-sensitive across files', async () => {
    const cfgDoc = makeDoc(CFG, CFG_TEXT);
    const useDoc = makeDoc(USE, 'from cfg import CONFIG\nCONFIG["Port"] = "fast"\nx = CONFIG["PORT"]\n');
    openDocs(cfgDoc, useDoc);
    const store = makeStore();
    await store.ensureStarted();
    const upper = store.queryAt(useDoc, 'x = CONFIG["PORT"]', 2, 14);
    expect(upper?.types).toEqual(['int']); // the "Port" write is a different key
    const lower = store.queryAt(useDoc, 'x = CONFIG["Port"]', 2, 14);
    expect(lower?.types).toEqual(['str']);
  });

  it('9. disk-only importer joins via the lazy workspace scan (findFiles override)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dvx-'));
    try {
      const cfgPath = path.join(root, 'cell', 'cfg.py');
      const usePath = path.join(root, 'cell', 'use.py');
      fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
      fs.writeFileSync(cfgPath, CFG_TEXT);
      fs.writeFileSync(usePath, USE_WRITE_TEXT);
      const cfgDoc = makeDoc(cfgPath, CFG_TEXT);
      openDocs(cfgDoc); // use.py is NOT open: disk backfill + scan discovery
      vscode.workspace.findFiles = async () => [vscode.Uri.file(usePath)];
      const store = makeStore();
      await store.ensureStarted();
      const query = store.queryAt(cfgDoc, 'p = CONFIG["PORT"]', 1, 14);
      expect(query?.types).toEqual(['int', 'str']);
      expect(query?.frozen).toBe(false);
      expect(
        query?.entry.sites.some(site => site.kind === 'write' && path.basename(site.file) === 'use.py')
      ).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
