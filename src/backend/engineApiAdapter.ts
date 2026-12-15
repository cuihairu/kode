import {
  filterKbeSymbols,
  getKbeSymbol,
  type KbeSymbolEntry
} from '../kbeModuleIndex';
import type { PythonProcess } from './pythonProcess';

/** Read-only interface used by language providers to query the engine catalog. */
export interface EngineApiReader {
  getSymbol(name: string, role?: PythonProcess | null): KbeSymbolEntry | null;
  filterSymbols(prefix: string, role?: PythonProcess | null): KbeSymbolEntry[];
}

/**
 * Isolates engine API consumers from catalog implementation details. If a
 * reader fails, queries fall back to the established in-process index, which
 * retains signatures, bilingual documentation, and stub definition anchors.
 */
export function createEngineApiAdapter(reader: EngineApiReader) {
  return {
    getSymbol(name: string, role?: PythonProcess | null): KbeSymbolEntry | null {
      try {
        return reader.getSymbol(name, role);
      } catch {
        return getKbeSymbol(name, role);
      }
    },
    filterSymbols(prefix: string, role?: PythonProcess | null): KbeSymbolEntry[] {
      try {
        return reader.filterSymbols(prefix, role);
      } catch {
        return filterKbeSymbols(prefix, role);
      }
    }
  };
}

/** Default adapter backed by the read-only process catalog and curated metadata. */
export const engineApiAdapter = createEngineApiAdapter({
  getSymbol: getKbeSymbol,
  filterSymbols: filterKbeSymbols
});
