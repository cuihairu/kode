// DEF-RETURN-STUB (user order 2026-12-12 "return inference belongs in the generated
// pyi typing"): entity_types.pyi method faces carry a real `->` annotation instead of
// the hardcoded `-> None`. Precedence: def <ReturnType> > source `def ... -> X`
// signature > function-body inference (DEF-RETURN-BODY); an honest miss at every stage
// uses Any while confirmed None stays explicit. Both method-face sites (entity
// class + mailbox MB handle class) share the resolved annotation set.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import * as os from 'os';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import { EntityMappingManager } from '../src/entityMapping';
import { buildEntityTypeMethodReturns, exportEntityTypeStubs } from '../src/entityTypeStubs';
import {
  configurationOverrides,
  Uri,
  workspace as stubWorkspace
} from './helpers/vscodeStub';

const p = (root: string, ...segments: string[]) => join(root, ...segments);

const write = (root: string, relative: string, content: string): void => {
  const target = p(root, ...relative.split('/'));
  mkdirSync(join(target, '..'), { recursive: true });
  writeFileSync(target, content, 'utf8');
};

const until = async (condition: () => boolean, what: string): Promise<void> => {
  for (let i = 0; i < 500; i += 1) {
    if (condition()) {
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`timeout waiting for ${what}`);
};

const realDeps = {
  exists: (candidate: string): boolean => existsSync(candidate),
  readFile: (candidate: string): string => readFileSync(candidate, 'utf8'),
  writeFile: (candidate: string, content: string): void => writeFileSync(candidate, content, 'utf8'),
  mkdir: (candidate: string): void => mkdirSync(candidate, { recursive: true })
};

const originalFindFiles = stubWorkspace.findFiles;

let root = '';
let stubDir = '';
let manager: EntityMappingManager;

const stubTarget = (): string => join(stubDir, 'entity_types.pyi');

const readStub = (): string => readFileSync(stubTarget(), 'utf8');

const exportOnce = async (): Promise<void> => {
  const written = await exportEntityTypeStubs(manager, realDeps, {
    silent: true,
    pyright: { candidates: [] } // never spawn a real pyright probe in unit tests
  });
  expect(written).toEqual(['ws']);
};

beforeAll(async () => {
  root = mkdtempSync(join(os.tmpdir(), 'kode-stub-return-'));
  stubDir = join(root, '.kbengine', 'stubs');

  write(root, 'scripts/entities.xml', [
    '<root>',
    '  <Demo hasBase="true"/>',
    '</root>'
  ].join('\n'));

  write(root, 'scripts/entity_defs/Demo.def', [
    '<root>',
    '  <Properties>',
    '    <attr>',
    '      <Type>UINT32</Type>',
    '      <Flags>BASE</Flags>',
    '      <Persistent>true</Persistent>',
    '    </attr>',
    '  </Properties>',
    '  <BaseMethods>',
    '    <ping>',
    '      <Arg>UINT32</Arg>',
    '      <Exposed/>',
    '    </ping>',
    '    <withDeclared>',
    '      <ReturnType>UINT32</ReturnType>',
    '      <Exposed/>',
    '    </withDeclared>',
    '    <withSignature>',
    '      <Exposed/>',
    '    </withSignature>',
    '    <declWins>',
    '      <ReturnType>UINT32</ReturnType>',
    '      <Exposed/>',
    '    </declWins>',
    '    <items><Exposed/></items>',
    '    <dynamic><Exposed/></dynamic>',
    '    <ghost>',
    '      <Exposed/>',
    '    </ghost>',
    '  </BaseMethods>',
    '</root>'
  ].join('\n'));

  write(root, 'scripts/base/Demo.py', [
    'class Demo(object):',
    '    def items(self):',
    '        return [1, 2]',
    '    def dynamic(self):',
    '        return unknown()',
    '    def ping(self, arg):',
    '        return self.attr',
    '',
    '    def withDeclared(self):',
    '        pass',
    '',
    '    def withSignature(self) -> str:',
    '        return "pong"',
    '',
    '    def declWins(self) -> str:',
    '        return "decl"',
    ''
  ].join('\n'));

  stubWorkspace.workspaceFolders = [
    { uri: Uri.file(root), name: 'ws', index: 0 } as vscode.WorkspaceFolder
  ];
  stubWorkspace.findFiles = async () => {
    const results: Uri[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = p(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.name.endsWith('.def')) {
          results.push(Uri.file(full));
        }
      }
    };
    walk(root);
    return results;
  };

  manager = new EntityMappingManager({ subscriptions: [] });
  await until(() => manager.getAllMappings().length >= 1, 'initial scan');
});

afterAll(() => {
  manager.dispose();
  stubWorkspace.findFiles = originalFindFiles;
  stubWorkspace.workspaceFolders = [];
  configurationOverrides.delete('kbengine');
  if (root) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('DEF-RETURN-STUB entity_types.pyi method-face return annotations', () => {
  it('body inference, def <ReturnType> and source signature all land in the `->` face', async () => {
    await exportOnce();
    const stub = readStub();

    expect(stub).toContain('def items() -> List[int]: ...');
    expect(stub).toContain('def dynamic() -> Any: ...');
    // body inference (DEF-RETURN-BODY): return self.attr (UINT32) -> int
    expect(stub).toContain('def ping(arg1: int) -> int: ...');
    // def <ReturnType> declaration face: UINT32 -> int (body is just `pass`)
    expect(stub).toContain('def withDeclared() -> int: ...');
    // source `def ... -> X` signature when the def declares nothing
    expect(stub).toContain('def withSignature() -> str: ...');
    // def <ReturnType> wins over the source signature (declaration face first)
    expect(stub).toContain('def declWins() -> int: ...');
    // missing implementation is not falsely reported as a confirmed None return
    expect(stub).toContain('def ghost() -> Any: ...');
  });

  it('both method-face sites (mailbox MB handle + entity class) carry the annotation', async () => {
    const stub = readStub();
    expect(stub).toContain('class DemoMB(EntityCall):');
    // every method renders twice: once in the MB handle class, once in the entity class
    expect(stub.match(/def ping\(arg1: int\) -> int/g)).toHaveLength(2);
    expect(stub.match(/def withSignature\(\) -> str/g)).toHaveLength(2);
    expect(stub.match(/def ghost\(\) -> Any/g)).toHaveLength(2);
  });

  it('export accepts the same versioned return-fact snapshot consumed by preview and source mapping', async () => {
    const shared = await buildEntityTypeMethodReturns(root, manager.getAllMappings(), manager, realDeps);
    const resolver = vi.fn(async () => shared);
    const written = await exportEntityTypeStubs(manager, realDeps, {
      silent: true,
      pyright: { candidates: [] },
      methodReturnResolver: resolver
    });
    expect(written).toEqual([]); // unchanged content is correctly zero-write
    expect(resolver).toHaveBeenCalledTimes(1);
    const fact = shared.get('Demo.items')!;
    expect(fact.key).toMatchObject({ moduleName: 'entity_types', qualifiedSymbol: 'Demo.BaseMethods.items', process: 'base' });
    expect(readStub()).toContain(`def items() -> ${fact.annotation}: ...`);
    expect(shared.get('Demo.BaseMethods.items')).toBe(fact);
    expect(fact.version).toBeGreaterThan(0);
  });

  it('entityStubMethods=false stands the whole method face down (no enrichment run)', async () => {
    configurationOverrides.set('kbengine', { 'python.entityStubMethods': false });
    try {
      await exportOnce();
      const stub = readStub();
      expect(stub).not.toContain('def ping');
      expect(stub).not.toContain('DemoMB');
      expect(stub).toContain('attr: int');
    } finally {
      configurationOverrides.delete('kbengine');
    }
  });
});
