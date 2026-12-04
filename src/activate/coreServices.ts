// SRC-001 L1 abstraction layer (KODE-ARCH pure move, zero behavior change): the composition root's shared core services activator.
// Responsibilities (analysis doc docs/design/src-001-extension-abstraction-layers.md L1):
// indexScheduler (unified index scheduling: interactive/background lanes, background tasks throttled by interactivity),
// entityMappingManager (entity mapping: watcher/first scan/Python method index, deferredStartup
// workspace gated), dataDictIndex (the data-dict key index singleton: globalData/baseAppData/
// cellAppData key write/read cross-links, built lazily).
// Form: deps explicitly injected; shared instances return together with their destroy handles, and destroy ownership stays registered
// uniformly by the composition root; assembly order is kept by the composition root's call sites — this layer assembles before the diagnostics dispatch block and the language providers
// (dataDictIndex's constraint "hover construction needs injection" is guaranteed by call order).
// Split note: dataDictIndex's original assembly spot sat before hover assembly (before the hover/definition/inlay/
// references injection points); its construction is lazy with zero side effects, so moving it earlier into this activator changes no visible
// behavior; indexScheduler/entityMappingManager keep their original assembly spots.
import * as vscode from 'vscode';
import { EntityMappingManager } from '../entityMapping';
import { GlobalDataDictIndex } from '../globalDataIndex';
import { IndexScheduler, IndexTaskPriority } from '../backend/indexScheduler';
import { setTypeStorageUsageBackgroundDispatcher } from '../databaseSchema';

export interface CoreServicesDeps {
  context: vscode.ExtensionContext;
}

/** The shared instances L1 produces — later abstraction layers consume them injected via the composition root */
export interface CoreServicesShared {
  indexScheduler: IndexScheduler;
  entityMappingManager: EntityMappingManager;
  dataDictIndex: GlobalDataDictIndex;
}

export function activateCoreServices(
  deps: CoreServicesDeps
): CoreServicesShared & { disposables: vscode.Disposable[] } {
  const { context } = deps;
  const disposables: vscode.Disposable[] = [];
  // Initialize the entity mapping manager (user order 2026-10-21, builtin property roster: the completion
  // def-attribution fallback also goes through the manager, so it moves ahead of completion registration)
  // PR3/PR5: the unified index scheduler is instantiated once and shared — EntityMappingManager's first scan and
  // PythonClassIndex's file discovery/chunked parsing all enqueue through it; background tasks are throttled by interactivity.
  const indexScheduler = new IndexScheduler();
  disposables.push({ dispose: () => indexScheduler.dispose() });
  // SCH-009 cold path off the interaction thread: the types.xml usage index's cold build (a whole-repo read) is dispatched to
  // the unified scheduler's non-interactive queue — the interaction thread's cold read returns an empty table and registers a background build;
  // CodeLens invalidates and recomputes via the onTypeStorageUsageIndexPublished callback, no longer
  // doing a synchronous whole-repo scan on first hit.
  setTypeStorageUsageBackgroundDispatcher(run =>
    indexScheduler.enqueue({
      kind: 'non-interactive',
      priority: IndexTaskPriority.NonInteractive,
      run
    }).wait
  );
  // Book PR-002 workspace gating: deferredStartup=true -> construction has zero side effects (no watcher,
  // no full first scan enqueued). Whether to start is decided by shouldStartKbEngineIndexing()'s feature probe:
  // any one of .def/entities.xml/types.xml/alias.xml/kbengine*.xml present means start (same behavior as before gating,
  // per-line identical); a pure Python workspace with none of those gets zero background scans and zero watchers, and the query entries'
  // ensureStartup() idempotent fallback keeps the result criteria unchanged (fail-open: a probe exception counts as pass).
  const entityMappingManager = new EntityMappingManager(context, indexScheduler, {
    deferStartup: true
  });

  // GLOBDATA-001/002: the data-dict key index singleton (globalData/baseAppData/cellAppData
  // key write/read points cross-linked). Built lazily (first query ensureStarted), released with the extension lifecycle's
  // subscriptions; definition/references/inlay/hover share the one instance and its in-memory inverted index. Placed
  // before hover assembly (hover construction needs the injection).
  const dataDictIndex = new GlobalDataDictIndex();
  disposables.push({ dispose: () => dataDictIndex.dispose() });
  return {
    disposables,
    indexScheduler,
    entityMappingManager,
    dataDictIndex
  };
}
