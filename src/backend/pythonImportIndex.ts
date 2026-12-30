import type { ParsedPythonFile } from './pythonParser';
import { normalizeFileIdentity } from './pathIdentity';

// File identity and reverse import edges only. Reuse the existing parser's
// bindings for removals; never retain a source snapshot or syntax tree.
export class PythonImportIndex {
  private readonly files = new Map<string, { file: string; imports: ParsedPythonFile['imports'] }>();
  private readonly incoming = new Map<string, Set<string>>();

  add(file: string, parsed: Pick<ParsedPythonFile, 'imports'>): void {
    const key = normalizeFileIdentity(file);
    if (this.files.has(key)) this.remove(file);
    this.files.set(key, { file, imports: parsed.imports });
    for (const { symbol } of parsed.imports?.values() ?? []) {
      if (!symbol) continue;
      let paths = this.incoming.get(symbol);
      if (!paths) {
        paths = new Set();
        this.incoming.set(symbol, paths);
      }
      paths.add(file);
    }
  }

  remove(file: string): void {
    const key = normalizeFileIdentity(file);
    const entry = this.files.get(key);
    if (!entry) return;
    this.files.delete(key);
    for (const { symbol } of entry.imports?.values() ?? []) {
      if (!symbol) continue;
      const paths = this.incoming.get(symbol);
      paths?.delete(entry.file);
      if (!paths?.size) this.incoming.delete(symbol);
    }
  }

  clear(): void {
    this.files.clear();
    this.incoming.clear();
  }

  file(candidate: string): string | undefined {
    return this.files.get(normalizeFileIdentity(candidate))?.file;
  }

  importers(symbol: string): Iterable<string> {
    return this.incoming.get(symbol) ?? [];
  }
}
