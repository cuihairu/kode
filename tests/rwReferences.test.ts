// RW-REFS-001: grouped READ/WRITE/DELETE references acceptance tests.
// The command body is called directly with a fake vscode API object, so the
// QuickPick rows, jump target, cancellation and info path are observable
// without an Electron host.
//
// prove-red perturbations (restore after each run):
//   R1: remove kind-based grouping in groupRwSites → cases 1/2 fail.
//   R2: remove dual assignment classification in detectRwAssignmentShape →
//       case 2 (augmented assignment ⇄) fails.
//   R3: remove range/symbol alignment in alignRwReferences → case 3 fails.
import * as fs from 'fs';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RW_HIGHLIGHT_READ,
  RW_HIGHLIGHT_WRITE,
  buildRwReferenceSites,
  rwActivationKey,
  type RwQuickPickItem,
  type RwVscodeApi,
  runFindReferencesRW
} from '../src/rwReferencesCommand';
import {
  alignRwReferences,
  classifyRwKeySite,
  dedupeRwSites,
  detectRwAssignmentShape,
  groupRwSites,
  mergeRwSites,
  rwSymbolAt,
  shouldYieldBetweenFiles,
  type RwHighlightLike,
  type RwReferenceLike,
  type RwSite,
  type RwSourceSite
} from '../src/backend/rwReferencesCore';
import { scanRwLexicalOccurrences, type RwLexicalDeps } from '../src/backend/rwReferencesLexical';
import {
  resetRwRustSessionCache,
  type RwRustNetDeps
} from '../src/backend/rwReferencesRust';
import { scanCellDataKeyAccesses } from '../src/backend/cellDataKeyAccess';
import { setL10nBundle } from './fake-vscode/l10n';
import { resolveDataDictSitesAtPosition } from '../src/languageProviders/pythonDefinition';

vi.mock('../src/languageProviders/pythonDefinition', { spy: true });

interface FakeTextDoc {
  uri: { fsPath: string; toString(): string };
  fileName: string;
  languageId: string;
  version: number;
  getText(): string;
  lineAt(line: number): { text: string };
}

function makeDocument(lines: string[], fileName = '/workspace/hero.py'): FakeTextDoc {
  const text = lines.join('\n');
  return {
    uri: {
      fsPath: fileName,
      toString(): string { return `file://${fileName}`; }
    },
    fileName,
    languageId: fileName.endsWith('.def') ? 'kbengine-def' : fileName.endsWith('.ts') ? 'typescript' : 'python',
    version: 1,
    getText(): string { return text; },
    lineAt(line: number): { text: string } { return { text: lines[line] ?? '' }; }
  };
}

interface FakeApiState {
  api: RwVscodeApi;
  picks: RwQuickPickItem[][];
  capturedOptions: Array<{ placeHolder: string }>;
  opened: unknown[];
  shown: unknown[];
  executed: Array<{ command: string; args: unknown[] }>;
  info: string[];
  executeImpl: (command: string, args: unknown[]) => Promise<unknown>;
}

function makeApi(lines: string[], options: {
  fileName?: string;
  word?: string;
  /** Extra file bodies so provider locations in other files align. */
  extraFiles?: Record<string, string>;
} = {}): FakeApiState {
  const fileName = options.fileName ?? '/workspace/hero.py';
  const doc = makeDocument(lines, fileName);
  const picks: RwQuickPickItem[][] = [];
  const capturedOptions: Array<{ placeHolder: string }> = [];
  const opened: unknown[] = [];
  const shown: unknown[] = [];
  const executed: Array<{ command: string; args: unknown[] }> = [];
  const info: string[] = [];
  const executeImpl = vi.fn(async (command: string, ...args: unknown[]): Promise<unknown> => {
    executed.push({ command, args });
    return undefined;
  });
  const files = new Map<string, string>([[fileName, lines.join('\n')]]);
  for (const [filePath, text] of Object.entries(options.extraFiles ?? {})) {
    files.set(filePath, text);
  }
  const state: FakeApiState = {
    picks,
    capturedOptions,
    opened,
    shown,
    executed,
    info,
    executeImpl,
    api: {
      window: {
        activeTextEditor: {
          document: doc as never,
          selection: { active: { line: 0, character: 0 } }
        } as never,
        showQuickPick: async (items, pickOptions) => {
          picks.push([...items]);
          capturedOptions.push({ placeHolder: pickOptions.placeHolder });
          return items.find(item => item.target !== undefined);
        },
        showInformationMessage: async message => {
          info.push(message);
          return undefined;
        },
        showTextDocument: async (uri, showOptions) => {
          opened.push({ uri, options: showOptions });
          return undefined;
        }
      },
      commands: {
        executeCommand: (command, ...args) => executeImpl(command, args) as never
      },
      workspace: {
        openTextDocument: async uri => {
          const filePath = (uri as { fsPath: string }).fsPath;
          opened.push(uri);
          return {
            getText: () => files.get(filePath) ?? '',
            lineAt: (line: number) => {
              const text = (files.get(filePath) ?? '').split('\n')[line] ?? '';
              return { text };
            }
          };
        }
      },
      Uri: {
        file: (filePath: string) => ({ fsPath: filePath, toString: () => `file://${filePath}` })
      },
      QuickPickItemKind: { Separator: -1 }
    }
  };
  return state;
}

function labelsOf(items: RwQuickPickItem[]): string[] {
  return items.map(item => item.label);
}

beforeEach(() => {
  setL10nBundle(null);
});

afterEach(() => {
  setL10nBundle(null);
  vi.mocked(resolveDataDictSitesAtPosition).mockReset();
  vi.restoreAllMocks();
});

describe('RW-REFS-001 pure core', () => {
  it('1. key-family sites group by write/read/delete with file:line sorting', () => {
    const sites: RwSourceSite[] = [
      { file: '/b.py', line: 3, character: 0, kind: 'read' },
      { file: '/a.py', line: 9, character: 0, kind: 'write' },
      { file: '/a.py', line: 2, character: 0, kind: 'delete' }
    ];
    const classified = sites.map(site => classifyRwKeySite(site, 'x = 1'));
    const groups = groupRwSites(classified);
    expect(groups.write.map(site => site.file)).toEqual(['/a.py']);
    expect(groups.read.map(site => site.file)).toEqual(['/b.py']);
    expect(groups.delete.map(site => site.file)).toEqual(['/a.py']);
    expect(groups.write[0].line).toBe(9);
  });

  it('2. augmented and subscript assignments classify as read + write (⇄)', () => {
    expect(detectRwAssignmentShape('s.hp += 1', 0)).toMatchObject({ write: true, dual: true });
    expect(detectRwAssignmentShape('D["hp"] = 3', 0)).toMatchObject({ write: true, dual: true });
    const plain = detectRwAssignmentShape('hp = 3', 0);
    expect(plain.write).toBe(true);
    expect(plain.dual).toBe(false);
    const site = classifyRwKeySite({ file: '/b.py', line: 0, character: 0, kind: 'write' }, 's.hp += 1');
    expect(site.kinds).toEqual(['write', 'read']);
    expect(site.dual).toBe(true);
    const groups = groupRwSites([site]);
    expect(groups.write).toHaveLength(1);
    expect(groups.read).toHaveLength(1);
    // Real scanner output: cellData keyStart points INSIDE the string literal
    // (first key character, after the opening quote). The shape scan must
    // still see the assignment — prove-red: drop the quote step-back in
    // detectRwAssignmentShape and this case reports read-only, no ⇄.
    for (const line of [
      '        self.cellData["hp"] = 3',
      '        self.cellData["hp"] += 3'
    ]) {
      const scanned = scanCellDataKeyAccesses(`class X:\n${line}\n`);
      expect(scanned).toHaveLength(1);
      const keyStart = scanned[0].keyStart; // column of h, inside the quotes
      expect(line[keyStart]).toBe('h');
      expect(line[keyStart - 1]).toBe('"');
      const cellSite = classifyRwKeySite(
        { file: '/c.py', line: 1, character: keyStart },
        line
      );
      expect(cellSite.kinds).toEqual(['read', 'write']);
      expect(cellSite.dual).toBe(true);
    }
  });

  it('3. general-symbol alignment by range and exact symbol spelling', () => {
    const references: RwReferenceLike[] = [
      {
        file: '/a.py',
        range: {
          start: { line: 0, character: 0 },
          end: { line: 0, character: 4 }
        }
      },
      {
        file: '/b.py',
        range: {
          start: { line: 0, character: 0 },
          end: { line: 0, character: 4 }
        }
      }
    ];
    const highlights: RwHighlightLike[] = [
      {
        file: '/a.py',
        range: references[0].range,
        kind: RW_HIGHLIGHT_WRITE
      },
      {
        file: '/b.py',
        range: references[1].range,
        kind: RW_HIGHLIGHT_READ
      }
    ];
    const texts = new Map([
      ['/a.py', 'Hero = 1'],
      ['/b.py', 'Hero.read()']
    ]);
    const sites = alignRwReferences(references, highlights, texts, 'Hero');
    expect(sites.map(site => site.kinds)).toEqual([['write'], ['read']]);
    // Case-sensitive: lowercase hero references never join the Hero family.
    expect(alignRwReferences(references, highlights, texts, 'hero')).toEqual([]);
  });

  it('4. >50 files yields every 10 files', () => {
    expect(shouldYieldBetweenFiles(10, 51)).toBe(true);
    expect(shouldYieldBetweenFiles(1, 51)).toBe(false);
    expect(shouldYieldBetweenFiles(10, 50)).toBe(false);
  });

  it('5. case-fold source pin', () => {
    const core = fs.readFileSync(path.join(__dirname, '..', 'src', 'backend', 'rwReferencesCore.ts'), 'utf8');
    const command = fs.readFileSync(path.join(__dirname, '..', 'src', 'rwReferencesCommand.ts'), 'utf8');
    expect(core).not.toMatch(/to(?:Lower|Upper)Case\s*\(/);
    expect(core).not.toMatch(/localeCompare\s*\(/);
    expect(command).not.toMatch(/to(?:Lower|Upper)Case\s*\(/);
    expect(command).not.toMatch(/localeCompare\s*\(/);
  });
});

describe('RW-REFS-001 command face', () => {
  it('groups .def property accesses without pulling in unrelated same-name Python symbols', async () => {
    const defFile = '/workspace/Hero.def';
    const pythonFile = '/workspace/Hero.py';
    const pythonLines = [
      'self.hp = 3',
      'value = self.hp',
      'self.hp += 1',
      'del self.hp',
      'if self.hp: self.other = 0'
    ];
    const state = makeApi(['<hp><Type>UINT8</Type></hp>'], {
      fileName: defFile,
      extraFiles: { [pythonFile]: pythonLines.join('\n') }
    });
    (state.api.window.activeTextEditor as { selection: unknown }).selection = {
      active: { line: 0, character: 2 }
    };
    const location = (file: string, line: number, character: number) => ({
      uri: state.api.Uri.file(file),
      range: { start: { line, character }, end: { line, character: character + 2 } }
    });
    state.executeImpl.mockImplementation(async command => command === 'vscode.executeReferenceProvider'
      ? [location(defFile, 0, 1), ...pythonLines.map((text, line) => location(pythonFile, line, text.indexOf('hp')))]
      : []);
    const listDir = vi.fn(() => [{ name: 'Unrelated.py', isDir: false }]);
    const result = await runFindReferencesRW({
      vscode: state.api,
      lexical: { workspaceRoot: () => '/workspace', listDir, readFile: () => 'self.hp = 1' }
    });
    expect(listDir).not.toHaveBeenCalled();
    expect(result.groups.write.map(site => site.line)).toEqual([0, 2]);
    expect(result.groups.read.map(site => site.line)).toEqual([1, 2, 4]);
    expect(result.groups.delete.map(site => site.line)).toEqual([3]);
    expect(result.groups.other.map(site => site.file)).toEqual([defFile]);
    expect(state.picks[0].map(item => item.label)).toContain('OTHER REFERENCES (1)');
  });

  it('keeps native references in another language even when only some have read/write evidence', async () => {
    const file = '/workspace/hero.ts';
    const state = makeApi(['hero = next;', 'alias'], { fileName: file });
    const range = (line: number) => ({ start: { line, character: 0 }, end: { line, character: 4 } });
    state.executeImpl.mockImplementation(async command => command === 'vscode.executeReferenceProvider'
      ? [0, 1].map(line => ({ uri: state.api.Uri.file(file), range: range(line) }))
      : [{ range: range(0), kind: RW_HIGHLIGHT_WRITE }]);
    const result = await runFindReferencesRW({ vscode: state.api });
    expect(result.groups.write.map(site => site.line)).toEqual([0]);
    expect(result.groups.other.map(site => site.line)).toEqual([1]);
    expect(result.counts.total).toBe(2);
  });

  it('6. key-family face groups real resolver sites into WRITE/READ/DELETE with ⇄', async () => {
    const state = makeApi(['KBEngine.globalData["hp"] = 1']);
    const resolver = vi.mocked(resolveDataDictSitesAtPosition).mockResolvedValue({
      access: {
        dict: 'globalData',
        keySignature: 'hp',
        line: 0,
        keyStart: 20,
        keyEnd: 23,
        kind: 'write',
        valueText: '1',
        exprEnd: 25
      },
      ready: true,
      sites: [
        {
          dict: 'globalData', keySignature: 'hp', line: 0, keyStart: 20, keyEnd: 23,
          kind: 'write', valueText: '1', exprEnd: 25, file: '/workspace/hero.py'
        },
        {
          dict: 'globalData', keySignature: 'hp', line: 1, keyStart: 8, keyEnd: 11,
          kind: 'read', valueText: null, exprEnd: 12, file: '/workspace/other.py'
        },
        {
          dict: 'globalData', keySignature: 'hp', line: 2, keyStart: 8, keyEnd: 11,
          kind: 'delete', valueText: null, exprEnd: 12, file: '/workspace/other.py'
        }
      ]
    });
    void resolver;
    const result = await runFindReferencesRW({ vscode: state.api });
    expect(resolveDataDictSitesAtPosition).toHaveBeenCalled();
    expect(result.noFace).toBe(false);
    // Subscript assignment (D["k"] = v) is a ⇄ site: listed in WRITE and READ.
    expect(result.counts).toMatchObject({ write: 1, read: 2, delete: 1, total: 4 });
    expect(labelsOf(state.picks[0])).toEqual([
      'WRITE (1)', '⇄ /workspace/hero.py:1',
      'READ (2)', '⇄ /workspace/hero.py:1', '/workspace/other.py:2',
      'DELETE (1)', '/workspace/other.py:3'
    ]);
    const writeRow = state.picks[0][1];
    expect(writeRow.detail).toBe('KBEngine.globalData["hp"] = 1');
  });

  it('7. no-face path shows the info message', async () => {
    const state = makeApi(['not a symbol']);
    const result = await runFindReferencesRW({ vscode: state.api });
    expect(result.noFace).toBe(true);
    expect(state.info).toContain('No readable reference face at the cursor');
    expect(state.picks).toEqual([]);
  });

  it('8. general-symbol face aligns providers and renders grouped QuickPick rows', async () => {
    const state = makeApi(['Hero.loadSkills()']);
    state.executeImpl.mockImplementation(async (command: string, ...args: unknown[]) => {
      state.executed.push({ command, args });
      if (command === 'vscode.executeReferenceProvider') {
        return [{
          uri: state.api.Uri.file('/workspace/hero.py'),
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } }
        }];
      }
      if (command === 'vscode.executeDocumentHighlights') {
        return [{
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } },
          kind: RW_HIGHLIGHT_WRITE
        }];
      }
      return undefined;
    });
    const result = await runFindReferencesRW({ vscode: state.api });
    expect(result.noFace).toBe(false);
    expect(state.executed.map(entry => entry.command)).toEqual([
      'vscode.executeReferenceProvider',
      'vscode.executeDocumentHighlights'
    ]);
    expect(result.counts.write).toBe(1);
    expect(result.heading).toContain('Hero');
    expect(labelsOf(state.picks[0])).toContain('WRITE (1)');
    const showCall = state.opened.at(-1) as {
      options?: { preview?: boolean; selection?: { start: { line: number; character: number } } };
    };
    expect(showCall.options?.preview).toBe(false);
    expect(showCall.options?.selection?.start).toEqual({ line: 0, character: 0 });
  });

  // Prove-red: symbol extraction used to slice the line at the cursor, so a
  // mid-word cursor turned Hero into ro and dropped every real reference.
  it('8b. cursor mid-word still resolves the whole symbol', async () => {
    const state = makeApi(['Hero.loadSkills()']);
    (state.api.window.activeTextEditor as { selection: unknown }).selection = {
      active: { line: 0, character: 2 }
    };
    state.executeImpl.mockImplementation(async (command: string) => {
      if (command === 'vscode.executeReferenceProvider') {
        return [{
          uri: state.api.Uri.file('/workspace/hero.py'),
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } }
        }];
      }
      if (command === 'vscode.executeDocumentHighlights') {
        return [{
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } },
          kind: RW_HIGHLIGHT_READ
        }];
      }
      return undefined;
    });
    const result = await runFindReferencesRW({ vscode: state.api });
    expect(result.noFace).toBe(false);
    expect(result.heading).toContain('Hero');
    expect(result.counts.read).toBe(1);
  });

  it('9. cancellation stops provider queries', async () => {
    const state = makeApi(['Hero.loadSkills()']);
    const token = { isCancellationRequested: true };
    const result = await runFindReferencesRW({ vscode: state.api, token });
    expect(result.noFace).toBe(true);
    expect(state.executed).toEqual([]);
  });

  it('10. info message is localized through l10nText', async () => {
    const bundlePath = path.join(__dirname, '..', 'l10n', 'bundle.l10n.zh-cn.json');
    const bundle = JSON.parse(fs.readFileSync(bundlePath, 'utf8')) as Record<string, string>;
    setL10nBundle(bundle);
    const state = makeApi(['nothing']);
    await runFindReferencesRW({ vscode: state.api });
    expect(state.info).toEqual(['当前符号无读写引用面']);
  });
});

describe('REF-RW-002 lexical whole-workspace scan', () => {
  /** Fake fs tree: '/workspace' is the workspace root. */
  function makeLexicalDeps(files: Record<string, string>, options: {
    failListDir?: string;
    failReadFile?: string;
    root?: string;
    managedDirName?: () => string;
  } = {}): RwLexicalDeps {
    return {
      workspaceRoot: () => options.root ?? '/workspace',
      managedDirName: options.managedDirName ?? (() => '.kbengine'),
      listDir: (absPath: string) => {
        if (options.failListDir === absPath) { throw new Error('EACCES'); }
        const names = new Set<string>();
        for (const filePath of Object.keys(files)) {
          if (filePath.startsWith(absPath) && filePath.length > absPath.length) {
            const rest = filePath.slice(absPath.length + 1);
            names.add(rest.includes('/') ? rest.split('/')[0] + '/' : rest);
          }
        }
        return [...names].map(name => ({
          name: name.endsWith('/') ? name.slice(0, -1) : name,
          isDir: name.endsWith('/')
        }));
      },
      readFile: (absPath: string) => {
        if (options.failReadFile === absPath) { throw new Error('EACCES'); }
        const text = files[absPath];
        if (text === undefined) { throw new Error('ENOENT'); }
        return text;
      }
    };
  }

  function siteOf(file: string, line: number, character: number, kinds: RwSite['kinds']): RwSite {
    return { file, line, character, code: 'x', kinds, dual: kinds.includes('read') && kinds.includes('write') };
  }

  it('1. scan finds word-boundary occurrences across files and classifies by assignment shape', () => {
    const deps = makeLexicalDeps({
      '/workspace/scripts/Hero.py': 'Hero = 1\n',
      '/workspace/scripts/scene.py': 'print(Hero.loadSkills())\nHero = reborn\n',
      '/workspace/scripts/nested/deep.py': 'x: Hero = cast()\n# Hero\n"Hero"\n'
    });
    const scan = scanRwLexicalOccurrences('Hero', deps);
    expect(scan.incomplete).toBe(false);
    expect(scan.fileCount).toBe(3);
    expect(scan.sites.map(site => site.file)).toEqual([
      '/workspace/scripts/Hero.py', '/workspace/scripts/scene.py', '/workspace/scripts/scene.py',
      '/workspace/scripts/nested/deep.py'
    ]);
    // Rebinding writes; using Hero as a type annotation reads.
    expect(scan.sites.map(site => site.kinds)).toEqual([['write'], ['read'], ['write'], ['read']]);
    // Word boundary: Hero2 / MyHero never match.
    const none = scanRwLexicalOccurrences('Hero', makeLexicalDeps({
      '/workspace/a.py': 'Hero2 = 1\nMyHero = 2\nheroic = 3\n'
    }));
    expect(none.sites).toEqual([]);
  });

  it('2. managed dir and excluded dirs are never scanned', () => {
    const deps = makeLexicalDeps({
      '/workspace/.kbengine/cache.py': 'Hero = 1\n',
      '/workspace/__pycache__/x.py': 'Hero = 1\n',
      '/workspace/node_modules/y.py': 'Hero = 1\n',
      '/workspace/.git/z.py': 'Hero = 1\n',
      '/workspace/scripts/real.py': 'Hero = 1\n'
    });
    const scan = scanRwLexicalOccurrences('Hero', deps);
    expect(scan.fileCount).toBe(1);
    expect(scan.sites.map(site => site.file)).toEqual(['/workspace/scripts/real.py']);
  });

  it('3. unreadable dir or file marks the scan incomplete', () => {
    const ok = makeLexicalDeps(
      { '/workspace/a.py': 'Hero = 1\n' },
      { failListDir: '/workspace/locked' }
    );
    expect(scanRwLexicalOccurrences('Hero', ok).incomplete).toBe(false);
    const badDir = makeLexicalDeps(
      { '/workspace/locked/g.py': 'Hero = 1\n', '/workspace/a.py': 'Hero = 2\n' },
      { failListDir: '/workspace/locked' }
    );
    expect(scanRwLexicalOccurrences('Hero', badDir).incomplete).toBe(true);
    const badFile = makeLexicalDeps(
      { '/workspace/a.py': 'Hero = 1\n', '/workspace/b.py': 'Hero = 2\n' },
      { failReadFile: '/workspace/b.py' }
    );
    const scan = scanRwLexicalOccurrences('Hero', badFile);
    expect(scan.incomplete).toBe(true);
    expect(scan.sites.map(site => site.file)).toEqual(['/workspace/a.py']);
  });

  it('4. dedupeRwSites keeps the first occurrence per file:line:character', () => {
    const input = [
      siteOf('/a.py', 0, 0, ['write']),
      siteOf('/a.py', 0, 0, ['read']),
      siteOf('/a.py', 1, 2, ['read'])
    ];
    expect(dedupeRwSites(input)).toHaveLength(2);
    expect(dedupeRwSites(input)[0].kinds).toEqual(['write']);
  });

  it('5. mergeRwSites: provider wins shared positions, lexical-only stays approximate', () => {
    const provider = [siteOf('/a.py', 0, 0, ['read'])];
    const lexical = [
      siteOf('/a.py', 0, 0, ['write']), // same position → provider truth kept
      siteOf('/b.py', 3, 4, ['write']) // lexical-only → approximate
    ];
    const merged = mergeRwSites(provider, lexical);
    expect(merged).toHaveLength(2);
    const shared = merged.find(site => site.file === '/a.py')!;
    expect(shared.approximate).toBe(false);
    expect(shared.kinds).toEqual(['read']);
    const lexicalOnly = merged.find(site => site.file === '/b.py')!;
    expect(lexicalOnly.approximate).toBe(true);
    expect(lexicalOnly.kinds).toEqual(['write']);
  });

  it('6. mergeRwSites then dedupe collapses same-position duplicates', () => {
    const provider = [siteOf('/a.py', 0, 0, ['read']), siteOf('/a.py', 0, 0, ['write'])];
    const merged = mergeRwSites(provider, []);
    expect(merged).toHaveLength(1);
    expect(merged[0].approximate).toBe(false);
  });

  it('7. command: lexical-only sites carry ~ prefix and approximate flag', async () => {
    const state = makeApi(['Hero.loadSkills()']);
    state.executeImpl.mockImplementation(async (command: string) => {
      if (command === 'vscode.executeReferenceProvider') {
        return [{ // provider only knows the in-file site
          uri: state.api.Uri.file('/workspace/hero.py'),
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } }
        }];
      }
      if (command === 'vscode.executeDocumentHighlights') {
        return [{
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } },
          kind: RW_HIGHLIGHT_READ
        }];
      }
      return undefined;
    });
    const lexicalDeps = makeLexicalDeps({
      '/workspace/hero.py': 'Hero.loadSkills()\n',
      '/workspace/other.py': 'Hero = spawn()\n'
    });
    const result = await runFindReferencesRW({ vscode: state.api, lexical: lexicalDeps });
    expect(result.noFace).toBe(false);
    expect(result.counts.read).toBe(1);
    expect(result.counts.write).toBe(1);
    const writeRow = state.picks[0].find(item => item.label.startsWith('WRITE'));
    const rows = state.picks[0].filter(item => item.target !== undefined);
    const approxRow = rows.find(item => item.label.includes('/workspace/other.py'))!;
    expect(approxRow.label.startsWith('~ ')).toBe(true);
    const providerRow = rows.find(item => item.label.includes('/workspace/hero.py'))!;
    expect(providerRow.label.startsWith('~')).toBe(false);
    expect(approxRow.target?.character).toBe(0);
    expect(writeRow).toBeDefined();
    // Provider face ran and produced the aligned row; the scan only added
    // the missing file (executed[] is intentionally not asserted — the
    // mockImplementation replaces the recording wrapper).
  });

  it('8. command: provider+lexical same position dedupes to one non-approximate row', async () => {
    const state = makeApi(['Hero.loadSkills()'], {
      extraFiles: { '/workspace/other.py': 'Hero.loadSkills()\n' }
    });
    state.executeImpl.mockImplementation(async (command: string) => {
      if (command === 'vscode.executeReferenceProvider') {
        return [{ // both files known to the provider
          uri: state.api.Uri.file('/workspace/hero.py'),
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } }
        }, {
          uri: state.api.Uri.file('/workspace/other.py'),
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } }
        }];
      }
      if (command === 'vscode.executeDocumentHighlights') {
        return [{
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } },
          kind: RW_HIGHLIGHT_READ
        }];
      }
      return undefined;
    });
    const lexicalDeps = makeLexicalDeps({
      '/workspace/hero.py': 'Hero.loadSkills()\n',
      '/workspace/other.py': 'Hero.loadSkills()\n'
    });
    const result = await runFindReferencesRW({ vscode: state.api, lexical: lexicalDeps });
    expect(result.noFace).toBe(false);
    const rows = state.picks[0].filter(item => item.target !== undefined);
    expect(rows).toHaveLength(2); // no duplicate rows for the shared positions
    for (const row of rows) {
      expect(row.label.startsWith('~')).toBe(false);
    }
    expect(result.counts.read).toBe(2);
    expect(result.counts.write).toBe(0);
  });

  it('9. command: listDir failure → incomplete scan → heading carries (scan incomplete)', async () => {
    const state = makeApi(['Hero.loadSkills()']);
    state.executeImpl.mockImplementation(async (command: string) => {
      if (command === 'vscode.executeReferenceProvider') {
        return [{
          uri: state.api.Uri.file('/workspace/hero.py'),
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } }
        }];
      }
      if (command === 'vscode.executeDocumentHighlights') {
        return [{
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } },
          kind: RW_HIGHLIGHT_READ
        }];
      }
      return undefined;
    });
    const lexicalDeps = makeLexicalDeps(
      { '/workspace/hero.py': 'Hero.loadSkills()\n', '/workspace/locked/g.py': 'Hero = 1\n' },
      { failListDir: '/workspace/locked', root: '/workspace' }
    );
    const result = await runFindReferencesRW({ vscode: state.api, lexical: lexicalDeps });
    expect(result.noFace).toBe(false);
    expect(state.capturedOptions[0].placeHolder).toContain('(scan incomplete)');
    expect(result.heading).toContain('(scan incomplete)');
  });

  it('10. command: no lexical seam → clean skip, provider face unchanged', async () => {
    const state = makeApi(['Hero.loadSkills()']);
    state.executeImpl.mockImplementation(async (command: string) => {
      if (command === 'vscode.executeReferenceProvider') {
        return [{
          uri: state.api.Uri.file('/workspace/hero.py'),
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } }
        }];
      }
      if (command === 'vscode.executeDocumentHighlights') {
        return [{
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } },
          kind: RW_HIGHLIGHT_READ
        }];
      }
      return undefined;
    });
    const result = await runFindReferencesRW({ vscode: state.api });
    expect(result.noFace).toBe(false);
    expect(result.counts.read).toBe(1);
    expect(result.heading).not.toContain('(scan incomplete)');
    const rows = state.picks[0].filter(item => item.target !== undefined);
    expect(rows).toHaveLength(1);
    expect(rows[0].label.startsWith('~')).toBe(false);
  });

  it('11. command: empty workspace root → scan skipped cleanly', async () => {
    const state = makeApi(['Hero.loadSkills()']);
    state.executeImpl.mockImplementation(async (command: string) => {
      if (command === 'vscode.executeReferenceProvider') {
        return [{
          uri: state.api.Uri.file('/workspace/hero.py'),
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } }
        }];
      }
      if (command === 'vscode.executeDocumentHighlights') {
        return [{
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } },
          kind: RW_HIGHLIGHT_READ
        }];
      }
      return undefined;
    });
    const lexicalDeps = makeLexicalDeps(
      { '/workspace/hero.py': 'Hero.loadSkills()\n' },
      { root: '' }
    );
    const result = await runFindReferencesRW({ vscode: state.api, lexical: lexicalDeps });
    expect(result.noFace).toBe(false);
    expect(result.heading).not.toContain('(scan incomplete)');
    expect(result.counts.read).toBe(1);
  });

  it('12. command: key-family face never runs the lexical scan', async () => {
    const state = makeApi(['KBEngine.globalData["hp"] = 1']);
    const lexicalDeps = makeLexicalDeps({ '/workspace/anything.py': 'hp = 1\n' });
    vi.mocked(resolveDataDictSitesAtPosition).mockResolvedValue({
      access: {
        dict: 'globalData', keySignature: 'hp', line: 0, keyStart: 20, keyEnd: 23,
        kind: 'write', valueText: '1', exprEnd: 25
      },
      ready: true,
      sites: [{
        dict: 'globalData', keySignature: 'hp', line: 0, keyStart: 20, keyEnd: 23,
        kind: 'write', valueText: '1', exprEnd: 25, file: '/workspace/hero.py'
      }]
    });
    const result = await runFindReferencesRW({ vscode: state.api, lexical: lexicalDeps });
    expect(result.noFace).toBe(false);
    expect(result.counts).toMatchObject({ write: 1, read: 1, delete: 0, total: 2 });
    const rows = state.picks[0].filter(item => item.target !== undefined);
    for (const row of rows) {
      expect(row.label.startsWith('~')).toBe(false);
    }
  });

  it('13. case-fold pin: the lexical module adds no case folding either', () => {
    const lexical = fs.readFileSync(
      path.join(__dirname, '..', 'src', 'backend', 'rwReferencesLexical.ts'), 'utf8'
    );
    expect(lexical).not.toMatch(/to(?:Lower|Upper)Case\s*\(/);
    expect(lexical).not.toMatch(/localeCompare\s*\(/);
  });
});

describe('RUST-RW-REFS-001 command: rust net channel vs lexical fallback', () => {
  /** Same in-memory-tree lexical seam as REF-RW-002's factory, local to this
   * block (that factory is closure-private). */
  function makeLexicalDepsInline(files: Record<string, string>): RwLexicalDeps {
    return {
      workspaceRoot: () => '/workspace',
      managedDirName: () => '.kbengine',
      listDir: (absPath: string) => {
        const names = new Set<string>();
        for (const filePath of Object.keys(files)) {
          if (filePath.startsWith(absPath) && filePath.length > absPath.length) {
            const rest = filePath.slice(absPath.length + 1);
            names.add(rest.includes('/') ? rest.split('/')[0] + '/' : rest);
          }
        }
        return [...names].map(name => ({
          name: name.endsWith('/') ? name.slice(0, -1) : name,
          isDir: name.endsWith('/')
        }));
      },
      readFile: (absPath: string) => {
        const text = files[absPath];
        if (text === undefined) { throw new Error('ENOENT'); }
        return text;
      }
    };
  }

  /** Fake rust-net seam over the same in-memory tree the lexical fake uses. */
  function makeRustNetDeps(files: Record<string, string>, options: {
    lookup?: () => unknown;
    failSync?: boolean;
    statVersion?: (absPath: string) => string | null;
  } = {}): RwRustNetDeps {
    return {
      workspaceRoot: () => '/workspace',
      managedDirName: () => '.kbengine',
      listDir: (absPath: string) => {
        const names = new Set<string>();
        for (const filePath of Object.keys(files)) {
          if (filePath.startsWith(absPath) && filePath.length > absPath.length) {
            const rest = filePath.slice(absPath.length + 1);
            names.add(rest.includes('/') ? rest.split('/')[0] + '/' : rest);
          }
        }
        return [...names].map(name => ({
          name: name.endsWith('/') ? name.slice(0, -1) : name,
          isDir: name.endsWith('/')
        }));
      },
      readFile: (absPath: string) => {
        const text = files[absPath];
        if (text === undefined) { throw new Error('ENOENT'); }
        return text;
      },
      statVersion: options.statVersion ?? (() => 'v1'),
      requestTopLevel: async <T,>(method: string, params?: unknown): Promise<
        { ok: true; result: T } | { ok: false; reason: string }
      > => {
        if (method === '$/kode/rwReferences/sync') {
          if (options.failSync) { return { ok: false, reason: 'server wedged' }; }
          const p = params as { files: unknown[]; removed: string[] };
          return { ok: true, result: {
            accepted: p.files.length, parsed: p.files.length, skippedUnchanged: 0,
            removed: p.removed.length, remaining: false, fileCount: p.files.length,
            occurrenceCount: 0, budgetMs: 50
          } as T };
        }
        return { ok: true, result: (options.lookup ?? (() => ({
          occurrences: [], total: 0, truncated: false, fileCount: 0, occurrenceCount: 0
        })))() as T };
      }
    };
  }

  /** Provider face: in-file Hero.read at line 0 only. */
  function stubProviderAtHero(state: ReturnType<typeof makeApi>): void {
    state.executeImpl.mockImplementation(async (command: string) => {
      if (command === 'vscode.executeReferenceProvider') {
        return [{
          uri: state.api.Uri.file('/workspace/hero.py'),
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } }
        }];
      }
      if (command === 'vscode.executeDocumentHighlights') {
        return [{
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } },
          kind: RW_HIGHLIGHT_READ
        }];
      }
      return undefined;
    });
  }

  afterEach(() => {
    resetRwRustSessionCache();
  });

  it('1. rustNet success replaces the lexical scan (seam never touched) and merges ~ sites', async () => {
    const state = makeApi(['Hero.loadSkills()']);
    stubProviderAtHero(state);
    const tree = {
      '/workspace/hero.py': 'Hero.loadSkills()\n',
      '/workspace/other.py': 'Hero = spawn()\n'
    };
    const rustNet = makeRustNetDeps(tree, {
      lookup: () => ({
        occurrences: [
          { file: '/workspace/other.py', line: 0, character: 0, symbol: 'Hero', kinds: ['write'], dual: false }
        ],
        total: 1, truncated: false, fileCount: 2, occurrenceCount: 2
      })
    });
    // Sentinel: a rustNet success must leave the TS lexical scan untouched.
    const lexicalDeps: RwLexicalDeps = {
      workspaceRoot: () => { throw new Error('lexical scan must not run when the rust net answered'); },
      listDir: () => [],
      readFile: () => { throw new Error('lexical readFile must not run'); }
    };
    const result = await runFindReferencesRW({ vscode: state.api, lexical: lexicalDeps, rustNet });
    expect(result.noFace).toBe(false);
    expect(result.counts.read).toBe(1);
    expect(result.counts.write).toBe(1);
    const rows = state.picks[0].filter(item => item.target !== undefined);
    const rustRow = rows.find(item => item.label.includes('/workspace/other.py'))!;
    expect(rustRow).toBeDefined();
    expect(rustRow.label.startsWith('~ ')).toBe(true);
    const providerRow = rows.find(item => item.label.includes('/workspace/hero.py'))!;
    expect(providerRow.label.startsWith('~')).toBe(false);
    expect(result.heading).not.toContain('(scan incomplete)');
    expect(result.heading).not.toContain('(net truncated)');
  });

  it('2. rustNet failure falls back to the TS lexical scan unchanged', async () => {
    const state = makeApi(['Hero.loadSkills()']);
    stubProviderAtHero(state);
    const rustNet = makeRustNetDeps(
      { '/workspace/other.py': 'Hero = spawn()\n' },
      { failSync: true }
    );
    const lexicalDeps = makeLexicalDepsInline({ '/workspace/other.py': 'Hero = spawn()\n' });
    const result = await runFindReferencesRW({ vscode: state.api, lexical: lexicalDeps, rustNet });
    expect(result.noFace).toBe(false);
    expect(result.counts.write).toBe(1);
    const rows = state.picks[0].filter(item => item.target !== undefined);
    const scannedRow = rows.find(item => item.label.includes('/workspace/other.py'))!;
    expect(scannedRow).toBeDefined();
    expect(scannedRow.label.startsWith('~ ')).toBe(true);
  });

  it('3. truncated lookup lands in the heading', async () => {
    const state = makeApi(['Hero.loadSkills()']);
    stubProviderAtHero(state);
    const rustNet = makeRustNetDeps(
      { '/workspace/hero.py': 'Hero.loadSkills()\n' },
      {
        lookup: () => ({
          occurrences: [
            { file: '/workspace/hero.py', line: 0, character: 0, symbol: 'Hero', kinds: ['read'], dual: false }
          ],
          total: 9, truncated: true, fileCount: 1, occurrenceCount: 9
        })
      }
    );
    const lexicalDeps: RwLexicalDeps = {
      workspaceRoot: () => { throw new Error('lexical scan must not run'); },
      listDir: () => [],
      readFile: () => ''
    };
    const result = await runFindReferencesRW({ vscode: state.api, lexical: lexicalDeps, rustNet });
    expect(result.noFace).toBe(false);
    expect(result.heading).toContain('(net truncated)');
  });

  it('4. no rustNet (gate down) → lexical scan takes the query (existing contract)', async () => {
    const state = makeApi(['Hero.loadSkills()']);
    stubProviderAtHero(state);
    const lexicalDeps = makeLexicalDepsInline({ '/workspace/other.py': 'Hero = spawn()\n' });
    const result = await runFindReferencesRW({ vscode: state.api, lexical: lexicalDeps });
    expect(result.noFace).toBe(false);
    expect(result.counts.write).toBe(1);
    const rows = state.picks[0].filter(item => item.target !== undefined);
    expect(rows.find(item => item.label.includes('/workspace/other.py'))).toBeDefined();
  });
});

describe('REF-RW-003 tree face (same data source, no QuickPick)', () => {
  /** Same provider/highlight inputs as case 8, driven through the tree face. */
  function makeGeneralApi(lines: string[]) {
    const state = makeApi(lines);
    state.executeImpl.mockImplementation(async (command: string) => {
      if (command === 'vscode.executeReferenceProvider') {
        return [{
          uri: state.api.Uri.file('/workspace/hero.py'),
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } }
        }];
      }
      if (command === 'vscode.executeDocumentHighlights') {
        return [{
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } },
          kind: RW_HIGHLIGHT_WRITE
        }];
      }
      return undefined;
    });
    return state;
  }

  it('1. tree face groups the same sites without opening a QuickPick', async () => {
    const state = makeGeneralApi(['Hero.loadSkills()']);
    const result = await runFindReferencesRW({ vscode: state.api }, 'tree');
    expect(result.noFace).toBe(false);
    expect(result.symbol).toBe('Hero');
    expect(result.counts.write).toBe(1);
    expect(state.picks).toEqual([]);
    expect(state.capturedOptions).toEqual([]);
    // The view adapter builds its rows from this flattening: one entry per
    // site with its group kind, WRITE before READ/DELETE/OTHER.
    const sites = buildRwReferenceSites(result.groups);
    expect(sites).toHaveLength(1);
    expect(sites[0].kind).toBe('write');
    expect(sites[0].site.character).toBe(0);
  });

  it('2. flattening keeps WRITE/READ/DELETE/OTHER order and drops empty groups', () => {
    const groups = {
      write: [] as RwSite[],
      read: [] as RwSite[],
      delete: [] as RwSite[],
      other: [] as RwSite[]
    };
    const site = (kinds: string[]): RwSite => ({
      file: '/workspace/hero.py',
      line: 0,
      character: 0,
      code: 'self.hp',
      kinds: kinds as never,
      dual: false
    });
    groups.read.push(site(['read']));
    groups.write.push(site(['write']));
    groups.other.push(site(['other']));
    const sites = buildRwReferenceSites(groups);
    expect(sites.map(entry => entry.kind)).toEqual(['write', 'read', 'other']);
  });

  it('3. the activation key moves with the cursor and is absent without an editor', () => {
    const editor = {
      document: { fileName: '/workspace/hero.py', version: 3 },
      selection: { active: { line: 1, character: 4 } }
    } as never;
    const atCursor = rwActivationKey(editor);
    expect(atCursor).toBe('/workspace/hero.py\u00003\u00001\u00004');
    expect(rwActivationKey({
      ...editor,
      selection: { active: { line: 1, character: 9 } }
    } as never)).not.toBe(atCursor);
    expect(rwActivationKey({ document: { fileName: 'x', version: 1 } } as never)).toBe(
      'x\u00001\u00000\u00000'
    );
    expect(rwActivationKey(undefined)).toBeUndefined();
  });
});

describe('rwSymbolAt caret boundary (RWREFS-BOUNDARY-001)', () => {
  it('returns the word whose end column the caret sits on (double-click caret)', () => {
    // Double-clicking the heading word leaves the caret on the exclusive end
    // column, which plain containment misses.
    expect(rwSymbolAt('class Functor:', 12)).toBe('Functor');
    expect(rwSymbolAt('hp = 1', 2)).toBe('hp');
    expect(rwSymbolAt('self.hp += 1', 7)).toBe('hp');
  });

  it('still returns a word whose start column the caret sits on', () => {
    expect(rwSymbolAt('class Functor:', 6)).toBe('Functor');
    expect(rwSymbolAt('class Functor:', 7)).toBe('Functor');
  });

  it('keeps a caret strictly inside whitespace on no word', () => {
    // A single space is also the word's end boundary (covered above); to exercise
    // the "no trigger between words" contract the caret must sit strictly inside a
    // whitespace gap that is not any word's start or end column.
    expect(rwSymbolAt('hp  x', 3)).toBeNull();
    expect(rwSymbolAt('', 0)).toBeNull();
    expect(rwSymbolAt('  hp', 0)).toBeNull();
    expect(rwSymbolAt('  hp', 1)).toBeNull();
  });

  it('takes the end-fallback only when no word begins at the caret', () => {
    // A word's end boundary followed by punctuation/operator belongs to that word
    // (the double-click case), because nothing begins there. A caret on a token's
    // start column still resolves that token by containment.
    expect(rwSymbolAt('a=', 1)).toBe('a');
    expect(rwSymbolAt(' x', 1)).toBe('x');
  });

  it('resolves non-ASCII and digit identifiers at either boundary', () => {
    expect(rwSymbolAt('境界 = 2', 0)).toBe('境界');
    expect(rwSymbolAt('境界 = 2', 2)).toBe('境界');
    expect(rwSymbolAt('self.hp2 = 1', 8)).toBe('hp2');
  });
});
