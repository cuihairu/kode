import { createHash } from 'crypto';
import * as vscode from 'vscode';
import { describe, expect, it } from 'vitest';
import { LocalizedTextInlayHintsProvider, collectLocalizedTextReferences } from '../src/languageProviders/localizedTextInlay';
import { CancellationTokenSource, makeTextDocument } from './helpers/vscodeStub';

const resolved = (value: string) => ({
  status: 'resolved' as const, value, languageId: { kind: 'str' as const, value: 'en' }, usedFallback: false,
  constant: { uri: '/game/i18n.py', name: 'HELLO', line: 0, character: 0 },
  definition: { uri: '/game/i18n.py', name: 'HELLO', line: 0, character: 0 },
  record: { uri: '/game/lang.py', line: 0, character: 0, endLine: 0, endCharacter: 10 },
  textRange: { uri: '/game/lang.py', line: 0, character: 5, endLine: 0, endCharacter: 10 }
});

describe('localized text inlay hints', () => {
  it('only collects references inside the visible range, excluding writes and declarations', () => {
    const source = 'HELLO = 1\nprint(HELLO)\ndef HELLO():\n    return HELLO\n';
    expect(collectLocalizedTextReferences(source, 1, 1).map(ref => ref.name)).toEqual(['HELLO']);
    expect(collectLocalizedTextReferences(source, 1, 1)[0].call).toMatchObject({
      functionName: 'print', receiver: null, argumentIndex: 0
    });
    const callRefs = collectLocalizedTextReferences('sendError(prefix, ERROR_ID)\nself.sendError(ERROR_ID)\n', 0, 1);
    expect(callRefs.map(ref => ref.call)).toMatchObject([
      { functionName: 'sendError', receiver: null, argumentIndex: 0 },
      { functionName: 'sendError', receiver: null, argumentIndex: 1 },
      { functionName: 'sendError', receiver: 'self', argumentIndex: 0 }
    ]);
    expect(collectLocalizedTextReferences(source, 0, 3).map(ref => ref.line)).toEqual([1, 3]);
  });

  it('does not reuse a valid call resolution for the same constant in a different call', async () => {
    const doc = makeTextDocument('sendError(ERROR_ID)\naddGold(ERROR_ID)\n', { languageId: 'python' }) as unknown as vscode.TextDocument;
    const provider = new LocalizedTextInlayHintsProvider(async (_document, _symbol, _token, call) =>
      call?.functionName === 'sendError' ? resolved('error text') : null);
    const hints = await provider.provideInlayHints(doc,
      new vscode.Range(new vscode.Position(0, 0), new vscode.Position(1, 20)), new CancellationTokenSource().token);
    expect(hints).toHaveLength(1);
  });

  it('truncates long labels and leaves source text/hash unchanged', async () => {
    const sourceText = 'print(HELLO)\n';
    const doc = makeTextDocument(sourceText, { languageId: 'python' }) as unknown as vscode.TextDocument;
    const before = createHash('sha256').update(doc.getText()).digest('hex');
    const provider = new LocalizedTextInlayHintsProvider(async () => resolved('界'.repeat(200)));
    const hints = await provider.provideInlayHints(doc, new vscode.Range(new vscode.Position(0, 0), new vscode.Position(0, 12)), new CancellationTokenSource().token);
    expect(hints).toHaveLength(1);
    expect(Array.from(hints[0].label as string).length).toBeLessThanOrEqual(80);
    expect(doc.getText()).toBe(sourceText);
    expect(createHash('sha256').update(doc.getText()).digest('hex')).toBe(before);
  });

  it('discards pending results after cancellation and never calls the resolver for hidden lines', async () => {
    const doc = makeTextDocument('print(HELLO)\nprint(HIDDEN)\n', { languageId: 'python' }) as unknown as vscode.TextDocument;
    const cancellation = new CancellationTokenSource();
    let calls = 0;
    const provider = new LocalizedTextInlayHintsProvider(async () => {
      calls += 1;
      cancellation.cancel();
      return resolved('hello');
    });
    const hints = await provider.provideInlayHints(doc, new vscode.Range(new vscode.Position(0, 0), new vscode.Position(0, 12)), cancellation.token);
    expect(hints).toEqual([]);
    expect(calls).toBe(1);
  });

  it('works independently of the type inference pipeline when no localization resolver is configured', async () => {
    const doc = makeTextDocument('print(HELLO)\n', { languageId: 'python' }) as unknown as vscode.TextDocument;
    const provider = new LocalizedTextInlayHintsProvider();
    await expect(provider.provideInlayHints(doc,
      new vscode.Range(new vscode.Position(0, 0), new vscode.Position(0, 12)),
      new CancellationTokenSource().token)).resolves.toEqual([]);
  });
});
