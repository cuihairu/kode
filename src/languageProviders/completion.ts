// KODE-ARCH-001 pure-move split from src/languageProviders.ts (zero behavior change).
import * as path from 'path';
import * as vscode from 'vscode';
import { findFilesAcrossRoots } from '../scanRoots';
import { EntityMappingManager } from '../entityMapping';
import { findDefinitionTextByCategory, getEntityCustomTypesSnapshot, getRegisteredCustomTypes, getRegisteredAliasTypes, getRegisteredEntities, getWorkspaceRootForDocument, resolveEntityArgType, type CustomTypeInfo } from '../definitionWorkspace';
import { HOOK_CATEGORY_NAMES, KBENGINE_HOOKS, hookCopyPair, pickHookCopy } from '../hooks';
import { cellDataKeyCompletionContext, cellScriptRoleAndEntity, collectCellDataDefUniverse, fetchCellDataKeys, type CellDataKeyCompletionContext } from '../backend/cellDataCompletion';
import { fixedDictChainRootType, fixedDictSubscriptContextAt, resolveFixedDictSubscriptKey, resolveWireDictSubscriptKeyFromContainer, type FixedDictSubscriptChainContext } from '../backend/fixedDictSubscript';
import {
  implBindingsForDocument,
  resolveCreateObjFromDictInputBindings,
  resolveCreateObjFromDictInputReceiver
} from '../backend/createObjFromDictInput';
import { KBENGINE_ENTRY_HOOKS, isComponentEntryScriptFile, pickEntryHookCopy } from '../backend/entryHooks';
import { DETAIL_LEVELS, KBENGINE_FLAGS, KBENGINE_RELOAD_FUNCTIONS, KBENGINE_TYPES } from '../backend/kbengineMetadata';
import { formatEntityBuiltinPropertyDetail, getEntityBuiltinPropertiesForFace, hasKnownEntityBuiltinPropertyType, resolveEntityComponentFaceFromPath, type EntityComponentFace } from '../backend/entityBuiltinProperties';
import { PYTHON_TYPE_STUB_FALLBACK, resolveCustomTypePropertyAnnotation } from '../pythonTypeStubs';
import { GlobalDataDictIndex, resolveScopeRoot } from '../globalDataIndex';
import { dataDictKeyCompletionContext, type DataDictKeyCompletionContext } from '../backend/globalDataIndexCore';
import { dictValueKeyCompletionContext, type DictValueKeyCompletionContext } from '../backend/dictValueTypeCore';
import { DictValueTypeStore } from '../dictValueTypes';
import { spaceDataKeyCompletionContext, type SpaceDataKeyCompletionContext } from '../backend/spaceDataIndexCore';
import { getSpaceDataIndex, isSpaceDataIndexEnabled } from '../spaceDataIndex';
import { awaitDataDictIndexReady, awaitSpaceDataIndexReady, isPythonDataDictIndexEnabled } from './pythonDefinition';
import { l10nText } from '../nlsRuntime';
import { getHoverLanguage } from '../hoverLocale';
import { getPythonSelfCompletionContext } from '../backend/pythonLanguageUtils';
import { getKbeAliases, getKbeCompletionContext, kbeCompletionDocumentation } from '../kbeModuleIndex';
import {
  filterMathSymbols,
  getMathAliases,
  getMathFromImportCompletionPrefix
} from '../mathModuleIndex';
import { engineApiAdapter } from '../backend/engineApiAdapter';
import { dataDictProcessDomain, dataDictSiteInDomain, pythonProcessFromPath, processApiSymbols } from '../backend/pythonProcess';
import { EngineApiCatalog } from '../backend/engineApiMetadata';
import { getEngineVersion } from '../engineVersion';
import { getLanguageFeatureConfig } from './shared';
import { queryPyreflyTypeFact } from '../generatedStubLookup';
import { inferredElementMembers, inferredMemberContext, inferredMemberProducer } from '../backend/inferredMemberCompletion';
import {
  getKodeCoreShadowGate,
  serveCompletionFromRust,
  serveCompletionResolveFromRust,
  type LspCompletionReportFace
} from '../backend/kodeCoreShadowFaces';
export const TOP_LEVEL_DEF_TAGS = [
  'Parent',
  'Interfaces',
  'Components',
  'Properties',
  'BaseMethods',
  'CellMethods',
  'ClientMethods',
  'DetailLevels',
  'Volatile'
];

export const PROPERTY_CHILD_TAGS = [
  'Type',
  'Flags',
  'Default',
  'Persistent',
  'Identifier',
  'Index',
  'DatabaseLength',
  'DetailLevel',
  'Utype'
];

export const BASE_OR_CELL_METHOD_CHILD_TAGS = ['Arg', 'Utype', 'Exposed'];
export const CLIENT_METHOD_CHILD_TAGS = ['Arg', 'Utype'];
export const DETAIL_LEVEL_TAGS = ['NEAR', 'MEDIUM', 'FAR'];
export const DETAIL_LEVEL_VALUE_TAGS = ['radius', 'hyst'];
export const ENTITY_BASE_DATA_FLAGS = new Set(['BASE', 'BASE_AND_CLIENT']);
export const ENTITY_CELL_DATA_FLAGS = new Set([
  'CELL_PUBLIC',
  'CELL_PRIVATE',
  'ALL_CLIENTS',
  'CELL_PUBLIC_AND_OWN',
  'OWN_CLIENT',
  'OTHER_CLIENTS'
]);
export const ENTITY_CLIENT_DATA_FLAGS = new Set([
  'BASE_AND_CLIENT',
  'ALL_CLIENTS',
  'CELL_PUBLIC_AND_OWN',
  'OWN_CLIENT',
  'OTHER_CLIENTS'
]);
export const PROPERTY_SCOPE_LABELS = {
  base: 'Base',
  cell: 'Cell',
  client: 'Client'
} as const;
export type PropertyScope = keyof typeof PROPERTY_SCOPE_LABELS;

export function createCompletionItems(
  labels: string[],
  kind: vscode.CompletionItemKind
): vscode.CompletionItem[] {
  return labels.map(label => new vscode.CompletionItem(label, kind));
}

/**
 * def method signature text (audit legacy commitment 2026-10-21; user order 2026-10-21 unified resolution chain):
 * params of a def-declared <Arg> carry a type annotation (arg1: int form); the type goes through the
 * same resolveEntityAnnotationType resolution chain — builtins looked up directly → types.xml/alias.xml
 * custom types drilled down level by level; declaration-face hover, receiver-face hover, and completion method detail are
 * three faces of one origin — no face may privately consult its own table. def without a declared <Arg> is not fabricated (only self emitted); <Arg>
 * present with empty type text → name only, no type. Chain broken/unknown (resolves to Any) follows the "only show if inferable" gate
 * with the same no-hint degradation: name only, no annotation (no `: Any` shown). Declared param names are not
 * recoverable from def, so uniformly argN, same caliber as the stub generator.
 */
export function formatDefMethodParameter(
  workspaceRoot: string | undefined,
  arg: string,
  index: number
): string {
  const trimmed = arg.trim();
  if (!trimmed) {
    // has <Arg> but no <Type>: emit name only, no type
    return `arg${index + 1}`;
  }
  const annotation = resolveEntityArgType(workspaceRoot ?? '', trimmed);
  // resolution chain broken/unknown (falls to Any) → no-hint degradation, name only (the three hint faces never show Any)
  if (annotation === PYTHON_TYPE_STUB_FALLBACK) {
    return `arg${index + 1}`;
  }
  return `arg${index + 1}: ${annotation}`;
}

export function formatDefMethodSignature(
  workspaceRoot: string | undefined,
  methodName: string,
  declaredArgs?: readonly string[]
): string {
  const parameters = (declaredArgs ?? []).map((arg, index) =>
    formatDefMethodParameter(workspaceRoot, arg, index)
  );
  return `def ${methodName}(self${parameters.length > 0 ? `, ${parameters.join(', ')}` : ''})`;
}

export function getTextBeforePosition(
  document: vscode.TextDocument,
  position: vscode.Position
): string {
  const start = new vscode.Position(0, 0);
  return document.getText(new vscode.Range(start, position));
}

export function getOpenTagStack(text: string): string[] {
  const stack: string[] = [];
  const tagRegex = /<\/?([A-Za-z][\w-]*)[^>]*\/?>/g;
  let match: RegExpExecArray | null;

  while ((match = tagRegex.exec(text)) !== null) {
    const [tagText, tagName] = match;
    if (tagText.startsWith('</')) {
      for (let i = stack.length - 1; i >= 0; i -= 1) {
        if (stack[i] === tagName) {
          stack.splice(i, 1);
          break;
        }
      }
      continue;
    }

    if (tagText.endsWith('/>')) {
      continue;
    }

    stack.push(tagName);
  }

  return stack;
}

export function getDefTagCompletionLabels(
  document: vscode.TextDocument,
  position: vscode.Position
): string[] {
  const textBeforeCursor = getTextBeforePosition(document, position);
  const stack = getOpenTagStack(textBeforeCursor);
  const currentTag = stack[stack.length - 1];
  const parentTag = stack[stack.length - 2];
  const trimmedText = textBeforeCursor.trimEnd();

  if ((currentTag === 'Type' || currentTag === 'Arg') && /ARRAY\s*<$/i.test(trimmedText)) {
    // engine source FixedArrayType::initialize strictly requires the <of> child node to declare the element type
    return ['of'];
  }

  if (!currentTag || currentTag === 'root') {
    return TOP_LEVEL_DEF_TAGS;
  }

  if (currentTag === 'Properties') {
    return [];
  }

  if (currentTag === 'Interfaces') {
    return ['Interface', 'interface', 'Type', 'type'];
  }

  if (currentTag === 'Components' || currentTag === 'Parent') {
    return [];
  }

  if (currentTag === 'Volatile') {
    return ['position', 'yaw', 'pitch', 'roll', 'optimized'];
  }

  if (TOP_LEVEL_DEF_TAGS.includes(currentTag) && currentTag !== 'DetailLevels' && currentTag !== 'Interfaces') {
    return [];
  }

  if (currentTag === 'DetailLevels') {
    return DETAIL_LEVEL_TAGS;
  }

  if (DETAIL_LEVEL_TAGS.includes(currentTag) && parentTag === 'DetailLevels') {
    return DETAIL_LEVEL_VALUE_TAGS;
  }

  if (parentTag === 'Properties') {
    return PROPERTY_CHILD_TAGS;
  }

  if (parentTag === 'BaseMethods' || parentTag === 'CellMethods') {
    return BASE_OR_CELL_METHOD_CHILD_TAGS;
  }

  if (parentTag === 'ClientMethods') {
    return CLIENT_METHOD_CHILD_TAGS;
  }

  return [];
}

/**
 * SP-3: detect cursor inside a string literal of addSpaceGeometryMapping(...).
 * lineText is the line prefix up to the cursor. Returns the typed prefix
 * inside the open string, or null when not in a target string context.
 */
export function getAddSpaceGeometryStringPrefix(lineText: string): { prefix: string } | null {
  const callIdx = lineText.indexOf('addSpaceGeometryMapping');
  if (callIdx < 0) {
    return null;
  }
  const openIdx = lineText.indexOf('(', callIdx);
  if (openIdx < 0) {
    return null;
  }
  let inString: string | null = null;
  let stringStart = -1;
  let depth = 0;
  for (let i = openIdx; i < lineText.length; i += 1) {
    const ch = lineText[i];
    if (inString) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === inString) {
        inString = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      inString = ch;
      stringStart = i + 1;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1;
    } else if (ch === ')' || ch === ']' || ch === '}') {
      depth -= 1;
      if (depth <= 0) {
        return null; // left the call
      }
    }
  }
  if (!inString || depth < 1) {
    return null;
  }
  return { prefix: lineText.slice(stringStart) };
}

/**
 * LSP CompletionItemKind numeric → vscode.CompletionItemKind (kode-server projection:
 * method=2/type/entity/alias=7(Class)/property=10(Property); everything else falls to Text).
 */
function completionKindFromLsp(lspKind: number): vscode.CompletionItemKind {
  switch (lspKind) {
    case 2:
      return vscode.CompletionItemKind.Method;
    case 10:
      return vscode.CompletionItemKind.Property;
    case 7:
      return vscode.CompletionItemKind.Class;
    default:
      // Rust only projects 2/7/10; unknown numerics fall to Class (the type bucket) as a conservative fallback.
      return vscode.CompletionItemKind.Class;
  }
}

/**
 * Rust entries → registered as resolve round-trip payload (RUST-135): resolveCompletionItem uses it to
 * distinguish "Rust-provided entries" (documentation completed lazily via completionItem/resolve) from
 * "existing TS chain entries" (documentation already assembled at provide time, returned as-is). In-process object
 * references are stored directly; no private fields hung off CompletionItem.
 */
const rustResolveData = new WeakMap<vscode.CompletionItem, { label: string; detail?: string; data: Record<string, unknown> }>();

/** kode-server completion face → vscode.CompletionItem[] (label/kind/detail + RUST-135
 * sortText/filterText/snippet projection; data registered for the resolve round-trip) */
export function lspCompletionToVscode(face: LspCompletionReportFace): vscode.CompletionItem[] {
  return face.items.map(item => {
    const completion = new vscode.CompletionItem(item.label, completionKindFromLsp(item.kind));
    if (item.detail) {
      completion.detail = item.detail;
    }
    if (item.sortText) {
      completion.sortText = item.sortText;
    }
    if (item.filterText) {
      completion.filterText = item.filterText;
    }
    if (item.insertText && item.insertTextFormat === 2) {
      completion.insertText = new vscode.SnippetString(item.insertText);
    }
    if (item.data) {
      rustResolveData.set(completion, { label: item.label, detail: item.detail, data: item.data });
    }
    return completion;
  });
}

export class KBEngineCompletionProvider implements vscode.CompletionItemProvider {
  // builtin property completion (user order 2026-10-21 builtin property list 3): the self. context needs def
  // ownership-face fallback, optionally injectable; when absent only the directory domain decides the face (existing no-arg cases unchanged).
  constructor(
    private readonly entityMappingManager?: EntityMappingManager,
    // KSEM-DATA-02: shared data key completion consumer face (optional injection; when absent this face silently yields,
    // existing no-arg cases unchanged)
    private readonly dataDictIndex?: GlobalDataDictIndex,
    // KODE-DICTTYPE-001: plain dict container key completion (optional injection; when absent this face silently yields)
    private readonly dictValueTypes?: DictValueTypeStore
  ) {}

  provideCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position,
    token?: vscode.CancellationToken
  ): vscode.ProviderResult<vscode.CompletionItem[] | vscode.CompletionList> {
    if (token?.isCancellationRequested) return null;
    // KSEM-CELL-04: cellData string key positions (`self.cellData["…"` / `.get("…"`)
    // → Rust key-universe completion. In key-position context def-chain member completion is ineffective, and this takes over before the Rust-first
    // decision; non-entity script faces (key completion returns null) fall back to the existing synchronous chain — the non-key-position
    // path's synchronous return contract is unchanged; existing consumers are unaffected.
    const cellCtx = cellDataKeyCompletionContext(
      [document.lineAt(position.line).text],
      0,
      position.character
    );
    if (cellCtx) {
      return this.provideCellDataKeyCompletions(document, position, cellCtx, token).then(
        items => (items !== null ? items : this.provideCompletionItemsSync(document, position, token))
      );
    }
    // KSEM-DATA-02: shared data dict key positions (`KBEngine.globalData["…"` / `.get("…"`
    // including aliases) → index key-family completion (keys + write origins). In key-position context the def chain/Rust faces
    // are both ineffective; this takes over before the Rust-first decision; no index or switch off → null, index lacking this key family
    // → [] (key positions give no items), all falling back to the existing synchronous chain — the non-key-position path's synchronous contract is unchanged.
    const dataDictCtx = dataDictKeyCompletionContext(
      document.lineAt(position.line).text,
      position.character,
      getKbeAliases(document.getText())
    );
    if (dataDictCtx) {
      return this.provideDataDictKeyCompletions(document, position, dataDictCtx, token).then(
        async items =>
          items !== null ? items : this.provideCompletionItemsSync(document, position, token)
      );
    }
    // KSEM-DATA-06: spaceData key positions (`KBEngine.setSpaceData(<sid>, "…"` / get /
    // del, including aliases) → space data key-family completion. In key-position context the def chain/Rust faces are both ineffective;
    // this takes over before the Rust-first decision; switch off → null, dynamic spaceID (unresolvable) → []
    // (dynamic spaces are not merged into one definite object, no key fabrication), empty family/empty after filtering → [] (key position
    // gives no items), all falling back to the existing synchronous chain — the non-key-position path's synchronous contract is unchanged.
    const spaceDataCtx = spaceDataKeyCompletionContext(
      document.lineAt(position.line).text,
      position.character,
      getKbeAliases(document.getText())
    );
    if (spaceDataCtx) {
      return this.provideSpaceDataKeyCompletions(document, position, spaceDataCtx, token).then(
        async items =>
          items !== null ? items : this.provideCompletionItemsSync(document, position, token)
      );
    }
    // KODE-DICTTYPE-001: plain dict container key positions (`CONFIG["par` / `self.config.get(`
    // included) → container key-family completion analyzed by this file (keys + inferred type + frozen annotation). Non-
    // plain container receivers (KBEngine.* owned by the face above) → null falls back to the sync chain; the existing key-position
    // path contract is unchanged.
    const dictValueCtx = dictValueKeyCompletionContext(
      document.lineAt(position.line).text,
      position.character,
      position.line
    );
    if (dictValueCtx && this.dictValueTypes) {
      return this.provideDictValueKeyCompletions(document, position, dictValueCtx).then(
        items => (items !== null ? items : this.provideCompletionItemsSync(document, position, token))
      );
    }
    // KSEM-STRUCT-02: FIXED_DICT subfield subscript-chain key positions (nested ["k"]["k2"] / .get("k")
    // and the first level of any FIXED_DICT-typed def property) → types.xml field completion. Like the cellData key position,
    // this precedes the Rust-first decision (in string key positions neither the def chain nor Rust completion faces are effective);
    // the cellData first-level key position is already taken over by the RPC universe face above (builtin/cross-def closure is more complete); this face
    // only handles its nested levels and other FD receivers. Unresolvable (non-FD root/broken chain) → null falls back to
    // the existing chain; the non-key-position path contract is unchanged.
    const fdChainCtx = fixedDictSubscriptContextAt(
      document.lineAt(position.line).text,
      position.character
    );
    if (fdChainCtx?.cursor === 'open-key') {
      return this.provideFixedDictKeyCompletions(document, position, fdChainCtx, token).then(
        items => (items !== null ? items : this.provideCompletionItemsSync(document, position, token))
      );
    }
    // 2026-11-08 user order "switch directly": under the service track, completion goes Rust first (corpus documentation). When Rust
    // decides a context and has entries, Rust wins; an empty set (null or items=[]) falls back to the existing TS chain
    // (the method face's def chain and TS's KBENGINE_HOOKS differ semantically; with an empty Rust set, yield,
    // and when not empty, the Rust face's items are members declared by the def chain — direct-switch semantics).
    if (getKodeCoreShadowGate()?.serveFromRust()) {
      return this.provideCompletionRustFirst(document, position, token);
    }
    return this.provideCompletionItemsSync(document, position, token);
  }

  /** Rust-first completion: use any non-empty Rust entry set, otherwise fall back to the existing TS chain. */
  private async provideCompletionRustFirst(
    document: vscode.TextDocument,
    position: vscode.Position,
    token?: vscode.CancellationToken
  ): Promise<vscode.CompletionItem[]> {
    const report = await serveCompletionFromRust(document, position);
    if (token?.isCancellationRequested) return [];
    if (report && report.items.length > 0) {
      return lspCompletionToVscode(report);
    }
    const tsResult = await this.provideCompletionItemsSync(document, position, token);
    return tsResult ?? [];
  }

  /**
   * resolve lazy detail (RUST-135): Rust-provided entries (rustResolveData registered) →
   * completionItem/resolve recomputes the documentation face (type/Flags/signature/facet/origin) and fills in
   * documentation; existing TS chain entries (documentation already assembled at provide time) return
   * as-is. resolve failure/corpus missing → no empty documentation attached, entry keeps its existing face (LSP allows
   * resolve to return as-is).
   */
  async resolveCompletionItem(
    item: vscode.CompletionItem,
    token?: vscode.CancellationToken
  ): Promise<vscode.CompletionItem> {
    const registered = rustResolveData.get(item);
    if (!registered) {
      return item;
    }
    const enrichment = await serveCompletionResolveFromRust(registered);
    if (token?.isCancellationRequested || !enrichment?.documentation) {
      return item;
    }
    item.documentation = new vscode.MarkdownString(enrichment.documentation.value);
    if (enrichment.detail) {
      item.detail = enrichment.detail;
    }
    return item;
  }

  /** Existing TS completion chain (the original provideCompletionItems body, reused by the Rust fallback). */
  private provideCompletionItemsSync(
    document: vscode.TextDocument,
    position: vscode.Position,
    token?: vscode.CancellationToken
  ): vscode.ProviderResult<vscode.CompletionItem[]> {
    if (token?.isCancellationRequested) return null;
    const line = document.lineAt(position.line);
    const lineText = line.text.substring(0, position.character);
    const items: vscode.CompletionItem[] = [];

    if (lineText.match(/<(Type|Arg|of)>\s*\w*$/)) {
      getKnownTypeSuggestions(document, token).forEach(type => {
        const item = new vscode.CompletionItem(type.name, vscode.CompletionItemKind.Class);
        item.detail = type.detail;
        item.documentation = new vscode.MarkdownString(type.documentation);
        items.push(item);
      });
      return token?.isCancellationRequested ? null : items;
    }

    if (lineText.match(/<Flags>\s*\w*$/)) {
      KBENGINE_FLAGS.forEach(flag => {
        const item = new vscode.CompletionItem(flag.name, vscode.CompletionItemKind.Enum);
        item.detail = flag.detail;
        item.documentation = new vscode.MarkdownString(flag.documentation);
        items.push(item);
      });
      return items;
    }

    if (lineText.match(/<DetailLevel>\s*\w*$/)) {
      DETAIL_LEVELS.forEach(level => {
        const item = new vscode.CompletionItem(level, vscode.CompletionItemKind.Constant);
        items.push(item);
      });
      return items;
    }

    if (lineText.endsWith('<')) {
      return createCompletionItems(
        getDefTagCompletionLabels(document, position),
        vscode.CompletionItemKind.Property
      );
    }

    const openTags = getOpenTagStack(getTextBeforePosition(document, position));
    const enclosingTag = openTags[openTags.length - 1];
    const inMethodsSection =
      enclosingTag === 'BaseMethods' || enclosingTag === 'CellMethods' || enclosingTag === 'ClientMethods';
    const methodPrefixMatch = lineText.match(/<([A-Za-z][A-Za-z0-9_]*)$/);

    if (inMethodsSection && methodPrefixMatch) {
      const methodName = methodPrefixMatch[1].toLowerCase();
      // Bilingual hook copy (same rule as the hook hover face): zh-cn takes the Chinese fields
      // and the l10n category translation, en the English fields and the English source string.
      const copyLang = getHoverLanguage();
      const zhCopy = copyLang.startsWith('zh');
      KBENGINE_HOOKS.forEach(hook => {
        if (hook.name.toLowerCase().startsWith(methodName)) {
          const item = new vscode.CompletionItem(hook.name, vscode.CompletionItemKind.Method);
          const categoryName = zhCopy ? vscode.l10n.t(HOOK_CATEGORY_NAMES[hook.category]) : HOOK_CATEGORY_NAMES[hook.category];
          const description = pickHookCopy(copyLang, hookCopyPair(hook, 'description'));
          const documentation = pickHookCopy(copyLang, hookCopyPair(hook, 'documentation'));
          const timing = pickHookCopy(copyLang, hookCopyPair(hook, 'timing'));
          item.detail = `${categoryName} - ${description}`;
          item.documentation = new vscode.MarkdownString(
            `**${hook.name}**\n\n${documentation}\n\n${zhCopy ? '调用时机' : 'When invoked'}: ${timing}\n\n${zhCopy ? '签名' : 'Signature'}:\n\`\`\`python\n${hook.signature}\n\`\`\``
          );
          items.push(item);
        }
      });
      return items;
    }

    if (document.fileName.endsWith('.py') || document.fileName.endsWith('.def')) {
      // builtin property completion (user order 2026-10-21 builtin property list 3): inside entity scripts the self.<segment>
      // context yields the property items of the owning face (single segment; multi-segment access like self.cell.X is not taken over);
      // non-entity scripts are not taken over (returns empty, does not shadow the existing chain).
      // when kbengine.entity.builtinProperties=false the whole face yields and falls back to the original chain.
      if (document.fileName.endsWith('.py')) {
        const selfContext = getPythonSelfCompletionContext(lineText);
        if (
          getLanguageFeatureConfig().entityBuiltinProperties &&
          selfContext &&
          selfContext.parentPath === ''
        ) {
          return this.provideBuiltinPropertyCompletions(document);
        }

        // SP-1: entry script (kbemain) module-level SPI — `def on...` prefix completion.
        // effective only for component entry script paths; entity scripts (Avatar.py etc.) are not taken over.
        const entryDefMatch = lineText.match(/def\s+(on\w*)$/);
        if (entryDefMatch && isComponentEntryScriptFile(document.fileName, 'cellapp')) {
          const prefix = entryDefMatch[1].toLowerCase();
          const entryCopyLang = getHoverLanguage();
          const entryZhCopy = entryCopyLang.startsWith('zh');
          KBENGINE_ENTRY_HOOKS.forEach(hook => {
            if (hook.name.toLowerCase().startsWith(prefix)) {
              const item = new vscode.CompletionItem(hook.name, vscode.CompletionItemKind.Method);
              const description = pickEntryHookCopy(entryCopyLang, hook, 'description');
              const documentation = pickEntryHookCopy(entryCopyLang, hook, 'documentation');
              const timing = pickEntryHookCopy(entryCopyLang, hook, 'timing');
              item.detail = `Entry Script (${hook.component}) - ${description}`;
              item.documentation = new vscode.MarkdownString(
                `**${hook.name}**\n\n${documentation}\n\n${entryZhCopy ? '调用时机' : 'When invoked'}: ${timing}\n\n${entryZhCopy ? '签名' : 'Signature'}:\n\`\`\`python\n${hook.signature}\n\`\`\``
              );
              items.push(item);
            }
          });
          return items;
        }

        // SP-3: addSpaceGeometryMapping string arguments (path 3rd param / params dict values)
        // → scan workspace+assetsRoot for *.navmesh/*.tmx path completion.
        const navString = getAddSpaceGeometryStringPrefix(lineText);
        if (navString !== null) {
          return this.provideNavPathCompletions(document, navString.prefix, token);
        }
      }

      if (lineText.match(/KBEngine\.[a-zA-Z]*$/)) {
        const role = pythonProcessFromPath(document.fileName);
        KBENGINE_RELOAD_FUNCTIONS
          .filter(fn => fn.name.startsWith('KBEngine.') && (!role ||
            processApiSymbols(role).some(symbol => symbol.name === fn.name.slice('KBEngine.'.length))))
          .forEach(fn => {
            const shortName = fn.name.replace('KBEngine.', '');
            const item = new vscode.CompletionItem(shortName, vscode.CompletionItemKind.Function);
            item.detail = fn.detail;
            item.documentation = new vscode.MarkdownString(fn.documentation);
            items.push(item);
          });
        return items;
      }

      if (lineText.match(/importlib\.[a-zA-Z]*$/)) {
        const fn = KBENGINE_RELOAD_FUNCTIONS.find(f => f.name === 'importlib.reload');
        // unreachable (batch 64 verdict): KBENGINE_RELOAD_FUNCTIONS is a module-level static whitelist,
        // always containing 'importlib.reload' (src/kbengineMetadata.ts), so fn is always true.
        // the exact single-line range removes only that if's branch entry; the completion item construction keeps the covered one counted in the denominator.
        /* istanbul ignore start */
        if (fn) {
        /* istanbul ignore stop */
          const item = new vscode.CompletionItem('reload', vscode.CompletionItemKind.Function);
          item.detail = fn.detail;
          item.documentation = new vscode.MarkdownString(fn.documentation);
          items.push(item);
        }
        return items;
      }
    }

    return items;
  }

  /**
   * cellData key-position completion (KSEM-CELL-04): string key positions inside entity cell/base scripts →
   * Rust key universe (defField/builtin/componentSlot three faces, CELL-01/02/03 semantics).
   * Honest boundary: non-entity script faces return null (no takeover, no mixing in other entities/roles); Rust
   * unavailable/malformed → [] (key positions give no items, same as existing behavior — the original chain never had
   * items for key-position text); the def universe is supplied via Parent/Interfaces/component-type closure; missing files
   * are absent, no guessing. Replacement range = exact range of the fragment inside quotes (quotes excluded).
   */
  private async provideCellDataKeyCompletions(
    document: vscode.TextDocument,
    position: vscode.Position,
    ctx: CellDataKeyCompletionContext,
    token?: vscode.CancellationToken
  ): Promise<vscode.CompletionItem[] | null> {
    const role = cellScriptRoleAndEntity(document.fileName);
    if (!role) {
      return null; // client/bots/other roles: no takeover (the cellData face is unreachable)
    }
    // KSEM-CELL-15: def text is read through the dirty overlay — unsaved def edits enter the key universe immediately
    const defs = collectCellDataDefUniverse(role.entity, (name, category) =>
      findDefinitionTextByCategory(name, category, document));
    const keys = await fetchCellDataKeys(role.entity, defs);
    if (token?.isCancellationRequested) {
      return [];
    }
    if (!keys) {
      return []; // Rust unavailable/malformed: key positions complete nothing, never fabricate keys
    }
    const range = new vscode.Range(position.line, ctx.replaceStart, position.line, position.character);
    return keys.map(entry => {
      const item = new vscode.CompletionItem(
        entry.key,
        entry.kind === 'builtin' ? vscode.CompletionItemKind.Constant : vscode.CompletionItemKind.Field
      );
      const detailParts: string[] = [];
      if (entry.typeLabel) {
        detailParts.push(entry.typeLabel);
      }
      if (entry.sourceFile) {
        detailParts.push(entry.sourceLine != null ? `${entry.sourceFile}:${entry.sourceLine}` : entry.sourceFile);
      }
      if (detailParts.length > 0) {
        item.detail = detailParts.join(' · ');
      }
      item.range = range;
      return item;
    });
  }

  /**
   * shared data dict key-position completion (KSEM-DATA-02): globalData/baseAppData/cellAppData
   * string key positions → same-root same-dict index key family (key = normalized signature; identifier keys resolve by
   * their real module-level constant binding; same-name identifiers with different values form different families). detail = write count · first write
   * file:line (1-based); pure-read key families are honestly marked "no write points", no origin fabricated. Honest boundary: no index/
   * switch off → null (no takeover); index lacking the key family/no match after filtering → [] (key positions give no items,
   * no key fabrication). Project isolation follows the AUD-068 root identity key: only this project's (root) key families are listed.
   * Replacement range = exact range of the fragment inside quotes (quotes excluded).
   */
  private async provideDataDictKeyCompletions(
    document: vscode.TextDocument,
    position: vscode.Position,
    ctx: DataDictKeyCompletionContext,
    token?: vscode.CancellationToken
  ): Promise<vscode.CompletionItem[] | vscode.CompletionList | null> {
    const index = this.dataDictIndex;
    if (!index || !isPythonDataDictIndexEnabled()) {
      return null;
    }
    // AUD-072+RUST-004-W1: cancellation stops immediately; on budget exhaustion (pending) no unbounded wait for the initial scan —
    // use queryKeyFamiliesMarked to take the partially indexed real key families, mark the list
    // isIncomplete (later editor input re-queries; refreshes naturally once the initial scan completes), do not
    // package the cold empty set as a complete empty result.
    const readiness = await awaitDataDictIndexReady(index, token);
    if (readiness === 'cancelled') {
      return [];
    }
    // KSEM-DATA-04 process domain: query file out of domain (base process hitting cellAppData keys) has no such property at runtime,
    // key positions give no items (the hover side explains the mechanism); role-agnostic is not blocked
    const domain = dataDictProcessDomain(ctx.dict);
    const docRole = pythonProcessFromPath(document.fileName);
    const docOutOfDomain = !!(domain && docRole && !domain.has(docRole));
    const marked = index.queryKeyFamiliesMarked(ctx.dict, resolveScopeRoot(document.uri.fsPath));
    const families = marked.families;
    if (token?.isCancellationRequested) {
      return [];
    }
    if (families.length === 0) {
      // not ready: isIncomplete empty list (continued editor input re-queries; refreshes after the initial scan completes),
      // no final answer packaged; ready but genuinely empty: [] (this dict has no keys in this project: key positions give no items, no key fabrication)
      return marked.ready ? [] : new vscode.CompletionList([], true);
    }
    const range = new vscode.Range(position.line, ctx.replaceStart, position.line, position.character);
    const items: vscode.CompletionItem[] = [];
    for (const family of families) {
      if (!family.keySignature.startsWith(ctx.partial)) {
        continue;
      }
      // domain-scoped dict: only in-domain access points count — key families with purely cross-domain write points have no such key at runtime, no items;
      // write counts/first write point also count only in-domain (cross-domain write points do not enter detail; honestly no origin fabricated)
      const inDomainSites = docOutOfDomain
        ? []
        : family.sites.filter(site => dataDictSiteInDomain(site.file, ctx.dict));
      if (inDomainSites.length === 0) {
        continue;
      }
      const writes = inDomainSites.filter(site => site.kind === 'write');
      const firstWrite = writes[0];
      const detailParts = [l10nText('{count} write site(s)', { count: writes.length })];
      if (firstWrite) {
        detailParts.push(`${path.basename(firstWrite.file)}:${firstWrite.line + 1}`);
      } else {
        detailParts.push(l10nText('no write site'));
      }
      const item = new vscode.CompletionItem(
        family.keySignature,
        vscode.CompletionItemKind.Variable
      );
      item.detail = detailParts.join(' · ');
      item.range = range;
      items.push(item);
    }
    // RUST-004-W1: not-yet-ready partial key families are listed anyway (partial real content), list marked
    // isIncomplete — later editor input re-queries; completes naturally after the initial scan; no final answer packaged
    return marked.ready ? items : new vscode.CompletionList(items, true);
  }

  /**
   * KODE-DICTTYPE-001 ordinary dict key completion: receivers this file's
   * analysis recognized (module CONFIG / self attribute / function-local
   * dict). detail = inferred union types (+frozen tag when the container had
   * a single literal init and no later mutation in-file). No matching keys
   * → [](key position offers nothing, never invented); receiver not an
   * ordinary dict container → null (the sync chain answers).
   */
  private async provideDictValueKeyCompletions(
    document: vscode.TextDocument,
    position: vscode.Position,
    ctx: DictValueKeyCompletionContext
  ): Promise<vscode.CompletionItem[] | null> {
    const store = this.dictValueTypes;
    if (!store) {
      return null;
    }
    store.syncDocument(document); // current edits included, zero staleness
    const queries = store.resolveReceiver(document, ctx);
    if (queries.length === 0) {
      return []; // key position offers nothing, never invented
    }
    const range = new vscode.Range(position.line, ctx.replaceStart, position.line, position.character);
    const items: vscode.CompletionItem[] = [];
    for (const query of queries) {
      const typeLabel = query.types.join(' | ');
      const detail = query.frozen ? `${typeLabel} · frozen` : typeLabel;
      const item = new vscode.CompletionItem(query.entry.key, vscode.CompletionItemKind.Variable);
      item.detail = detail;
      item.range = range;
      items.push(item);
    }
    return items;
  }

  /**
   * spaceData key-position completion (KSEM-DATA-06): `alias.setSpaceData(<sid>, "` /
   * get / del second argument → same spaceID key family (the engine stores per space; key identity =
   * (spaceID, key) exact equality). detail = write count · first write point file:line (1-based);
   * pure-read key families honestly marked "no write points". Honest boundary: switch off → null (no takeover);
   * dynamic spaceID (neither int literal nor int constant binding resolves) → [] (dynamic spaces are not
   * merged into one definite object, no key fabrication, no borrowing families across spaces); empty family/no prefix match for the fragment →
   * []; cold index not ready (budget exhausted) → isIncomplete list + partial real key families
   * (RUST-004-W2; the editor re-queries after the initial scan and completes naturally). Replacement range = exact range of the fragment inside
   * quotes (quotes excluded; quote not opened = cursor position).
   */
  private async provideSpaceDataKeyCompletions(
    document: vscode.TextDocument,
    position: vscode.Position,
    ctx: SpaceDataKeyCompletionContext,
    token?: vscode.CancellationToken
  ): Promise<vscode.CompletionItem[] | vscode.CompletionList | null> {
    if (!isSpaceDataIndexEnabled()) {
      return null;
    }
    const index = getSpaceDataIndex();
    // RUST-004-W2: cancellation stops immediately; on budget exhaustion (pending) no unbounded wait for the initial scan — use
    // queryFamiliesForSpaceMarked to take the partially indexed real key families, mark the list
    // isIncomplete (later editor input re-queries; refreshes naturally once the initial scan completes), do not
    // package the cold empty set as a complete empty result.
    const readiness = await awaitSpaceDataIndexReady(index, token);
    if (readiness === 'cancelled') {
      return [];
    }
    index.syncDocument(document); // current document edits enter the index immediately; zero staleness for the file itself
    if (token?.isCancellationRequested) {
      return [];
    }
    if (ctx.spaceIdSignature === null) {
      return []; // dynamic space: not merged into one definite object; key positions give no items
    }
    const marked = index.queryFamiliesForSpaceMarked(ctx.spaceIdSignature);
    const families = marked.families;
    if (families.length === 0) {
      // not ready: isIncomplete empty list (continued editor input re-queries; refreshes after the initial scan completes),
      // no final answer packaged; ready but genuinely empty: [] (this space has no keys yet: key positions give no items, no key fabrication)
      return marked.ready ? [] : new vscode.CompletionList([], true);
    }
    const range = new vscode.Range(position.line, ctx.replaceStart, position.line, position.character);
    const items: vscode.CompletionItem[] = [];
    for (const family of families) {
      if (!family.keySignature.startsWith(ctx.partial)) {
        continue;
      }
      const writes = family.sites.filter(site => site.fn === 'setSpaceData');
      const firstWrite = writes[0];
      const detailParts = [l10nText('{count} write site(s)', { count: writes.length })];
      if (firstWrite) {
        detailParts.push(`${path.basename(firstWrite.file)}:${firstWrite.line + 1}`);
      } else {
        detailParts.push(l10nText('no write site'));
      }
      const item = new vscode.CompletionItem(
        family.keySignature,
        vscode.CompletionItemKind.Variable
      );
      item.detail = detailParts.join(' · ');
      item.range = range;
      items.push(item);
    }
    // RUST-004-W2: not-yet-ready partial key families are listed anyway (partial real content), list marked
    // isIncomplete — later editor input re-queries; completes naturally after the initial scan; no final answer packaged
    return marked.ready ? items : new vscode.CompletionList(items, true);
  }

  /**
   * FIXED_DICT subfield key-position completion (KSEM-STRUCT-02): a subscript chain opening a key-string position →
   * per-field completion of the container type after the whole chain prefix resolves (detail = value annotation · types.xml
   * declaration line, same style as the cellData key position). Honest boundary: no manager/no root context/receiver root not
   * FIXED_DICT, unknown key or broken chain in the middle → null (no takeover, no key fabrication); replacement range =
   * exact range of the fragment inside quotes (quotes excluded).
   */
  private async provideFixedDictKeyCompletions(
    document: vscode.TextDocument,
    position: vscode.Position,
    ctx: FixedDictSubscriptChainContext,
    token?: vscode.CancellationToken
  ): Promise<vscode.CompletionItem[] | null> {
    const manager = this.entityMappingManager;
    if (!manager || typeof manager.resolvePropertyDefinitionInfo !== 'function') {
      return null;
    }
    const workspaceRoot = getWorkspaceRootForDocument(document);
    if (!workspaceRoot) {
      return null;
    }
    const openIndex = ctx.segments.length - 1;
    const openSegment = ctx.segments[openIndex];
    if (!openSegment || openSegment.kind !== 'key' || openSegment.keyEnd !== null) {
      return null;
    }
    const documentText = document.getText();
    const documentLines = documentText.split(/\r?\n/);
    // KSEM-STRUCT-03: registry moved forward so receivers get typed (iteration targets/subscript RHS element types)
    const customTypes = getEntityCustomTypesSnapshot(workspaceRoot);
    // KSEM-SER-04: createObjFromDict argument = wire-form FD (receiver = argument name,
    // key positions = types.xml declared fields) — takes over before memory-form root resolution
    const inputContainer = resolveCreateObjFromDictInputReceiver(
      documentText,
      resolveCreateObjFromDictInputBindings(
        documentText,
        implBindingsForDocument(customTypes, document.fileName)
      ),
      position.line,
      ctx.receiver
    );
    if (inputContainer) {
      const inputResolution = resolveWireDictSubscriptKeyFromContainer(
        inputContainer,
        ctx.segments.slice(0, openIndex),
        '',
        customTypes
      );
      if (!inputResolution || token?.isCancellationRequested) {
        return null;
      }
      return this.fixedDictKeyCompletionsOf(inputResolution.container, ctx, position, customTypes);
    }
    const rootTypeName = await fixedDictChainRootType(
      ctx.receiver,
      documentLines,
      position.line,
      async propertyName => {
        if (token?.isCancellationRequested) {
          return null;
        }
        const location = await manager.resolvePropertyDefinitionInfo(
          document.fileName,
          propertyName,
          propertyName
        );
        return location?.typeName ?? null;
      },
      customTypes
    );
    if (!rootTypeName || token?.isCancellationRequested) {
      return null;
    }
    const resolution = resolveFixedDictSubscriptKey(
      rootTypeName,
      ctx.segments.slice(0, openIndex),
      '',
      customTypes
    );
    if (!resolution || token?.isCancellationRequested) {
      return null;
    }
    return this.fixedDictKeyCompletionsOf(resolution.container, ctx, position, customTypes);
  }

  /**
   * key completion item construction (shared by the memory-form and argument wire-form resolution faces): container field by field,
   * detail = value annotation · types.xml declaration line; replacement range = exact range of the fragment inside quotes.
   */
  private fixedDictKeyCompletionsOf(
    container: CustomTypeInfo,
    ctx: FixedDictSubscriptChainContext,
    position: vscode.Position,
    customTypes: readonly CustomTypeInfo[]
  ): vscode.CompletionItem[] {
    const range = new vscode.Range(position.line, ctx.replaceStart, position.line, position.character);
    return container.properties.map(property => {
      const item = new vscode.CompletionItem(property.name, vscode.CompletionItemKind.Field);
      const annotation = resolveCustomTypePropertyAnnotation(property, customTypes);
      const detailParts: string[] = [];
      if (annotation && annotation !== PYTHON_TYPE_STUB_FALLBACK) {
        detailParts.push(annotation);
      }
      detailParts.push(`${path.basename(container.filePath)}:${property.line}`);
      item.detail = detailParts.join(' · ');
      item.range = range;
      return item;
    });
  }

  /**
   * builtin property items for the self. context (user order 3/4): directory-domain face decision first; when undecided and a
   * manager is injected, ask def ownership — a unique face gives the full face's properties; multi-face ambiguity or decided entity but no face
   * → only the 3 macro-public ones; non-entity (manager decides null and no directory domain) → empty list, no takeover.
   */
  /**
   * SP-3: scan workspace+assetsRoot for *.navmesh/*.tmx and offer relative
   * paths filtered by the typed string prefix. Empty result on no match
   * (does not block or error).
   */
  private async provideNavPathCompletions(
    document: vscode.TextDocument,
    prefix: string,
    token?: vscode.CancellationToken
  ): Promise<vscode.CompletionItem[]> {
    if (token?.isCancellationRequested) {
      return [];
    }
    const [navmeshes, tmxes] = await Promise.all([
      findFilesAcrossRoots('**/*.navmesh', null, token),
      findFilesAcrossRoots('**/*.tmx', null, token)
    ]);
    if (token?.isCancellationRequested) {
      return [];
    }
    const root = getWorkspaceRootForDocument(document);
    const items: vscode.CompletionItem[] = [];
    const seen = new Set<string>();
    for (const uri of [...navmeshes, ...tmxes]) {
      const abs = uri.fsPath.replace(/\\/g, '/');
      const rel = root
        ? path.relative(root, uri.fsPath).replace(/\\/g, '/')
        : abs;
      if (prefix && !rel.includes(prefix)) {
        continue;
      }
      if (seen.has(rel)) {
        continue;
      }
      seen.add(rel);
      const item = new vscode.CompletionItem(rel, vscode.CompletionItemKind.File);
      item.detail = abs.endsWith('.navmesh') ? 'navmesh' : 'tmx';
      item.documentation = abs;
      items.push(item);
    }
    return items;
  }

  private provideBuiltinPropertyCompletions(
    document: vscode.TextDocument
  ): vscode.ProviderResult<vscode.CompletionItem[]> {
    const pathFace = resolveEntityComponentFaceFromPath(document.fileName);
    if (pathFace) {
      return this.withDefPropertyCompletions(document, () =>
        createBuiltinPropertyCompletionItems(pathFace)
      );
    }
    const manager = this.entityMappingManager;
    if (!manager) {
      return [];
    }
    return manager
      .getEntityComponentFacesForPythonFile(document.fileName)
      .then(faces => {
        // null = no def ownership (non-entity) → no takeover; empty array/multi-face → only the 3 macro-public ones
        if (faces === null) {
          return [];
        }
        return this.withDefPropertyCompletions(document, () =>
          createBuiltinPropertyCompletionItems(faces.length === 1 ? faces[0] : null)
        );
      })
      .catch(() => []);
  }

  /** CREATE-06 prerequisite face (2026-11-27 user order "def properties into class never landed"):
   * self. completion merges in **properties declared by this entity's def** beyond builtins (entityMapping
   * propertyDefinitions already has declaration lines/types/domain slots; zero new indexing). pyright/pylance have no
   * implicit stub-merge channel for workspace sources (reproduced on local pyright 1.1.414: same-name per-
   * module stub does not take effect, `Cannot access attribute "hp"`); the only path for engine properties into pylance
   * is the user explicitly inheriting the base class (invasive, not done); kode's own completion face is the only controllable carrier.
   * def property item detail carries the declaration line + domain slot, same label form as builtin properties; same-name builtins win
   * (def same-name keys yield, no duplicate items). */
  private withDefPropertyCompletions(
    document: vscode.TextDocument,
    builtin: () => vscode.CompletionItem[]
  ): vscode.ProviderResult<vscode.CompletionItem[]> {
    const manager = this.entityMappingManager;
    if (!manager) {
      return builtin();
    }
    try {
      const index = manager.getIndexForPythonFile(document.fileName);
      if (!index || index.propertyDefinitions.length === 0) {
        return builtin();
      }
      const items = builtin();
      const seen = new Set(
        items.map(item => (typeof item.label === 'string' ? item.label : item.label.label))
      );
      for (const def of index.propertyDefinitions) {
        const propName = def.identity.symbolName;
        if (seen.has(propName)) {
          continue;
        }
        seen.add(propName);
        const typeText = def.runtimeTypeName ?? (def.typeName && def.typeName !== 'ANY' ? def.typeName : undefined);
        const item = new vscode.CompletionItem(
          { label: propName, description: typeText },
          vscode.CompletionItemKind.Property
        );
        const domains = def.domains.length ? def.domains.join('/') : 'base';
        item.detail = def.persistent
          ? l10nText('def 属性 — {domains}', { domains })
          : l10nText('def 属性 — {domains}, 非持久化', { domains });
        item.documentation = new vscode.MarkdownString(
          `声明: \`${def.defFile}:${def.line}\`` +
            (def.defaultValue ? `\n\n默认值: \`${def.defaultValue}\`` : '')
        );
        item.sortText = `~${propName}`; // builtin properties first, def properties next (lower sort code point)
        items.push(item);
      }
      return items;
    } catch {
      return builtin();
    }
  }
}

/** face properties → completion items (label right-column gray type text (Pylance style), detail face and read/write short sentences, documentation carries engine registration face evidence) */
export function createBuiltinPropertyCompletionItems(
  face: EntityComponentFace | null
): vscode.CompletionItem[] {
  return getEntityBuiltinPropertiesForFace(face).map(property => {
    // label uses the CompletionItemLabel form: name with right-column gray type text (user order 2026-10-21
    // form upgrade list 2), detail keeps the read/write/face short sentences (single formatter, same origin as hover);
    // Any slots follow the "only show if inferable" gate and show no type (right column empty, no Any degradation)
    const item = new vscode.CompletionItem(
      { label: property.name, description: hasKnownEntityBuiltinPropertyType(property) ? property.type : undefined },
      vscode.CompletionItemKind.Property
    );
    item.detail = formatEntityBuiltinPropertyDetail(face, property);
    item.documentation = new vscode.MarkdownString(`引擎注册面: \`${property.source}\``);
    return item;
  });
}

export interface KnownTypeContext {
  builtins: Set<string>;
  customTypes: Set<string>;
  entityTypes: Set<string>;
}

export interface KnownTypeSuggestion {
  name: string;
  detail: string;
  documentation: string;
}

export function getKnownTypeContext(document: vscode.TextDocument, token?: vscode.CancellationToken): KnownTypeContext {
  const builtins = new Set(KBENGINE_TYPES.map(type => type.name));
  const workspaceRoot = getWorkspaceRootForDocument(document);

  if (!workspaceRoot) {
    return {
      builtins,
      customTypes: new Set<string>(),
      entityTypes: new Set<string>()
    };
  }

  return {
    builtins,
    customTypes: token?.isCancellationRequested ? new Set<string>() : getRegisteredCustomTypes(workspaceRoot),
    entityTypes: token?.isCancellationRequested ? new Set<string>() : new Set(getRegisteredEntities(workspaceRoot).map(entity => entity.name))
  };
}

// IDE-NAV-013: correction candidates for unknown types — near spellings only from the registered set (after case normalization
// edit distance ≤ 2), stably sorted by distance and cut to 5; candidates same-name as the unknown (when already registered) are excluded,
// no near match, no guessing. Not auto-creating types.xml declarations is a hard boundary (candidates are only replacements).
export const TYPE_SUGGESTION_MAX_DISTANCE = 2;
export const TYPE_SUGGESTION_LIMIT = 5;

export function boundedEditDistance(left: string, right: string, max: number): number | null {
  if (Math.abs(left.length - right.length) > max) {
    return null;
  }
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let row = 1; row <= left.length; row += 1) {
    const current = [row];
    let rowMin = row;
    for (let column = 1; column <= right.length; column += 1) {
      const substitution = previous[column - 1] + (left[row - 1] === right[column - 1] ? 0 : 1);
      const cost = Math.min(substitution, previous[column] + 1, current[column - 1] + 1);
      current.push(cost);
      rowMin = Math.min(rowMin, cost);
    }
    if (rowMin > max) {
      return null;
    }
    previous = current;
  }
  const distance = previous[right.length];
  return distance > max ? null : distance;
}

export function findRegisteredTypeSuggestions(
  unknownName: string,
  registered: Iterable<string>
): string[] {
  const target = unknownName.toLowerCase();
  const hits: Array<{ name: string; distance: number }> = [];
  for (const candidate of registered) {
    if (candidate === unknownName) {
      continue;
    }
    const distance = boundedEditDistance(target, candidate.toLowerCase(), TYPE_SUGGESTION_MAX_DISTANCE);
    if (distance === null) {
      continue;
    }
    hits.push({ name: candidate, distance });
  }
  hits.sort((left, right) =>
    left.distance - right.distance || (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  return hits.slice(0, TYPE_SUGGESTION_LIMIT).map(hit => hit.name);
}

export function getKnownTypeSuggestions(document: vscode.TextDocument, token?: vscode.CancellationToken): KnownTypeSuggestion[] {
  const suggestions = new Map<string, KnownTypeSuggestion>();

  for (const type of KBENGINE_TYPES) {
    suggestions.set(type.name, {
      name: type.name,
      detail: type.detail,
      documentation: type.documentation
    });
  }

  const knownTypeContext = getKnownTypeContext(document, token);
  if (token?.isCancellationRequested) return [];
  for (const typeName of [...knownTypeContext.customTypes].sort()) {
    if (!suggestions.has(typeName)) {
      suggestions.set(typeName, {
        name: typeName,
        detail: 'Custom type',
        documentation: '来自 types.xml 的自定义类型。'
      });
    }
  }

  // alias pointing face (alias.xml; PR-012 gate G-C closure item): the parity recomputation face has the alias while
  // the provider lacks it, causing Rust-only differences; after this face is added, Rust completion ⊆ TS face.
  const workspaceRoot = getWorkspaceRootForDocument(document);
  if (workspaceRoot && !token?.isCancellationRequested) {
    for (const [aliasName, aliasType] of [...getRegisteredAliasTypes(workspaceRoot)].sort((a, b) => a[0].localeCompare(b[0]))) {
      if (!suggestions.has(aliasName)) {
        suggestions.set(aliasName, {
          name: aliasName,
          detail: aliasType,
          documentation: '来自 alias.xml 的别名指向。'
        });
      }
    }
  }

  for (const entityName of [...knownTypeContext.entityTypes].sort()) {
    if (!suggestions.has(entityName)) {
      suggestions.set(entityName, {
        name: entityName,
        detail: 'Entity type',
        documentation: '来自 entities.xml 的实体类型引用。'
      });
    }
  }

  return [...suggestions.values()];
}

export class PythonCompletionProvider implements vscode.CompletionItemProvider {
  constructor(
    private entityMappingManager: EntityMappingManager,
    private engineApiCatalog: EngineApiCatalog | null = null
  ) {}

  provideCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position,
    token?: vscode.CancellationToken
  ): vscode.ProviderResult<vscode.CompletionItem[] | vscode.CompletionList> {
    if (token?.isCancellationRequested) return null;
    const version = document.version;
    const result = this.computeCompletionItems(document, position);
    return token?.isCancellationRequested || document.version !== version ? null : result;
  }

  private computeCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position
  ): vscode.ProviderResult<vscode.CompletionItem[] | vscode.CompletionList> {
    const line = document.lineAt(position.line);
    const linePrefix = line.text.substring(0, position.character);

    // kbe/KBEngine/Math module symbol completion: only explicitly imported module aliases are recognized.
    // Math stays separate from the lowercase Python standard-library module and reuses the vector catalog.
    const sourceText = document.getText();
    const kbeAliases = getKbeAliases(sourceText);
    const mathAliases = getMathAliases(sourceText);
    const moduleAliases = new Set([...kbeAliases, ...mathAliases]);
    const moduleContext = getKbeCompletionContext(linePrefix, moduleAliases);
    if (moduleContext) {
      const entries = mathAliases.has(moduleContext.alias)
        ? filterMathSymbols(moduleContext.partialSymbol)
        : engineApiAdapter.filterSymbols(moduleContext.partialSymbol, pythonProcessFromPath(document.fileName));
      return entries.map(entry => {
        const item = new vscode.CompletionItem(
          entry.name,
          entry.kind === 'class' ? vscode.CompletionItemKind.Class : entry.kind === 'variable' ? vscode.CompletionItemKind.Variable : vscode.CompletionItemKind.Function
        );
        item.detail = entry.signature;
        item.documentation = new vscode.MarkdownString(
          kbeCompletionDocumentation(entry, vscode.env.language, getEngineVersion())
        );
        return item;
      });
    }

    const mathImportPartial = getMathFromImportCompletionPrefix(linePrefix);
    if (mathImportPartial !== null) {
      return filterMathSymbols(mathImportPartial).map(entry => {
        const item = new vscode.CompletionItem(entry.name, vscode.CompletionItemKind.Class);
        item.detail = entry.signature;
        item.documentation = new vscode.MarkdownString(
          kbeCompletionDocumentation(entry, vscode.env.language, getEngineVersion())
        );
        return item;
      });
    }

    const inferredMember = inferredMemberContext(linePrefix);
    if (inferredMember && inferredMember.receiver !== 'self') {
      const source = document.getText();
      const producer = inferredMemberProducer(source, inferredMember.receiver);
      const fact = producer ? queryPyreflyTypeFact(document, producer, position.line) : null;
      const members = fact ? inferredElementMembers(source, inferredMember.receiver, fact.type) : [];
      if (members.length > 0) {
        const prefix = inferredMember.partial.toLowerCase();
        return members
          .filter(member => !prefix || member.name.toLowerCase().startsWith(prefix))
          .map(member => {
            const kind = member.kind === 'method' ? vscode.CompletionItemKind.Method : vscode.CompletionItemKind.Field;
            const item = new vscode.CompletionItem(member.name, kind);
            item.detail = 'Inferred iterable element member';
            return item;
          });
      }
    }

    const completionContext = getPythonSelfCompletionContext(
      line.text.substring(0, position.character)
    );
    if (!completionContext) {
      return null;
    }

    const mapping = this.entityMappingManager.getMappingForPythonFile(document.fileName);

    if (!mapping) {
      // IDE-NAV-016: cold queries with the index not ready return a refreshable empty CompletionList
      // (isIncomplete=true; continued editor input re-queries the same prefix), not a fake final null;
      // no miss is recorded — re-querying the same prefix after the initial scan lands yields member completion. After the initial scan is done,
      // genuine no-ownership (non-entity .py) keeps null, no false claim of refreshability.
      if (!this.entityMappingManager.isInitialScanComplete()) {
        return new vscode.CompletionList([], true);
      }
      return null;
    }

    const items: vscode.CompletionItem[] = [];
    const partialLower = completionContext.partialSymbol.toLowerCase();
    const seenProperties = new Set<string>();

    if (completionContext.parentPath) {
      const nestedPrefix = `${completionContext.parentPath}.`;
      for (const [propPath, propInfo] of Object.entries(mapping.properties)) {
        if (!propPath.startsWith(nestedPrefix)) {
          continue;
        }

        const remainder = propPath.slice(nestedPrefix.length);
        const nextSegment = remainder.split('.')[0];
        if (!nextSegment) {
          continue;
        }

        if (partialLower && !nextSegment.toLowerCase().startsWith(partialLower)) {
          continue;
        }

        if (seenProperties.has(nextSegment)) {
          continue;
        }
        seenProperties.add(nextSegment);

        const item = new vscode.CompletionItem(nextSegment, vscode.CompletionItemKind.Property);
        item.detail = 'Nested Entity Property';
        item.documentation = new vscode.MarkdownString(
          `定义于: \`${path.basename(propInfo.defFile)}:${propInfo.line}\`\n\n从 .def 文件中的嵌套属性自动推导。`
        );
        items.push(item);
      }

      return items;
    }

    for (const [propName, propInfo] of Object.entries(mapping.properties)) {
      if (propName.includes('.')) {
        continue;
      }

      if (partialLower && !propName.toLowerCase().startsWith(partialLower)) {
        continue;
      }

      const item = new vscode.CompletionItem(propName, vscode.CompletionItemKind.Property);
      item.detail = 'Entity Property';
      item.documentation = new vscode.MarkdownString(
        `定义于: \`${path.basename(propInfo.defFile)}:${propInfo.line}\`\n\n从 .def 文件自动生成的实体属性。`
      );
      items.push(item);
    }

    for (const [methodName, methodDefinitions] of Object.entries(mapping.methods)) {
      if (partialLower && !methodName.toLowerCase().startsWith(partialLower)) {
        continue;
      }

      const primaryDefinition = methodDefinitions[0];
      if (!primaryDefinition) {
        continue;
      }

      const item = new vscode.CompletionItem(methodName, vscode.CompletionItemKind.Method);
      item.detail = primaryDefinition.exposed ? 'Entity Method (Exposed)' : 'Entity Method';
      // def method signatures shown along with completion (audit legacy commitment): params of a declared <Arg> carry type annotations,
      // both hover faces go through the same resolveEntityAnnotationType resolution chain (user order 2026-10-21);
      // no declared <Arg> is not fabricated (only self emitted)
      item.documentation = new vscode.MarkdownString(
        `\`${formatDefMethodSignature(getWorkspaceRootForDocument(document) ?? undefined, methodName, primaryDefinition.declaredArgs)}\`\n\n` +
        `定义于: \`${path.basename(primaryDefinition.defFile)}:${primaryDefinition.line}\`\n\n从 .def 文件自动生成的实体方法。`
      );
      items.push(item);
    }

    return items;
  }
}
