// SRC-001 L0 abstraction layer (KODE-ARCH pure move, zero behavior change): the composition root's infrastructure activator.
// Responsibilities (analysis doc docs/design/src-001-extension-abstraction-layers.md L0):
// placeholder view startup (KB-GC-001), engine API catalog, read-only virtual document providers (kbe stubs/
// database schema/mocks), log switches (jumpLog/annotationLog/mro/dataDict),
// the kode core dual-track gate, document selectors and document-shape predicates.
// Shape: deps injected explicitly; shared instances and dispose handles are returned together, while dispose ownership still belongs to the composition root
// for unified registration (activation order is kept by composition-root call sites — this layer must come first in activate).
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { resolveActiveProfile } from '../activeProfile';
import { setAnnotationSourceLogEnabled, setAnnotationSourceLogSink } from '../backend/annotationSourceLog';
import { findEngineRoot } from '../backend/engineCompatibility';
import { hasEngineTreeMarker, readEngineVersionMarker } from '../backend/engineApiMetadata';
import { detectEngineVersionMarker } from '../backend/engineVersionDetect';
import { KBENGINE_DATABASE_SIMULATION_SCHEME, KBEngineDatabaseSimulationProvider } from '../databaseSimulator';
import { setPythonDataDictIndexEnabled, setPythonMroJumpEnabled } from '../languageProviders';
import { setSpaceDataIndexEnabled } from '../spaceDataIndex';
import { KBEngineDatabaseSchemaProvider } from '../databaseSchemaPresentation';
import { buildEngineApiCatalog } from '../backend/engineApiMetadata';
import { setupKodeCoreGate } from '../kodeCoreGateWiring';
import { setupKodeServiceStatusBar } from './kodeServiceStatus';
import { setupKodeMcpHost, toggleKodeMcpEnabled, KODE_MCP_TOGGLE_COMMAND } from '../kodeMcpHost';
import { probeKodeMcpHealth, realKodeMcpProbeDeps } from '../kodeMcpHealthProbe';
import { resolveAssetsRootForWorkspace } from '../scanRoots';
import { isManagedDirSourceDocument } from '../indexWatcherScope';
import { discoverNativeBinary, discoverNativeBinaryReport } from '../backend/nativeBinary';
import { KBE_SCHEME, appendEngineApiMetadata, buildKbeStubDocument, kbeStubProcessFromQuery } from '../kbeModuleIndex';
import { buildMathStubDocument, isMathStubPath } from '../mathModuleIndex';
import { setJumpLogEnabled } from '../navigationLog';
import { ensureConfigResolved } from '../serverConfigResolve';
import { registerStartupViewPlaceholders } from '../startupViewPlaceholders';
import { setupProtocolTooling } from '../protocolTooling';
import { setupProtocolSchemaSync } from '../protocolSchemaSync';
import { setupProtocolBaselineCompare } from '../protocolBaselineCompare';
import { setupProtocolPcapActions } from '../protocolPcapActions';
import { getLastDefMd5CheckOutcome, setupDefMd5Check } from '../defMd5Check';
import { defaultDefFingerprintDeps, setupDefFingerprintInspector } from '../defFingerprintInspector';
import { FingerprintStats } from '../backend/hotReloadFingerprintStats';
import {
  defaultDefFingerprintCodeLensDeps,
  setupDefFingerprintCodeLens
} from '../defFingerprintCodeLens';

// IDE-REV-037: output channel for annotation-source logs (lazily created when the first log arrives)
let annotationSourceChannel: vscode.OutputChannel | undefined;

export interface InfrastructureDeps {
  context: vscode.ExtensionContext;
  /** RUST-403 shared fingerprint stats: same ledger as the hot-reload config gate (omitted = assemble an internal instance) */
  fingerprintStats?: FingerprintStats;
}

/** Shared instances/selectors/predicates produced by L0 — later abstraction layers consume them via composition-root injection */
export interface InfrastructureShared {
  /** kode core dual-track gate: the hot-reload bypass rust delivery port (§11.3) goes through it onto the existing LSP stdio */
  kodeCoreGate: ReturnType<typeof setupKodeCoreGate>;
  databaseSchemaProvider: KBEngineDatabaseSchemaProvider;
  databaseSimulationProvider: KBEngineDatabaseSimulationProvider;
  defDocumentSelector: ReadonlyArray<vscode.DocumentFilter | string>;
  definitionNavigationSelector: ReadonlyArray<vscode.DocumentFilter | string>;
  pythonDocumentSelector: ReadonlyArray<vscode.DocumentFilter | string>;
  /** Engine API catalog assembled async; consumers read the live value at use sites (same as the pre-split closure read) */
  getEngineApiCatalog(): Awaited<ReturnType<typeof buildEngineApiCatalog>> | null;
  isDefDocument(document: vscode.TextDocument): boolean;
  isEntitiesXmlDocument(document: vscode.TextDocument): boolean;
  isTypesXmlDocument(document: vscode.TextDocument): boolean;
  isAliasXmlDocument(document: vscode.TextDocument): boolean;
  isPythonDocument(document: vscode.TextDocument): boolean;
  isProcessTopologyManifestDocument(document: vscode.TextDocument): boolean;
}

export function activateInfrastructure(
  deps: InfrastructureDeps
): InfrastructureShared & { disposables: vscode.Disposable[] } {
  const { context } = deps;
  const disposables: vscode.Disposable[] = [];
  // KODE-PERF views first (KB-GC-001): at the very front of activate (before any heavy work), register empty placeholder
  // providers for all sidebar views — the host finishes view wiring immediately and no longer reports "There is no data
  // provider registered"; real providers register later at their assembly spots, and duplicate same-id registration
  // = the later one takes over, switching the view to the real data source. If late assembly throws or hangs, views are still
  // registered (showing an empty list instead of an error panel), no longer stuck without a provider.
  disposables.push(
    registerStartupViewPlaceholders({
      registerTreeDataProvider: (viewId, provider) =>
        vscode.window.registerTreeDataProvider(viewId, provider)
    })
  );
  console.log('KBEngine Language Extension is now active!');
  const engineApiEnabled = vscode.workspace.getConfiguration('kbengine')
    .get<boolean>('python.apiMetadata', true);
  const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '';
  let engineApiCatalog: Awaited<ReturnType<typeof buildEngineApiCatalog>> | null = null;
  if (engineApiEnabled) {
    const catalogPromise = buildEngineApiCatalog(workspaceRoot).then(catalog => {
      engineApiCatalog = catalog;
      return catalog;
    }).catch(() => null);
    void catalogPromise;
  }
  // The read-only engine stub provider is registered once below. Registering the
  // same scheme twice causes duplicate content-provider work during navigation.
  // Jump-decision path log switch (off by default; toggle anytime via Settings search kbengine.jumpLog)
  setJumpLogEnabled(vscode.workspace.getConfiguration('kbengine').get<boolean>('jumpLog', false));
  // Annotation-source log switch (IDE-REV-037, off by default; Settings search kbengine.annotationLog
  // toggles anytime) — hover inference replies drop the source used (document bucket/disk snapshot) into the KBEngine
  // Annotations channel; the sink is wired here (the log module itself never imports vscode).
  setAnnotationSourceLogEnabled(vscode.workspace.getConfiguration('kbengine').get<boolean>('annotationLog', false));
  setAnnotationSourceLogSink(line => {
    annotationSourceChannel ??= vscode.window.createOutputChannel('KBEngine Annotations');
    annotationSourceChannel.appendLine(line);
  });
  // Layer-2 python-mro (mixin function navigation) switch (on by default; toggle anytime via Settings search kbengine.python.enableMroJump)
  setPythonMroJumpEnabled(vscode.workspace.getConfiguration('kbengine.python').get<boolean>('enableMroJump', true));
  // GLOBDATA-001: data-dictionary key index switch (on by default; kbengine.python.enableDataDictIndex)
  setPythonDataDictIndexEnabled(
    vscode.workspace.getConfiguration('kbengine.python').get<boolean>('enableDataDictIndex', true)
  );
  // KSEM-DATA-06: space-data key index switch (on by default; kbengine.python.enableSpaceDataIndex)
  setSpaceDataIndexEnabled(
    vscode.workspace.getConfiguration('kbengine.python').get<boolean>('enableSpaceDataIndex', true)
  );
  // kode2 PR-012: dual-track gate (kill-switch/shadow; kbengine.core.backend defaults to ts,
  // Rust only shadow-compares without serving; under default assembly user-visible behavior matches the pure-TS single track).
  // Hold the gate instance: the hot-reload bypass rust delivery port (§11.3) goes through its notifyFileChanged
  // onto the existing LSP stdio.
  const kodeCoreGate = setupKodeCoreGate(context);
  // 2026-11-10 user request "how to indicate whether lsp and mcp are enabled": two status-bar items, Kode core (the LSP
  // service track) and Kode MCP. The core reads gate state (mode/serverPath); MCP only
  // probes binary presence (the extension does not host MCP; see tooltip when unintegrated).
  // RUST-136 increment 5: the tooltip engine-version line's data source = the existing engineVersionDetect detection
  // chain (same criterion as databaseWiring's KB-VER-004 probe: profile/settings explicit root → walk up to
  // find the engine root → read version.h/kbeversion.h macros). The explicit root accepts the "engine repo kbe/ directory"
  // shape (normalized the same way as projectWizard); any failure silently falls back to null (the status bar shows
  // "not detected"), never fabricating a version value and never blocking activation.
  const probeStatusBarEngineVersion = (): string | null => {
    const folders = (vscode.workspace.workspaceFolders ?? []).map(folder => folder.uri.fsPath);
    if (!folders.length) return null;
    const explicitRoot =
      resolveActiveProfile(context.workspaceState)?.engineRoot?.trim() ||
      vscode.workspace.getConfiguration('kbengine').get<string>('engineRoot', '').trim() ||
      undefined;
    const readMarker = (root: string): string | null =>
      readEngineVersionMarker(root, probe => fs.readFileSync(probe, 'utf8'));
    const normalizeExplicit = (explicit: string): string | undefined => {
      if (hasEngineTreeMarker(explicit, probe => fs.existsSync(probe))) return explicit;
      if (
        path.basename(explicit) === 'kbe' &&
        hasEngineTreeMarker(path.dirname(explicit), probe => fs.existsSync(probe))
      ) {
        return path.dirname(explicit);
      }
      return undefined;
    };
    try {
      const probe = {
        findRoot: (root: string, explicit?: string): string | null => {
          const normalized = explicit ? normalizeExplicit(explicit) : undefined;
          return normalized ?? findEngineRoot(root);
        },
        readMarker
      };
      const detected =
        detectEngineVersionMarker(folders, explicitRoot, probe) ??
        (explicitRoot ? detectEngineVersionMarker(folders, undefined, probe) : null);
      return detected ? detected.version : null;
    } catch {
      return null;
    }
  };
  setupKodeServiceStatusBar(context, {
    getGateState: () => kodeCoreGate.state,
    probeMcpBinary: () => discoverNativeBinary(context.extensionUri.fsPath, 'kode-mcp'),
    // :2999 magic-number guard: a wrong-platform binary on disk is treated as missing; the status bar shows the reason instead of a fake "not built".
    probeMcpBinaryReason: () =>
      discoverNativeBinaryReport(context.extensionUri.fsPath, 'kode-mcp').rejectedReason,
    detectEngineVersion: probeStatusBarEngineVersion,
    // MCP liveness probe (2026-11-24 liveness-light batch): kode-mcp --probe self-sends and self-receives, a
    // millisecond-level handshake decides liveness; the assets root follows the MCP server definition resolution chain (first workspace), falling back to the current
    // directory without a workspace (handshake liveness is unrelated to the root).
    probeMcpLiveness: async () => {
      const binary = discoverNativeBinary(context.extensionUri.fsPath, 'kode-mcp');
      const folders = vscode.workspace.workspaceFolders?.map(f => f.uri.fsPath) ?? [];
      const root =
        folders.length > 0 ? resolveAssetsRootForWorkspace(folders[0]) || '.' : '.';
      return await probeKodeMcpHealth(realKodeMcpProbeDeps(), binary, root);
    }
  });
  // 2026-11-13 user request "built-in mcp, click to enable, on by default": built-in MCP server definition
  // registration (native MCP API feature-detect, VS Code ≥1.101; older hosts silently fall back) plus the
  // kbengine.mcp.toggle command (status-bar MCP item click toggles it; kbengine.mcp.enabled
  // defaults to true = appears in the native MCP server list once installed).
  context.subscriptions.push(
    vscode.commands.registerCommand(KODE_MCP_TOGGLE_COMMAND, () => toggleKodeMcpEnabled())
  );
  setupKodeMcpHost(context, {
    probeMcpBinary: () => discoverNativeBinary(context.extensionUri.fsPath, 'kode-mcp')
  });
  // PA-007 first increment: protocol toolchain detection command (Wireshark/TShark/plugin/CLI version
  // report); channels and command handles self-register into context.subscriptions, zero activation cost.
  setupProtocolTooling(context);
  // PA-007 second increment: protocol schema graph command + protocol file watching with auto rebuild
  // (schemaAutoBuild on by default; activation spawns no subprocess; channels and handles self-enter subscriptions).
  setupProtocolSchemaSync(context);
  // IDE-CHANGE-002: compare the client protocol baseline from the current
  // DEF (user-picked baseline Schema JSON, current side rebuilt fresh; CLI
  // diff-classified classified face, report lands in the protocol channel).
  setupProtocolBaselineCompare(context);
  // PA-007 third increment: one-click PCAP open (Wireshark GUI) + TShark run (CLI capture
  // analyze); dialog cancel does nothing; channels and command handles self-enter subscriptions.
  setupProtocolPcapActions(context);
  // AUDIT-003: engine def MD5 verification entry (workspace closure ↔ SDK stamp parity); zero activation
  // cost, channels built lazily, command handles self-enter subscriptions.
  setupDefMd5Check(context);
  // HR-HASH-007/008 wiring batch: def fingerprint Inspector command + the three-way
  // adjudication (ledger keeps records; channels merged under the "KBEngine Def analysis" name); handles self-enter subscriptions.
  // RUST-400 (HR-HASH-013) 1: the .def editor CodeLens and Inspector share the same
  // read-side deps (VFS byte reuse; no disk reread just for display). CodeLens loads lazily (computing only
  // currently visible .def documents, zero whole-project precompute); the root element line carries sha256 + semantic short hash,
  // clicking opens the Inspector. Registration disposes with context.
  // RUST-403: the incremental-stats ledger is injected via the composition root (same ledger as the hot-reload config gate); omitted = assemble
  // an internal instance (still recorded, just unreadable by the composition root).
  const fingerprintDeps = defaultDefFingerprintDeps(getLastDefMd5CheckOutcome);
  setupDefFingerprintInspector(context, { deps: fingerprintDeps, stats: deps.fingerprintStats });
  setupDefFingerprintCodeLens(context, defaultDefFingerprintCodeLensDeps(fingerprintDeps));
  // KODE-CFG-009: once the gate is wired, prefetch the core config resolution (`$/kode/config/resolve`),
  // so sync consumers (dbInterface/merged tree/alias switches) read the consumer cache without blocking the host.
  void ensureConfigResolved().catch(() => {});
  const databaseSchemaProvider = new KBEngineDatabaseSchemaProvider();
  disposables.push(
    vscode.workspace.registerTextDocumentContentProvider('kbengine-db-schema', databaseSchemaProvider),
    // AUD-056: the provider's own lifecycle disposes with context — the close subscription and onDidChange
    // emitters are released at deactivate, no cross-activation leaks
    databaseSchemaProvider
  );
  // Database mock (batch 122): row-mock virtual documents layered on schema snapshots; the scheme sits
  // alongside databaseSchema's kbengine-db-schema
  const databaseSimulationProvider = new KBEngineDatabaseSimulationProvider();
  disposables.push(
    vscode.workspace.registerTextDocumentContentProvider(
      KBENGINE_DATABASE_SIMULATION_SCHEME,
      databaseSimulationProvider
    )
  );
  // kbe/Math module symbol stub documents: one shared read-only provider for go-to-definition.
  disposables.push(
    vscode.workspace.registerTextDocumentContentProvider(KBE_SCHEME, {
      provideTextDocumentContent(uri: vscode.Uri): string {
        // Existing activation probes call this provider without a URI; preserve the KBEngine fallback.
        if (uri && isMathStubPath(uri.path)) {
          // Keep declaration lines stable for navigation; Math already documents its engine origin.
          return buildMathStubDocument().content;
        }
        const stub = buildKbeStubDocument(kbeStubProcessFromQuery(uri?.query));
        return engineApiCatalog
          ? appendEngineApiMetadata(stub.content, engineApiCatalog.metadata)
          : stub.content;
      }
    })
  );
  const defDocumentSelector: ReadonlyArray<vscode.DocumentFilter | string> = [
    { language: 'kbengine-def', scheme: 'file' },
    { scheme: 'file', pattern: '**/*.def' },
    { language: 'kbengine-def', scheme: 'untitled' }
  ];
  const kbengineXmlSelector: ReadonlyArray<vscode.DocumentFilter | string> = [
    { language: 'xml', scheme: 'file', pattern: '**/types.xml' },
    { language: 'xml', scheme: 'file', pattern: '**/entities.xml' }
  ];
  const definitionNavigationSelector: ReadonlyArray<vscode.DocumentFilter | string> = [
    ...defDocumentSelector,
    ...kbengineXmlSelector
  ];
  const pythonDocumentSelector: ReadonlyArray<vscode.DocumentFilter | string> = [
    { language: 'python', scheme: 'file' }
  ];

  const isDefDocument = (document: vscode.TextDocument): boolean =>
    !isManagedDirSourceDocument(document)
    && (document.languageId === 'kbengine-def' || document.fileName.toLowerCase().endsWith('.def'));
  // entities.xml manifest diagnostics (source-analysis design D3): shares the same
  // diagnostics collection and document event lifecycle as .def
  const isEntitiesXmlDocument = (document: vscode.TextDocument): boolean =>
    !isManagedDirSourceDocument(document) && document.fileName.endsWith('entities.xml');
  // types.xml structural diagnostics (RUST-177/KBE-007): alias load-order sensitivity/ARRAY/FIXED_DICT
  // structure surface; shares the diagnostics collection and document event lifecycle with .def/entities.xml
  const isTypesXmlDocument = (document: vscode.TextDocument): boolean =>
    !isManagedDirSourceDocument(document) && document.fileName.endsWith('types.xml');
  // alias.xml structural diagnostics (KODE-SYN-003): same check core and same scheduling arm as types.xml
  // (a scheduleTypesDiagnostics branch), with load context preloading types.xml registered names
  const isAliasXmlDocument = (document: vscode.TextDocument): boolean =>
    !isManagedDirSourceDocument(document) && document.fileName.endsWith('alias.xml');
  // Python-side diagnostics (receiver may be None + segment mismatch, user order 2026-10-27): shares
  // the diagnostics collection and document event lifecycle with .def/entities.xml. Generated source
  // under the managed directory is not business code and must never publish runtime diagnostics.
  const isPythonDocument = (document: vscode.TextDocument): boolean =>
    !isManagedDirSourceDocument(document) && document.languageId === 'python';
  // C-17: process topology manifest file (workspace root process_topology.xml). Manifest changes trigger
  // a full re-layout (topology is a global input; a single file change affects every entity assignment).
  const isProcessTopologyManifestDocument = (document: vscode.TextDocument): boolean =>
    !isManagedDirSourceDocument(document) && document.fileName.endsWith('process_topology.xml');

  return {
    disposables,
    kodeCoreGate,
    databaseSchemaProvider,
    databaseSimulationProvider,
    defDocumentSelector,
    definitionNavigationSelector,
    pythonDocumentSelector,
    getEngineApiCatalog: () => engineApiCatalog,
    isDefDocument,
    isEntitiesXmlDocument,
    isTypesXmlDocument,
    isAliasXmlDocument,
    isPythonDocument,
    isProcessTopologyManifestDocument
  };
}
