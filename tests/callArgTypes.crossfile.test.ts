/**
 * KODE-CALLARG-001 store + provider faces: call-site argument aggregation
 * across files (import-resolved), def parameter hover and inlay.
 *
 * prove-red perturbations (restore after each run):
 *   R2: reduce the merged union to last-write-wins in computeMergedFacts →
 *       case 2 (two-call union + per-type provenance) fails.
 *   R4: drop the importer arm of the source set (own file only) →
 *       cases 3/4/9 (cross-file argument facts) fail.
 *   R5: drop keyword mapping → case 5 (keyword-only binding) fails.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import * as vscode from 'vscode';
import {
  CallArgTypeStore,
  getCallArgTypeStore,
  resetCallArgTypeStoreForTests
} from '../src/callArgTypes';
import { KBEngineHoverProvider } from '../src/languageProviders/hover';
import { PythonTypeInlayHintsProvider } from '../src/typeInlayHints';

const LIB = '/demo/scripts/cell/lib.py';
const USE = '/demo/scripts/cell/use.py';
const LIB_TEXT = 'def parse(x):\n    return x\n';

const stores: CallArgTypeStore[] = [];
const originalDocuments = vscode.workspace.textDocuments;
const originalFindFiles = vscode.workspace.findFiles;

function makeDoc(fileName: string, text: string): vscode.TextDocument {
  return vscode.makeTextDocument(text, { fileName, languageId: 'python', version: 1 });
}

function openDocs(...docs: vscode.TextDocument[]): void {
  (vscode.workspace as { textDocuments: unknown }).textDocuments = [...docs];
}

function makeStore(): CallArgTypeStore {
  const store = new CallArgTypeStore();
  stores.push(store);
  return store;
}

afterEach(() => {
  for (const store of stores.splice(0)) {
    store.reset();
  }
  resetCallArgTypeStoreForTests();
  (vscode.workspace as { textDocuments: unknown }).textDocuments = originalDocuments;
  vscode.workspace.findFiles = originalFindFiles;
});

describe('KODE-CALLARG-001 store aggregation', () => {
  it('1. same-file def + call: parameter query returns the argument type + site', async () => {
    const doc = makeDoc(LIB, LIB_TEXT + '\nparse(1)\n');
    openDocs(doc);
    const store = makeStore();
    await store.ensureStarted();
    const query = store.queryParameterAt(doc, 0, 10);
    expect(query).not.toBeNull();
    expect(query?.types).toEqual(['int']);
    expect(query?.sites).toEqual([{ file: doc.uri.fsPath, line: 3, type: 'int' }]);
    expect(query?.unknownArgs).toBe(0);
    expect(query?.scanReady).toBe(true);
  });

  it('2. R2: two calls of different types merge into a union with per-type provenance', async () => {
    const doc = makeDoc(LIB, LIB_TEXT + '\nparse(1)\nparse("s")\n');
    openDocs(doc);
    const store = makeStore();
    await store.ensureStarted();
    const query = store.queryParameterAt(doc, 0, 10);
    expect(query?.types).toEqual(['int', 'str']);
    expect(query?.sites.map(site => `${site.type}@${site.line}`)).toEqual(['int@3', 'str@4']);
  });

  it('3. R4: from-import caller feeds the defining file parameter (alias included)', async () => {
    const libDoc = makeDoc(LIB, LIB_TEXT);
    const useDoc = makeDoc(USE, 'from lib import parse\nparse(1)\n');
    openDocs(libDoc, useDoc);
    const store = makeStore();
    await store.ensureStarted();
    store.syncDocument(useDoc);
    const query = store.queryParameterAt(libDoc, 0, 10);
    expect(query?.types).toEqual(['int']);
    expect(query?.sites).toEqual([{ file: useDoc.uri.fsPath, line: 1, type: 'int' }]);

    // same path, NEW content: the version (edit serial) must advance, else
    // the version-keyed cache honestly serves the previous analysis
    const aliasDoc = vscode.makeTextDocument('from lib import parse as p\np("s")\n', {
      fileName: USE,
      languageId: 'python',
      version: 2
    });
    openDocs(libDoc, aliasDoc);
    store.syncDocument(aliasDoc);
    const aliasQuery = store.queryParameterAt(libDoc, 0, 10);
    expect(aliasQuery?.types).toEqual(['str']);
  });

  it('4. plain module import: lib.parse(1.5) resolves the module function', async () => {
    const libDoc = makeDoc(LIB, LIB_TEXT);
    const useDoc = makeDoc(USE, 'import lib\nlib.parse(1.5)\n');
    openDocs(libDoc, useDoc);
    const store = makeStore();
    await store.ensureStarted();
    store.syncDocument(useDoc);
    const query = store.queryParameterAt(libDoc, 0, 10);
    expect(query?.types).toEqual(['float']);
  });

  it('5. R5: keyword arguments bind by name, keyword-only params included', async () => {
    const doc = makeDoc(LIB, 'def f(a, *, b):\n    pass\n\nf(1, b="x")\n');
    openDocs(doc);
    const store = makeStore();
    await store.ensureStarted();
    const a = store.queryParameterAt(doc, 0, 6);
    expect(a?.types).toEqual(['int']);
    const b = store.queryParameterAt(doc, 0, 13);
    expect(b?.types).toEqual(['str']);
  });

  it('6. self method call resolves the enclosing class; instance calls stay unknown', async () => {
    const text = [
      'class A:',
      '    def m(self, x):',
      '        return x',
      '',
      '    def call(self):',
      '        self.m(1)',
      '',
      'a = A()',
      'a.m("ignored")'
    ].join('\n');
    const doc = makeDoc(LIB, text);
    openDocs(doc);
    const store = makeStore();
    await store.ensureStarted();
    const query = store.queryParameterAt(doc, 1, 16);
    expect(query?.types).toEqual(['int']); // a.m("ignored") is an instance call: no facts
    expect(query?.sites).toHaveLength(1);
  });

  it('7. from-import class method call resolves across files', async () => {
    const libDoc = makeDoc(LIB, 'class A:\n    def m(self, x):\n        return x\n');
    const useDoc = makeDoc(USE, 'from lib import A\nA.m(1)\n');
    openDocs(libDoc, useDoc);
    const store = makeStore();
    await store.ensureStarted();
    store.syncDocument(useDoc);
    const query = store.queryParameterAt(libDoc, 1, 16);
    expect(query?.types).toEqual(['int']);
  });

  it('8. annotated params and non-literal args are not inference faces', async () => {
    const annotated = makeDoc(LIB, 'def f(x: int):\n    pass\n\nf(1)\n');
    openDocs(annotated);
    const store = makeStore();
    await store.ensureStarted();
    expect(store.queryParameterAt(annotated, 0, 6)).toBeNull();

    const unknown = makeDoc(LIB, 'def f(x):\n    pass\n\nf(compute())\n');
    openDocs(unknown);
    expect(store.queryParameterAt(unknown, 0, 6)).toBeNull();
  });

  it('9. disk-only caller joins via the lazy workspace scan; scanReady flips', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cax-'));
    try {
      const libPath = path.join(root, 'cell', 'lib.py');
      const usePath = path.join(root, 'cell', 'use.py');
      fs.mkdirSync(path.dirname(libPath), { recursive: true });
      fs.writeFileSync(libPath, LIB_TEXT);
      fs.writeFileSync(usePath, 'from lib import parse\nparse(1)\nparse("s")\n');
      const libDoc = makeDoc(libPath, LIB_TEXT);
      openDocs(libDoc); // the caller is NOT open: scan + disk backfill
      vscode.workspace.findFiles = async () => [vscode.Uri.file(usePath)];
      const store = makeStore();
      await store.ensureStarted();
      const query = store.queryParameterAt(libDoc, 0, 10);
      expect(query?.types).toEqual(['int', 'str']);
      expect(query?.scanReady).toBe(true);
      expect(query?.sites).toHaveLength(2);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('10. visible-range inlay uses one shared fan-in pass and preserves per-def facts', async () => {
    const libDoc = makeDoc(LIB, [
      'def parse(x):',
      '    return x',
      '',
      'def heal(target):',
      '    return target'
    ].join('\n'));
    const useDoc = makeDoc(USE, [
      'from lib import parse, heal',
      'avatar = KBEngine.createEntity("Avatar")',
      'parse(1)',
      'parse("s")',
      'heal(avatar)'
    ].join('\n'));
    openDocs(libDoc, useDoc);
    const store = makeStore();
    await store.ensureStarted();
    store.syncDocument(useDoc);

    const parseHints = store.collectParamHints(libDoc, 0, 0);
    expect(parseHints).toHaveLength(1);
    expect(parseHints[0].functionName).toBe('parse');
    expect(parseHints[0].types).toEqual(['int', 'str']);
    expect(parseHints[0].sites.map(site => `${site.type}@${site.line}`)).toEqual(['int@2', 'str@3']);
    expect(parseHints[0].scanReady).toBe(true);

    const healHints = store.collectParamHints(libDoc, 3, 3);
    expect(healHints).toHaveLength(1);
    expect(healHints[0].functionName).toBe('heal');
    expect(healHints[0].types).toEqual(['Avatar']);
    expect(healHints[0].sites).toEqual([{ file: useDoc.uri.fsPath, line: 4, type: 'Avatar' }]);
    expect(store.collectParamHints(libDoc, 2, 2)).toEqual([]);
  });

  it('11. provider faces: parameter hover and inlay show the inferred type', async () => {
    const libDoc = makeDoc(LIB, LIB_TEXT);
    const useDoc = makeDoc(USE, 'from lib import parse\nparse(1)\n');
    openDocs(libDoc, useDoc);
    const store = getCallArgTypeStore();
    await store.ensureStarted();
    store.syncDocument(useDoc);
    const hover = await new KBEngineHoverProvider().provideHover(libDoc, new vscode.Position(0, 10));
    const md = String((hover?.contents as vscode.MarkdownString)?.value ?? '');
    expect(md).toContain('参数 `x`: int');
    expect(md).toContain('use.py:2');

    const provider = new PythonTypeInlayHintsProvider(undefined as never, undefined);
    const hints = await provider.provideInlayHints(libDoc, new vscode.Range(0, 0, 1, 10));
    const labels = hints.map(hint => String(hint.label));
    expect(labels).toContain(': int');
  });
});
