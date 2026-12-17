import * as path from 'path';
import { describe, expect, it } from 'vitest';
import {
  extractPytestFailureLocation,
  matchesDiscoveredTarget,
  parseRpcTestMapping,
  resolveMappedCasePath,
  resolveRpcRegressionTargets,
  rpcMappingCandidatesForFile,
  splitPytestNodeId
} from '../src/rpcTestMapping';

// IDE-CHANGE-004: the project-declared RPC -> regression-test mapping is the
// contract the command face executes against. Independent truth cases:
//   - parse: shape validation reports the offending entry, never guesses.
//   - resolve: entity-qualified key wins over the bare method name.
//   - node ids split exactly like the runner's pytest args (file + case).
//   - failure location extraction reads the first --tb=line frame.

const VALID_MAPPING = JSON.stringify({
  rpcs: {
    reqPos: ['tests/test_avatar.py::TestAvatar::test_reqPos'],
    'Avatar.onTick': ['tests/test_tick.py::test_on_tick', 'tests/test_tick.py']
  }
});

describe('parseRpcTestMapping(映射解析)', () => {
  it('合法映射:rpc 名 → 用例数组,节点拆出 file/case', () => {
    const parsed = parseRpcTestMapping(VALID_MAPPING);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    expect(parsed.rpcs.get('reqPos')).toEqual([{
      nodeId: 'tests/test_avatar.py::TestAvatar::test_reqPos',
      file: 'tests/test_avatar.py',
      caseName: 'TestAvatar::test_reqPos'
    }]);
    expect(parsed.rpcs.get('Avatar.onTick')).toHaveLength(2);
  });

  it('坏 JSON/缺 rpcs/条目非数组/坏节点 id:如实报错不猜', () => {
    expect(parseRpcTestMapping('not json').ok).toBe(false);
    expect(parseRpcTestMapping('{}').ok).toBe(false);
    expect(parseRpcTestMapping('{"rpcs": {"a": "tests/x.py"}}').ok).toBe(false);
    expect(parseRpcTestMapping('{"rpcs": {"a": ["x.txt"]}}').ok).toBe(false);
    const bad = parseRpcTestMapping('{"rpcs": {"reqPos": ["tests/test_x.py::"]}}');
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.error).toContain('reqPos');
    }
  });

  it('空 rpcs 是合法映射(没有条目≠文件缺失)', () => {
    const parsed = parseRpcTestMapping('{"rpcs": {}}');
    expect(parsed.ok).toBe(true);
  });
});

describe('resolveRpcRegressionTargets(入口解析)', () => {
  const parsed = parseRpcTestMapping(VALID_MAPPING);
  if (!parsed.ok) {
    throw new Error('fixture must parse');
  }

  it('实体限定键优先于裸方法名', () => {
    // Both keys exist for 'onTick'-style collisions: qualified wins.
    const mapping = parseRpcTestMapping(JSON.stringify({
      rpcs: {
        onTick: ['tests/test_bare.py::test_on_tick'],
        'Avatar.onTick': ['tests/test_avatar.py::test_on_tick']
      }
    }));
    expect(mapping.ok).toBe(true);
    if (!mapping.ok) {
      return;
    }
    const targets = resolveRpcRegressionTargets(mapping.rpcs, 'onTick', 'Avatar');
    expect(targets!.map(target => target.file)).toEqual(['tests/test_avatar.py']);
  });

  it('无实体限定键时回落裸方法名;都没声明 → null', () => {
    expect(resolveRpcRegressionTargets(parsed.rpcs, 'reqPos', 'Monster')![0].file)
      .toBe('tests/test_avatar.py');
    expect(resolveRpcRegressionTargets(parsed.rpcs, 'missing', 'Avatar')).toBeNull();
  });
});

describe('splitPytestNodeId(节点拆分)', () => {
  it('整文件条目无 case 段;file 必须以 .py 结尾', () => {
    expect(splitPytestNodeId('tests/test_all.py')).toEqual({
      nodeId: 'tests/test_all.py',
      file: 'tests/test_all.py'
    });
    expect(splitPytestNodeId('tests/test_x.py::a::b')).toEqual({
      nodeId: 'tests/test_x.py::a::b',
      file: 'tests/test_x.py',
      caseName: 'a::b'
    });
    expect(splitPytestNodeId('')).toBeNull();
    expect(splitPytestNodeId('tests/test_x.txt')).toBeNull();
    expect(splitPytestNodeId('tests/test_x.py::')).toBeNull();
  });
});

describe('matchesDiscoveredTarget(发现树匹配)', () => {
  it('用例条目:case 精确 + 文件后缀匹配(双平台斜杠归一)', () => {
    const mapped = { nodeId: 'tests/test_avatar.py::TestAvatar::test_x', file: 'tests/test_avatar.py', caseName: 'TestAvatar::test_x' };
    expect(matchesDiscoveredTarget({ file: '/ws/scripts/tests/test_avatar.py', caseName: 'TestAvatar::test_x' }, mapped)).toBe(true);
    expect(matchesDiscoveredTarget({ file: '/ws/scripts/tests/test_avatar.py', caseName: 'TestAvatar::test_y' }, mapped)).toBe(false);
    expect(matchesDiscoveredTarget({ file: '/ws/scripts/tests/other.py', caseName: 'TestAvatar::test_x' }, mapped)).toBe(false);
    // Whole-file mapped case only covers a whole-file discovered target.
    const wholeFile = { nodeId: 'tests/test_all.py', file: 'tests/test_all.py' };
    expect(matchesDiscoveredTarget({ file: '/ws/scripts/tests/test_all.py' }, wholeFile)).toBe(true);
    expect(matchesDiscoveredTarget({ file: '/ws/scripts/tests/test_all.py', caseName: 'test_a' }, wholeFile)).toBe(false);
  });
});

describe('extractPytestFailureLocation(失败定位)', () => {
  it('--tb=line 首个 file.py:line: 帧即跳转点', () => {
    const output = [
      'tests/test_avatar.py::TestAvatar::test_reqPos FAILED',
      '/ws/scripts/tests/test_avatar.py:42: AssertionError: assert 1 == 2',
      ''
    ].join('\n');
    expect(extractPytestFailureLocation(output)).toEqual({
      file: '/ws/scripts/tests/test_avatar.py',
      line: 42
    });
  });

  it('通过/无 traceback 输出 → null 不虚构', () => {
    expect(extractPytestFailureLocation('tests/test_x.py::test_ok PASSED\n')).toBeNull();
    expect(extractPytestFailureLocation('')).toBeNull();
  });
});

describe('rpcMappingCandidatesForFile(映射文件候选)', () => {
  it('按最后一个 /scripts/ 截断出资产根;无 scripts 段 → 空', () => {
    expect(rpcMappingCandidatesForFile('/ws/scripts/entity_defs/Avatar.def'))
      .toEqual(['/ws/scripts/rpc_tests.json']);
    expect(rpcMappingCandidatesForFile('/ws/mods/scripts/base/Avatar.py'))
      .toEqual(['/ws/mods/scripts/rpc_tests.json']);
    expect(rpcMappingCandidatesForFile('/ws/other/Avatar.py')).toEqual([]);
    // Nested roots: each /scripts/ segment yields its own candidate.
    expect(rpcMappingCandidatesForFile('/ws/mods/scripts/entity_defs/scripts/x.def'))
      .toEqual(['/ws/mods/scripts/rpc_tests.json', '/ws/mods/scripts/entity_defs/scripts/rpc_tests.json']);
  });

  it('resolveMappedCasePath:相对节点按运行 cwd 落绝对路径', () => {
    const cwd = path.resolve('/ws/scripts');
    expect(resolveMappedCasePath(cwd, 'tests/test_x.py'))
      .toBe(path.resolve(cwd, 'tests/test_x.py'));
    expect(resolveMappedCasePath('/ws/scripts', '/abs/test_x.py'))
      .toBe('/abs/test_x.py');
  });
});
