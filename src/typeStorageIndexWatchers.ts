/**
 * Whole-repo watcher wiring for the types.xml storage index (IDE-ARC-005, extracted
 * from TypesXmlCodeLensProvider in languageProviders): any change to def/types.xml/
 * entities.xml changes references and landing positions and triggers a refetch.
 * Previously the provider privately built these three whole-repo watchers in its
 * constructor (and their dispose was never called by the wiring layer = leak); now
 * the provider only renders mirrors, whole-repo watching belongs to this wiring
 * module, and the Disposable is released uniformly through the extension's
 * context.subscriptions. def changes still go through IDE-SCH-008 per-entity
 * incremental replacement (only the usage records contributed by that entity are
 * rebuilt); types.xml/entities.xml still clear the whole table (aliases and the
 * entity list affect every consumer).
 */
import * as path from 'path';
import * as vscode from 'vscode';
import {
  invalidateDatabaseSchemaCacheForAll,
  invalidateDatabaseSchemaCacheForFiles,
  invalidateDatabaseSchemaCacheForTypeRegistry,
  invalidateTypeStorageUsageIndex,
  replaceTypeStorageUsageForEntity
} from './databaseSchema';
import { isTypeRegistryFile } from './backend/semanticIndex';
import { createWatcherPathFilter } from './indexWatcherScope';

/** Build the three whole-repo watchers and wire the invalidation policy; onUsageIndexChanged
 * is called back after invalidation (the wiring layer uses it to drive the mirror refresh of
 * affected providers). The returned Disposable tears down all watchers. */
export function registerTypeStorageIndexWatchers(onUsageIndexChanged: () => void): vscode.Disposable {
  const watchers: vscode.FileSystemWatcher[] = [];
  for (const pattern of ['**/*.def', '**/types.xml', '**/entities.xml']) {
    const watcher = vscode.workspace.createFileSystemWatcher(pattern);
    const isExcluded = createWatcherPathFilter(pattern);
    const invalidate = (uri?: vscode.Uri): void => {
      if (uri && isExcluded(uri.fsPath)) return;
      invalidateTypeStorageUsageIndex();
      // IDE-REV-011: a hot schema cache hit no longer lazily rereads the input file (invalidation lives on the event side) --
      // with a path, drop by manifest/alias; without a uri, fall back to clearing the whole table
      if (uri) {
        if (isTypeRegistryFile(uri.fsPath)) {
          invalidateDatabaseSchemaCacheForTypeRegistry(uri.fsPath);
        } else {
          invalidateDatabaseSchemaCacheForFiles([uri.fsPath]);
        }
      } else {
        invalidateDatabaseSchemaCacheForAll();
      }
      onUsageIndexChanged();
    };
    const replaceEntity = (uri?: vscode.Uri): void => {
      if (!uri) {
        invalidate(); // event-side fallback without a uri: fall back to clearing the whole table
        return;
      }
      if (isExcluded(uri.fsPath)) return;
      // IDE-REV-011: a def change synchronously drops the schema cache entries that consumed that file
      // (dependent entities are rebuilt along the way via inputVersions manifest matching)
      invalidateDatabaseSchemaCacheForFiles([uri.fsPath]);
      const folder = vscode.workspace.workspaceFolders?.find(item =>
        uri.fsPath === item.uri.fsPath
        || uri.fsPath.startsWith(`${item.uri.fsPath}/`)
        || uri.fsPath.startsWith(`${item.uri.fsPath}${path.sep}`));
      const root = folder?.uri.fsPath || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (!root) {
        invalidate();
        return;
      }
      replaceTypeStorageUsageForEntity(root, path.basename(uri.fsPath, path.extname(uri.fsPath)));
      onUsageIndexChanged();
    };
    if (pattern === '**/*.def') {
      watcher.onDidChange(replaceEntity);
      watcher.onDidCreate(replaceEntity);
      watcher.onDidDelete(replaceEntity);
    } else {
      watcher.onDidChange(event => invalidate(event));
      watcher.onDidCreate(event => invalidate(event));
      watcher.onDidDelete(event => invalidate(event));
    }
    watchers.push(watcher);
  }
  return {
    dispose: (): void => {
      for (const watcher of watchers) watcher.dispose();
    }
  };
}
