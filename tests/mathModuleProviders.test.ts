import { describe, expect, it } from 'vitest';
import {
  KBEngineHoverProvider,
  PythonCompletionProvider,
  PythonDefinitionProvider
} from '../src/languageProviders';
import type { EntityMappingManager } from '../src/entityMapping';
import { buildMathStubDocument } from '../src/mathModuleIndex';
import { makeTextDocument, Position, type CompletionItem, type Hover, type Location } from './helpers/vscodeStub';

const manager = {
  getMappingForPythonFile: () => null,
  isInitialScanComplete: () => true,
  resolveMethodDefinitionForClass: async () => null,
  resolvePropertyDefinition: async () => null,
  resolveMethodDefinition: async () => null
} as unknown as EntityMappingManager;

function documentWithCursor(template: string) {
  const cursor = template.indexOf('|');
  expect(cursor).toBeGreaterThanOrEqual(0);
  const text = template.slice(0, cursor) + template.slice(cursor + 1);
  const before = text.slice(0, cursor);
  const line = before.split('\n').length - 1;
  const character = cursor - (before.lastIndexOf('\n') + 1);
  return {
    document: makeTextDocument(text, { fileName: 'D:/workspace/app.py', languageId: 'python' }),
    position: new Position(line, character)
  };
}

function locationsOf(result: Location | Location[] | null): Location[] {
  return result === null ? [] : Array.isArray(result) ? result : [result];
}

function hoverText(result: Hover | null): string {
  if (!result) {
    return '';
  }
  return (Array.isArray(result.contents) ? result.contents : [result.contents])
    .map(content => content.value)
    .join('\n');
}

describe('Math module language providers', () => {
  it('completes members through import aliases and from-import statements', async () => {
    const provider = new PythonCompletionProvider(manager);
    const alias = documentWithCursor('import Math as M\nvalue = M.Vector|');
    const aliasResult = await provider.provideCompletionItems(alias.document, alias.position) as CompletionItem[];
    expect(aliasResult.map(item => item.label)).toEqual(['Vector2', 'Vector3', 'Vector4']);

    const fromImport = documentWithCursor('from Math import Vec|');
    const fromResult = await provider.provideCompletionItems(fromImport.document, fromImport.position) as CompletionItem[];
    expect(fromResult.map(item => item.label)).toEqual(['Vector2', 'Vector3', 'Vector4']);
  });

  it('does not offer engine Math members for lowercase math', async () => {
    const provider = new PythonCompletionProvider(manager);
    const input = documentWithCursor('import math\nvalue = math.Vector|');
    expect(await provider.provideCompletionItems(input.document, input.position)).toBeNull();
  });

  it('navigates Math aliases and imported vector names to the Math stub', async () => {
    const provider = new PythonDefinitionProvider(manager);
    const alias = documentWithCursor('import Math as M\nvalue = M.Vector|3()');
    const aliasLocations = locationsOf(await provider.provideDefinition(alias.document, alias.position) as Location | Location[] | null);
    expect(aliasLocations).toHaveLength(1);
    expect(aliasLocations[0].uri.path.replace(/^\/+/, '')).toBe('Math.pyi');
    expect(aliasLocations[0].range.start.line).toBe(buildMathStubDocument().symbolLines.Vector3);

    const imported = documentWithCursor('from Math import Vector3\nvalue = Vector|3()');
    const importedLocations = locationsOf(await provider.provideDefinition(imported.document, imported.position) as Location | Location[] | null);
    expect(importedLocations[0]?.uri.path.replace(/^\/+/, '')).toBe('Math.pyi');
  });

  it('hovers Math aliases and unambiguous imported vector classes', async () => {
    const provider = new KBEngineHoverProvider(manager);
    const alias = documentWithCursor('import Math as M\nvalue = M.Vector|3()');
    expect(hoverText(await provider.provideHover(alias.document, alias.position))).toContain('引擎内置 Math 模块');

    const imported = documentWithCursor('from Math import Vector3\nvalue = Vector|3()');
    expect(hoverText(await provider.provideHover(imported.document, imported.position))).toContain('class Vector3');
  });

  it('leaves shadowed imported names and lowercase math to the Python provider', async () => {
    const hoverProvider = new KBEngineHoverProvider(manager);
    const shadowed = documentWithCursor('from Math import Vector3\ndef f(Vector3):\n    return Vector|3');
    expect(hoverText(await hoverProvider.provideHover(shadowed.document, shadowed.position))).not.toContain('Built-in Math module export');

    const definitionProvider = new PythonDefinitionProvider(manager);
    const standardLibrary = documentWithCursor('import math\nvalue = math.Vector|3()');
    const locations = locationsOf(
      await definitionProvider.provideDefinition(standardLibrary.document, standardLibrary.position) as Location | Location[] | null
    );
    expect(locations.some(location => location.uri.path.replace(/^\/+/, '') === 'Math.pyi')).toBe(false);
  });
});
