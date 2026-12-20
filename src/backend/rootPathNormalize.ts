import * as path from 'path';

/**
 * Identity-key root normalization, platform-independent for Windows drive paths.
 *
 * Keys must be stable across equivalent spellings (`D:/x`, `D:\x`, trailing
 * `.`, trailing separators). `path.resolve` only gives that on win32; on POSIX
 * it resolves drive paths against the current working directory and keeps
 * backslashes literal, so `D:/project` and `D:\project\.` would diverge under
 * Linux CI. Drive-letter roots are therefore normalized lexically there;
 * everything else keeps the native `path.resolve` behavior.
 */
export function normalizeRootPath(root: string): string {
  const trimmed = root.trim();
  if (!trimmed) { return ''; }
  const isWinDrive = /^[A-Za-z]:[\\/]/.test(trimmed);
  const resolved = process.platform === 'win32' || !isWinDrive
    ? path.resolve(trimmed)
    : lexicalResolveDrivePath(trimmed);
  const stripped = resolved.replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? stripped.toLowerCase() : stripped;
}

/** Lexical resolution of `D:/a\./b/../c` → `D:/a/c` without touching cwd. */
function lexicalResolveDrivePath(root: string): string {
  const unified = root.replace(/\\/g, '/');
  const drive = unified.slice(0, 3); // `D:/`
  const parts: string[] = [];
  for (const segment of unified.slice(3).split('/')) {
    if (!segment || segment === '.') { continue; }
    if (segment === '..') { parts.pop(); continue; }
    parts.push(segment);
  }
  return `${drive}${parts.join('/')}`;
}
