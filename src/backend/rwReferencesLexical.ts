/**
 * Whole-workspace lexical occurrence scan for the Find References (Read/Write)
 * command (REF-RW-002). The language-provider face (executeReferenceProvider)
 * can miss occurrences (offline index, partial analysis); this scan walks the
 * workspace source tree directly and matches the symbol with word boundaries,
 * so every textual occurrence is found. Sites found only here are marked
 * approximate: the classification is lexical (assignment shape), never
 * silently merged as language-provider truth.
 */
import { buildRwStatementSpans, classifyRwPythonSite, rwStatementSpanAt, type RwSite } from './rwReferencesCore';
import { maskPythonNonCode } from './pythonLexicalMask';

export interface RwLexicalDirEntry {
  name: string;
  isDir: boolean;
}

export interface RwLexicalDeps {
  /** List one directory; throws when unreadable. */
  listDir(absPath: string): readonly RwLexicalDirEntry[];
  /** Read a whole file as UTF-8; throws when unreadable. */
  readFile(absPath: string): string;
  /** Workspace root (absolute). */
  workspaceRoot(): string;
  /** Configured managed dir name (default .kbengine) — excluded from scans. */
  managedDirName?(): string;
}

export interface RwLexicalResult {
  sites: RwSite[];
  /** True when a directory read failed — the scan is provably incomplete. */
  incomplete: boolean;
  /** Files visited (for the count line in the view title). */
  fileCount: number;
}

const EXCLUDED_DIR_NAMES = new Set([
  '__pycache__',
  '.git',
  '.vscode',
  '.svn',
  'node_modules',
  '.venv',
  'venv'
]);

function isPythonFile(name: string): boolean {
  return name.endsWith('.py');
}

/**
 * Scan every .py file under root (excluding the managed dir and common
 * non-source dirs) for word-boundary occurrences of symbol. Classification
 * reuses the same lexical rules as the provider-aligned face, so WRITE/READ
 * grouping stays consistent; occurrences are approximate by definition.
 */
export function scanRwLexicalOccurrences(
  symbol: string,
  deps: RwLexicalDeps
): RwLexicalResult {
  const sites: RwSite[] = [];
  let incomplete = false;
  let fileCount = 0;
  const root = deps.workspaceRoot();
  const managed = deps.managedDirName?.() ?? '.kbengine';
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(?<![$\\p{ID_Continue}])${escaped}(?![$\\p{ID_Continue}])`, 'gu');

  const walk = (absDir: string): void => {
    let entries: readonly RwLexicalDirEntry[];
    try {
      entries = deps.listDir(absDir);
    } catch {
      incomplete = true;
      return;
    }
    for (const entry of entries) {
      const abs = `${absDir}/${entry.name}`;
      if (entry.isDir) {
        if (entry.name === managed || EXCLUDED_DIR_NAMES.has(entry.name)) {
          continue;
        }
        walk(abs);
        continue;
      }
      if (!isPythonFile(entry.name)) {
        continue;
      }
      let text: string;
      try {
        text = deps.readFile(abs);
      } catch {
        incomplete = true;
        continue;
      }
      fileCount += 1;
      const lines = text.split(/\r?\n/);
      const codeLines = maskPythonNonCode(text).split(/\r?\n/);
      // IDE-REF-011/012: classify against continuation-joined statements so
      // unpack targets and del targets on other lines keep their true shape.
      const statementSpans = buildRwStatementSpans(codeLines);
      for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
        pattern.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = pattern.exec(codeLines[lineIndex])) !== null) {
          sites.push(classifyRwPythonSite(
            {
              file: abs,
              line: lineIndex,
              character: match.index,
              code: lines[lineIndex],
              symbol
            },
            codeLines[lineIndex],
            undefined,
            rwStatementSpanAt(statementSpans, lineIndex) ?? undefined
          ));
        }
      }
    }
  };
  walk(root);
  return { sites, incomplete, fileCount };
}

/** Deduplicate sites by file:line:character (first occurrence wins). */
export { dedupeRwSites } from './rwReferencesCore';
