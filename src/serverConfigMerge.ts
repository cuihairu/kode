import * as vscode from 'vscode';
import {
  getConfigResolved,
  invalidateConfigResolved,
  resolveCustomConfigXmlPath,
  type ConfigResolvedState,
  type ConfigResolveOverrides
} from './serverConfigResolve';
import { annotateConfigTree } from './backend/serverConfigAnnotations';
import {
  generatedCommentBody,
  sanitizeXmlComment,
  sourceCommentSameContent
} from './backend/serverConfigCommentText';

// The comment-text utility here still exposes the original names (existing callers/tests keep their
// entry points), implemented in serverConfigCommentText (shared with the comment-attach side, avoiding a circular dependency)
export { generatedCommentBody, sanitizeXmlComment, sourceCommentSameContent };

// KODE-CFG-009: locating the component kbengine.xml moved to serverConfigResolve (core never touches the disk;
// TS only locates + reads + delivers); this side keeps exposing the original names (existing caller/test entries unchanged).
export { resolveCustomConfigXmlPath };

/**
 * The final server-config synthesis (batch 112 user order): following the engine's load rules — first load
 * kbengine_defaults.xml (engine defaults), then load the component kbengine.xml (custom) overriding key by
 * key — synthesize one "finally effective configuration" and show it in a virtual document (no file lands
 * on disk). Service params like telnet port/password read from this same synthesis (src/telnetService.ts).
 */

/** A component-config synthesis tree node (text = the leaf value; children = sub-segments/sub-keys) */
export interface ConfigXmlNode {
  name: string;
  text: string;
  children: ConfigXmlNode[];
  /**
   * The source comment (captured at parse time, comments original to the input XML, KODE-CFG-010): inline/trailing
   * comments attach to their element, leading comments attach to the element that follows, and segment-tail plus
   * file-level floating comments attach to the nearest container element of their segment (the attachment rules
   * are in the core parse_config file head, kode-parser/src/config.rs). Rendered back verbatim, kept separate from
   * the generated comment/docHeader — those two are phrasebook artifacts, this field is the user's original.
   * Declarations/XML PIs stay out of the tree (still dropped).
   */
  sourceComments?: string[];
  /**
   * The per-item action comment (written only at render time; core parsing neither produces nor reads it back):
   * attached by annotateConfigTree from the phrasebook, placed inside the element at render.
   * At render, source comments take precedence over this field (dedup in renderConfigXml).
   */
  comment?: string;
  /** The doc-header note (the synthesis provenance and override criteria), likewise only inside elements; it is a
   * generated artifact, source comments come first, and it is not emitted when kbengine.finalConfigComments is off */
  docHeader?: string;
}

/**
 * Renders one node (the engine defaults typography criteria: leaf values padded with spaces on both sides,
 * tab indentation). Comment assembly order: source comment (the input XML original) -> doc-header note ->
 * phrasebook action comment — source comments outrank generated ones, all normalized via sanitizeXmlComment then deduped.
 */
export function renderConfigXml(node: ConfigXmlNode, depth = 0): string {
  const pad = '\t'.repeat(depth);
  // Comments always go inside the element (never above it, never in the file head): containers place them before
  // their children, leaves place them after the value per commentAfter (keys the engine reads verbatim via FirstChild, see serverConfigAnnotations)
  const comments = renderComments(node);
  if (node.children.length === 0) {
    const value = node.text.length > 0 ? ` ${node.text} ` : '';
    if (comments.length === 0) {
      return `${pad}<${node.name}>${value}</${node.name}>`;
    }
    // Leaf: the comment goes after the value (inside the element) — tinyxml2's IntText()/DoubleText() only recognize
    // a first child that is text; a comment before the value makes the number read back as the default (evidence in the
    // serverConfigAnnotations.ts file head); placed after the value, GetText/IntText/ToText all take the original.
    const valueLine = node.text.length > 0 ? `${pad}\t${node.text}` : null;
    return [
      `${pad}<${node.name}>`,
      ...(valueLine !== null ? [valueLine] : []),
      ...comments.map(comment => `${pad}\t<!-- ${comment} -->`),
      `${pad}</${node.name}>`
    ].join('\n');
  }
  const lines = [`${pad}<${node.name}>`, ...comments.map(comment => `${pad}\t<!-- ${comment} -->`)];
  for (const child of node.children) {
    lines.push(renderConfigXml(child, depth + 1));
  }
  lines.push(`${pad}</${node.name}>`);
  return lines.join('\n');
}

/**
 * Node render comment assembly (KODE-CFG-010 source-comment write-back): source comments first, the doc-header
 * note and phrasebook action comments (both generated artifacts) after; all normalized then deduped — equal
 * text keeps one entry, and when a generated comment matches a source comment's content (see
 * sourceCommentSameContent) only the source comment stays, otherwise the same content would show twice in one
 * element (of kbengine_defaults.xml's 192 source comments, 138 were already harvested by the phrasebook —
 * without dedup they would double-display).
 */
export function renderComments(node: ConfigXmlNode): string[] {
  const sources = (node.sourceComments ?? [])
    .map(comment => sanitizeXmlComment(comment))
    .filter(comment => comment.length > 0);
  const kept: string[] = [...new Set(sources)];
  const seen = new Set(kept);
  const add = (raw: string): void => {
    const comment = sanitizeXmlComment(raw);
    if (comment.length === 0 || seen.has(comment)) {
      return;
    }
    seen.add(comment);
    kept.push(comment);
  };
  if (node.docHeader !== undefined) {
    add(node.docHeader);
  }
  if (node.comment !== undefined) {
    const comment = sanitizeXmlComment(node.comment);
    const covered =
      sources.length > 0 &&
      sources.some(
        source =>
          sourceCommentSameContent(source, comment) ||
          sourceCommentSameContent(source, generatedCommentBody(comment))
      );
    if (!covered) {
      add(node.comment);
    }
  }
  return kept;
}

/** Renders the whole synthesis tree (the fake root is not emitted, top-level component segments each occupy a block) */
export function renderConfigXmlSections(root: ConfigXmlNode): string {
  return root.children.map(child => renderConfigXml(child, 0)).join('\n');
}

export interface FinalServerConfig {
  text: string;
  /** The defaults file path (null when location fails) */
  defaultsPath: string | null;
  /** The component kbengine.xml path (null when location fails; the engine also runs without custom config) */
  customPath: string | null;
  /** true = what is shown is pure engine defaults (no component kbengine.xml found) */
  defaultsOnly: boolean;
}

export interface MergedConfigTree {
  /** null = defaults missing or unparseable, synthesis is out of the question */
  merged: ConfigXmlNode | null;
  defaultsPath: string | null;
  customPath: string | null;
  /** true = the component kbengine.xml parsed successfully and took part in same-key overriding */
  customApplied: boolean;
}

/**
 * Load-axis override (IDE-REV-015): the active profile's engine root/asset root each replace their own
 * axis — an overridden axis never falls back to the settings/discovery/workspace chain (falling back means
 * reading another project's config); uncovered axes keep the original chain. undefined and the empty string
 * are not synonyms: an empty string means "this profile has no root of its own", not an override.
 */
export interface MergedConfigTreeOverrides {
  /** The engine bin directory (derived from profile.engineRoot + kbe/bin/server) */
  binPath?: string;
  /** The asset root (profile.assetsRoot): the component kbengine.xml is only looked for under it */
  configRoot?: string;
}

/**
 * The synthesis tree of defaults + the component kbengine.xml (extracted in batch 131): the final-config
 * display and the dbmgr database-interface value reads share one load criteria, never each reading their own.
 */
/** The custom/defaults two raw config trees (TS reads and parses the disk; core never touches it, design §5.2) */
export interface ConfigTreePair {
  /** The component kbengine.xml parse tree (null when missing/unparseable) */
  customTree: ConfigXmlNode | null;
  /** The engine kbengine_defaults.xml parse tree (null when missing/unparseable) */
  defaultsTree: ConfigXmlNode | null;
  customPath: string | null;
  defaultsPath: string | null;
}

/**
 * Loads the custom + defaults two raw config trees (the split face of buildMergedConfigTree):
 * since KODE-CFG-009 both trees are parsed by core (`$/kode/config/resolve`); this function only reads
 * the consumed cache — the caller must first `await ensureConfigResolved(overrides)` to guarantee freshness
 * (the configDerive refresh face and each async command entry are wired). When core is unavailable (the gate
 * unwired/RPC failure) the trees are null, while the location facts still come through (configDerive facts depend on them).
 */
export function buildConfigTreePair(overrides: MergedConfigTreeOverrides = {}): ConfigTreePair {
  const state = getConfigResolved(overrides);
  if (!state) {
    return { customTree: null, defaultsTree: null, customPath: null, defaultsPath: null };
  }
  const resolved: ConfigResolvedState = state;
  return {
    customTree: resolved.customTree,
    defaultsTree: resolved.defaultsTree,
    customPath: resolved.customPath,
    defaultsPath: resolved.defaultsPath
  };
}

export function buildMergedConfigTree(overrides: ConfigResolveOverrides = {}): MergedConfigTree {
  const state = getConfigResolved(overrides);
  const pair = buildConfigTreePair(overrides);
  return {
    merged: state?.merged ?? null,
    defaultsPath: pair.defaultsPath,
    customPath: pair.customPath,
    customApplied: pair.customTree !== null
  };
}

/**
 * Synthesizes the finally effective configuration: defaults is mandatory (when binPath cannot be derived or
 * read, text is empty and the command layer hints); when the component kbengine.xml is not found, pure defaults
 * is shown — not an error.
 *
 * Comment enrichment (user order, final XML config): `kbengine.finalConfigComments` is on by default,
 * attaching per-item action comments sorted by sub-category; the comment language follows the VS Code display
 * language (passing language overrides it, handy for tests). The doc-header note (provenance and override
 * criteria) goes inside the first top-level element; the file head carries no comment at all.
 */
export function buildFinalServerConfig(language?: string): FinalServerConfig {
  const { merged, defaultsPath, customPath, customApplied } = buildMergedConfigTree();
  if (!merged) {
    return { text: '', defaultsPath, customPath: null, defaultsOnly: true };
  }
  // The display header note (the batch-112 default-on order: when changes cascade, one line names the provenance and override criteria — readers never have to guess)
  const source = customApplied
    ? `先载引擎默认 ${defaultsPath},再以元件配置 ${customPath} 同键覆盖(子键按名对齐)`
    : `仅引擎默认 ${defaultsPath}(未找到元件 kbengine.xml)`;
  const enabled = vscode.workspace
    .getConfiguration('kbengine')
    .get<boolean>('finalConfigComments', true);
  const annotated = annotateConfigTree(merged, {
    language: language ?? vscode.env.language,
    enabled,
    header: `kode 合成最终配置:${source};只读展示,不落盘`
  });
  return {
    text: renderConfigXmlSections(annotated),
    defaultsPath,
    customPath,
    defaultsOnly: !customApplied
  };
}

/** The dbmgr database-interface connection essentials (the batch-131 user order: connection info read straight from KBEngine's own config) */
export interface DatabaseInterfaceConfig {
  host: string;
  /** The engine <port> 0 = use mysql's default 3306 (db_interface_mysql.cpp:166-167) */
  port: number;
  username: string;
  databaseName: string;
  /** true = <encrypt> true: the password is RSA-encrypted by the engine; kode neither reads nor decrypts it */
  encrypt: boolean;
  characterSet: string;
  /**
   * The plaintext password (extracted only when <encrypt>false</encrypt>): batch-C drift validation needs real
   * connection essentials to reach the database, and "no new config items" means the password can only come
   * from the engine config itself. An encrypted account (encrypt=true, the engine default) yields no plaintext —
   * left undefined, and drift validation degrades accordingly to "not validated", so the user never has to
   * hand-type a password just to be validated.
   */
  plainPassword?: string;
}

/**
 * Called by the extension layer after a config or kbengine*.xml file lands on disk, invalidating the
 * consumed state (the next ensureConfigResolved force-refetches; the new values are produced by core
 * `$/kode/config/resolve`).
 */
export function resetDatabaseInterfaceConfigCache(): void {
  invalidateConfigResolved();
}

/**
 * The database connection essentials in the engine's finally effective configuration (core `dbInterface`
 * passed straight through, consumed from cache): returns null when defaults is unavailable/core is
 * unreachable, never inventing values.
 */
export function resolveDatabaseInterfaceConfig(): DatabaseInterfaceConfig | null {
  return getConfigResolved()?.dbInterface ?? null;
}

/** The synthesized-config virtual document scheme (display only, never lands on disk) */
export const KBE_CONFIG_SCHEME = 'kbengine-config';

/** The synthesized-config virtual document path (hits the **\/kbengine*.xml hover pattern; hover shows the field notes) */
export const KBE_CONFIG_VIRTUAL_PATH = '/kbengine-final.xml';

/**
 * The synthesized-config content provider: recomputes on every open (settings/files may have changed);
 * with the default-on order, config changes notify already-open virtual documents via refresh() to re-read.
 */
export class FinalConfigContentProvider implements vscode.TextDocumentContentProvider {
  private readonly didChange = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.didChange.event;

  /** After a synthesis source (defaults / the component kbengine.xml) changes, recompute and refresh opened documents */
  refresh(): void {
    this.didChange.fire(vscode.Uri.parse(`${KBE_CONFIG_SCHEME}:${KBE_CONFIG_VIRTUAL_PATH}`));
  }

  provideTextDocumentContent(_uri: vscode.Uri): string {
    return buildFinalServerConfig().text;
  }
}

/** The sidebar permanent entry (the batch-112 default-on order): a single node; clicking opens the final-config read-only view */
export class FinalConfigTreeProvider implements vscode.TreeDataProvider<vscode.TreeItem> {
  private readonly item = new vscode.TreeItem(vscode.l10n.t('Final Configuration'), vscode.TreeItemCollapsibleState.None);

  constructor() {
    this.item.description = 'kbengine-final.xml';
    this.item.tooltip = '引擎默认与元件 kbengine.xml 合成后的最终生效配置(只读视图)';
    this.item.command = {
      command: 'kbengine.config.showFinal',
      title: '打开最终配置'
    };
  }

  getTreeItem(element: vscode.TreeItem): vscode.TreeItem {
    return element;
  }

  getChildren(): vscode.TreeItem[] {
    return [this.item];
  }
}
