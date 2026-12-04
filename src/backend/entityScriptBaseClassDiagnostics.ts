// QA-001a (2026-11-21): entity script base-class legality + class name consistency check face (the entity-script base-class face).
// Two hard engine gates (precedent source docs/knowledge/entity-script-base-class.md, engine side
// 55a66552):
//   - Class-name gate: the entity module `{entityName}.py` must expose a class whose name matches the module
//     (EntityDef::initialize → PyObject_GetAttrString(pyModule, moduleName);
//     (lookup miss -> "Could not find EntityClass[{}]" -> load failure);
//   - Base-class gate: the entity class passes if PyObject_IsSubclass is true against any base class in the component roster
//     (registerScript(Entity/Proxy/EntityComponent::getScriptType()));
//     (no base class at all -> false against the whole roster -> "not derived from KBEngine.[...]" -> failure).
//
// This face honestly covers the provable subset and never impersonates the full verdict:
//   - Class-name gate: passes only when the module namespace "binds that name" (a defined class / a module-level instance assignment /
//     an import binding all count — any GetAttrString hit passes); only when none of the three exist does it report. Aliased /
//     import shapes never false-positive;
//   - Base-class gate: reports only **provably illegal** shapes — the entity class has **no direct base class at all** and the current component
//     roster is non-empty (cellapp/baseapp; any non-empty roster is all-false against a base-less class). With a base class (including
//     unresolved builtin base-class aliases) it stays silent (illegality unprovable — the base may resolve through the MRO to
//     a KBEngine builtin); the client roster has no evidence gathered -> the base-class gate does not run (never guessed); face unknown/ambiguous
//     -> the class-name gate still runs (every engine process checks the class name when loading entities), the base-class gate does not.
//
// Pure logic layer, no vscode import; face data is injected by the caller (same source as roleMisuse: directory domain
// first + def attribution as the only face). The Rust face for this family is not absorbed yet (TS sync path; absorption belongs to a later batch).

import { parsePythonFile } from './pythonParser';
import { l10nText } from '../nlsRuntime';
import type { EntityComponentFace } from './entityBuiltinProperties';

export const ENTITY_SCRIPT_BASE_CLASS_DIAGNOSTIC_CODE = 'kbengine.entityScriptBaseClass';
export const ENTITY_SCRIPT_BASE_CLASS_DIAGNOSTICS_ENABLED_DEFAULT = true;

/**
 * Component roster (engine registerScript evidence, precedent source entity-script-base-class.md):
 * cellapp=Entity+EntityComponent (cellapp.cpp), baseapp=Entity+Proxy+EntityComponent
 * (baseapp.cpp); the client's registerScript mechanism matches the server's (the client side also
 * runs IsSubclass when loading entity classes), but its roster contents have no evidence gathered
 * -> null = the base-class gate makes no assertion; dbmgr is not in this face's table
 * (getEntityComponentFacesForPythonFile returns only baseapp/cellapp/client).
 */
export const SCRIPT_BASE_ROSTER: Record<EntityComponentFace, readonly string[] | null> = {
  cellapp: ['KBEngine.Entity', 'KBEngine.EntityComponent'],
  baseapp: ['KBEngine.Entity', 'KBEngine.Proxy', 'KBEngine.EntityComponent'],
  client: null
};

/** One base-class-face finding (the minimum info the diagnostic face needs) */
export interface EntityScriptBaseClassFinding {
  /** Line (0-based) */
  line: number;
  /** Start column (0-based) */
  character: number;
  /** Highlight length */
  length: number;
  kind: 'class-name-gate' | 'base-class-gate';
  entityName: string;
  /** Class-name gate: class names defined inside the module (empty = no classes) */
  definedClasses: readonly string[];
  /** Base-class gate: the component roster (cellapp/baseapp) */
  roster: readonly string[] | null;
  face: EntityComponentFace | null;
  message: string;
}

/**
 * Class-name gate message: evidence from the module name and the module's class list, never guessed.
 */
export function renderEntityClassNameGateMessage(
  fileName: string,
  entityName: string,
  definedClasses: readonly string[]
): string {
  return l10nText(
    'Entity script module must define a class named {entityName} (the engine loads {fileName} as the entity module and requires a class of the same name via GetAttrString; classes defined in this module: {classes})',
    {
      entityName,
      fileName,
      classes: definedClasses.length ? definedClasses.join(', ') : '(none)'
    }
  );
}

/**
 * Base-class gate message: no base class + non-empty roster evidence, reporting the engine's rejection criteria honestly.
 */
export function renderEntityBaseClassGateMessage(
  entityName: string,
  face: EntityComponentFace,
  roster: readonly string[]
): string {
  return l10nText(
    'Entity class {entityName} has no base class; the {face} component requires the entity class to derive from one of {roster} (engine isSubClass against the component roster rejects a class with no base)',
    { entityName, face, roster: roster.join(', ') }
  );
}

/**
 * Base-class-face verdict (pure function): class-name gate + base-class gate. face=null (face unknown/ambiguous) -> run
 * only the class-name gate; face='client' (roster unevidenced) -> the class-name gate still runs, the base-class gate does not.
 * The caller must first confirm the file is an entity module file (`{entityName}.py`, basename==entityName) before calling.
 */
export function findEntityScriptBaseClassFindings(
  text: string,
  fileName: string,
  entityName: string,
  face: EntityComponentFace | null
): EntityScriptBaseClassFinding[] {
  const parsed = parsePythonFile(text, `/w/scripts/${fileName}`);
  const definedClasses = parsed.classes.map(cls => cls.name);
  const entityClass = parsed.classes.find(cls => cls.name === entityName);
  // Whether the module namespace binds the entity name (a defined class / module-level instance assignment / import binding, any of
  // which GetAttrString can fetch, and the engine admits — alias/import shapes never false-positive).
  const nameBound =
    entityClass !== undefined ||
    parsed.imports?.has(entityName) === true ||
    parsed.instanceAssignments.some(assign => assign.variable === entityName);

  const findings: EntityScriptBaseClassFinding[] = [];
  if (!nameBound) {
    // Class-name gate: highlight the first class-definition line (the rename site); no classes -> 0,0.
    const line = parsed.classes.length ? parsed.classes[0].startLine : 0;
    findings.push({
      line,
      character: 0,
      length: Math.max(entityName.length, 8),
      kind: 'class-name-gate',
      entityName,
      definedClasses,
      roster: null,
      face,
      message: renderEntityClassNameGateMessage(fileName, entityName, definedClasses)
    });
    // The engine fails at the class-name gate first (load failure), the base-class gate is unreachable, no stacking a second report.
    return findings;
  }
  // Base-class gate: no direct base class + non-empty roster (cellapp/baseapp) -> all-false against the roster, provably illegal.
  const roster = face ? SCRIPT_BASE_ROSTER[face] : null;
  if (roster !== null && roster.length > 0 && entityClass !== undefined &&
      entityClass.bases.length === 0) {
    findings.push({
      line: entityClass.startLine,
      character: 0,
      length: Math.max(entityClass.name.length, 8),
      kind: 'base-class-gate',
      entityName,
      definedClasses,
      roster,
      face,
      message: renderEntityBaseClassGateMessage(entityName, face!, roster)
    });
  }
  return findings;
}

/** Diagnostic items (pure data; the extension side converts to vscode.Diagnostic, tests skip the vscode dependency) */
export interface EntityScriptBaseClassDiagnosticItem {
  range: {
    start: { line: number; character: number };
    end: { line: number; character: number };
  };
  message: string;
  severity: 'Warning';
  source: 'kbengine';
  code: string;
}

/** findings -> diagnostic items (pure data; tests skip vscode) */
export function entityScriptBaseClassFindingsToItems(
  findings: readonly EntityScriptBaseClassFinding[]
): EntityScriptBaseClassDiagnosticItem[] {
  return findings.map(finding => ({
    range: {
      start: { line: finding.line, character: finding.character },
      end: { line: finding.line, character: finding.character + finding.length }
    },
    message: finding.message,
    severity: 'Warning' as const,
    source: 'kbengine' as const,
    code: ENTITY_SCRIPT_BASE_CLASS_DIAGNOSTIC_CODE
  }));
}
