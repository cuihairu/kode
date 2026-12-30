import { diagnosticDocument, onFirstDisplay } from '../diagnosticVisibility';
import { ConfigPublication, publishConfigSources } from '../backend/configSourceSnapshots';
import { resolveAssetsRootForWorkspace } from '../scanRoots';
import { clearProjection } from '../backend/configProjectionHost';
import { background } from '../backend/hostResponsiveness';
// SRC-001 L3 abstraction layer (KODE-ARCH pure move, zero behavior change): the composition root's diagnostic scheduling activator.
// Responsibilities (analysis doc docs/design/src-001-extension-abstraction-layers.md L3):
// main diagnostic collection (.def structure / entities.xml shared) + PR1 timing helper + unified
// DiagnosticScheduler assembly, configuration-contract diagnostic block (its own collection + watcher),
// 7 independent scheduler pipelines (def method consistency / user_type contract / property direction / read-only write /
// role misuse / post-destroy access / process topology) + the process-topology scheduler test accessor.
// Shape: deps are injected explicitly (entityMappingManager / pythonClassIndex / predicate faces); the scheduler
// handles and the collection are returned together; the document event face (didChange/open/close) stays in the composition root,
// scheduling through the returned handles; the flush timer is written by the didChange event face (pythonIndex merge
// three same-style pieces), lives in composition-root scope; the flush closure references the 8 schedulers through the returned handles.
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  ensureAnchorScanRoot, findFilesForKbengineSurfaces, getKbengineScanScope, resetScanRootCache
} from '../scanRoots';
import { normalizeFileIdentity } from '../backend/pathIdentity';
import { confineAbsolutePath, isSafeRelativePath } from '../backend/pathConfine';
import { readConfigScanSourceText } from '../backend/configDataScanSource';
import { ConfigSourceDiscovery, ConfigSourceWatchScope, shouldDiscoverConfigSources, type ConfigSourceFile } from '../backend/configSourceDiscovery';
import { BaseInputReadinessStore } from '../backend/baseInputReadiness';
import { CONFIG_CONTRACT_DIAGNOSTICS_ENABLED_DEFAULT, computeConfigContractFindings } from '../backend/configContractDiagnostics';
import {
  ConfigDataIndex,
  CONFIG_DATA_SETTINGS_DEFAULT,
  type ConfigDataFinding,
  type ConfigDataSettings,
  type ConfigSchemaEntry,
  type ConfigSourceInput
} from '../configDataMutation';
import { ConfigSchemaHoverProvider } from '../configSchemaHover';
import { exportConfigGetChainStubs, readConfigGetChainSchemas } from '../exportConfigGetChainStubs';
import { parseConfigGetChainDeclarations } from '../backend/configGetChainStubs';
import { exportConfigTypedDictStubs } from '../exportConfigTypedDictStubs';
import { RECEIVER_NONE_DIAGNOSTICS_ENABLED_DEFAULT, receiverNoneDiagnosticItemsAsync, type ReceiverDiagnosticItem } from '../backend/receiverNoneDiagnostics';
import { buildReceiverNoneItemsWithRust } from '../backend/receiverNoneRust';
import { buildAttributeNoneItemsWithRust } from '../backend/attributeNoneRust';
import { ATTRIBUTE_NONE_DIAGNOSTICS_ENABLED_DEFAULT, attributeNoneDiagnosticItems, ATTRIBUTE_NONE_DIAGNOSTIC_CODE } from '../backend/selfAttributeNoneDiagnostics';
import { SPACE_NAV_DIAGNOSTICS_ENABLED_DEFAULT, SPACE_NAV_DIAGNOSTIC_CODE, computeSpaceNavFindings } from '../backend/spaceNavDiagnostics';
import { buildSpaceNavItemsWithRust } from '../backend/spaceNavRust';
import { RPC_ARG_COUNT_DIAGNOSTICS_ENABLED_DEFAULT, RPC_ARG_COUNT_DIAGNOSTIC_CODE, computeRpcArgCountFindingsAsync } from '../backend/rpcArgCountDiagnostics';
import { RPC_ARG_TYPE_DIAGNOSTICS_ENABLED_DEFAULT, RPC_ARG_TYPE_DIAGNOSTIC_CODE, computeRpcArgTypeCompatFindings } from '../backend/rpcArgTypeCompat';
import { RPC_RETURN_VALUE_DIAGNOSTICS_ENABLED_DEFAULT, RPC_RETURN_VALUE_DIAGNOSTIC_CODE, computeRpcReturnValueFindings } from '../backend/rpcReturnValueDiagnostics';
import { flowVersionKeyForDocument } from '../flowVersionKey';
import { queryPyreflyTypeFact } from '../generatedStubLookup';
import {
  DEF_METHOD_MISSING_DIAGNOSTIC_CODE,
  KBENGINE_DEF_METHOD_CONSISTENCY_REVALIDATE_COMMAND,
  PYTHON_METHOD_NOT_IN_DEF_DIAGNOSTIC_CODE,
  collectDefMethodMissingItems,
  collectPythonMethodNotInDefItems,
} from '../backend/defMethodConsistency';
import { USER_TYPE_CONTRACT_MISSING_DIAGNOSTIC_CODE, collectUserTypeContractMissingByImplFile } from '../backend/userTypeContract';
import { collectUserTypeContractMissingByImplFileFromRust } from '../backend/userTypeContractRust';
import { collectUserTypeContractStatuses } from '../backend/userTypeContractSource';
import {
  PROPERTY_DIRECTION_DIAGNOSTICS_ENABLED_DEFAULT,
  propertyDirectionDiagnosticItemsAsync,
  type PropertyDirectionDiagnosticItem,
  type PropertyDirectionHit,
} from '../backend/propertyDirectionDiagnostics';
import { propertyScanForDocument } from '../backend/propertyDirectionRust';
import { READONLY_WRITE_DIAGNOSTICS_ENABLED_DEFAULT, readOnlyWriteDiagnosticItemsAsync, type ReadOnlyWriteDiagnosticItem } from '../backend/readOnlyWriteDiagnostics';
import { buildReadOnlyWriteItemsWithRust } from '../backend/readOnlyWriteRust';
import { ROLE_MISUSE_DIAGNOSTICS_ENABLED_DEFAULT, roleMisuseDiagnosticItemsAsync, type RoleMisuseDiagnosticItem } from '../backend/roleMisuseDiagnostics';
import { POST_DESTROY_DIAGNOSTICS_ENABLED_DEFAULT, postDestroyDiagnosticItemsAsync, type PostDestroyDiagnosticItem } from '../backend/postDestroyDiagnostics';
import {
  ENTITY_SCRIPT_BASE_CLASS_DIAGNOSTICS_ENABLED_DEFAULT,
  entityScriptBaseClassFindingsToItems,
  findEntityScriptBaseClassFindings,
  type EntityScriptBaseClassDiagnosticItem
} from '../backend/entityScriptBaseClassDiagnostics';
import {
  PROXY_SESSION_DIAGNOSTICS_ENABLED_DEFAULT,
  findProxySessionFindings,
  proxySessionFindingsToItems,
  type ProxySessionDiagnosticItem
} from '../backend/proxySessionSemanticsDiagnostics';
import { buildPostDestroyItemsWithRust } from '../backend/postDestroyRust';
import { CELL_DATA_WRITE_DIAGNOSTICS_ENABLED_DEFAULT, analyzeCellDataFieldWrites, cellDataWriteFindingToItem, type CellDataWriteDiagnosticItem } from '../backend/cellDataWriteCheck';
import { SPACE_DATA_PROTECTED_KEY_DIAGNOSTICS_ENABLED_DEFAULT, analyzeSpaceDataProtectedKeys, type SpaceDataProtectedKeyDiagnosticItem } from '../backend/spaceDataProtectedKeyCheck';
import { getKbeAliases } from '../kbeModuleIndex';
import {
  FIXED_DICT_CONSTRUCT_DIAGNOSTICS_ENABLED_DEFAULT,
  analyzeFixedDictConstructWrites,
  fixedDictConstructFindingToItem,
  type FixedDictConstructDiagnosticItem
} from '../backend/fixedDictConstructCheck';
import {
  computeGetDictFromObjReturnFindings,
  fixedDictReturnFindingToItem
} from '../backend/getDictFromObjReturnCheck';
import {
  computeCreateObjFromDictInputKeyFindings,
  createObjFromDictInputFindingToItem,
  implBindingsForDocument,
  resolveCreateObjFromDictInputBindings,
  resolveImplMethodInputs
} from '../backend/createObjFromDictInput';
import {
  computeConvertedObjMemberFindings,
  convertedObjMemberFindingToItem
} from '../backend/convertedObjMembers';
import {
  computeRoundTripFieldFindings,
  roundTripFieldFindingToItem
} from '../backend/roundTripFields';
import {
  computeSameTypeFindings,
  sameTypeFindingToItem
} from '../backend/isSameTypeContract';
import {
  SCALAR_ASSIGN_DIAGNOSTICS_ENABLED_DEFAULT,
  analyzeScalarAssignWrites,
  scalarAssignFindingToItem,
  type ScalarAssignDiagnosticItem
} from '../backend/scalarAssignCheck';
import { cellScriptRoleAndEntity, collectCellDataDefUniverseWithCategory, fetchCellDataKeys, resolveCellDataDeclAnchor, type CellDataRelatedLocation } from '../backend/cellDataCompletion';
import {
  cellDataKeyWorldOpen,
  trackCellDataKeys
} from '../backend/cellDataKeyTracking';
import {
  CELL_DATA_WRONG_KEY_DIAGNOSTICS_ENABLED_DEFAULT,
  cellDataWrongKeyFindingToItem,
  cellDataWrongKeyFindings,
  type CellDataWrongKeyDiagnosticItem
} from '../backend/cellDataWrongKey';
import {
  CELL_DATA_CALLBACK_DIAGNOSTICS_ENABLED_DEFAULT,
  cellDataCallbackFindingToItem,
  cellDataCallbackFindings,
  type CellDataCallbackDiagnosticItem
} from '../backend/cellDataCallbackCheck';
import { startLanguageServiceOperation } from '../languageServiceMetrics';
import { EntityMappingManager, pythonScriptDomain } from '../entityMapping';
import { PythonClassIndex } from '../backend/pythonClassIndex';
import { getKodeCoreShadowGate } from '../backend/kodeCoreShadowFaces';
import { getWorkspaceRootForDocument, findDefinitionFileByCategory, findDefinitionTextByCategory, getEntityCustomTypesSnapshot } from '../definitionWorkspace';
import { getDefinitionWorkspaceLayout, listDefinitionFiles } from '../definitionWorkspace';
import { hasKbEngineProjectEvidence } from '../backend/kbEngineProjectEvidence';
import { readSharedFileSnapshot, readSharedFileSnapshotAsync } from '../sharedFileSnapshot';
import { isPythonMroJumpEnabled, serveRustPythonDiagnosticsFace, validateAliasXmlDocument, validateDocument, validateEntitiesXmlDocument, validateTypesXmlDocument, wireDiagnosticsPush } from '../languageProviders';
import { DiagnosticScheduler, getDiagnosticScheduler } from '../backend/diagnosticScheduler';
import { validateProcessTopologyInRust } from '../backend/processTopologyRust';
import { mapFindingsToDiagnostics, type ProcessTopologyDiagnosticSpec } from '../backend/processTopologyDiagnostics';
import {
  STARTUP_SCRIPT_DIAGNOSTIC_CODE,
  STARTUP_SCRIPT_DIAGNOSTICS_ENABLED_DEFAULT,
  computeStartupScriptFindings,
  type StartupScriptFinding,
} from '../kbengineStartupScript';

/** Document-level diagnostic scheduling signature (didChange/open event faces call through the returned handles) */
type ScheduleDiagnostics = (document: vscode.TextDocument, channel: 'immediate' | 'queued') => void;

// KODE-AUD-001: the process-topology diagnostic scheduler is a local instance inside activate (same pattern as the other four);
// tests use this accessor to assert the "edit event → requestQueued → same-beat flushQueued" wiring
// (previously a missing flushQueued left queued tasks stranded, never published). activate overwrites it on every assembly,
// the test side sets null to release (same idiom as setHoverInFlightGateForTests).
let processTopologySchedulerForTests: DiagnosticScheduler | null = null;
export function setProcessTopologySchedulerForTests(
  scheduler: DiagnosticScheduler | null
): void {
  processTopologySchedulerForTests = scheduler;
}
export function getProcessTopologySchedulerForTests(): DiagnosticScheduler | null {
  return processTopologySchedulerForTests;
}

/**
 * Anchor path for a config-contract finding. `finding.file` is a display name produced by the pure
 * logic layer, so a `..`/absolute/drive-qualified value must never be joined onto the workspace
 * folder (audit 2026-12-27, out-of-bounds read): returns null instead, and the caller skips that finding.
 *
 * Returns the RELATIVE path, not an absolute one — the caller builds the URI with
 * `vscode.Uri.joinPath`, and that exact construction is what existing tests match on (rebuilding it
 * from a re-resolved absolute path changes the separator and therefore the URI identity).
 */
export function configContractDiagnosticRelPath(findingFile: string): string | null {
  const relPath = findingFile === 'debug.json'
    ? '.kbengine/debug.json'
    : findingFile === 'settings.json'
      ? '.vscode/settings.json'
      : findingFile;
  return isSafeRelativePath(relPath) ? relPath : null;
}

export interface DiagnosticsDeps {
  context: vscode.ExtensionContext;
  entityMappingManager: EntityMappingManager;
  pythonClassIndex: PythonClassIndex;
  isDefDocument(document: vscode.TextDocument): boolean;
  isPythonDocument(document: vscode.TextDocument): boolean;
  isTypesXmlDocument(document: vscode.TextDocument): boolean;
  isAliasXmlDocument(document: vscode.TextDocument): boolean;
}

/** Scheduler handles/collections produced by L3 — document event faces are consumed via composition-root injection */
export interface DiagnosticsShared {
  diagnostics: vscode.DiagnosticCollection;
  diagnosticScheduler: DiagnosticScheduler;
  scheduleDefDiagnostics: ScheduleDiagnostics;
  scheduleEntitiesDiagnostics: ScheduleDiagnostics;
  scheduleTypesDiagnostics: ScheduleDiagnostics;
  scheduleAliasDiagnostics: ScheduleDiagnostics;
  scheduleReceiverNoneDiagnostics: ScheduleDiagnostics;
  scheduleStartupScriptDiagnostics: ScheduleDiagnostics;
  scheduleDefMethodConsistencyDiagnostics: ScheduleDiagnostics;
  scheduleUserTypeContractDiagnostics: ScheduleDiagnostics;
  rescheduleUserTypeContractForRegistryChange(): void;
  schedulePropertyDirectionDiagnostics: ScheduleDiagnostics;
  scheduleReadOnlyWriteDiagnostics: ScheduleDiagnostics;
  scheduleRoleMisuseDiagnostics: ScheduleDiagnostics;
  schedulePostDestroyDiagnostics: ScheduleDiagnostics;
  scheduleEntityScriptBaseClassDiagnostics: ScheduleDiagnostics;
  scheduleProxySessionDiagnostics: ScheduleDiagnostics;
  scheduleCellDataWriteDiagnostics: ScheduleDiagnostics;
  scheduleRpcReturnValueDiagnostics: ScheduleDiagnostics;
  scheduleSpaceDataProtectedKeyDiagnostics: ScheduleDiagnostics;
  scheduleFixedDictConstructDiagnostics: ScheduleDiagnostics;
  rescheduleFixedDictConstructForRegistryChange: () => void;
  scheduleProcessTopologyDiagnostics: ScheduleDiagnostics;
  defMethodConsistencyDiagnostics: vscode.DiagnosticCollection;
  defMethodConsistencyScheduler: DiagnosticScheduler;
  userTypeContractDiagnostics: vscode.DiagnosticCollection;
  userTypeContractScheduler: DiagnosticScheduler;
  propertyDirectionDiagnostics: vscode.DiagnosticCollection;
  propertyDirectionScheduler: DiagnosticScheduler;
  readOnlyWriteDiagnostics: vscode.DiagnosticCollection;
  readOnlyWriteScheduler: DiagnosticScheduler;
  roleMisuseDiagnostics: vscode.DiagnosticCollection;
  roleMisuseScheduler: DiagnosticScheduler;
  postDestroyDiagnostics: vscode.DiagnosticCollection;
  postDestroyScheduler: DiagnosticScheduler;
  entityScriptBaseClassDiagnostics: vscode.DiagnosticCollection;
  entityScriptBaseClassScheduler: DiagnosticScheduler;
  proxySessionDiagnostics: vscode.DiagnosticCollection;
  proxySessionScheduler: DiagnosticScheduler;
  cellDataWriteDiagnostics: vscode.DiagnosticCollection;
  cellDataWriteScheduler: DiagnosticScheduler;
  spaceDataProtectedKeyDiagnostics: vscode.DiagnosticCollection;
  spaceDataProtectedKeyScheduler: DiagnosticScheduler;
  fixedDictConstructDiagnostics: vscode.DiagnosticCollection;
  fixedDictConstructScheduler: DiagnosticScheduler;
  scheduleScalarAssignDiagnostics: ScheduleDiagnostics;
  rescheduleScalarAssignForRegistryChange: () => void;
  rescheduleDefForTypesRegistryChange: () => void;
  scalarAssignDiagnostics: vscode.DiagnosticCollection;
  scalarAssignScheduler: DiagnosticScheduler;
  scheduleCellDataWrongKeyDiagnostics: ScheduleDiagnostics;
  cellDataWrongKeyDiagnostics: vscode.DiagnosticCollection;
  cellDataWrongKeyScheduler: DiagnosticScheduler;
  scheduleCellDataCallbackDiagnostics: ScheduleDiagnostics;
  cellDataCallbackDiagnostics: vscode.DiagnosticCollection;
  cellDataCallbackScheduler: DiagnosticScheduler;
  retriggerCellDataDiagnosticsForDefChange: (defDocument: vscode.TextDocument) => void;
  processTopologyDiagnostics: vscode.DiagnosticCollection;
  processTopologyScheduler: DiagnosticScheduler;
  prepareConfigTypeStubs: (root?: string) => Promise<void>;
}

export function activateDiagnostics(deps: DiagnosticsDeps): DiagnosticsShared {
  const { context, entityMappingManager, pythonClassIndex, isDefDocument, isPythonDocument, isTypesXmlDocument, isAliasXmlDocument } = deps;
  let prepareConfigTypeStubs: (root?: string) => Promise<void> = async () => undefined;
  // PR1 instrumentation: diagnostics = the synchronous time of validateDocument/validateEntitiesXmlDocument
  // (kept synchronous, publishing order unchanged).
  const validateDocumentTimed = (document: vscode.TextDocument, collection: vscode.DiagnosticCollection): void => {
    const operation = startLanguageServiceOperation('diagnostics', {
      fileKind: 'def',
      documentVersion: document.version
    });
    try {
      validateDocument(document, collection);
      operation.end('ok');
    } catch (error) {
      operation.end('error');
      throw error;
    }
  };
  const validateEntitiesXmlDocumentTimed = (document: vscode.TextDocument, collection: vscode.DiagnosticCollection): void => {
    const operation = startLanguageServiceOperation('diagnostics', {
      fileKind: 'entities',
      documentVersion: document.version
    });
    try {
      validateEntitiesXmlDocument(document, collection);
      operation.end('ok');
    } catch (error) {
      operation.end('error');
      throw error;
    }
  };
  // RUST-177: types.xml structure diagnostic instrumentation (same timing face as def/entities)
  const validateTypesXmlDocumentTimed = (document: vscode.TextDocument, collection: vscode.DiagnosticCollection): void => {
    const operation = startLanguageServiceOperation('diagnostics', {
      fileKind: 'types',
      documentVersion: document.version
    });
    try {
      validateTypesXmlDocument(document, collection);
      operation.end('ok');
    } catch (error) {
      operation.end('error');
      throw error;
    }
  };
  // KODE-SYN-003: alias.xml structure diagnostic instrumentation (same timing face as types; fileKind independently distinguishable)
  const validateAliasXmlDocumentTimed = (document: vscode.TextDocument, collection: vscode.DiagnosticCollection): void => {
    const operation = startLanguageServiceOperation('diagnostics', {
      fileKind: 'alias',
      documentVersion: document.version
    });
    try {
      validateAliasXmlDocument(document, collection);
      operation.end('ok');
    } catch (error) {
      operation.end('error');
      throw error;
    }
  };

  // PR6 A6-1/A6-2: diagnostic tasks uniformly go through DiagnosticScheduler — the version token guard publishes only
  // results matching the current version; consecutive edits coalesce stale tasks through the queue channel; same-version + same diagnostic input generation
  // already-published requests are never recomputed (skippedCurrentVersion, assertable metric).
  const diagnosticScheduler = getDiagnosticScheduler();

  const scheduleDefDiagnostics = (
    document: vscode.TextDocument,
    channel: 'immediate' | 'queued'
  ): void => {
    const options = {
      layer: 'local' as const,
      compute: () => {
        const list: vscode.Diagnostic[] = [];
        // Reuses the existing timing face: the computation body still runs validateDocumentTimed (which includes PR1 instrumentation)
        validateDocumentTimed(document, diagnostics);
        // validateDocument writes the collection synchronously; here the publish face backfills the scheduler statistics
        return list;
      },
      publish: () => {
        /* validateDocument writes the collection directly, no separate publish face */
      }
    };
    if (channel === 'queued') {
      diagnosticScheduler.requestQueued(document, options);
    } else {
      diagnosticScheduler.request(document, options);
    }
  };
  const scheduleEntitiesDiagnostics = (
    document: vscode.TextDocument,
    channel: 'immediate' | 'queued'
  ): void => {
    const options = {
      layer: 'local' as const,
      compute: () => {
        const list: vscode.Diagnostic[] = [];
        validateEntitiesXmlDocumentTimed(document, diagnostics);
        return list;
      },
      publish: () => {
        /* validateEntitiesXmlDocument writes the collection directly, no separate publish face */
      }
    };
    if (channel === 'queued') {
      diagnosticScheduler.requestQueued(document, options);
    } else {
      diagnosticScheduler.request(document, options);
    }
  };
  // RUST-177: types.xml structure integrity diagnostic (same def/entities shared scheduler single queue slot)
  const scheduleTypesDiagnostics = (
    document: vscode.TextDocument,
    channel: 'immediate' | 'queued'
  ): void => {
    if (!isTypesXmlDocument(document)) {
      return;
    }
    const options = {
      layer: 'local' as const,
      compute: () => {
        const list: vscode.Diagnostic[] = [];
        validateTypesXmlDocumentTimed(document, diagnostics);
        return list;
      },
      publish: () => {
        /* validateTypesXmlDocument writes the collection directly, no separate publish face */
      }
    };
    if (channel === 'queued') {
      diagnosticScheduler.requestQueued(document, options);
    } else {
      diagnosticScheduler.request(document, options);
    }
  };

  // KODE-SYN-003: alias.xml structure integrity diagnostic — same check core (computeTypesXmlStructureFindings
  // with the types.xml preload registry face), same scheduler single queue slot, sharing the diagnostic collection and event lifecycle
  const scheduleAliasDiagnostics = (
    document: vscode.TextDocument,
    channel: 'immediate' | 'queued'
  ): void => {
    if (!isAliasXmlDocument(document)) {
      return;
    }
    const options = {
      layer: 'local' as const,
      compute: () => {
        const list: vscode.Diagnostic[] = [];
        validateAliasXmlDocumentTimed(document, diagnostics);
        return list;
      },
      publish: () => {
        /* validateAliasXmlDocument writes the collection directly, no separate publish face */
      }
    };
    if (channel === 'queued') {
      diagnosticScheduler.requestQueued(document, options);
    } else {
      diagnosticScheduler.request(document, options);
    }
  };

  // Python-side diagnostics (receiver possibly None + .def section mismatch, user directive 2026-10-27 task 1):
  // compute is synchronous (guard analysis runs through in-tree pythonParser; the mapping goes through getMappingForPythonFile
  // pure in-memory snapshot), severity=Warning, kbengine.receiverNoneDiagnostics switch default on,
  // sharing the diagnostic collection and document event lifecycle with .def/entities.xml.
  const scheduleReceiverNoneDiagnostics = (
    document: vscode.TextDocument,
    channel: 'immediate' | 'queued'
  ): void => {
    // IDE-DIA-005: large-file receiver diagnostics run on the async sliced face (yielding the host between slices), computation
    // aborts and returns null when the version advances (stale-version replies are dropped), and the scheduler re-checks the version
    // before publishing; the version token is frozen at acceptance time, shouldContinue shares its source
    const capturedVersion = document.version;
    const options = {
      layer: 'local' as const,
      computeAsync: async (): Promise<readonly ReceiverDiagnosticItem[] | null> => {
        const config = vscode.workspace.getConfiguration('kbengine');
        const receiverEnabled = config
          .get<boolean>('receiverNoneDiagnostics', RECEIVER_NONE_DIAGNOSTICS_ENABLED_DEFAULT);
        // LANG-NAR-1: self-managed attribute possibly-None diagnostic (default on; reported only with None evidence)
        const attrEnabled = config
          .get<boolean>('attributeNoneDiagnostics', ATTRIBUTE_NONE_DIAGNOSTICS_ENABLED_DEFAULT);
        const shouldContinue = () =>
          capturedVersion === undefined || document.version === capturedVersion;
        // IDE-DIA-003/IDE-REV-009: same version-key resolution consumed as the class index (lazy provider
        // — resolution is only taken after a receiver use point actually passes the gate; DIA-001 with zero use points resolves nothing,
        // semantics preserved); async shared face asyncDocumentParse — direct take on cache hit, miss goes through
        // updateFileResponsive (≥256KiB enters the worker, the host does not parse the whole file synchronously),
        // returning null (worker disabled / backlog cap / version generation displaced by a concurrent edit) aborts the diagnostic this
        // round without publishing, retried on the next event; when layer 2 is off the index does not participate in jumps and the index is not fed,
        // the diagnostic parses itself (the receiverNoneDiagnostics async face likewise workers offloads, policy unchanged)
        const preparsed = isPythonMroJumpEnabled() && isPythonDocument(document)
          ? () => pythonClassIndex.asyncDocumentParse(document)
          : undefined;
        // IDE-LINT-008: entity/root mapping snapshot (receiver section mismatch and RPC argument counts share
        // the same one; taken only for Python documents and only when actually needed, avoiding needless snapshots)
        const entityMapping = isPythonDocument(document)
          ? entityMappingManager.getMappingForPythonFile(document.uri.fsPath)
          : undefined;
        const receiverItems = receiverEnabled
          // AUDIT-005 B2 batch 3: Rust-first (`$/kode/lint/analyzeReceiverNone`,
          // parse face and mapping projection supplied by TS, guard analysis in Rust); unavailable / parse aborted /
          // failed / malformed falls back to the TS async fallback as a whole, never partially adopted.
          ? (await buildReceiverNoneItemsWithRust(document.getText(), document.uri.fsPath, entityMapping, preparsed)
              ?? await receiverNoneDiagnosticItemsAsync(
                  document.getText(),
                  document.uri.fsPath,
                  entityMapping,
                  receiverEnabled,
                  preparsed,
                  { shouldContinue }
                ))
          : [];
        if (receiverItems === null) {
          return null; // async abort (worker disabled / version advanced), the whole round is not published
        }
        const attrItems = attrEnabled && isPythonDocument(document)
          // KODE-PERF-001: document version key — diagnostics/inlay of the same version share one flow parse?
          // keyed by instance-identity version (reopening across instances does not collide; flowVersionKey.ts)?
          // AUDIT-005 B2 batch 6: Rust-first (`$/kode/lint/analyzeAttributeNone`,
          // pre-masked text lexical scan in Rust; flow-sensitive None evidence/message rendering stay in TS); unavailable /
          // failed / malformed falls back to TS as a whole, partial adoption forbidden.
          ? ((await buildAttributeNoneItemsWithRust(
              document.getText(),
              flowVersionKeyForDocument(document)
            )
            ?? attributeNoneDiagnosticItems(
              document.getText(),
              undefined,
              flowVersionKeyForDocument(document)
            )).map(finding => ({
              range: {
                start: { line: finding.line, character: finding.character },
                end: { line: finding.line, character: finding.character + finding.member.length }
              },
              message: finding.message,
              severity: 'Warning' as const,
              source: 'kbengine' as const,
              code: ATTRIBUTE_NONE_DIAGNOSTIC_CODE
            })))
          : [];
        // SP-4: space/navigation semantic diagnostic (_mapping reserved keys/navigate without canNavigate/
        // params string-level keys) — pure text line-level scan, published on the same channel as receiver/attr.
        // AUDIT-005 B2 batch 3: Rust-first (`$/kode/lint/analyzeSpaceNav`), unavailable /
        // failed / malformed falls back to the TS synchronous fallback as a whole (computeSpaceNavFindings), no partial adoption.
        const spaceNavEnabled = config
          .get<boolean>('spaceNavDiagnostics', SPACE_NAV_DIAGNOSTICS_ENABLED_DEFAULT);
        const spaceNavFindings = spaceNavEnabled && isPythonDocument(document)
          ? (await buildSpaceNavItemsWithRust(document.getText())
              ?? computeSpaceNavFindings(document.getText()))
          : [];
        const spaceNavItems = spaceNavFindings.map(finding => ({
            range: {
              start: { line: finding.line, character: finding.start },
              end: { line: finding.line, character: finding.end }
            },
            message: finding.message,
            severity: 'Warning' as const,
            source: 'kbengine' as const,
            code: finding.code || SPACE_NAV_DIAGNOSTIC_CODE
          }));
        // IDE-LINT-008: RPC argument count lint — the call-site top-level argument count reconciled against the .def <Arg> count,
        // reported only when the counts clearly differ; star-args / dynamic receivers / declarations not ready stay unknown
        // (unknown is never reported; inlay hints are not used in place of the diagnostic face).
        const rpcArgCountEnabled = config
          .get<boolean>('rpcArgCountDiagnostics', RPC_ARG_COUNT_DIAGNOSTICS_ENABLED_DEFAULT);
        const rpcArgCountItems = rpcArgCountEnabled
          // AUDIT-005 B2 batch 8: Rust-first (`$/kode/lint/analyzeRpcArgCount`,
          // discovery face / semantic gate / messages stay in TS, argument counting in Rust); when the gate is unavailable / fails / is malformed
          // the whole face falls back to local counting, partial adoption forbidden.
          ? (await computeRpcArgCountFindingsAsync(
              document.getText(),
              entityMapping,
              pythonScriptDomain(document.uri.fsPath) ?? undefined
            )).map(finding => ({
              range: {
                start: { line: finding.line, character: finding.character },
                end: { line: finding.line, character: finding.character + finding.methodName.length }
              },
              message: finding.message,
              severity: 'Warning' as const,
              source: 'kbengine' as const,
              code: RPC_ARG_COUNT_DIAGNOSTIC_CODE
            }))
          : [];
        // RUST-176/KTYPE-32: RPC argument type compatibility reads current Pyrefly TypeFacts for simple variable arguments;
        // literals stay local, while unknown and conflicting facts never become incompatibility findings.
        // of the section-declared <Arg> (integer family silently sends 0, FLOAT/STRING
        // family return without writing the stream, anchor in the rpcArgTypeCompat header note); literals that cannot be inferred / non-built-in
        // types / declarations not ready stay unknown and are never reported; count mismatch belongs to rpcArgCount, not duplicated here.
        const rpcArgTypeEnabled = config
          .get<boolean>('rpcArgTypeDiagnostics', RPC_ARG_TYPE_DIAGNOSTICS_ENABLED_DEFAULT);
        const rpcArgTypeItems = rpcArgTypeEnabled
          ? computeRpcArgTypeCompatFindings(
              document.getText(),
              entityMapping,
              pythonScriptDomain(document.uri.fsPath) ?? undefined,
              (expression, line) => {
                const name = expression.trim();
                // The mirror is symbol keyed. Compound expressions, dynamic calls, stale/dirty
                // documents, and explicit conflicts remain unknown and cannot create warnings.
                return /^[A-Za-z_]\w*$/.test(name)
                  ? queryPyreflyTypeFact(document, name, line)
                  : null;
              }
            ).map(finding => ({
              range: {
                start: { line: finding.line, character: finding.character },
                end: { line: finding.line, character: finding.character + finding.length }
              },
              message: finding.message,
              severity: 'Warning' as const,
              source: 'kbengine' as const,
              code: RPC_ARG_TYPE_DIAGNOSTIC_CODE,
              related: finding.related
            }))
          : [];
        return [...receiverItems, ...attrItems, ...spaceNavItems, ...rpcArgCountItems, ...rpcArgTypeItems];
      },
      publish: (items: readonly ReceiverDiagnosticItem[]) => {
        diagnostics.set(document.uri, items.map(item => {
          const diagnostic = new vscode.Diagnostic(
            new vscode.Range(
              item.range.start.line, item.range.start.character,
              item.range.end.line, item.range.end.character
            ),
            item.message,
            vscode.DiagnosticSeverity.Warning
          );
          diagnostic.source = item.source;
          // B-7: the stable code is published with the diagnostic; guard QuickFix reconciles by it
          diagnostic.code = item.code;
          if ('related' in item && Array.isArray(item.related) && item.related.length > 0) {
            diagnostic.relatedInformation = item.related.map((reference: { uri: string; line: number; message: string }) => new vscode.DiagnosticRelatedInformation(
              new vscode.Location(
                reference.uri.includes('://') ? vscode.Uri.parse(reference.uri) : vscode.Uri.file(reference.uri),
                new vscode.Position(reference.line, 0)
              ),
              reference.message
            ));
          }
          return diagnostic;
        }));
        // DEMO-GAME-026-GAP-B: the py-side create-params fetch leg (service track; after
        // arrival merge by the message key, idempotent same as the .def leg; fire-and-forget).
        serveRustPythonDiagnosticsFace(document, diagnostics);
      }
    };
    if (channel === 'queued') {
      diagnosticScheduler.requestQueued(document, options);
    } else {
      diagnosticScheduler.request(document, options);
    }
  };

  // KBEXP-1 startup-script diagnostic (user directive 2026-11-02; KB-001 part 6): on server process start lines in .sh/.bat startup
  // script chains, three conservative checks — unknown --xxx / non-numeric --cid|--gus / missing required
  // environment, severity=Warning, kbengine.startupScriptDiagnostics switch
  // default on, sharing the collection and document event lifecycle with other diagnostics (compute is synchronous, line-level
  // pure text scan, zero async face).
  const scheduleStartupScriptDiagnostics = (
    document: vscode.TextDocument,
    channel: 'immediate' | 'queued'
  ): void => {
    const options = {
      layer: 'local' as const,
      compute: (): readonly StartupScriptFinding[] => {
        const config = vscode.workspace.getConfiguration('kbengine');
        const enabled = config.get<boolean>(
          'startupScriptDiagnostics',
          STARTUP_SCRIPT_DIAGNOSTICS_ENABLED_DEFAULT
        );
        if (!enabled) {
          return [];
        }
        return computeStartupScriptFindings(document.getText());
      },
      publish: (items: readonly StartupScriptFinding[]) => {
        diagnostics.set(
          document.uri,
          items.map(item => {
            const diagnostic = new vscode.Diagnostic(
              new vscode.Range(item.line, item.start, item.line, item.end),
              item.message,
              vscode.DiagnosticSeverity.Warning
            );
            diagnostic.source = 'kbengine';
            diagnostic.code = item.code ?? STARTUP_SCRIPT_DIAGNOSTIC_CODE;
            return diagnostic;
          })
        );
      }
    };
    if (channel === 'queued') {
      diagnosticScheduler.requestQueued(document, options);
    } else {
      diagnosticScheduler.request(document, options);
    }
  };

  // register diagnostic checkers
  const diagnostics = vscode.languages.createDiagnosticCollection('kbengine');
  context.subscriptions.push(diagnostics);

  // RUST-142: server push consumption face wiring (localSyntax layer findings merged into the main collection,
  // idempotent same as the pull leg; gate not assembled / non-service track costs nothing — setNotificationHandler
  // idles, notifications are dropped when the gate side has no consumer).
  const pushGate = getKodeCoreShadowGate();
  if (pushGate) {
    wireDiagnosticsPush(pushGate, diagnostics, () => vscode.workspace.textDocuments);
  }

  // Configuration-contract check diagnostic (docs/analysis/intranet-env-audit.md 4/5, user session
  // suggestion order #2): the workspace "configuration layer" (.kbengine/debug.json / extraPaths /
  // .gitignore / CLAUDE.md-README declarations) had zero coverage before — the 4 configuration-layer incidents
  // exposed on the intranet dev machine (D:\kbengine) (extraPaths double-layer upward jump, .gitignore missing .kbengine/,
  // debug.json components empty and the telnet section fully commented out, documented password declarations conflicting with real values) could
  // only be found by manual review + online reproduction. This rule turns such bugs into "report on open/save":
  // pure-logic face computeConfigContractFindings (zero vscode dependency, existence injected,
  // tests/configContractDiagnostics.test.ts red-first), independent collection (findings
  // bucketed and anchored by target file), switch kbengine.configContractDiagnostics default on.
  // Trigger faces = activation first scan + config file open/save scan + FileSystemWatcher change recompute
  // (same change-recompute pattern as DebugConfigManager.configWatcher).
  // Gating: enabled only for workspaces where the .kbengine managed directory exists on disk (debug.json lives in .kbengine/
  // anyway); pure Python/non-KBEngine workspaces get zero noise.
  const bindContracts = (configContractRootFolder: vscode.WorkspaceFolder, subscriptions: vscode.Disposable[]) => {
    const configContractCollection = vscode.languages.createDiagnosticCollection(
      'kbengine-config-contract'
    );
    subscriptions.push(configContractCollection);
    const configContractFileBasenames = new Set([
      'debug.json', 'settings.json', '.gitignore', 'CLAUDE.md', 'README.md', 'README.zh.md'
    ]);
    const isConfigContractFile = (document: vscode.TextDocument): boolean =>
      vscode.workspace.getWorkspaceFolder(document.uri)?.uri.fsPath === configContractRootFolder.uri.fsPath &&
      configContractFileBasenames.has(path.basename(document.uri.fsPath));
    let configContractPublishedUris = new Set<string>();
    let configContractScanSeq = 0;
    const clearConfigContractDiagnostics = (): void => {
      for (const uri of configContractPublishedUris) {
        configContractCollection.delete(vscode.Uri.parse(uri));
      }
      configContractPublishedUris = new Set();
    };
    const scanConfigContractDiagnostics = async (): Promise<void> => {
      const root = configContractRootFolder.uri.fsPath;
      const seq = ++configContractScanSeq;
      const enabled = vscode.workspace.getConfiguration('kbengine', configContractRootFolder.uri)
        .get<boolean>('configContractDiagnostics', CONFIG_CONTRACT_DIAGNOSTICS_ENABLED_DEFAULT);
      if (!enabled || !fs.existsSync(path.join(root, '.kbengine'))) {
        // switch off / non-KBEngine managed workspace: clear existing diagnostics, zero output
        if (configContractPublishedUris.size > 0) {
          clearConfigContractDiagnostics();
        }
        return;
      }
      const readIfExists = (rel: string): string | undefined => {
        try {
          const full = path.join(root, rel);
          return fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : undefined;
        } catch {
          return undefined;
        }
      };
      const debugJsonExists = fs.existsSync(path.join(root, '.kbengine', 'debug.json'));
      const extraPaths = vscode.workspace.getConfiguration('python', configContractRootFolder)
        .get<string[]>('analysis.extraPaths') ?? [];
      const findings = computeConfigContractFindings({
        debugJson: debugJsonExists
          ? { exists: true, text: readIfExists('.kbengine/debug.json') }
          : { exists: false },
        extraPaths,
        // relative entries resolve against the workspace root (same root-baseline semantics as Pylance); since CFG-02 the
        // generation face writes ${workspaceFolder}/... variable form, expand the prefix before resolving
        extraPathExists: (entry) => {
          const relative = entry.startsWith('${workspaceFolder}')
            ? entry.slice('${workspaceFolder}'.length).replace(/^[\\/]+/, '')
            : entry;
          return fs.existsSync(path.resolve(root, relative));
        },
        gitignore: fs.existsSync(path.join(root, '.gitignore'))
          ? { exists: true, text: readIfExists('.gitignore') }
          : { exists: false },
        docs: (['CLAUDE.md', 'README.md', 'README.zh.md'])
          .map(name => ({ name, text: readIfExists(name) }))
          .filter((doc): doc is { name: string; text: string } => typeof doc.text === 'string'),
        enabled
      });
      // version-generation guard: a new trigger arriving during the scan drops the old reply (the new trigger recomputes)
      if (seq !== configContractScanSeq) {
        return;
      }
      const nextUris = new Set<string>();
      for (const fileName of new Set(findings.map(f => f.file))) {
        const groupFindings = findings.filter(f => f.file === fileName);
        // finding.file is a display name; the anchoring URI goes back to the real workspace path.
        // Audit 2026-12-27 (out-of-bounds read): a `..`/absolute display name must never be anchored outside
        // the workspace folder — an unsafe name is skipped, and the joined URI is re-confined as the
        // second gate (the join itself is unchanged, so published URI identity is unchanged too).
        const relPath = configContractDiagnosticRelPath(fileName);
        if (relPath === null) {
          continue;
        }
        const uri = vscode.Uri.joinPath(configContractRootFolder.uri, relPath);
        if (confineAbsolutePath(configContractRootFolder.uri.fsPath, uri.fsPath) === null) {
          continue;
        }
        nextUris.add(uri.toString());
        configContractCollection.set(uri, groupFindings.map(f => {
          const diagnostic = new vscode.Diagnostic(
            new vscode.Range(f.line, f.character, f.line, f.character + 1),
            f.message,
            vscode.DiagnosticSeverity.Warning
          );
          diagnostic.source = 'kbengine';
          diagnostic.code = f.code;
          return diagnostic;
        }));
      }
      for (const uri of configContractPublishedUris) {
        if (!nextUris.has(uri)) {
          configContractCollection.delete(vscode.Uri.parse(uri));
        }
      }
      configContractPublishedUris = nextUris;
    };
    // activation first scan (fire-and-forget, does not block activation)
    void scanConfigContractDiagnostics();
    subscriptions.push(vscode.workspace.onDidSaveTextDocument(document => {
      if (isConfigContractFile(document)) {
        void scanConfigContractDiagnostics();
      }
    }));
    subscriptions.push(onFirstDisplay(document => {
      if (isConfigContractFile(document)) {
        void scanConfigContractDiagnostics();
      }
    }));
    // change-recompute: same pattern as DebugConfigManager.configWatcher; brace mode
    // one fire covers all six contract files (.kbengine/debug.json change recompute is the main path)
    const configContractWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(
        configContractRootFolder,
        '{.kbengine/debug.json,.gitignore,.vscode/settings.json,CLAUDE.md,README.md,README.zh.md}'
      )
    );
    configContractWatcher.onDidChange(() => void scanConfigContractDiagnostics());
    configContractWatcher.onDidCreate(() => void scanConfigContractDiagnostics());
    configContractWatcher.onDidDelete(() => void scanConfigContractDiagnostics());
    subscriptions.push(configContractWatcher);
    // switch toggle recomputes immediately (off → clear collection zero output; on → rescan immediately), independent of
    // the diagnosticScheduler's document-level recompute path (this rule is workspace-level)
    subscriptions.push(vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('kbengine.configContractDiagnostics')) {
        void scanConfigContractDiagnostics();
      }
    }));
    subscriptions.push({ dispose() { configContractScanSeq++; } });
  };

  // Config data diagnostics use file changes as inputs. Reading a source must never
  // open a document or start the other document-open diagnostics.
  // findFilesForKbengineSurfaces enumerates *all* roots. Share a concurrent
  // enumeration, but retain independent source versions and ownership filters.
  let discovering: { key: string; work: Promise<vscode.Uri[]> } | undefined;
  const discoverConfigFiles = (roots: readonly string[], excluded: string) => {
    const key = JSON.stringify([roots, excluded]);
    if (discovering?.key === key) { return discovering.work; }
    const work = findFilesForKbengineSurfaces('**/*.py', excluded, { legacyMaxResults: 20000 })
      .finally(() => { if (discovering?.work === work) { discovering = undefined; } });
    discovering = { key, work };
    return work;
  };
  const bindConfigRoot = (folder: vscode.WorkspaceFolder) => {
    const subscriptions: vscode.Disposable[] = [];
    bindContracts(folder, subscriptions);
    const rootPath = folder.uri.fsPath;
    const owns = (uri: vscode.Uri) => {
      const owner = vscode.workspace.getWorkspaceFolder(uri);
      if (owner) { return owner.uri.fsPath === rootPath; }
      const relative = path.relative(rootPath, uri.fsPath);
      if (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) { return true; }
      const external = resolveAssetsRootForWorkspace(rootPath);
      if (!external) { return false; }
      const rel = path.relative(external, uri.fsPath);
      return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
    };
    const collection = vscode.languages.createDiagnosticCollection('kbengine-config-data');
    const directories = ['node_modules', 'out', '.kbengine', 'venv', '.venv', '__pycache__'];
    const excluded = `**/{${directories.join(',')}}/**`;
    const excludedDirectories = new Set(directories);
    const readConfigDataSettings = (): ConfigDataSettings => {
      const raw = vscode.workspace.getConfiguration('kbengine', folder.uri).get<Partial<ConfigDataSettings>>('configData');
      return { ...CONFIG_DATA_SETTINGS_DEFAULT, ...(raw ?? {}) };
    };

    type FileChange = { uri: vscode.Uri; deleted: boolean };
    const changes = new Map<string, FileChange>();
    const edited = new Set<string>();
    const configSourceDiscovery = new ConfigSourceDiscovery();
    let fallbackIndex: ConfigDataIndex | undefined;
    let hasSnapshot = false;
    let schema: readonly ConfigSchemaEntry[] = [];
    let editVersion = 0;
    const projection = new ConfigPublication();
    const exportConfigSnapshot = (root: string, settings: ConfigDataSettings): Promise<void> => {
      const key = JSON.stringify([generation, editVersion, settings]);
      const version = generation;
      const edit = editVersion;
      const cancelled = () => disposed || generation !== version || edit !== editVersion;
      let received = false;
      return projection.run(key, cancelled, async () => {
        const snapshot = configSourceDiscovery.snapshot();
        const sources = () => snapshot.sources;
        await exportConfigTypedDictStubs(undefined, {
          root, silent: true, sources, settings, cancelled,
          onDiagnostics(result) {
            if (cancelled()) { return; }
            received = true;
            fallbackIndex = undefined;
            schema = result.schema;
            collection.clear();
            publishFindings(root, result.findings);
          }
        });
        if (!cancelled()) {
          if (!received) {
            // Diagnostics stay available with stub generation disabled.
            fallbackIndex = new ConfigDataIndex(settings);
            collection.clear();
            publishFindings(root, fallbackIndex.update(snapshot.sources));
            schema = fallbackIndex.schema;
          }
          hasSnapshot = true;
          publishConfigSources(root, snapshot);
        }
      });
    };
    let scope: ReturnType<typeof getKbengineScanScope> | undefined;
    const watchScope = new ConfigSourceWatchScope<vscode.Disposable>();
    const workbookWatchScope = new ConfigSourceWatchScope<vscode.Disposable>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let workbookExportTimer: ReturnType<typeof setTimeout> | undefined;
    let workbookWatchSignature = '';
    let running: Promise<void> | undefined;
    let disposed = false;
    let needsDiscovery = true;
    let projectReady = false;
    let generation = 0;
    const baseInputReadiness = new BaseInputReadinessStore<ReturnType<ConfigSourceDiscovery['snapshot']>>();

    const describeFile = (root: string, uri: vscode.Uri): ConfigSourceFile => ({
      key: normalizeFileIdentity(uri.fsPath),
      absolutePath: uri.fsPath,
      file: path.relative(root, uri.fsPath).replace(/\\/g, '/')
    });
    const readSource = async ({ absolutePath, file }: ConfigSourceFile): Promise<ConfigSourceInput | null> => {
      try {
        const text = await readConfigScanSourceText(vscode.Uri.file(absolutePath), vscode.workspace.textDocuments);
        return { file, text };
      } catch {
        return null;
      }
    };
    const publishFindings = (root: string, findings: Map<string, ConfigDataFinding[]>): void => {
      for (const [file, items] of findings) {
        const uri = vscode.Uri.file(path.resolve(root, file));
        if (items.length === 0) {
          collection.delete(uri);
          continue;
        }
        collection.set(uri, items.map(finding => new vscode.Diagnostic(
          new vscode.Range(finding.line, finding.character, finding.line, finding.character + finding.baseName.length),
          finding.message,
          vscode.DiagnosticSeverity.Warning
        )));
      }
    };
    const scheduleUpdate = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      timer = setTimeout(() => {
        timer = undefined;
        void updateConfigData();
      }, 800);
    };
    const queueChange = (uri: vscode.Uri, kind: 'change' | 'create' | 'delete'): boolean => {
      if (uri.scheme !== 'file' || !uri.fsPath.endsWith('.py') || !scope?.includes(uri.fsPath) || !owns(uri)) {
        return false;
      }
      const key = normalizeFileIdentity(uri.fsPath);
      if (kind === 'change' && changes.get(key)?.deleted) {
        return false;
      }
      editVersion += 1;
      changes.set(key, { uri, deleted: kind === 'delete' });
      scheduleUpdate();
      return true;
    };
    const watchRoots = (roots: readonly string[]): void => {
      watchScope.replace(() => roots.flatMap(root => {
        const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(root, '**/*.py'));
        return [
          watcher,
          watcher.onDidChange(uri => queueChange(uri, 'change')),
          watcher.onDidCreate(uri => queueChange(uri, 'create')),
          watcher.onDidDelete(uri => queueChange(uri, 'delete'))
        ];
      }));
    };
    const scheduleWorkbookExport = (): void => {
      if (workbookExportTimer !== undefined) {
        clearTimeout(workbookExportTimer);
      }
      workbookExportTimer = setTimeout(() => {
        workbookExportTimer = undefined;
        const root = rootPath;
        if (!root || !hasKbEngineProjectEvidence(getDefinitionWorkspaceLayout(root))) {
          return;
        }
        void exportConfigGetChainStubs(undefined, { silent: true, root: rootPath });
      }, 250);
    };
    const watchConfigWorkbookSources = (root: string | undefined): void => {
      if (!root) {
        if (workbookWatchSignature) {
          if (workbookExportTimer !== undefined) {
            clearTimeout(workbookExportTimer);
            workbookExportTimer = undefined;
          }
          workbookWatchSignature = '';
        }
        workbookWatchScope.replace(() => []);
        return;
      }
      const sources = new Set<string>();
      for (const declaration of parseConfigGetChainDeclarations(readConfigGetChainSchemas(rootPath))) {
        if (declaration.keys.length > 0 || !declaration.source) {
          continue;
        }
        const marker = declaration.source.lastIndexOf('#');
        const source = marker >= 0 ? declaration.source.slice(0, marker) : declaration.source;
        if (!/\.xlsx$/i.test(source) || path.isAbsolute(source)) {
          continue;
        }
        const absolute = path.resolve(root, source);
        const relative = path.relative(root, absolute);
        if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
          continue;
        }
        sources.add(relative.replace(/\\/g, '/'));
      }
      const signature = JSON.stringify([path.resolve(root), ...[...sources].sort()]);
      if (signature !== workbookWatchSignature) {
        if (workbookExportTimer !== undefined) {
          clearTimeout(workbookExportTimer);
          workbookExportTimer = undefined;
        }
        workbookWatchSignature = signature;
      }
      workbookWatchScope.replace(() => [...sources].flatMap(source => {
        const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(root, source));
        return [
          watcher,
          watcher.onDidChange(scheduleWorkbookExport),
          watcher.onDidCreate(scheduleWorkbookExport),
          watcher.onDidDelete(scheduleWorkbookExport)
        ];
      }));
    };

    const runConfigDataUpdate = async (): Promise<void> => {
      if (disposed) { return; }
      const current = generation;
      const root = rootPath;
      let discover = needsDiscovery || !hasSnapshot;
      needsDiscovery = false;
      const batch = [...changes];
      changes.clear();
      try {
        const hasKbEngineProject = Boolean(root && hasKbEngineProjectEvidence(getDefinitionWorkspaceLayout(root)));
        if (!hasKbEngineProject) {
          scope = undefined;
          watchRoots([]);
          watchConfigWorkbookSources(undefined);
          hasSnapshot = false; projection.clear();
          projectReady = false;
          configSourceDiscovery.clear();
          publishConfigSources(rootPath);
          schema = [];
          collection.clear();
          baseInputReadiness.publish(root ?? '', {
            status: 'no-config', version: current
          });
          return;
        }
        watchConfigWorkbookSources(root);
        discover ||= !projectReady;
        if (discover) {
          const settings = readConfigDataSettings();
          const typedDictExportEnabled = vscode.workspace.getConfiguration('kbengine', folder.uri).get<boolean>('python.stubExport', true);
          // CFG-GETCHAIN-003: the declarative config-manager stub reads
          // kbengine.configData.schemas only (no config source snapshot in the
          // content), so it is exported before the configData enabled gate —
          // switching the config diagnostics off must not swallow a declared
          // schema, and it never needs the scanned sources.
          await exportConfigGetChainStubs(undefined, { silent: true, root: rootPath });
          if (!root || !shouldDiscoverConfigSources(settings.enabled, typedDictExportEnabled)) {
            scope = undefined;
            watchRoots([]);
            hasSnapshot = false; projection.clear();
            projectReady = false;
            configSourceDiscovery.clear();
            publishConfigSources(rootPath);
            schema = [];
            collection.clear();
            baseInputReadiness.publish(root ?? '', {
              status: root ? 'disabled' : 'no-config', version: current
            });
            return;
          }
          await ensureAnchorScanRoot().catch(() => null);
          if (disposed || current !== generation) {
            return;
          }
          const scanFiles: ConfigSourceFile[] = [];
          scope = getKbengineScanScope(excludedDirectories);
          watchRoots(scope.roots.filter(r => owns(vscode.Uri.file(r))));
          const hasLayout = hasKbEngineProject;
          if (hasLayout) {
            const uris = await discoverConfigFiles(scope.roots, excluded);
            for (const uri of uris) {
              if (scanFiles.length >= 20000) { break; }
              if (disposed || current !== generation) {
                return;
              }
              if (owns(uri)) { scanFiles.push(describeFile(root, uri)); }
            }
          }
          if (disposed || current !== generation) {
            return;
          }
          const snapshot = await configSourceDiscovery.discover(root, scanFiles, readSource, () => disposed || current !== generation);
          if (!snapshot || disposed || current !== generation) { return; }
          projectReady = hasLayout;
          await exportConfigSnapshot(root, settings);
          if (disposed || current !== generation || changes.size) { return; }
          baseInputReadiness.publish(root, hasLayout && scanFiles.length > 0
            ? { status: 'ready', version: current, snapshot }
            : { status: 'no-config', version: current });
          return;
        }

        if (!root || !hasSnapshot || !projectReady) {
          return;
        }
        const sourceChanges: { file: ConfigSourceFile; deleted: boolean }[] = [];
        const knownFiles = configSourceDiscovery.snapshot().files;
        for (const [key, change] of batch) {
          if (!scope?.includes(change.uri.fsPath)) {
            continue;
          }
          const file = knownFiles.get(key) ?? describeFile(root, change.uri);
          sourceChanges.push({ file, deleted: change.deleted });
        }
        const update = await configSourceDiscovery.update(sourceChanges, readSource, 20000, () => disposed || current !== generation);
        if (!update || disposed || current !== generation) { return; }
        if (update.updated.length > 0 || update.removed.length > 0) {
          const settings = readConfigDataSettings();
          await exportConfigSnapshot(root, settings);
        }
        if (disposed || current !== generation || changes.size) { return; }
        baseInputReadiness.publish(root, update.snapshot.sources.length > 0
          ? { status: 'ready', version: current, snapshot: update.snapshot }
          : { status: 'no-config', version: current });
      } catch (error) {
        // discovery/update failure keeps the old diagnostics; needsDiscovery/changes consumed this round are not refilled
        // (no automatic full rescan — 2026-11-24 Navigation screen-flood batch ruling); the next input through
        // !hasSnapshot / changes triggers again. Failures are logged so a missing diagnostic can be located.
        console.log(`[kbengine configData] discovery/update failed, keeping previous diagnostics: ${String(error)}`);
        if (discover) { hasSnapshot = false; projection.clear(); }
        if (root) {
          baseInputReadiness.publish(root, { status: 'failed', version: current, reason: String(error) });
        }
      } finally {
        if (!disposed && (needsDiscovery || changes.size > 0) && timer === undefined) {
          scheduleUpdate();
        }
      }
    };

    const updateConfigData = (): Promise<void> => {
      if (disposed) { return Promise.resolve(); }
      if (running) { return running; }
      running = runConfigDataUpdate().finally(() => { running = undefined; });
      return running;
    };

    const prepare = async (): Promise<void> => {
      if (disposed) { return; }
      const currentRoot = rootPath;
      if (currentRoot && baseInputReadiness.getState(currentRoot)?.status === 'failed') {
        needsDiscovery = true;
      }
      while (!disposed && (needsDiscovery || changes.size > 0 || running)) {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (running) {
          await running;
        } else {
          await updateConfigData();
        }
      }
      if (disposed) { return; }
      const root = rootPath;
      const readiness = baseInputReadiness.getState(root ?? '');
      if (readiness?.status === 'failed') {
        throw new Error(`Config base inputs failed: ${readiness.reason}`);
      }
      const hasKbEngineProject = Boolean(root && hasKbEngineProjectEvidence(getDefinitionWorkspaceLayout(root)));
      if (hasKbEngineProject) {
        await exportConfigGetChainStubs(undefined, { silent: true, root: rootPath });
      }
      const settings = readConfigDataSettings();
      const enabled = vscode.workspace.getConfiguration('kbengine', folder.uri).get<boolean>('python.stubExport', true);
      if (root && hasKbEngineProject && enabled && shouldDiscoverConfigSources(settings.enabled, enabled)) {
        await exportConfigSnapshot(root, settings);
      }
    };

    const refreshScope = (): void => {
      generation += 1;
      needsDiscovery = true;
      resetScanRootCache();
      const root = rootPath;
      const isKbengineProject = Boolean(root && hasKbEngineProjectEvidence(getDefinitionWorkspaceLayout(root)));
      watchConfigWorkbookSources(isKbengineProject ? root : undefined);
      void updateConfigData();
    };
    const hover = new ConfigSchemaHoverProvider(() => schema, readConfigDataSettings);
    subscriptions.push(
      collection,
      hover,
      vscode.languages.registerHoverProvider([{ language: 'python', scheme: 'file' }], {
        provideHover: (document, position) => owns(document.uri) ? hover.provideHover(document, position) : undefined
      }),
      vscode.workspace.onDidChangeTextDocument(event => {
        if (event.contentChanges?.length !== 0 && queueChange(event.document.uri, 'change')) {
          edited.add(normalizeFileIdentity(event.document.uri.fsPath));
        }
      }),
      vscode.workspace.onDidSaveTextDocument(document => {
        edited.delete(normalizeFileIdentity(document.uri.fsPath));
        queueChange(document.uri, 'change');
      }),
      vscode.workspace.onDidCloseTextDocument(document => {
        if (edited.delete(normalizeFileIdentity(document.uri.fsPath))) {
          queueChange(document.uri, 'change');
        }
      }),
      vscode.workspace.onDidChangeConfiguration(event => {
        if ([
          'kbengine.configData', 'kbengine.assetsRoot', 'kbengine.engineRoot',
          'kbengine.managedDir', 'kbengine.index.scanExcludeGlobs',
          'kbengine.configData.schemas', 'kbengine.python.stubDir', 'kbengine.python.stubExport'
        ].some(key => event.affectsConfiguration(key))) {
          refreshScope();
        }
      }),
      { dispose: () => {
        disposed = true;
        publishConfigSources(rootPath);
        if (timer !== undefined) { clearTimeout(timer); }
        if (workbookExportTimer !== undefined) { clearTimeout(workbookExportTimer); }
        watchScope.dispose();
        workbookWatchScope.dispose();
      } }
    );
    void updateConfigData();
    return { prepare, refreshScope, dispose() { for (const item of subscriptions.reverse()) { item.dispose(); } } };
  };
  const bindings = new Map<string, ReturnType<typeof bindConfigRoot>>();
  const syncConfigRoots = () => {
    const folders = vscode.workspace.workspaceFolders ?? [];
    for (const [root, binding] of bindings) {
      if (!folders.some(f => f.uri.fsPath === root)) {
        binding.dispose();
        bindings.delete(root);
        clearProjection(root);
      } else { binding.refreshScope(); }
    }
    for (const folder of folders) {
      if (!bindings.has(folder.uri.fsPath)) { bindings.set(folder.uri.fsPath, bindConfigRoot(folder)); }
    }
  };
  syncConfigRoots();
  context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(syncConfigRoots),
    { dispose() { for (const binding of bindings.values()) { binding.dispose(); } bindings.clear(); } });
  prepareConfigTypeStubs = async root => {
    if (root) { await bindings.get(root)?.prepare(); return; }
    await Promise.all([...bindings.values()].map(b => b.prepare()));
  };

  // C-19 delivery 1: def↔Python method consistency diagnostic. Forward def-method-missing-in-python
  // (def has it, Python does not; default on; code=Rust lint rule id, same value as the CodeAction
  // KODE-AUD-002) locates the def method
  // line and associates the target Python file and class name; reverse python-method-not-in-def (Python has it,
  // def does not; default off to prevent false positives, kbengine.pythonMethodNotInDef) locates the Python method line.
  // Dedicated collection (whole-group replacement) — the .def structure diagnostics in the main collection do not overwrite each other,
  // recompute replaces the whole document, and the diagnostic disappears naturally once the method is implemented (post-generation recompute via the CodeAction command
  // and the Python change hook, two paths). Computation runs on the entity mapping index (ensureIndexByDefFile +
  // listMethodImplementationsByIdentity the same implementation query face); the version token guard is carried by the scheduler
  // (index unavailable / switch off means silent, no diagnostic).
  // Dedicated scheduler: diagnosticScheduler has a single queue slot per URI (one-pipeline-per-document);
  // the main .def structure diagnostic already occupies that slot — another requestQueued on the same document would displace the main task, leaving the structure
  // diagnostic never computed (and the immediate channel of the same version would be skipped by skippedCurrentVersion).
  // So the consistency pipeline gets its own scheduler, each keeping its own version/close-generation/input-generation guards, not crowding each other.
  const defMethodConsistencyDiagnostics = vscode.languages.createDiagnosticCollection(
    'kbengine-def-method-consistency'
  );
  context.subscriptions.push(defMethodConsistencyDiagnostics);
  const defMethodConsistencyScheduler = new DiagnosticScheduler();
  const scheduleDefMethodConsistencyDiagnostics = (
    document: vscode.TextDocument,
    channel: 'immediate' | 'queued'
  ): void => {
    const capturedVersion = document.version;
    const isDef = isDefDocument(document);
    const isPython = isPythonDocument(document);
    if (!isDef && !isPython) {
      return;
    }
    const options = {
      layer: 'local' as const,
      computeAsync: async (): Promise<readonly vscode.Diagnostic[] | null> => {
        const config = vscode.workspace.getConfiguration('kbengine');
        if (isDef) {
          const enabled = config.get<boolean>('diagnostics.checkDefMethodMissingInPython', true);
          if (!enabled || document.version !== capturedVersion) {
            return [];
          }
          const gaps = await entityMappingManager.collectDefMethodImplementationGaps(
            document.uri.fsPath
          );
          return collectDefMethodMissingItems(document.getText(), gaps).map(item => {
            const diagnostic = new vscode.Diagnostic(
              new vscode.Range(
                document.positionAt(item.startOffset),
                document.positionAt(item.endOffset)
              ),
              item.message,
              vscode.DiagnosticSeverity.Warning
            );
            diagnostic.code = DEF_METHOD_MISSING_DIAGNOSTIC_CODE;
            if (item.related.targetFile) {
              diagnostic.relatedInformation = [
                new vscode.DiagnosticRelatedInformation(
                  new vscode.Location(
                    vscode.Uri.file(item.related.targetFile),
                    new vscode.Range(0, 0, 0, 0)
                  ),
                  item.related.label
                )
              ];
            }
            return diagnostic;
          });
        }
        // python document: reverse rule (default off)
        const reverseEnabled = config.get<boolean>('diagnostics.checkPythonMethodNotInDef', false);
        if (!reverseEnabled || document.version !== capturedVersion) {
          return [];
        }
        const gaps = entityMappingManager.collectPythonMethodNotInDef(document.uri.fsPath);
        return collectPythonMethodNotInDefItems(gaps).map(item => {
          const diagnostic = new vscode.Diagnostic(
            new vscode.Range(
              new vscode.Position(item.line - 1, item.character),
              new vscode.Position(item.line - 1, item.character + item.length)
            ),
            item.message,
            vscode.DiagnosticSeverity.Warning
          );
          diagnostic.code = PYTHON_METHOD_NOT_IN_DEF_DIAGNOSTIC_CODE;
          return diagnostic;
        });
      },
      publish: (items: readonly vscode.Diagnostic[]) => {
        defMethodConsistencyDiagnostics.set(document.uri, items);
      }
    };
    if (channel === 'queued') {
      defMethodConsistencyScheduler.requestQueued(document, options);
    } else {
      defMethodConsistencyScheduler.request(document, options);
    }
  };

  // C-19 delivery 2: after the CodeAction applies, recompute the source def document's missing-implementation diagnostic (diagnostic removal).
  // VS Code applies action.edit before running this command; recompute the consistency computation by def URI,
  // independent of whether the Python file is open (edits applied to disk files do not necessarily fire document events).
  const defMethodConsistencyRevalidateCommand = vscode.commands.registerCommand(
    KBENGINE_DEF_METHOD_CONSISTENCY_REVALIDATE_COMMAND,
    (defUri: string) => {
      const document = vscode.workspace.textDocuments.find(
        candidate => candidate.uri.toString() === defUri
      );
      if (document && isDefDocument(document)) {
        scheduleDefMethodConsistencyDiagnostics(document, 'immediate');
      }
    }
  );
  context.subscriptions.push(defMethodConsistencyRevalidateCommand);

  // A definition/Python save can publish before EntityMappingManager's
  // debounced filesystem watcher has rebuilt the cross-file method index.
  // Serialize one fresh parse after the save, then invalidate the scheduler's
  // same-version mark and recompute the affected open .def diagnostics.
  context.subscriptions.push(vscode.workspace.onDidSaveTextDocument(document => {
    const isDef = isDefDocument(document);
    const isPython = isPythonDocument(document);
    if (!isDef && !isPython) { return; }
    const initialDef = isDef
      ? document.uri.fsPath
      : entityMappingManager.getDefFileForPythonFile(document.uri.fsPath);
    if (!initialDef) { return; }
    const refresh = isPython
      ? entityMappingManager.refreshPythonFileForDiagnostics(document.uri.fsPath)
      : entityMappingManager.refreshDefFileForDiagnostics(initialDef).then(() => [initialDef]);
    void refresh.then(defFiles => {
      defMethodConsistencyScheduler.invalidateAll();
      for (const openDocument of vscode.workspace.textDocuments.filter(diagnosticDocument)) {
        if (isDefDocument(openDocument) && defFiles.some(defFile =>
          normalizeFileIdentity(openDocument.uri.fsPath) === normalizeFileIdentity(defFile))) {
          scheduleDefMethodConsistencyDiagnostics(openDocument, 'immediate');
        }
      }
    }).catch(error => {
      console.warn(`[kbengine def method consistency] refresh after save failed: ${String(error)}`);
    });
  }));

  // GEN-DEF-1e: user_type three-contract-method missing warning (the impl class lacks createObjFromDict/
  // getDictFromObj/isSameType → the engine implementation-module load necessarily fails). Own diagnostic set +
  // own scheduler (the shared scheduler has one queue slot per URI, same C-19 paradigm). Diagnostics anchored on the
  // impl python file symbol lines; types.xml/alias.xml changes trigger a whole-set recompute of all impl files.
  const userTypeContractDiagnostics = vscode.languages.createDiagnosticCollection(
    'kbengine-user-type-contract'
  );
  context.subscriptions.push(userTypeContractDiagnostics);
  const userTypeContractScheduler = new DiagnosticScheduler();
  const scheduleUserTypeContractDiagnostics = (
    document: vscode.TextDocument,
    channel: 'immediate' | 'queued'
  ): void => {
    if (!isPythonDocument(document)) {
      return;
    }
    const capturedVersion = document.version;
    const options = {
      layer: 'local' as const,
      computeAsync: async (): Promise<readonly vscode.Diagnostic[] | null> => {
        const workspaceRoot = getWorkspaceRootForDocument(document);
        if (!workspaceRoot || document.version !== capturedVersion) {
          return [];
        }
        const statuses = collectUserTypeContractStatuses(workspaceRoot);
        // batch 4: probe/collect core moved to Rust (`$/kode/python/userTypeContract`),
        // Rust-first + TS collectUserTypeContractMissingByImplFile fallback
        const items =
          (await collectUserTypeContractMissingByImplFileFromRust(
            statuses,
            document.uri.fsPath
          )) ?? collectUserTypeContractMissingByImplFile(
            statuses,
            document.uri.fsPath
          );
        const text = document.getText();
        const lineStarts = computeLineStarts(text);
        return items.map(item => {
          const lineIndex = Math.min(Math.max(item.line - 1, 0), Math.max(lineStarts.length - 1, 0));
          const start = lineStarts[lineIndex];
          const end = start + item.symbolLength;
          const diagnostic = new vscode.Diagnostic(
            new vscode.Range(
              document.positionAt(start),
              document.positionAt(end)
            ),
            item.message,
            vscode.DiagnosticSeverity.Error
          );
          diagnostic.code = USER_TYPE_CONTRACT_MISSING_DIAGNOSTIC_CODE;
          diagnostic.relatedInformation = [
            new vscode.DiagnosticRelatedInformation(
              new vscode.Location(
                vscode.Uri.file(item.related.targetFile),
                new vscode.Range(0, 0, 0, 0)
              ),
              item.related.label
            )
          ];
          return diagnostic;
        });
      },
      publish: (items: readonly vscode.Diagnostic[]) => {
        userTypeContractDiagnostics.set(document.uri, items);
      }
    };
    if (channel === 'queued') {
      userTypeContractScheduler.requestQueued(document, options);
    } else {
      userTypeContractScheduler.request(document, options);
    }
  };

  /** Type registry (types.xml/alias.xml) changed: contract inputs changed, recompute all open impl files. */
  const rescheduleUserTypeContractForRegistryChange = (): void => {
    for (const doc of vscode.workspace.textDocuments.filter(diagnosticDocument)) {
      if (isPythonDocument(doc)) {
        scheduleUserTypeContractDiagnostics(doc, 'queued');
      }
    }
  };

  // GEN-DEF-1e 4: direction-violation diagnostic (attribute face) — self.<attribute> / self.<role>.<attribute>
  // access positions outside the def attribute Flags domain → Warning; insufficient file scope → Information
  // (not marked Error). Own diagnostic set + own scheduler (same C-19/user_type paradigm); the attribute domain
  // bits resolve through EntityMappingManager.resolvePropertyDefinitionInfo (same index, same policy as the attribute CodeLens).
  // switch kbengine.propertyDirectionDiagnostics default on.
  const propertyDirectionDiagnostics = vscode.languages.createDiagnosticCollection(
    'kbengine-property-direction'
  );
  context.subscriptions.push(propertyDirectionDiagnostics);
  const propertyDirectionScheduler = new DiagnosticScheduler();
  const schedulePropertyDirectionDiagnostics = (
    document: vscode.TextDocument,
    channel: 'immediate' | 'queued'
  ): void => {
    if (!isPythonDocument(document)) {
      return;
    }
    const capturedVersion = document.version;
    const options = {
      layer: 'local' as const,
      computeAsync: async (): Promise<readonly PropertyDirectionDiagnosticItem[] | null> => {
        if (document.version !== capturedVersion) {
          return [];
        }
        const enabled = vscode.workspace.getConfiguration('kbengine')
          .get<boolean>('propertyDirectionDiagnostics', PROPERTY_DIRECTION_DIAGNOSTICS_ENABLED_DEFAULT);
        const resolve = async (
          propertyPath: string,
          rootSymbol: string
        ): Promise<PropertyDirectionHit | null | undefined> => {
          const info = await entityMappingManager.resolvePropertyDefinitionInfo(
            document.uri.fsPath,
            propertyPath,
            rootSymbol
          );
          if (!info) {
            return null;
          }
          return {
            propertyName: info.identity.symbolName,
            domains: info.domains,
            defFile: info.defFile,
            defLine: info.line,
            typeName: info.typeName
          };
        };
        // AUDIT-005 B2 batch 7: Rust-first (`$/kode/lint/analyzePropertyDirection`
        // three scan bundles; direction classification / shadow suppression / cellData two-flow determination and message rendering stay in TS); when the bundle is unavailable
        // or malformed, fall back to the local scan bundle; the determination core has zero forking.
        if (!enabled) { return []; }
        const bundle = await propertyScanForDocument(document);
        if (document.version !== capturedVersion) { return []; }
        return propertyDirectionDiagnosticItemsAsync(
          document.getText(),
          document.uri.fsPath,
          resolve,
          enabled,
          bundle
        );
      },
      publish: (items: readonly PropertyDirectionDiagnosticItem[]) => {
        propertyDirectionDiagnostics.set(document.uri, items.map(item => {
          const diagnostic = new vscode.Diagnostic(
            new vscode.Range(
              item.range.start.line, item.range.start.character,
              item.range.end.line, item.range.end.character
            ),
            item.message,
            item.severity === 'Information'
              ? vscode.DiagnosticSeverity.Information
              : vscode.DiagnosticSeverity.Warning
          );
          diagnostic.source = item.source;
          diagnostic.code = item.code;
          return diagnostic;
        }));
      }
    };
    if (channel === 'queued') {
      propertyDirectionScheduler.requestQueued(document, options);
    } else {
      propertyDirectionScheduler.request(document, options);
    }
  };
  // IDE-LINT-007: read-only write diagnostic based on the engine attribute table (own set, same lifecycle family as direction violations).
  // Entity identity/role determination reuses the built-in attribute surface resolution (directory domain first; when undecidable,
  // resolve the def owner via entityMappingManager.getEntityComponentFacesForPythonFile).
  const readOnlyWriteDiagnostics = vscode.languages.createDiagnosticCollection(
    'kbengine-readonly-write'
  );
  context.subscriptions.push(readOnlyWriteDiagnostics);
  const readOnlyWriteScheduler = new DiagnosticScheduler();
  const scheduleReadOnlyWriteDiagnostics = (
    document: vscode.TextDocument,
    channel: 'immediate' | 'queued'
  ): void => {
    if (!isPythonDocument(document)) {
      return;
    }
    const capturedVersion = document.version;
    const options = {
      layer: 'local' as const,
      computeAsync: async (): Promise<readonly ReadOnlyWriteDiagnosticItem[] | null> => {
        if (document.version !== capturedVersion) {
          return [];
        }
        const enabled = vscode.workspace.getConfiguration('kbengine')
          .get<boolean>('readOnlyWriteDiagnostics', READONLY_WRITE_DIAGNOSTICS_ENABLED_DEFAULT);
        const fetchDefFaces = () =>
          entityMappingManager.getEntityComponentFacesForPythonFile(document.uri.fsPath);
        // AUDIT-005 batch 5: Rust-first (`$/kode/lint/analyzeReadOnlyWrite`, the read-only name set
        // supplied by TS; write-form classification / mask scanning in Rust); unavailable/malformed falls back to TS as a whole.
        return (await buildReadOnlyWriteItemsWithRust(
            document.getText(),
            document.uri.fsPath,
            fetchDefFaces
          )
          ?? await readOnlyWriteDiagnosticItemsAsync(
            document.getText(),
            document.uri.fsPath,
            fetchDefFaces,
            enabled
          ));
      },
      publish: (items: readonly ReadOnlyWriteDiagnosticItem[]) => {
        readOnlyWriteDiagnostics.set(document.uri, items.map(item => {
          const diagnostic = new vscode.Diagnostic(
            new vscode.Range(
              item.range.start.line, item.range.start.character,
              item.range.end.line, item.range.end.character
            ),
            item.message,
            vscode.DiagnosticSeverity.Warning
          );
          diagnostic.source = item.source;
          diagnostic.code = item.code;
          return diagnostic;
        }));
      }
    };
    if (channel === 'queued') {
      readOnlyWriteScheduler.requestQueued(document, options);
    } else {
      readOnlyWriteScheduler.request(document, options);
    }
  };
  // IDE-LINT-009: built-in engine attribute misuse diagnostic for confirmed roles (own set, same lifecycle family as read-only write).
  // Role determination reuses the built-in attribute surface resolution (directory domain first; when undecidable, via
  // getEntityComponentFacesForPythonFile to resolve the def owner); the attribute face table reuses the same engine attribute table
  // — hover metadata and lint share one source; unknown role / non-entity scripts are not guessed.
  const roleMisuseDiagnostics = vscode.languages.createDiagnosticCollection(
    'kbengine-role-misuse'
  );
  context.subscriptions.push(roleMisuseDiagnostics);
  const roleMisuseScheduler = new DiagnosticScheduler();
  const scheduleRoleMisuseDiagnostics = (
    document: vscode.TextDocument,
    channel: 'immediate' | 'queued'
  ): void => {
    if (!isPythonDocument(document)) {
      return;
    }
    const capturedVersion = document.version;
    const options = {
      layer: 'local' as const,
      computeAsync: async (): Promise<readonly RoleMisuseDiagnosticItem[] | null> => {
        if (document.version !== capturedVersion) {
          return [];
        }
        const enabled = vscode.workspace.getConfiguration('kbengine')
          .get<boolean>('roleMisuseDiagnostics', ROLE_MISUSE_DIAGNOSTICS_ENABLED_DEFAULT);
        return roleMisuseDiagnosticItemsAsync(
          document.getText(),
          document.uri.fsPath,
          () => entityMappingManager.getEntityComponentFacesForPythonFile(document.uri.fsPath),
          enabled
        );
      },
      publish: (items: readonly RoleMisuseDiagnosticItem[]) => {
        roleMisuseDiagnostics.set(document.uri, items.map(item => {
          const diagnostic = new vscode.Diagnostic(
            new vscode.Range(
              item.range.start.line, item.range.start.character,
              item.range.end.line, item.range.end.character
            ),
            item.message,
            vscode.DiagnosticSeverity.Warning
          );
          diagnostic.source = item.source;
          diagnostic.code = item.code;
          return diagnostic;
        }));
      }
    };
    if (channel === 'queued') {
      roleMisuseScheduler.requestQueued(document, options);
    } else {
      roleMisuseScheduler.request(document, options);
    }
  };
  // IDE-LINT-010: post-destroy Entity access diagnostic (own set, same lifecycle family as read-only write / role misuse).
  // A direct self.<member> access after a definite self.destroy() in the same function and same block
  // reports Warning; a def-declared destroy (dynamic dispatch boundary) is judged through getMappingForPythonFile
  // → the whole file is not analyzed; cross-callback / exception / cross-block is not guessed.
  const postDestroyDiagnostics = vscode.languages.createDiagnosticCollection(
    'kbengine-post-destroy'
  );
  context.subscriptions.push(postDestroyDiagnostics);
  const postDestroyScheduler = new DiagnosticScheduler();
  const schedulePostDestroyDiagnostics = (
    document: vscode.TextDocument,
    channel: 'immediate' | 'queued'
  ): void => {
    if (!isPythonDocument(document)) {
      return;
    }
    const capturedVersion = document.version;
    const options = {
      layer: 'local' as const,
      computeAsync: async (): Promise<readonly PostDestroyDiagnosticItem[] | null> => {
        if (document.version !== capturedVersion) {
          return [];
        }
        const enabled = vscode.workspace.getConfiguration('kbengine')
          .get<boolean>('postDestroyDiagnostics', POST_DESTROY_DIAGNOSTICS_ENABLED_DEFAULT);
        const fetchDefFaces = () =>
          entityMappingManager.getEntityComponentFacesForPythonFile(document.uri.fsPath);
        const isDestroyDeclared = () => {
          const mapping = entityMappingManager.getMappingForPythonFile(document.uri.fsPath);
          return Boolean(
            mapping && (mapping.methods.destroy || mapping.properties.destroy)
          );
        };
        // AUDIT-005 batch 4: Rust-first (`$/kode/lint/analyzePostDestroy`, statement face supplied
        // by TS; block/destroy/early-return/access-point analysis in Rust); unavailable/malformed falls back to TS as a whole.
        return (await buildPostDestroyItemsWithRust(
            document.getText(),
            document.uri.fsPath,
            fetchDefFaces,
            isDestroyDeclared
          )
          ?? await postDestroyDiagnosticItemsAsync(
            document.getText(),
            document.uri.fsPath,
            fetchDefFaces,
            isDestroyDeclared,
            enabled
          ));
      },
      publish: (items: readonly PostDestroyDiagnosticItem[]) => {
        postDestroyDiagnostics.set(document.uri, items.map(item => {
          const diagnostic = new vscode.Diagnostic(
            new vscode.Range(
              item.range.start.line, item.range.start.character,
              item.range.end.line, item.range.end.character
            ),
            item.message,
            vscode.DiagnosticSeverity.Warning
          );
          diagnostic.source = item.source;
          diagnostic.code = item.code;
          return diagnostic;
        }));
      }
    };
    if (channel === 'queued') {
      postDestroyScheduler.requestQueued(document, options);
    } else {
      postDestroyScheduler.request(document, options);
    }
  };
  // QA-001a: entity script base-class face (class-name consistency + base-class legality, own set, consistent with the same-family
  // lifecycle). Runs only on entity module files (basename==entity name); the class-name gate lets through
  // the module-namespace bound name (defined class / instance assignment / import any one; GetAttrString
  // able to retrieve it passes); the base-class gate reports only the provably-illegal "no direct base class at all + roster non-empty" form,
  // not guessing when the client roster is unevidenced or the face is ambiguous.
  const entityScriptBaseClassDiagnostics = vscode.languages.createDiagnosticCollection(
    'kbengine-entity-script-base-class'
  );
  context.subscriptions.push(entityScriptBaseClassDiagnostics);
  const entityScriptBaseClassScheduler = new DiagnosticScheduler();
  const scheduleEntityScriptBaseClassDiagnostics = (
    document: vscode.TextDocument,
    channel: 'immediate' | 'queued'
  ): void => {
    if (!isPythonDocument(document)) {
      return;
    }
    const capturedVersion = document.version;
    const options = {
      layer: 'local' as const,
      computeAsync: async (): Promise<readonly EntityScriptBaseClassDiagnosticItem[] | null> => {
        if (document.version !== capturedVersion) {
          return [];
        }
        const enabled = vscode.workspace.getConfiguration('kbengine')
          .get<boolean>(
            'entityScriptBaseClassDiagnostics',
            ENTITY_SCRIPT_BASE_CLASS_DIAGNOSTICS_ENABLED_DEFAULT
          );
        if (!enabled) {
          return [];
        }
        const fsPath = document.uri.fsPath;
        const mapping = entityMappingManager.getMappingForPythonFile(fsPath);
        // non-entity script → not taken over (ordinary Python classes are not guessed)
        if (!mapping) {
          return [];
        }
        const entityName = mapping.name;
        const fileName = fsPath.split(/[\\/]/).pop() ?? '';
        // the class-name gate applies only to entity module files (the engine loads {entityName}.py);
        // other attached files under the entity name (base-class helpers etc.) are not checked.
        if (fileName !== `${entityName}.py`) {
          return [];
        }
        const faces = await entityMappingManager.getEntityComponentFacesForPythonFile(fsPath);
        const face = faces && faces.length === 1 ? faces[0] : null;
        return entityScriptBaseClassFindingsToItems(
          findEntityScriptBaseClassFindings(document.getText(), fileName, entityName, face)
        );
      },
      publish: (items: readonly EntityScriptBaseClassDiagnosticItem[]) => {
        entityScriptBaseClassDiagnostics.set(document.uri, items.map(item => {
          const diagnostic = new vscode.Diagnostic(
            new vscode.Range(
              item.range.start.line, item.range.start.character,
              item.range.end.line, item.range.end.character
            ),
            item.message,
            vscode.DiagnosticSeverity.Warning
          );
          diagnostic.source = item.source;
          diagnostic.code = item.code;
          return diagnostic;
        }));
      }
    };
    if (channel === 'queued') {
      entityScriptBaseClassScheduler.requestQueued(document, options);
    } else {
      entityScriptBaseClassScheduler.request(document, options);
    }
  };

  // QA-001b: Proxy session-semantics two divergence arms (precedent source
  // docs/knowledge/proxy-session-semantics.md 4/6). onLogOnAttempt returning
  // WAIT_FOR_DESTROY shares the default branch = the same rejection; giveClientTo(self) targeting itself =
  // the pre-check necessarily fails. Taken over only for baseapp entity scripts; unknown face / non-baseapp produces nothing.
  const proxySessionDiagnostics = vscode.languages.createDiagnosticCollection(
    'kbengine-proxy-session-semantics'
  );
  context.subscriptions.push(proxySessionDiagnostics);
  const proxySessionScheduler = new DiagnosticScheduler();
  const scheduleProxySessionDiagnostics = (
    document: vscode.TextDocument,
    channel: 'immediate' | 'queued'
  ): void => {
    if (!isPythonDocument(document)) {
      return;
    }
    const capturedVersion = document.version;
    const options = {
      layer: 'local' as const,
      computeAsync: async (): Promise<readonly ProxySessionDiagnosticItem[] | null> => {
        if (document.version !== capturedVersion) {
          return [];
        }
        const enabled = vscode.workspace.getConfiguration('kbengine')
          .get<boolean>(
            'proxySessionSemanticsDiagnostics',
            PROXY_SESSION_DIAGNOSTICS_ENABLED_DEFAULT
          );
        if (!enabled) {
          return [];
        }
        const fsPath = document.uri.fsPath;
        // non-entity script → not taken over (the Proxy session domain belongs only to entity scripts)
        if (!entityMappingManager.getMappingForPythonFile(fsPath)) {
          return [];
        }
        const faces = await entityMappingManager.getEntityComponentFacesForPythonFile(fsPath);
        return proxySessionFindingsToItems(
          findProxySessionFindings(document.getText(), faces)
        );
      },
      publish: (items: readonly ProxySessionDiagnosticItem[]) => {
        proxySessionDiagnostics.set(document.uri, items.map(item => {
          const diagnostic = new vscode.Diagnostic(
            new vscode.Range(
              item.range.start.line, item.range.start.character,
              item.range.end.line, item.range.end.character
            ),
            item.message,
            vscode.DiagnosticSeverity.Warning
          );
          diagnostic.source = item.source;
          diagnostic.code = item.code;
          return diagnostic;
        }));
      }
    };
    if (channel === 'queued') {
      proxySessionScheduler.requestQueued(document, options);
    } else {
      proxySessionScheduler.request(document, options);
    }
  };

  // KSEM-CELL-08: cellData known-field write type check (own set, key universe same source as the read-type hint
  // CELL-04). Literal assignments to known keys are checked against the declared type's engine scalar structure (datatypes.cpp
  // registry) and value range; only a whole-literal RHS is judged; unknown keys / non-scalar types / values that cannot be inferred are not guessed;
  // aliased receivers are confirmed through CELL-07 nearest assignment and are not checked after re-binding (escaping does not affect write typing).
  const cellDataWriteDiagnostics = vscode.languages.createDiagnosticCollection(
    'kbengine-celldata-write'
  );
  context.subscriptions.push(cellDataWriteDiagnostics);
  const cellDataWriteScheduler = new DiagnosticScheduler();
  const scheduleCellDataWriteDiagnostics = (
    document: vscode.TextDocument,
    channel: 'immediate' | 'queued'
  ): void => {
    if (!isPythonDocument(document)) {
      return;
    }
    const capturedVersion = document.version;
    const options = {
      layer: 'local' as const,
      computeAsync: async (): Promise<readonly CellDataWriteDiagnosticItem[] | null> => {
        if (document.version !== capturedVersion) {
          return [];
        }
        const enabled = vscode.workspace.getConfiguration('kbengine')
          .get<boolean>('cellDataWriteDiagnostics', CELL_DATA_WRITE_DIAGNOSTICS_ENABLED_DEFAULT);
        if (!enabled) {
          return [];
        }
        const role = cellScriptRoleAndEntity(document.fileName);
        if (!role) {
          return []; // client/bots/other roles: the cellData face is unreachable
        }
        // KSEM-CELL-15: def text reads through the dirty overlay — unsaved def edits enter the key universe immediately
        const defs = collectCellDataDefUniverseWithCategory(role.entity, (name, category) =>
          findDefinitionTextByCategory(name, category, document));
        const entries = await fetchCellDataKeys(role.entity, defs);
        if (!entries || entries.length === 0) {
          return []; // Rust unavailable/malformed/entity missing: build no keys, emit no diagnostics
        }
        // KSEM-CELL-14: declaration-anchor associated jump (def field face only; built-in engine evidence paths
        // are not workspace files, so no fake jumps are fabricated). line is already converted to 0-based vscode convention.
        return analyzeCellDataFieldWrites(document.getText(), entries).map(finding => {
          const anchor = resolveCellDataDeclAnchor(finding.declaredFile, defs, (name, category) =>
            findDefinitionFileByCategory(name, category, document));
          const related: CellDataRelatedLocation | undefined =
            anchor && finding.declaredLine != null
              ? {
                file: anchor.file,
                line: Math.max(0, finding.declaredLine - 1),
                label: `字段 ${finding.key} 声明 · ${finding.declaredFile}:${finding.declaredLine}`
              }
              : undefined;
          return cellDataWriteFindingToItem(finding, related);
        });
      },
      publish: (items: readonly CellDataWriteDiagnosticItem[]) => {
        cellDataWriteDiagnostics.set(document.uri, items.map(item => {
          const diagnostic = new vscode.Diagnostic(
            new vscode.Range(
              item.range.start.line, item.range.start.character,
              item.range.end.line, item.range.end.character
            ),
            item.message,
            vscode.DiagnosticSeverity.Warning
          );
          diagnostic.source = item.source;
          diagnostic.code = item.code;
          if (item.related) {
            diagnostic.relatedInformation = [
              new vscode.DiagnosticRelatedInformation(
                new vscode.Location(
                  vscode.Uri.file(item.related.file),
                  new vscode.Range(item.related.line, 0, item.related.line, 0)
                ),
                item.related.label
              )
            ];
          }
          return diagnostic;
        }));
      }
    };
    if (channel === 'queued') {
      cellDataWriteScheduler.requestQueued(document, options);
    } else {
      cellDataWriteScheduler.request(document, options);
    }
  };

  // KSEM-DATA-06: spaceData protected-key write diagnostic (_mapping). The static presentation of the engine AssertionError
  // contract: set/del reject case-insensitively (spacememory.cpp:740-742/:862-864),
  // get is allowed (the engine reads the geometric mapping path itself, not emitted); key protection is orthogonal to spaceID resolvability,
  // dynamic spaceIDs are still reported. Own set + own scheduler (same C-19 paradigm); switch
  // kbengine.spaceDataProtectedKeyDiagnostics default on.
  const spaceDataProtectedKeyDiagnostics = vscode.languages.createDiagnosticCollection(
    'kbengine-space-data-protected-key'
  );
  context.subscriptions.push(spaceDataProtectedKeyDiagnostics);
  const spaceDataProtectedKeyScheduler = new DiagnosticScheduler();
  const scheduleSpaceDataProtectedKeyDiagnostics = (
    document: vscode.TextDocument,
    channel: 'immediate' | 'queued'
  ): void => {
    if (!isPythonDocument(document)) {
      return;
    }
    const capturedVersion = document.version;
    const options = {
      layer: 'local' as const,
      computeAsync: async (): Promise<readonly SpaceDataProtectedKeyDiagnosticItem[] | null> => {
        if (document.version !== capturedVersion) {
          return [];
        }
        const enabled = vscode.workspace.getConfiguration('kbengine')
          .get<boolean>('spaceDataProtectedKeyDiagnostics', SPACE_DATA_PROTECTED_KEY_DIAGNOSTICS_ENABLED_DEFAULT);
        if (!enabled) {
          return [];
        }
        return analyzeSpaceDataProtectedKeys(document.getText(), getKbeAliases(document.getText()));
      },
      publish: (items: readonly SpaceDataProtectedKeyDiagnosticItem[]) => {
        spaceDataProtectedKeyDiagnostics.set(document.uri, items.map(item => {
          const diagnostic = new vscode.Diagnostic(
            new vscode.Range(
              item.range.start.line, item.range.start.character,
              item.range.end.line, item.range.end.character
            ),
            item.message,
            vscode.DiagnosticSeverity.Error
          );
          diagnostic.source = item.source;
          diagnostic.code = item.code;
          return diagnostic;
        }));
      }
    };
    if (channel === 'queued') {
      spaceDataProtectedKeyScheduler.requestQueued(document, options);
    } else {
      spaceDataProtectedKeyScheduler.request(document, options);
    }
  };

  // KSEM-STRUCT-04: FIXED_DICT construction-point diagnostic (missing keys / extra keys / field value structure). The definite-structure
  // consumption point = an assignment target resolvable to an FD container (`self.<attribute> = {…}` /
  // `self.<attribute>["key"]… = {…}`, the key chain reusing the STRUCT-02 single resolution chain); a plain dict
  // target is not subject to the closed constraint. Data sources = CustomTypeInfo registry + def attribute typing
  // (resolvePropertyDefinitionInfo, same index and policy as the attribute CodeLens). Switch
  // kbengine.fixedDictConstructDiagnostics default on; own diagnostic set + own
  // scheduler (same C-19/cellData family paradigm).
  const fixedDictConstructDiagnostics = vscode.languages.createDiagnosticCollection(
    'kbengine-fixeddict-construct'
  );
  context.subscriptions.push(fixedDictConstructDiagnostics);
  const fixedDictConstructScheduler = new DiagnosticScheduler();
  const scheduleFixedDictConstructDiagnostics = (
    document: vscode.TextDocument,
    channel: 'immediate' | 'queued'
  ): void => {
    if (!isPythonDocument(document)) {
      return;
    }
    const capturedVersion = document.version;
    const options = {
      layer: 'local' as const,
      computeAsync: async (): Promise<readonly FixedDictConstructDiagnosticItem[] | null> => {
        if (document.version !== capturedVersion) {
          return [];
        }
        const enabled = vscode.workspace.getConfiguration('kbengine')
          .get<boolean>('fixedDictConstructDiagnostics', FIXED_DICT_CONSTRUCT_DIAGNOSTICS_ENABLED_DEFAULT);
        if (!enabled) {
          return [];
        }
        const workspaceRoot = getWorkspaceRootForDocument(document) ?? '';
        const customTypes = getEntityCustomTypesSnapshot(workspaceRoot);
        if (customTypes.length === 0) {
          return []; // types.xml unparsable: empty registry, build no diagnostics
        }
        const findings = await analyzeFixedDictConstructWrites(
          document.getText(),
          async propertyName => {
            const info = await entityMappingManager.resolvePropertyDefinitionInfo(
              document.uri.fsPath,
              propertyName,
              propertyName
            );
            return info?.typeName ?? null;
          },
          customTypes
        );
        const items = findings.map(fixedDictConstructFindingToItem);
        // KSEM-SER-03: serialization exit face — when this document is the impl file of an FD user_type,
        // the dict returned by getDictFromObj is checked against the schema (missing keys / extra keys / field value structure; the engine
        // silently writes defaults for missing keys / wrong types, datatype.cpp addToStreamEx). Where the binding did not hold
        // (implementedBy unresolved / pointing at another file) the face is not entered.
        const implBindings = implBindingsForDocument(
          customTypes, document.uri.fsPath
        );
        if (implBindings.length > 0) {
          const docText = document.getText();
          const createInputs = resolveCreateObjFromDictInputBindings(docText, implBindings);
          items.push(
            ...computeGetDictFromObjReturnFindings(docText, implBindings)
              .map(fixedDictReturnFindingToItem)
          );
          // KSEM-SER-04: serialization entry face — key reads of the incoming wire dict are checked against the schema
          // (undeclared keys throw KeyError on the engine side / .get silently returns the default; the only statically visible spot)
          items.push(
            ...computeCreateObjFromDictInputKeyFindings(
              docText,
              createInputs,
              customTypes
            ).map(createObjFromDictInputFindingToItem)
          );
          // KSEM-SER-05: conversion output object member face — the resolvable return of createObjFromDict
          // (literal / passthrough) infers the output structure, and reads of the obj parameter's members inside the getDictFromObj body
          // are checked against the key set (on missing members the engine substitutes defaults wholesale when serializing; custom conversions are not inferred
          // from the function name)
          items.push(
            ...computeConvertedObjMemberFindings(
              docText,
              createInputs,
              resolveImplMethodInputs(docText, implBindings, 'getDictFromObj'),
              customTypes
            ).map(convertedObjMemberFindingToItem)
          );
          // KSEM-SER-06: conversion round-trip field correspondence face — the resolvable key set produced by getDictFromObj
          // is statically compared against the resolvable key set read by createObjFromDict (difference set = omitted/wrong field
          // mappings; value round-trip / semantic equivalence is not statically asserted, runtime samples belong to the SER-14 lane)
          items.push(
            ...computeRoundTripFieldFindings(
              docText,
              createInputs,
              resolveImplMethodInputs(docText, implBindings, 'getDictFromObj')
            ).map(roundTripFieldFindingToItem)
          );
          // KSEM-SER-07: isSameType contract boundary face — the static ruling of the signature against the engine's single-position argument
          // binding (mismatch = TypeError on every determination, Warning) + the return-value compatibility
          // proof state (constantly True short-circuits and is exempt / non-True constants are always ignored by the engine
          // falling back to built-in / dynamic return = pending runtime verification, Information; the engine, by pointer identity,
          // only recognizes True, datatype.cpp :2458/:2497-2512)
          items.push(
            ...computeSameTypeFindings(
              docText,
              resolveImplMethodInputs(docText, implBindings, 'isSameType', true)
            ).map(sameTypeFindingToItem)
          );
        }
        return items;
      },
      publish: (items: readonly FixedDictConstructDiagnosticItem[]) => {
        fixedDictConstructDiagnostics.set(document.uri, items.map(item => {
          const diagnostic = new vscode.Diagnostic(
            new vscode.Range(
              item.range.start.line, item.range.start.character,
              item.range.end.line, item.range.end.character
            ),
            item.message,
            item.severity === 'Information'
              ? vscode.DiagnosticSeverity.Information
              : vscode.DiagnosticSeverity.Warning
          );
          diagnostic.source = item.source;
          diagnostic.code = item.code;
          return diagnostic;
        }));
      }
    };
    if (channel === 'queued') {
      fixedDictConstructScheduler.requestQueued(document, options);
    } else {
      fixedDictConstructScheduler.request(document, options);
    }
  };

  /** Type registry (types.xml/alias.xml) changed: FD construction inputs changed, recompute all open python documents. */
  const rescheduleFixedDictConstructForRegistryChange = (): void => {
    fixedDictConstructScheduler.invalidateAll();
    for (const doc of vscode.workspace.textDocuments.filter(diagnosticDocument)) {
      if (isPythonDocument(doc)) {
        scheduleFixedDictConstructDiagnostics(doc, 'queued');
      }
    }
  };

  // KSEM-STRUCT-05: def attribute scalar assignment range/structure check. kbengine.scalarAssignDiagnostics
  // default on; own diagnostic set + own scheduler (same C-19/cellData/STRUCT-04 family paradigm).
  const scalarAssignDiagnostics = vscode.languages.createDiagnosticCollection(
    'kbengine-scalar-assign'
  );
  context.subscriptions.push(scalarAssignDiagnostics);
  const scalarAssignScheduler = new DiagnosticScheduler();
  const scheduleScalarAssignDiagnostics = (
    document: vscode.TextDocument,
    channel: 'immediate' | 'queued'
  ): void => {
    if (!isPythonDocument(document)) {
      return;
    }
    const capturedVersion = document.version;
    const options = {
      layer: 'local' as const,
      computeAsync: async (): Promise<readonly ScalarAssignDiagnosticItem[] | null> => {
        if (document.version !== capturedVersion) {
          return [];
        }
        const enabled = vscode.workspace.getConfiguration('kbengine')
          .get<boolean>('scalarAssignDiagnostics', SCALAR_ASSIGN_DIAGNOSTICS_ENABLED_DEFAULT);
        if (!enabled) {
          return [];
        }
        const workspaceRoot = getWorkspaceRootForDocument(document) ?? '';
        const customTypes = getEntityCustomTypesSnapshot(workspaceRoot);
        if (customTypes.length === 0) {
          return []; // types.xml unparsable: empty registry, build no diagnostics
        }
        const findings = await analyzeScalarAssignWrites(
          document.getText(),
          async propertyName => {
            const info = await entityMappingManager.resolvePropertyDefinitionInfo(
              document.uri.fsPath,
              propertyName,
              propertyName
            );
            if (!info?.typeName) {
              return null;
            }
            const base = info.defFile.split(/[\\/]/).pop() ?? info.defFile;
            const source = info.line > 0 ? `${base}:${info.line}` : base;
            return { typeName: info.typeName, source };
          },
          customTypes
        );
        return findings.map(scalarAssignFindingToItem);
      },
      publish: (items: readonly ScalarAssignDiagnosticItem[]) => {
        scalarAssignDiagnostics.set(document.uri, items.map(item => {
          const diagnostic = new vscode.Diagnostic(
            new vscode.Range(
              item.range.start.line, item.range.start.character,
              item.range.end.line, item.range.end.character
            ),
            item.message,
            vscode.DiagnosticSeverity.Warning
          );
          diagnostic.source = item.source;
          diagnostic.code = item.code;
          return diagnostic;
        }));
      }
    };
    if (channel === 'queued') {
      scalarAssignScheduler.requestQueued(document, options);
    } else {
      scalarAssignScheduler.request(document, options);
    }
  };

  /** Type registry (types.xml/alias.xml) changed: scalar assignment inputs changed, recompute all open python documents. */
  const rescheduleScalarAssignForRegistryChange = (): void => {
    scalarAssignScheduler.invalidateAll();
    for (const doc of vscode.workspace.textDocuments.filter(diagnosticDocument)) {
      if (isPythonDocument(doc)) {
        scheduleScalarAssignDiagnostics(doc, 'queued');
      }
    }
  };

  // RUST-177: def attribute Persistent×ENTITYCALL face consumes the types.xml registry snapshot
  // (alias-chain terminal resolution) — a registry change recomputes all open def documents. The def face goes through the shared
  // main scheduler (one queue slot per URI); a re-request of the same version is swallowed by skippedCurrentVersion,
  // so invalidateAll first raises the diagnostic input generation (A6-4 paradigm, same scalarAssign family;
  // entities/types documents of the same generation then compute one extra round, costing one synchronous parse absorbed by the cache face).
  const rescheduleDefForTypesRegistryChange = (): void => {
    diagnosticScheduler.invalidateAll();
    for (const doc of vscode.workspace.textDocuments.filter(diagnosticDocument)) {
      if (isDefDocument(doc)) {
        scheduleDefDiagnostics(doc, 'queued');
      }
    }
  };

  // KSEM-CELL-10: cellData wrong-key hint. The key universe shares its source with CELL-08 (Rust cellDataKeys),
  // the criterion uses CELL-09's key-tracking facts: a bare-subscript read already proven absent with a closed world → definite missing;
  // open world (dynamic key write / update / setdefault) or .get form → only a low-confidence suggestion (get
  // never reports a certain KeyError); declared/built-in keys and write points are never reported.
  const cellDataWrongKeyDiagnostics = vscode.languages.createDiagnosticCollection(
    'kbengine-celldata-wrongkey'
  );
  context.subscriptions.push(cellDataWrongKeyDiagnostics);
  const cellDataWrongKeyScheduler = new DiagnosticScheduler();
  const scheduleCellDataWrongKeyDiagnostics = (
    document: vscode.TextDocument,
    channel: 'immediate' | 'queued'
  ): void => {
    if (!isPythonDocument(document)) {
      return;
    }
    const capturedVersion = document.version;
    const options = {
      layer: 'local' as const,
      computeAsync: async (): Promise<readonly CellDataWrongKeyDiagnosticItem[] | null> => {
        if (document.version !== capturedVersion) {
          return [];
        }
        const enabled = vscode.workspace.getConfiguration('kbengine')
          .get<boolean>('cellDataWrongKeyDiagnostics', CELL_DATA_WRONG_KEY_DIAGNOSTICS_ENABLED_DEFAULT);
        if (!enabled) {
          return [];
        }
        const role = cellScriptRoleAndEntity(document.fileName);
        if (!role) {
          return []; // client/bots/other roles: the cellData face is unreachable
        }
        // KSEM-CELL-15: def text reads through the dirty overlay — unsaved def edits enter the key universe immediately
        const defs = collectCellDataDefUniverseWithCategory(role.entity, (name, category) =>
          findDefinitionTextByCategory(name, category, document));
        const entries = await fetchCellDataKeys(role.entity, defs);
        if (!entries || entries.length === 0) {
          return []; // Rust unavailable/malformed/entity missing: build no keys, emit no diagnostics
        }
        const text = document.getText();
        const worldOpen = cellDataKeyWorldOpen(text);
        // KSEM-CELL-14: candidate declaration anchor associated jump (def field face only; built-in evidence paths
        // are not workspace files, so no fake jumps are fabricated). line is already converted to 0-based vscode convention.
        return cellDataWrongKeyFindings(trackCellDataKeys(text, entries), entries, worldOpen)
          .map(finding => {
            const anchor = resolveCellDataDeclAnchor(finding.candidateFile, defs, (name, category) =>
              findDefinitionFileByCategory(name, category, document));
            const related: CellDataRelatedLocation | undefined =
              anchor && finding.candidateLine != null
                ? {
                  file: anchor.file,
                  line: Math.max(0, finding.candidateLine - 1),
                  label: `声明键 ${finding.candidate} · ${finding.candidateFile}:${finding.candidateLine}`
                }
                : undefined;
            return cellDataWrongKeyFindingToItem(finding, related);
          });
      },
      publish: (items: readonly CellDataWrongKeyDiagnosticItem[]) => {
        cellDataWrongKeyDiagnostics.set(document.uri, items.map(item => {
          const diagnostic = new vscode.Diagnostic(
            new vscode.Range(
              item.range.start.line, item.range.start.character,
              item.range.end.line, item.range.end.character
            ),
            item.message,
            vscode.DiagnosticSeverity.Warning
          );
          diagnostic.source = item.source;
          diagnostic.code = item.code;
          if (item.related) {
            diagnostic.relatedInformation = [
              new vscode.DiagnosticRelatedInformation(
                new vscode.Location(
                  vscode.Uri.file(item.related.file),
                  new vscode.Range(item.related.line, 0, item.related.line, 0)
                ),
                item.related.label
              )
            ];
          }
          return diagnostic;
        }));
      }
    };
    if (channel === 'queued') {
      cellDataWrongKeyScheduler.requestQueued(document, options);
    } else {
      cellDataWrongKeyScheduler.request(document, options);
    }
  };

  // KSEM-CELL-12: cellData callback entry access. onGetCell is the only "certain" window — the engine
  // has already removed the cellData attribute before the script callback (baseapp/entity.cpp:1024 before :1030),
  // so evaluating inside the callback necessarily throws AttributeError; other callbacks (unknown timing) are always silent per the acceptance policy.
  // This face needs no key universe/RPC: role gate (base) + method location + inline evaluation/storage classification, purely local.
  const cellDataCallbackDiagnostics = vscode.languages.createDiagnosticCollection(
    'kbengine-celldata-callback'
  );
  context.subscriptions.push(cellDataCallbackDiagnostics);
  const cellDataCallbackScheduler = new DiagnosticScheduler();
  const scheduleCellDataCallbackDiagnostics = (
    document: vscode.TextDocument,
    channel: 'immediate' | 'queued'
  ): void => {
    if (!isPythonDocument(document)) {
      return;
    }
    const capturedVersion = document.version;
    const options = {
      layer: 'local' as const,
      computeAsync: async (): Promise<readonly CellDataCallbackDiagnosticItem[] | null> => {
        if (document.version !== capturedVersion) {
          return [];
        }
        const enabled = vscode.workspace.getConfiguration('kbengine')
          .get<boolean>('cellDataCallbackDiagnostics', CELL_DATA_CALLBACK_DIAGNOSTICS_ENABLED_DEFAULT);
        if (!enabled) {
          return [];
        }
        const role = cellScriptRoleAndEntity(document.fileName);
        if (!role || role.role !== 'base') {
          return []; // onGetCell is only invoked by the engine on the base side; cell/client/bots report nothing
        }
        return cellDataCallbackFindings(document.getText()).map(cellDataCallbackFindingToItem);
      },
      publish: (items: readonly CellDataCallbackDiagnosticItem[]) => {
        cellDataCallbackDiagnostics.set(document.uri, items.map(item => {
          const diagnostic = new vscode.Diagnostic(
            new vscode.Range(
              item.range.start.line, item.range.start.character,
              item.range.end.line, item.range.end.character
            ),
            item.message,
            vscode.DiagnosticSeverity.Warning
          );
          diagnostic.source = item.source;
          diagnostic.code = item.code;
          return diagnostic;
        }));
      }
    };
    if (channel === 'queued') {
      cellDataCallbackScheduler.requestQueued(document, options);
    } else {
      cellDataCallbackScheduler.request(document, options);
    }
  };

  // KSEM-CELL-15: def buffer changes (including unsaved edits) are the input face of the cellData key universe —
  // key-set changes must be reflected in the three diagnostics of same-root open entity scripts (write type / wrong key / callback entry).
  // First invalidate the diagnostic input generation (documents already published at the same version are forced to recompute, otherwise same-version requests would be
  // skipped by skippedCurrentVersion), then re-schedule document by document. Cross-root defs are not this root's scripts'
  // key universe and do not interfere; invalidateAll is the whole-scheduler generation, so a cross-root document's next own edit will
  // compute one extra round (conservatively correct, not an error face).
  const retriggerCellDataDiagnosticsForDefChange = (
    defDocument: vscode.TextDocument
  ): void => {
    const root = getWorkspaceRootForDocument(defDocument);
    if (!root) {
      return;
    }
    cellDataWriteScheduler.invalidateAll();
    cellDataWrongKeyScheduler.invalidateAll();
    cellDataCallbackScheduler.invalidateAll();
    fixedDictConstructScheduler.invalidateAll(); // KSEM-STRUCT-04: def attribute types are also FD construction inputs
    scalarAssignScheduler.invalidateAll(); // KSEM-STRUCT-05: def attribute <Type> is also a scalar assignment input
    for (const document of vscode.workspace.textDocuments.filter(diagnosticDocument)) {
      if (document.uri.toString() === defDocument.uri.toString()) {
        continue; // the def itself is not a cellData consumption face (it is the key-universe input)
      }
      if (!isPythonDocument(document) || !cellScriptRoleAndEntity(document.fileName)) {
        continue;
      }
      if (getWorkspaceRootForDocument(document) !== root) {
        continue;
      }
      scheduleCellDataWriteDiagnostics(document, 'queued');
      scheduleCellDataWrongKeyDiagnostics(document, 'queued');
      scheduleCellDataCallbackDiagnostics(document, 'queued');
    }
    // KSEM-STRUCT-04: the FD construction face sets no cell role gate (def attributes cover all three domains), recompute all python
    for (const document of vscode.workspace.textDocuments.filter(diagnosticDocument)) {
      if (document.uri.toString() === defDocument.uri.toString()) {
        continue;
      }
      if (!isPythonDocument(document)) {
        continue;
      }
      if (getWorkspaceRootForDocument(document) !== root) {
        continue;
      }
      scheduleFixedDictConstructDiagnostics(document, 'queued');
      scheduleScalarAssignDiagnostics(document, 'queued');
    }
  };

  // C-17: process-topology definition-time mismatch warning (manifest process_topology.xml + defs → Rust validation).
  // Own diagnostic set + own scheduler (the shared scheduler has one queue slot per URI and would displace the def structure
  // diagnostic task, so it must be independent, same C-19 paradigm). Missing manifest = silent zero findings (zero false positives).
  const processTopologyDiagnostics = vscode.languages.createDiagnosticCollection(
    'kbengine-process-topology'
  );
  context.subscriptions.push(processTopologyDiagnostics);
  const processTopologyScheduler = new DiagnosticScheduler();
  setProcessTopologySchedulerForTests(processTopologyScheduler);
  const processTopologyManifestName = 'process_topology.xml';

  /** Manifest path under the workspace root (missing workspace root → null, silent). KR-AUD-54:
   *  the root is located by the triggering document; an argument-less fallback to the first root misreads the root's manifest in a multi-root workspace. */
  const resolveProcessTopologyManifestPath = (document?: vscode.TextDocument): string | null => {
    const root = getWorkspaceRootForDocument(document);
    if (!root) {
      return null;
    }
    return `${root}${path.sep}${processTopologyManifestName}`;
  };

  /** Read the file text (open document buffer first, disk snapshot fallback). */
  const readTextForPath = (fsPath: string): string | null => {
    const open = vscode.workspace.textDocuments.find(doc => doc.uri.fsPath === fsPath);
    if (open) {
      return open.getText();
    }
    const snapshot = readSharedFileSnapshot(fsPath);
    return snapshot?.content ?? null;
  };

  /** Collect the defs text set (entity/interface/component three roots, used by the closure walk). KR-AUD-54: same
   *  manifest-path policy, the root is located by the triggering document, no argument-less fallback to the first root. RUST-001: reads are
   *  async — open documents still take the buffer, disk replenishment goes through readSharedFileSnapshotAsync,
   *  8-way bounded concurrency (same defMd5Check policy), no longer compressing the whole-project def read into a host
   *  synchronous segment; completion order flips with IO, sorting by filePath restores determinism. */
  const TOPOLOGY_DEF_READ_CONCURRENCY = 8;
  const collectTopologyDefInputs = async (
    document?: vscode.TextDocument
  ): Promise<Array<{ name: string; category: string; filePath: string; text: string }>> => {
    const root = getWorkspaceRootForDocument(document);
    if (!root) {
      return [];
    }
    const layout = getDefinitionWorkspaceLayout(root);
    const paths: Array<{ filePath: string; category: string }> = [];
    const push = (directory: string | null, category: string) => {
      for (const filePath of listDefinitionFiles(directory)) {
        paths.push({ filePath, category });
      }
    };
    push(layout.entityDefsRoot, 'entity');
    push(layout.interfacesRoot, 'interface');
    push(layout.componentsRoot, 'component');
    const defs: Array<{ name: string; category: string; filePath: string; text: string }> = [];
    let cursor = 0;
    const workers = Array.from(
      { length: Math.min(TOPOLOGY_DEF_READ_CONCURRENCY, paths.length) },
      async () => {
        while (cursor < paths.length) {
          const item = paths[cursor];
          cursor += 1;
          const open = vscode.workspace.textDocuments.find(doc => doc.uri.fsPath === item.filePath);
          const text = open
            ? open.getText()
            : ((await background.run(async () => readSharedFileSnapshotAsync(item.filePath)))?.content ?? null);
          if (text === null) {
            continue;
          }
          const name = item.filePath.split(/[\\/]/).pop()?.replace(/\.def$/i, '') ?? '';
          defs.push({ name, category: item.category, filePath: item.filePath, text });
        }
      }
    );
    await Promise.all(workers);
    defs.sort((left, right) => left.filePath.localeCompare(right.filePath));
    return defs;
  };

  /** Line-start offset table (the pure-logic half shared with defMethodConsistency). */
  const computeLineStarts = (text: string): number[] => {
    const starts: number[] = [0];
    for (let i = 0; i < text.length; i += 1) {
      if (text[i] === '\n') {
        starts.push(i + 1);
      }
    }
    return starts;
  };

  /** Byte offset → vscode.Position (0-based line/column). */
  const documentPositionFromOffset = (text: string, offset: number): vscode.Position => {
    const starts = computeLineStarts(text);
    let line = 0;
    while (line + 1 < starts.length && starts[line + 1] <= offset) {
      line += 1;
    }
    return new vscode.Position(line, offset - starts[line]);
  };

  /** Convert a spec into vscode.Diagnostic (whole-line anchoring; related pinned at character 0, same as C-19). */
  const specToDiagnostic = (spec: ProcessTopologyDiagnosticSpec, text: string): vscode.Diagnostic => {
    const lineStarts = computeLineStarts(text);
    const lineIndex = Math.min(Math.max(spec.line - 1, 0), Math.max(lineStarts.length - 1, 0));
    const start = lineStarts[lineIndex];
    const end = lineStarts[lineIndex + 1] ?? text.length;
    const diagnostic = new vscode.Diagnostic(
      new vscode.Range(
        documentPositionFromOffset(text, start),
        documentPositionFromOffset(text, Math.max(start, end - 1))
      ),
      spec.message,
      vscode.DiagnosticSeverity.Warning
    );
    diagnostic.code = spec.code;
    if (spec.related.length > 0) {
      diagnostic.relatedInformation = spec.related.map(related =>
        new vscode.DiagnosticRelatedInformation(
          new vscode.Location(vscode.Uri.file(related.filePath), new vscode.Range(0, 0, 0, 0)),
          related.message
        )
      );
    }
    return diagnostic;
  };

  /** Process-topology publish item: single-file diagnostic set (for full resend). */
  interface ProcessTopologyPublishItem {
    filePath: string;
    diagnostics: vscode.Diagnostic[];
  }

  /**
   * Process-topology diagnostic scheduling: read manifest + entities.xml + defs → Rust validation → grouped publishing.
   * A manifest/any-def change recomputes everything (topology is a global input).
   */
  const scheduleProcessTopologyDiagnostics = (
    document: vscode.TextDocument,
    channel: 'immediate' | 'queued'
  ): void => {
    const capturedVersion = document.version;
    // KR-AUD-54: the manifest path and the defs set roots are both located by the triggering document (multi-root does not cross)
    const manifestPath = resolveProcessTopologyManifestPath(document);
    if (!manifestPath) {
      return;
    }
    // manifest not enabled (file missing) → silent zero findings (non-blocking).
    const manifestText = readTextForPath(manifestPath);
    if (manifestText === null) {
      return;
    }
    const options = {
      layer: 'local' as const,
      // computation output: per-file grouped diagnostic list (topology is a global input; single-file recompute produces the full set).
      computeAsync: async (): Promise<readonly ProcessTopologyPublishItem[] | null> => {
        const config = vscode.workspace.getConfiguration('kbengine');
        const enabled = config.get<boolean>('diagnostics.checkProcessTopology', true);
        if (!enabled || document.version !== capturedVersion) {
          return [];
        }
        const root = getWorkspaceRootForDocument(document);
        if (!root) {
          return [];
        }
        const layout = getDefinitionWorkspaceLayout(root);
        const entitiesXmlPath = layout.entitiesXmlPath;
        const entitiesXmlText = entitiesXmlPath
          ? (readTextForPath(entitiesXmlPath) ?? '')
          : '';
        const result = await validateProcessTopologyInRust({
          manifestText,
          entitiesXmlText,
          defs: await collectTopologyDefInputs(document)
        });
        if (!result) {
          // Rust unavailable/failure → zero findings (silent, no false positives).
          return [];
        }
        const specs = mapFindingsToDiagnostics(result.findings, resolveProcessTopologyManifestPath);
        const grouped = new Map<string, vscode.Diagnostic[]>();
        for (const spec of specs) {
          const text = readTextForPath(spec.filePath) ?? '';
          const list = grouped.get(spec.filePath) ?? [];
          list.push(specToDiagnostic(spec, text));
          grouped.set(spec.filePath, list);
        }
        return Array.from(grouped, ([filePath, diagnostics]) => ({ filePath, diagnostics }));
      },
      publish: (items: readonly ProcessTopologyPublishItem[]) => {
        // full resend: clear then reset per file (topology global input; any change produces the full state).
        processTopologyDiagnostics.clear();
        for (const item of items) {
          processTopologyDiagnostics.set(vscode.Uri.file(item.filePath), item.diagnostics);
        }
      }
    };
    if (channel === 'queued') {
      processTopologyScheduler.requestQueued(document, options);
    } else {
      processTopologyScheduler.request(document, options);
    }
  };

  // KBE-PY-032 (user order 2026-12-10): RPC method return-value lint — the .def
  // exposed-method implementation returning a value (the engine drops the return
  // on the floor: baseapp/entity.cpp:990/997, cellapp/entity.cpp:1034/1041,
  // client_lib/entity.cpp:233/240) reports a Warning; a provable entity return
  // reports an Error (kbengine memory leak: the discarded entity is never
  // destroyed). Own collection so the two severities publish faithfully;
  // unknown stays unknown (non-exposed / undeclared / nested defs never report).
  const rpcReturnValueDiagnostics = vscode.languages.createDiagnosticCollection(
    'kbengine-rpc-return-value'
  );
  context.subscriptions.push(rpcReturnValueDiagnostics);
  const rpcReturnValueScheduler = new DiagnosticScheduler();
  const scheduleRpcReturnValueDiagnostics = (
    document: vscode.TextDocument,
    channel: 'immediate' | 'queued'
  ): void => {
    if (!isPythonDocument(document)) {
      return;
    }
    const capturedVersion = document.version;
    const options = {
      layer: 'local' as const,
      computeAsync: async (): Promise<readonly { range: { start: { line: number; character: number }; end: { line: number; character: number } }; message: string; severity: 'Warning' | 'Error' }[] | null> => {
        if (document.version !== capturedVersion) {
          return [];
        }
        const enabled = vscode.workspace.getConfiguration('kbengine')
          .get<boolean>(
            'rpcReturnValueDiagnostics',
            RPC_RETURN_VALUE_DIAGNOSTICS_ENABLED_DEFAULT
          );
        if (!enabled) {
          return [];
        }
        const entityMapping = entityMappingManager.getMappingForPythonFile(document.uri.fsPath);
        if (!entityMapping) {
          return [];
        }
        return computeRpcReturnValueFindings(document.getText(), entityMapping).map(finding => ({
          range: {
            start: { line: finding.line, character: finding.character },
            end: { line: finding.line, character: finding.character + finding.length }
          },
          message: finding.message,
          severity: finding.severity
        }));
      },
      publish: (items: readonly { range: { start: { line: number; character: number }; end: { line: number; character: number } }; message: string; severity: 'Warning' | 'Error' }[]) => {
        rpcReturnValueDiagnostics.set(document.uri, items.map(item => {
          const diagnostic = new vscode.Diagnostic(
            new vscode.Range(
              item.range.start.line, item.range.start.character,
              item.range.end.line, item.range.end.character
            ),
            item.message,
            item.severity === 'Error' ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning
          );
          diagnostic.source = 'kbengine';
          diagnostic.code = RPC_RETURN_VALUE_DIAGNOSTIC_CODE;
          return diagnostic;
        }));
      }
    };
    if (channel === 'queued') {
      rpcReturnValueScheduler.requestQueued(document, options);
    } else {
      rpcReturnValueScheduler.request(document, options);
    }
  };

  return {
    diagnostics,
    diagnosticScheduler,
    scheduleDefDiagnostics,
    scheduleEntitiesDiagnostics,
    scheduleTypesDiagnostics,
    scheduleAliasDiagnostics,
    scheduleReceiverNoneDiagnostics,
    scheduleStartupScriptDiagnostics,
    scheduleDefMethodConsistencyDiagnostics,
    scheduleUserTypeContractDiagnostics,
    rescheduleUserTypeContractForRegistryChange,
    schedulePropertyDirectionDiagnostics,
    scheduleReadOnlyWriteDiagnostics,
    scheduleRoleMisuseDiagnostics,
    schedulePostDestroyDiagnostics,
    scheduleEntityScriptBaseClassDiagnostics,
    scheduleProxySessionDiagnostics,
    scheduleCellDataWriteDiagnostics,
    scheduleRpcReturnValueDiagnostics,
    scheduleSpaceDataProtectedKeyDiagnostics,
    scheduleFixedDictConstructDiagnostics,
    rescheduleFixedDictConstructForRegistryChange,
    scheduleScalarAssignDiagnostics,
    rescheduleScalarAssignForRegistryChange,
    rescheduleDefForTypesRegistryChange,
    scheduleProcessTopologyDiagnostics,
    defMethodConsistencyDiagnostics,
    defMethodConsistencyScheduler,
    userTypeContractDiagnostics,
    userTypeContractScheduler,
    propertyDirectionDiagnostics,
    propertyDirectionScheduler,
    readOnlyWriteDiagnostics,
    readOnlyWriteScheduler,
    roleMisuseDiagnostics,
    roleMisuseScheduler,
    postDestroyDiagnostics,
    postDestroyScheduler,
    entityScriptBaseClassDiagnostics,
    entityScriptBaseClassScheduler,
    proxySessionDiagnostics,
    proxySessionScheduler,
    cellDataWriteDiagnostics,
    cellDataWriteScheduler,
    spaceDataProtectedKeyDiagnostics,
    spaceDataProtectedKeyScheduler,
    fixedDictConstructDiagnostics,
    fixedDictConstructScheduler,
    scalarAssignDiagnostics,
    scalarAssignScheduler,
    scheduleCellDataWrongKeyDiagnostics,
    cellDataWrongKeyDiagnostics,
    cellDataWrongKeyScheduler,
    scheduleCellDataCallbackDiagnostics,
    cellDataCallbackDiagnostics,
    cellDataCallbackScheduler,
    retriggerCellDataDiagnosticsForDefChange,
    processTopologyDiagnostics,
    processTopologyScheduler,
    prepareConfigTypeStubs
  };
}
