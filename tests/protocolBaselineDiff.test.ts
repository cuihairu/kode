/**
 * IDE-CHANGE-002 client protocol baseline compare: pure-core gate + real
 * binary leg.
 *
 * The pure-core faces (renderWireTypeJson / readSchemaMethodArgs /
 * pickClassifiedMethodChange / findDefDeclarationLine /
 * renderProtocolBaselineReport) are driven by an embedded REAL CLI output
 * sample captured from an actual `schema diff-classified` run of the musl
 * build (same discipline as the mock-vs-wire rule: gates consume real binary
 * shapes, never hand-written fakes).
 *
 * Real-binary leg (when bin/ or target/{debug,release} is present): two tiny
 * projects in a tmpdir (old = onShow(UINT8,UINT16) / new = reordered to
 * (UINT16,UINT8)), CLI schema build x2 + diff-classified for real, asserting
 * verdicts / classification / wire detail / declaration line line by line.
 * Binary absent -> honest skip (same degradation as the celldata pattern),
 * never a fabricated pass.
 */
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import {
  findDefDeclarationLine,
  pickClassifiedMethodChange,
  readLayoutVerdicts,
  readSchemaMethodArgs,
  renderProtocolBaselineReport,
  renderWireTypeJson,
  SEGMENT_BY_DEF_SECTION,
  type SchemaMethodRef
} from '../src/backend/protocolBaselineDiff';

const repoRoot = join(__dirname, '..');
const CLI = [join(repoRoot, 'bin', 'kode-kbengine'),
  join(repoRoot, 'target', 'debug', 'kode-kbengine'),
  join(repoRoot, 'target', 'release', 'kode-kbengine')]
  .find(candidate => existsSync(candidate)) ?? '';
const cliReady = CLI !== '' && process.platform === 'linux';

const REF: SchemaMethodRef = { entity: 'Hero', segment: 'client', method: 'onShow' };

/** Real CLI output sample (captured from an actual diff-classified run, 2026-12-04): reordered client RPC args. */
const REAL_REPORT_JSON = {
  wire_compatible: false,
  handshake_safe: false,
  old_hash: '98f35670e3b84c30e9dfd0d6683856b2ae6d616f33e5bf4e6c14a86eaaf1b60c',
  new_hash: '8facb55e42ed096cf7d595e9d633fe5fb60fccdc5bb7b1cb506ff2860289da68',
  classified: [
    {
      change: { kind: 'method_args_changed', entity: 'Hero', segment: 'client', method: 'onShow' },
      gate: 'handshake_rejected',
      wire_diffs: [
        { kind: 'arg_changed', path: 'Hero.client.onShow', index: 0, old: 'UINT8', new: 'UINT16' },
        { kind: 'arg_changed', path: 'Hero.client.onShow', index: 1, old: 'UINT16', new: 'UINT8' }
      ]
    }
  ],
  note: '分类依据引擎 defs-md5 聚合流(工具指纹非引擎 defs-md5)。'
};

const SCHEMA_OLD = {
  entities: {
    Hero: {
      name: 'Hero', parent: null, interfaces: [], volatile: false,
      properties: [],
      base_methods: [], cell_methods: [],
      client_methods: [{ name: 'onShow', exposed: true, args: ['UInt8', 'UInt16'] }]
    }
  }
};
const SCHEMA_NEW = {
  entities: {
    Hero: {
      name: 'Hero', parent: null, interfaces: [], volatile: false,
      properties: [],
      base_methods: [], cell_methods: [],
      client_methods: [{ name: 'onShow', exposed: true, args: ['UInt16', 'UInt8'] }]
    }
  }
};

describe('protocolBaselineDiff 纯核面(真 CLI 输出形状)', () => {
  it('renderWireTypeJson 镜像 Rust display_name', () => {
    expect(renderWireTypeJson('UInt8')).toBe('UINT8');
    expect(renderWireTypeJson('Vector3')).toBe('VECTOR3');
    expect(renderWireTypeJson({ Array: { of: 'UInt8' } })).toBe('ARRAY<UINT8>');
    expect(renderWireTypeJson({ Array: { of: { Array: { of: 'UInt16' } } } })).toBe('ARRAY<ARRAY<UINT16>>');
    expect(renderWireTypeJson({ FixedDict: { module: null, fields: [{ name: 'a', ty: 'UInt16' }, { name: 'b', ty: { Array: { of: 'UInt8' } } }] } }))
      .toBe('FIXED_DICT<a: UINT16, b: ARRAY<UINT8>>');
    expect(renderWireTypeJson({ Unresolved: 'mystery' })).toBe('UNRESOLVED<mystery>');
    expect(renderWireTypeJson(42)).toBe('UNRESOLVED<malformed>');
  });

  it('readSchemaMethodArgs 抽签名(miss 如实 null)', () => {
    expect(readSchemaMethodArgs(SCHEMA_OLD, REF)).toEqual(['UINT8', 'UINT16']);
    expect(readSchemaMethodArgs(SCHEMA_NEW, REF)).toEqual(['UINT16', 'UINT8']);
    expect(readSchemaMethodArgs(SCHEMA_OLD, { ...REF, method: 'missing' })).toBeNull();
    expect(readSchemaMethodArgs(SCHEMA_OLD, { ...REF, entity: 'Other' })).toBeNull();
    expect(readSchemaMethodArgs(SCHEMA_OLD, { ...REF, segment: 'cell' })).toBeNull();
    expect(readSchemaMethodArgs(null, REF)).toBeNull();
    expect(readSchemaMethodArgs({}, REF)).toBeNull();
  });

  it('pickClassifiedMethodChange 只摘目标方法的分类变更', () => {
    const change = pickClassifiedMethodChange(REAL_REPORT_JSON, REF);
    expect(change).not.toBeNull();
    expect(change?.gate).toBe('handshake_rejected');
    expect(change?.wireDiffs).toHaveLength(2);
    expect(pickClassifiedMethodChange(REAL_REPORT_JSON, { ...REF, method: 'other' })).toBeNull();
    expect(pickClassifiedMethodChange(null, REF)).toBeNull();
  });

  it('readLayoutVerdicts 判定面(缺字段如实 undefined)', () => {
    const verdicts = readLayoutVerdicts(REAL_REPORT_JSON);
    expect(verdicts.wireCompatible).toBe(false);
    expect(verdicts.handshakeSafe).toBe(false);
    expect(verdicts.note).toContain('defs-md5');
    expect(readLayoutVerdicts(null).wireCompatible).toBeUndefined();
  });

  it('findDefDeclarationLine 定位声明行(标识符守卫)', () => {
    const defText = [
      '<root>',
      '    <Parent>HeroBase</Parent>',
      '    <ClientMethods>',
      '        <onShow>',
      '            <Arg>UINT8</Arg>',
      '        </onShow>',
      '    </ClientMethods>',
      '</root>'
    ].join('\n');
    expect(findDefDeclarationLine(defText, 'onShow')).toBe(4);
    expect(findDefDeclarationLine(defText, 'missing')).toBeNull();
    expect(findDefDeclarationLine(defText, 'on-show')).toBeNull();
    expect(findDefDeclarationLine(defText, 'onShow(')).toBeNull();
  });

  it('renderProtocolBaselineReport 逐行报告(签名/判定/分类/位置/诚实边界)', () => {
    const report = renderProtocolBaselineReport({
      ref: REF,
      baselineSchemaPath: '/baseline/old.json',
      currentSchemaPath: '/gs/kbengine-schema.json',
      declaration: { filePath: 'Hero.def', line: 4 },
      oldSchemaJson: SCHEMA_OLD,
      newSchemaJson: SCHEMA_NEW,
      reportJson: REAL_REPORT_JSON
    });
    const lines = report.split('\n');
    expect(lines[0]).toContain('客户端协议基线对比');
    expect(lines.some(line => line.includes('实体: Hero  段: client  方法: onShow'))).toBe(true);
    expect(lines.some(line => line.includes('旧签名: onShow(UINT8, UINT16)'))).toBe(true);
    expect(lines.some(line => line.includes('新签名: onShow(UINT16, UINT8)'))).toBe(true);
    expect(lines.some(line => line.includes('wire_compatible=false'))).toBe(true);
    expect(lines.some(line => line.includes('handshake_safe=false'))).toBe(true);
    expect(lines.some(line => line.includes('handshake_rejected(引擎握手拒绝'))).toBe(true);
    expect(lines.some(line => line.includes('Hero.client.onShow[0]: UINT8 → UINT16'))).toBe(true);
    expect(lines.some(line => line.includes('Hero.client.onShow[1]: UINT16 → UINT8'))).toBe(true);
    expect(lines.some(line => line.includes('当前声明位置: Hero.def:4'))).toBe(true);
    expect(lines.some(line => line.includes('诚实边界:'))).toBe(true);
  });

  it('无变更时报告如实说「无参数面变更」且签名照给', () => {
    const report = renderProtocolBaselineReport({
      ref: REF,
      baselineSchemaPath: '/baseline/same.json',
      currentSchemaPath: '/gs/kbengine-schema.json',
      declaration: { filePath: 'Hero.def', line: null },
      oldSchemaJson: SCHEMA_OLD,
      newSchemaJson: SCHEMA_OLD,
      reportJson: { wire_compatible: true, handshake_safe: true, classified: [], note: '' }
    });
    expect(report).toContain('变更分类: 该方法在报告中无参数面变更');
    expect(report).toContain('wire_compatible=true');
    expect(report).toContain('当前声明位置: Hero.def(未定位到 <onShow> 行,如实不猜)');
  });

  it('def 段名→schema 段键映射三段齐', () => {
    expect(SEGMENT_BY_DEF_SECTION['BaseMethods']).toBe('base');
    expect(SEGMENT_BY_DEF_SECTION['CellMethods']).toBe('cell');
    expect(SEGMENT_BY_DEF_SECTION['ClientMethods']).toBe('client');
  });
});

describe.skipIf(!cliReady)('protocolBaselineDiff 真二进制腿(kode-kbengine 实跑)', () => {
  it('重排客户端 RPC 参数:build ×2 + diff-classified 实跑逐行断言', () => {
    const root = mkdtempSync(join(tmpdir(), 'kode-proto-baseline-'));
    try {
      const entitiesXml = ['<root>', '\t<Hero></Hero>', '</root>', ''].join('\n');
      const writeProject = (name: string, args: string[]): string => {
        const project = join(root, name);
        mkdirSync(join(project, 'scripts', 'entity_defs'), { recursive: true });
        writeFileSync(join(project, 'scripts', 'entities.xml'), entitiesXml);
        const defPath = join(project, 'scripts', 'entity_defs', 'Hero.def');
        writeFileSync(defPath, [
          '<root>',
          '    <ClientMethods>',
          '        <onShow>',
          ...args.map(arg => `            <Arg>${arg}</Arg>`),
          '        </onShow>',
          '    </ClientMethods>',
          '</root>',
          ''
        ].join('\n'));
        return defPath;
      };
      const oldDefPath = writeProject('old', ['UINT8', 'UINT16']);
      const newDefPath = writeProject('new', ['UINT16', 'UINT8']);

      const oldSchema = join(root, 'old.json');
      const newSchema = join(root, 'new.json');
      execFileSync(CLI, ['schema', 'build', '--project', join(root, 'old'), '--out', oldSchema]);
      execFileSync(CLI, ['schema', 'build', '--project', join(root, 'new'), '--out', newSchema]);

      let exitCode = 0;
      let stdout = '';
      try {
        stdout = execFileSync(CLI, ['schema', 'diff-classified', '--old', oldSchema, '--new', newSchema]).toString();
      } catch (error) {
        const failure = error as { status?: number; stdout?: Buffer };
        exitCode = failure.status ?? -1;
        stdout = (failure.stdout ?? Buffer.alloc(0)).toString();
      }
      expect(stdout).not.toBe('');
      expect(exitCode).toBe(1);
      const reportJson = JSON.parse(stdout) as Record<string, unknown>;
      expect(reportJson.wire_compatible).toBe(false);
      expect(reportJson.handshake_safe).toBe(false);

      const change = pickClassifiedMethodChange(reportJson, REF);
      expect(change?.gate).toBe('handshake_rejected');
      expect(change?.wireDiffs).toHaveLength(2);

      const report = renderProtocolBaselineReport({
        ref: REF,
        baselineSchemaPath: oldSchema,
        currentSchemaPath: newSchema,
        declaration: { filePath: 'Hero.def', line: findDefDeclarationLine(readFileSync(oldDefPath, 'utf8'), 'onShow') },
        oldSchemaJson: JSON.parse(readFileSync(oldSchema, 'utf8')),
        newSchemaJson: JSON.parse(readFileSync(newSchema, 'utf8')),
        reportJson
      });
      expect(report).toContain('旧签名: onShow(UINT8, UINT16)');
      expect(report).toContain('新签名: onShow(UINT16, UINT8)');
      expect(report).toContain('当前声明位置: Hero.def:3');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('同图自比:wire_compatible=true 且无该方法变更(对照臂)', () => {
    const root = mkdtempSync(join(tmpdir(), 'kode-proto-baseline-same-'));
    try {
      const project = join(root, 'same');
      mkdirSync(join(project, 'scripts', 'entity_defs'), { recursive: true });
      writeFileSync(join(project, 'scripts', 'entities.xml'), ['<root>', '\t<Hero></Hero>', '</root>', ''].join('\n'));
      writeFileSync(join(project, 'scripts', 'entity_defs', 'Hero.def'), [
        '<root>',
        '    <ClientMethods>',
        '        <onShow>',
        '            <Arg>UINT8</Arg>',
        '        </onShow>',
        '    </ClientMethods>',
        '</root>',
        ''
      ].join('\n'));
      const schemaPath = join(root, 'same.json');
      execFileSync(CLI, ['schema', 'build', '--project', project, '--out', schemaPath]);
      const stdout = execFileSync(CLI, ['schema', 'diff-classified', '--old', schemaPath, '--new', schemaPath]).toString();
      const reportJson = JSON.parse(stdout) as Record<string, unknown>;
      expect(reportJson.wire_compatible).toBe(true);
      expect(reportJson.handshake_safe).toBe(true);
      expect(pickClassifiedMethodChange(reportJson, REF)).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
