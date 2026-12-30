import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PythonClassIndex, parsePythonFile } from '../src/backend/pythonClassIndex';
import { afterEach, expect, it, vi } from 'vitest';
import { makeTextDocument, fakeExtensionList, window, workspace } from './helpers/vscodeStub';
import { moduleBinding, localMethod } from '../src/languageProviders/pythonLocalNavigation';
import { onFirstDisplay, diagnosticDocument } from '../src/diagnosticVisibility';

const file = (name: string, source: string) =>
  makeTextDocument(source, { fileName: '/demo/' + name + '.py', languageId: 'python' }) as any;
const token = { isCancellationRequested: false } as any;
afterEach(() => {
  workspace.textDocuments = [];
  fakeExtensionList.length = 0;
  Reflect.deleteProperty(window, 'onDidChangeVisibleTextEditors');
  Reflect.deleteProperty(window, 'visibleTextEditors');
});

it('limits self calls to the actual class, ignoring literals, nested scopes and RPCs', () => {
  const d = file('Avatar', [
    'class A:', '  def go(self):', '    self.go(1)', '    self.client.go()', '    # self.go()',
    '    print("self.go()")', '    def inner(self):', '      self.go()', 'class B:', '  def go(self): self.go()'
  ].join('\n'));
  for (const offset of [d.getText().indexOf('go'), d.getText().indexOf('go(1)') + 1]) {
    const b = localMethod(d, d.positionAt(offset), true);
    expect(b?.declaration.range.start.line).toBe(1);
    expect(b?.references.map(l => l.range.start.line)).toEqual([2]);
  }
  expect(localMethod(d, d.positionAt(d.getText().indexOf('client.go') + 7), true)).toBeUndefined();
});

it('binds direct sibling imports and module variables, without matching other scopes', async () => {
  const a = file('PriceTools', 'def price_of(i): return i * 10');
  const b = file('Shop', 'from PriceTools import price_of\ntotal = price_of(1)\nprint(total, price_of(2))\ndef shadow(total): return total');
  workspace.textDocuments = [a, b, file('Else', 'from Other import price_of\nprice_of(1)')];
  const find = (d: any, name: string) => moduleBinding(d, d.positionAt(d.getText().lastIndexOf(name)), token);
  expect((await find(a, 'price_of'))?.references).toHaveLength(3);
  expect((await find(b, 'price_of'))?.declaration.uri.fsPath).toBe(a.uri.fsPath);
  const shadow = await find(b, 'total');
  expect(shadow?.declaration.range.start.line).toBe(3);
  expect(shadow?.references.map(site => site.range.start.line)).toEqual([3]);
  expect((await moduleBinding(b, b.positionAt(b.getText().indexOf('total')), token))?.references).toHaveLength(1);
  fakeExtensionList.push({ id: 'ms-python.vscode-pylance', isActive: true });
  expect((await find(b, 'price_of'))?.references).toHaveLength(3);
  expect((await moduleBinding(b, b.positionAt(6), { isCancellationRequested: true } as any))).toBeUndefined();
});

it('keeps assignment references inside the selected function', async () => {
  const doc = file('Shop', 'def first():\n    x = 3\n    return x\ndef second():\n    x = 1\n    return x');
  const result = await moduleBinding(doc, doc.positionAt(doc.getText().lastIndexOf('x')), token);
  expect(result?.declaration.range.start.line).toBe(4);
  expect(result?.references.map(site => site.range.start.line)).toEqual([5]);
});

it('defers background documents until first display and deduplicates editor splits', () => {
  const a = file('Avatar', ''), b = file('Account', '');
  let change: Function;
  Object.assign(window, {
    visibleTextEditors: [{ document: a }],
    onDidChangeVisibleTextEditors: (fn: Function) => { change = fn; return { dispose() {} }; }
  });
  workspace.textDocuments = [a, b];
  const run = vi.fn();
  const sub = onFirstDisplay(run);
  expect(run).toHaveBeenCalledTimes(1);
  expect(diagnosticDocument(b)).toBe(false);
  change!([{ document: b }, { document: b }]);
  change!([{ document: a }]);
  expect(run).toHaveBeenCalledTimes(2);
  expect(diagnosticDocument(b)).toBe(true);
  sub.dispose();
});

it('resolves unopened cross-directory aliases and drops replaced, shadowed or removed imports', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-nav-'));
  try {
    const origin = path.join(dir, 'scripts', 'common', 'costs.py');
    const caller = path.join(dir, 'scripts', 'base', 'Shop.py');
    const src = 'def price_of(i): return i * 10';
    const code = 'from costs import price_of as price\ndef buy():\n    return price(2)\ndef shadow(price): return price(3)\n';
    const index = new PythonClassIndex();
    const put = (fileName: string, text: string, version: number) => {
      fs.mkdirSync(path.dirname(fileName), { recursive: true });
      fs.writeFileSync(fileName, text);
      index.commitParsedFile(fileName, parsePythonFile(text, fileName), version, 1);
    };
    put(origin, src, 1);
    put(caller, code, 1);
    const make = (fileName: string, text: string) =>
      makeTextDocument(text, { fileName, languageId: 'python' }) as any;
    const a = make(origin, src), b = make(caller, code);
    index.scanCompletedGeneration = index.scanGeneration;
    const query = () => moduleBinding(a, a.positionAt(6), token, index);
    expect((await query())?.references.map(x => x.range.start.line)).toEqual([0, 2]);
    const reverse = await moduleBinding(b, b.positionAt(code.indexOf('price(2)')), token, index, false);
    expect(reverse?.declaration.uri.fsPath).toBe(a.uri.fsPath);
    workspace.textDocuments = [make(caller, 'from other import price_of as price\nprice(2)')];
    expect((await query())?.references).toEqual([]);
    workspace.textDocuments = [];
    put(caller, 'from costs import unrelated', 2);
    expect([...index.importIndex.importers('price_of')]).toEqual([]);
    put(caller, code, 3);
    index.invalidate(caller, 'delete');
    expect([...index.importIndex.importers('price_of')]).toEqual([]);
    index.invalidate();
    expect(index.importIndex.file(origin)).toBeUndefined();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
