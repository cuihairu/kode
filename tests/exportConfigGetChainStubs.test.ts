// CFG-GETCHAIN-003 disk-write / wiring face tests: materializes the declarative
// kbengine.configData.schemas into the generated config_gen.pyi under the
// resolved stub dir. Same discipline as exportConfigTypedDictStubs (shared
// kbengine.python.stubExport master gate, user-owned dir never overwrites an
// existing file, drift-only rewrite so the write cannot self-trigger a watcher),
// plus the lane-specific faces: no usable declaration -> no file, malformed
// entries skipped one by one, and a user-owned existing file kept untouched.

import { beforeEach, describe, expect, it } from 'vitest';
import {
  CONFIG_GETCHAIN_STUB_FILE_NAME,
  buildConfigGetChainStubContent,
  configGetChainStubFilePath,
  exportConfigGetChainStubs
} from '../src/exportConfigGetChainStubs';
import {
  configurationOverrides,
  messages,
  Uri,
  windowState,
  workspace as stubWorkspace,
  workspaceState
} from './helpers/vscodeStub';

const SCHEMA = {
  manager: { keys: { hp: 'int', name: 'str', skills: 'list[str]' }, source: 'configs/skills.xlsx' }
};

const folder = (fsPath: string) => ({ uri: Uri.file(fsPath), name: fsPath.replace(/^\//, ''), index: 0 });

interface DepsScript {
  existing?: string[];
  initial?: Record<string, string>;
  writeFails?: boolean;
}

const makeDeps = (script: DepsScript = {}): {
  deps: import('../src/pythonStubExport').StubExportDeps;
  writes: Array<{ path: string; content: string }>;
  mkdirs: string[];
} => {
  const writes: Array<{ path: string; content: string }> = [];
  const mkdirs: string[] = [];
  return {
    writes,
    mkdirs,
    deps: {
      exists: (candidate: string): boolean => (script.existing ?? []).includes(candidate),
      readFile: (path: string): string => script.initial?.[path] ?? '',
      writeFile: (path: string, content: string): void => {
        if (script.writeFails) {
          throw new Error('EROFS');
        }
        writes.push({ path, content });
      },
      mkdir: (dir: string): void => {
        if (script.writeFails) {
          throw new Error('EROFS');
        }
        mkdirs.push(dir);
      }
    }
  };
};

describe('buildConfigGetChainStubContent(纯逻辑)', () => {
  it('声明可用 → 出文本,头部带 source', () => {
    const plan = buildConfigGetChainStubContent(SCHEMA);
    expect(plan.content).not.toBeNull();
    expect(plan.content).toContain('class _KodeConfigTable_manager');
    expect(plan.content).toContain('def get(self, key: Literal["hp"]) -> int: ...');
    expect(plan.content).toContain('skills: list[str]');
    expect(plan.content).toContain('manager: _KodeConfigTable_manager');
    expect(plan.content).toContain('# source: configs/skills.xlsx');
    expect(plan.content).toContain('@dataclass');
    expect(plan.content).toContain('class _KodeConfigData_manager:');
  });

  it('空 / 全畸形声明 → 不产出任何文本', () => {
    expect(buildConfigGetChainStubContent(undefined).content).toBeNull();
    expect(buildConfigGetChainStubContent({}).content).toBeNull();
    expect(buildConfigGetChainStubContent(null).content).toBeNull();
  });

  it('畸形条目逐条跳过(不致命):坏管理器名 / 非对象 / keys 缺失 / 键非标识符 / 类型含引号', () => {
    const plan = buildConfigGetChainStubContent({
      manager: { keys: { hp: 'int' }, source: 'configs/skills.xlsx' },
      '1bad': { keys: { a: 'int' } },
      notAnObject: 'nope',
      emptyKeys: { keys: {} },
      'bad.key': { keys: { good: 'int' } },
      quotedType: { keys: { hp: 'in"t' } },
      good: { keys: { only: 'str' } }
    });
    expect(plan.declarations).toHaveLength(2);
    expect(plan.content).not.toBeNull();
    expect(plan.content).toContain('_KodeConfigTable_manager');
    expect(plan.content).toContain('_KodeConfigTable_good');
    expect(plan.content).not.toContain('_KodeConfigTable_bad');
    expect(plan.content).not.toContain('_KodeConfigTable_quoted');
  });

  it('类型文本先 trim 再校验安全:纯空白的类型被跳过(整条落空)', () => {
    const plan = buildConfigGetChainStubContent({
      whitespace: { keys: { only: '   ' } },
      ok: { keys: { hp: 'int' } }
    });
    expect(plan.declarations).toHaveLength(1);
    expect(plan.content).not.toBeNull();
    expect(plan.content).toContain('hp: int');
  });

  it('类型文本必须无换行/引号/反斜杠(stub 文本安全)', () => {
    const plan = buildConfigGetChainStubContent({ m: { keys: { a: 'int', b: 'list[str]' } } });
    expect(plan.content).toContain('a: int');
    expect(plan.content).toContain('b: list[str]');
  });
});

describe('configGetChainStubFilePath(产物形态)', () => {
  it('落在解析出的存根目录下', () => {
    expect(configGetChainStubFilePath('/ws/.kbengine/stubs')).toBe(
      `/ws/.kbengine/stubs/${CONFIG_GETCHAIN_STUB_FILE_NAME}`
    );
    expect(CONFIG_GETCHAIN_STUB_FILE_NAME).toBe('config_gen.pyi');
  });
});

describe('exportConfigGetChainStubs(装配层)', () => {
  beforeEach(() => {
    messages.info.length = 0;
    messages.warning.length = 0;
    messages.error.length = 0;
    windowState.reset();
    workspaceState.reset();
    configurationOverrides.clear();
    stubWorkspace.workspaceFolders = [];
  });

  it('开关关闭 → 不写任何文件;播报 stubExport 门', async () => {
    configurationOverrides.set('kbengine', { 'python.stubExport': false });
    stubWorkspace.workspaceFolders = [folder('/ws')];
    const { deps, writes } = makeDeps();

    await exportConfigGetChainStubs(deps, { schemas: SCHEMA });

    expect(writes).toHaveLength(0);
    expect(messages.info[0]).toContain('kbengine.python.stubExport');
    await exportConfigGetChainStubs(deps, { silent: true, schemas: SCHEMA });
    expect(messages.info).toHaveLength(1);
  });

  it('未打开工作区 → 不写', async () => {
    const { deps, writes } = makeDeps();
    await exportConfigGetChainStubs(deps, { silent: true, schemas: SCHEMA });
    expect(writes).toHaveLength(0);
  });

  it('无可用声明(空 / 全畸形)→ 不写,零提示', async () => {
    stubWorkspace.workspaceFolders = [folder('/ws')];
    const { deps, writes } = makeDeps();
    await exportConfigGetChainStubs(deps, { silent: true, schemas: {} });
    expect(writes).toHaveLength(0);
    expect(messages.info).toHaveLength(0);
  });

  it('默认目录首导出 → 写 config_gen.pyi,返回文件夹名', async () => {
    stubWorkspace.workspaceFolders = [folder('/ws')];
    const { deps, writes, mkdirs } = makeDeps();

    const written = await exportConfigGetChainStubs(deps, { schemas: SCHEMA });

    expect(written).toEqual(['ws']);
    expect(mkdirs).toEqual(['/ws/.kbengine/stubs']);
    expect(writes).toHaveLength(1);
    expect(writes[0].path).toBe('/ws/.kbengine/stubs/config_gen.pyi');
    expect(writes[0].content).toBe(buildConfigGetChainStubContent(SCHEMA).content);
    expect(messages.info[0]).toContain('ws');
    expect(messages.info[0]).toContain(CONFIG_GETCHAIN_STUB_FILE_NAME);
    expect(messages.info[0]).toContain('config.getXXX()');
  });

  it('内容一致 → 零写(自收敛,不触发 watch)', async () => {
    stubWorkspace.workspaceFolders = [folder('/ws')];
    const existing = '/ws/.kbengine/stubs/config_gen.pyi';
    const content = buildConfigGetChainStubContent(SCHEMA).content as string;
    const { deps, writes, mkdirs } = makeDeps({ existing: [existing], initial: { [existing]: content } });

    const written = await exportConfigGetChainStubs(deps, { silent: true, schemas: SCHEMA });

    expect(written).toEqual([]);
    expect(writes).toHaveLength(0);
    expect(mkdirs).toHaveLength(0);
  });

  it('内容漂移 → 仅漂移时重写', async () => {
    stubWorkspace.workspaceFolders = [folder('/ws')];
    const existing = '/ws/.kbengine/stubs/config_gen.pyi';
    const { deps, writes } = makeDeps({ existing: [existing], initial: { [existing]: 'STALE' } });

    const written = await exportConfigGetChainStubs(deps, { silent: true, schemas: SCHEMA });

    expect(written).toEqual(['ws']);
    expect(writes).toHaveLength(1);
    expect(writes[0].path).toBe(existing);
    expect(writes[0].content).toContain('class _KodeConfigTable_manager');
  });

  it('目录不可写 → 跳过该工作区,不抛不阻其余', async () => {
    stubWorkspace.workspaceFolders = [folder('/ws')];
    const { deps, writes } = makeDeps({ writeFails: true });

    const written = await exportConfigGetChainStubs(deps, { silent: true, schemas: SCHEMA });

    expect(written).toEqual([]);
    expect(writes).toHaveLength(0);
  });

  it('用户自有目录里已有同名文件 → 视作用户资产,不覆盖', async () => {
    configurationOverrides.set('kbengine', { 'python.stubDir': 'user-stubs' });
    stubWorkspace.workspaceFolders = [folder('/ws')];
    const existing = '/ws/user-stubs/config_gen.pyi';
    const { deps, writes } = makeDeps({ existing: [existing], initial: { [existing]: 'USER ASSET' } });

    const written = await exportConfigGetChainStubs(deps, { silent: true, schemas: SCHEMA });

    expect(written).toEqual([]);
    expect(writes).toHaveLength(0);
  });
});
