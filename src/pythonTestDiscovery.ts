/**
 * Discovers the project's declared Python tests (IDE-TSK-004): only the
 * selected profile's test range is scanned — a single root,
 * <assetsRoot>/scripts, recursively collecting test_*.py / *_test.py
 * (the pytest/unittest common naming convention); the workspace's other
 * *_assets roots and the engine repo (kbe/...) are dependency libraries and
 * structurally stay out of the list: discovery starts only from the profile's
 * scripts root and accepts no other entry point. A case = a statically
 * visible def test_* / class Test* in the file plus its def test_* methods,
 * with line and column numbers (used by the TSK-005 test panel to jump to
 * source); parsing is a line-level heuristic (indentation delimits the class
 * body); dynamically generated cases are outside the static discovery face
 * and are honestly not counted.
 */

import * as fs from 'fs';
import { pathApiFor } from './backend/workspacePath';
import type { ProjectProfile } from './projectProfiles';

/** One test case (statically visible in the file) */
export interface PythonTestCase {
  name: string;
  /** A top-level function or an in-class method */
  kind: 'function' | 'method';
  /** The owning class name when kind=method */
  className?: string;
  /** The 1-based source line number */
  line: number;
  /** The 0-based column (the def keyword's start column; for jumping to source) */
  column: number;
}

/** One test file (the path relative to the scripts root + its cases) */
export interface PythonTestFile {
  /** The posix-style relative path (for display) */
  relativePath: string;
  cases: PythonTestCase[];
}

export interface PythonTestDiscoveryResult {
  /** The root actually scanned (= the profile's scripts root) */
  scriptsRoot: string;
  /** Sorted by relative path */
  files: PythonTestFile[];
}

export interface PythonTestDiscoveryDeps {
  exists(candidate: string): boolean;
  readDir(dir: string): Array<{ name: string; isDirectory: boolean; isFile: boolean }>;
  readFile(file: string): string;
}

/** File names follow the pytest/unittest common convention: a test_ prefix or a _test.py suffix */
export function isPythonTestFile(fileName: string): boolean {
  return fileName.endsWith('.py') && (fileName.startsWith('test_') || fileName.endsWith('_test.py'));
}

/**
 * Line-level static parsing: a top-level def test_* is collected as a
 * function; def test_* inside a (top-level) class Test* body is collected as
 * a method; nested def test_* one level deeper inside a method body (indent
 * greater than the class's first method) and non-test_ functions outside
 * classes are not collected; the first top-level def ends the current class
 * context.
 */
export function parsePythonTestCases(source: string): PythonTestCase[] {
  const cases: PythonTestCase[] = [];
  let currentClass: string | undefined;
  let classMethodIndent: number | undefined;
  const lines = source.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const classMatch = /^class\s+(Test\w*)\s*[(:]/.exec(line);
    if (classMatch) {
      currentClass = classMatch[1];
      classMethodIndent = undefined;
      continue;
    }
    // R2-F20: any top-level class (including plain non-Test classes) resets the class context — after a Test
    // class, a plain class's test_* methods no longer belong to the previous Test class. Only a top-level class
    // resets (an indented nested class / a string literal / a class inside comments do not start with ^class,
    // so no trigger); the static line-level heuristic cannot tell apart "class X:" inside a
    // column-0 multi-line string — that is a boundary, honestly unhandled (see the module comment).
    if (/^class\s+/.test(line)) {
      currentClass = undefined;
      classMethodIndent = undefined;
      continue;
    }
    const defMatch = /^(\s*)def\s+(test_\w+)\s*\(/.exec(line);
    if (!defMatch) {
      continue;
    }
    const indent = defMatch[1].length;
    if (indent === 0) {
      currentClass = undefined;
      classMethodIndent = undefined;
      cases.push({ name: defMatch[2], kind: 'function', line: index + 1, column: line.indexOf('def') });
      continue;
    }
    if (currentClass && (classMethodIndent === undefined || indent === classMethodIndent)) {
      if (classMethodIndent === undefined) {
        classMethodIndent = indent;
      }
      cases.push({
        name: defMatch[2],
        kind: 'method',
        className: currentClass,
        line: index + 1,
        column: line.indexOf('def')
      });
    }
    // indent > classMethodIndent: a function nested inside a method body is not a case
  }
  return cases;
}

/** Discovery starts only from the profile's scripts root (dependency libraries structurally stay out of the list) */
export function discoverProjectPythonTests(
  profile: Pick<ProjectProfile, 'assetsRoot'>,
  deps: PythonTestDiscoveryDeps = fileSystemTestDiscoveryDeps
): PythonTestDiscoveryResult {
  // WIN-3: join in the assetsRoot style — a POSIX root joins posix, otherwise win32 produces \ws\...
  // which mismatches the injected fixture's / keys (exists fails immediately; the whole chain returns empty).
  const P = pathApiFor(profile.assetsRoot);
  const scriptsRoot = P.join(profile.assetsRoot, 'scripts');
  const files: PythonTestFile[] = [];
  if (!deps.exists(scriptsRoot)) {
    return { scriptsRoot, files };
  }
  const walk = (dir: string, prefix: string): void => {
    for (const entry of deps.readDir(dir)) {
      if (entry.isDirectory) {
        if (entry.name.startsWith('.') || entry.name === '__pycache__') {
          continue;
        }
        walk(P.join(dir, entry.name), prefix ? `${prefix}/${entry.name}` : entry.name);
      } else if (entry.isFile && isPythonTestFile(entry.name)) {
        files.push({
          relativePath: prefix ? `${prefix}/${entry.name}` : entry.name,
          cases: parsePythonTestCases(deps.readFile(P.join(dir, entry.name)))
        });
      }
    }
  };
  walk(scriptsRoot, '');
  files.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  return { scriptsRoot, files };
}

/** The assembly layer's default injection: the real fs's three faces (exists/list dir/read file) */
export const fileSystemTestDiscoveryDeps: PythonTestDiscoveryDeps = {
  exists: candidate => fs.existsSync(candidate),
  readDir: dir => {
    try {
      return fs
        .readdirSync(dir, { withFileTypes: true })
        .map(entry => ({ name: entry.name, isDirectory: entry.isDirectory(), isFile: entry.isFile() }));
    } catch {
      return [];
    }
  },
  readFile: file => {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch {
      return '';
    }
  }
};

/** A QuickPick row of the list command (label = relative path, description = case count) */
export interface PythonTestPickItem {
  label: string;
  description: string;
  detail: string;
  absolutePath: string;
}

export interface PythonTestListDeps {
  /** The discovery face (the real fs by default) */
  discovery?: PythonTestDiscoveryDeps;
  pick(items: PythonTestPickItem[]): Promise<PythonTestPickItem | undefined>;
  /** Opens a test file (absolute path) */
  open(absolutePath: string): void;
  notify(message: string): void;
}

/**
 * The list command body: discover -> an empty result gives one honest notice
 * (with the scripts root and the naming convention; never pops an empty
 * list); with results, a QuickPick lists files (case count + case names);
 * picking one opens the matching source file, Esc opens nothing.
 */
export function showPythonTestList(
  profile: Pick<ProjectProfile, 'assetsRoot'>,
  deps: PythonTestListDeps
): void {
  const result = discoverProjectPythonTests(profile, deps.discovery ?? fileSystemTestDiscoveryDeps);
  if (result.files.length === 0) {
    deps.notify(
      `未发现 Python 测试(test_*.py / *_test.py):所选 profile 的 scripts 根 ${result.scriptsRoot} 下没有匹配文件`
    );
    return;
  }
  const items: PythonTestPickItem[] = result.files.map(file => ({
    label: file.relativePath,
    description: `${file.cases.length} 个用例`,
    detail: file.cases.length > 0 ? file.cases.map(item => item.name).join(', ') : '(静态未见 test_* 定义)',
    absolutePath: pathApiFor(result.scriptsRoot).join(result.scriptsRoot, file.relativePath)
  }));
  void deps.pick(items).then(picked => {
    if (picked) {
      deps.open(picked.absolutePath);
    }
  });
}
