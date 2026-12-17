import * as path from 'path';

/** Normalize Node/VS Code fsPath spellings for identity assertions. */
export function canonicalFsPath(filePath: string): string {
  const resolved = path.resolve(filePath);
  // VS Code may lowercase the drive letter when converting a file URI back to
  // fsPath. Windows drive letters are case-insensitive; preserve the rest of
  // the path so case-sensitive Windows directories still compare correctly.
  return process.platform === 'win32'
    ? resolved.replace(/^([a-z]):/i, (_match, drive: string) => `${drive.toUpperCase()}:`)
    : resolved;
}
