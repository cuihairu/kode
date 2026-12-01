/**
 * Cross-check the message numbers of a real engine version (IDE-SDK-005):
 * verify both kode sides against the real DataTypes::initialize load order at
 * kbengine@f85ad81 (the addDataType call order in
 * kbe/src/lib/entitydef/datatypes.cpp; utype is assigned by the DataType
 * constructor's _g_dataTypeUID++, initial value 1, datatype.cpp L87-92) — the
 * primitive utype output of the message table (the kind='primitive' entries
 * of the buildMessageTable types side) and the built-in type mapping coverage
 * of the SDK generator. Every difference is named; primitives the SDK does
 * not map are named honestly and the boundary kept, never pretending
 * support. Same pattern as the LIV-002 watcherProtocolAudit: the audit table
 * is pinned to the source, and a drift of the production side turns the test
 * red.
 */

/** Target version of the cross-check (aligned with engineVersion on the LIV-001 registration side: engine repo and file) */
export const SDK_MESSAGE_NUMBER_AUDIT_VERSION = {
  repoUrl: 'https://github.com/kbengine/kbengine',
  commit: 'f85ad81',
  source: 'kbe/src/lib/entitydef/datatypes.cpp DataTypes::initialize(addDataType 调用序)'
};

/** Load order actually read at f85ad81: 21 entries [type name, utype] (utype = load position, 1-based) */
export const AUDITED_PRIMITIVE_LOAD_ORDER: ReadonlyArray<readonly [string, number]> = [
  ['UINT8', 1],
  ['UINT16', 2],
  ['UINT64', 3],
  ['UINT32', 4],
  ['INT8', 5],
  ['INT16', 6],
  ['INT32', 7],
  ['INT64', 8],
  ['STRING', 9],
  ['UNICODE', 10],
  ['FLOAT', 11],
  ['DOUBLE', 12],
  ['PYTHON', 13],
  ['PY_DICT', 14],
  ['PY_TUPLE', 15],
  ['PY_LIST', 16],
  ['ENTITYCALL', 17],
  ['BLOB', 18],
  ['VECTOR2', 19],
  ['VECTOR3', 20],
  ['VECTOR4', 21]
];

export interface SdkMessageNumberVerifyVerdict {
  ok: boolean;
  mismatches: string[];
}

/** Message-table primitive output <-> audit load order, entry by entry: missing names / extra names / wrong numbers are all named */
export function verifyPrimitiveUtypeOrderAgainstAudit(
  actualPrimitives: ReadonlyArray<{ name: string; utype: number }>
): SdkMessageNumberVerifyVerdict {
  const mismatches: string[] = [];
  const actualByName = new Map(actualPrimitives.map(entry => [entry.name, entry.utype]));
  for (const [name, utype] of AUDITED_PRIMITIVE_LOAD_ORDER) {
    const actualUtype = actualByName.get(name);
    if (actualUtype === undefined) {
      mismatches.push(`缺 ${name}(审计:utype ${utype})`);
    } else if (actualUtype !== utype) {
      mismatches.push(`${name} utype 不符:生产 ${actualUtype} vs 审计 ${utype}`);
    }
  }
  for (const entry of actualPrimitives) {
    if (!AUDITED_PRIMITIVE_LOAD_ORDER.some(([name]) => name === entry.name)) {
      mismatches.push(`多出审计外基元 ${entry.name}(utype ${entry.utype})`);
    }
  }
  return { ok: mismatches.length === 0, mismatches };
}

/** Primitive names in the load order not covered by the SDK mapping (in audit order): the boundary kept honestly, not a failure */
export function listPrimitivesMissingFromSdk(
  auditedOrder: ReadonlyArray<readonly [string, number]>,
  sdkMappedNames: ReadonlyArray<string>
): string[] {
  const mapped = new Set(sdkMappedNames);
  return auditedOrder.map(([name]) => name).filter(name => !mapped.has(name));
}
