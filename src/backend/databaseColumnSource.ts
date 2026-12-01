/**
 * Link result columns back to def/type declarations (IDE-DB-004): query
 * result column -> virtual schema field descriptor -> source link. Derived
 * columns get the def declaration site (filePath+line, the click-to-locate
 * side) and the declared type; engine structure columns whose descriptor
 * carries the synthetic flag (id/sm_autoLoad/parentID/position-orientation
 * columns) are explained as synthetic with no def declaration site; columns
 * not found in the schema are honestly unknown — no synthetic guessing, no
 * neighbouring-table guessing. Table-name matching is done by the caller from
 * snapshot.tableIndex; whatever table this module receives, it only
 * recognizes that table's fields.
 */

import type { TableFieldDescriptor, TableSchemaDescriptor } from './databaseSchemaCore';

export type ColumnSourceLink =
  | {
      column: string;
      kind: 'derived';
      /** Declaration site file (the click-to-locate side) */
      filePath: string;
      line: number;
      /** Path inside the def (e.g. root>Properties>hp) */
      defPath: string;
      /** Declared type, verbatim */
      declaredType?: string;
    }
  | { column: string; kind: 'synthetic' }
  | { column: string; kind: 'unknown' };

/** Per-column links: column order follows the query result order */
export function linkResultColumnsToSources(
  columns: Array<{ name: string }>,
  table: TableSchemaDescriptor
): ColumnSourceLink[] {
  return columns.map(column => {
    const descriptor: TableFieldDescriptor | undefined = table.fields.find(
      candidate => candidate.name === column.name
    );
    if (!descriptor) {
      return { column: column.name, kind: 'unknown' };
    }
    if (descriptor.synthetic) {
      return { column: column.name, kind: 'synthetic' };
    }
    return {
      column: column.name,
      kind: 'derived',
      filePath: descriptor.source.filePath,
      line: descriptor.source.line,
      defPath: descriptor.source.path,
      ...(descriptor.declaredType !== undefined ? { declaredType: descriptor.declaredType } : {})
    };
  });
}

/** Explanatory copy: derived = declaration site; synthetic = synthetic column; unknown = honestly unknown */
export function formatColumnSourceDetail(link: ColumnSourceLink): string {
  if (link.kind === 'derived') {
    const declared = link.declaredType !== undefined ? `,Type${link.declaredType.trim()}` : '';
    return `${link.column}:源自 def 声明 ${link.filePath}:${link.line}(${link.defPath}${declared})`;
  }
  if (link.kind === 'synthetic') {
    return `${link.column}:引擎合成列(结构列,无 def 声明处)`;
  }
  return `${link.column}:未知列——不在虚拟 schema 推导面内(如实未知,不猜来源)`;
}
