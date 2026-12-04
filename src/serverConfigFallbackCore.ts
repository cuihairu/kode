// AUDIT-007: the TS fallback core of `$/kode/config/resolve` (a pure function, zero vscode dependency).
//
// KODE-CFG-009 once ruled "core is the sole resolve implementation, never fall back to local parsing"; the 2026-11-11 user order
// added the TS fallback: pure-TS generic packages (platform packages without a kode-server binary) and RPC failures mean the four consumer
// faces (Player Data DSN/telnet auto-config/clone-connection derivation/configDerive) no longer degrade.
// This module mirrors Rust kode-parser/src/config.rs semantics line by line (parse_config/
// merge_config_xml/find_among_layers/telnet_summary/db_interface_config/
// custom_telnet/leaf_number); the parity is deep-equal locked by tests/serverConfigFallbackParity.test.ts
// against real-binary RPC output as golden. The gate double in tests/helpers/configCoreContract.ts
// takes its implementation from this module (single source of truth: double ≡ fallback ≡ Rust).

import { sanitizeXmlComment } from './backend/serverConfigCommentText';
import type { ConfigXmlNode } from './serverConfigMerge';

/** A core `telnetSummary` entry (invalid port number/empty password -> null, adjudicated like core) */
export interface CoreTelnetSummaryEntry {
  component: string;
  port: number | null;
  password: string | null;
}

/** The core `customTelnet` product (values read from the component config's telnet_service section; no section -> null) */
export interface CoreCustomTelnet {
  port: number | null;
  password: string | null;
}

/** The core `dbInterface` product (mirrors serverConfigMerge.DatabaseInterfaceConfig) */
export interface CoreDatabaseInterfaceConfig {
  host: string;
  port: number;
  username: string;
  databaseName: string;
  /** true = the password is engine-RSA-encrypted; kode neither reads nor interprets it */
  encrypt: boolean;
  characterSet: string;
  /** The plaintext password (extracted only when encrypt=false) */
  plainPassword?: string;
}

/** The fallback core's full product (same shape as the `$/kode/config/resolve` RPC response body) */
export interface ConfigResolveProducts {
  defaultsTree: ConfigXmlNode | null;
  customTree: ConfigXmlNode | null;
  merged: ConfigXmlNode | null;
  telnetSummary: CoreTelnetSummaryEntry[];
  telnetDefaultPorts: Record<string, number>;
  customTelnet: CoreCustomTelnet | null;
  dbInterface: CoreDatabaseInterfaceConfig | null;
}

/** The engines' per-component default telnet ports (kbengine_defaults.xml `<telnet_service><port/>`;
 * the same table and order as Rust ENGINE_DEFAULT_TELNET_PORTS, exported for port-planning tests to collide against) */
export const ENGINE_DEFAULT_TELNET_PORTS: ReadonlyArray<{ component: string; port: number }> = [
  { component: 'loginapp', port: 31000 },
  { component: 'dbmgr', port: 32000 },
  { component: 'interfaces', port: 33000 },
  { component: 'logger', port: 34000 },
  { component: 'baseapp', port: 40000 },
  { component: 'cellapp', port: 50000 },
  { component: 'bots', port: 51000 }
];

/** Defaults used when the engine defaults dbmgr section lacks leaves (kbengine_defaults.xml
 * `<dbmgr><databaseInterfaces><default>`) */
const ENGINE_DB_INTERFACE_DEFAULTS = {
  host: 'localhost',
  port: 3306,
  username: 'kbe',
  databaseName: 'kbe',
  characterSet: 'utf8mb4'
} as const;

/** Tolerant of already-seen content, never throws; the root is a pseudo node (empty name) with the top-level component sections as its children.
 * Mirrors Rust parse_config (the pseudo root always returns; pure-comment input -> null). */
export function parseConfigXml(xml: string): ConfigXmlNode | null {
  const root: ConfigXmlNode = { name: '', text: '', children: [] };
  const stack: ConfigXmlNode[] = [root];
  // Comments are matched before tags: tag-like text such as `<item>` inside a comment body is never treated as a tag
  const tokenRe = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<(\/?)(\w+)([^>]*)>/g;
  let lastEnd = 0;
  /** Where the previous tag (or comment) ended: used to tell whether a comment sits on the same line as the previous tag */
  let lastTagEnd = 0;
  /** The most recently closed element: a trailing comment on the same line belongs to it */
  let lastClosed: ConfigXmlNode | null = null;
  /** Leading comments not yet attached; they hang on the next opened element */
  let pending: string[] = [];
  let match: RegExpExecArray | null;

  const takeText = (top: ConfigXmlNode, end: number): void => {
    const text = xml.slice(lastEnd, end).trim();
    if (text.length > 0 && top !== root) {
      top.text += (top.text.length > 0 ? ' ' : '') + text;
    }
  };
  const attach = (node: ConfigXmlNode, comments: readonly string[]): void => {
    if (comments.length === 0) {
      return;
    }
    node.sourceComments = [...(node.sourceComments ?? []), ...comments];
  };

  while ((match = tokenRe.exec(xml)) !== null) {
    const top = stack[stack.length - 1];
    const token = match[0];
    takeText(top, match.index);
    lastEnd = tokenRe.lastIndex;
    if (token.startsWith('<!--')) {
      const body = token.slice(4, -3);
      const sinceTag = xml.slice(lastTagEnd, match.index);
      if (lastClosed !== null && !sinceTag.includes('\n')) {
        attach(lastClosed, [body]);
      } else {
        pending.push(body);
      }
      lastTagEnd = lastEnd;
      continue;
    }
    lastTagEnd = lastEnd;
    if (token.startsWith('<?')) {
      continue; // Declarations/XML PIs: discarded
    }
    lastClosed = null;
    if (match[1] === '/') {
      if (top !== root && top.name === match[2]) {
        stack.pop();
        attach(top, pending); // A stray comment at the section tail -> attached to the nearest enclosing container
        pending = [];
        lastClosed = top;
      }
    } else {
      const node: ConfigXmlNode = { name: match[2], text: '', children: [] };
      top.children.push(node);
      attach(node, pending); // A leading comment -> the element immediately following
      pending = [];
      if (!/\/\s*$/.test(match[3])) {
        stack.push(node);
      }
    }
  }
  if (pending.length > 0) {
    // A stray comment at the file tail: attached to the nearest section-head container element; if there is no element at all (pure-comment input)
    // it is discarded — the existing null-return path, no crash
    const target = stack.length > 1 ? stack[stack.length - 1] : root.children[0];
    if (target !== undefined) {
      attach(target, pending);
    }
    pending = [];
  }
  return root.children.length > 0 ? root : null;
}

/**
 * Both sides' source comments merged (override first): the override side first, the defaults side after;
 * when the sides differ both are kept (container levels do not overwrite each other); after normalization,
 * identical ones keep only one.
 */
function mergeSourceComments(base: ConfigXmlNode, override: ConfigXmlNode): string[] | undefined {
  const merged: string[] = [];
  const seen = new Set<string>();
  for (const comment of [...(override.sourceComments ?? []), ...(base.sourceComments ?? [])]) {
    const normalized = sanitizeXmlComment(comment);
    if (normalized.length === 0 || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    merged.push(comment);
  }
  return merged.length > 0 ? merged : undefined;
}

/**
 * Merge (the engine's same-key override criteria): defaults as the base, customizations override. Child
 * keys align by name — keys the customization lacks keep their defaults; keys it writes are replaced
 * wholesale by name (leaves take the customization's value; repeated-name lists such as <item> are
 * replaced as whole tables, never interleaved with the default table); when both sides are single
 * container sections, recurse deeper. Source comments are kept from both sides: the override side first
 * (priority), the defaults side's comment for the same-named single element appended after it; when a
 * repeated-name list is replaced wholesale, only the customization side's comment rides along.
 */
export function mergeConfigXml(base: ConfigXmlNode, override: ConfigXmlNode): ConfigXmlNode {
  const names: string[] = [];
  for (const child of [...base.children, ...override.children]) {
    if (!names.includes(child.name)) {
      names.push(child.name);
    }
  }
  const children: ConfigXmlNode[] = [];
  for (const name of names) {
    const baseOnes = base.children.filter(child => child.name === name);
    const overrideOnes = override.children.filter(child => child.name === name);
    if (overrideOnes.length === 0) {
      children.push(...baseOnes);
    } else if (baseOnes.length === 0) {
      children.push(...overrideOnes);
    } else if (
      baseOnes.length === 1 &&
      overrideOnes.length === 1 &&
      baseOnes[0].children.length > 0 &&
      overrideOnes[0].children.length > 0
    ) {
      children.push(mergeConfigXml(baseOnes[0], overrideOnes[0]));
    } else if (baseOnes.length === 1 && overrideOnes.length === 1) {
      // Same-named single element (leaf/empty container): the value comes from the customization, source comments kept from both sides (override first)
      const node: ConfigXmlNode = { ...overrideOnes[0] };
      const comments = mergeSourceComments(baseOnes[0], overrideOnes[0]);
      if (comments !== undefined) {
        node.sourceComments = comments;
      }
      children.push(node);
    } else {
      children.push(...overrideOnes);
    }
  }
  const comments = mergeSourceComments(base, override);
  const merged: ConfigXmlNode = { name: override.name, text: override.text, children };
  if (comments !== undefined) {
    merged.sourceComments = comments;
  }
  return merged;
}

/**
 * Text converts to a number via JS `Number` criteria (mirrors Rust leaf_number: empty after trim/
 * non-numeric/non-finite -> null). Rust `parse::<f64>` rejects 0x/0o/0b prefixes (JS `Number`
 * accepts them); the same rejection is applied here — the parity is pinned; though the port domain
 * never shows them, golden criteria rule.
 */
function leafNumber(text: string): number | null {
  const trimmed = text.trim();
  if (trimmed.length === 0 || /^0[xXoObB]/.test(trimmed)) {
    return null;
  }
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

/** A direct child leaf's raw text (mirrors Rust child_leaf: no trim; trimming happens at the use site) */
function childLeaf(parent: ConfigXmlNode | undefined, name: string): string | null {
  const child = parent?.children.find(item => item.name === name);
  return child ? child.text : null;
}

/** Finds a section across the two candidate layers (mirrors Rust find_among_layers: both the pseudo-root
 * one-layer direct component sections and the `<root>`-wrapped two-layer form are searched, one layer first) */
function findAmongLayers(root: ConfigXmlNode, name: string): ConfigXmlNode | null {
  return (
    root.children.find(child => child.name === name) ??
    root.children.flatMap(child => child.children).find(child => child.name === name) ??
    null
  );
}

/** Reads the telnet quick view from the merged tree: per component (the engine's hard-coded table order) reads the
 * `<telnet_service>` port/password. Port 0 is kept as legal; non-numeric -> null; the password is carried only
 * when non-empty; a component section missing telnet_service -> all null (no guessing). Mirrors Rust telnet_summary. */
function telnetSummaryOf(merged: ConfigXmlNode | null): CoreTelnetSummaryEntry[] {
  if (!merged) {
    return [];
  }
  return ENGINE_DEFAULT_TELNET_PORTS.map(({ component }) => {
    const section = findAmongLayers(merged, component)?.children.find(
      child => child.name === 'telnet_service'
    );
    const portText = childLeaf(section, 'port');
    const password = (childLeaf(section, 'password') ?? '').trim();
    return {
      component,
      port: portText !== null ? leafNumber(portText) : null,
      password: password.length > 0 ? password : null
    };
  });
}

/**
 * Extracts the connection essentials of `<dbmgr><databaseInterfaces><default>` from the merged
 * tree; a missing section -> null. username/encrypt hide under `<auth>`, characterSet under
 * `<unicodeString>`; a missing/invalid/0 port falls back to 3306 (the engine's `<port>0` means
 * "use the mysql default", db_interface_mysql.cpp:166-167). Mirrors Rust db_interface_config.
 */
export function extractDatabaseInterfaceConfig(
  root: ConfigXmlNode
): CoreDatabaseInterfaceConfig | null {
  const dbmgr = findAmongLayers(root, 'dbmgr');
  const iface = dbmgr
    ?.children.find(child => child.name === 'databaseInterfaces')
    ?.children.find(child => child.name === 'default');
  if (!iface) {
    return null;
  }
  const auth = iface.children.find(child => child.name === 'auth');
  const unicode = iface.children.find(child => child.name === 'unicodeString');
  const host = (childLeaf(iface, 'host') ?? '').trim();
  const username = (childLeaf(auth, 'username') ?? '').trim();
  const database = (childLeaf(iface, 'databaseName') ?? '').trim();
  const charset = (childLeaf(unicode, 'characterSet') ?? '').trim();
  // encrypt defaults to true: any value (case-insensitive) other than the literal false means encrypted
  const encryptText = childLeaf(auth, 'encrypt');
  const encrypt = encryptText !== null ? encryptText.trim().toLowerCase() !== 'false' : true;
  const password = (childLeaf(auth, 'password') ?? '').trim();
  const port = leafNumber(childLeaf(iface, 'port') ?? '');
  return {
    host: host.length > 0 ? host : ENGINE_DB_INTERFACE_DEFAULTS.host,
    port: port !== null && port > 0 ? port : ENGINE_DB_INTERFACE_DEFAULTS.port,
    username: username.length > 0 ? username : ENGINE_DB_INTERFACE_DEFAULTS.username,
    databaseName: database.length > 0 ? database : ENGINE_DB_INTERFACE_DEFAULTS.databaseName,
    encrypt,
    characterSet: charset.length > 0 ? charset : ENGINE_DB_INTERFACE_DEFAULTS.characterSet,
    plainPassword: !encrypt && password.length > 0 ? password : undefined
  };
}

/** The first name-matching node in document order (children one layer first, then a deep scan per child; mirrors Rust first_node) */
function firstNode(node: ConfigXmlNode, name: string): ConfigXmlNode | null {
  for (const child of node.children) {
    if (child.name === name) {
      return child;
    }
  }
  for (const child of node.children) {
    const found = firstNode(child, name);
    if (found) {
      return found;
    }
  }
  return null;
}

/** Reads values from the component config's telnet_service section (mirrors Rust custom_telnet: no section -> null) */
function customTelnetOf(customTree: ConfigXmlNode | null): CoreCustomTelnet | null {
  if (!customTree) {
    return null;
  }
  const section = firstNode(customTree, 'telnet_service');
  if (!section) {
    return null;
  }
  const port = leafNumber(childLeaf(section, 'port') ?? '');
  const password = (childLeaf(section, 'password') ?? '').trim();
  return { port, password: password.length > 0 ? password : null };
}

/**
 * The fallback core entry: defaults + component config raw text -> the full product in the same shape as
 * the `$/kode/config/resolve` RPC response (mirrors Rust resolve_config: both sides missing -> merged
 * null, the quick view/dbInterface absent accordingly with merged; customTelnet only looks at the
 * custom tree). The product is memoized by the input raw text (soft cache; retries re-parse nothing).
 */
const productsMemo = new Map<string, ConfigResolveProducts>();
const PRODUCTS_MEMO_LIMIT = 8;

export function resolveConfigProductsInTs(
  defaultsXml: string | null,
  customXml: string | null
): ConfigResolveProducts {
  const memoKey = `${defaultsXml ?? ''}\u0000${customXml ?? ''}`;
  const hit = productsMemo.get(memoKey);
  if (hit) {
    return hit;
  }
  const defaultsTree = defaultsXml !== null ? parseConfigXml(defaultsXml) : null;
  const customTree = customXml !== null ? parseConfigXml(customXml) : null;
  const merged = defaultsTree
    ? customTree
      ? mergeConfigXml(defaultsTree, customTree)
      : defaultsTree
    : null;
  const products: ConfigResolveProducts = {
    defaultsTree,
    customTree,
    merged,
    telnetSummary: telnetSummaryOf(merged),
    telnetDefaultPorts: Object.fromEntries(
      ENGINE_DEFAULT_TELNET_PORTS.map(entry => [entry.component, entry.port])
    ),
    customTelnet: customTelnetOf(customTree),
    dbInterface: merged !== null ? extractDatabaseInterfaceConfig(merged) : null
  };
  productsMemo.delete(memoKey); // Re-inserting counts as the freshest
  productsMemo.set(memoKey, products);
  while (productsMemo.size > PRODUCTS_MEMO_LIMIT) {
    const oldest = productsMemo.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    productsMemo.delete(oldest);
  }
  return products;
}
