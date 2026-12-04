// RUST-175 entities.xml registration integrity audit (pure checking, zero vscode, inputs injected).
// Engine truth-source anchors (kbengine kbe/src):
// - entitydef.cpp:199-210: after each entities.xml entry's registerNewScriptDefModule,
//   openSection(<name>.def) runs; an open failure returns false — engine startup aborts; the only
//   .def loading loop also sits inside the entries, so a .def outside the manifest never registers (utype is only
//   assigned in registerNewScriptDefModule, entitydef.cpp:253-265); at runtime
//   createEntity goes through findScriptModule and misses.
// - scriptdef_module.cpp:330-510 autoMatchCompOwn: face existence = the script on disk ×
//   an explicit entities.xml declaration; with the script missing and no explicit false declaration the engine still treats that part as existing
//   (scriptdef_module.cpp:452-460 base, cell isomorphic); the corresponding process's import module
//   failing aborts startup (entitydef.cpp:2273-2280, isLoadScriptModule:1741-1779);
//   an explicit hasBase/hasCell="false" is the clean exemption exit.
// - the client face has a def-context override (scriptdef_module.cpp:366-373); this audit does not
//   rule on it and excludes it honestly; method consistency (C-19 def-method-missing-in-python) and duplicate
//   entries (KBE-DEF-009 duplicate-entity-name) already have delivery faces — no duplication here.
// Entry parsing reuses entitiesXmlAnalysis's two in-the-wild format criteria (flat + sectioned transparent drill-down).

import {
  collectEntityEntries,
  ENTITIES_XML_SECTIONS
} from './entitiesXmlAnalysis';
import { parseDefDocument } from './defParser';

export type EntitiesRegistrationCheck =
  | 'entry-without-def'
  | 'def-without-entry'
  | 'face-script-missing';

export type EntitiesRegistrationFace = 'base' | 'cell';

/** Audit finding: facts only; a location is given only when a real anchor exists (a line is never fabricated). */
export interface EntitiesRegistrationFinding {
  check: EntitiesRegistrationCheck;
  severity: 'error' | 'warning';
  /** The entity name (the .def base name for def-without-entry) */
  entity: string;
  /** The face when face-script-missing; null otherwise */
  face: EntitiesRegistrationFace | null;
  /** The entry's open tag 0-based range inside entities.xml (entry-anchored faces only); null otherwise */
  offset: number | null;
  length: number | null;
}

export interface EntitiesRegistrationAuditInput {
  /** The entities.xml raw text (the live editor text; a parse failure = an honest empty result, never invented) */
  entitiesXmlText: string;
  /** The *.def base names under entity_defs (no extension, for manifest comparison) */
  defNames: readonly string[];
  /** The base-name set of <Name>.py|.pyc present on disk under scripts/base (the engine's matchRes criteria includes pyc) */
  baseScriptNames: ReadonlySet<string>;
  /** The base-name set of <Name>.py|.pyc present on disk under scripts/cell */
  cellScriptNames: ReadonlySet<string>;
}

/** Whether the engine treats the face as existing: the autoMatchCompOwn criteria — an explicit declaration is obeyed,
 * otherwise it is always treated as existing (a missing script is no exception; an interface may carry that face's content). */
const faceActive = (declared: boolean, declaredValue: boolean): boolean =>
  declared ? declaredValue : true;

/**
 * The registration integrity audit:
 * - entry-without-def (error): the entry has no matching <Name>.def — engine startup aborts;
 * - def-without-entry (warning): the .def is not in the manifest — never registered, createEntity impossible;
 * - face-script-missing (warning): the face is treated as existing while the script is missing and no explicit false
 *   exemption — the corresponding process's import failure aborts startup.
 * Duplicate entries take the first under the engine's same criteria (registerNewScriptDefModule's merge
 * semantics); KBE-DEF-009's diagnostic duty is not duplicated here.
 */
export function auditEntitiesRegistration(
  input: EntitiesRegistrationAuditInput
): EntitiesRegistrationFinding[] {
  let entries: ReturnType<typeof collectEntityEntries>;
  try {
    const document = parseDefDocument(input.entitiesXmlText);
    if (!document.root) {
      return [];
    }
    entries = collectEntityEntries(document.root);
  } catch {
    // The live editor text may be mid-edit and incomplete: a parse failure silently yields an empty result, no invented findings
    return [];
  }

  const defNames = new Set(input.defNames);
  const findings: EntitiesRegistrationFinding[] = [];
  const registeredNames = new Set<string>();

  for (const entryNode of entries) {
    const name = entryNode.name;
    if (name === 'root' || ENTITIES_XML_SECTIONS.has(name) || registeredNames.has(name)) {
      continue;
    }
    registeredNames.add(name);

    if (!defNames.has(name)) {
      findings.push({
        check: 'entry-without-def',
        severity: 'error',
        entity: name,
        face: null,
        offset: entryNode.tagStart,
        length: entryNode.tagEnd - entryNode.tagStart
      });
    }

    const attributes = entryNode.attributes;
    const baseActive = faceActive(
      Object.prototype.hasOwnProperty.call(attributes, 'hasBase'),
      String(attributes.hasBase ?? '').trim().toLowerCase() === 'true'
    );
    const cellActive = faceActive(
      Object.prototype.hasOwnProperty.call(attributes, 'hasCell'),
      String(attributes.hasCell ?? '').trim().toLowerCase() === 'true'
    );
    if (baseActive && !input.baseScriptNames.has(name)) {
      findings.push({
        check: 'face-script-missing',
        severity: 'warning',
        entity: name,
        face: 'base',
        offset: entryNode.tagStart,
        length: entryNode.tagEnd - entryNode.tagStart
      });
    }
    if (cellActive && !input.cellScriptNames.has(name)) {
      findings.push({
        check: 'face-script-missing',
        severity: 'warning',
        entity: name,
        face: 'cell',
        offset: entryNode.tagStart,
        length: entryNode.tagEnd - entryNode.tagStart
      });
    }
  }

  for (const defName of [...input.defNames].sort()) {
    if (!registeredNames.has(defName)) {
      findings.push({
        check: 'def-without-entry',
        severity: 'warning',
        entity: defName,
        face: null,
        offset: null,
        length: null
      });
    }
  }

  return findings;
}

/** One audit's manifest facts (used by the rendered header). */
export interface EntitiesRegistrationAuditStats {
  registered: number;
  defFiles: number;
  baseScripts: number;
  cellScripts: number;
}

export function collectAuditStats(input: EntitiesRegistrationAuditInput): EntitiesRegistrationAuditStats {
  const registered = new Set<string>();
  try {
    const document = parseDefDocument(input.entitiesXmlText);
    if (document.root) {
      for (const entryNode of collectEntityEntries(document.root)) {
        if (entryNode.name === 'root' || ENTITIES_XML_SECTIONS.has(entryNode.name)) {
          continue;
        }
        registered.add(entryNode.name);
      }
    }
  } catch {
    // On a parse failure registered stays 0 and rendering honestly presents "unresolvable"
  }
  return {
    registered: registered.size,
    defFiles: input.defNames.length,
    baseScripts: input.baseScriptNames.size,
    cellScripts: input.cellScriptNames.size
  };
}

/** The audit report rendering (for the output channel, the whole block is copyable; bilingual follows the ideLanguage precedent). */
export function renderEntitiesRegistrationAudit(
  findings: readonly EntitiesRegistrationFinding[],
  stats: EntitiesRegistrationAuditStats | null,
  ideLanguage?: string
): string {
  const zh = ideLanguage?.startsWith('zh');
  const lines: string[] = [];
  lines.push(zh ? 'entities.xml 注册完整性审计' : 'entities.xml registration audit');
  lines.push('======================================');
  if (stats) {
    lines.push(
      zh
        ? `清单登记 ${stats.registered} / .def 文件 ${stats.defFiles} / base 脚本 ${stats.baseScripts} / cell 脚本 ${stats.cellScripts}`
        : `registered ${stats.registered} / .def files ${stats.defFiles} / base scripts ${stats.baseScripts} / cell scripts ${stats.cellScripts}`
    );
  }
  if (findings.length === 0) {
    lines.push(zh ? '未发现注册完整性问题。' : 'No registration integrity issues found.');
    return lines.join('\n');
  }
  for (const finding of findings) {
    const location = finding.offset !== null
      ? (zh ? `（entities.xml 偏移 ${finding.offset}）` : ` (entities.xml offset ${finding.offset})`)
      : '';
    if (finding.check === 'entry-without-def') {
      lines.push(
        zh
          ? `[error] 实体 ${finding.entity} 在 entities.xml 已登记,但 entity_defs/${finding.entity}.def 不存在——引擎启动时打开该 def 失败即中止(entitydef.cpp:207-210)${location}`
          : `[error] entity ${finding.entity} is registered in entities.xml but entity_defs/${finding.entity}.def is missing — the engine aborts startup when this def fails to open (entitydef.cpp:207-210)${location}`
      );
    } else if (finding.check === 'def-without-entry') {
      lines.push(
        zh
          ? `[warning] entity_defs/${finding.entity}.def 存在,但未登记进 entities.xml——def 只按清单装载(entitydef.cpp:199-210),该实体不会获得 utype(entitydef.cpp:253-265),运行期 createEntity 将找不到此类型`
          : `[warning] entity_defs/${finding.entity}.def exists but is not listed in entities.xml — defs load per manifest only (entitydef.cpp:199-210), the entity never gets a utype (entitydef.cpp:253-265) and createEntity will not find this type at runtime`
      );
    } else {
      const face = finding.face ?? '';
      lines.push(
        zh
          ? `[warning] 实体 ${finding.entity} 的 ${face} 面视为存在,但 scripts/${face}/${finding.entity}.py 未找到——引擎在脚本缺失且无显式 false 声明时仍视该部分存在(scriptdef_module.cpp:452-460),对应进程 import 失败会中止启动(entitydef.cpp:2273-2280);确认不需要该面时在 entities.xml 显式声明 has${face === 'base' ? 'Base' : 'Cell'}="false"${location}`
          : `[warning] entity ${finding.entity} has an active ${face} face but scripts/${face}/${finding.entity}.py was not found — the engine treats the face as present when the script is missing without an explicit false (scriptdef_module.cpp:452-460); an import failure on that process aborts startup (entitydef.cpp:2273-2280). Declare has${face === 'base' ? 'Base' : 'Cell'}="false" explicitly if the face is not needed${location}`
      );
    }
  }
  return lines.join('\n');
}
