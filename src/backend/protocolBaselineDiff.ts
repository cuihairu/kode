/**
 * Client-protocol baseline diff (IDE-CHANGE-002): pure extraction and report
 * rendering over two kode-kbengine CLI faces — `schema build` output (Schema
 * JSON) and `schema diff-classified` output (SER-13 LayoutCompatReport JSON).
 * No vscode imports: the command layer owns orchestration (dialog, fresh
 * build, CLI spawn), this module owns signature extraction and the report
 * text so both faces are unit-drivable without a binary.
 *
 * Honesty boundaries carried over from SEM-029: the two verdict booleans are
 * orthogonal (wire_compatible = full-redeploy decode face; handshake_safe =
 * internal-channel defs-md5 digest equality, pure additions included) and
 * the hashes are tool fingerprints, not the engine's defs-md5; the CLI's own
 * note text is rendered verbatim at the end of the report.
 */

export interface SchemaMethodRef {
  entity: string;
  segment: 'base' | 'cell' | 'client';
  method: string;
}

export const SEGMENT_KEY_BY_SEGMENT: Record<SchemaMethodRef['segment'], string> = {
  base: 'base_methods',
  cell: 'cell_methods',
  client: 'client_methods'
};

export const SEGMENT_BY_DEF_SECTION: Record<string, SchemaMethodRef['segment']> = {
  BaseMethods: 'base',
  CellMethods: 'cell',
  ClientMethods: 'client'
};

/** Gate names as the CLI serializes them (serde snake_case). */
export type EngineGateName = 'handshake_rejected' | 'silent_risk' | 'un_gated';

export interface ClassifiedMethodChange {
  gate: EngineGateName | string;
  wireDiffs: ReadonlyArray<Record<string, unknown>>;
}

/**
 * Mirror of Rust `WireType::display_name` over its JSON form: unit variants
 * serialize as strings ("UInt8" -> "UINT8"), struct variants as one-key
 * objects ({"Array":{"of":...}} etc.).
 */
export function renderWireTypeJson(value: unknown): string {
  if (typeof value === 'string') {
    return value.toUpperCase();
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if ('Array' in record) {
      const of = (record.Array as Record<string, unknown> | undefined)?.of;
      return `ARRAY<${renderWireTypeJson(of)}>`;
    }
    if ('FixedDict' in record) {
      const fd = record.FixedDict as Record<string, unknown> | undefined;
      const fields = Array.isArray(fd?.fields)
        ? (fd?.fields as Array<Record<string, unknown>>)
        : [];
      const inner = fields
        .map(field => `${String(field.name)}: ${renderWireTypeJson(field.ty)}`)
        .join(', ');
      return `FIXED_DICT<${inner}>`;
    }
    if ('Unresolved' in record) {
      return `UNRESOLVED<${String(record.Unresolved)}>`;
    }
  }
  return 'UNRESOLVED<malformed>';
}

/**
 * Signature extraction from a Schema JSON: the method's argument display
 * names in declaration order (= wire order). Missing entity/segment/method
 * or malformed shapes return null (honest miss, no fabricated signature).
 */
export function readSchemaMethodArgs(schemaJson: unknown, ref: SchemaMethodRef): string[] | null {
  if (schemaJson === null || typeof schemaJson !== 'object') {
    return null;
  }
  const entities = (schemaJson as Record<string, unknown>).entities;
  if (entities === null || typeof entities !== 'object') {
    return null;
  }
  const entity = (entities as Record<string, unknown>)[ref.entity];
  if (entity === null || typeof entity !== 'object') {
    return null;
  }
  const methods = (entity as Record<string, unknown>)[SEGMENT_KEY_BY_SEGMENT[ref.segment]];
  if (!Array.isArray(methods)) {
    return null;
  }
  const found = methods.find(entry =>
    entry !== null && typeof entry === 'object' &&
    (entry as Record<string, unknown>).name === ref.method
  );
  if (found === null || typeof found !== 'object') {
    return null;
  }
  const args = (found as Record<string, unknown>).args;
  if (!Array.isArray(args)) {
    return null;
  }
  return args.map(renderWireTypeJson);
}

/**
 * Pick the classified change for one method from a LayoutCompatReport
 * (change.kind "method_args_changed" carries entity/segment/method).
 */
export function pickClassifiedMethodChange(
  reportJson: unknown,
  ref: SchemaMethodRef
): ClassifiedMethodChange | null {
  if (reportJson === null || typeof reportJson !== 'object') {
    return null;
  }
  const classified = (reportJson as Record<string, unknown>).classified;
  if (!Array.isArray(classified)) {
    return null;
  }
  for (const entry of classified) {
    if (entry === null || typeof entry !== 'object') {
      continue;
    }
    const record = entry as Record<string, unknown>;
    const change = record.change;
    if (change === null || typeof change !== 'object') {
      continue;
    }
    const changeRecord = change as Record<string, unknown>;
    if (
      changeRecord.kind !== 'method_args_changed' ||
      changeRecord.entity !== ref.entity ||
      changeRecord.segment !== ref.segment ||
      changeRecord.method !== ref.method
    ) {
      continue;
    }
    return {
      gate: typeof record.gate === 'string' ? record.gate : 'unknown',
      wireDiffs: Array.isArray(record.wire_diffs)
        ? (record.wire_diffs as Array<Record<string, unknown>>)
        : []
    };
  }
  return null;
}

/** Verdict booleans from the report (defensive: malformed -> undefined). */
export function readLayoutVerdicts(reportJson: unknown): {
  wireCompatible: boolean | undefined;
  handshakeSafe: boolean | undefined;
  note: string | undefined;
} {
  if (reportJson === null || typeof reportJson !== 'object') {
    return { wireCompatible: undefined, handshakeSafe: undefined, note: undefined };
  }
  const record = reportJson as Record<string, unknown>;
  return {
    wireCompatible: typeof record.wire_compatible === 'boolean' ? record.wire_compatible : undefined,
    handshakeSafe: typeof record.handshake_safe === 'boolean' ? record.handshake_safe : undefined,
    note: typeof record.note === 'string' ? record.note : undefined
  };
}

/**
 * The `<method>` declaration line (1-based) in a .def text. Identifier-only
 * guard: anything but a plain identifier never matches (defensive against
 * regex metacharacters in a cursor word).
 */
export function findDefDeclarationLine(defText: string, method: string): number | null {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(method)) {
    return null;
  }
  const pattern = new RegExp(`<${method}(\\s|>)`);
  const lines = defText.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    if (pattern.test(lines[index])) {
      return index + 1;
    }
  }
  return null;
}

export interface BaselineReportInput {
  ref: SchemaMethodRef;
  /** Baseline schema JSON path (user-picked) and the freshly built current one. */
  baselineSchemaPath: string;
  currentSchemaPath: string;
  /** Active .def document path + the 1-based declaration line (null = miss). */
  declaration: { filePath: string; line: number | null };
  oldSchemaJson: unknown;
  newSchemaJson: unknown;
  reportJson: unknown;
}

const GATE_LABELS: Record<string, string> = {
  handshake_rejected: 'handshake_rejected(引擎握手拒绝:混合部署内部通道必拒)',
  silent_risk: 'silent_risk(引擎不拦:字节按旧布局重释,零运行时防线)',
  un_gated: 'un_gated(引擎不设防的加性变更)'
};

function renderVerdictLine(wireCompatible: boolean | undefined): string {
  return wireCompatible === undefined
    ? '协议判定: wire_compatible 不可读(报告缺字段,如实不猜)'
    : wireCompatible
      ? '协议判定: wire_compatible=true(全量重部署语义下旧端解码新流不破位)'
      : '协议判定: wire_compatible=false(旧端解码新流会错位)';
}

function renderHandshakeLine(handshakeSafe: boolean | undefined): string {
  return handshakeSafe === undefined
    ? '握手判定: handshake_safe 不可读(报告缺字段,如实不猜)'
    : handshakeSafe
      ? '握手判定: handshake_safe=true(内部通道 defs-md5 聚合零差异)'
      : '握手判定: handshake_safe=false(内部通道聚合不等值,混合部署握手拒绝——纯新增也拒)';
}

function renderWireDiff(diff: Record<string, unknown>): string | null {
  const kind = diff.kind;
  if (kind === 'arg_changed') {
    return `${String(diff.path)}[${String(diff.index)}]: ${String(diff.old)} → ${String(diff.new)}`;
  }
  if (kind === 'arg_added') {
    return `${String(diff.path)}[${String(diff.index)}]: 新增参数位`;
  }
  if (kind === 'arg_removed') {
    return `${String(diff.path)}[${String(diff.index)}]: 移除参数位`;
  }
  return `${String(diff.path)}: ${String(kind)}`;
}

/**
 * The full output-channel report. Chinese copy, same style as the protocol
 * family commands; every line is unit-assertable.
 */
export function renderProtocolBaselineReport(input: BaselineReportInput): string {
  const { ref } = input;
  const oldArgs = readSchemaMethodArgs(input.oldSchemaJson, ref);
  const newArgs = readSchemaMethodArgs(input.newSchemaJson, ref);
  const verdicts = readLayoutVerdicts(input.reportJson);
  const change = pickClassifiedMethodChange(input.reportJson, ref);

  const lines: string[] = [];
  lines.push('KBEngine 客户端协议基线对比(IDE-CHANGE-002)');
  lines.push(`实体: ${ref.entity}  段: ${ref.segment}  方法: ${ref.method}`);
  lines.push(`基线 Schema: ${input.baselineSchemaPath}`);
  lines.push(`当前 Schema: ${input.currentSchemaPath}`);
  lines.push(`旧签名: ${ref.method}(${oldArgs ? oldArgs.join(', ') : '不可读'})`);
  lines.push(`新签名: ${ref.method}(${newArgs ? newArgs.join(', ') : '不可读'})`);
  lines.push(renderVerdictLine(verdicts.wireCompatible));
  lines.push(renderHandshakeLine(verdicts.handshakeSafe));
  if (change) {
    lines.push(`变更分类: ${GATE_LABELS[change.gate] ?? String(change.gate)}  wire 明细:`);
    for (const diff of change.wireDiffs) {
      const text = renderWireDiff(diff);
      if (text !== null) {
        lines.push(`  - ${text}`);
      }
    }
  } else {
    lines.push('变更分类: 该方法在报告中无参数面变更(其余变更仍以报告为准)');
  }
  lines.push(
    input.declaration.line === null
      ? `当前声明位置: ${input.declaration.filePath}(未定位到 <${ref.method}> 行,如实不猜)`
      : `当前声明位置: ${input.declaration.filePath}:${input.declaration.line}`
  );
  if (verdicts.note) {
    lines.push(`诚实边界: ${verdicts.note}`);
  }
  return lines.join('\n');
}
