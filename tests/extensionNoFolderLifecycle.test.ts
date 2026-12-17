/**
 * Document lifecycle without a workspace folder (single-file window, empty
 * window) and with a folder added after activation.
 *
 * Before the fix the whole document-lifecycle block in extension.ts sat inside
 * `if (vscode.workspace.workspaceFolders)`: a no-folder window never registered
 * the open/change/close listeners (no diagnostics at all), and "Add Folder to
 * Workspace" did not bring them back without a Reload Window.
 *
 * Observable: the kbengine-def-method-consistency collection's set() (the
 * immediate open-document pass publishes through it even for an empty result).
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { activate, deactivate } from '../src/extension';
import { commandRegistry } from './fake-vscode/commandRegistry';
import { languagesRegistry } from './fake-vscode/languages';
import { windowState } from './fake-vscode/windowState';
import { allFileSystemWatchers, configurationOverrides, workspace, workspaceEvents } from './fake-vscode/workspaceState';
import { makeTextDocument, RelativePattern, Uri, type DiagnosticCollection, type ExtensionContext } from './fake-vscode/core';
import { tests as testsRegistry } from './fake-vscode/core';

const wait = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

let extDir = '';
let gsDir = '';
let context: ExtensionContext;
let originalFolders: unknown;

const consistencyCollection = (): DiagnosticCollection => {
  const entry = languagesRegistry.diagnosticCollections.find(candidate => candidate.name === 'kbengine-def-method-consistency');
  expect(entry).toBeDefined();
  return entry!.collection;
};

const publishedFor = (spy: ReturnType<typeof vi.spyOn>, uri: Uri): boolean =>
  spy.mock.calls.some(call => (call[0] as Uri).toString() === uri.toString());

describe('extension document lifecycle: no-folder window and late folder add', () => {
  beforeAll(async () => {
    commandRegistry.reset();
    languagesRegistry.reset();
    windowState.reset();
    testsRegistry.reset();
    configurationOverrides.clear();
    extDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-ext-nofolder-'));
    fs.mkdirSync(path.join(extDir, 'out'), { recursive: true });
    fs.writeFileSync(path.join(extDir, 'out', 'extension.js'), '', 'utf8');
    gsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-ext-nofolder-gs-'));
    // The window under test: no folder at activation time.
    originalFolders = workspace.workspaceFolders;
    // Real VS Code yields undefined (not an empty array) when no folder is open.
    (workspace as { workspaceFolders: unknown }).workspaceFolders = undefined;
    workspace.textDocuments = [];
    workspace.findFiles = (async (): Promise<Uri[]> => []);
    context = {
      subscriptions: [],
      extensionUri: Uri.file(extDir),
      extensionPath: extDir,
      extension: { id: 'cuihairu.kode', extensionKind: 'workspace' },
      globalStoragePath: gsDir,
      workspaceState: {
        get: <T,>(_key: string, defaultValue?: T): T | undefined => defaultValue,
        update: (): Promise<void> => Promise.resolve()
      }
    };
    activate(context);
    await wait(300);
  });

  afterAll(() => {
    for (const disposable of context.subscriptions) {
      disposable.dispose();
    }
    void deactivate();
    workspace.workspaceFolders = originalFolders as typeof workspace.workspaceFolders;
    configurationOverrides.clear();
    fs.rmSync(extDir, { recursive: true, force: true });
    fs.rmSync(gsDir, { recursive: true, force: true });
  });

  it('opening a python document in a no-folder window still runs the open-document diagnostics', async () => {
    const spy = vi.spyOn(consistencyCollection(), 'set');
    try {
      const pyDoc = makeTextDocument('value = 1\n', {
        fileName: '/loose-root/scripts/loose.py',
        languageId: 'python'
      });
      workspaceEvents.documentOpened.fire(pyDoc);
      await wait(80);
      expect(publishedFor(spy, pyDoc.uri)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('editing a document in a no-folder window still runs the queued diagnostics', async () => {
    const spy = vi.spyOn(consistencyCollection(), 'set');
    try {
      const pyDoc = makeTextDocument('value = 1\n', {
        fileName: '/loose-root/scripts/edit.py',
        languageId: 'python'
      });
      workspaceEvents.documentChanged.fire({ document: pyDoc, contentChanges: [{ text: 'x' }] });
      await wait(80);
      expect(publishedFor(spy, pyDoc.uri)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('a folder added after activation gets the activation-time pass for its already-open documents', async () => {
    const spy = vi.spyOn(consistencyCollection(), 'set');
    const previousTextDocuments = workspace.textDocuments;
    const previousWorkspaceFolders = workspace.workspaceFolders;
    const lateRoot = path.resolve(os.tmpdir(), 'kode-late-root');
    try {
      const lateDoc = makeTextDocument('value = 1\n', {
        fileName: path.join(lateRoot, 'scripts', 'late.py'),
        languageId: 'python'
      });
      const outsideDoc = makeTextDocument('value = 1\n', {
        fileName: path.join(os.tmpdir(), 'kode-outside', 'scripts', 'other.py'),
        languageId: 'python'
      });
      workspace.textDocuments = [lateDoc, outsideDoc];
      workspace.workspaceFolders = [{ uri: Uri.file(lateRoot), name: 'late', index: 0 }];
      workspaceEvents.foldersChanged.fire({
        added: [{ uri: Uri.file(lateRoot), name: 'late', index: 0 }],
        removed: []
      });
      workspace.textDocuments = previousTextDocuments;
      await wait(80);
      expect(publishedFor(spy, lateDoc.uri)).toBe(true);
      // Documents outside the added root are not touched by the pass.
      expect(publishedFor(spy, outsideDoc.uri)).toBe(false);
    } finally {
      spy.mockRestore();
      workspace.workspaceFolders = previousWorkspaceFolders;
    }
  });

  // ADVREV-R2: the entity mapping chain is latched at startup for the folder
  // set of that moment. A no-folder window never passes the activation gate
  // (no roots = not a KBEngine workspace), and a started manager never saw the
  // late folder either. The folder-added event must arm it either way: the
  // gate is re-evaluated for the new folder set, and a started manager gets
  // its watcher triple for the late root. A fresh root keeps this case
  // independent of the previous one (whose watchers stay attached).
  it('a KBEngine folder added after a no-folder startup arms the entity mapping watchers under it', async () => {
    const previousFindFiles = workspace.findFiles;
    const root = '/late-root-2';
    const watcherCountBefore = allFileSystemWatchers.length;
    try {
      // Host flow: the folder is already in workspaceFolders when the event
      // fires, and the feature signal glob finds a .def under it.
      workspace.workspaceFolders = [{ uri: Uri.file(root), name: 'late2', index: 0 }];
      workspace.findFiles = (async (include?: unknown): Promise<Uri[]> =>
        String(include).startsWith('{')
          ? [Uri.file(`${root}/scripts/entity_defs/Hero.def`)]
          : []) as typeof workspace.findFiles;
      workspaceEvents.foldersChanged.fire({
        added: [{ uri: { fsPath: root }, name: 'late2', index: 0 }],
        removed: []
      });
      await wait(300);
      const patterns = allFileSystemWatchers.slice(watcherCountBefore)
        .filter(watcher => {
          const pattern = watcher.pattern;
          return pattern instanceof RelativePattern && String(pattern.base) === root;
        })
        .map(watcher => (watcher.pattern as RelativePattern).pattern);
      expect(patterns).toEqual(['**/{types,alias}.xml', '**/*.def', '**/*.py']);
    } finally {
      workspace.findFiles = previousFindFiles;
      (workspace as { workspaceFolders: unknown }).workspaceFolders = undefined;
    }
  });
});
