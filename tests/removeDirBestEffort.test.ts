// Deterministic face for the workspace-tmpdir teardown helper introduced for
// the CI ENOTEMPTY flake (run 47005476519): the retry ladder is pinned via an
// injected rm without racing a real child process.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { removeDirBestEffort } from './extensionTestShared';

const errnoException = (code: string): NodeJS.ErrnoException =>
  Object.assign(new Error(`${code} synthetic`), { code });

describe('removeDirBestEffort(工作区临时目录收尾)', () => {
  it('瞬态 ENOTEMPTY 窗口内重试直到 rm 成功', async () => {
    let calls = 0;
    const rm = ((): void => {
      calls += 1;
      if (calls < 3) { throw errnoException('ENOTEMPTY'); }
    }) as unknown as typeof fs.rmSync;
    await removeDirBestEffort('/tmp/kode-synthetic', 2000, rm);
    expect(calls).toBe(3);
  });

  it('瞬态码持续越出宽限窗:静默放弃,不向上抛', async () => {
    let calls = 0;
    const rm = ((): void => {
      calls += 1;
      throw errnoException('EBUSY');
    }) as unknown as typeof fs.rmSync;
    const startedAt = Date.now();
    await removeDirBestEffort('/tmp/kode-synthetic', 250, rm);
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(250);
  });

  it('非瞬态码不重试:一次即返回(清理是尽力而为,不当崩溃遮罩)', async () => {
    let calls = 0;
    const rm = ((): void => {
      calls += 1;
      throw errnoException('EACCES');
    }) as unknown as typeof fs.rmSync;
    await removeDirBestEffort('/tmp/kode-synthetic', 2000, rm);
    expect(calls).toBe(1);
  });

  it('真 fs 腿:递归删除真实临时目录(含嵌套)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-rm-best-'));
    fs.mkdirSync(path.join(dir, 'nested', 'deeper'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'nested', 'deeper', 'f.txt'), 'x', 'utf-8');
    await removeDirBestEffort(dir);
    expect(fs.existsSync(dir)).toBe(false);
  });
});
