import * as vscode from 'vscode';
import { describe, expect, it } from 'vitest';
import { LocalizedTextHoverProvider } from '../src/languageProviders/localizedTextHover';
import { CancellationTokenSource, makeTextDocument } from './helpers/vscodeStub';

describe('localized text hover', () => {
  it('shows ID, selected text, translations and fallback status as escaped plain text', async () => {
    const doc = makeTextDocument('sendError(ERROR_ID)\n', { languageId: 'python' }) as unknown as vscode.TextDocument;
    const provider = new LocalizedTextHoverProvider(async (_doc, symbol) => symbol === 'ERROR_ID' ? {
      id: '10001', originalText: '<Bad> [name](url) *oops*', selectedLanguageId: 'zh', usedFallback: true,
      translations: [{ languageId: 'en', text: 'An error' }]
    } : null);
    const hover = await provider.provideHover(doc, new vscode.Position(0, 12), new CancellationTokenSource().token);
    expect(hover).toBeTruthy();
    const value = (hover!.contents as vscode.MarkdownString).value;
    expect(value).toContain('游戏文本 ID: 10001');
    expect(value).toContain('原文（zh，回退）');
    expect(value).toContain('en: An error');
    expect(value).not.toContain('<Bad>');
    expect(value).toContain('\\<Bad\\>');
    expect(value).toContain('\\[name\\]\\(url\\)');
  });

  it('drops cancelled and unresolved requests', async () => {
    const doc = makeTextDocument('ERROR_ID\n', { languageId: 'python' }) as unknown as vscode.TextDocument;
    const cancellation = new CancellationTokenSource();
    const provider = new LocalizedTextHoverProvider(async () => {
      cancellation.cancel();
      return { id: '1', originalText: 'text', selectedLanguageId: 'en', usedFallback: false, translations: [] };
    });
    await expect(provider.provideHover(doc, new vscode.Position(0, 2), cancellation.token)).resolves.toBeNull();
    await expect(new LocalizedTextHoverProvider().provideHover(doc,
      new vscode.Position(0, 2), new CancellationTokenSource().token)).resolves.toBeNull();
  });
});
