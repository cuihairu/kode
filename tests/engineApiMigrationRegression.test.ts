import { afterEach, describe, expect, it } from 'vitest';
import { PythonCompletionProvider } from '../src/languageProviders/completion';
import { KBEngineHoverProvider, KBEngineSignatureHelpProvider } from '../src/languageProviders';
import { PythonDefinitionProvider } from '../src/languageProviders/pythonDefinition';
import {
  filterKbeSymbols,
  getKbeAliases,
  getKbeCompletionContext,
  getKbeSymbol
} from '../src/kbeModuleIndex';
import { configurationOverrides, makeTextDocument, Position } from './helpers/vscodeStub';

const setInference = (enabled: boolean): void => {
  configurationOverrides.set('kbengine', { infer: { enabled } });
};

const positionOf = (text: string, needle: string, offset = 0): Position => {
  const at = text.indexOf(needle) + offset;
  const prefix = text.slice(0, at);
  const line = prefix.split('\n').length - 1;
  return new Position(line, at - prefix.lastIndexOf('\n') - 1);
};

async function querySurfaces() {
  const pythonFile = '/workspace/demo/scripts/base/Avatar.py';

  const completionText = 'import KBEngine\nKBEngine.cre';
  const completionPosition = positionOf(completionText, 'KBEngine.cre', 'KBEngine.cre'.length);
  expect(completionPosition).toMatchObject({ line: 1, character: 12 });
  expect(getKbeAliases(completionText)).toContain('KBEngine');
  expect(getKbeCompletionContext('KBEngine.cre', getKbeAliases(completionText))).toEqual({ alias: 'KBEngine', partialSymbol: 'cre' });
  const completion = await new PythonCompletionProvider({
    getMappingForPythonFile: () => null,
    isInitialScanComplete: () => true
  } as never).provideCompletionItems(
    makeTextDocument(completionText, { fileName: pythonFile, languageId: 'python' }),
    completionPosition
  ) as Array<{ label: string; detail?: string }>;

  const hoverText = 'import KBEngine\nvalue = KBEngine.createEntity("Avatar", pos)\n';
  const hover = await new KBEngineHoverProvider().provideHover(
    makeTextDocument(hoverText, { fileName: pythonFile, languageId: 'python' }),
    positionOf(hoverText, 'createEntity', 2)
  );

  const signatureManager = {
    resolveMethodDefinition: async () => ({
      defFile: '/workspace/demo/scripts/entity_defs/Avatar.def',
      line: 4,
      section: 'CellMethods',
      exposed: true,
      declaredArgs: ['UINT32', 'UINT32']
    })
  };
  const signatureText = 'self.cell.setHP(100, 20)\n';
  const signature = await new KBEngineSignatureHelpProvider(signatureManager as never)
    .provideSignatureHelp(
      makeTextDocument(signatureText, { fileName: pythonFile, languageId: 'python' }),
      positionOf(signatureText, '20')
    );

  const definitionText = 'import kbe as kb\nkb.KBEntity\n';
  const definition = await new PythonDefinitionProvider({} as never).provideDefinition(
    makeTextDocument(definitionText, { fileName: pythonFile, languageId: 'python' }),
    positionOf(definitionText, 'KBEntity', 2)
  );

  return {
    completion: completion.map(item => [item.label, item.detail]),
    hover: hover ? JSON.stringify(hover) : null,
    signature: signature?.signatures.map(item => item.label) ?? null,
    definition: Array.isArray(definition)
      ? definition.map(location => location.uri.fsPath)
      : definition?.uri.fsPath ?? null
  };
}

afterEach(() => configurationOverrides.clear());

describe('KAPI-06 same-workspace engine API migration regression', () => {
  it('keeps completion, hover, signature help and F12 stable when inference is disabled', async () => {
    const baselineApi = filterKbeSymbols('cre', 'base').map(entry => [entry.name, entry.signature]);
    expect(baselineApi.length).toBeGreaterThan(0);
    expect(getKbeSymbol('createEntity', 'base')?.signature).toBeTruthy();

    setInference(true);
    const before = await querySurfaces();

    setInference(false);
    expect(configurationOverrides.get('kbengine')?.infer).toEqual({ enabled: false });
    const after = await querySurfaces();

    expect(before).toEqual(after);
    expect(before.completion).toEqual(baselineApi);
    expect(before.hover).toContain('createEntity');
    expect(before.signature).toEqual(['def setHP(self, arg1: int, arg2: int)']);
    expect(before.definition).toContain('KBEngine.pyi');
  });
});
