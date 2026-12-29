/**
 * CFG-GETCHAIN-003 disk-write / wiring face: materialize the declarative
 * `config.getXXX()` manager schema (`kbengine.configData.schemas`, parsed and
 * rendered by src/backend/configGetChainStubs.ts) into a single generated
 * `.pyi` under the kode-managed stub directory, so Pylance / pyright / pyrefly
 * resolve `config.get("hp")` / `config["hp"]` / `config.hp` to the declared
 * types instead of `Any` (the runtime object is a dict, so inference has no
 * answer).
 *
 * This is the surface that was blocked by the PYLANCE-CRASH-001 forensics gate
 * (the pure generator already shipped in src/backend/configGetChainStubs.ts;
 * the write lane waited for the suspicion that kode's disk writes trigger the
 * Pylance crash to be ruled out). Ruling (2026-12-08): the crash root cause was
 * on the Pylance side (its own file-watcher → index-cache invalidation
 * recursion), already fixed by Pylance — kode's disk writes are exonerated, so
 * this write surface opens.
 *
 * Write discipline (identical to exportPythonTypeStubs / exportConfigTypedDictStubs):
 * - user-owned stub dirs never overwrite an existing file (user assets);
 * - kode-managed dirs rewrite only on content drift (identical content → zero
 *   write, so the write never re-triggers a watcher that would re-invalidate);
 * - the generated `.pyi` is NOT watched by the config-data file watcher (only
 *   `.py` sources are watched), so writing our own artifact cannot
 *   self-sustain a write / watch / invalidate / rewrite loop.
 *
 * Difference from the TypedDict lane: the manager names and binding are driven
 * by the declaration setting. An entry may explicitly point at one XLSX source
 * to obtain its keys; this is a bounded, direct read, not config-directory
 * inference or a scan of arbitrary project files.
 */
import * as vscode from 'vscode';
import * as path from 'path';
import {
  generateConfigGetChainStubPyi,
  parseConfigGetChainDeclarations,
  type ConfigGetChainDeclaration
} from './backend/configGetChainStubs';
import { extractConfigWorkbookKeys } from './backend/configWorkbookKeys';
import {
  fileSystemStubExportDeps,
  readManagedDirSetting,
  readStubDirSetting,
  resolveManagedDirName,
  resolveStubDir,
  type StubExportDeps
} from './pythonStubExport';
import { confineAbsolutePath, isSafeRelativePath } from './backend/pathConfine';

/** Generated artifact name under the stub dir (a single merged module, one per workspace). */
export const CONFIG_GETCHAIN_STUB_FILE_NAME = 'config_gen.pyi';

function joinPath(...segments: string[]): string {
  return segments.join('/').replace(/\\/g, '/');
}

/**
 * Confined join (audit 2026-12-27, out-of-bounds write): `<root>/<segments...>` as an
 * absolute path, only when every segment is a safe relative path and the
 * result stays inside `root`. null = skip the disk operation.
 */
function joinPathConfined(root: string, ...segments: string[]): string | null {
  if (segments.some(segment => !isSafeRelativePath(segment))) {
    return null;
  }
  const joined = joinPath(root, ...segments);
  // Confine as a CHECK, but return the joined string: this module's established contract is
  // forward-slash normalized paths (joinPath), and confineAbsolutePath would re-resolve to the
  // platform separator (backslashes on Windows) and silently change every emitted path.
  return confineAbsolutePath(root, joined) === null ? null : joined;
}

/** Landing path under the resolved stub dir (kode-managed default: .kbengine/stubs). */
export function configGetChainStubFilePath(
  resolvedDir: string
): string {
  return joinPath(resolvedDir, CONFIG_GETCHAIN_STUB_FILE_NAME);
}

export interface ConfigGetChainStubPlan {
  /** Full module text ready to write; null when no declaration is usable (no file). */
  content: string | null;
  declarations: ConfigGetChainDeclaration[];
}

/**
 * Build the `.pyi` module text from the raw declaration setting value (pure:
 * no IO). Returns null content when nothing is emittable — an empty or
 * fully-malformed declaration set declares no type at all.
 */
export function buildConfigGetChainStubContent(
  rawDeclarations: unknown
): ConfigGetChainStubPlan {
  const declarations = parseConfigGetChainDeclarations(rawDeclarations).filter(declaration => declaration.keys.length > 0);
  if (declarations.length === 0) {
    return { content: null, declarations: [] };
  }
  return { content: generateConfigGetChainStubPyi(declarations), declarations };
}

/**
 * Read the `kbengine.configData.schemas` declaration (unknown shape by design:
 * the parser tolerates user-written JSON and drops malformed entries one by one).
 */
export function readConfigGetChainSchemas(root?: string): unknown {
  return vscode.workspace.getConfiguration('kbengine', root ? vscode.Uri.file(root) : undefined).get<unknown>('configData.schemas');
}

/**
 * Per workspace, write the declarative config-manager module into the stub dir
 * (same discipline as exportConfigTypedDictStubs): shares the
 * `kbengine.python.stubExport` master gate; a user-owned dir never overwrites an
 * existing same-name file; the managed default dir rewrites only on content
 * drift (zero write on identical content). No usable declaration → no file
 * written. Returns the folder names that actually received a write.
 */
export async function exportConfigGetChainStubs(
  deps: StubExportDeps = fileSystemStubExportDeps,
  options: {
    silent?: boolean;
    root?: string;
    schemas?: unknown;
    readWorkbook?: (absolutePath: string) => Promise<Uint8Array>;
  } = {}
): Promise<string[]> {
  const enabled = vscode.workspace
    .getConfiguration('kbengine', options.root ? vscode.Uri.file(options.root) : undefined)
    .get<boolean>('python.stubExport', true);
  if (!enabled) {
    if (!options.silent) {
      await vscode.window.showInformationMessage(
        'KBEngine 配置管理器存根导出已关闭(kbengine.python.stubExport)'
      );
    }
    return [];
  }
  const raw = options.schemas === undefined ? readConfigGetChainSchemas(options.root) : options.schemas;
  const declarations = parseConfigGetChainDeclarations(raw);
  if (declarations.length === 0) {
    return [];
  }
  const folders = vscode.workspace.workspaceFolders ?? [];
  const written: string[] = [];
  for (const folder of folders) {
    if (options.root && folder.uri.fsPath !== options.root) { continue; }
    const workspaceRoot = path.resolve(folder.uri.fsPath);
    const resolvedDeclarations = await Promise.all(declarations.map(async declaration => {
      if (declaration.keys.length > 0 || !declaration.source) {
        return declaration;
      }
      const separator = declaration.source.lastIndexOf('#');
      const workbookSource = separator >= 0 ? declaration.source.slice(0, separator) : declaration.source;
      const sheetName = separator >= 0 ? declaration.source.slice(separator + 1) : undefined;
      if (!/\.xlsx$/i.test(workbookSource) || path.isAbsolute(workbookSource)) {
        return null;
      }
      const absoluteSource = path.resolve(workspaceRoot, workbookSource);
      const relativeSource = path.relative(workspaceRoot, absoluteSource);
      if (relativeSource === '..' || relativeSource.startsWith(`..${path.sep}`) || path.isAbsolute(relativeSource)) {
        return null;
      }
      try {
        const bytes = options.readWorkbook
          ? await options.readWorkbook(absoluteSource)
          : await vscode.workspace.fs.readFile(vscode.Uri.file(absoluteSource));
        const workbookKeys = extractConfigWorkbookKeys(bytes, sheetName);
        if (!workbookKeys) {
          return null;
        }
        return {
          ...declaration,
          keys: Object.entries(workbookKeys).map(([key, type]) => ({ key, type }))
        };
      } catch {
        return null;
      }
    }));
    const usableDeclarations = resolvedDeclarations.filter(
      (declaration): declaration is ConfigGetChainDeclaration => declaration !== null && declaration.keys.length > 0
    );
    if (usableDeclarations.length === 0) {
      continue;
    }
    const content = generateConfigGetChainStubPyi(usableDeclarations);
    const resolved = resolveStubDir(folder.uri.fsPath, {
      setting: readStubDirSetting(),
      managedDir: resolveManagedDirName(readManagedDirSetting()).name,
      folders: [{ fsPath: folder.uri.fsPath, name: folder.name }],
      filePath: vscode.window.activeTextEditor?.document.fileName
    });
    // Audit 2026-12-27 (out-of-bounds write): an escaping stub root aborts this folder —
    // zero writes anywhere, and the folder is not reported as written.
    if (resolved.escapesWorkspace === true) {
      continue;
    }
    // The confine anchor is the resolved stub dir itself: a user-configured absolute directory is
    // legitimate (see resolveStubDir), so what must hold is "nothing lands outside that directory".
    // Anchor on the resolved stub dir verbatim (resolveStubDir already rejected `..`); re-resolving it
    // through path would rewrite this module's forward-slash contract into platform separators.
    const confinedDir = resolved.dir;
    if (confinedDir === '') {
      continue;
    }
    const target = joinPathConfined(confinedDir, CONFIG_GETCHAIN_STUB_FILE_NAME);
    if (target === null) {
      continue;
    }
    // user-owned dir: existing same-name file is a user asset, never touched
    if (resolved.userOwned && deps.exists(target)) {
      continue;
    }
    let unchanged = false;
    try {
      unchanged = deps.exists(target) && deps.readFile(target) === content;
    } catch {
      unchanged = false;
    }
    if (unchanged) {
      continue;
    }
    try {
      deps.mkdir(confinedDir);
      deps.writeFile(target, content);
      written.push(folder.name);
    } catch {
      // unwritable dir: skip this folder, do not block the rest
    }
  }
  if (written.length > 0 && !options.silent) {
    await vscode.window.showInformationMessage(
      `已为 ${written.join('、')} 导出配置管理器存根 ${CONFIG_GETCHAIN_STUB_FILE_NAME}(供 Pylance/pyright 解析 config.getXXX() / config[key] 的声明类型)`
    );
  }
  return written;
}
