import { describe, expect, it } from 'vitest';
import {
  ConfigSourceDiscovery, ConfigSourceWatchScope, shouldDiscoverConfigSources, type ConfigSourceFile
} from '../src/backend/configSourceDiscovery';

const file = (name: string): ConfigSourceFile => ({
  key: `D:/project/scripts/config/${name}.py`,
  absolutePath: `D:/project/scripts/config/${name}.py`,
  file: `scripts/config/${name}.py`
});

describe('config source snapshot discovery', () => {
  it('keeps discovery active when either diagnostics or TypedDict export is enabled', () => {
    expect(shouldDiscoverConfigSources(false, true)).toBe(true);
    expect(shouldDiscoverConfigSources(true, false)).toBe(true);
    expect(shouldDiscoverConfigSources(false, false)).toBe(false);
  });

  it('disposes old file watchers when replacing roots and on shutdown', () => {
    const scope = new ConfigSourceWatchScope<{ dispose(): void }>();
    const disposed = [0, 0, 0];
    scope.replace(() => [{ dispose: () => { disposed[0] += 1; } }, { dispose: () => { disposed[1] += 1; } }]);
    scope.replace(() => [{ dispose: () => { disposed[2] += 1; } }]);
    expect(disposed).toEqual([1, 1, 0]);
    scope.dispose();
    scope.dispose();
    expect(disposed).toEqual([1, 1, 1]);
  });

  it('reads each discovered source once and publishes the same snapshot to consumers', async () => {
    const discovery = new ConfigSourceDiscovery();
    const calls = new Map<string, number>();
    const read = async (source: ConfigSourceFile) => {
      calls.set(source.file, (calls.get(source.file) ?? 0) + 1);
      return { file: source.file, text: `VALUE = '${source.file}'` };
    };
    const snapshot = await discovery.discover('D:/project', [file('Alpha'), file('Beta')], read);
    expect(snapshot?.sources).toHaveLength(2);
    expect([...calls.values()]).toEqual([1, 1]);

    const diagnosticsInput = discovery.snapshot().sources;
    const typedDictInput = discovery.snapshot().sources;
    expect(diagnosticsInput).toEqual(typedDictInput);
    expect([...calls.values()]).toEqual([1, 1]);
  });

  it('updates only changed files, removes deleted files, and preserves unreadable last-good sources', async () => {
    const discovery = new ConfigSourceDiscovery();
    await discovery.discover('D:/project', [file('Alpha'), file('Beta')], async source => ({ file: source.file, text: 'VALUE = 1' }));
    const update = await discovery.update([
      { file: file('Alpha'), deleted: false },
      { file: file('Beta'), deleted: true }
    ], async source => source.file.endsWith('Alpha.py') ? null : ({ file: source.file, text: 'VALUE = 2' }));
    expect(update?.updated).toEqual([]);
    expect(update?.removed).toEqual(['scripts/config/Beta.py']);
    expect(update?.snapshot.sources).toEqual([{ file: 'scripts/config/Alpha.py', text: 'VALUE = 1' }]);
    expect([...update!.snapshot.files.keys()]).toEqual([file('Alpha').key]);
  });

  it('does not publish a cancelled full scan', async () => {
    const discovery = new ConfigSourceDiscovery();
    let cancelled = false;
    const snapshot = await discovery.discover('D:/project', [file('Alpha')], async source => {
      cancelled = true;
      return { file: source.file, text: 'VALUE = 1' };
    }, () => cancelled);
    expect(snapshot).toBeNull();
    expect(discovery.snapshot().sources).toEqual([]);
  });
});
