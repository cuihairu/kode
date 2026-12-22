// KODE-ARCH-001 pure-move split from src/languageProviders.ts (zero behavior change).
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { DefElementNode, findAncestorElement, getDirectChildElement, getDirectChildElements, getLineNumberAt, tryParseDefDocument } from '../backend/defParser';
import { EntityMappingManager, EntityMethodSection, type DefinitionSymbolIdentity } from '../entityMapping';
import {
  getKodeCoreShadowGate,
  serveDefinitionFromRust,
  settleProviderResult,
  shadowCompareDefinition,
  type LspLocationFace
} from '../backend/kodeCoreShadowFaces';
import { findDatabaseSchemaFieldAtPosition, findDatabaseSchemaSourceLocation, findDatabaseSchemaTargetsForSource, getDatabaseSchemaSnapshot, locateDatabaseSchemaLine } from '../databaseSchema';
import { createDatabaseSchemaUri, isDatabaseSchemaDocument } from '../databaseSchemaPresentation';
import { findCustomTypeDeclarationInfo, findCustomTypeInfo, findCustomTypePythonImplementationFile, findImplementedBySymbolLine, findRuntimeClassDefinitionForCustomType, findDefinitionEntryByCategory, findDefinitionFileByCategory, findEntityDefsDirForDefFile, findComponentScriptFile, findEntityDefinitionFile, findEntityDefinitionFileNearDocument, findEntitiesXmlFile, findEntityScriptFile, findInterfaceScriptFile, getDefinitionWorkspaceLayout, getRegisteredCustomTypes, getScriptsRootForDefFile, getWorkspaceRootForDocument, scriptFoldersForRole, notifyEntitiesXmlMissingOnce, readWorkspaceTextFile, readWorkspaceTextLines } from '../definitionWorkspace';
import { findEntityClassLine } from '../backend/entityCreateCallSites';
import { parseDefFileSemantics } from '../backend/defRenamer';
import { KBENGINE_TYPES } from '../backend/kbengineMetadata';
import { jumpLog, logNavigation } from '../navigationLog';
import { findMethodLocationsInPythonBaseChain } from '../backend/pythonBaseChain';
import { SymbolHoverInfo, buildSymbolHoverInfo } from './hover';
import { CustomTypeResolution, KBEngineSectionName, METHOD_SECTIONS, getDefNodeAtPosition, getDefNodeAtWord, getSymbolNodeInfo, isOffsetInsideNodeValue, parseDefAst } from './shared';
/** LSP landing face (canonical path uri) → vscode.Location (same shape for the Rust face and shadow). */
export function lspFaceToVscodeLocation(face: LspLocationFace): vscode.Location {
  return new vscode.Location(
    vscode.Uri.file(face.uri),
    new vscode.Range(
      new vscode.Position(face.range.start.line, face.range.start.character),
      new vscode.Position(face.range.end.line, face.range.end.character)
    )
  );
}

export class KBEngineDefinitionProvider implements vscode.DefinitionProvider {
  constructor(private entityMappingManager?: EntityMappingManager) {}

  provideDefinition(
    document: vscode.TextDocument,
    position: vscode.Position
  ): vscode.ProviderResult<vscode.Location | vscode.Location[]> {
    // 2026-11-08 user directive "switch straight to rust": on the service track the definition face goes to Rust, TS only serves as
    // fallback on failure / no landing (Rust face = corpus-declared landing, Python/schema always null → TS).
    const gate = getKodeCoreShadowGate();
    if (gate?.serveFromRust()) {
      return this.provideDefinitionRustFirst(document, position);
    }
    const location = this.provideDefinitionImpl(document, position);
    // Phase2 first slice: shadow dual-track comparison (definition face). Fire-and-forget, return value unchanged.
    shadowCompareDefinition(document, position, location);
    return location;
  }

  /**
   * Return directly on a Rust hit; only compute TS on failure or unsupported, so the normal path does not repeat parsing and querying.
   * The entities.xml arm may return BOTH landings (def + script class), hence the array in the union.
   */
  async provideDefinitionRustFirst(
    document: vscode.TextDocument,
    position: vscode.Position
  ): Promise<vscode.Location | vscode.Location[] | null> {
    const version = document.version;
    // A wire type's declaration and its in-memory class are two distinct symbols. The Rust corpus
    // face only knows the XML declaration; the runtime class link is a Python-source fact, so resolve
    // it before the Rust hit to keep type → runtime class → type navigation bidirectional.
    const runtimeForward = runtimeClassLocationForCustomType(document, position);
    if (runtimeForward) { return runtimeForward; }
    // entities.xml registration entries carry the same two-face fact (2026-12-21): the Rust corpus
    // face only knows the .def declaration, while the entity's runtime class is a Python-source fact,
    // and the non-conventional manifest layout defeats the layout-only corpus landing entirely (the
    // user report "entities.xml F12 lands nowhere"). Resolve def + script class in TS ahead of the
    // Rust hit — same pre-Rust precedent as runtimeClassLocationForCustomType. The TS face keeps its
    // full multi-location shape here: collapsing to first (the old fallback arm) would silently drop
    // the py leg. A complete miss still falls through to the Rust face.
    const range = document.getWordRangeAtPosition(position, /\w+/);
    const word = range ? document.getText(range) : '';
    // The corpus cannot improve an indexed Python implementation. Avoid
    // waiting for mirror + definition on a warm positive method lookup.
    if (word && document.fileName.endsWith('.def') && this.entityMappingManager?.getDefMethodLutHit) {
      const info = findDefSymbolInfo(document, position, word);
      if (info && METHOD_SECTIONS.has(info.section)) {
        const hit = this.entityMappingManager.getDefMethodLutHit(
          document.fileName, word, info.section as EntityMethodSection
        );
        if (hit?.status === 'hit') {
          const target = adjustMethodTargetToOpenBuffer(hit.target, word);
          return new vscode.Location(vscode.Uri.file(target.filePath),
            new vscode.Position(Math.max(0, target.line - 1), target.character));
        }
      }
    }
    if (word && document.fileName.endsWith('entities.xml')) {
      const tsValue = await settleProviderResult(this.provideDefinitionImpl(document, position));
      const value = tsValue.settled ? tsValue.value : null;
      const first = Array.isArray(value) ? value[0] : value;
      if (first && typeof first === 'object' && 'uri' in first) {
        return value as vscode.Location | vscode.Location[];
      }
    }
    try {
      const rustLocation = await serveDefinitionFromRust(document, position);
      if (document.version !== version) { return null; }
      if (rustLocation) { return lspFaceToVscodeLocation(rustLocation); }
    } catch {
      // A malformed response or unavailable server must retain TS navigation.
    }
    if (document.version !== version) { return null; }
    let tsValue: unknown = null;
    try {
      const settled = await settleProviderResult(this.provideDefinitionImpl(document, position));
      if (settled.settled) {
        tsValue = settled.value;
      }
    } catch {
      tsValue = null;
    }
    const first = Array.isArray(tsValue) ? tsValue[0] : tsValue;
    if (first && typeof first === 'object' && 'uri' in first) {
      return first as vscode.Location;
    }
    return null;
  }

  private provideDefinitionImpl(
    document: vscode.TextDocument,
    position: vscode.Position
  ): vscode.ProviderResult<vscode.Location | vscode.Location[]> {
    if (isDatabaseSchemaDocument(document)) {
      return findDatabaseSchemaDefinition(document, position);
    }

    const range = document.getWordRangeAtPosition(position, /\w+/);
    if (!range) {
      return null;
    }

    const word = document.getText(range);

    if (document.fileName.endsWith('entities.xml')) {
      // 2026-12-21 user report "entities.xml entries cannot F12 to their py implementation
      // and def definition" — two targets: def first line + the entity script `class <Name>`
      // line (def first, py second; landing order follows the 2026-12-12
      // resolveEntityCreateTargets "jump to the class too" precedent). Resolution first tries
      // the manifest's own directory (defs-directory recognition rule: non-conventional layout
      // puts entities.xml and <Name>.def side by side, which the layout candidate chain misses),
      // then falls back to the layout chain.
      const defPath = findEntityDefinitionFileNearDocument(word, document);
      if (defPath) {
        const defLocation = new vscode.Location(vscode.Uri.file(defPath), new vscode.Position(0, 0));
        const scriptPath =
          findEntityScriptFile(word, 'base', document)
          ?? findEntityScriptFile(word, 'cell', document)
          ?? findEntityScriptFile(word, 'client', document);
        if (scriptPath) {
          // The engine loads the same-named class via GetAttrString: anchor the
          // `class <Name>(` line when present, otherwise the file head (same as
          // resolveEntityCreateTargets).
          const classLine = findEntityClassLine(scriptPath, word);
          const scriptLocation = new vscode.Location(
            vscode.Uri.file(scriptPath),
            new vscode.Position(classLine?.line ?? 0, 0)
          );
          return [defLocation, scriptLocation];
        }
        return defLocation;
      }
      // def missing but script-only entity: still give the py landing (the user asked for the
      // py implementation; only both legs missing is null — see the branches Oddball lock).
      const pyPath =
        findEntityScriptFile(word, 'base', document)
        ?? findEntityScriptFile(word, 'cell', document)
        ?? findEntityScriptFile(word, 'client', document);
      if (pyPath) {
        const classLine = findEntityClassLine(pyPath, word);
        return new vscode.Location(
          vscode.Uri.file(pyPath),
          new vscode.Position(classLine?.line ?? 0, 0)
        );
      }
    }

    if (document.fileName.endsWith('types.xml')) {
      const customTypeLocation = findCustomTypeDefinition(document, position, word);
      if (customTypeLocation) {
        return customTypeLocation;
      }

      const typeValueLocation = findTypeValueDefinitionInTypesXml(document, position, word);
      if (typeValueLocation) {
        return typeValueLocation;
      }
    }

    if (document.languageId === 'kbengine-def' || document.fileName.toLowerCase().endsWith('.def')) {
      const location = findEntityDefinitionInDef(document, position, word, this.entityMappingManager);
      if (!location && looksLikeEntityName(word)) {
        // Fallback hint (source-analysis design D8): when the chain word misses and the workspace has no
        // entities.xml, give one per-policy hint and navigation falls back to per-file parsing (the engine allows
        // an entities.xml default, entitydef.cpp:184-186).
        const workspaceRoot = getWorkspaceRootForDocument(document);
        if (workspaceRoot && !findEntitiesXmlFile(workspaceRoot)) {
          notifyEntitiesXmlMissingOnce(workspaceRoot, message => {
            void vscode.window.showInformationMessage(message);
          });
        }
      }

      return location;
    }

    return null;
  }
}

export function resolveCustomTypeReference(
  document: vscode.TextDocument,
  candidate: string,
  registeredCustomTypes?: Set<string>
): CustomTypeResolution {
  const workspaceRoot = getWorkspaceRootForDocument(document);
  if (!workspaceRoot) {
    return { status: 'unverifiable' };
  }

  // Unreachable (batch 64 ruling): the only caller (validateTypeNode) always passes a non-empty
  // knownTypeContext.customTypes, the right arm of `?? getRegisteredCustomTypes` never fires
  // path; that statement is already covered and leaves with the interval statement/line denominator (TESTING.md denominator conventions registered as-is).
  /* istanbul ignore start */
  const customTypes = registeredCustomTypes ?? getRegisteredCustomTypes(workspaceRoot);
  /* istanbul ignore stop */
  if (!customTypes.size) {
    return { status: 'unverifiable' };
  }

  if (!customTypes.has(candidate)) {
    return { status: 'missingTypeRegistration' };
  }

  // Unreachable (batch 62 ruling): customTypes and the declaration query both read the same workspaceRoot's types.xml
  // snapshot, so a set hit implies a node and `!declarationInfo` has no firing path.
  const declarationInfo = findCustomTypeDeclarationInfo(candidate, workspaceRoot);
  /* istanbul ignore start */
  if (!declarationInfo) {
    return { status: 'resolved' };
  }
  /* istanbul ignore stop */

  if (declarationInfo.implementedBy && !findCustomTypePythonImplementationFile(
    declarationInfo.name,
    workspaceRoot,
    declarationInfo.implementedBy
  )) {
    return { status: 'missingPythonFile' };
  }

  return { status: 'resolved' };
}

export function findEnclosingSymbol(
  document: vscode.TextDocument,
  position: vscode.Position,
  word: string
): SymbolHoverInfo | null {
  const node = getDefNodeAtWord(document, position, word);
  const info = getSymbolNodeInfo(node);
  if (!info || info.symbolNode.name !== word) {
    return null;
  }

  return buildSymbolHoverInfo(info.section, info.symbolNode);
}

export function findEntityDefinitionInDef(
  document: vscode.TextDocument,
  position: vscode.Position,
  word: string,
  entityMappingManager?: EntityMappingManager
): vscode.ProviderResult<vscode.Location> {
  const entityName = path.basename(document.fileName, '.def');
  const symbolInfo = findDefSymbolInfo(document, position, word);
  // Live diagnostics log (user directive): one segment per F12, the level where it broke is directly readable.
  logNavigation(`F12 ${document.fileName} ${position.line + 1}:${position.character + 1} word=${word}`);
  logNavigation(`符号解析 section=${symbolInfo?.section ?? 'null'} symbol=${symbolInfo?.symbolNode.name ?? 'null'}`);

  // Batch 111 user directive: the reference family fully connected — DetailLevel value references the declarations
  // in the same file's <DetailLevels> tier declarations (NEAR/MEDIUM/FAR); clicking the value jumps to the tier line.
  // Must run before the Properties chain: a DetailLevel value's symbolInfo.section is also
  // 'Properties'; if ranked after the script/class and schema chains, every entity with scripts would
  // be intercepted by those two chains, turning this chain into dead code.
  const detailLevelLocation = findDetailLevelDefinitionInDef(document, position, word);
  if (detailLevelLocation) {
    return detailLevelLocation;
  }

  // Batch 110 user directive: Properties fields prefer navigating to the entity script implementation; when no script exists
  // fall back to the database schema virtual document.
  if (symbolInfo?.section === 'Properties') {
    const propertyScriptLocation = findPropertyScriptLocationInDef(document);
    if (propertyScriptLocation) {
      logNavigation(
        `属性落点 ${propertyScriptLocation.uri.fsPath}:${propertyScriptLocation.range.start.line}`
      );
      return propertyScriptLocation;
    }
  }

  const databaseSchemaLocation = findDatabaseSchemaLocationFromDef(document, position, word);
  if (databaseSchemaLocation) {
    logNavigation(`schema 回落 ${databaseSchemaLocation.uri.fsPath}`);
    return databaseSchemaLocation;
  }

  // Root-fix directive 4 (2026-10-10 user directive): when an attribute's implementation is not found it must land on the class (script exists,
  // d3711f5 covers it); the script really does not exist → jump to the entities.xml declaration line or the same-named def
  // first line; the hint is auxiliary only — popping a hint without jumping is not allowed.
  if (symbolInfo?.section === 'Properties') {
    const expected = describeExpectedScriptPaths(document, entityName, ['base', 'cell', 'client']);
    void vscode.window.showInformationMessage(
      `属性 ${word} 未找到脚本实现,期望位置:${expected.join('、')}(辅助提示,已回落到注册声明/def 首行)`
    );
    return findRegistryFallbackLocation(document, entityName);
  }

  if (symbolInfo?.section && METHOD_SECTIONS.has(symbolInfo.section)) {
    // DEF-LUT-001: F12 fast path — first consult the jump reverse-lookup table (acceleration layer): a hit answers directly (landing goes through
    // buffer re-anchoring, same policy as the slow chain); missing = no implementation in the whole chain, reply empty instantly (negative-cache merge, not entering
    // the fallback wait chain, the "not implemented" hint is carried by the defMethodConsistency diagnostic); miss (table does not contain
    // that entry) → slow-chain fallback; the LUT is not the only truth.
    // Method-face existence guard: when the manager stand-in / old shape lacks the face, go straight to the slow chain without crashing
    if (entityMappingManager && typeof entityMappingManager.getDefMethodLutHit === 'function') {
      const lutStartedAt = Date.now();
      const lutHit = entityMappingManager.getDefMethodLutHit(
        document.fileName,
        symbolInfo.symbolNode.name,
        symbolInfo.section as EntityMethodSection
      );
      if (lutHit) {
        if (lutHit.status === 'missing') {
          jumpLog('info', () =>
            `def LUT missing 秒回空 ${word}(${symbolInfo.section}) ${Date.now() - lutStartedAt}ms`
          );
          logNavigation(`def LUT missing 秒回空 ${word}(${symbolInfo.section})`);
          return null;
        }
        const adjusted = adjustMethodTargetToOpenBuffer(lutHit.target, symbolInfo.symbolNode.name);
        jumpLog('info', () =>
          `def LUT 命中 ${word} → ${path.basename(adjusted.filePath)}:${adjusted.line} ${Date.now() - lutStartedAt}ms`
        );
        logNavigation(`def LUT 命中落点 ${adjusted.filePath}:${adjusted.line - 1}`);
        return new vscode.Location(
          vscode.Uri.file(adjusted.filePath),
          new vscode.Position(Math.max(adjusted.line - 1, 0), adjusted.character)
        );
      }
    }
    const methodLocation = findMethodImplementationLocationInDef(
      document,
      position,
      symbolInfo.symbolNode.name,
      symbolInfo.section,
      entityMappingManager
    );
    // The manager path returns a Thenable (internally always has a landing: implementation or def declaration line), passed through as-is;
    // a null sync result = the whole no-manager fallback chain is empty (root-fix directive 4: give a hint + a jumpable landing).
    if (methodLocation && 'then' in methodLocation) {
      return methodLocation;
    }
    if (methodLocation) {
      logNavigation(`方法落点 ${methodLocation.uri.fsPath}:${methodLocation.range.start.line}`);
      return methodLocation;
    }

    const methodRole = METHOD_SECTION_SCRIPT_ROLES[symbolInfo.section];
    const expected = describeExpectedScriptPaths(
      document,
      entityName,
      // Unreachable (root-fix directive 4 ruling): METHOD_SECTIONS only contains the Base/Cell/Client three sections,
      // whose keys coincide exactly with METHOD_SECTION_SCRIPT_ROLES, so methodRole is always true —
      // the three-role fallback arm has no firing path.
      /* istanbul ignore start */
      methodRole ? [methodRole] : ['base', 'cell', 'client']
    );
    /* istanbul ignore stop */
    void vscode.window.showInformationMessage(
      `方法 ${word} 未找到脚本实现,期望位置:${expected.join('、')}(辅助提示,已回落到注册声明/def 首行)`
    );
    return findRegistryFallbackLocation(document, entityName);
  }

  const definitionReference = findDefinitionReferenceInDef(document, position, word);
  if (definitionReference) {
    return createDefinitionLocation(document, definitionReference);
  }

  // Attribute chain, same policy: clicking an attribute's <Type> value that does not resolve gives an explicit hint — built-in types have no
  // definition file (engine C++ built-ins); custom types are not declared in types.xml.
  if (isPositionInsideTagValue(document, position, 'Type')) {
    const builtInTypes = new Set(KBENGINE_TYPES.map(type => type.name));
    void vscode.window.showInformationMessage(
      builtInTypes.has(word)
        ? `内建类型 ${word} 无定义文件(引擎 C++ 内建,无对应声明文件)`
        : `自定义类型 ${word} 未找到声明:types.xml 未声明或 implementedBy 脚本缺失`
    );
  }

  return null;
}

// Root-fix directive 3 (2026-10-10 user directive): messages carry the real path, not brace templates. Collecting
// file-relative candidates (def back-inference) and the workspace layout (the root owning the document + the remaining workspace roots, 2026-10-12
// multi-root auto-search uses the same policy) two-level inference of every candidate script location; paths under the
// workspace root are shown workspace-relative, otherwise as absolute paths.
export function describeExpectedScriptPaths(
  document: vscode.TextDocument,
  entityName: string,
  roles: Array<'base' | 'cell' | 'client'>
): string[] {
  const roots: string[] = [];
  const defScriptsRoot = getScriptsRootForDefFile(document.fileName);
  if (defScriptsRoot) {
    roots.push(defScriptsRoot);
  }
  const layoutRoots: string[] = [];
  const workspaceRoot = getWorkspaceRootForDocument(document);
  if (workspaceRoot) {
    layoutRoots.push(workspaceRoot);
  }
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    if (!layoutRoots.includes(folder.uri.fsPath)) {
      layoutRoots.push(folder.uri.fsPath);
    }
  }
  for (const layoutRoot of layoutRoots) {
    const layoutScriptsRoot = getDefinitionWorkspaceLayout(layoutRoot).entityScriptsRoot;
    if (layoutScriptsRoot && !roots.includes(layoutScriptsRoot)) {
      roots.push(layoutScriptsRoot);
    }
  }

  // The dual roots are already deduped by includes; different roots cannot produce the same path, so no second dedup is needed.
  // The directory sequence matches findEntityScriptFile's candidate chain: client compatibility with the official template
  // bots/, each root ending with the generator-flattened form scripts/<entity>.py.
  const shown: string[] = [];
  for (const scriptsRoot of roots) {
    for (const role of roles) {
      for (const folder of scriptFoldersForRole(role)) {
        shown.push(formatWorkspaceRelativePath(path.join(scriptsRoot, folder, `${entityName}.py`), workspaceRoot));
      }
    }
    shown.push(formatWorkspaceRelativePath(path.join(scriptsRoot, `${entityName}.py`), workspaceRoot));
  }
  return shown;
}

export function formatWorkspaceRelativePath(candidate: string, workspaceRoot: string | null): string {
  if (workspaceRoot && candidate.startsWith(`${workspaceRoot}${path.sep}`)) {
    return path.relative(workspaceRoot, candidate);
  }
  return candidate;
}

// Root-fix directive 4: the jumpable landing when the script really does not exist — the entity's declaration line in entities.xml
// takes priority (where the registration fact lives; taken once at each of the two levels of def back-inference and workspace layout), otherwise the same-named def
// (i.e. the current document) first line.
export function findEntityDeclarationLine(xmlPath: string, entityName: string): number {
  if (!/^[A-Za-z_]\w*$/.test(entityName)) {
    return -1;
  }
  const pattern = new RegExp(`^\\s*<${entityName}(\\s|/>|>)`);
  return readWorkspaceTextLines(xmlPath).findIndex(line => pattern.test(line));
}

export function findRegistryFallbackLocation(
  document: vscode.TextDocument,
  entityName: string
): vscode.Location {
  const xmlCandidates: string[] = [];
  const defScriptsRoot = getScriptsRootForDefFile(document.fileName);
  if (defScriptsRoot) {
    xmlCandidates.push(path.join(defScriptsRoot, 'entities.xml'));
  }
  // The defs directory's own entities.xml (some projects/fixtures put the manifest inside entity_defs)
  const defsDir = findEntityDefsDirForDefFile(document.fileName);
  if (defsDir) {
    xmlCandidates.push(path.join(defsDir, 'entities.xml'));
  }
  const workspaceRoot = getWorkspaceRootForDocument(document);
  if (workspaceRoot) {
    const layoutEntitiesXml = findEntitiesXmlFile(workspaceRoot);
    if (layoutEntitiesXml) {
      xmlCandidates.push(layoutEntitiesXml);
    }
  }

  for (const xmlPath of xmlCandidates) {
    const line = findEntityDeclarationLine(xmlPath, entityName);
    if (line >= 0) {
      logNavigation(`注册表回落 ${xmlPath}:${line}`);
      return new vscode.Location(vscode.Uri.file(xmlPath), new vscode.Position(line, 0));
    }
  }

  logNavigation(`def 首行回落 ${document.fileName}:0`);
  return new vscode.Location(document.uri, new vscode.Position(0, 0));
}

export function findDatabaseSchemaDefinition(
  document: vscode.TextDocument,
  position: vscode.Position
): vscode.Location | null {
  const entityName = decodeURIComponent(document.uri.path.replace(/^\/+/, '').replace(/\.schema$/, ''));
  const snapshot = getDatabaseSchemaSnapshot(entityName, document);
  if (!snapshot) {
    return null;
  }

  const target = findDatabaseSchemaFieldAtPosition(document, position);
  if (!target) {
    return null;
  }

  const source = findDatabaseSchemaSourceLocation(snapshot, target.table, target.field);
  if (!source) {
    return null;
  }

  return new vscode.Location(
    vscode.Uri.file(source.filePath),
    new vscode.Position(Math.max(source.line - 1, 0), 0)
  );
}

export function findDatabaseSchemaLocationFromDef(
  document: vscode.TextDocument,
  position: vscode.Position,
  word: string
): vscode.Location | null {
  const symbolInfo = findDefSymbolInfo(document, position, word);
  if (!symbolInfo || symbolInfo.section !== 'Properties') {
    return null;
  }

  const entityName = path.basename(document.fileName, '.def');
  const snapshot = getDatabaseSchemaSnapshot(entityName, document);
  if (!snapshot) {
    return null;
  }

  const sourcePath = buildPropertyPath(symbolInfo.symbolNode);
  const targets = findDatabaseSchemaTargetsForSource(snapshot, document.fileName, sourcePath);
  if (targets.length === 0) {
    return null;
  }

  const primaryTarget = targets[0];
  return new vscode.Location(
    // AUD-055: the landing target URI carries root identity (same root as the def document); A/B same-named entities do not cross over
    createDatabaseSchemaUri(entityName, getWorkspaceRootForDocument(document)),
    new vscode.Position(
      Math.max(locateDatabaseSchemaLine(snapshot, primaryTarget.tableName, primaryTarget.fieldName) - 1, 0),
      0
    )
  );
}

export function buildPropertyPath(symbolNode: DefElementNode): string {
  const segments: string[] = [];
  let current: DefElementNode | null = symbolNode;

  while (current) {
    if (current.parent?.name === 'Properties') {
      segments.push(current.name);
    }
    current = current.parent;
  }

  return segments.reverse().join('.');
}

export function findTypeValueDefinitionInTypesXml(
  document: vscode.TextDocument,
  position: vscode.Position,
  word: string
): vscode.Location | null {
  if (!isPositionInsideTagValue(document, position, 'Type')) {
    return null;
  }

  return createDefinitionLocation(document, findTypeValueDefinitionReference(document, word));
}

/** XML type declaration → the Python class actually created for it (wire type ≠ memory type). */
function runtimeClassLocationForCustomType(
  document: vscode.TextDocument,
  position: vscode.Position
): vscode.Location | null {
  if (!document.fileName.endsWith('types.xml')) { return null; }
  if (isPositionInsideTagValue(document, position, 'Type') ||
      isPositionInsideImplementedByValue(document, position)) { return null; }
  const workspaceRoot = getWorkspaceRootForDocument(document);
  if (!workspaceRoot) { return null; }
  const range = document.getWordRangeAtPosition(position, /\w+/);
  if (!range) { return null; }
  const info = findCustomTypeInfo(document.getText(range), document);
  if (!info) { return null; }
  const runtime = findRuntimeClassDefinitionForCustomType(workspaceRoot, info.name);
  if (!runtime) { return null; }
  return new vscode.Location(
    vscode.Uri.file(runtime.pythonFilePath),
    new vscode.Position(runtime.runtimeClassLine, 0)
  );
}

export function findCustomTypeDefinition(
  document: vscode.TextDocument,
  position: vscode.Position,
  word: string
): vscode.Location | vscode.Location[] | null {
  // implementedBy value words must be checked first: the parser can nest `implementedBy` inside a `Type`
  // element, which would otherwise be rejected by the Type gate below.
  const implementedByValue = isPositionInsideImplementedByValue(document, position);
  if (!implementedByValue && isPositionInsideTagValue(document, position, 'Type')) {
    return null;
  }

  const customTypeTarget = findCustomTypeAtPosition(document, position, word);
  if (!customTypeTarget) {
    return null;
  }

  const workspaceRoot = getWorkspaceRootForDocument(document);
  const runtime = customTypeTarget.info.pythonFilePath
    ? findRuntimeClassDefinitionForCustomType(workspaceRoot ?? '', customTypeTarget.info.name)
    : null;
  const runtimeLocation = runtime
    ? new vscode.Location(
        vscode.Uri.file(runtime.pythonFilePath),
        new vscode.Position(runtime.runtimeClassLine, 0)
      )
    : null;

  if (customTypeTarget.isImplementedByValue) {
    if (customTypeTarget.info.pythonFilePath) {
      // Engine semantics (datatype.cpp loadImplModule): implementedBy is split into
      // moduleName.symbolName, landing on a symbol inside the module; the landing is the symbol definition line,
      // not the file's first line; only when the symbol cannot be resolved does it fall back to the first line (a jump must always have a landing)
      const symbolLine = findImplementedBySymbolLine(
        customTypeTarget.info.pythonFilePath,
        customTypeTarget.info.implementedBy
      );
      const pickerLocation = new vscode.Location(
        vscode.Uri.file(customTypeTarget.info.pythonFilePath),
        new vscode.Position(symbolLine ? symbolLine - 1 : 0, 0)
      );
      return runtimeLocation ? [pickerLocation, runtimeLocation] : pickerLocation;
    }
    return null;
  }

  const declarationLocation = new vscode.Location(
    vscode.Uri.file(document.fileName),
    new vscode.Position(customTypeTarget.line - 1, 0)
  );
  return runtimeLocation ? [runtimeLocation, declarationLocation] : declarationLocation;
}

export function findCustomTypeAtPosition(
  document: vscode.TextDocument,
  position: vscode.Position,
  word: string
): { info: NonNullable<ReturnType<typeof findCustomTypeInfo>>; line: number; isImplementedByValue: boolean } | null {
  if (!document.fileName.endsWith('types.xml')) {
    return null;
  }

  const node = getDefNodeAtWord(document, position, word);
  const isImplementedByValue = isPositionInsideImplementedByValue(document, position);
  const topLevelTypeNode = isImplementedByValue
    ? findAncestorElement(node, 'implementedBy')?.parent || null
    : (node?.kind === 'element' ? node : node?.parent) || null;

  if (!topLevelTypeNode || topLevelTypeNode.parent?.name !== 'root') {
    return null;
  }

  if (!isImplementedByValue && topLevelTypeNode.name !== word) {
    return null;
  }

  const customTypeInfo = findCustomTypeInfo(topLevelTypeNode.name, document);
  if (!customTypeInfo) {
    return null;
  }

  // Unreachable (batch 62 ruling): node comes from the parseDefAst result of the same document within the same sync call,
  // on parse failure the topLevelTypeNode above already returns early, so ast here cannot be null.
  const ast = parseDefAst(document);
  /* istanbul ignore start */
  if (!ast) {
    return null;
  }
  /* istanbul ignore stop */

  return {
    info: customTypeInfo,
    line: getLineNumberAt(ast, topLevelTypeNode.tagStart),
    isImplementedByValue
  };
}

export function findCurrentDocumentCustomTypeReference(
  document: vscode.TextDocument,
  typeName: string
): { filePath: string; line: number } | null {
  if (!document.fileName.endsWith('types.xml')) {
    return null;
  }

  // Unreachable (batch 62 ruling): the only caller face findTypeValueDefinitionReference's two entry points
  // (findTypeValueDefinitionInTypesXml / findDefinitionReferenceInDef) both first use
  // isPositionInsideTagValue('Type') determination, and it resolves the same
  // document parse and returns early at !ast?.root; parseDefAst is pure, synchronous and deterministic, so within one call
  // the two parses yield identical results and this guard has no firing path.
  const ast = parseDefAst(document);
  /* istanbul ignore start */
  if (!ast?.root) {
    return null;
  }
  /* istanbul ignore stop */

  const typeNode = getDirectChildElements(ast.root).find(node => node.name === typeName);
  if (!typeNode) {
    return null;
  }

  return {
    filePath: document.fileName,
    line: getLineNumberAt(ast, typeNode.tagStart)
  };
}

export function isPositionInsideTagValue(
  document: vscode.TextDocument,
  position: vscode.Position,
  tagName: string
): boolean {
  const node = getDefNodeAtPosition(document, position);
  const elementNode = node?.kind === 'element' ? node : node?.parent;
  const candidateNode = elementNode?.name === tagName
    ? elementNode
    : findAncestorElement(node, tagName);

  if (!candidateNode) {
    return false;
  }

  return isOffsetInsideNodeValue(candidateNode, document.offsetAt(position));
}

export function isPositionInsideImplementedByValue(
  document: vscode.TextDocument,
  position: vscode.Position
): boolean {
  return isPositionInsideTagValue(document, position, 'implementedBy');
}

export function isPositionInsideChildTag(
  document: vscode.TextDocument,
  position: vscode.Position,
  parentTagName: string
): boolean {
  const node = getDefNodeAtPosition(document, position);
  const elementNode = node?.kind === 'element' ? node : node?.parent;
  if (!elementNode) {
    return false;
  }

  // Batch 109 relaxed: the engine does not require self-closing syntax for interface references (`entity_defs/interfaces/
  // <name>.def` is loaded by reference name, entitydef.cpp:551-639, see docs/source-analysis.md),
  // both `<Iface/>` and `<Iface></Iface>` navigate — the defParser element span covers the closing tag,
  // a cursor on either the opening or closing tag name lands on the element node.
  return !!findAncestorElement(elementNode, parentTagName);
}

export function looksLikeEntityName(word: string): boolean {
  const builtInTypes = new Set(KBENGINE_TYPES.map(type => type.name));
  return !builtInTypes.has(word) && /^[A-Z][A-Za-z0-9_]*$/.test(word);
}

export function createDefinitionLocation(
  document: vscode.TextDocument,
  definitionReference: { filePath: string; line?: number } | null
): vscode.Location | null {
  if (!definitionReference) {
    return null;
  }

  if (definitionReference.filePath === document.uri.fsPath && definitionReference.line === undefined) {
    return null;
  }

  return new vscode.Location(
    vscode.Uri.file(definitionReference.filePath),
    new vscode.Position((definitionReference.line || 1) - 1, 0)
  );
}

export function findTypeValueDefinitionReference(
  document: vscode.TextDocument,
  word: string
): { filePath: string; line?: number } | null {
  const currentDocumentTypeReference = findCurrentDocumentCustomTypeReference(document, word);
  if (currentDocumentTypeReference) {
    return currentDocumentTypeReference;
  }

  const customTypeEntry = findDefinitionEntryByCategory(word, 'type', document);
  if (customTypeEntry) {
    return { filePath: customTypeEntry.filePath, line: customTypeEntry.line };
  }

  const componentPath = findDefinitionFileByCategory(word, 'component', document);
  if (componentPath) {
    return { filePath: componentPath };
  }

  const entityPath = findEntityDefinitionFile(word, document);
  if (entityPath) {
    return { filePath: entityPath };
  }

  return null;
}

export function findDefinitionReferenceInDef(
  document: vscode.TextDocument,
  position: vscode.Position,
  word: string
): { filePath: string; line?: number } | null {
  if (!looksLikeEntityName(word)) {
    return null;
  }

  if (isPositionInsideTagValue(document, position, 'Arg')) {
    const entityPath = findEntityDefinitionFile(word, document);
    if (entityPath) {
      return { filePath: entityPath };
    }
  }

  if (isPositionInsideTagValue(document, position, 'Type')) {
    return findTypeValueDefinitionReference(document, word);
  }

  if (isPositionInsideChildTag(document, position, 'Interfaces')) {
    const interfacePath = findDefinitionFileByCategory(word, 'interface', document);
    if (interfacePath) {
      return { filePath: interfacePath };
    }
  }

  if (isPositionInsideChildTag(document, position, 'Parent')) {
    const siblingPath = findDefinitionSiblingForParent(document, word);
    if (siblingPath) {
      return { filePath: siblingPath };
    }
  }

  return null;
}

export function findDefSymbolInfo(
  document: vscode.TextDocument,
  position: vscode.Position,
  word: string
): { section: KBEngineSectionName; symbolNode: DefElementNode } | null {
  const node = getDefNodeAtWord(document, position, word);
  const info = getSymbolNodeInfo(node);
  if (!info || info.symbolNode.name !== word) {
    return null;
  }

  return info;
}

// IDE-ACC-013: navigation landing reads the open document buffer first — the target script is already open (including unsaved
// edits); when open, lines are anchored by the buffer content, so after the method moves inside the dirty buffer F12 lands the new buffer line; when not
// open, fall back to a direct disk read (batch 110 existing policy). After discarding edits, the buffer content returns to the disk version
// (whether or not the document still resides in the host working set); the landing follows back to the disk position.
export function readScriptLinesForNavigation(scriptPath: string): string[] {
  const openDocument = vscode.workspace.textDocuments.find(doc => doc.fileName === scriptPath);
  return openDocument ? openDocument.getText().split('\n') : readWorkspaceTextLines(scriptPath);
}

export const METHOD_SECTION_SCRIPT_ROLES: Partial<Record<KBEngineSectionName, 'base' | 'cell' | 'client'>> = {
  BaseMethods: 'base',
  CellMethods: 'cell',
  ClientMethods: 'client'
};

// Batch 110 user directive: attribute fields navigate to the implementation. The entity implementation lives in scripts/{base,cell,client}/
// <entity>.py's entity class declaration line; take the first existing script in base→cell→client order.
// 2026-10-10 supplementary policy: attributes load before __init__, so the script may not contain a same-named assignment —
// the landing is resolved in four tiers of "class definition line → __init__ line → first class line → script first line",
// only when all four are empty does it give the explicit hint; a silent null is not allowed. Candidate scripts are collected along the engine load chain: this def's
// role script → the interface def's scripts/interfaces/ script → <Parent> chain layer role scripts
// (a component def's Parent is resolved inside components/; an interface def does not follow
// Parent, same policy as collectMethodCandidateScripts).
export function findPropertyScriptLocationInDef(document: vscode.TextDocument): vscode.Location | null {
  const entityName = path.basename(document.fileName, '.def');

  const candidateScripts = collectPropertyCandidateScripts(document);
  logNavigation(`属性候选链 [${candidateScripts.join(' | ') || '空'}]`);
  for (const scriptPath of candidateScripts) {
    const lineIndex = resolvePropertyLandingLine(
      readScriptLinesForNavigation(scriptPath),
      entityName
    );
    return new vscode.Location(vscode.Uri.file(scriptPath), new vscode.Position(lineIndex, 0));
  }

  return null;
}

// Attribute landing four tiers: the class definition line with the same name as the def → __init__ line → first class line (when the class name
// differs from the def) → script first line. The engine loads attributes before __init__, so without a same-named
// assignment the class/__init__ lines remain the only locatable anchors.
// Exported for the four-tier landing lock test (IDE-PROP-001 regression face; the provider does not go through this function).
export function resolvePropertyLandingLine(lines: string[], entityName: string): number {
  let firstInitLine = -1;
  let firstClassLine = -1;

  for (let index = 0; index < lines.length; index += 1) {
    const classMatch = /^\s*class\s+([A-Za-z_]\w*)/.exec(lines[index]);
    if (classMatch) {
      if (classMatch[1] === entityName) {
        return index;
      }
      if (firstClassLine < 0) {
        firstClassLine = index;
      }
      continue;
    }

    if (firstInitLine < 0 && /^\s*def\s+__init__\s*\(/.test(lines[index])) {
      firstInitLine = index;
    }
  }

  if (firstInitLine >= 0) {
    return firstInitLine;
  }
  return firstClassLine >= 0 ? firstClassLine : 0;
}

// Attribute candidate script closure: same structure as collectMethodCandidateScripts (method implementation candidates),
// the difference is only that an interface def takes scripts/interfaces/<interface name>.py and does not follow Parent,
// and each def layer enqueues all roles base→cell→client (attributes do not distinguish method-section roles).
export function collectPropertyCandidateScripts(document: vscode.TextDocument): string[] {
  const candidates: string[] = [];
  const seenScripts = new Set<string>();
  const seenDefs = new Set<string>();
  const pushScript = (scriptPath: string | null): void => {
    if (scriptPath && !seenScripts.has(scriptPath)) {
      seenScripts.add(scriptPath);
      candidates.push(scriptPath);
    }
  };

  let defPath: string | null = document.fileName;
  // The current document uses buffer text (unsaved edits also participate in parsing); upstream defs read from disk.
  let defContent: string = document.getText();
  let defName = path.basename(document.fileName, '.def');

  while (defPath && defContent) {
    // Cycle protection is carried by the seen judgement on parentDefPath below (intercepted before enqueueing),
    // the loop top is no longer re-checked: the defPath entering the loop body is always an unseen path.
    seenDefs.add(defPath);

    const isInterfaceDef = /(^|[\\/])interfaces[\\/][^\\/]*$/.test(defPath);
    const semantics = parseDefFileSemantics(defContent);
    if (isInterfaceDef) {
      // An interface def's implementation script lives in scripts/interfaces/<interface name>.py (the engine's
      // loadInterfaces loading policy), not scripts/<role>/; an interface def does not follow Parent.
      pushScript(findInterfaceScriptFile(defName, document));
      break;
    }

    for (const role of ['base', 'cell', 'client'] as const) {
      pushScript(findEntityScriptFile(defName, role, document));
    }
    if (semantics) {
      for (const interfaceName of semantics.interfaceNames) {
        pushScript(findInterfaceScriptFile(interfaceName, document));
      }
    }

    if (!semantics?.parentName) {
      break;
    }

    const parentDefPath = findParentDefPath(defPath, semantics.parentName, document);
    if (!parentDefPath || seenDefs.has(parentDefPath)) {
      break;
    }
    defPath = parentDefPath;
    defName = semantics.parentName;
    defContent = readWorkspaceTextFile(parentDefPath);
  }

  return candidates;
}

// Batch 111 user directive: the reference family fully connected — method implementations are not only in the entity's own role script. The engine
// mixes the implementations of interfaces declared in <Interfaces> and parent implementations of the <Parent> chain into the entity class; methods may
// live in any layer's .py. Candidate scripts are collected in approximate MRO order: this entity's role script → this def's
// interface script → parent def role script → parent def interface script → ascend level by level. Interface defs do not follow
// Parent (the engine's loadInterfaces does not read Parent); a component def's Parent is inside components/
// directory resolution (same as the defRenamer loading policy); stop at a cycle (a finite def set must terminate).
export function collectMethodCandidateScripts(
  document: vscode.TextDocument,
  role: 'base' | 'cell' | 'client'
): string[] {
  const candidates: string[] = [];
  const seenScripts = new Set<string>();
  const seenDefs = new Set<string>();
  const pushScript = (scriptPath: string | null): void => {
    if (scriptPath && !seenScripts.has(scriptPath)) {
      seenScripts.add(scriptPath);
      candidates.push(scriptPath);
    }
  };

  const isInterfaceDefPath = (defPath: string): boolean =>
    /(^|[\\/])interfaces[\\/][^\\/]*$/.test(defPath);

  // One def's candidate scripts: own role script, declared interfaces'
  // scripts, declared components' scripts, then the <Parent> chain upward
  // (entity defs only — interface defs do not follow Parent, engine
  // loadInterfaces reads no Parent).
  const pushDefChain = (startDefPath: string, startDefContent: string): void => {
    let defPath: string | null = startDefPath;
    // The current document uses buffer text (unsaved edits also participate in parsing); upstream defs read from disk.
    let defContent: string = startDefContent;

    while (defPath && defContent) {
      // Cycle protection is carried by the seen judgement on parentDefPath below (intercepted before enqueueing),
      // the loop top is no longer re-checked: the defPath entering the loop body is always an unseen path.
      seenDefs.add(defPath);

      const isInterfaceDef = isInterfaceDefPath(defPath);
      const semantics = parseDefFileSemantics(defContent);
      const defName = path.basename(defPath, '.def');
      if (isInterfaceDef) {
        // An interface def's implementation script lives in scripts/interfaces/<interface name>.py (the engine loadInterfaces
        // loading policy), not scripts/<role>/; an interface def does not follow Parent.
        pushScript(findInterfaceScriptFile(defName, document, role));
      }
      pushScript(findEntityScriptFile(defName, role, document));
      if (semantics) {
        // Interface and component scripts are both resolved by section-role pairing (2026-10-12 user directive: BaseApp
        // def jumps to base, CellApp def jumps to cell): interfaces look in scripts/<role>/interfaces/
        // and Interface_<name>.py variants; components look in scripts/<role>/components/.
        for (const interfaceName of semantics.interfaceNames) {
          pushScript(findInterfaceScriptFile(interfaceName, document, role));
        }
        for (const componentType of semantics.componentTypeNames) {
          pushScript(findComponentScriptFile(componentType, role, document));
        }
      }

      if (isInterfaceDef || !semantics?.parentName) {
        return;
      }

      const parentDefPath = findParentDefPath(defPath, semantics.parentName, document);
      if (!parentDefPath || seenDefs.has(parentDefPath)) {
        return;
      }
      defPath = parentDefPath;
      defContent = readWorkspaceTextFile(parentDefPath);
    }
  };

  pushDefChain(document.fileName, document.getText());

  // Module-split face (2026-11-29): an interface def may carry no dedicated
  // script — its members merge into every declaring entity (engine
  // loadInterfaces), so those entities' role scripts (each with its own
  // interface/parent chain) are the real landing zone. Scan the defs dir
  // for entity defs whose <Interfaces> declare this interface.
  if (isInterfaceDefPath(document.fileName)) {
    const selfName = path.basename(document.fileName, '.def');
    const defsDir = findEntityDefsDirForDefFile(document.fileName);
    let entityDefNames: string[] = [];
    try {
      entityDefNames = defsDir
        ? fs.readdirSync(defsDir).filter(name => name.endsWith('.def'))
        : [];
    } catch {
      entityDefNames = [];
    }
    for (const entityDefName of entityDefNames) {
      const declaringPath = path.join(defsDir as string, entityDefName);
      const declaringContent = readWorkspaceTextFile(declaringPath);
      if (!declaringContent) {
        continue;
      }
      const declaringSemantics = parseDefFileSemantics(declaringContent);
      if (!declaringSemantics?.interfaceNames.includes(selfName)) {
        continue;
      }
      pushDefChain(declaringPath, declaringContent);
    }
  }

  return candidates;
}

// Parent def path: the entity Parent is flattened in the definition root; a component def's Parent is in components/
// directory resolution (defRenamer.resolveLinkPaths same policy). The entity chain first back-infers from the def's own
// defs directory for the same-named def (2026-10-12 user directive: non-candidate layouts like server_assets's
// Parent chain no longer breaks when workspace-layout probing misses), then falls back to workspace layout. When missing it returns
// null (a dangling reference produces no candidates).
export function findParentDefPath(
  currentDefPath: string,
  parentName: string,
  document: vscode.TextDocument
): string | null {
  const parentDir = path.dirname(currentDefPath);
  if (path.basename(parentDir) === 'components') {
    const candidate = path.join(parentDir, `${parentName}.def`);
    return readWorkspaceTextFile(candidate) ? candidate : null;
  }

  const defsDir = findEntityDefsDirForDefFile(currentDefPath);
  if (defsDir) {
    const candidate = path.join(defsDir, `${parentName}.def`);
    if (readWorkspaceTextFile(candidate)) {
      return candidate;
    }
  }

  return findEntityDefinitionFile(parentName, document);
}

// Batch 110 user directive: the file fallback when no mapped manager — in the candidate script closure, search in order for
// `def <method name>`, stop at the first hit; when no implementation exists at all (or the script is missing) return null — no fake jump.
export function findMethodScriptLocationInDef(
  document: vscode.TextDocument,
  methodName: string,
  section: KBEngineSectionName
): vscode.Location | null {
  const role = METHOD_SECTION_SCRIPT_ROLES[section];
  // Unreachable (batch 110 ruling): the only entry findEntityDefinitionInDef only enters
  // after a METHOD_SECTIONS hit, then enters the method chain; section always maps to a role.
  /* istanbul ignore start */
  if (!role) {
    return null;
  }
  /* istanbul ignore stop */

  const candidateScripts = collectMethodCandidateScripts(document, role);
  logNavigation(`方法候选链 [${candidateScripts.join(' | ') || '空'}]`);
  for (const scriptPath of candidateScripts) {
    const defLineIndex = readScriptLinesForNavigation(scriptPath).findIndex(line => {
      const match = /^\s*def\s+([A-Za-z_]\w*)/.exec(line);
      return match?.[1] === methodName;
    });
    if (defLineIndex >= 0) {
      return new vscode.Location(vscode.Uri.file(scriptPath), new vscode.Position(defLineIndex, 0));
    }
  }

  // Root-fix directive 4: when the implementation is missing, no hint here — the caller uniformly gives the "real expected position
  // hint + registration declaration/def first line landing"; this function only returns null as-is.
  return null;
}

// Batch 111 user directive: DetailLevel values (NEAR/MEDIUM/FAR) reference the
// tier declaration nodes below; clicking a value jumps to the tier declaration line; when the section or tier is missing, return null.
// Module split face (2026-11-29): the section and the value may live in the two files of a merged group — the engine also runs
// loadDetailLevelInfo on interface files (entitydef.cpp loadInterfaces); the DetailLevels section
// in the entity def and DetailLevel values in the interface def is a legal form; same-file face first,
// then the interface def back-infers the entity def that declares it.
export function findDetailLevelDefinitionInDef(
  document: vscode.TextDocument,
  position: vscode.Position,
  word: string
): vscode.Location | null {
  if (!isPositionInsideTagValue(document, position, 'DetailLevel')) {
    return null;
  }

  const ast = parseDefAst(document);
  const root = ast?.root;
  // Unreachable (batch 111 ruling): the isPositionInsideTagValue above goes through getDefNodeAtPosition
  // on the same document's synchronous parse, returning early there on parse failure; parseDefAst is deterministic,
  // so root here is never empty.
  /* istanbul ignore start */
  if (!root) {
    return null;
  }
  /* istanbul ignore stop */

  const detailLevels = getDirectChildElement(root, 'DetailLevels');
  if (detailLevels) {
    for (const level of getDirectChildElements(detailLevels)) {
      if (level.name === word) {
        return new vscode.Location(
          document.uri,
          new vscode.Position(getLineNumberAt(ast, level.tagStart) - 1, 0)
        );
      }
    }
  }

  const mergeGroupHit = findDetailLevelsEntryInDeclaringEntityDefs(document, word);
  if (mergeGroupHit) {
    return mergeGroupHit;
  }

  return null;
}

/** The tier declaration line (0-based) named word under <DetailLevels> — a pure content face; null when there is no section. */
function detailLevelsEntryLineInContent(content: string, word: string): number | null {
  const parsed = tryParseDefDocument(content);
  const detailLevels = parsed?.root ? getDirectChildElement(parsed.root, 'DetailLevels') : null;
  if (!detailLevels) {
    return null;
  }
  const tier = getDirectChildElements(detailLevels).find(level => level.name === word);
  if (!tier) {
    return null;
  }
  return content.slice(0, tier.tagStart).split('\n').length - 1;
}

/**
 * Interface-def fallback: the DetailLevel value sits in an interface def
 * while the entity keeps the <DetailLevels> tiers (engine loadInterfaces
 * merges the two files, so the value must resolve across the merge group).
 * Scans the defs dir for entity defs whose <Interfaces> declare this
 * interface; the first matching tier wins. Entity-def documents keep the
 * same-file face above (no corpus carries the reverse split).
 */
function findDetailLevelsEntryInDeclaringEntityDefs(
  document: vscode.TextDocument,
  word: string
): vscode.Location | null {
  if (!/(^|[\\/])interfaces[\\/][^\\/]*$/.test(document.fileName)) {
    return null;
  }
  const defsDir = findEntityDefsDirForDefFile(document.fileName);
  if (!defsDir) {
    return null;
  }
  const selfName = path.basename(document.fileName, '.def');

  let entityDefNames: string[] = [];
  try {
    entityDefNames = fs.readdirSync(defsDir).filter(name => name.endsWith('.def'));
  } catch {
    return null;
  }
  for (const defName of entityDefNames) {
    const candidate = path.join(defsDir, defName);
    const content = readWorkspaceTextFile(candidate);
    if (!content) {
      continue;
    }
    const semantics = parseDefFileSemantics(content);
    if (!semantics?.interfaceNames.includes(selfName)) {
      continue;
    }
    const line = detailLevelsEntryLineInContent(content, word);
    if (line !== null) {
      logNavigation(`DetailLevels 合并组命中 ${candidate}:${line}`);
      return new vscode.Location(vscode.Uri.file(candidate), new vscode.Position(line, 0));
    }
  }

  return null;
}

/**
 * IDE-NAV-015: the unified resolution chain from a def method to its python implementation target, shared by F12 (findEntity
 * DefinitionInDef) and the call hierarchy (prepareCallHierarchy): identity binding /
 * owner hit (including the whole-project unique-name fallback) → the def-relative convention chain. Both arms empty returns null —
 * the F12 hint + registration fallback is a display fallback (lands on def/entities.xml, not the python
 * target), it does not enter this chain; the call hierarchy honestly returns null when it cannot get the python method.
 */
/** IDE-ACC-013: the index/global fallback arm's landing line uses the scan-time disk policy; when the target script is open in a
 * dirty buffer (unsaved edits moved the method) the `def <method>` line is re-anchored by buffer content, with
 * the buffer authoritative (jumping to the dirty-buffer position); when the method is already gone from the buffer (deleted during editing)
 * the index line is kept. The convention-chain arm (findMethodScriptLocationInDef) already reads the buffer itself,
 * without going through this. */
export function adjustMethodTargetToOpenBuffer(
  target: { filePath: string; line: number; character: number },
  methodName: string
): { filePath: string; line: number; character: number } {
  const openDocument = vscode.workspace.textDocuments.find(doc => doc.fileName === target.filePath);
  if (!openDocument) {
    return target;
  }
  const defPattern = new RegExp(`^\\s*def\\s+${methodName}\\b`);
  const bufferLine = openDocument.getText().split('\n').findIndex(line => defPattern.test(line));
  return bufferLine >= 0 ? { ...target, line: bufferLine + 1 } : target;
}

export async function resolveDefMethodPythonTarget(
  document: vscode.TextDocument,
  methodName: string,
  section: EntityMethodSection,
  manager: EntityMappingManager,
  identity: DefinitionSymbolIdentity | null
): Promise<{ filePath: string; line: number; character: number } | null> {
  // Arm order (2026-11-24 ruling): **binding → parent chain → convention → whole-project unique name**.
  // The binding arm must take only the pure-binding face listMethodImplementationsByIdentity (with the LUT
  // implementations the same query face, anchor ④ same source): it must not go through
  // resolveMethodImplementationByIdentity — its miss arm inlines the whole-project unique-name fallback,
  // so when the method name is unique in the same-domain directory it can hit a same-named method of an **unrelated class** before inheritance evidence
  // (defMethodBaseChainJump pins this: lands on Other.py instead of the parent class).
  if (identity) {
    const bound = (await manager.listMethodImplementationsByIdentity(identity))[0];
    if (bound) {
      const adjusted = adjustMethodTargetToOpenBuffer(bound, methodName);
      logNavigation(`方法落点(索引${adjusted === bound ? '' : ',缓冲重定'}) ${adjusted.filePath}:${adjusted.line - 1}`);
      return adjusted;
    }
  }

  // Parent chain arm (2026-11-24 user report "asked countless times": implementations often land on the parent class / common module; the real
  // inheritance chain resolves via import; the binding/convention arms only read the owner itself). LUT rebuild inserts
  // into the same-position arm of the implementations miss arm (both faces same order; the LUT does not change the truth).
  // The first candidate = this entity's section script (when missing the chain cannot move, honestly falling through to the next arm).
  const chainRole = METHOD_SECTION_SCRIPT_ROLES[section];
  const ownerScript = chainRole ? collectMethodCandidateScripts(document, chainRole)[0] : undefined;
  if (ownerScript) {
    const entityName = path.basename(document.fileName, '.def');
    const chainHit = findMethodLocationsInPythonBaseChain(ownerScript, entityName, methodName)[0];
    if (chainHit) {
      const adjusted = adjustMethodTargetToOpenBuffer(
        { filePath: chainHit.filePath, line: chainHit.line + 1, character: chainHit.character },
        methodName
      );
      logNavigation(
        `方法落点(父类链 ${chainHit.className}) ${adjusted.filePath}:${adjusted.line - 1}`
      );
      return adjusted;
    }
  }

  // Convention chain: direct read of the def-relative candidate scripts (not index-dependent; identity missing/unbound same arm)
  const byConvention = findMethodScriptLocationInDef(document, methodName, section);
  if (byConvention) {
    logNavigation(`方法落点(约定链) ${byConvention.uri.fsPath}:${byConvention.range.start.line}`);
    return {
      filePath: byConvention.uri.fsPath,
      line: byConvention.range.start.line + 1,
      character: byConvention.range.start.character
    };
  }

  // Outside-index whole-project unique-name fallback (same arm as F12: the domain-directory layer inside resolveMethodImplementation
  // Globally; here only the identity-missing/unbound residue)
  if (typeof manager.resolveMethodImplementationGlobally !== 'function') {
    return null;
  }
  const defSection =
    section === 'BaseMethods' || section === 'CellMethods' ? section : undefined;
  const glob = await manager.resolveMethodImplementationGlobally(methodName, defSection);
  if (glob) {
    const adjusted = adjustMethodTargetToOpenBuffer(glob, methodName);
    logNavigation(`方法落点(全项目回退${adjusted === glob ? '' : ',缓冲重定'}) ${adjusted.filePath}:${adjusted.line - 1}`);
    return adjusted;
  }
  return null;
}

export function findMethodImplementationLocationInDef(
  document: vscode.TextDocument,
  position: vscode.Position,
  methodName: string,
  section: KBEngineSectionName,
  entityMappingManager?: EntityMappingManager
): vscode.ProviderResult<vscode.Location> {
  // Batch 110 user directive: when there is no mapped manager (project index not opened), fall back by file convention:
  // `def <method name>` in scripts/<role>/<entity>.py.
  if (!entityMappingManager) {
    return findMethodScriptLocationInDef(document, methodName, section);
  }

  // Unreachable (batch 110 ruling): the same caller only enters this function after section-name filtering.
  /* istanbul ignore start */
  if (!METHOD_SECTIONS.has(section)) {
    return null;
  }
  /* istanbul ignore stop */

  // Unreachable (batch 62 ruling): the caller (findEntityDefinitionInDef) is already on the same document+position
  // with the same word for symbolInfo and confirms the section is a method section; ast is also non-null because the node was retrieved.
  const ast = parseDefAst(document);
  const symbolInfo = findDefSymbolInfo(document, position, methodName);
  /* istanbul ignore start */
  if (!ast || !symbolInfo) {
    return null;
  }
  /* istanbul ignore stop */

  const line = getLineNumberAt(ast, symbolInfo.symbolNode.tagStart);
  // Root-fix directive 4, same-policy completion (2026-10-12 user directive "even when a jump is impossible, pop a log"): the manager
  // path leaves a trace in every arm; when the convention chain also misses it gives the "expected position" hint and lands on the registration declaration/def first line,
  // no longer silently landing on the def declaration line (the cursor is often already on that line, so from the user's perspective nothing jumped).
  const entityName = path.basename(document.fileName, '.def');
  const hintRegistryFallback = (): vscode.Location => {
    const methodRole = METHOD_SECTION_SCRIPT_ROLES[section];
    // Unreachable (root-fix directive 4 ruling): section has passed the METHOD_SECTIONS filter, coinciding with
    // the METHOD_SECTION_SCRIPT_ROLES keys (policy same as :1556), so methodRole is always true.
    /* istanbul ignore start */
    const expected = describeExpectedScriptPaths(
      document,
      entityName,
      methodRole ? [methodRole] : ['base', 'cell', 'client']
    );
    /* istanbul ignore stop */
    void vscode.window.showInformationMessage(
      `方法 ${methodName} 未找到脚本实现,期望位置:${expected.join('、')}(辅助提示,已回落到注册声明/def 首行)`
    );
    return findRegistryFallbackLocation(document, entityName);
  };

  // IDE-NAV-015: the unified chain (identity binding / owner → convention chain → whole-project unique, same as the call
  // hierarchy prepare) converges in resolveDefMethodPythonTarget; empty arms fall back to the display
  // fallback (hint + registration declaration/def first line — root-fix directive 1 / user directive 2026-10-20 unchanged).
  return entityMappingManager.resolveDefinitionSymbolAtPosition(
    document.fileName,
    line,
    methodName,
    section as EntityMethodSection
  ).then(identity =>
    resolveDefMethodPythonTarget(
      document,
      methodName,
      section as EntityMethodSection,
      entityMappingManager,
      identity
    )
  ).then(target => {
    if (target) {
      return new vscode.Location(
        vscode.Uri.file(target.filePath),
        new vscode.Position(Math.max(target.line - 1, 0), target.character)
      );
    }
    logNavigation(`方法未落 python 实现 ${methodName}(${section}),回落注册声明/def 首行`);
    return hintRegistryFallback();
  });
}

export function findDefinitionSiblingForParent(
  document: vscode.TextDocument,
  word: string
): string | null {
  const normalizedPath = document.uri.fsPath.replace(/\\/g, '/');
  if (normalizedPath.includes('/components/')) {
    const componentPath = findDefinitionFileByCategory(word, 'component', document);
    if (componentPath) {
      return componentPath;
    }
  }

  return findEntityDefinitionFile(word, document);
}
