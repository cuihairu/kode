import * as vscode from 'vscode';
import { describe, expect, it } from 'vitest';
import { LocalizedTextDefinitionProvider, type LocalizedTextDefinitionTargets } from '../src/languageProviders/localizedTextDefinition';
import { CancellationTokenSource, makeTextDocument } from './helpers/vscodeStub';

describe('localized text definition navigation', () => {
  it('returns both constant and config row locations and uses freshly resolved targets after a move', async () => {
    const doc = makeTextDocument('sendError(ERROR_ID)\n', { languageId: 'python' }) as unknown as vscode.TextDocument;
    let targets: LocalizedTextDefinitionTargets = {
      constant: { uri: '/game/i18n.py', line: 2, character: 0 },
      record: { uri: '/game/lang.py', line: 10, character: 4 }
    };
    const provider = new LocalizedTextDefinitionProvider(async () => targets);
    const token = new CancellationTokenSource().token;
    const first = await provider.provideDefinition(doc, new vscode.Position(0, 12), token);
    expect(first?.map(location => [location.uri.fsPath, location.range.start.line])).toEqual([
      ['/game/i18n.py', 2], ['/game/lang.py', 10]
    ]);

    targets = {
      constant: { uri: '/game/i18n.py', line: 4, character: 0 },
      record: { uri: '/game/locales/new-lang.py', line: 0, character: 4 }
    };
    const afterMove = await provider.provideDefinition(doc, new vscode.Position(0, 12), token);
    expect(afterMove?.map(location => [location.uri.fsPath, location.range.start.line])).toEqual([
      ['/game/i18n.py', 4], ['/game/locales/new-lang.py', 0]
    ]);
    expect(afterMove?.some(location => location.uri.fsPath === '/game/lang.py')).toBe(false);
  });

  it('drops unresolved and cancelled requests', async () => {
    const doc = makeTextDocument('ERROR_ID\n', { languageId: 'python' }) as unknown as vscode.TextDocument;
    const cancellation = new CancellationTokenSource();
    const provider = new LocalizedTextDefinitionProvider(async () => {
      cancellation.cancel();
      return {
        constant: { uri: '/game/i18n.py', line: 0, character: 0 },
        record: { uri: '/game/lang.py', line: 0, character: 0 }
      };
    });
    await expect(provider.provideDefinition(doc, new vscode.Position(0, 2), cancellation.token)).resolves.toBeNull();
    await expect(new LocalizedTextDefinitionProvider().provideDefinition(doc,
      new vscode.Position(0, 2), new CancellationTokenSource().token)).resolves.toBeNull();
  });
});
