import {
  getDirectChildElements,
  parseDefDocument
} from './defParser';
import type { DefElementNode } from './defParser';

// entities.xml manifest static analysis (source-analysis design D3). The engine assigns entity utypes in manifest order
// (entitydef.cpp:253-265, 2382-2396); a duplicate entry with the same name
// silently merges into the existing module (registerNewScriptDefModule,
// entitydef.cpp:255-262) — the second entry and its property assertions never take effect, yet the author has no
// way to notice. kode emits a warning diagnostic for this; the manifest order itself is preserved faithfully by getRegisteredEntities
// in child-node order, and the hover side renders the sequence number (languageProviders).

export type EntitiesXmlCheck = 'duplicate-entity-name';

export const ENTITIES_XML_DUPLICATE_CHECK: EntitiesXmlCheck = 'duplicate-entity-name';

export interface EntitiesXmlFinding {
  check: EntitiesXmlCheck;
  severity: 'warning';
  /** Zero-based offset and length (for diagnostic placement; covers the duplicate entry's entire opening tag) */
  offset: number;
  length: number;
  /** The duplicated entity name */
  name: string;
  message: string;
}

// Two real-world entities.xml formats:
// (1) Flat (the engine's own sdk template kbe/res/sdk_templates/server/python_assets/scripts/entities.xml
//    and old scripts): `<root><Avatar hasBase="true"/></root>`, entries are root's direct children;
// (2) Sectioned (BigWorld entities.xml semantics, used by ported assets like fantasydemo; evidence:
//    the KBEngine 2.5.10 engine source kbe/src tree has no section names; the engine itself never parses sections):
//    `<root><ClientServerEntities><Avatar/></ClientServerEntities>
//    <ServerOnlyEntities><Guard/></ServerOnlyEntities></root>`, entries sit one level inside section containers.
// Recognizing only the flat form would make sectioned scripts miss duplicate entries wholesale, so known
// section names drill down one level transparently; unrecognized root direct children are still treated as entries (keeping the flat contract backward compatible).
// Note: the section->domain mapping already landed in getRegisteredEntities per format evidence (C-13):
// sections are BigWorld entities.xml semantics (the fork 2.5.10 engine source kbe/src has no section names,
// see fork docs/zh/study/05-entitydef-and-entity-definition.md:183-192),
// ClientServerEntities→hasClient=true、ServerOnlyEntities→hasClient=false
// (the group is the final verdict); hasBase/hasCell are not declared by sections (decided by the cell/ and base/ script directories).
export const ENTITIES_XML_SECTION_CLIENT_SERVER = 'ClientServerEntities';
export const ENTITIES_XML_SECTION_SERVER_ONLY = 'ServerOnlyEntities';
export const ENTITIES_XML_SECTIONS = new Set([
  ENTITIES_XML_SECTION_CLIENT_SERVER,
  ENTITIES_XML_SECTION_SERVER_ONLY
]);

export function collectEntityEntries(root: DefElementNode): DefElementNode[] {
  const entries: DefElementNode[] = [];
  for (const child of getDirectChildElements(root)) {
    if (ENTITIES_XML_SECTIONS.has(child.name)) {
      entries.push(...getDirectChildElements(child));
      continue;
    }
    entries.push(child);
  }
  return entries;
}

export function analyzeEntitiesXml(text: string): EntitiesXmlFinding[] {
  // A live editor's text may be incomplete mid-typing: parse failure silently yields an empty result, no fabricated findings
  // (same guard contract as parseDefAst)
  let document;
  try {
    document = parseDefDocument(text);
  } catch {
    return [];
  }
  const root = document.root;
  if (!root) {
    return [];
  }

  const findings: EntitiesXmlFinding[] = [];
  const seen = new Set<string>();
  for (const entityNode of collectEntityEntries(root)) {
    const name = entityNode.name;
    // Same criteria as getRegisteredEntities: the root pseudo-entry never joins the entity list
    if (name === 'root') {
      continue;
    }
    if (!seen.has(name)) {
      seen.add(name);
      continue;
    }
    findings.push({
      check: ENTITIES_XML_DUPLICATE_CHECK,
      severity: 'warning',
      offset: entityNode.tagStart,
      length: entityNode.tagEnd - entityNode.tagStart,
      name,
      message: `entities.xml 中实体 <${name}> 重复登记:引擎按首条静默合并,本条目及其属性断言不会生效`
    });
  }

  return findings;
}
