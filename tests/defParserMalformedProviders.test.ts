/**
 * A def mid-edit can be malformed in ways the vendored parser still accepts but
 * the position reconciliation cannot: an unclosed open tag, a mismatched close
 * tag, a truncation at EOF. parseDefDocument throws on those (pinned by the
 * perf-asset suite), and every provider-facing caller used to let that throw
 * escape into the provider — references / hover / code lens / the schema derive
 * loop / the hot-reload impact passes all died on one malformed file.
 *
 * Those callers now go through tryParseDefDocument and degrade to "nothing
 * found". The raw throw stays on parseDefDocument itself.
 */
import { describe, expect, it } from 'vitest';
import { parseDefDocument, tryParseDefDocument } from '../src/backend/defParser';
import { resolveDefSymbolReferenceTarget } from '../src/defSymbolReferences';
import { resolveTypesXmlSymbolName, scanTypeReferencesInXml } from '../src/typesXmlReferences';
import { parseDefComposition, parseEntityNames, parseTypesXml } from '../src/compositionRoots';
import { collectDefCustomTypeRefs, parseCustomTypes } from '../src/backend/hotReloadTypesImpact';
import { structuralFingerprintHash } from '../src/backend/hotReloadDefStructure';
import { parseEntityRegistrations } from '../src/backend/hotReloadEntitiesImpact';
import { extractDefPropertyEdges } from '../src/backend/typeImpactIndex';
import { parseTypeAliasesFromContent } from '../src/backend/databaseSchemaCore';
import { analyzeDefDocument } from '../src/backend/defAnalyzer';
import { buildTypesXmlStorageLensSpecs } from '../src/languageProviders/codeLens';

/** Ordinary mid-edit shapes: the vendored parser accepts all of them. */
const UNCLOSED_OPEN = '<root>\n  <Properties>\n    <hp>UINT8\n  </Properties>\n</root>\n';
const MISMATCHED_CLOSE = '<root>\n  <Properties>\n    <hp>1</hpX>\n  </Properties>\n</root>\n';
const TRUNCATED_AT_EOF = '<root>\n  <hp>UINT8\n';
const MALFORMED = [UNCLOSED_OPEN, MISMATCHED_CLOSE, TRUNCATED_AT_EOF];

const WELL_FORMED = '<root>\n  <Properties>\n    <hp>\n      <Type>UINT32</Type>\n    </hp>\n  </Properties>\n</root>\n';
/** The property-edge face reads the <Property><Name>..</Name> shape. */
const WELL_FORMED_EDGES =
  '<root>\n  <Properties>\n    <Property>\n      <Name>hp</Name>\n      <Type>UINT32</Type>\n    </Property>\n  </Properties>\n</root>\n';

describe('parseDefDocument vs tryParseDefDocument on malformed defs', () => {
  it('the raw parser throws (the perf-asset contract) and the safe face returns null', () => {
    for (const text of MALFORMED) {
      expect(() => parseDefDocument(text)).toThrow(/Failed to locate XML token/);
      expect(tryParseDefDocument(text)).toBeNull();
    }
    expect(tryParseDefDocument(WELL_FORMED)?.root?.name).toBe('root');
    // A document with no root element is not a parse failure: it comes back as-is
    const empty = tryParseDefDocument('');
    expect(empty).not.toBeNull();
    expect(empty?.root).toBeNull();
  });
});

describe('provider-facing def faces degrade on a malformed def instead of throwing', () => {
  it('hover / references symbol resolution', () => {
    for (const text of MALFORMED) {
      expect(resolveDefSymbolReferenceTarget(text, text.indexOf('UINT8') + 1)).toBeNull();
      expect(resolveTypesXmlSymbolName(text, 1)).toBeNull();
      expect(scanTypeReferencesInXml(text, '/ws/Broken.def', 'Monster')).toEqual([]);
    }
  });

  it('composition roots (entities.xml names, def composition, types table)', () => {
    for (const text of MALFORMED) {
      expect(parseEntityNames(text)).toEqual([]);
      expect(parseDefComposition(text)).toBeNull();
      expect(parseTypesXml(text).size).toBe(0);
    }
  });

  it('hot-reload impact passes (types, def structure, entities, property edges)', () => {
    for (const text of MALFORMED) {
      expect(parseCustomTypes(text).size).toBe(0);
      expect([...collectDefCustomTypeRefs(text, new Set(['Vec3']))]).toEqual([]);
      expect(structuralFingerprintHash(text)).toBeNull();
      expect(parseEntityRegistrations(text).size).toBe(0);
      expect(extractDefPropertyEdges(text, 'Broken', '/ws/Broken.def')).toEqual([]);
    }
  });

  it('database schema alias table and the def analysis face', () => {
    for (const text of MALFORMED) {
      expect(parseTypeAliasesFromContent(text, '/ws/types.xml').size).toBe(0);
      expect(analyzeDefDocument(text)).toEqual([]);
    }
  });

  it('types.xml storage code lens specs', () => {
    for (const text of MALFORMED) {
      expect(buildTypesXmlStorageLensSpecs(text, '/ws', '/ws/scripts/entity_defs/types.xml')).toEqual([]);
    }
  });

  it('the well-formed sibling still yields its findings (degrade is per file, not global)', () => {
    expect(extractDefPropertyEdges(WELL_FORMED_EDGES, 'Avatar', '/ws/Avatar.def').map(edge => edge.property)).toEqual(['hp']);
    expect(parseDefComposition(WELL_FORMED)).not.toBeNull();
  });
});
