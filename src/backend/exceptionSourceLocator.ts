/**
 * Link runtime exceptions to source locations (IDE-LIV-007): parse the parsable file + line out of
 * engine exception/log lines (two real shapes: Python traceback `File "...", line N` and log
 * `path/file.py:N`) and resolve the relative path to a file that really exists in the current
 * workspace -- when it cannot be resolved, say so plainly that it is not jumpable, keep the original
 * line as is, and never guess a nearby file or fabricate a landing position. When jumpable, the landing
 * position also only trusts the parse result; the line number follows the original line.
 */

import * as fs from 'fs';
import * as path from 'path';

export interface ExceptionSourceLocation {
  /** File name in the original line (kept as is, no case/separator rewriting) */
  file: string;
  /** 1-based line number in the original line */
  line: number;
  /** Parse source: traceback shape or log path shape */
  qualifier: 'traceback' | 'logpath';
}

/** Python traceback shape: File "scripts/base/Avatar.py", line 42, in onTimer */
const TRACEBACK_PATTERN = /File\s+"([^"]+)",\s*line\s+(\d+)/;
/** Log path shape: ... scripts/base/Avatar.py:42 ... */
const LOGPATH_PATTERN = /([A-Za-z0-9_\-./\\]+\.py):(\d+)/;

/** Parse a single exception line; returns null when there is no parsable file line (not a guess) */
export function parseExceptionSourceLocation(raw: string): ExceptionSourceLocation | null {
  const traceback = TRACEBACK_PATTERN.exec(raw);
  if (traceback) {
    return { file: traceback[1], line: Number.parseInt(traceback[2], 10), qualifier: 'traceback' };
  }
  const logpath = LOGPATH_PATTERN.exec(raw);
  if (logpath) {
    return { file: logpath[1], line: Number.parseInt(logpath[2], 10), qualifier: 'logpath' };
  }
  return null;
}

export interface ResolvedExceptionSource {
  /** Absolute path of a file that really exists in the workspace (exists-checked) */
  absolutePath: string;
  location: ExceptionSourceLocation;
}

/**
 * Resolve the parsed file to a real file in the workspace. Candidate sequence:
 * (1) the absolute path as is; (2) under each workspace root by the original relative path; (3) under each
 * root, the common script subdirectories (scripts/base|cell|client|interfaces) joined with the basename (the
 * shape where KBEngine log paths carry the assets prefix while the workspace opens a subdirectory inside assets directly).
 * No existing file found -> null; the caller keeps the original information.
 */
export function resolveExceptionSource(
  workspaceRoots: string[],
  location: ExceptionSourceLocation,
  exists: (candidate: string) => boolean = candidate => fs.existsSync(candidate)
): ResolvedExceptionSource | null {
  const normalized = location.file.replace(/\\/g, '/');
  const basename = path.posix.basename(normalized);
  const scriptDirs = ['scripts/base', 'scripts/cell', 'scripts/client', 'scripts/interfaces'];
  const candidates: string[] = [];
  if (path.isAbsolute(normalized)) {
    candidates.push(normalized);
  }
  for (const root of workspaceRoots) {
    candidates.push(path.join(root, normalized));
    for (const dir of scriptDirs) {
      candidates.push(path.join(root, dir, basename));
    }
  }
  for (const candidate of candidates) {
    if (exists(candidate)) {
      return { absolutePath: candidate, location };
    }
  }
  return null;
}

/** Retained copy when there is no source: the original line is carried out as is, with no rewriting at all */
export function formatUnresolvedException(raw: string, location: ExceptionSourceLocation | null): string {
  if (!location) {
    return `异常无可解析文件行,原始信息:${raw}`;
  }
  return `异常文件行 ${location.file}:${location.line} 在当前工作区未找到源码,原始信息:${raw}`;
}
