import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { extractConfigWorkbookKeys } from '../src/backend/configWorkbookKeys';

function zip(entries: Record<string, string>): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(entries)) {
    const nameBytes = Buffer.from(name, 'utf8');
    const data = deflateRawSync(Buffer.from(text, 'utf8'));
    const local = Buffer.alloc(30 + nameBytes.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(Buffer.byteLength(text), 22);
    local.writeUInt16LE(nameBytes.length, 26);
    nameBytes.copy(local, 30);
    locals.push(Buffer.concat([local, data]));

    const central = Buffer.alloc(46 + nameBytes.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(Buffer.byteLength(text), 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBytes.copy(central, 46);
    centrals.push(central);
    offset += local.length + data.length;
  }
  const central = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(centrals.length, 8);
  end.writeUInt16LE(centrals.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, central, end]);
}

function workbook(sheetXml: string, sharedStrings?: string, secondSheetXml?: string): Uint8Array {
  const sheets = secondSheetXml
    ? '<sheet name="First" sheetId="1" r:id="rId1"/><sheet name="Selected" sheetId="2" r:id="rId2"/>'
    : '<sheet name="First" sheetId="1" r:id="rId1"/>';
  const rels = secondSheetXml
    ? '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>'
    : '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>';
  const entries: Record<string, string> = {
    'xl/workbook.xml': `<workbook xmlns:r="x"><sheets>${sheets}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships>${rels}</Relationships>`,
    'xl/worksheets/sheet1.xml': sheetXml
  };
  if (secondSheetXml) entries['xl/worksheets/sheet2.xml'] = secondSheetXml;
  if (sharedStrings !== undefined) entries['xl/sharedStrings.xml'] = sharedStrings;
  return zip(entries);
}

describe('extractConfigWorkbookKeys', () => {
  it('infers ordinary column types and ignores invalid Python names', () => {
    const bytes = workbook('<worksheet><sheetData><row><c r="A1" t="inlineStr"><is><t>name</t></is></c><c r="B1" t="inlineStr"><is><t>count</t></is></c></row><row><c r="A2" t="inlineStr"><is><t>one</t></is></c><c r="B2"><v>2</v></c></row><row><c r="A3" t="inlineStr"><is><t>two</t></is></c><c r="B3"><v>3.5</v></c></row><row><c r="C1" t="inlineStr"><is><t>not-valid-name</t></is></c></row></sheetData></worksheet>');
    expect(extractConfigWorkbookKeys(bytes)).toEqual({ name: 'Union[str, None]', count: 'Union[float, None]' });
  });

  it('infers row value types for key/value tables', () => {
    const bytes = workbook('<worksheet><sheetData><row><c r="A1" t="inlineStr"><is><t>key</t></is></c><c r="B1" t="inlineStr"><is><t>value</t></is></c></row><row><c r="A2" t="inlineStr"><is><t>hp</t></is></c><c r="B2"><v>10</v></c></row><row><c r="A3" t="inlineStr"><is><t>title</t></is></c><c r="B3" t="inlineStr"><is><t>hero</t></is></c></row></sheetData></worksheet>');
    expect(extractConfigWorkbookKeys(bytes)).toEqual({ hp: 'int', title: 'str' });
  });

  it('selects a requested sheet and resolves shared strings', () => {
    const shared = '<sst><si><t>wrong</t></si><si><t>right</t></si></sst>';
    const first = '<worksheet><sheetData><row><c r="A1" t="s"><v>0</v></c></row><row><c r="A2" t="s"><v>0</v></c></row></sheetData></worksheet>';
    const selected = '<worksheet><sheetData><row><c r="A1" t="s"><v>1</v></c></row><row><c r="A2" t="s"><v>1</v></c></row></sheetData></worksheet>';
    const bytes = workbook(first, shared, selected);
    expect(extractConfigWorkbookKeys(bytes, 'Selected')).toEqual({ right: 'str' });
    expect(extractConfigWorkbookKeys(bytes, 'Missing')).toBeNull();
  });

  it('rejects malformed or empty input without throwing', () => {
    expect(extractConfigWorkbookKeys(new Uint8Array())).toBeNull();
    expect(extractConfigWorkbookKeys(Buffer.from('not-an-xlsx'))).toBeNull();
  });
});
