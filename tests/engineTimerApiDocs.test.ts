import { describe, expect, it } from 'vitest';
import { PYTHON_PROCESSES, processApiSymbols } from '../src/backend/pythonProcess';
import { KBE_SYMBOLS, buildKbeStubDocument, filterKbeSymbols, getKbeSymbol } from '../src/kbeModuleIndex';

const NAMES = ['addTimer', 'delTimer', 'callback', 'cancelCallback'];

describe('timer engine API documentation', () => {
  it('documents timer IDs and callback parameters without widening role visibility', () => {
    for (const name of NAMES) {
      const entry = KBE_SYMBOLS.find(symbol => symbol.name === name);
      expect(entry?.summary, `${name} Chinese summary`).toBeTruthy();
      expect(entry?.summaryEn, `${name} English summary`).toBeTruthy();
      expect(filterKbeSymbols(name)).toEqual([]);
    }

    const signatures = new Map<string, Set<string>>();
    for (const role of PYTHON_PROCESSES) {
      for (const name of NAMES) {
        const manifestEntry = processApiSymbols(role).find(symbol => symbol.name === name);
        const result = getKbeSymbol(name, role);
        if (!manifestEntry) {
          expect(result).toBeNull();
          continue;
        }
        expect(result?.signature).toBe(manifestEntry.signature);
        const variants = signatures.get(name) ?? new Set<string>();
        variants.add(manifestEntry.signature);
        signatures.set(name, variants);
      }
    }

    expect(signatures.get('addTimer')).toEqual(new Set([
      'def addTimer(__initialOffset: float, __repeatOffset: float, __callbackObj: TimerCallback) -> int'
    ]));
    expect(signatures.get('delTimer')).toEqual(new Set(['def delTimer(__id: int) -> int']));
    expect(signatures.get('callback')).toEqual(new Set([
      'def callback(__initialOffset: float, __callbackObj: Callable[[], Any]) -> int'
    ]));
    expect(signatures.get('cancelCallback')).toEqual(new Set(['def cancelCallback(__id: int) -> None']));

    const thinRoleStub = buildKbeStubDocument('dbmgr').content;
    expect(thinRoleStub).toContain('TimerCallback = Callable[[int], Any]');
    expect(thinRoleStub).toContain('Callback = Callable[..., Any]');
    expect(thinRoleStub).toContain('DatabaseCommandCallback = Callable[');
    expect(thinRoleStub).toContain('FileDescriptorCallback = Callable[[int], Any]');
    expect(thinRoleStub).toContain('def addTimer(__initialOffset: float, __repeatOffset: float, __callbackObj: TimerCallback) -> int: ...');
  });
});
