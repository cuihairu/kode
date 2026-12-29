import { publishConfigSources } from '../src/backend/configSourceSnapshots';
import * as vscode from 'vscode';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocalizedTextRuntime } from '../src/backend/localizedTextRuntime';
import { configurationOverrides, memoryFileSystem, workspace, workspaceEvents } from './helpers/vscodeStub';

vi.mock('path', async importOriginal => {
  const actual = await importOriginal<typeof import('path')>();
  return {
    ...actual,
    resolve: (...args: Parameters<typeof actual.resolve>) => process.platform === 'win32'
      ? actual.win32.resolve(...args)
      : actual.posix.resolve(...args)
  };
});

const root = 'D:/game';
const sourceFiles = new Map([
  ['D:/game/scripts/i18n.py', 'ERROR_ID = 10001\n'],
  ['D:/game/scripts/data/lang.py', 'LANG = {10001: {"id": 10001, "en": "Error", "zh": "错误"}}\n']
]);

describe('localized text runtime settings bridge', () => {
  const oldFolders = workspace.workspaceFolders.slice();
  const oldFindFiles = workspace.findFiles;
  const oldReadFile = workspace.fs.readFile;

  afterEach(() => {
    workspace.workspaceFolders.splice(0, workspace.workspaceFolders.length, ...oldFolders);
    workspace.findFiles = oldFindFiles;
    workspace.fs.readFile = oldReadFile;
    configurationOverrides.delete('kbengine.localization');
    memoryFileSystem.reset();
  });

  it('uses configured language IDs, module allowlist and table columns; language changes refresh results', async () => {
    workspace.workspaceFolders.splice(0, workspace.workspaceFolders.length,
      { uri: vscode.Uri.file(root), name: 'game', index: 0 });
    let scans = 0;
    workspace.findFiles = async () => {
      scans += 1;
      return [...sourceFiles.keys()].map(file => vscode.Uri.file(file));
    };
    for (const [file, text] of sourceFiles) memoryFileSystem.set(file, text);
    configurationOverrides.set('kbengine.localization', {
      enabled: true, inlayHints: true, hover: true, tableName: 'LANG', idColumn: 'id',
      languages: [{ id: 'en', column: 'en' }, { id: 'zh', column: 'zh' }],
      selectedLanguageId: 'zh', fallbackLanguageIds: ['en'], constantModules: ['scripts/i18n.py'],
      callBindings: [{ functionName: 'sendError', argumentIndex: 0 }]
    });
    const runtime = new LocalizedTextRuntime();
    let refreshes = 0;
    const refreshSubscription = runtime.onDidChange(() => { refreshes += 1; });
    const doc = {
      ...makeDoc('D:/game/scripts/caller.py', 'from scripts.i18n import ERROR_ID\ndef report(flag):\n    if flag:\n        local_id = ERROR_ID\n    else:\n        local_id = ERROR_ID\n    sendError(local_id)\n'),
      languageId: 'python'
    } as unknown as vscode.TextDocument;
    try {
      const useOffset = doc.getText().lastIndexOf('local_id');
      const hints = await runtime.inlayResolver(doc, 'local_id', new vscode.CancellationTokenSource().token,
        { functionName: 'sendError', receiver: null, argumentIndex: 0, offset: useOffset });
      expect(hints).toMatchObject({ status: 'resolved', value: '错误', usedFallback: false });
      await expect(runtime.inlayResolver(doc, 'local_id', new vscode.CancellationTokenSource().token,
        { functionName: 'addGold', receiver: null, argumentIndex: 0, offset: useOffset })).resolves.toBeNull();
      await expect(runtime.inlayResolver(doc, 'local_id', new vscode.CancellationTokenSource().token,
        { functionName: 'sendError', receiver: 'self', argumentIndex: 0, offset: useOffset })).resolves.toBeNull();
      await expect(runtime.inlayResolver(doc, 'local_id', new vscode.CancellationTokenSource().token,
        { functionName: 'sendError', receiver: null, argumentIndex: 1, offset: useOffset })).resolves.toBeNull();
      const hover = await runtime.hoverResolver(doc, 'ERROR_ID', new vscode.CancellationTokenSource().token);
      expect(hover).toMatchObject({ id: '10001', originalText: '错误', translations: [
        { languageId: 'en', text: 'Error' }, { languageId: 'zh', text: '错误' }
      ] });
      configurationOverrides.get('kbengine.localization')!.selectedLanguageId = 'en';
      workspaceEvents.configurationChanged.fire({ affectsConfiguration: section => section === 'kbengine.localization' });
      const next = await runtime.inlayResolver(doc, 'local_id', new vscode.CancellationTokenSource().token,
        { functionName: 'sendError', receiver: null, argumentIndex: 0, offset: useOffset });
      expect(next).toMatchObject({ status: 'resolved', value: 'Error' });
      expect(scans).toBe(1);
      expect(refreshes).toBe(1);
      publishConfigSources(root, {
        root, files: new Map(),
        sources: [...sourceFiles].map(([file, text]) => ({
          file: file.slice(root.length + 1), text: text.replace('Error"', 'Updated"')
        }))
      });
      expect((await runtime.hoverResolver(doc, 'ERROR_ID', new vscode.CancellationTokenSource().token))?.originalText).toBe('Updated');
      expect(scans).toBe(1);
      expect(refreshes).toBe(2);
      const conflictingDoc = { ...doc, getText: () => 'from scripts.i18n import ERROR_ID\ndef report(flag):\n    if flag:\n        local_id = ERROR_ID\n    else:\n        local_id = OTHER_ID\n    sendError(local_id)\n' } as vscode.TextDocument;
      await expect(runtime.inlayResolver(conflictingDoc, 'local_id', new vscode.CancellationTokenSource().token,
        { functionName: 'sendError', receiver: null, argumentIndex: 0, offset: conflictingDoc.getText().lastIndexOf('local_id') }))
        .resolves.toBeNull();
    } finally {
      refreshSubscription.dispose();
      runtime.dispose();
      publishConfigSources(root);
    }
  });

  it('keeps published source identity stable for a drive-shaped root on POSIX', async () => {
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    workspace.workspaceFolders.splice(0, workspace.workspaceFolders.length,
      { uri: vscode.Uri.file(root), name: 'game', index: 0 });
    configurationOverrides.set('kbengine.localization', {
      enabled: true, hover: true, tableName: 'LANG', idColumn: 'id',
      languages: [{ id: 'en', column: 'en' }],
      selectedLanguageId: 'en', fallbackLanguageIds: [], constantModules: ['scripts/i18n.py'], callBindings: []
    });
    publishConfigSources(root, {
      root, files: new Map(),
      sources: [...sourceFiles].map(([file, text]) => ({ file: file.slice(root.length + 1), text }))
    });
    const runtime = new LocalizedTextRuntime();
    try {
      const doc = { ...makeDoc('D:/game/scripts/caller.py', 'from scripts.i18n import ERROR_ID\n') } as vscode.TextDocument;
      const hover = await runtime.hoverResolver(doc, 'ERROR_ID', new vscode.CancellationTokenSource().token);
      expect(hover?.originalText).toBe('Error');
    } finally {
      runtime.dispose();
      publishConfigSources(root);
      platform.mockRestore();
    }
  });
});

function makeDoc(uri: string, text: string) {
  return {
    uri: vscode.Uri.file(uri), fileName: uri, languageId: 'python', isClosed: false,
    getText: () => text,
    getWordRangeAtPosition: () => undefined
  };
}

