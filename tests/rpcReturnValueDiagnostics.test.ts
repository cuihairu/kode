import { describe, expect, it } from 'vitest';

import {
  RPC_RETURN_VALUE_DIAGNOSTIC_CODE,
  computeRpcReturnValueFindings
} from '../src/backend/rpcReturnValueDiagnostics';
import type { EntityMapping } from '../src/entityMapping';

// KBE-PY-032 acceptance (KBE-PY-032/032b diagnostic face): a .def exposed
// method implementation with a value return reports a Warning — KBE remote
// RPC is one-way; the engine calls the script method and then drops the
// return value (baseapp/entity.cpp:990/997, cellapp/entity.cpp:1034/1041,
// client_lib/entity.cpp:233/240 take no result); a provable entity return
// reports an Error (the discarded entity is never destroyed — C++ memory
// leak; a modified fork may collect it, still warned).
// Unknown is never reported: non-exposed blocks / undeclared methods /
// nested defs / bare return / return None / unprovable entity shapes.

/** Minimal EntityMapping stub: only the methods table + pythonFiles (entity-script face) used here */
const mappingWithMethods = (
  methods: Record<string, Array<{ section: string; exposed?: boolean; defFile?: string; line?: number }>>
): EntityMapping => ({
  name: 'Avatar',
  defFile: 'Avatar.def',
  pythonFile: 'scripts/base/Avatar.py',
  pythonFiles: ['scripts/base/Avatar.py'],
  properties: {},
  methods: Object.fromEntries(
    Object.entries(methods).map(([name, defs]) => [
      name,
      defs.map(def => ({
        defFile: def.defFile ?? 'Avatar.def',
        line: def.line ?? 10,
        section: def.section as never,
        exposed: def.exposed ?? true,
        identity: {
          ownerKind: 'method' as never,
          ownerName: 'Avatar',
          sourceKind: 'def' as never,
          sourceChain: [],
          symbolName: name
        }
      }))
    ])
  )
}) as unknown as EntityMapping;

/** Assemble an Avatar.py implementation script: each method body is given as body lines */
const avatarScript = (methods: Record<string, string[]>): string => {
  const lines = ['class Avatar:'];
  for (const [name, body] of Object.entries(methods)) {
    lines.push(`    def ${name}(self, arg):`, ...body.map(line => `        ${line}`));
  }
  return lines.join('\n');
};

const findIn = (
  source: string,
  methods: Record<string, Array<{ section: string; exposed?: boolean }>>,
  entityNames?: ReadonlySet<string>
) => computeRpcReturnValueFindings(source, mappingWithMethods(methods), entityNames);

describe('KBE-PY-032 RPC 方法返回值(Warning 臂)', () => {
  it('exposed 方法带返回值报 Warning;裸 return/return None 不报', () => {
    const source = avatarScript({
      reqHp: ['return 42'],
      ok1: ['return None'],
      ok2: ['return']
    });
    const findings = findIn(source, { reqHp: [{ section: 'BaseMethods' }], ok1: [{ section: 'BaseMethods' }], ok2: [{ section: 'BaseMethods' }] });
    expect(findings).toHaveLength(1);
    expect(findings[0].severity).toBe('Warning');
    expect(findings[0].methodName).toBe('reqHp');
    expect(findings[0].message).toContain('discarded');
    expect(findings[0].message).toContain('reqHp');
  });

  it('Warning 消息指向引擎锚点并给回程 RPC 处方', () => {
    const source = avatarScript({ reqHp: ['return 42'] });
    const findings = findIn(source, { reqHp: [{ section: 'BaseMethods' }] });
    expect(findings[0].message).toContain('baseapp/entity.cpp:990');
    expect(findings[0].message).toContain('cellapp/entity.cpp:1034');
    expect(findings[0].message).toContain('follow-up RPC');
    expect(findings[0].message).toContain('(Avatar.def:11)');
  });

  it('非 exposed 块(仅普通块)不报:本地调用可消费返回值', () => {
    const source = avatarScript({ reqHp: ['return 42'] });
    const findings = findIn(source, { reqHp: [{ section: 'BaseMethods', exposed: false }] });
    expect(findings).toEqual([]);
  });

  it('未在 .def 声明的方法不报:不是远程 RPC 入口', () => {
    const source = avatarScript({ localHelper: ['return 42'] });
    const findings = findIn(source, {});
    expect(findings).toEqual([]);
  });

  it('嵌套 def 的 return 归嵌套自己(不冒充外层方法)', () => {
    const source = [
      'class Avatar:',
      '    def reqHp(self, arg):',
      '        def localCb():',
      '            return 1',
      '        return None'
    ].join('\n');
    const findings = findIn(source, { reqHp: [{ section: 'BaseMethods' }] });
    expect(findings).toEqual([]);
  });

  it('CellMethods/ClientMethods 同样接管', () => {
    const source = avatarScript({ onHit: ['return 1'], sync: ['return "x"'] });
    const findings = findIn(source, {
      onHit: [{ section: 'CellMethods' }],
      sync: [{ section: 'ClientMethods' }]
    });
    expect(findings).toHaveLength(2);
  });

  it('注释/字符串内同形 return 不报(词法掩码)', () => {
    const source = avatarScript({
      reqHp: ['# return 1', 'x = "return 2"', 'return None']
    });
    const findings = findIn(source, { reqHp: [{ section: 'BaseMethods' }] });
    expect(findings).toEqual([]);
  });

  it('无 mapping(声明面未就绪)整面不报', () => {
    const source = avatarScript({ reqHp: ['return 42'] });
    expect(computeRpcReturnValueFindings(source, undefined)).toEqual([]);
  });

  it('return 语句坐标落在关键字上(诊断范围=关键字词长)', () => {
    const source = avatarScript({ reqHp: ['    return 42'] });
    const findings = findIn(source, { reqHp: [{ section: 'BaseMethods' }] });
    expect(findings).toHaveLength(1);
    const line = source.split('\n')[findings[0].line];
    expect(line.slice(findings[0].character, findings[0].character + findings[0].length)).toBe('return');
    expect(findings[0].length).toBe('return'.length);
    expect(RPC_RETURN_VALUE_DIAGNOSTIC_CODE).toBe('kbengine.rpcReturnValue');
  });
});

describe('KBE-PY-032b RPC 返回实体(错误臂)', () => {
  it('createEntity* 结果直接 return 报 Error', () => {
    const source = avatarScript({
      spawn: ['return KBEngine.createEntity("Swim", self.spaceID, (0, 0, 0), (0, 0, 0), {})']
    });
    const findings = findIn(source, { spawn: [{ section: 'BaseMethods' }] });
    expect(findings).toHaveLength(1);
    expect(findings[0].severity).toBe('Error');
    expect(findings[0].message).toContain('memory leak');
    expect(findings[0].message).toContain('KBEngine.entities.get(id)');
    expect(findings[0].message).toContain('entity_garbages');
  });

  it('本地变量存 createEntity 结果后 return 变量同样报 Error(赋值链传播)', () => {
    const source = avatarScript({
      spawn: [
        'e = KBEngine.createEntity("Swim", self.spaceID, (0, 0, 0), (0, 0, 0), {})',
        'return e'
      ]
    });
    const findings = findIn(source, { spawn: [{ section: 'BaseMethods' }] });
    expect(findings).toHaveLength(1);
    expect(findings[0].severity).toBe('Error');
  });

  it('self 属性存实体后 return self.attr 报 Error(class 体写点传播)', () => {
    const source = [
      'class Avatar:',
      '    def spawn(self, arg):',
      '        self.pet = KBEngine.createEntity("Swim", self.spaceID, (0, 0, 0), (0, 0, 0), {})',
      '    def fetch(self, arg):',
      '        return self.pet'
    ].join('\n');
    const findings = findIn(source, {
      spawn: [{ section: 'BaseMethods' }],
      fetch: [{ section: 'BaseMethods' }]
    });
    expect(findings).toHaveLength(1);
    expect(findings[0].methodName).toBe('fetch');
    expect(findings[0].severity).toBe('Error');
  });

  it('实体脚本类实例化返回报 Error(实体定义名簿)', () => {
    const source = avatarScript({ spawn: ['return Swim(1)'] });
    const findings = findIn(source, { spawn: [{ section: 'BaseMethods' }] }, new Set(['Swim']));
    expect(findings).toHaveLength(1);
    expect(findings[0].severity).toBe('Error');
  });

  it('KBEngine.entities 查询返回报 Error', () => {
    const source = avatarScript({ lookup: ['return KBEngine.entities.get(arg)'] });
    const findings = findIn(source, { lookup: [{ section: 'BaseMethods' }] });
    expect(findings).toHaveLength(1);
    expect(findings[0].severity).toBe('Error');
  });

  it('or 表达式任一臂可证实体 → Error', () => {
    const source = avatarScript({
      pick: ['return self.pet or KBEngine.entities.get(arg)']
    });
    const findings = findIn(source, { pick: [{ section: 'BaseMethods' }] });
    expect(findings).toHaveLength(1);
    expect(findings[0].severity).toBe('Error');
  });

  it('返回元组含可证实体元素 → Error(打包里带实体同样泄漏)', () => {
    const source = avatarScript({
      pack: ['return (1, KBEngine.createEntity("Swim", self.spaceID, (0, 0, 0), (0, 0, 0), {}))']
    });
    const findings = findIn(source, { pack: [{ section: 'BaseMethods' }] });
    expect(findings).toHaveLength(1);
    expect(findings[0].severity).toBe('Error');
  });

  it('实体面不可证形态不冒充 Error(未知不报 Error,回落 Warning)', () => {
    const source = avatarScript({
      m1: ['return target'],
      m2: ['return self.other'],
      m3: ['return make_thing()']
    });
    const findings = findIn(source, {
      m1: [{ section: 'BaseMethods' }],
      m2: [{ section: 'BaseMethods' }],
      m3: [{ section: 'BaseMethods' }]
    });
    expect(findings).toHaveLength(3);
    for (const finding of findings) {
      expect(finding.severity).toBe('Warning');
    }
  });

  it('裸实体类名(非实例化)不报 Error:class 对象不是实体', () => {
    const source = avatarScript({ spawn: ['return Swim'] });
    const findings = findIn(source, { spawn: [{ section: 'BaseMethods' }] });
    expect(findings).toHaveLength(1);
    expect(findings[0].severity).toBe('Warning');
  });
});

describe('KBE-PY-032 消息双态与 code 契约', () => {
  it('两条消息模板键都在 l10n 双语包里(取词面无缺键)', async () => {
    const enBundle = (await import('../l10n/bundle.l10n.json')).default as Record<string, string>;
    const zhBundle = (await import('../l10n/bundle.l10n.zh-cn.json')).default as Record<string, string>;
    for (const key of Object.keys(enBundle)) {
      if (key.startsWith('RPC method {method} returns')) {
        expect(zhBundle[key], `zh 包缺键: ${key.slice(0, 40)}…`).toBeTruthy();
      }
    }
    const keys = Object.keys(enBundle).filter(key => key.startsWith('RPC method {method} returns'));
    expect(keys).toHaveLength(2);
  });

  it('诊断 code 常量稳定(B-7 锁)', () => {
    expect(RPC_RETURN_VALUE_DIAGNOSTIC_CODE).toBe('kbengine.rpcReturnValue');
  });
});
