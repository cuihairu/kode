/**
 * Read the first-sheet/selected-sheet key schema from an OOXML workbook.
 *
 * This deliberately supports the XLSX subset needed by generated config
 * tables, without executing Python or loading an external spreadsheet runtime.
 * ZIP/XML input is bounded because workbooks are workspace data.
 */
import { inflateRawSync } from 'zlib';
import { isPythonIdentifier } from './pythonIdentifier';

const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024;
const MAX_ENTRY_BYTES = 32 * 1024 * 1024;
const MAX_TOTAL_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 20_000;
const MAX_ROWS = 20_000;
const MAX_COLUMNS = 512;
const MAX_CELLS = 250_000;

interface ZipEntry {
  readonly method: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
}

interface WorkbookCell {
  readonly text: string;
  readonly type: 'string' | 'number' | 'boolean' | 'empty';
}

function readZipEntries(bytes: Buffer): Map<string, ZipEntry> | null {
  if (bytes.length < 22 || bytes.length > MAX_ARCHIVE_BYTES) {
    return null;
  }
  const searchStart = Math.max(0, bytes.length - 22 - 0xffff);
  let endOffset = -1;
  for (let i = bytes.length - 22; i >= searchStart; i -= 1) {
    if (
      bytes.readUInt32LE(i) === 0x06054b50 &&
      i + 22 + bytes.readUInt16LE(i + 20) === bytes.length
    ) {
      endOffset = i;
      break;
    }
  }
  if (endOffset < 0) {
    return null;
  }
  const entryCount = bytes.readUInt16LE(endOffset + 10);
  const centralSize = bytes.readUInt32LE(endOffset + 12);
  const centralOffset = bytes.readUInt32LE(endOffset + 16);
  if (
    entryCount > MAX_ZIP_ENTRIES || entryCount === 0xffff ||
    centralSize === 0xffffffff || centralOffset === 0xffffffff ||
    centralOffset + centralSize > endOffset
  ) {
    return null;
  }
  const entries = new Map<string, ZipEntry>();
  let offset = centralOffset;
  for (let i = 0; i < entryCount; i += 1) {
    if (offset + 46 > bytes.length || bytes.readUInt32LE(offset) !== 0x02014b50) {
      return null;
    }
    const flags = bytes.readUInt16LE(offset + 8);
    const method = bytes.readUInt16LE(offset + 10);
    const compressedSize = bytes.readUInt32LE(offset + 20);
    const uncompressedSize = bytes.readUInt32LE(offset + 24);
    const nameLength = bytes.readUInt16LE(offset + 28);
    const extraLength = bytes.readUInt16LE(offset + 30);
    const commentLength = bytes.readUInt16LE(offset + 32);
    const localHeaderOffset = bytes.readUInt32LE(offset + 42);
    const recordEnd = offset + 46 + nameLength + extraLength + commentLength;
    if (recordEnd > bytes.length || (flags & 1) !== 0) {
      return null;
    }
    const name = bytes.toString('utf8', offset + 46, offset + 46 + nameLength);
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
      return null;
    }
    if (name && !name.endsWith('/')) {
      entries.set(name, { method, compressedSize, uncompressedSize, localHeaderOffset });
    }
    offset = recordEnd;
  }
  return offset === centralOffset + centralSize ? entries : null;
}

function readZipEntry(bytes: Buffer, entry: ZipEntry): Buffer | null {
  const offset = entry.localHeaderOffset;
  if (offset + 30 > bytes.length || bytes.readUInt32LE(offset) !== 0x04034b50) {
    return null;
  }
  const nameLength = bytes.readUInt16LE(offset + 26);
  const extraLength = bytes.readUInt16LE(offset + 28);
  const start = offset + 30 + nameLength + extraLength;
  const end = start + entry.compressedSize;
  if (entry.uncompressedSize > MAX_ENTRY_BYTES || end > bytes.length) {
    return null;
  }
  const compressed = bytes.subarray(start, end);
  try {
    let output: Buffer;
    if (entry.method === 0) {
      output = Buffer.from(compressed);
    } else if (entry.method === 8) {
      output = inflateRawSync(compressed, { maxOutputLength: MAX_ENTRY_BYTES });
    } else {
      return null;
    }
    return output.length === entry.uncompressedSize ? output : null;
  } catch {
    return null;
  }
}

function decodeXml(value: string): string {
  return value.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_match, entity: string) => {
    if (entity[0] === '#') {
      const hex = entity[1]?.toLowerCase() === 'x';
      const number = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
      return Number.isFinite(number) && number >= 0 && number <= 0x10ffff
        ? String.fromCodePoint(number)
        : '';
    }
    return ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" } as Record<string, string>)[entity.toLowerCase()] ?? '';
  });
}

function attributes(tag: string): Record<string, string> {
  const result: Record<string, string> = {};
  const pattern = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match = pattern.exec(tag);
  while (match) {
    result[match[1]] = decodeXml(match[2] ?? match[3] ?? '');
    match = pattern.exec(tag);
  }
  return result;
}

function elementText(fragment: string): string {
  return decodeXml(fragment.replace(/<[^>]*>/g, ''));
}

function parseSharedStrings(xml: string): string[] {
  const values: string[] = [];
  const items = /<(?:[\w.-]+:)?si\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?si\s*>/g;
  let item = items.exec(xml);
  while (item) {
    const runs: string[] = [];
    const textTags = /<(?:[\w.-]+:)?t\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?t\s*>/g;
    let text = textTags.exec(item[1]);
    while (text) {
      runs.push(elementText(text[1]));
      text = textTags.exec(item[1]);
    }
    values.push(runs.join(''));
    item = items.exec(xml);
  }
  return values;
}

function columnIndex(reference: string | undefined): number {
  const letters = reference?.match(/^[A-Z]+/i)?.[0].toUpperCase();
  if (!letters) {
    return -1;
  }
  let index = 0;
  for (const char of letters) {
    index = index * 26 + char.charCodeAt(0) - 64;
  }
  return index - 1;
}

function parseWorksheet(xml: string, sharedStrings: readonly string[]): WorkbookCell[][] | null {
  const rows: WorkbookCell[][] = [];
  let cellCount = 0;
  const rowPattern = /<(?:[\w.-]+:)?row\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?row\s*>/g;
  let rowMatch = rowPattern.exec(xml);
  while (rowMatch && rows.length < MAX_ROWS) {
    const row: WorkbookCell[] = [];
    const cellPattern = /<(?:[\w.-]+:)?c\b([^>]*)>([\s\S]*?)<\/(?:[\w.-]+:)?c\s*>/g;
    let cellMatch = cellPattern.exec(rowMatch[1]);
    while (cellMatch) {
      cellCount += 1;
      if (cellCount > MAX_CELLS) {
        return null;
      }
      const attrs = attributes(cellMatch[1]);
      const column = columnIndex(attrs.r);
      if (column >= 0 && column < MAX_COLUMNS) {
        const body = cellMatch[2];
        const valueMatch = body.match(/<(?:[\w.-]+:)?v\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?v\s*>/);
        let text = valueMatch ? elementText(valueMatch[1]) : '';
        let type: WorkbookCell['type'] = 'empty';
        if (attrs.t === 's') {
          const index = Number.parseInt(text, 10);
          text = Number.isInteger(index) ? sharedStrings[index] ?? '' : '';
          type = text ? 'string' : 'empty';
        } else if (attrs.t === 'inlineStr') {
          const inline = body.match(/<(?:[\w.-]+:)?is\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?is\s*>/);
          text = inline ? elementText(inline[1]) : '';
          type = text ? 'string' : 'empty';
        } else if (attrs.t === 'b') {
          text = text === '1' ? 'true' : 'false';
          type = 'boolean';
        } else if (attrs.t === 'str' || attrs.t === 'd' || attrs.t === 'e') {
          type = text ? 'string' : 'empty';
        } else if (text !== '') {
          type = 'number';
        }
        row[column] = { text, type };
      }
      cellMatch = cellPattern.exec(rowMatch[1]);
    }
    rows.push(row);
    rowMatch = rowPattern.exec(xml);
  }
  if (rowMatch) {
    return null;
  }
  return rows;
}

function pythonType(cells: readonly (WorkbookCell | undefined)[]): string {
  const types = new Set<string>();
  let hasEmpty = false;
  for (const cell of cells) {
    if (!cell || cell.type === 'empty') {
      hasEmpty = true;
      continue;
    }
    if (cell.type === 'boolean') {
      types.add('bool');
    } else if (cell.type === 'number') {
      const number = Number(cell.text);
      types.add(Number.isFinite(number) && Number.isInteger(number) ? 'int' : 'float');
    } else {
      types.add('str');
    }
  }
  if (types.has('float')) {
    types.delete('int');
  }
  if (types.size === 0) {
    return 'object';
  }
  if (hasEmpty) {
    types.add('None');
  }
  const ordered = ['bool', 'int', 'float', 'str', 'None'].filter(type => types.has(type));
  return ordered.length === 1 ? ordered[0] : `Union[${ordered.join(', ')}]`;
}

function makeKeyMap(rows: readonly WorkbookCell[][]): Record<string, string> | null {
  const header = rows.find(row => row.some(cell => cell?.text.trim()));
  if (!header) {
    return null;
  }
  const headerNames = header.map(cell => cell?.text.trim() ?? '');
  const keyColumn = headerNames.findIndex(name => name.toLowerCase() === 'key');
  const valueColumn = headerNames.findIndex(name => name.toLowerCase() === 'value');
  const keys: Record<string, string> = {};
  if (keyColumn >= 0 && valueColumn >= 0 && keyColumn !== valueColumn) {
    for (const row of rows.slice(rows.indexOf(header) + 1)) {
      const name = row[keyColumn]?.text.trim() ?? '';
      if (isPythonIdentifier(name)) {
        keys[name] = pythonType([row[valueColumn]]);
      }
    }
  } else {
    const headerIndex = rows.indexOf(header);
    for (let column = 0; column < header.length && column < MAX_COLUMNS; column += 1) {
      const name = headerNames[column];
      if (!isPythonIdentifier(name)) {
        continue;
      }
      keys[name] = pythonType(rows.slice(headerIndex + 1).map(row => row[column]));
    }
  }
  return Object.keys(keys).length > 0 ? keys : null;
}

function worksheetPaths(entries: Map<string, ZipEntry>, bytes: Buffer): Array<{ name: string; path: string }> {
  const workbookEntry = entries.get('xl/workbook.xml');
  const relationshipsEntry = entries.get('xl/_rels/workbook.xml.rels');
  if (!workbookEntry || !relationshipsEntry) {
    return [];
  }
  const workbookBuffer = readZipEntry(bytes, workbookEntry);
  const relationshipsBuffer = readZipEntry(bytes, relationshipsEntry);
  if (!workbookBuffer || !relationshipsBuffer) {
    return [];
  }
  const relationships: Record<string, string> = {};
  const relationPattern = /<(?:[\w.-]+:)?Relationship\b([^>]*)\/?\s*>/g;
  let relation = relationPattern.exec(relationshipsBuffer.toString('utf8'));
  while (relation) {
    const attrs = attributes(relation[1]);
    if (attrs.Id && attrs.Target && attrs.Type?.endsWith('/worksheet')) {
      const target = attrs.Target.startsWith('/')
        ? attrs.Target.slice(1)
        : `xl/${attrs.Target}`;
      const normalized = target.split('/').reduce<string[]>((parts, segment) => {
        if (!segment || segment === '.') { return parts; }
        if (segment === '..') { parts.pop(); } else { parts.push(segment); }
        return parts;
      }, []).join('/');
      if (normalized.startsWith('xl/')) {
        relationships[attrs.Id] = normalized;
      }
    }
    relation = relationPattern.exec(relationshipsBuffer.toString('utf8'));
  }
  const sheets: Array<{ name: string; path: string }> = [];
  const sheetPattern = /<(?:[\w.-]+:)?sheet\b([^>]*)\/?\s*>/g;
  const workbookXml = workbookBuffer.toString('utf8');
  let sheet = sheetPattern.exec(workbookXml);
  while (sheet) {
    const attrs = attributes(sheet[1]);
    const relationshipId = attrs['r:id'] ?? attrs.id;
    const path = relationshipId ? relationships[relationshipId] : undefined;
    if (attrs.name && path && entries.has(path)) {
      sheets.push({ name: attrs.name, path });
    }
    sheet = sheetPattern.exec(workbookXml);
  }
  return sheets;
}

/**
 * Extract Python-safe `key -> value type` declarations from an XLSX sheet.
 * `key`/`value` tables use row keys; ordinary data tables use first-row
 * column names. Unsupported/corrupt/oversized workbooks return null.
 */
export function extractConfigWorkbookKeys(bytesLike: Uint8Array, requestedSheet?: string): Record<string, string> | null {
  const bytes = Buffer.from(bytesLike);
  const entries = readZipEntries(bytes);
  if (!entries) {
    return null;
  }
  let totalUncompressed = 0;
  for (const entry of entries.values()) {
    totalUncompressed += entry.uncompressedSize;
    if (totalUncompressed > MAX_TOTAL_UNCOMPRESSED_BYTES) {
      return null;
    }
  }
  const sheets = worksheetPaths(entries, bytes);
  const selected = requestedSheet ? sheets.find(sheet => sheet.name === requestedSheet) : sheets[0];
  if (!selected) {
    return null;
  }
  const stringsEntry = entries.get('xl/sharedStrings.xml');
  const stringsBuffer = stringsEntry ? readZipEntry(bytes, stringsEntry) : null;
  if (stringsEntry && !stringsBuffer) {
    return null;
  }
  const sheetBuffer = readZipEntry(bytes, entries.get(selected.path)!);
  if (!sheetBuffer) {
    return null;
  }
  const sharedStrings = stringsBuffer ? parseSharedStrings(stringsBuffer.toString('utf8')) : [];
  const rows = parseWorksheet(sheetBuffer.toString('utf8'), sharedStrings);
  if (!rows) {
    return null;
  }
  return makeKeyMap(rows);
}
