import { prioritizeInteraction } from '../backend/hostResponsiveness';
// KODE-ARCH-001 pure-move split from src/languageProviders.ts (zero behavior change).
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { readFileSyncUtf8Recorded } from '../backend/fileReadMetrics';
import { parsePythonFile, isPythonCodePosition } from '../backend/pythonClassIndex';
import { DefElementNode, getLineNumberAt } from '../backend/defParser';
import { EntityMappingManager, EntityMethodSection } from '../entityMapping';
import { provideTypesXmlReferences } from '../typesXmlReferences';
import { provideAliasXmlReferences } from './aliasAssist';
import { provideDefSymbolReferences } from '../defSymbolReferences';
import { looksLikeEntityName } from './navigation';
import { PYTHON_RECEIVER_BY_SECTION, getPythonReceiverCallAtPosition, getPythonSelfAccessAtPosition } from '../backend/pythonLanguageUtils';
import type { PythonReceiverCall } from '../backend/pythonLanguageUtils';
import { GlobalDataDictIndex, isKeyInsideLineComment } from '../globalDataIndex';
import { DEF_SYMBOL_SECTIONS, METHOD_SECTIONS, elementFullRange, elementTagRange, getLanguageFeatureConfig, parseDefAst, toSectionName } from './shared';
import { findDefSymbolInfo, lspFaceToVscodeLocation } from './navigation';
import { resolveDataDictSitesAtPosition, resolveSpaceDataSitesAtPosition } from './pythonDefinition';
import { isSpaceDataIndexEnabled } from '../spaceDataIndex';
import { createSelectionRange } from './callHierarchy';
import { cellScriptRoleAndEntity, collectCellDataDefUniverseWithCategory, fetchCellDataKeys } from '../backend/cellDataCompletion';
import { cellDataKeyAccessAtPosition, isCellDataKeyInsideLineComment, scanCellDataKeyAccesses } from '../backend/cellDataKeyAccess';
import { findEntityScriptFile, findDefinitionFileByCategory } from '../definitionWorkspace';
import { collectEntityCreateCallSitesForType } from '../backend/entityCreateCallSites';
import { buildDefProcessBreadcrumb } from '../backend/processOwnershipLens';
import { serveDocumentSymbolsFromRust, serveReferencesFromRust, serveWorkspaceSymbolsFromRust } from '../backend/kodeCoreShadowFaces';
import type { LspDocumentSymbolFace, ReferencesServeFace } from '../backend/kodeCoreShadowFaces';

/**
 * Rust segment symbol kind string face → vscode.SymbolKind (projection detail, protocol numeric mapping).
 * Lazy function rather than a module-level table: module scope must not touch the vscode API (UMD runtime
 * require leak, bundle load goes red immediately).
 */
function symbolKindByName(kind: LspDocumentSymbolFace['kind']): vscode.SymbolKind {
  switch (kind) {
    case 'Struct':
      return vscode.SymbolKind.Struct;
    case 'Class':
      return vscode.SymbolKind.Class;
    case 'Field':
      return vscode.SymbolKind.Field;
    default:
      return vscode.SymbolKind.Method;
  }
}
/**
 * IDE-NAV-001: def-native reference query entry (Shift+F12). Reference results reuse the unified symbol
 * identity — exactly the same chain as the call-hierarchy prepare (findDefSymbolInfo →
 * resolveDefinitionSymbolAtPosition → resolveMethodImplementationByIdentity),
 * after resolving to the python implementation, call sites come out via getIncomingPythonMethodCalls, no separate
 * name search. This batch covers the method segment; property self access (NAV-002) and receiver RPC
 * (NAV-003) extend the reference collection face in later batches.
 */
/**
 * RUST-138 batch 3 wiring, batch 4 switches the semantic filter face: Rust service shell for the corpus reference
 * position face (consumed at two places, types.xml face + def corpus face). Three answer states, consumers branch on them:
 * locations (Rust authoritative hits) → list of vscode.Location (uri canonical path, zero-width site positions);
 * none (Rust authoritative null: symbol unresolvable/all sites semantically filtered) → honest null, **no fall back**
 * to the existing TS implementation — the TS fallback would re-add same-name syntactic sites (Shadow/Dangling), exactly the noise
 * batch 4's ruling "switch to Rust first, discover issues via tests" set out to kill (2026-11-21);
 * unavailable (not on the service track/non-corpus document/budget timeout/cancel/failure/malformed) → fall back to the existing TS implementation.
 * Cancellation probing goes through the token (50ms polling inside the budget shell).
 */
async function rustReferenceLocations(
  document: vscode.TextDocument,
  position: vscode.Position,
  includeDeclaration: boolean,
  token?: vscode.CancellationToken
): Promise<ReferencesServeFace> {
  return serveReferencesFromRust(
    document,
    { line: position.line, character: position.character },
    includeDeclaration,
    () => token?.isCancellationRequested === true
  );
}

/** Rust authoritative hit face → vscode.Location[]; both authorities' empty state returns null meaning "no reference positions" */
function authoritativeLocations(face: ReferencesServeFace): vscode.Location[] | null {
  return face.kind === 'locations' ? face.locations.map(lspFaceToVscodeLocation) : null;
}

export class KBEngineReferencesProvider implements vscode.ReferenceProvider {
  constructor(
    private entityMappingManager: EntityMappingManager,
    // GLOBDATA-001: data dict key index (singleton); the python document branch queries the same key family's full write+read positions
    private dataDictIndex?: GlobalDataDictIndex
  ) {}

  async provideReferences(
    document: vscode.TextDocument,
    position: vscode.Position,
    context: vscode.ReferenceContext,
    token?: vscode.CancellationToken
  ): Promise<vscode.Location[] | null> {
    if (token?.isCancellationRequested) { return null; }
    prioritizeInteraction();
    // GLOBDATA-001: python document — when the landing position sits on a data dict key expression, return the same key family's
    // full write+read positions (including itself); not on a key or the index not assembled → hand back null (no .def face).
    if (document.languageId === 'python' || document.fileName.toLowerCase().endsWith('.py')) {
      // A real self member cannot be a quoted data key. Only take this
      // shortcut in code, leaving strings and comments to their own providers.
      const sourceLine = document.lineAt(position.line).text;
      const member = getPythonSelfAccessAtPosition(sourceLine, position.character);
      if (member && isPythonCodePosition(document.getText(), position.line, position.character)) {
        if (!member.fullPath.includes('.')) {
          return this.providePythonPropertyReferences(document, position, context.includeDeclaration === true, token, true);
        }
        const call = getLanguageFeatureConfig().entityReceiverSections
          && getPythonReceiverCallAtPosition(sourceLine, position.character);
        if (call) {
          return this.providePythonReceiverCallReferences(document, position, call, context.includeDeclaration === true, token);
        }
      }
      // CREATE-SITE-001 reverse face: references from an entity class declaration. When the cursor
      // sits on the name of a `class <Name>(...)` declaration line, list every entityType-literal
      // call site of the KBEngine.<api>(entityType) family whose literal matches <Name>.
      // Non-class-name positions (and empty result) hand back to the chain below honestly.
      if (getLanguageFeatureConfig().referencesEntityCreate) {
        const classRange = document.getWordRangeAtPosition(position, /\w+/);
        if (classRange) {
          const className = document.getText(classRange);
          const isClassDecl = looksLikeEntityName(className)
            && new RegExp(`^class\\s+${className}\\b`).test(document.lineAt(position.line).text);
          if (isClassDecl) {
            const createSites = await collectEntityCreateCallSitesForType(className, token);
            if (createSites.length > 0) {
              const locations: vscode.Location[] = [];
              if (context.includeDeclaration === true) {
                locations.push(new vscode.Location(document.uri, classRange));
              }
              for (const site of createSites) {
                locations.push(new vscode.Location(
                  vscode.Uri.file(site.filePath),
                  new vscode.Range(
                    new vscode.Position(site.line, site.character),
                    new vscode.Position(site.line, site.character + site.length)
                  )
                ));
              }
              return locations;
            }
          }
        }
      }
      const hit = await resolveDataDictSitesAtPosition(this.dataDictIndex, document, position, token);
      if (hit && !isKeyInsideLineComment(document.lineAt(position.line).text, hit.access.keyStart)) {
        return hit.sites.map(site =>
          new vscode.Location(
            vscode.Uri.file(site.file),
            new vscode.Position(site.line, site.keyStart)
          ));
      }
      // KSEM-DATA-06: spaceData key Shift+F12 → all sites of the same (spaceID, key) family
      // (set/get/del, including itself). The lexical mask already strips comment/string pseudo-calls in the pure core;
      // dynamic spaceID/non-literal keys build no family and list nothing (dynamic spaces are not merged).
      if (isSpaceDataIndexEnabled()) {
        const spaceHit = await resolveSpaceDataSitesAtPosition(document, position, token);
        if (spaceHit) {
          return spaceHit.sites.map(site =>
            new vscode.Location(
              vscode.Uri.file(site.file),
              new vscode.Position(site.line, site.keyStart)
            ));
        }
      }
      // KSEM-CELL-05: cellData string key Shift+F12 → inside the current entity's scripts (cell/base
      // faces) all literal access points of the same key (including itself). Entity identity isolation: scan only the current entity's
      // own scripts, no cross-entity/mixing in of unrelated entities; unknown key (absent from the key universe) → hand back to
      // the property chain below (honest, no fabricated declaration); built-in keys are engine self-seeded faces, same-key
      // accesses in scripts can still be listed (the reference face is honest).
      const cellRefLine = document.lineAt(position.line).text;
      const cellRefHit = cellDataKeyAccessAtPosition(cellRefLine, position.character);
      if (cellRefHit && !isCellDataKeyInsideLineComment(cellRefLine, cellRefHit.keyStart)) {
        const cellRole = cellScriptRoleAndEntity(document.fileName);
        if (cellRole) {
          const cellDefs = collectCellDataDefUniverseWithCategory(cellRole.entity, (name, category) => {
            const filePath = findDefinitionFileByCategory(name, category, document);
            if (!filePath) {
              return null;
            }
            try {
              // goes through the shared raw-text cache bookkeeping entry (2026-11-24 cache closure batch): the cellData def full set shares raw text with types.xml/definition chains
              return readFileSyncUtf8Recorded(filePath);
            } catch {
              return null; // read failure = absent contribution, no guessing
            }
          });
          const cellKeys = await fetchCellDataKeys(cellRole.entity, cellDefs);
          if (token?.isCancellationRequested) {
            return null;
          }
          if (cellKeys && cellKeys.some(entry => entry.key === cellRefHit.key)) {
            const scriptPath = findEntityScriptFile(cellRole.entity, cellRole.role, document);
            if (scriptPath) {
              const sameFile = path.resolve(scriptPath) === path.resolve(document.fileName);
              let scriptText: string | null;
              if (sameFile) {
                scriptText = document.getText();
              } else {
                try {
                  scriptText = readFileSyncUtf8Recorded(scriptPath);
                } catch {
                  scriptText = null;
                }
              }
              if (scriptText !== null) {
                const sites = scanCellDataKeyAccesses(scriptText);
                return sites
                  .filter(site => site.key === cellRefHit.key)
                  .map(site =>
                    new vscode.Location(
                      vscode.Uri.file(scriptPath),
                      new vscode.Position(site.line, site.keyStart)
                    ));
              }
            }
          }
        }
      }
      // IDE-REF-003: references on self.<seg>.<rpc>( call sites (Shift+F12 /
      // Shift+Alt+F12) — same contract as the F12 layer-0 receiver-section gate:
      // resolve the matching section's def declaration plus every provable
      // same-segment call site inside the owner-registered files; section gate
      // off or def unresolved -> fall through to the property chain below.
      if (getLanguageFeatureConfig().entityReceiverSections) {
        const receiverCall = getPythonReceiverCallAtPosition(
          document.lineAt(position.line).text,
          position.character
        );
        if (receiverCall) {
          return this.providePythonReceiverCallReferences(
            document,
            position,
            receiverCall,
            context.includeDeclaration === true,
            token
          );
        }
      }
      // 2026-11-04 user feedback: py-side self.<property> Shift+F12 (including Shift+Alt+F12,
      // same ReferenceProvider) previously returned null unconditionally — add the def declaration + py usage sites;
      // non-self property access/unresolved def ownership → honest null (caller contract).
      return this.providePythonPropertyReferences(
        document,
        position,
        context.includeDeclaration === true,
        token
      );
    }
    // IDE-NAV-017: types.xml symbol reference query (Shift+F12) — when the cursor is on a type symbol
    // return usage sites of workspace .def/<Type>/<Arg>/<of> values and reference positions inside types.xml;
    // not on a type symbol/empty result → honest null (caller contract).
    if (document.fileName.endsWith('types.xml')) {
      const rustFace = await rustReferenceLocations(
        document,
        position,
        context.includeDeclaration === true,
        token
      );
      const rustLocations = authoritativeLocations(rustFace);
      if (rustLocations !== null) {
        return rustLocations;
      }
      // RUST-138 batch 4: Rust authoritative null (symbol unresolvable/all sites semantically filtered) does not fall back to TS
      // to re-add same-name syntactic sites — Shadow/Dangling are no longer listed (2026-11-21 user ruling).
      if (rustFace.kind === 'none') {
        return null;
      }
      return provideTypesXmlReferences(document, position, token);
    }
    // IDE-REF-005: references on an entities.xml entity registration name —
    // the resolved same-assets-root registration face (def declaration +
    // registered owner scripts); unresolved names return null honestly and a
    // cross-root same-name registration never substitutes.
    if (document.fileName.endsWith('entities.xml')) {
      const range = document.getWordRangeAtPosition(position, /\w+/);
      if (!range) {
        return null;
      }
      return this.provideEntitiesXmlReferences(
        document, position, document.getText(range), context.includeDeclaration === true, token
      );
    }
    // IDE-REF-006: references on an alias.xml alias declaration name — use
    // sites bound to that declaration (later same-file entry targets + the
    // same-assets-root def <Type>/<Arg>/<of> value sites); cross-root
    // same-name aliases never mix in.
    if (document.fileName.endsWith('alias.xml')) {
      return provideAliasXmlReferences(
        document, position, context.includeDeclaration === true, token
      );
    }
    if (
      document.languageId !== 'kbengine-def' &&
      !document.fileName.toLowerCase().endsWith('.def')
    ) {
      return null;
    }
    const range = document.getWordRangeAtPosition(position, /\w+/);
    if (!range) {
      return null;
    }
    const word = document.getText(range);
    const symbolInfo = findDefSymbolInfo(document, position, word);
    if (!symbolInfo) {
      // IDE-NAV-018: type/entity/interface names are not in the Properties/method segments, findDefSymbolInfo
      // does not recognize them (returns null) — RUST-138 batch 3: first try the Rust corpus reference position face (Type/
      // Parent/Interface three target kinds); after batch 4's semantic filter face there are three states: authoritative hit used as is, authoritative
      // null (null does not fall back to TS — the TS fallback would re-add Shadow/Dangling same-name syntactic sites, 2026-11-21
      // user ruling: no longer re-added), unavailable falls back to the existing defSymbolReferences chain.
      const rustFace = await rustReferenceLocations(
        document,
        position,
        context.includeDeclaration === true,
        token
      );
      const rustLocations = authoritativeLocations(rustFace);
      if (rustLocations !== null) {
        return rustLocations;
      }
      // RUST-138 batch 4 revision (2026-11-27 real-machine regression: words whose def corpus semantic face is always none were
      // intercepted): the Rust corpus face only covers the three target kinds Type/Parent/Interface; Components/
      // DetailLevels and other segment symbols findDefSymbolInfo does not recognize → they fall into this branch, and
      // the rust face is always none for them — "out of face" was mistaken for "authoritatively no references", the existing TS
      // chain (defSymbolReferences has its own coverage for aliases/components etc.) was short-circuited entirely = the real-machine
      // perception that the def index is "broken". Fix: none is authoritative-empty only for the three target kinds; out-of-face words fall back to the TS chain,
      // which judges empty honestly itself (the 2026-11-21 ruling "no re-adding same-name syntactic sites" still holds:
      // defSymbolReferences internally never produces same-name syntactic sites, Shadow/Dangling do not flow back).
      if (rustFace.kind === 'none' && looksLikeEntityName(word)) {
        return null;
      }
      return provideDefSymbolReferences(
        document,
        position,
        context.includeDeclaration === true,
        token
      );
    }
    // References API supplement: includeDeclaration governs "whether the exact declaration (the symbol's
    // name range inside the def) counts into the result" — true prepends the declaration, false omits it; implementations (Python def)
    // and call sites never count as declarations. The declaration lives in the def document, reference positions in .py, naturally no duplicates.
    const declarationLocation = new vscode.Location(document.uri, range);
    const includeDeclaration = context.includeDeclaration === true;
    // IDE-NAV-002: property segment self access — ownership decided by the owner registration face
    // (getIncomingPythonPropertyAccesses scans only this def's owner file),
    // unrelated entities' same-name properties do not come in; method calls without a bracket are not asserted, not mixed in.
    if (symbolInfo.section === 'Properties') {
      const accesses = await this.entityMappingManager.getIncomingPythonPropertyAccesses(
        document.fileName,
        symbolInfo.symbolNode.name,
        token
      );
      if (token?.isCancellationRequested) {
        return null;
      }
      // IDE-REF-004: foreign resolved-receiver accesses join the result — only
      // annotation-provable receivers (typed param/variable naming this def's
      // entity, same assets root); unknown receivers and unrelated same-name
      // properties never enter the deterministic result.
      const foreign = await this.entityMappingManager.getIncomingPythonResolvedReceiverAccesses(
        document.fileName,
        symbolInfo.symbolNode.name,
        token
      );
      if (token?.isCancellationRequested) {
        return null;
      }
      const seen = new Set<string>();
      const locations: vscode.Location[] = [];
      for (const access of [...accesses, ...foreign]) {
        const key = `${access.filePath}\u0000${access.line}\u0000${access.character}`;
        if (seen.has(key)) { continue; }
        seen.add(key);
        locations.push(new vscode.Location(
          vscode.Uri.file(access.filePath),
          createSelectionRange(access.line, access.character, symbolInfo.symbolNode.name)
        ));
      }
      return includeDeclaration ? [declarationLocation, ...locations] : locations;
    }
    if (!METHOD_SECTIONS.has(symbolInfo.section)) {
      return null;
    }
    const ast = parseDefAst(document);
    if (!ast) {
      return null;
    }
    const identity = await this.entityMappingManager.resolveDefinitionSymbolAtPosition(
      document.fileName,
      getLineNumberAt(ast, symbolInfo.symbolNode.tagStart),
      symbolInfo.symbolNode.name,
      symbolInfo.section as EntityMethodSection
    );
    if (!identity || token?.isCancellationRequested) {
      return null;
    }
    const implementation =
      await this.entityMappingManager.resolveMethodImplementationByIdentity(identity);
    if (token?.isCancellationRequested) {
      return null;
    }
    // IDE-NAV-003: receiver RPC calls collected per segment — CellMethods matches self.cell.X(,
    // BaseMethods matches self.base.X(, ClientMethods matches self.client.X(, same-name methods
    // never cross segments; pure declaration methods (no python implementation) also have a receiver reference face.
    const receiver =
      PYTHON_RECEIVER_BY_SECTION[symbolInfo.section as EntityMethodSection];
    const receiverCalls = receiver
      ? await this.entityMappingManager.getIncomingPythonReceiverCalls(
          document.fileName,
          symbolInfo.symbolNode.name,
          receiver,
          token
        )
      : [];
    if (token?.isCancellationRequested) {
      return null;
    }
    const receiverLocations = receiverCalls.map(call =>
      new vscode.Location(
        vscode.Uri.file(call.filePath),
        createSelectionRange(call.line, call.character, symbolInfo.symbolNode.name)
      ));
    if (!implementation) {
      if (receiverLocations.length > 0) {
        return includeDeclaration ? [declarationLocation, ...receiverLocations] : receiverLocations;
      }
      // no implementation and no calls: with includeDeclaration=true the declaration itself is still a valid reference position.
      return includeDeclaration ? [declarationLocation] : null;
    }
    const calls = await this.entityMappingManager.getIncomingPythonMethodCalls(
      implementation.filePath,
      symbolInfo.symbolNode.name,
      token
    );
    if (token?.isCancellationRequested) {
      return null;
    }
    const locations = [
      ...calls.map(call =>
        new vscode.Location(
          vscode.Uri.file(call.caller.filePath),
          createSelectionRange(call.callLine, call.callCharacter, symbolInfo.symbolNode.name)
        )),
      ...receiverLocations
    ];
    return includeDeclaration ? [declarationLocation, ...locations] : locations;
  }

  /**
   * IDE-REF-003: references on a Python receiver RPC call site. With the cursor
   * on the method-name segment of self.cell.X( / self.base.X( / self.client.X(,
   * resolve the matching section's def declaration through the same probe order
   * as the F12 layer-0 gate (class-level probe, then file-level); call sites
   * reuse getIncomingPythonReceiverCalls (owner-registration scope + receiver
   * segment double gate: non-call forms without parens are excluded, same-name
   * calls on other segments or other entities never cross accounts). Def
   * unresolved -> null (caller falls back to the property chain, which returns
   * null for dotted paths all the same).
   */
  private async providePythonReceiverCallReferences(
    document: vscode.TextDocument,
    position: vscode.Position,
    receiverCall: PythonReceiverCall,
    includeDeclaration: boolean,
    token?: vscode.CancellationToken
  ): Promise<vscode.Location[] | null> {
    if (token?.isCancellationRequested) { return null; }
    const probes: Array<() => Promise<{ defFile: string; line: number } | null>> = [];
    const enclosing = enclosingPythonClassAt(document, position.line);
    if (enclosing) {
      probes.push(() =>
        this.entityMappingManager.resolveMethodDefinitionForClass(
          enclosing,
          receiverCall.methodName,
          receiverCall.section,
          document.fileName
        ));
    }
    probes.push(() =>
      this.entityMappingManager.resolveMethodDefinition(
        document.fileName,
        receiverCall.methodName,
        receiverCall.section
      ));
    let hit: { defFile: string; line: number } | null = null;
    for (const probe of probes) {
      try {
        hit = await probe();
      } catch {
        hit = null;
      }
      if (hit || token?.isCancellationRequested) { break; }
    }
    if (!hit || token?.isCancellationRequested) { return null; }
    const calls = await this.entityMappingManager.getIncomingPythonReceiverCalls(
      hit.defFile,
      receiverCall.methodName,
      receiverCall.receiver,
      token
    );
    if (token?.isCancellationRequested) { return null; }
    const locations = calls.map(call => new vscode.Location(
      vscode.Uri.file(call.filePath),
      createSelectionRange(call.line, call.character, receiverCall.methodName)
    ));
    if (includeDeclaration) {
      locations.unshift(
        new vscode.Location(vscode.Uri.file(hit.defFile), new vscode.Position(hit.line - 1, 0))
      );
    }
    return locations;
  }

  /**
   * IDE-REF-005: entities.xml entity-name references. The resolved
   * registration (same assets root only) supplies the def declaration and the
   * registered owner script files; includeDeclaration prepends the cursor
   * document's registration-name range. Unresolved name -> honest null.
   * CREATE-SITE-001 reverse face merges in every entityType-literal call site
   * of the same name (deduped against the registration anchors by
   * filePath + line + character).
   */
  private async provideEntitiesXmlReferences(
    document: vscode.TextDocument,
    position: vscode.Position,
    entityName: string,
    includeDeclaration: boolean,
    token?: vscode.CancellationToken
  ): Promise<vscode.Location[] | null> {
    const registration = await this.entityMappingManager.getResolvedEntityRegistration(
      document.fileName,
      entityName
    );
    if (!registration) { return null; }
    const locations: vscode.Location[] = [];
    if (includeDeclaration) {
      const range = document.getWordRangeAtPosition(position, /\w+/);
      if (range) {
        locations.push(new vscode.Location(document.uri, range));
      }
    }
    locations.push(
      new vscode.Location(
        vscode.Uri.file(registration.defFile),
        new vscode.Position(0, 0)
      )
    );
    for (const pythonFile of registration.pythonFiles) {
      locations.push(
        new vscode.Location(vscode.Uri.file(pythonFile), new vscode.Position(0, 0))
      );
    }
    if (getLanguageFeatureConfig().referencesEntityCreate) {
      const seen = new Set(locations.map(location =>
        `${location.uri.fsPath}|${location.range.start.line}|${location.range.start.character}`
      ));
      const createSites = await collectEntityCreateCallSitesForType(entityName, token);
      for (const site of createSites) {
        const key = `${site.filePath}|${site.line}|${site.character}`;
        if (seen.has(key)) { continue; }
        seen.add(key);
        locations.push(new vscode.Location(
          vscode.Uri.file(site.filePath),
          new vscode.Range(
            new vscode.Position(site.line, site.character),
            new vscode.Position(site.line, site.character + site.length)
          )
        ));
      }
    }
    return locations;
  }

  /**
   * 2026-11-04 user feedback: py-side self.<property> reference collection (Shift+F12 / Shift+Alt+F12,
   * same ReferenceProvider). When the cursor lands on a simple self.<prop> (single segment), resolve property ownership with the
   * same probe as F12 layer 1 (object-level→file-level), and on hit return the def property declaration line
   * (includeDeclaration) plus all self.<prop> usages in the owner file; not on a self property
   * access/unresolved ownership → honest null (caller contract).
   */
  private async providePythonPropertyReferences(
    document: vscode.TextDocument,
    position: vscode.Position,
    includeDeclaration: boolean,
    token?: vscode.CancellationToken,
    knownCode = false
  ): Promise<vscode.Location[] | null> {
    if (token?.isCancellationRequested) { return null; }
    // same rule as the F12 layer: pseudo self accesses inside comments/strings are not property references (4546 guard)
    if (!knownCode && !isPythonCodePosition(document.getText(), position.line, position.character)) { return null; }
    const access = getPythonSelfAccessAtPosition(
      document.lineAt(position.line).text,
      position.character
    );
    if (!access) { return null; }
    // only simple self.<prop> (single segment) is accepted; receiver segments (self.cell.x etc.) hand back to the method/receiver face
    if (access.fullPath.includes('.')) { return null; }
    // object-level (class granularity) probe first, file-level fallback (same rule as F12 layer 1).
    let hit: { defFile: string; line: number } | null = null;
    const enclosing = enclosingPythonClassAt(document, position.line);
    if (enclosing) {
      try {
        hit = await this.entityMappingManager.resolvePropertyDefinitionForClass(
          enclosing,
          access.fullPath,
          access.rootSymbol,
          document.fileName
        );
      } catch {
        hit = null;
      }
    }
    if (!hit) {
      try {
        hit = await this.entityMappingManager.resolvePropertyDefinition(
          document.fileName,
          access.fullPath,
          access.rootSymbol
        );
      } catch {
        return null;
      }
    }
    if (!hit || token?.isCancellationRequested) { return null; }
    const accesses = await this.entityMappingManager.getIncomingPythonPropertyAccesses(
      hit.defFile,
      access.currentSymbol,
      token
    );
    if (token?.isCancellationRequested) { return null; }
    const locations = accesses.map(accessSite =>
      new vscode.Location(
        vscode.Uri.file(accessSite.filePath),
        createSelectionRange(accessSite.line, accessSite.character, access.currentSymbol)
      ));
    if (includeDeclaration) {
      locations.unshift(
        new vscode.Location(vscode.Uri.file(hit.defFile), new vscode.Position(hit.line - 1, 0))
      );
    }
    return locations.length ? locations : null;
  }
}

/** The innermost Python class name at the cursor (for the object-level probe); resolution failure → undefined */
export function enclosingPythonClassAt(document: vscode.TextDocument, line: number): string | undefined {
  try {
    const parsed = parsePythonFile(document.getText(), document.fileName);
    return parsed.classes
      .filter(cls => line >= cls.startLine && line < cls.endLine)
      .sort((left, right) => right.startLine - left.startLine)[0]?.name;
  } catch {
    return undefined;
  }
}

/**
 * IDE-NAV-005: def document symbols (Outline): Properties/the three method segments act as containers
 * (Properties=Struct, method segments=Class), declarations inside segments act as child symbols (property=Field, method=
 * Method). Exact ranges: range=the element's full span (open tag to close tag, selfClosing to the open
 * tag tail), selectionRange=the open-tag span holding the name (⊆ range); only present segments are emitted,
 * non-symbol segments (Parent/Interfaces/Components/Volatile) stay out of the Outline.
 *
 * PROC-BREADCRUMB-001 (2026-11-18): when a method segment is present, a synthetic root node is inserted at the head
 * "entity name · full process segment list" (Namespace, the anchor segment with ▸ ranked first), the original segment symbols are absorbed as
 * a subtree after their children (Outline/breadcrumb single source shown together); children prefix=non-anchor
 * process segments (Event), anchor=the corresponding def block of this file (an honest degradation for cross-file
 * jumps where DocumentSymbol has no command face), detail carries the peer py path and openCell/openBase hints.
 */
export class KBEngineDocumentSymbolProvider implements vscode.DocumentSymbolProvider {
  async provideDocumentSymbols(
    document: vscode.TextDocument,
    token?: vscode.CancellationToken
  ): Promise<vscode.DocumentSymbol[] | null> {
    const ast = parseDefAst(document);
    if (!ast || !ast.root) {
      return null;
    }
    // RUST-139 batch 3 wiring: the segment symbol face goes to Rust first (kode-server
    // textDocument/documentSymbol); on hit use it, on miss (null=not on the service track/document
    // not indexed/no parse root/any failure) fall back to the existing TS point-by-point implementation (isomorphic rule). The breadcrumb synthetic root
    // remains the TS projection layer's duty (the Rust face never contains a synthetic root).
    const rustSections = await serveDocumentSymbolsFromRust(
      document,
      () => token?.isCancellationRequested === true
    );
    const { symbols, methodSections } =
      rustSections !== null
        ? rustSectionSymbols(document, rustSections)
        : tsSectionSymbols(document, ast.root);
    const breadcrumb = buildDefProcessBreadcrumb(
      document.fileName,
      methodSections,
      candidate => fs.existsSync(candidate)
    );
    if (!breadcrumb) {
      return symbols;
    }
    const fileHead = new vscode.Range(new vscode.Position(0, 0), new vscode.Position(0, 0));
    // whole-document ranges converted via positionAt (real API and test double share the face; lineCount double missing)
    const fullDocument = new vscode.Range(
      new vscode.Position(0, 0),
      document.positionAt(document.getText().length)
    );
    const root = new vscode.DocumentSymbol(
      breadcrumb.name,
      `进程段全列:${breadcrumb.processes.join(' · ')}(▸=锚定段=文档序首段)。
子节点=非锚定进程段:点击跳本文件对应区块;对端实现文件与 base↔cell 快捷
键切换(ctrl+alt+shift+b/c=kbengine.processOwnership.openCell/openBase)见各子节点 detail。`,
      vscode.SymbolKind.Namespace,
      fullDocument,
      fileHead
    );
    root.children = [
      ...breadcrumb.children.map(child => {
        const anchorRange = child.anchor
          ? new vscode.Range(
              new vscode.Position(child.anchor.startLine, 0),
              new vscode.Position(child.anchor.endLine, 0)
            )
          : fullDocument;
        return new vscode.DocumentSymbol(
          child.process,
          child.section
            ? `${child.process} 段区块在本文件(${child.section});对端实现:${
                child.siblingPath ?? '未找到同名 py 文件'
              };base↔cell 可用快捷键 ctrl+alt+shift+b/c 切换`
            : child.siblingPath ?? '',
          vscode.SymbolKind.Event,
          anchorRange,
          anchorRange
        );
      }),
      ...symbols
    ];
    return [root];
  }
}

/** Segment symbol assembly product: Outline segment symbols + method segment span ledger (for breadcrumbs) */
interface DefSectionSymbols {
  symbols: vscode.DocumentSymbol[];
  methodSections: Array<{ section: string; startLine: number; endLine: number }>;
}

/** TS point-by-point implementation: ast segment containers + direct members inside segments (IDE-NAV-005 original rule) */
function tsSectionSymbols(document: vscode.TextDocument, root: DefElementNode): DefSectionSymbols {
  const symbols: vscode.DocumentSymbol[] = [];
  const methodSections: DefSectionSymbols['methodSections'] = [];
  for (const child of root.children) {
    if (child.kind !== 'element') {
      continue;
    }
    const sectionName = toSectionName(child.name);
    if (!sectionName || !DEF_SYMBOL_SECTIONS.has(sectionName)) {
      continue;
    }
    const isProperties = sectionName === 'Properties';
    const fullRange = elementFullRange(document, child);
    if (!isProperties) {
      methodSections.push({
        section: sectionName,
        startLine: fullRange.start.line,
        endLine: fullRange.end.line
      });
    }
    const sectionSymbol = new vscode.DocumentSymbol(
      sectionName,
      '',
      isProperties ? vscode.SymbolKind.Struct : vscode.SymbolKind.Class,
      fullRange,
      elementTagRange(document, child)
    );
    sectionSymbol.children = child.children
      .filter((member): member is DefElementNode => member.kind === 'element')
      .map(member => new vscode.DocumentSymbol(
        member.name,
        '',
        isProperties ? vscode.SymbolKind.Field : vscode.SymbolKind.Method,
        elementFullRange(document, member),
        elementTagRange(document, member)
      ));
    symbols.push(sectionSymbol);
  }
  return { symbols, methodSections };
}

/** LSP position face → vscode.Position (Rust column domain = UTF-16 code units, same semantics as positionAt) */
function toPosition(position: { line: number; character: number }): vscode.Position {
  return new vscode.Position(position.line, position.character);
}

/** Rust segment symbol face projection: kind string → vscode.SymbolKind, ranges passed through per face */
function rustSectionSymbols(
  document: vscode.TextDocument,
  faces: LspDocumentSymbolFace[]
): DefSectionSymbols {
  const toSymbol = (face: LspDocumentSymbolFace): vscode.DocumentSymbol =>
    new vscode.DocumentSymbol(
      face.name,
      face.detail,
      symbolKindByName(face.kind),
      new vscode.Range(toPosition(face.range.start), toPosition(face.range.end)),
      new vscode.Range(toPosition(face.selectionRange.start), toPosition(face.selectionRange.end))
    );
  const symbols = faces.map(face => {
    const symbol = toSymbol(face);
    symbol.children = face.children.map(toSymbol);
    return symbol;
  });
  // method segment = Class container (Properties is always Struct, the two are mutually exclusive in the four-segment face).
  const methodSections = symbols
    .filter(symbol => symbol.kind === vscode.SymbolKind.Class)
    .map(symbol => ({
      section: symbol.name,
      startLine: symbol.range.start.line,
      endLine: symbol.range.end.line
    }));
  return { symbols, methodSections };
}

/**
 * IDE-NAV-006: root-scoped workspace symbol query (Ctrl+T) — indexed def symbols queried by name prefix,
 * manager.searchDefSymbolsByPrefix reads the in-memory index only, the query face never triggers a whole-repo
 * scan; containerName carries root/segment info (method=`root · segment`, property=root),
 * location points at the def declaration line.
 */
export class KBEngineWorkspaceSymbolProvider implements vscode.WorkspaceSymbolProvider {
  constructor(private entityMappingManager: EntityMappingManager) {}

  async provideWorkspaceSymbols(
    query: string,
    token?: vscode.CancellationToken
  ): Promise<vscode.SymbolInformation[] | null> {
    if (token?.isCancellationRequested) {
      return null;
    }
    // RUST-139 batch 4: the retrieval decision face prefers the rust service (corpus entity-class def root set +
    // effective fold closure + independent component slot face, rootName→symbolName→line three-key ordering);
    // no gate/gate closed/cancel/malformed answer/serve throws → null falls back to the existing TS searchDefSymbolsByPrefix
    // chain (no partial adoption); the empty set {symbols:[]} is a legal answer, used as is.
    // vscode.SymbolInformation/Location/Position construction stays in this side's thin shell.
    //
    // IDXRECON-17 (P1): a `partial` answer means the rust corpus is still catching up, so its empty set is
    // "not found *yet*" rather than "not in the project". vscode's WorkspaceSymbolProvider has no partial
    // channel, and an empty quick-pick entry list is indistinguishable from a real miss to the user — so a
    // partial answer falls back to the TS index, which is resident and independent of the rust ingest queue
    // and can therefore answer the same prefix completely. A non-empty partial answer is still used as is:
    // those hits are real, and dropping them would be strictly worse than showing them.
    const rustAnswer = await serveWorkspaceSymbolsFromRust(
      query,
      () => token?.isCancellationRequested === true
    );
    if (rustAnswer) {
      if (token?.isCancellationRequested) {
        return null;
      }
      const { symbols: rustHits, partial } = rustAnswer;
      if (!partial || rustHits.length > 0) {
        return rustHits.map(hit => new vscode.SymbolInformation(
          hit.symbolName,
          hit.kind === 'property' ? vscode.SymbolKind.Field : vscode.SymbolKind.Method,
          hit.section ? `${hit.rootName} · ${hit.section}` : hit.rootName,
          new vscode.Location(
            vscode.Uri.file(hit.defFile),
            new vscode.Position(Math.max(0, hit.line - 1), 0)
          )
        ));
      }
    }
    const hits = this.entityMappingManager.searchDefSymbolsByPrefix(query, token);
    if (token?.isCancellationRequested) {
      return null;
    }
    return hits.map(hit => new vscode.SymbolInformation(
      hit.symbolName,
      hit.kind === 'property' ? vscode.SymbolKind.Field : vscode.SymbolKind.Method,
      hit.section ? `${hit.rootName} · ${hit.section}` : hit.rootName,
      new vscode.Location(
        vscode.Uri.file(hit.defFile),
        new vscode.Position(Math.max(0, hit.line - 1), 0)
      )
    ));
  }
}

/**
 * IDE-NAV-007: def method to Python implementation query (Go to Implementations) —
 * unified symbol identity chain (same origin as references/call hierarchy: findDefSymbolInfo →
 * resolveDefinitionSymbolAtPosition) then the implementation list via listMethodImplementationsByIdentity;
 * the property segment and non-def documents are not taken over, cancellation yields null.
 */
export class KBEngineImplementationProvider implements vscode.ImplementationProvider {
  constructor(private entityMappingManager: EntityMappingManager) {}

  async provideImplementation(
    document: vscode.TextDocument,
    position: vscode.Position,
    token?: vscode.CancellationToken
  ): Promise<vscode.Location[] | null> {
    if (token?.isCancellationRequested) { return null; }
    if (
      document.languageId !== 'kbengine-def' &&
      !document.fileName.toLowerCase().endsWith('.def')
    ) {
      return null;
    }
    const range = document.getWordRangeAtPosition(position, /\w+/);
    if (!range) {
      return null;
    }
    const symbolInfo = findDefSymbolInfo(document, position, document.getText(range));
    if (!symbolInfo || !METHOD_SECTIONS.has(symbolInfo.section)) {
      return null;
    }
    const ast = parseDefAst(document);
    if (!ast) {
      return null;
    }
    const identity = await this.entityMappingManager.resolveDefinitionSymbolAtPosition(
      document.fileName,
      getLineNumberAt(ast, symbolInfo.symbolNode.tagStart),
      symbolInfo.symbolNode.name,
      symbolInfo.section as EntityMethodSection
    );
    if (!identity || token?.isCancellationRequested) {
      return null;
    }
    const implementations =
      await this.entityMappingManager.listMethodImplementationsByIdentity(identity, token);
    if (token?.isCancellationRequested) {
      return null;
    }
    return implementations.map(implementation => new vscode.Location(
      vscode.Uri.file(implementation.filePath),
      new vscode.Position(Math.max(0, implementation.line - 1), implementation.character)
    ));
  }
}
