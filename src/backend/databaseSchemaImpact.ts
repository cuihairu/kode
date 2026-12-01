/**
 * Impact preview of a single entity structure change (IDE-DB-005): compare the
 * before/after generations of the virtual schema into a list of added/removed/
 * type-changed entries. Pure computation module — zero injection surface, zero
 * IO, no path executes DDL or writes the database (the preview is only a list;
 * the landing action is not in this module); the type verdict follows the
 * derived mysql type (typeLabel), equivalent rewording of the declaration
 * (aliases) yields no entry; engine-synthesized columns (synthetic) stay out
 * of the impact face (a def change does not affect engine structure columns).
 */

import type { TableFieldDescriptor, TableSchemaDescriptor } from './databaseSchemaCore';

export type SchemaImpactChange = 'added' | 'removed' | 'type-changed';

export interface SchemaImpactEntry {
  field: string;
  change: SchemaImpactChange;
  before?: string;
  after?: string;
}

export interface EntitySchemaImpact {
  table: string;
  /** Stable by field-name lexicographic order */
  entries: SchemaImpactEntry[];
}

/** before/after comparison of one table: synthetic columns dropped, remaining columns diffed by name */
export function previewEntitySchemaImpact(
  before: TableSchemaDescriptor,
  after: TableSchemaDescriptor
): EntitySchemaImpact {
  const derive = (table: TableSchemaDescriptor): Map<string, TableFieldDescriptor> => {
    const byName = new Map<string, TableFieldDescriptor>();
    for (const descriptor of table.fields) {
      if (!descriptor.synthetic) {
        byName.set(descriptor.name, descriptor);
      }
    }
    return byName;
  };
  const beforeFields = derive(before);
  const afterFields = derive(after);
  const entries: SchemaImpactEntry[] = [];
  const names = [...new Set([...beforeFields.keys(), ...afterFields.keys()])].sort((a, b) => a.localeCompare(b));
  for (const name of names) {
    const beforeField = beforeFields.get(name);
    const afterField = afterFields.get(name);
    if (!beforeField && afterField) {
      entries.push({ field: name, change: 'added', after: afterField.typeLabel });
    } else if (beforeField && !afterField) {
      entries.push({ field: name, change: 'removed', before: beforeField.typeLabel });
    } else if (beforeField && afterField && beforeField.typeLabel !== afterField.typeLabel) {
      entries.push({
        field: name,
        change: 'type-changed',
        before: beforeField.typeLabel,
        after: afterField.typeLabel
      });
    }
  }
  return { table: before.name, entries };
}
