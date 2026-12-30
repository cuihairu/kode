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

it('binds direct sibling imports and module variables, without matching other scopes', () => {
  const a = file('PriceTools', 'def price_of(i): return i * 10');
  const b = file('Shop', 'from PriceTools import price_of\ntotal = price_of(1)\nprint(total, price_of(2))\ndef shadow(total): return total');
  workspace.textDocuments = [a, b, file('Else', 'from Other import price_of\nprice_of(1)')];
  const find = (d: any, name: string) => moduleBinding(d, d.positionAt(d.getText().lastIndexOf(name)), token);
  expect(find(a, 'price_of')?.references).toHaveLength(3);
  expect(find(b, 'price_of')?.declaration.uri.fsPath).toBe(a.uri.fsPath);
  expect(find(b, 'total')).toBeUndefined();
  expect(moduleBinding(b, b.positionAt(b.getText().indexOf('total')), token)?.references).toHaveLength(1);
  fakeExtensionList.push({ id: 'ms-python.vscode-pylance', isActive: true });
  expect(find(b, 'price_of')?.references).toHaveLength(3);
  expect(moduleBinding(b, b.positionAt(6), { isCancellationRequested: true } as any)).toBeUndefined();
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
