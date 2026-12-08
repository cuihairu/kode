// KODE-CFG-TYPEDDICT disk-write / wiring face tests. Verifies the staged
// `.pyi` export (config_gen_types.pyi) follows the same write discipline as
// exportPythonTypeStubs: stubExport gate, user-owned no-overwrite, drift-only
// rewrite (identical content -> zero write), and no TypedDict -> no file.

import { beforeEach, describe, expect, it } from 'vitest';
import {
  CONFIG_TYPEDICT_STUB_FILE_NAME,
  buildConfigTypedDictStubContent,
  configTypedDictStubFilePath,
  exportConfigTypedDictStubs
} from '../src/exportConfigTypedDictStubs';
import { CONFIG_DATA_SETTINGS_DEFAULT, type ConfigSourceInput } from '../src/configDataMutation';
import {
  configurationOverrides,
  messages,
  Uri,
  windowState,
  workspace as stubWorkspace,
  workspaceState
} from './helpers/vscodeStub';

const CONFIG_FILE = 'scripts/data/config/GameTables.py';
const GAME_TABLES = `# -*- coding: utf-8 -*-
GAME_GLOBAL = {
    'attackCooldown': 1.5,
    'attackRange': 3.5,
    'avatarDamage': 15,
}

GAME_ITEMS = {
    1: {'itemId': 1, 'name': 'herb', 'quality': 1, 'stackMax': 99, 'price': 5},
    2: {'itemId': 2, 'name': 'sword', 'quality': 3, 'stackMax': 1, 'price': 200},
}
`;

const sources = (): ConfigSourceInput[] => [{ file: CONFIG_FILE, text: GAME_TABLES }];

const folder = (fsPath: string) => ({ uri: Uri.file(fsPath), name: fsPath.replace(/^\//, ''), index: 0 });

interface DepsScript {
  existing?: string[];
  initial?: Record<string, string>;
  readFails?: boolean;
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
      readFile: (path: string): string => {
        if (script.readFails) {
          throw new Error('EACCES');
        }
        return script.initial?.[path] ?? '';
      },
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

describe('buildConfigTypedDictStubContent(纯逻辑)', () => {
  it('命中配置的 dict 字面量 → 产出可写 .pyi 文本', () => {
    const plan = buildConfigTypedDictStubContent(sources(), CONFIG_DATA_SETTINGS_DEFAULT);
    expect(plan.content).not.toBeNull();
    expect(plan.typedDicts.length).toBeGreaterThan(0);
    expect(plan.content).toContain('class Item(TypedDict)');
    expect(plan.content).toContain('GAME_ITEMS: dict[int, Item]');
  });

  it('无 sources → content=null(不落盘)', () => {
    const plan = buildConfigTypedDictStubContent([], CONFIG_DATA_SETTINGS_DEFAULT);
    expect(plan.content).toBeNull();
    expect(plan.typedDicts).toEqual([]);
  });

  it('开关关闭 → content=null', () => {
    const plan = buildConfigTypedDictStubContent(sources(), { ...CONFIG_DATA_SETTINGS_DEFAULT, enabled: false });
    expect(plan.content).toBeNull();
  });
});

describe('configTypedDictStubFilePath(产物形态)', () => {
  it('落在 stub 根下的单一合并模块 config_gen_types.pyi', () => {
    expect(CONFIG_TYPEDICT_STUB_FILE_NAME).toBe('config_gen_types.pyi');
    expect(configTypedDictStubFilePath('/ws/.kbengine/stubs')).toBe('/ws/.kbengine/stubs/config_gen_types.pyi');
  });
});

describe('exportConfigTypedDictStubs(装配层)', () => {
  beforeEach(() => {
    messages.info.length = 0;
    messages.warning.length = 0;
    messages.error.length = 0;
    windowState.reset();
    workspaceState.reset();
    configurationOverrides.clear();
    stubWorkspace.workspaceFolders = [];
  });

  it('开关关闭 → 不写任何文件;静默零提示', async () => {
    configurationOverrides.set('kbengine', { 'python.stubExport': false });
    stubWorkspace.workspaceFolders = [folder('/ws')];
    const { deps, writes } = makeDeps();

    await exportConfigTypedDictStubs(deps, { sources });

    expect(writes).toHaveLength(0);
    expect(messages.info[0]).toContain('kbengine.python.stubExport');
    await exportConfigTypedDictStubs(deps, { silent: true, sources });
    expect(messages.info).toHaveLength(1);
  });

  it('未打开工作区 → 不写', async () => {
    const { deps, writes } = makeDeps();
    await exportConfigTypedDictStubs(deps, { sources });
    expect(writes).toHaveLength(0);
  });

  it('无配置 TypedDict(sources 空) → 不写', async () => {
    stubWorkspace.workspaceFolders = [folder('/ws')];
    const { deps, writes, mkdirs } = makeDeps();
    await exportConfigTypedDictStubs(deps, { silent: true, sources: () => [] });
    expect(writes).toHaveLength(0);
    expect(mkdirs).toHaveLength(0);
  });

  it('默认目录首导出 → 写 config_gen_types.pyi,播报文件夹', async () => {
    stubWorkspace.workspaceFolders = [folder('/ws')];
    const { deps, writes, mkdirs } = makeDeps();

    const written = await exportConfigTypedDictStubs(deps, { sources });

    expect(written).toEqual(['ws']);
    expect(mkdirs).toEqual(['/ws/.kbengine/stubs']);
    expect(writes).toHaveLength(1);
    expect(writes[0].path).toBe('/ws/.kbengine/stubs/config_gen_types.pyi');
    expect(writes[0].content).toBe(buildConfigTypedDictStubContent(sources(), CONFIG_DATA_SETTINGS_DEFAULT).content);
    expect(messages.info[0]).toContain('ws');
    expect(messages.info[0]).toContain('config_gen_types.pyi');
  });

  it('内容一致 → 零写(自收敛,不触发 watch)', async () => {
    stubWorkspace.workspaceFolders = [folder('/ws')];
    const existing = '/ws/.kbengine/stubs/config_gen_types.pyi';
    const content = buildConfigTypedDictStubContent(sources(), CONFIG_DATA_SETTINGS_DEFAULT).content as string;
    const { deps, writes, mkdirs } = makeDeps({ existing: [existing], initial: { [existing]: content } });

    const written = await exportConfigTypedDictStubs(deps, { silent: true, sources });

    expect(written).toEqual([]);
    expect(writes).toHaveLength(0);
    expect(mkdirs).toHaveLength(0);
  });

  it('内容漂移 → 仅漂移时重写', async () => {
    stubWorkspace.workspaceFolders = [folder('/ws')];
    const existing = '/ws/.kbengine/stubs/config_gen_types.pyi';
    const { deps, writes } = makeDeps({ existing: [existing], initial: { [existing]: 'STALE' } });

    const written = await exportConfigTypedDictStubs(deps, { silent: true, sources });

    expect(written).toEqual(['ws']);
    expect(writes).toHaveLength(1);
    expect(writes[0].path).toBe(existing);
    expect(writes[0].content).toContain('class Item(TypedDict)');
  });

  it('readFile 抛错 → 按漂移处理,仍然重写', async () => {
    stubWorkspace.workspaceFolders = [folder('/ws')];
    const existing = '/ws/.kbengine/stubs/config_gen_types.pyi';
    const { deps, writes } = makeDeps({ existing: [existing], readFails: true });

    await exportConfigTypedDictStubs(deps, { silent: true, sources });

    expect(writes).toHaveLength(1);
  });
});
