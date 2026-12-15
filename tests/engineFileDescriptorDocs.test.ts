import { describe, expect, it } from 'vitest';
import { PYTHON_PROCESSES, processApiSymbols } from '../src/backend/pythonProcess';
import { KBE_SYMBOLS, getKbeSymbol } from '../src/kbeModuleIndex';

const REGISTRATION = ['registerReadFileDescriptor', 'registerWriteFileDescriptor'];
const DESCRIPTORS = [...REGISTRATION, 'deregisterReadFileDescriptor', 'deregisterWriteFileDescriptor'];

describe('file descriptor engine API documentation', () => {
  it('documents all four callbacks bilingually and preserves both registration signatures', () => {
    for (const name of DESCRIPTORS) {
      const entry = KBE_SYMBOLS.find(symbol => symbol.name === name);
      expect(entry?.summary, `${name} Chinese summary`).toBeTruthy();
      expect(entry?.summaryEn, `${name} English summary`).toBeTruthy();
    }

    for (const name of REGISTRATION) {
      const signatures = new Set<string>();
      for (const role of PYTHON_PROCESSES) {
        const manifestEntry = processApiSymbols(role).find(symbol => symbol.name === name);
        if (!manifestEntry) { continue; }
        expect(getKbeSymbol(name, role)?.signature).toBe(manifestEntry.signature);
        signatures.add(manifestEntry.signature);
      }
      expect(signatures).toEqual(new Set([
        `def ${name}(__fileDescriptor: int, __callback: Callback) -> None`,
        `def ${name}(__fileDescriptor: int, __callback: FileDescriptorCallback) -> None`
      ]));
    }

    expect(getKbeSymbol('registerReadFileDescriptor', 'bots')).toBeNull();
  });
});
