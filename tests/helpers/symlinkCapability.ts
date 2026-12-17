import { mkdtempSync, rmSync, symlinkSync, unlinkSync } from 'fs';
import * as os from 'os';
import * as path from 'path';

/** Whether this process can create real filesystem symlinks (Windows may require Developer Mode). */
export function supportsSymlinkCreation(): boolean {
  const root = mkdtempSync(path.join(os.tmpdir(), 'kode-symlink-probe-'));
  const target = path.join(root, 'target');
  const link = path.join(root, 'link');
  try {
    symlinkSync(target, link, 'file');
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EPERM' || code === 'EACCES' || code === 'ENOTSUP') return false;
    throw error;
  } finally {
    try { unlinkSync(link); } catch { /* link was not created */ }
    rmSync(root, { recursive: true, force: true });
  }
}
