/**
 * KSEM-CFG-04 config completion provider shell (vscode adapter layer).
 *
 * The pure core is src/backend/configCompletion.ts (context parsing + key/value
 * suggestions); this shell only does: read the switch (kbengine.configCompletion,
 * default on) → take the defaults/custom trees from the resolve cache
 * (buildConfigTreePair; caller semantics: ensureConfigResolved is already wired
 * at every command entry, here the cache is only read, on a miss there are
 * silently no suggestions) → cache the contract extraction/field scan by tree
 * identity in a WeakMap → map to CompletionItem.
 *
 * Registration face = the config XML document selector (kbengine*.xml /
 * messages_fixed*.xml), zero overlap with the existing def/python/shell
 * completion selectors, no duplicate registration conflicts (acceptance clause).
 */
import * as vscode from 'vscode';
import {
  provideConfigCompletions,
  type ConfigCompletionItem,
} from './backend/configCompletion';
import { extractConfigContractsFromTree } from './backend/configContract';
import { scanConfigFieldIdentities } from './backend/configFieldIdentity';
import { SERVER_CONFIG_ITEM_DOCS } from './backend/serverConfigCatalog';
import { buildConfigTreePair } from './serverConfigMerge';
import type { ConfigXmlNode } from './serverConfigMerge';

export const CONFIG_COMPLETION_ENABLED_DEFAULT = true;

/** Config XML document selector (file-name pattern limited; language xml) */
export const CONFIG_COMPLETION_SELECTORS: vscode.DocumentSelector = [
  { language: 'xml', pattern: '**/kbengine.xml' },
  { language: 'xml', pattern: '**/kbengine_defaults.xml' },
  { language: 'xml', pattern: '**/messages_fixed.xml' },
  { language: 'xml', pattern: '**/messages_fixed_defaults.xml' },
];

const catalogSources: Record<string, string> = {};
for (const [key, doc] of Object.entries(SERVER_CONFIG_ITEM_DOCS)) {
  catalogSources[key] = doc.source;
}

interface PreparedAnalysis {
  scan: ReturnType<typeof scanConfigFieldIdentities>;
  extraction: ReturnType<typeof extractConfigContractsFromTree>;
}

const analysisCache = new WeakMap<ConfigXmlNode, PreparedAnalysis>();

/**
 * Cache the analysis products by default-tree identity (tree objects change with the resolve cache generation, WeakMap invalidates on its own).
 * Shared by the config completion provider and the config value diagnostics wiring (KSEM-CFG-05) — one and the same analysis.
 */
export function prepareConfigAnalysis(
  defaultsTree: ConfigXmlNode,
  customTree: ConfigXmlNode | null,
): PreparedAnalysis {
  const cached = analysisCache.get(defaultsTree);
  if (cached) {
    return cached;
  }
  const scan = scanConfigFieldIdentities(defaultsTree, customTree);
  const extraction = extractConfigContractsFromTree(defaultsTree, catalogSources, {
    file: 'resolved defaults snapshot (runtime tree; original text not re-read)',
    lineCount: null,
    note: '运行时仅持解析树未读原文(快照行数未知,如实标注);证据分级与夹具基线同源',
  });
  const prepared: PreparedAnalysis = { scan, extraction };
  analysisCache.set(defaultsTree, prepared);
  return prepared;
}

function toCompletionItems(items: readonly ConfigCompletionItem[]): vscode.CompletionItem[] {
  return items.map((item) => {
    const completion = new vscode.CompletionItem(item.label, item.kind === 'key'
      ? vscode.CompletionItemKind.Property
      : item.kind === 'enum-value'
        ? vscode.CompletionItemKind.EnumMember
        : vscode.CompletionItemKind.Keyword);
    completion.detail = item.detail;
    return completion;
  });
}

export class ConfigCompletionProvider implements vscode.CompletionItemProvider {
  provideCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position
  ): vscode.ProviderResult<vscode.CompletionItem[]> {
    if (
      !vscode.workspace
        .getConfiguration('kbengine')
        .get<boolean>('configCompletion.enabled', CONFIG_COMPLETION_ENABLED_DEFAULT)
    ) {
      return null;
    }
    const pair = buildConfigTreePair();
    if (pair.defaultsTree === null) {
      return null;
    }
    const { scan, extraction } = prepareConfigAnalysis(pair.defaultsTree, pair.customTree);
    const offset = document.offsetAt(position);
    return toCompletionItems(provideConfigCompletions(document.getText(), offset, scan, extraction));
  }
}
