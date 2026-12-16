import { describe, expect, it } from 'vitest';
import { resolvePythonModuleConstant, type PythonConstantSourceAccess } from '../src/backend/pythonConstantResolver';

function resolver(sources: Record<string, string>) {
  const access: PythonConstantSourceAccess = {
    read: uri => sources[uri] ?? null,
    resolveImport: (_from, module) => `${module.replace(/\./g, '/')}.py` in sources
      ? `${module.replace(/\./g, '/')}.py`
      : null
  };
  return (uri: string, name: string) => resolvePythonModuleConstant(uri, name, access);
}

describe('Python module constant and import alias resolution', () => {
  it('resolves an import alias followed by a constant alias', () => {
    const resolve = resolver({
      'i18n.py': 'LANGUAGE_ID = 42\n',
      'consumer.py': 'from i18n import LANGUAGE_ID as ACTIVE_LANGUAGE\nSELECTED = ACTIVE_LANGUAGE\n'
    });
    const result = resolve('consumer.py', 'SELECTED');
    expect(result.status).toBe('known');
    if (result.status === 'known') {
      expect(result.value).toEqual({ kind: 'int', value: 42 });
      expect(result.definition).toMatchObject({ name: 'LANGUAGE_ID', uri: 'i18n.py', line: 0 });
    }
  });

  it('resolves an aliased module import and preserves source position', () => {
    const resolve = resolver({
      'i18n.py': 'LANGUAGE_ID = "zh-Hans"\n',
      'consumer.py': 'import i18n as locale\nSELECTED = locale.LANGUAGE_ID\n'
    });
    const result = resolve('consumer.py', 'SELECTED');
    expect(result.status).toBe('known');
    if (result.status === 'known') {
      expect(result.value).toEqual({ kind: 'str', value: 'zh-Hans' });
      expect(result.definition).toMatchObject({ name: 'LANGUAGE_ID', uri: 'i18n.py' });
    }
  });

  it('uses the binding visible when an alias is assigned; later reassignment does not rewrite it', () => {
    const resolve = resolver({ 'constants.py': 'LANGUAGE_ID = 1\nCOPY = LANGUAGE_ID\nLANGUAGE_ID = 2\n' });
    const copy = resolve('constants.py', 'COPY');
    const latest = resolve('constants.py', 'LANGUAGE_ID');
    expect(copy.status).toBe('known');
    if (copy.status === 'known') expect(copy.value).toEqual({ kind: 'int', value: 1 });
    expect(latest.status).toBe('known');
    if (latest.status === 'known') expect(latest.value).toEqual({ kind: 'int', value: 2 });
  });

  it('does not let a local function assignment shadow the module binding', () => {
    const resolve = resolver({ 'constants.py': 'LANGUAGE_ID = 1\ndef choose():\n    LANGUAGE_ID = 9\n    return LANGUAGE_ID\n' });
    const result = resolve('constants.py', 'LANGUAGE_ID');
    expect(result.status).toBe('known');
    if (result.status === 'known') expect(result.value).toEqual({ kind: 'int', value: 1 });
  });

  it('returns unknown for cycles and dynamic same-name reassignments', () => {
    const resolve = resolver({
      'cycle.py': 'FIRST = SECOND\nSECOND = FIRST\n',
      'reassigned.py': 'LANGUAGE_ID = 1\nLANGUAGE_ID = load_language_id()\n'
    });
    expect(resolve('cycle.py', 'FIRST')).toMatchObject({ status: 'unknown', reason: 'cycle' });
    expect(resolve('reassigned.py', 'LANGUAGE_ID')).toMatchObject({ status: 'unknown', reason: 'dynamic' });
  });

  it('returns unknown when the latest binding shadows an imported constant dynamically', () => {
    const resolve = resolver({
      'i18n.py': 'LANGUAGE_ID = 42\n',
      'consumer.py': 'from i18n import LANGUAGE_ID as ACTIVE\nACTIVE = read_config()\n'
    });
    expect(resolve('consumer.py', 'ACTIVE')).toMatchObject({ status: 'unknown', reason: 'dynamic' });
  });
});
