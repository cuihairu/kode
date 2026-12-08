import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { loadDemoGameTemplateEntries } from '../src/demoGameTemplate';
import { planProjectCreation } from '../src/backend/projectTemplate';
import { identifyProjectLayout } from '../src/projectImport';

// DEMO-GAME-006: demo game template load contract. The template is the single
// source of truth; tests/demoGameTemplate.test.ts locks its INTERNAL
// consistency (entities.xml registry <-> entity_defs on disk, declared script
// faces, module accounting) so the template must stand on its own without any
// fixture comparison. The fixture mirror tests/fixtures/kbengine-demo-assets is
// a stale superset snapshot kept only for the training-asset suites; the gate
// no longer compares bytes across the two (that forced a two-sided manual copy
// on every template edit).

const REPO_ROOT = path.resolve(__dirname, '..');
const TEMPLATE_ROOT = path.join(REPO_ROOT, 'templates', 'assets');
const FIXTURE_ROOT = path.join(REPO_ROOT, 'tests', 'fixtures', 'kbengine-demo-assets');

const loadTemplateFiles = (): Map<string, string> =>
  new Map(
    loadDemoGameTemplateEntries(TEMPLATE_ROOT)
      .filter((entry): entry is Extract<typeof entry, { kind: 'file' }> => entry.kind === 'file')
      .map(entry => [entry.relativePath, entry.content])
  );

const DEFS_DIR = 'scripts/entity_defs';
const SCRIPT_FACE_DIRS = ['base', 'cell', 'client', 'bots'];
// kbemain is the boot singleton and monster_ai a shared helper, not entity faces.
const NON_ENTITY_MODULE_NAMES = new Set(['kbemain', 'monster_ai']);

/** Registry entity names: <Entity has...> entries only (root/Types filtered out). */
const parseEntityRegistry = (xml: string): string[] => {
  const withoutComments = xml.replace(/<!--[\s\S]*?-->/g, '');
  const names: string[] = [];
  for (const match of withoutComments.matchAll(/<([A-Za-z_][A-Za-z0-9_]*)\b[^>]*>/g)) {
    if (/\bhas(Base|Cell|Client)=/.test(match[0])) {
      names.push(match[1]);
    }
  }
  return names;
};

/** Names of the entity_defs/*.def files directly under scripts/entity_defs. */
const entityDefNames = (files: Map<string, string>): string[] =>
  [...files.keys()]
    .filter(
      p =>
        p.startsWith(`${DEFS_DIR}/`) && p.endsWith('.def') && !p.includes('/', DEFS_DIR.length + 1)
    )
    .map(p => p.slice(DEFS_DIR.length + 1, -'.def'.length));

/** Module names (entity or helper) that ship a .py/.pyi under a script face dir. */
const scriptFaceModuleNames = (files: Map<string, string>): Set<string> =>
  new Set(
    [...files.keys()]
      .map(p => p.match(/^scripts\/(?:base|cell|client|bots)\/([^/]+)\.(?:py|pyi)$/))
      .filter((m): m is RegExpMatchArray => Boolean(m))
      .map(m => m[1])
  );

describe('demo game template loader (DEMO-GAME-006)', () => {
  it('reads the real template dir into deterministic entries (directories parents-first, unique paths)', () => {
    const entries = loadDemoGameTemplateEntries(TEMPLATE_ROOT);
    expect(entries.length).toBeGreaterThan(80);
    const relatives = entries.map(entry => entry.relativePath);
    // 相对路径唯一;目录条目父先于子(落盘侧 mkdir 依赖此序,与最小清单同性质)
    expect(new Set(relatives).size).toBe(relatives.length);
    for (const relative of relatives) {
      const parentDir = path.posix.dirname(relative);
      if (parentDir !== '.') {
        expect(relatives.indexOf(parentDir)).toBeLessThan(relatives.indexOf(relative));
      }
    }
    // 两种条目都在场;文件内容非空
    const files = entries.filter(entry => entry.kind === 'file');
    expect(entries.length - files.length).toBeGreaterThan(10);
    for (const file of files) {
      expect(file.content.length).toBeGreaterThan(0);
    }
  });

  it('carries the full game surface: world/combat/bots faces and engine entry dirs', () => {
    const relatives = [...loadTemplateFiles().keys()];
    const mustHave = [
      'scripts/entities.xml',
      'scripts/entity_defs/Account.def',
      'scripts/entity_defs/Avatar.def',
      'scripts/entity_defs/Monster.def',
      'scripts/entity_defs/Space.def',
      'scripts/entity_defs/Spaces.def',
      'scripts/entity_defs/types.xml',
      'scripts/entity_defs/components/Inventory.def',
      'scripts/entity_defs/interfaces/ROLE.def',
      'scripts/base/Account.py',
      'scripts/base/Avatar.py',
      'scripts/cell/Avatar.py',
      'scripts/cell/Monster.py',
      'scripts/cell/Space.py',
      'scripts/cell/monster_ai.py',
      'scripts/bots/Account.py',
      'scripts/bots/Avatar.py',
      'scripts/client/Avatar.py',
      'scripts/common/DemoConsts.py',
      'scripts/common/KBEDebug.py',
      'scripts/user_type/POSITION_DATA.py',
      'scripts/user_type/SKILL_SLOT_DATA.py',
      'scripts/user_type/ITEM_INFO_LIST.py',
      'res/server/kbengine.xml',
      'res/server/server_errors.xml',
      'start_server.sh',
      'start_bots.sh'
    ];
    for (const key of mustHave) {
      expect(relatives).toContain(key);
    }
  });

  it('excludes the navigation-test assets: Training/Elite entities, training mixins, test harness', () => {
    const relatives = [...loadTemplateFiles().keys()];
    // DEMO-GAME-021: the template ships its own cultivation-demo README.md, so
    // the ban is content-level: the fixture's navigation-test doc (navigation
    // cases / play_demo walkthrough) must not leak into the template.
    const banned = ['Training', 'Elite', 'common/training/', 'navigation-cases', 'play_demo', '.vscode/'];
    for (const marker of banned) {
      expect(relatives.some(p => p.includes(marker)), `template must not carry ${marker}`).toBe(false);
    }
    const templateReadme = loadTemplateFiles().get('README.md') ?? '';
    expect(templateReadme).toContain('cultivation demo assets');
    expect(templateReadme).not.toMatch(/navigation-cases|play_demo/);
  });
});

describe('demo game template internal consistency (single-source lock)', () => {
  // The template must stand on its own: these invariants do not read the
  // fixture at all, so editing a template file can never break a cross-tree
  // comparison -- the gate now locks the template's own coherence.
  it('entities.xml registers exactly the entity_defs on disk (registry <-> defs closed set)', () => {
    const files = loadTemplateFiles();
    const registry = files.get('scripts/entities.xml') ?? '';
    const registered = parseEntityRegistry(registry);
    // no duplicate registry entries, and no training/elite entity leaked back in
    expect(registered.length).toBeGreaterThan(0);
    expect(new Set(registered).size).toBe(registered.length);
    expect(registered.some(name => /Training|Elite/.test(name))).toBe(false);

    const defNames = entityDefNames(files);
    expect(defNames.length).toBeGreaterThan(0);
    // every registered entity has a def, and every entity_defs/*.def is
    // registered -- the two sets are exactly equal (no orphans, no dangling).
    for (const name of registered) {
      expect(defNames, `registered ${name} must have scripts/entity_defs/${name}.def`).toContain(name);
    }
    for (const name of defNames) {
      expect(registered, `scripts/entity_defs/${name}.def is not registered in entities.xml`).toContain(name);
    }
  });

  it('every registered entity ships a script face and every script module is accounted for', () => {
    const files = loadTemplateFiles();
    const registered = new Set(parseEntityRegistry(files.get('scripts/entities.xml') ?? ''));
    const moduleNames = scriptFaceModuleNames(files);
    // kbemain is the boot singleton and monster_ai a shared helper; both are
    // legitimate non-entity modules.
    const faceEntityNames = new Set([...moduleNames].filter(name => !NON_ENTITY_MODULE_NAMES.has(name)));

    // every registered entity has at least one base/cell/client/bots module
    for (const name of registered) {
      expect(faceEntityNames, `registered ${name} must ship a base/cell/client/bots .py`).toContain(name);
    }
    // every entity-facing module is a registered entity, an interface, or a
    // component -- nothing orphaned in the script faces.
    const interfaceNames = new Set(
      [...files.keys()]
        .filter(p => p.startsWith(`${DEFS_DIR}/interfaces/`) && p.endsWith('.def'))
        .map(p => p.slice(`${DEFS_DIR}/interfaces/`.length, -'.def'.length))
    );
    const componentNames = new Set(
      [...files.keys()]
        .filter(p => p.startsWith(`${DEFS_DIR}/components/`) && p.endsWith('.def'))
        .map(p => p.slice(`${DEFS_DIR}/components/`.length, -'.def'.length))
    );
    for (const name of faceEntityNames) {
      const accounted =
        registered.has(name) || interfaceNames.has(name) || componentNames.has(name);
      expect(accounted, `script module ${name} is neither an entity, an interface, nor a component`).toBe(true);
    }
  });
});

describe('demo game template mirror ledger (the fixture is a stale superset snapshot)', () => {
  it('every template file still has a mirror counterpart (mirror never falls behind the template)', () => {
    // Superset-direction gate only: it checks that the mirror keeps every file
    // the template has, so the training-asset suites that still read the mirror
    // can rely on the game-subset files. It does NOT compare bytes -- editing a
    // template file (the common case) no longer forces a manual copy into the
    // fixture; the template is authoritative and the mirror is a snapshot.
    for (const relativePath of loadTemplateFiles().keys()) {
      expect(
        fs.existsSync(path.join(FIXTURE_ROOT, relativePath)),
        `template file has no mirror counterpart: ${relativePath}`
      ).toBe(true);
    }
  });

  it('the mirror still carries the whole game subset (containment ledger)', () => {
    // 排除账本:导航测试资产(Training/Elite 实体与 mixin、navigation-cases、
    // play_demo、README)与 .vscode 工程设置(脚手架不写它,避免与既有
    // settings.json 冲突)。除账本外,夹具文件必须在模板里有同名拷贝。
    const excluded = (relativePath: string): boolean =>
      relativePath === 'README.md' ||
      relativePath === 'navigation-cases.json' ||
      relativePath === 'play_demo.py' ||
      relativePath === 'scripts/entity_defs/Critical.def' ||
      relativePath === 'scripts/entity_defs/interfaces/TRAINING_ACTOR.def' ||
      relativePath.startsWith('.vscode/') ||
      relativePath.includes('Training') ||
      relativePath.includes('Elite') ||
      relativePath.startsWith('scripts/common/training/');
    const templateFiles = loadTemplateFiles();
    const walk = (dirPath: string, relativeDir: string): void => {
      for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
        const relativePath = relativeDir === '' ? entry.name : `${relativeDir}/${entry.name}`;
        if (entry.isDirectory()) {
          walk(path.join(dirPath, entry.name), relativePath);
        } else if (!excluded(relativePath)) {
          expect(templateFiles.has(relativePath), `mirror file missing from template: ${relativePath}`).toBe(true);
        }
      }
    };
    walk(FIXTURE_ROOT, '');
  });
});

describe('demo game template plan integration (DEMO-GAME-006)', () => {
  it('plans exact absolute paths and surfaces conflicts on existing files', () => {
    const entries = loadDemoGameTemplateEntries(TEMPLATE_ROOT);
    const plan = planProjectCreation(
      '/ws/occupied',
      { exists: candidate => candidate === path.join('/ws/occupied', 'scripts', 'entities.xml') },
      entries
    );
    expect(plan.entries).toHaveLength(entries.length);
    expect(plan.conflicts.map(conflict => conflict.absolutePath)).toEqual([
      path.join('/ws/occupied', 'scripts', 'entities.xml')
    ]);
  });

  it('a materialized demo template is recognized by identifyProjectLayout on all three asset faces', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-demo-template-'));
    try {
      for (const entry of loadDemoGameTemplateEntries(TEMPLATE_ROOT)) {
        if (entry.kind !== 'file') {
          continue;
        }
        const target = path.join(base, entry.relativePath);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, entry.content, 'utf8');
      }
      const identification = identifyProjectLayout(base);
      expect(identification.entitiesXml).toBe(path.join(base, 'scripts', 'entities.xml'));
      expect(identification.entityDefsRoot).toBe(path.join(base, 'scripts', 'entity_defs'));
      expect(identification.scriptsRoot).toBe(path.join(base, 'scripts'));
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});
