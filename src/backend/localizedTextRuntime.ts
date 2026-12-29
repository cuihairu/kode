import { configSources, onConfigSourcesChanged } from './configSourceSnapshots';
import { background } from './hostResponsiveness';
import * as path from 'path';
import * as vscode from 'vscode';
import { joinWorkspacePath } from './workspacePath';
import { buildPythonConfigValueSnapshot } from './pythonConfigValueIndex';
import { resolvePythonModuleConstant } from './pythonConstantResolver';
import { resolveLocalizedConstantReference, type LocalizedConstantBindingConfig } from './localizedConstantBinding';
import { validateLanguageTableBinding } from './languageTableBinding';
import { queryPythonConfigValue } from './pythonConfigValueIndex';
import { resolvePythonLocalConstantAliasAtPosition } from './pythonLocalConstantFlow';
import type { LocalizedTextCallContext, LocalizedTextReferenceResolver } from '../languageProviders/localizedTextInlay';
import type { LocalizedTextHoverResolver } from '../languageProviders/localizedTextHover';
import type { LocalizedTextDefinitionResolver } from '../languageProviders/localizedTextDefinition';

interface LocalizationSettings {
  enabled: boolean;
  inlayHints: boolean;
  hover: boolean;
  tableName: string;
  idColumn: string;
  languages: Array<{ id: string | number; column: string }>;
  selectedLanguageId: string | number;
  fallbackLanguageIds: Array<string | number>;
  constantModules: string[];
  callBindings: Array<{ functionName: string; receiver?: string; argumentIndex: number }>;
}

interface CachedRoot { promise: Promise<Map<string, string>>; }

function typedId(value: string | number): { kind: 'str'; value: string } | { kind: 'int'; value: number } {
  return typeof value === 'number' && Number.isInteger(value)
    ? { kind: 'int', value }
    : { kind: 'str', value: String(value) };
}
function pathKey(value: string): string {
  const normalized = value.replace(/\\/g, '/');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function matchesCallBinding(
  binding: { functionName: string; receiver?: string; argumentIndex: number },
  call: LocalizedTextCallContext
): boolean {
  return binding.functionName === call.functionName
    && (binding.receiver ?? null) === call.receiver
    && binding.argumentIndex === call.argumentIndex;
}

/** Workspace-scoped, explicit-config bridge for localization editor features. */
export class LocalizedTextRuntime implements vscode.Disposable {
  private readonly roots = new Map<string, CachedRoot>();
  private readonly snapshots = new Map<string, ReturnType<typeof buildPythonConfigValueSnapshot>>();
  private readonly changeEmitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changeEmitter.event;
  private readonly subscriptions: vscode.Disposable[] = [];

  constructor() {
    this.subscriptions.push(onConfigSourcesChanged(root => {
      this.roots.delete(pathKey(root));
      this.snapshots.delete(pathKey(root));
      this.changeEmitter.fire();
    }));
    this.subscriptions.push(vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('kbengine.localization')) {
        this.changeEmitter.fire();
      }
    }));
    const invalidateDocument = (document: vscode.TextDocument) => {
      const folder = vscode.workspace.getWorkspaceFolder(document.uri);
      if (!folder || document.languageId !== 'python') { return; }
      const key = pathKey(folder.uri.fsPath);
      this.roots.delete(key);
      this.snapshots.delete(key);
      this.changeEmitter.fire();
    };
    this.subscriptions.push(vscode.workspace.onDidSaveTextDocument(invalidateDocument));
    this.subscriptions.push(vscode.workspace.onDidChangeTextDocument(event => {
      invalidateDocument(event.document);
    }));
    this.subscriptions.push(vscode.workspace.onDidCreateFiles(() => this.invalidate()));
    this.subscriptions.push(vscode.workspace.onDidDeleteFiles(() => this.invalidate()));
    this.subscriptions.push(vscode.workspace.onDidRenameFiles(() => this.invalidate()));
  }

  readonly inlayResolver: LocalizedTextReferenceResolver = async (document, symbol, token, call) => {
    const prepared = await this.prepare(document, token, 'inlay');
    if (!prepared) return null;
    if (!call || !prepared.callBindings.some(binding => matchesCallBinding(binding, call))) return null;
    let result = resolveLocalizedConstantReference(
      prepared.snapshot, document.uri.fsPath, symbol, prepared.sourceAccess, prepared.bindingConfig
    );
    if (result.status === 'unresolved' && result.reason === 'unavailable' && call?.offset !== undefined) {
      const local = resolvePythonLocalConstantAliasAtPosition(document.getText(), symbol, call.offset);
      if (local.status === 'resolved') {
        result = resolveLocalizedConstantReference(
          prepared.snapshot, document.uri.fsPath, local.alias, prepared.sourceAccess, prepared.bindingConfig
        );
      }
    }
    return result.status === 'resolved' ? result : null;
  };

  readonly hoverResolver: LocalizedTextHoverResolver = async (document, symbol, token) => {
    const prepared = await this.prepare(document, token, 'hover');
    if (!prepared) return null;
    const resolved = resolveLocalizedConstantReference(
      prepared.snapshot, document.uri.fsPath, symbol, prepared.sourceAccess, prepared.bindingConfig
    );
    if (resolved.status !== 'resolved') return null;
    const binding = validateLanguageTableBinding(prepared.snapshot, prepared.bindingConfig.languageTable);
    const constant = resolvePythonModuleConstant(document.uri.fsPath, symbol, prepared.sourceAccess);
    if (binding.status !== 'active' || constant.status !== 'known') return null;
    const id = constant.value;
    if (id.kind !== 'int' && id.kind !== 'float' && id.kind !== 'str' && id.kind !== 'bool') return null;
    const row = binding.records.get(JSON.stringify(id));
    if (!row) return null;
    const translations = prepared.bindingConfig.languageTable.languages.flatMap(language => {
      const fact = queryPythonConfigValue(prepared.snapshot, binding.table, row.tableKey,
        [{ kind: 'field', value: language.column }]);
      return fact?.value?.kind === 'str'
        ? [{ languageId: String(language.languageId.value), text: fact.value.value }]
        : [];
    });
    return {
      id: String(id.value), originalText: resolved.value,
      selectedLanguageId: String(resolved.languageId.value), usedFallback: resolved.usedFallback,
      translations
    };
  };

  readonly definitionResolver: LocalizedTextDefinitionResolver = async (document, symbol, token) => {
    const prepared = await this.prepare(document, token, 'definition');
    if (!prepared) return null;
    const result = resolveLocalizedConstantReference(
      prepared.snapshot, document.uri.fsPath, symbol, prepared.sourceAccess, prepared.bindingConfig
    );
    if (result.status !== 'resolved') return null;
    return {
      constant: { uri: result.definition.uri, line: result.definition.line, character: result.definition.character },
      record: { uri: result.record.uri, line: result.record.line, character: result.record.character }
    };
  };

  invalidate(): void {
    this.roots.clear();
    this.snapshots.clear();
    this.changeEmitter.fire();
  }

  dispose(): void {
    this.subscriptions.forEach(subscription => subscription.dispose());
    this.changeEmitter.dispose();
    this.roots.clear();
    this.snapshots.clear();
  }

  private async prepare(document: vscode.TextDocument, token: vscode.CancellationToken,
    feature: 'inlay' | 'hover' | 'definition') {
    if (token.isCancellationRequested || document.isClosed || document.languageId !== 'python') return null;
    const folder = vscode.workspace.getWorkspaceFolder(document.uri);
    if (!folder) return null;
    const config = vscode.workspace.getConfiguration('kbengine.localization', document.uri);
    const settings: LocalizationSettings = {
      enabled: config.get<boolean>('enabled', false),
      inlayHints: config.get<boolean>('inlayHints', true),
      hover: config.get<boolean>('hover', true),
      tableName: config.get<string>('tableName', ''),
      idColumn: config.get<string>('idColumn', ''),
      languages: config.get<Array<{ id: string | number; column: string }>>('languages', []),
      selectedLanguageId: config.get<string | number>('selectedLanguageId', ''),
      fallbackLanguageIds: config.get<Array<string | number>>('fallbackLanguageIds', []),
      constantModules: config.get<string[]>('constantModules', []),
      callBindings: config.get<Array<{ functionName: string; receiver?: string; argumentIndex: number }>>('callBindings', [])
    };
    if (feature === 'inlay' && !settings.inlayHints) return null;
    if (feature === 'hover' && !settings.hover) return null;
    if (!settings.enabled || settings.languages.length === 0 || !settings.tableName || !settings.idColumn
      || settings.selectedLanguageId === '' || !settings.constantModules.length) return null;
    const root = folder.uri.fsPath;
    const key = pathKey(root);
    let cached = this.roots.get(key);
    if (!cached) {
      const promise = this.loadSources(folder, root);
      cached = { promise };
      this.roots.set(key, cached);
    }
    let sources: Map<string, string>;
    try { sources = await cached.promise; } catch {
      if (this.roots.get(key) === cached) this.roots.delete(key);
      return null;
    }
    if (token.isCancellationRequested || document.isClosed) return null;
    if (this.roots.get(key) !== cached) { return null; }
    const current = new Map(sources);
    for (const openDocument of vscode.workspace.textDocuments) {
      if (openDocument.languageId !== 'python' || !vscode.workspace.getWorkspaceFolder(openDocument.uri)
        || pathKey(vscode.workspace.getWorkspaceFolder(openDocument.uri)!.uri.fsPath) !== key) continue;
      current.set(pathKey(openDocument.uri.fsPath), openDocument.getText());
    }
    current.set(pathKey(document.uri.fsPath), document.getText());
    let snapshot = this.snapshots.get(key);
    if (!snapshot) {
      snapshot = buildPythonConfigValueSnapshot(root, [...current].map(([file, text]) => ({ file, text })));
      this.snapshots.set(key, snapshot);
    }
    const languages = settings.languages.filter(item => item.id && item.column).map(item => ({
      languageId: typedId(item.id), column: item.column
    }));
    const bindingConfig: LocalizedConstantBindingConfig = {
      languageTable: { tableName: settings.tableName, idColumn: settings.idColumn, languages },
      // path.join, not path.resolve: these roots are already absolute, and on
      // POSIX path.resolve would fold a Windows-drive root ('D:/game') against
      // the cwd, so the source-map keys could never match the test fixture map.
      allowedConstantModules: settings.constantModules.map(file => joinWorkspacePath(root, file)),
      selectedLanguageId: typedId(settings.selectedLanguageId),
      fallbackLanguageIds: settings.fallbackLanguageIds.map(typedId)
    };
    const sourceAccess = {
      read: (uri: string): string | null => current.get(pathKey(uri)) ?? null,
      resolveImport: (fromUri: string, moduleName: string): string | null => {
        const base = path.dirname(fromUri);
        const relativeParts = moduleName.split('.').filter(Boolean);
        const moduleRelative = path.join(...relativeParts);
        const candidates = moduleName.startsWith('.')
          ? [path.join(base, `${moduleRelative}.py`), path.join(base, moduleRelative, '__init__.py')]
          : [path.join(root, `${moduleRelative}.py`), path.join(root, moduleRelative, '__init__.py'),
            path.join(base, `${moduleRelative}.py`), path.join(base, moduleRelative, '__init__.py')];
        return candidates.find(candidate => current.has(pathKey(candidate))) ?? null;
      }
    };
    return { snapshot, bindingConfig, sourceAccess, callBindings: settings.callBindings };
  }

  private async loadSources(folder: vscode.WorkspaceFolder, root: string): Promise<Map<string, string>> {
    const shared = configSources(root);
    if (shared) {
      return new Map(shared.sources.map(({ file, text }) => [pathKey(joinWorkspacePath(root, file)), text]));
    }
    const uris = await vscode.workspace.findFiles(new vscode.RelativePattern(folder, '**/*.py'),
      '**/{.venv,venv,node_modules,__pycache__}/**');
    const entries = await Promise.all(uris.map(async uri => {
      try {
        const bytes = await background.run(async () => vscode.workspace.fs.readFile(uri));
        return [pathKey(uri.fsPath), new TextDecoder().decode(bytes)] as const;
      } catch { return null; }
    }));
    const rootPrefix = `${pathKey(root).replace(/\/$/, '')}/`;
    return new Map(entries.filter((entry): entry is readonly [string, string] => entry !== null
      && (entry[0].startsWith(rootPrefix) || entry[0] === pathKey(root))));
  }
}
