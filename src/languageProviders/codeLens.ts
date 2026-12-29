// KODE-ARCH-001 pure-move split from src/languageProviders.ts (zero behavior change).
import * as vscode from 'vscode';
import { getDirectChildElements, getLineNumberAt, tryParseDefDocument } from '../backend/defParser';
import { EntityMappingManager } from '../entityMapping';
import { buildRpcCodeLenses, defaultRpcCodeLensTitle, findPythonMethodDeclarations, RpcMethodHit } from '../backend/rpcCodeLens';
import { buildPropertyCodeLenses, findPythonSelfPropertyAccesses, propertyAccessKey, PropertyCodeLensHit } from '../backend/propertyCodeLens';
import { buildPropertyInitOrderLensSpecs } from '../backend/propertyInitOrderLens';
import { chainPickShapes, formatMroChainTitle, hasMroChainToPresent, MRO_CHAIN_COMMAND } from '../backend/mroChainLens';
import type { MroMethodChain } from '../backend/pythonClassIndex';
import { PythonClassIndex } from '../backend/pythonClassIndex';
import { getTypeStorageUsageIndexReadOnly, indexTypeStorageUsageEntries, onTypeStorageUsageIndexPublished, TypeStorageUsage } from '../databaseSchema';
import { findEntityDefinitionFile, getCustomTypeInfos, getDefinitionWorkspaceLayout, getWorkspaceRootForDocument, resolveEntityAnnotationType } from '../definitionWorkspace';
import { getLineCharacterAtOffset } from '../backend/defRenamer';
import { findPythonReceiverCalls } from '../backend/pythonLanguageUtils';
import { KBENGINE_SOURCE_REVEAL_COMMAND } from '../sourceRevealCommand';
import { getLanguageFeatureConfig } from './shared';
import { extractUserTypeSerializationLensSpecs } from '../backend/realFaceExtraction';
import {
  findEntityCreateCallSites,
  formatEntityCreateLensTitle,
  formatEntityCreateMissTitle,
  resolveEntityCreateTargets,
  ENTITY_CREATE_MISS_COMMAND
} from '../backend/entityCreateCallSites';
export class RpcCodeLensProvider implements vscode.CodeLensProvider {
  private readonly onDidChangeCodeLensesEmitter = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.onDidChangeCodeLensesEmitter.event;

  constructor(private entityMappingManager: EntityMappingManager) {}

  // batch 154 (user order: split CodeLens/Hover "by feature, one independent switch each"): the RPC lens chain
  // gets one independent switch (kbengine.codeLens.rpc); turning it off darkens only this one kind, without touching the event-callback/
  // property/types.xml lens chains; switch changes fire through the extension config listener and take effect immediately
  fireConfigurationChanged(): void {
    this.onDidChangeCodeLensesEmitter.fire();
  }

  async provideCodeLenses(document: vscode.TextDocument, token?: vscode.CancellationToken): Promise<vscode.CodeLens[]> {
    const cancelled = () => !!token?.isCancellationRequested || document.isClosed;
    if (cancelled() || !getLanguageFeatureConfig().codeLensRpc) {
      return [];
    }
    const declarations = findPythonMethodDeclarations(document.getText());

    // same-named methods resolve once: the same method name may appear repeatedly in closure scripts, while the resolution result
    // (whether it is a def declaration + the declaration position) maps one-to-one to the method name, so caching by name is unambiguous
    const hits = new Map<string, RpcMethodHit>();
    // <Arg> type sequence of the def declaration (by method name; undefined when undeclared, not used as a gate)
    const declaredArgTypesByName = new Map<string, string[]>();
    for (const declaration of declarations) {
      if (cancelled()) return [];
      if (hits.has(declaration.methodName)) {
        continue;
      }
      const location = await this.entityMappingManager.resolveMethodDefinition(
        document.fileName,
        declaration.methodName
      );
      if (cancelled()) return [];
      if (location) {
        hits.set(declaration.methodName, {
          methodName: declaration.methodName,
          section: location.section,
          defFile: location.defFile,
          defLine: location.line,
          exposed: location.exposed
        });
        if (location.declaredArgs && location.declaredArgs.length > 0) {
          declaredArgTypesByName.set(declaration.methodName, location.declaredArgs);
        }
      }
    }

    // parameter gate (user order: marking RPC by name alone is not rigorous): when the def declares <Arg>, the python def line behind a marked
    // lens must match in parameter count, and annotated ones must line up with types through the builtin mapping;
    // on mismatch that line gets no lens; undeclared <Arg> keeps the status quo. The gate itself shares one source with the whole-project fallback
    // scan (EntityMappingManager.pythonSignatureMatchesDeclaredArgs).
    const documentLines = document.getText().split(/\r?\n/);
    // the parameter gate shares the hover chain (user order 2026-10-21): annotations are reconciled through the unified resolution chain
    const lensWorkspaceRoot = getWorkspaceRootForDocument(document);
    const resolveAnnotation = (raw: string): string =>
      resolveEntityAnnotationType(lensWorkspaceRoot ?? '', raw);
    const gatedDeclarations = declarations.filter(declaration => {
      const declaredArgTypes = declaredArgTypesByName.get(declaration.methodName);
      if (!declaredArgTypes) {
        return true;
      }
      return EntityMappingManager.pythonSignatureMatchesDeclaredArgs(
        declaredArgTypes,
        documentLines,
        declaration.line,
        resolveAnnotation
      );
    });

    const rpcLenses = buildRpcCodeLenses(gatedDeclarations, methodName => hits.get(methodName)).map(spec =>
      new vscode.CodeLens(
        new vscode.Range(
          new vscode.Position(spec.declaration.line, spec.declaration.character),
          new vscode.Position(
            spec.declaration.line,
            spec.declaration.character + spec.hit.methodName.length
          )
        ),
        {
          title: spec.title,
          command: KBENGINE_SOURCE_REVEAL_COMMAND,
          arguments: [
            vscode.Uri.file(spec.hit.defFile),
            { selection: createDefinitionSelection(spec.hit.defLine) }
          ]
        }
      )
    );

    // receiver awareness (user order 2026-10-21): RPC lenses on self.cell./self.base./self.client. call lines.
    // section filtering happens first inside resolution (resolveMethodDefinition third argument keeps only def candidates of the matching
    // section) -- a section mismatch makes resolution miss and no lens appears; a section match shows the lens as usual and click jumps to the declaration.
    // the parameter gate does not apply to call lines (the gate reconciles the def declaration line signature).
    // no receiver lens when kbengine.entity.receiverSections=false.
    const receiverLenses: vscode.CodeLens[] = [];
    const receiverCalls = getLanguageFeatureConfig().entityReceiverSections
      ? findPythonReceiverCalls(document.getText())
      : [];
    if (receiverCalls.length > 0) {
      const receiverHits = new Map<string, RpcMethodHit | null>();
      for (const call of receiverCalls) {
        if (cancelled()) return [];
        const key = `${call.section}::${call.methodName}`;
        if (receiverHits.has(key)) {
          continue;
        }
        let hit: RpcMethodHit | null = null;
        try {
          const location = await this.entityMappingManager.resolveMethodDefinition(
            document.fileName,
            call.methodName,
            call.section
          );
          if (location) {
            hit = {
              methodName: call.methodName,
              section: location.section,
              defFile: location.defFile,
              defLine: location.line,
              exposed: location.exposed
            };
          }
        } catch {
          hit = null;
        }
        if (cancelled()) return [];
        receiverHits.set(key, hit);
      }
      for (const call of receiverCalls) {
        const hit = receiverHits.get(`${call.section}::${call.methodName}`);
        if (!hit) {
          continue;
        }
        receiverLenses.push(
          new vscode.CodeLens(
            new vscode.Range(
              new vscode.Position(call.line, call.character),
              new vscode.Position(call.line, call.character + call.methodName.length)
            ),
            {
              title: defaultRpcCodeLensTitle(hit),
              command: KBENGINE_SOURCE_REVEAL_COMMAND,
              arguments: [
                vscode.Uri.file(hit.defFile),
                { selection: createDefinitionSelection(hit.defLine) }
              ]
            }
          )
        );
      }
    }

    return cancelled() ? [] : [...rpcLenses, ...receiverLenses];
  }
}

export function createDefinitionSelection(defLine: number): vscode.Range {
  const position = new vscode.Position(defLine - 1, 0);
  return new vscode.Range(position, position);
}

// batch 135: property access markers. A Python script has no type name to write (the script is the code, unlike the RPC
// case where the implementation shows nothing); the workable equivalent is a one-line CodeLens at each self.<property> access site, marking
// the type and visibility domain declared by the def; click returns to the def declaration line. Resolution uses the same index as property F12
// (resolvePropertyDefinitionInfo), so def-side info is never resolved twice. Only the self.<property>
// form is recognized, consistent with the F12 convention.
export class PropertyCodeLensProvider implements vscode.CodeLensProvider {
  private readonly onDidChangeCodeLensesEmitter = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.onDidChangeCodeLensesEmitter.event;

  constructor(private entityMappingManager: EntityMappingManager) {}

  // batch 154: the property access lens chain gets one independent switch (kbengine.codeLens.property)
  fireConfigurationChanged(): void {
    this.onDidChangeCodeLensesEmitter.fire();
  }

  async provideCodeLenses(document: vscode.TextDocument, token?: vscode.CancellationToken): Promise<vscode.CodeLens[]> {
    const cancelled = () => !!token?.isCancellationRequested || document.isClosed;
    if (cancelled()) {
      return [];
    }
    const config = getLanguageFeatureConfig();
    if (!config.codeLensProperty && !config.codeLensPropertyInitOrder) {
      return [];
    }

    // IDE-PROP-001: the "properties loaded before __init__ · from <entity>.def" lens -- at the entity class's
    // __init__ declaration it marks the engine load semantics; click returns to the def (independent switch, no interplay with the access lens).
    // class name → def uses findEntityDefinitionFile (same source as entity resolution for property F12).
    const lenses: vscode.CodeLens[] = [];
    if (config.codeLensPropertyInitOrder) {
      for (const spec of buildPropertyInitOrderLensSpecs(
        document.getText(),
        entityName => findEntityDefinitionFile(entityName, document)
      )) {
        if (cancelled()) return [];
        lenses.push(
          new vscode.CodeLens(
            new vscode.Range(spec.line, spec.character, spec.line, spec.character + 3),
            {
              title: spec.title,
              command: KBENGINE_SOURCE_REVEAL_COMMAND,
              // the init-order spec resolves only to the def file path, with no target line number: do not pass
              // selection (with selection omitted the reveal command only opens the file without scrolling). Previously
              // the placeholder createDefinitionSelection(0) built Position(-1), which always threw
              // Illegal argument, failing the whole provideCodeLenses round; on entity class files
              // both the access lens and this lens went dark (VS Code swallows provider exceptions silently; caught by the
              // 2026-11-26 real-machine walkthrough).
              arguments: [vscode.Uri.file(spec.defPath)]
            }
          )
        );
      }
    }
    if (!config.codeLensProperty) {
      return lenses;
    }
    const accesses = findPythonSelfPropertyAccesses(document.getText());

    // multiple accesses of one property resolve once: results map one-to-one by (root segment, full path)
    const hits = new Map<string, PropertyCodeLensHit | null>();
    for (const access of accesses) {
      if (cancelled()) return [];
      const key = propertyAccessKey(access);
      if (hits.has(key)) {
        continue;
      }
      const location = await this.entityMappingManager.resolvePropertyDefinitionInfo(
        document.fileName,
        access.fullPath,
        access.rootSymbol
      );
      if (cancelled()) return [];
      hits.set(key, location
        ? {
            propertyName: location.identity.symbolName,
            componentSlotName: location.identity.componentSlotName,
            typeName: location.runtimeTypeName ?? location.typeName ?? null,
            runtimeTypeName: location.runtimeTypeName ?? null,
            wireTypeName: location.typeName ?? null,
            domains: location.domains,
            persistent: location.persistent,
            defFile: location.defFile,
            defLine: location.line
          }
        : null);
    }

    return [
      ...lenses,
      ...buildPropertyCodeLenses(accesses, access => hits.get(propertyAccessKey(access))).map(
        spec =>
          new vscode.CodeLens(
            new vscode.Range(
              new vscode.Position(spec.access.line, spec.access.character),
              new vscode.Position(
                spec.access.line,
                spec.access.character + spec.access.rootSymbol.length
              )
            ),
            {
              title: spec.title,
              command: KBENGINE_SOURCE_REVEAL_COMMAND,
              arguments: [
                vscode.Uri.file(spec.hit.defFile),
                { selection: createDefinitionSelection(spec.hit.defLine) }
              ]
            }
          )
      )
    ];
  }
}

// batch 134: reverse reference scan for types.xml type declaration lines. One lens per real usage (usage site
// entity.property → persisted table.column); click goes through kbengine.database.open to open the schema document
// and locate the column; above the cap it folds into a count lens; a type with no references shows no lens.
export interface TypesXmlStorageLensSpec {
  line: number;
  character: number;
  title: string;
  target: { entity: string; table: string; column: string } | null;
}

export const TYPE_STORAGE_LENS_LIMIT = 10;

export function buildTypesXmlStorageLensSpecs(
  content: string,
  workspaceRoot: string,
  typesXmlPath = getDefinitionWorkspaceLayout(workspaceRoot).typesXmlPath
): TypesXmlStorageLensSpec[] {
  const document = tryParseDefDocument(content);
  if (!document?.root) {
    return [];
  }

  // IDE-SCH-009: rendering reads only the published aggregate (warm rendering does zero snapshot probing); freshness is
  // carried by the watcher event surface; with no state the read-only surface cold-builds once by itself
  const usageIndex = getTypeStorageUsageIndexReadOnly(workspaceRoot);
  const usagesBySourceLine = typesXmlPath
    ? indexTypeStorageUsageEntries(usageIndex, typesXmlPath)
    : new Map<number, TypeStorageUsage[]>();
  const specs: TypesXmlStorageLensSpec[] = [];
  for (const node of getDirectChildElements(document.root)) {
    const usages = usageIndex.get(node.name) || [];
    const firstLine = getLineNumberAt(document, node.tagStart);
    const lastLine = getLineNumberAt(document, node.closeTagEnd);
    const expandedUsages: TypeStorageUsage[] = [];
    for (let line = firstLine; line <= lastLine; line += 1) {
      expandedUsages.push(...(usagesBySourceLine.get(line) || []));
    }
    const seen = new Set<string>();
    const appendUsage = (title: string, usage: (typeof usages)[number]): void => {
      const key = `${usage.entity}:${usage.table}:${usage.column}`;
      if (seen.has(key) || seen.size >= TYPE_STORAGE_LENS_LIMIT) {
        return;
      }
      seen.add(key);
      const position = getLineCharacterAtOffset(content, content.indexOf(node.name, node.tagStart));
      specs.push({
        line: position.line,
        character: position.character,
        title,
        target: { entity: usage.entity, table: usage.table, column: usage.column }
      });
    };
    for (const usage of usages) {
      appendUsage(`${usage.entity}.${usage.property} → ${usage.table}.${usage.column}`, usage);
    }
    for (const usage of expandedUsages) {
      appendUsage(`字段 · ${usage.entity}.${usage.property} → ${usage.table}.${usage.column}`, usage);
    }
    const totalUsages = new Set([...usages, ...expandedUsages].map(
      usage => `${usage.entity}:${usage.table}:${usage.column}`
    )).size;
    if (totalUsages > TYPE_STORAGE_LENS_LIMIT) {
      const position = getLineCharacterAtOffset(content, content.indexOf(node.name, node.tagStart));
      specs.push({
        line: position.line,
        character: position.character,
        title: `+${totalUsages - TYPE_STORAGE_LENS_LIMIT} 处落库未列出`,
        target: null
      });
    }
  }
  return specs;
}

export class UserTypeSerializationCodeLensProvider implements vscode.CodeLensProvider {
  private readonly onDidChangeCodeLensesEmitter = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.onDidChangeCodeLensesEmitter.event;

  fireConfigurationChanged(): void {
    this.onDidChangeCodeLensesEmitter.fire();
  }

  provideCodeLenses(document: vscode.TextDocument, token?: vscode.CancellationToken): vscode.CodeLens[] {
    if (token?.isCancellationRequested || document.isClosed || !getLanguageFeatureConfig().codeLensUserTypeSerialization) { return []; }
    const workspaceRoot = getWorkspaceRootForDocument(document);
    if (!workspaceRoot) { return []; }
    const source = document.getText();
    // Each lens carries the types.xml declaration (CustomTypeInfo.filePath/line) so a click
    // navigates to the wire FIXED_DICT definition instead of only echoing the title.
    const specs = new Map<string, { line: number; title: string; xmlFile: string; xmlLine: number; typeName: string }>();
    for (const type of getCustomTypeInfos(workspaceRoot)) {
      if (!type.implementedBy || !type.pythonFilePath || type.pythonFilePath.toLowerCase() !== document.fileName.toLowerCase()) { continue; }
      for (const spec of extractUserTypeSerializationLensSpecs(source, type.name, type.implementedBy)) {
        specs.set(`${spec.line}:${spec.title}`, {
          line: spec.line,
          title: spec.title,
          xmlFile: type.filePath,
          xmlLine: type.line,
          typeName: type.name
        });
      }
    }
    return [...specs.values()].map(spec => new vscode.CodeLens(
      new vscode.Range(spec.line, 0, spec.line, 0),
      {
        title: spec.title,
        tooltip: `跳转到 types.xml 中 ${spec.typeName} 的声明`,
        command: 'kbengine.userTypeSerialization.show',
        arguments: [spec.title, spec.xmlFile, spec.xmlLine]
      }
    ));
  }

  dispose(): void {
    this.onDidChangeCodeLensesEmitter.dispose();
  }
}

// IDE-ARC-005: the workspace-wide watcher (invalidate-and-refetch for def/types.xml/entities.xml) has been extracted to the assembly
// module typeStorageIndexWatchers, created/released centrally by the extension; this provider only
// renders lenses and refreshes (fireConfigurationChanged); it no longer builds a second private workspace-wide service.
export class TypesXmlCodeLensProvider implements vscode.CodeLensProvider {
  private readonly onDidChangeCodeLensesEmitter = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.onDidChangeCodeLensesEmitter.event;
  private readonly unsubscribeIndexPublished: () => void;

  constructor() {
    // 2026-10-28 review remediation: cold rendering gets an empty table (the build runs in the background); once built it notifies a re-render
    this.unsubscribeIndexPublished = onTypeStorageUsageIndexPublished(() => {
      this.onDidChangeCodeLensesEmitter.fire();
    });
  }

  // batch 154: the types.xml persistence lens chain gets one independent switch (kbengine.codeLens.typesXml)
  fireConfigurationChanged(): void {
    this.onDidChangeCodeLensesEmitter.fire();
  }

  provideCodeLenses(document: vscode.TextDocument, token?: vscode.CancellationToken): vscode.CodeLens[] {
    // RUST-149 batch 3: synchronous providers must also honor the cancellation token (stop at the entry, produce no lens);
    // same cancelled() convention as rpc/property/mroChain
    const cancelled = () => !!token?.isCancellationRequested || document.isClosed;
    if (cancelled() || !getLanguageFeatureConfig().codeLensTypesXml) {
      return [];
    }
    const workspaceRoot = getWorkspaceRootForDocument(document);
    if (!workspaceRoot) {
      return [];
    }

    return buildTypesXmlStorageLensSpecs(document.getText(), workspaceRoot, document.fileName).map(spec =>
      new vscode.CodeLens(
        new vscode.Range(
          new vscode.Position(spec.line, spec.character),
          new vscode.Position(spec.line, spec.character)
        ),
        spec.target
          ? {
            title: spec.title,
            command: 'kbengine.database.open',
            // AUD-055: the root identity threads through the command arguments, so the target schema document carries the right root and never crosses roots
            arguments: [spec.target.entity, spec.target.table, spec.target.column, workspaceRoot]
          }
          : undefined
      )
    );
  }

  dispose(): void {
    this.unsubscribeIndexPublished();
    this.onDidChangeCodeLensesEmitter.dispose();
  }
}

// MRO-CHAIN (user order 2026-11-18 "derive the execution order of mixin traversal calls"): above a Python method
// def declaration line a "chain N: A → B → C" CodeLens appears -- the method's definers along its own class and each composition root's
// MRO are ordered by execution order (= the real order of for cls in __mro__ traversal / super() relaying,
// pinned by a real python3 run cross-check). The lens appears only with ≥2 definers (a single definer has no ordering to speak of);
// click → QuickPick lists all chain landing spots by execution position; selecting one jumps there. Batch 154 convention: independent switch
// kbengine.codeLens.mroChain。
export class MroChainCodeLensProvider implements vscode.CodeLensProvider {
  private readonly onDidChangeCodeLensesEmitter = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.onDidChangeCodeLensesEmitter.event;

  constructor(private pythonClassIndex: PythonClassIndex) {}

  fireConfigurationChanged(): void {
    this.onDidChangeCodeLensesEmitter.fire();
  }

  async provideCodeLenses(document: vscode.TextDocument, token?: vscode.CancellationToken): Promise<vscode.CodeLens[]> {
    const cancelled = () => !!token?.isCancellationRequested || document.isClosed;
    if (cancelled() || !getLanguageFeatureConfig().codeLensMroChain) {
      return [];
    }
    const lenses: vscode.CodeLens[] = [];
    // One refresh = one document-wide warmup. The index's buffer parse / background
    // scan / on-demand staging are identical for every declaration in this file;
    // doing them per method flooded the scheduler on large files (ITEM_INFO.py)
    // and starved the interactive F12 that follows Alt+<-.
    const refresh = new Map();
    let warmup = true;
    for (const declaration of findPythonMethodDeclarations(document.getText())) {
      if (cancelled()) { return []; }
      const chains = await this.pythonClassIndex.resolveMroMethodChains(
        document.fileName,
        declaration.line,
        declaration.methodName,
        document,
        token,
        undefined,
        warmup,
        refresh
      );
      warmup = false;
      if (cancelled()) { return []; }
      if (!hasMroChainToPresent(chains)) {
        continue;
      }
      lenses.push(
        new vscode.CodeLens(
          new vscode.Range(
            new vscode.Position(declaration.line, declaration.character),
            new vscode.Position(declaration.line, declaration.character + declaration.methodName.length)
          ),
          {
            title: formatMroChainTitle(chains),
            command: MRO_CHAIN_COMMAND,
            arguments: [chains]
          }
        )
      );
    }
    return cancelled() ? [] : lenses;
  }
}

/** MRO-CHAIN chain reveal: QuickPick lists all chain landing spots by execution position; selecting one opens the target line via
 * kbengine.source.reveal (batch 159 forced-scroll semantics) */
export async function revealMroChainCommand(chains: unknown): Promise<void> {
  const list = Array.isArray(chains) ? chains as MroMethodChain[] : [];
  const items = chainPickShapes(list);
  if (items.length === 0) {
    return;
  }
  const picked = await vscode.window.showQuickPick(items, {
    placeHolder: 'MRO 执行链(序号=执行位次,自上而下依次执行)'
  });
  if (!picked) {
    return;
  }
  await vscode.commands.executeCommand(
    KBENGINE_SOURCE_REVEAL_COMMAND,
    vscode.Uri.file(picked.filePath),
    { selection: createDefinitionSelection(picked.line + 1) }
  );
}

// CREATE-SITE-001 (user order 2026-12-10 "KBEngine.createEntity('Swim', ...) the first argument is a
// string but should correspond to class Swim(KBEngine.Entity) — implement the jump and a CodeLens hint"):
// on the entityType string literal of the creation-call family (kbeModuleIndex CREATE family, first
// argument) show `创建实体 Swim → Hero.def:1` — the resolved .def first / entity script class second
// (same registration semantics as the entity-create definition layer); click reveals the landing.
// An unregistered entity type gets `创建实体 X · 未注册` with NO command (honest miss mirror, no fake
// click). Pure discovery/resolution lives in backend/entityCreateCallSites.ts (shared with the
// definition layer); this class is presentation only. Batch 154 convention: independent switch
// kbengine.codeLens.entityCreate.
export class EntityCreateCodeLensProvider implements vscode.CodeLensProvider {
  private readonly onDidChangeCodeLensesEmitter = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.onDidChangeCodeLensesEmitter.event;

  fireConfigurationChanged(): void {
    this.onDidChangeCodeLensesEmitter.fire();
  }

  async provideCodeLenses(document: vscode.TextDocument, token?: vscode.CancellationToken): Promise<vscode.CodeLens[]> {
    const cancelled = () => !!token?.isCancellationRequested || document.isClosed;
    if (cancelled() || !getLanguageFeatureConfig().codeLensEntityCreate) {
      return [];
    }
    if (!document.fileName.toLowerCase().endsWith('.py') && document.languageId !== 'python') {
      return [];
    }
    // One document-wide scan for the whole call-site family (cheap regex + lexical mask);
    // resolution is per distinct entityType and memoized — several call sites may create
    // the same type in one file.
    const sites = findEntityCreateCallSites(document.getText());
    if (sites.length === 0) {
      return [];
    }
    const targets = new Map<string, ReturnType<typeof resolveEntityCreateTargets>>();
    const lenses: vscode.CodeLens[] = [];
    for (const site of sites) {
      if (cancelled()) { return []; }
      let target = targets.get(site.entityType);
      if (target === undefined) {
        target = resolveEntityCreateTargets(site.entityType, document);
        targets.set(site.entityType, target);
      }
      const range = new vscode.Range(
        new vscode.Position(site.line, site.character),
        new vscode.Position(site.line, site.character + site.length)
      );
      if (target.length > 0) {
        // Both registration faces get their own lens (def first, script class
        // second — user order 2026-12-12: createEntity jumped to def only, the class face was missing)
        for (const landing of target) {
          lenses.push(new vscode.CodeLens(range, {
            title: formatEntityCreateLensTitle(site.entityType, landing),
            command: KBENGINE_SOURCE_REVEAL_COMMAND,
            arguments: [
              vscode.Uri.file(landing.filePath),
              { selection: createDefinitionSelection(landing.line + 1) }
            ]
          }));
        }
      } else {
        // Unregistered: a miss mirror whose click EXPLAINS the miss (not a dead jump target)
        lenses.push(new vscode.CodeLens(range, {
          title: formatEntityCreateMissTitle(site.entityType),
          command: ENTITY_CREATE_MISS_COMMAND,
          arguments: [site.entityType]
        }));
      }
    }
    return cancelled() ? [] : lenses;
  }
}

/** CREATE-SITE-001 miss-mirror click: explain the unregistered entityType (no jump target exists) */
export async function revealEntityCreateMissCommand(entityType: unknown): Promise<void> {
  const name = typeof entityType === 'string' ? entityType : '';
  await vscode.window.showInformationMessage(
    `创建实体 ${name} · 未注册:entity_defs 下无 ${name}.def,scripts/{base,cell,client} 下无 ${name}.py(entities.xml 亦无注册)`
  );
}
