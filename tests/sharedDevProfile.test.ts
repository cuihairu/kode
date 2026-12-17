/**
 * IDE-CHANGE-005/006 shared dev profile: pure-core gate (parse / per-checkout
 * resolve / local engine override / non-sensitive share whitelist / merge) and
 * the command-orchestration face with stub deps. The acceptance cores live
 * here: two checkouts of one repo resolve the same declaration to their own
 * absolute roots with per-machine engine overrides, and the shareable output
 * never contains the credential-bearing hot-reload config.
 */
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import {
  SHARED_DEV_PROFILES_RELATIVE_PATH,
  applyLocalEngineOverride,
  mergeSharedDevProfileEntry,
  parseSharedDevProfiles,
  renderSharedDevProfilesJson,
  resolveSharedDevProfileAt,
  toShareableDeclaration,
  type SharedDevProfileDeclaration
} from '../src/backend/sharedDevProfile';
import {
  runImportSharedDevProfileCommand,
  runShareDevProfileCommand,
  type SharedDevProfileCommandDeps
} from '../src/sharedDevProfileCommands';
import type { ProjectProfile, ProjectProfileInput } from '../src/projectProfiles';

const DECLARATION: SharedDevProfileDeclaration = {
  displayName: 'dev',
  assetsRoot: '.',
  engineRoot: 'engine/kbe',
  interpreterPath: 'scripts/.venv/bin/python'
};
const DECLARATION_JSON = renderSharedDevProfilesJson([DECLARATION]);

describe('parseSharedDevProfiles(声明解析)', () => {
  it('白名单字段读入,其余字段忽略;缺必填按名如实跳过', () => {
    const content = JSON.stringify({
      version: 1,
      profiles: [
        { ...DECLARATION, hotReload: { channel: 'ssh', host: 'deploy.example' }, futureField: 1 },
        { assetsRoot: '.' },
        'not-an-object'
      ]
    });
    const parsed = parseSharedDevProfiles(content);
    expect(parsed.kind).toBe('ok');
    if (parsed.kind !== 'ok') {
      return;
    }
    expect(parsed.parsed.profiles).toHaveLength(1);
    // The credential-bearing hotReload key never enters the parsed face.
    expect(parsed.parsed.profiles[0]).not.toHaveProperty('hotReload');
    expect(parsed.parsed.skipped).toEqual([
      { displayName: '(unnamed)', reason: 'displayName missing or empty' },
      { displayName: '(unnamed)', reason: 'entry is not an object' }
    ]);
  });

  it('非 JSON / 缺 profiles 数组如实 unparsable', () => {
    expect(parseSharedDevProfiles('not json').kind).toBe('unparsable');
    expect(parseSharedDevProfiles('{"version":1}').kind).toBe('unparsable');
  });
});

describe('resolveSharedDevProfileAt + 本机引擎根覆盖(IDE-CHANGE-005 验收核)', () => {
  it('同一份声明,两个检出各自解析出自己的绝对根;本机设置覆盖声明引擎根', () => {
    const checkoutA = '/home/alice/game';
    const checkoutB = '/home/bob/work/game';
    const resolvedA = resolveSharedDevProfileAt(DECLARATION, checkoutA);
    const resolvedB = resolveSharedDevProfileAt(DECLARATION, checkoutB);
    expect(resolvedA.assetsRoot).toBe(path.resolve(checkoutA));
    expect(resolvedB.assetsRoot).toBe(path.resolve(checkoutB));
    expect(resolvedA.assetsRoot).not.toBe(resolvedB.assetsRoot);
    expect(resolvedA.engineRoot).toBe(path.resolve(checkoutA, 'engine/kbe'));
    expect(resolvedB.engineRoot).toBe(path.resolve(checkoutB, 'engine/kbe'));
    expect(resolvedA.interpreterPath).toBe(path.resolve(checkoutA, 'scripts/.venv/bin/python'));

    // Machine-local overrides differ per checkout; empty local falls back to
    // the declaration hint.
    expect(applyLocalEngineOverride(resolvedA.engineRoot, ' /opt/engine-a ')).toBe('/opt/engine-a');
    expect(applyLocalEngineOverride(resolvedB.engineRoot, '/opt/engine-b')).toBe('/opt/engine-b');
    expect(applyLocalEngineOverride(resolvedA.engineRoot, '   ')).toBe(resolvedA.engineRoot);
  });

  it('声明缺提示字段如实落到空/缺失', () => {
    const resolved = resolveSharedDevProfileAt(
      { displayName: 'bare', assetsRoot: 'assets', engineRoot: '', interpreterPath: '' },
      '/repo'
    );
    expect(resolved.assetsRoot).toBe(path.resolve('/repo/assets'));
    expect(resolved.engineRoot).toBe('');
    expect(resolved.interpreterPath).toBeNull();
  });
});

describe('toShareableDeclaration(IDE-CHANGE-006 凭据隔离核)', () => {
  it('只写白名单四字段;热更配置只以布尔进来,输出永不含它', () => {
    const outcome = toShareableDeclaration(
      {
        displayName: 'dev',
        assetsRoot: '/repo',
        engineRoot: '/repo/engine/kbe',
        interpreterPath: '/repo/scripts/.venv/bin/python',
        hasHotReloadConfig: true
      },
      '/repo'
    );
    expect(outcome.kind).toBe('ok');
    if (outcome.kind !== 'ok') {
      return;
    }
    expect(outcome.declaration).toEqual({
      displayName: 'dev',
      assetsRoot: '.',
      engineRoot: path.join('engine', 'kbe'),
      interpreterPath: path.join('scripts', '.venv', 'bin', 'python')
    });
    expect(JSON.stringify(outcome.declaration)).not.toContain('hotReload');
    expect(outcome.dropped.some(note => note.includes('hot-reload'))).toBe(true);
  });

  it('检出外字段剔除并注明;资产根在外如实拒共享', () => {
    const dropped = toShareableDeclaration(
      {
        displayName: 'dev',
        assetsRoot: '/repo',
        engineRoot: '/opt/other-engine',
        interpreterPath: '/home/x/py',
        hasHotReloadConfig: false
      },
      '/repo'
    );
    expect(dropped.kind).toBe('ok');
    if (dropped.kind !== 'ok') {
      return;
    }
    expect(dropped.declaration.engineRoot).toBe('');
    expect(dropped.declaration.interpreterPath).toBe('');
    expect(dropped.dropped).toHaveLength(2);

    const unshareable = toShareableDeclaration(
      {
        displayName: 'dev',
        assetsRoot: '/somewhere/else',
        engineRoot: '',
        interpreterPath: null,
        hasHotReloadConfig: false
      },
      '/repo'
    );
    expect(unshareable).toMatchObject({ kind: 'unshareable' });
  });
});

describe('mergeSharedDevProfileEntry(合并写)', () => {
  it('新文件直写;同名替换其余原样;既有文件损坏如实 unparsable', () => {
    const fresh = mergeSharedDevProfileEntry(null, DECLARATION);
    expect(fresh).toMatchObject({ kind: 'ok', replaced: false });

    const other: SharedDevProfileDeclaration = { displayName: 'perf', assetsRoot: 'assets', engineRoot: '', interpreterPath: '' };
    const merge = mergeSharedDevProfileEntry(DECLARATION_JSON, { ...DECLARATION, assetsRoot: 'game' });
    expect(merge.kind).toBe('ok');
    if (merge.kind !== 'ok') {
      return;
    }
    expect(merge.replaced).toBe(true);
    const reparsed = parseSharedDevProfiles(merge.json);
    expect(reparsed.kind).toBe('ok');
    if (reparsed.kind !== 'ok') {
      return;
    }
    expect(reparsed.parsed.profiles.map(profile => profile.displayName)).toEqual(['dev']);
    expect(reparsed.parsed.profiles[0].assetsRoot).toBe('game');

    expect(mergeSharedDevProfileEntry('broken{', DECLARATION).kind).toBe('unparsable');
  });
});

type DepsOverrides = Partial<SharedDevProfileCommandDeps>;

const makeDeps = (overrides: DepsOverrides = {}): SharedDevProfileCommandDeps & {
  created: ProjectProfileInput[];
  written: string[];
  messages: string[];
} => {
  const created: ProjectProfileInput[] = [];
  const written: string[] = [];
  const messages: string[] = [];
  const personal: ProjectProfile = {
    id: 'personal-1',
    displayName: 'dev',
    assetsRoot: '/repo',
    engineRoot: '/repo/engine/kbe',
    interpreterPath: '/repo/scripts/.venv/bin/python',
    interpreterSource: 'path',
    hotReload: { actionName: 'hotReload' } as never
  };
  const deps: SharedDevProfileCommandDeps = {
    checkoutRoot: () => '/repo',
    localEngineRootSetting: () => ' /opt/engine-local ',
    listPersonalProfiles: () => [personal],
    createProfile: async input => {
      created.push({ ...input });
      return { id: 'new-1', displayName: input.displayName, assetsRoot: input.assetsRoot, engineRoot: input.engineRoot, interpreterPath: null, interpreterSource: 'missing' };
    },
    readSharedFile: () => null,
    writeSharedFile: async content => {
      written.push(content);
    },
    showQuickPick: async (items: Array<{ label: string }>) => items[0],
    showInformationMessage: message => {
      messages.push(message);
      return message;
    },
    showWarningMessage: message => {
      messages.push(message);
      return message;
    },
    showErrorMessage: message => {
      messages.push(message);
      return message;
    },
    ...overrides
  };
  return Object.assign(deps, { created, written, messages });
};

describe('runImportSharedDevProfileCommand(编排面,stub deps)', () => {
  it('声明缺失/JSON 坏:各口如实,零创建', async () => {
    const missing = makeDeps({ readSharedFile: () => null });
    await runImportSharedDevProfileCommand(missing);
    expect(missing.created).toEqual([]);

    const broken = makeDeps({ readSharedFile: () => 'nope{' });
    await runImportSharedDevProfileCommand(broken);
    expect(broken.created).toEqual([]);
    expect(broken.messages.join('\n')).toContain('unreadable');
  });

  it('导入核:相对路径按本检出解析,本机引擎根覆盖声明提示', async () => {
    const deps = makeDeps({ readSharedFile: () => DECLARATION_JSON });
    await runImportSharedDevProfileCommand(deps);
    expect(deps.created).toHaveLength(1);
    const input = deps.created[0] as { assetsRoot: string; engineRoot: string; interpreterPath: string | null; displayName: string };
    expect(input.displayName).toBe('dev');
    expect(input.assetsRoot).toBe(path.resolve('/repo'));
    // Local setting (trimmed) wins over the declaration's engine/kbe hint.
    expect(input.engineRoot).toBe('/opt/engine-local');
    expect(input.interpreterPath).toBe(path.resolve('/repo', 'scripts', '.venv', 'bin', 'python'));
  });
});

describe('runShareDevProfileCommand(编排面,stub deps)', () => {
  it('共享核:写入的是白名单 JSON,不含热更段,消息带剔除注记', async () => {
    const deps = makeDeps({ readSharedFile: () => null });
    await runShareDevProfileCommand(deps);
    expect(deps.written).toHaveLength(1);
    const text = deps.written[0];
    expect(text).toContain('"displayName": "dev"');
    expect(text).toContain('"assetsRoot": "."');
    expect(text).not.toContain('hotReload');
    expect(text).not.toContain('actionName');
    expect(deps.messages.join(' ')).toContain('hot-reload channel config not copied');
  });

  it('无个人 Profile 如实不写', async () => {
    const deps = makeDeps({ listPersonalProfiles: () => [] });
    await runShareDevProfileCommand(deps);
    expect(deps.written).toEqual([]);
  });
});
