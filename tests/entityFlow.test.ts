/**
 * KODE-ENTITYFLOW-001 core: creation-API entity bindings + CALLARG entity
 * argument typing + receiver hover.
 *
 * prove-red perturbations (restore after each run):
 *   R1: drop create-binding extraction → receiver/variable hover cases fail.
 *   R2: drop the entity arm in CALLARG argument typing → heal(avatar) case fails.
 *   R3: drop the parameter arm in resolveEntityTypeOfName → the
 *       `def heal(target): target.reqAttack()` case fails.
 */
import { describe, expect, it, afterEach } from 'vitest';
import * as vscode from 'vscode';
import {
  extractEntityBindings,
  entityTypeOfName,
  entityTypeOfCreateExpression,
  ENTITY_CREATE_APIS
} from '../src/backend/entityFlowCore';
import { ENTITY_TYPE_ARG_APIS } from '../src/backend/entityCreateCallSites';
import { buildPythonCodeMask } from '../src/backend/globalDataIndexCore';
import { CallArgTypeStore, getCallArgTypeStore, resetCallArgTypeStoreForTests } from '../src/callArgTypes';
import { resetEntityFlowBindingsForTests } from '../src/entityFlowTypes';
import { KBEngineHoverProvider } from '../src/languageProviders/hover';

const FILE = '/demo/scripts/cell/Test.py';
const originalDocuments = vscode.workspace.textDocuments;

function docOf(text: string): vscode.TextDocument {
  return vscode.makeTextDocument(text, { fileName: FILE, languageId: 'python', version: 1 });
}

function openDocs(...docs: vscode.TextDocument[]): void {
  (vscode.workspace as { textDocuments: unknown }).textDocuments = [...docs];
}

function bindingsOf(text: string) {
  const lineStarts: number[] = [0];
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '\n') {
      lineStarts.push(index + 1);
    }
  }
  return extractEntityBindings(text, buildPythonCodeMask(text), lineStarts);
}

afterEach(() => {
  resetEntityFlowBindingsForTests();
  resetCallArgTypeStoreForTests();
  (vscode.workspace as { textDocuments: unknown }).textDocuments = originalDocuments;
});

describe('KODE-ENTITYFLOW-001 entity bindings', () => {
  it('API list parity with entityCreateCallSites', () => {
    // creation family ⊆ the entityType-literal family (which also covers
    // deleteEntityByDBID / lookUpEntityByDBID — those create no binding)
    for (const api of ENTITY_CREATE_APIS) {
      expect(ENTITY_TYPE_ARG_APIS).toContain(api);
    }
    expect(ENTITY_CREATE_APIS).toHaveLength(7);
  });

  it('create bindings + one-level alias + rebinding wins; non-literal type never claimed', () => {
    const text = [
      'avatar = KBEngine.createEntity("Avatar")',
      'pet = avatar',
      'other = KBEngine.createEntityFromDBID("Swim", 42)',
      'bad = KBEngine.createEntity(TYPE_VAR)',
      'avatar = KBEngine.createEntity("Dragon")',
      'pet.reqAttack(1)'
    ].join('\n');
    const bindings = bindingsOf(text);
    expect(entityTypeOfName(bindings, 'avatar', 5)).toBe('Dragon'); // rebinding wins
    expect(entityTypeOfName(bindings, 'avatar', 1)).toBe('Avatar'); // before rebinding
    expect(entityTypeOfName(bindings, 'pet', 5)).toBe('Avatar'); // alias to the pre-rebind target
    expect(entityTypeOfName(bindings, 'other', 5)).toBe('Swim');
    expect(entityTypeOfName(bindings, 'bad', 5)).toBeNull();
    expect(entityTypeOfName(bindings, 'unknown', 5)).toBeNull();
  });

  it('inline creation expression yields the entity type', () => {
    expect(entityTypeOfCreateExpression('KBEngine.createEntity("Avatar")')).toBe('Avatar');
    expect(entityTypeOfCreateExpression('KBEngine.createEntityFromDBID("Swim", 42)')).toBe('Swim');
    expect(entityTypeOfCreateExpression('KBEngine.entities[1]')).toBeNull();
  });
});

describe('KODE-ENTITYFLOW-001 faces', () => {
  it('R2: CALLARG types a bare-name entity argument (heal(avatar) → target: Avatar)', async () => {
    const text = [
      'def heal(target):',
      '    return target',
      '',
      'avatar = KBEngine.createEntity("Avatar")',
      'heal(avatar)'
    ].join('\n');
    const doc = docOf(text);
    openDocs(doc);
    const store = new CallArgTypeStore();
    await store.ensureStarted();
    const query = store.queryParameterAt(doc, 0, 9);
    expect(query?.types).toEqual(['Avatar']);
    expect(query?.sites[0]?.line).toBe(4);
    store.reset();
  });

  it('cross-file creation argument feeds the defining file parameter', async () => {
    const defDoc = docOf([
      'def heal(target):',
      '    return target'
    ].join('\n'));
    const useDoc = vscode.makeTextDocument([
      'from Test import heal',
      'avatar = KBEngine.createEntity("Avatar")',
      'heal(avatar)'
    ].join('\n'), {
      fileName: '/demo/scripts/cell/use.py', languageId: 'python', version: 1
    });
    openDocs(defDoc, useDoc);
    const store = new CallArgTypeStore();
    await store.ensureStarted();
    store.syncDocument(useDoc);
    const query = store.queryParameterAt(defDoc, 0, 9);
    expect(query?.types).toEqual(['Avatar']);
    expect(query?.sites).toEqual([{ file: useDoc.uri.fsPath, line: 2, type: 'Avatar' }]);
    store.reset();
  });

  it('R1: receiver method hover resolves the def method of the created entity', async () => {
    const text = [
      'avatar = KBEngine.createEntity("Avatar")',
      'avatar.reqAttack(1)'
    ].join('\n');
    const doc = docOf(text);
    openDocs(doc);
    const manager = {
      resolveMethodDefinitionForClass: async (className: string, methodName: string) =>
        className === 'Avatar' && methodName === 'reqAttack'
          ? { defFile: '/demo/entity_defs/Avatar.def', line: 12, section: 'BaseMethods', declaredArgs: ['int'] }
          : null
    };
    const hover = await new KBEngineHoverProvider(manager as never).provideHover(
      doc,
      new vscode.Position(1, 10)
    );
    const md = String((hover?.contents as vscode.MarkdownString)?.value ?? '');
    expect(md).toContain('Avatar.reqAttack');
    expect(md).toContain('BaseMethods');
    expect(md).toContain('def reqAttack(self');
    expect(md).toContain('Avatar.def:13');
  });

  it('R1: entity-bound variable hover shows its entity class', async () => {
    const doc = docOf('avatar = KBEngine.createEntity("Avatar")\nx = 1\n');
    openDocs(doc);
    const hover = await new KBEngineHoverProvider().provideHover(doc, new vscode.Position(0, 2));
    const md = String((hover?.contents as vscode.MarkdownString)?.value ?? '');
    expect(md).toContain('avatar: Avatar');
  });

  it('R3: entity-typed parameter resolves method calls inside the callee body', async () => {
    const text = [
      'def heal(target):',
      '    target.reqAttack(1)',
      '',
      'avatar = KBEngine.createEntity("Avatar")',
      'heal(avatar)'
    ].join('\n');
    const doc = docOf(text);
    openDocs(doc);
    const store = getCallArgTypeStore();
    await store.ensureStarted();
    store.syncDocument(doc);
    const manager = {
      resolveMethodDefinitionForClass: async (className: string, methodName: string) =>
        className === 'Avatar' && methodName === 'reqAttack'
          ? { defFile: '/demo/entity_defs/Avatar.def', line: 12, section: 'BaseMethods', declaredArgs: ['int'] }
          : null
    };
    const hover = await new KBEngineHoverProvider(manager as never).provideHover(
      doc,
      new vscode.Position(1, 17)
    );
    const md = String((hover?.contents as vscode.MarkdownString)?.value ?? '');
    expect(md).toContain('Avatar.reqAttack');
  });
});
