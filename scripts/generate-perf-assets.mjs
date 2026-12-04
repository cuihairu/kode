#!/usr/bin/env node
// The PR1 perf-baseline test asset generator (docs/review/2026-10-22 section 2.3).
//
// Usage:
//   node scripts/generate-perf-assets.mjs [--out DIR] [--large-files N] [--preset S|M|L|XL] [--keep]
//
// Scenarios (one-to-one with the review baseline matrix):
//   small        a small project: the behavior-correctness criteria
//   large        a tens-of-thousands source-file simulation (.py, default 30000, tunable via --large-files/--preset)
//   multi-root   three mutually independent asset roots holding a same-named entity (Avatar) and a same-named Python class (Inventory)
//   big-py       one huge Python file (local-variable inference/Definition pressure)
//   def-heavy    many .def files + entities.xml/types.xml/alias.xml
//   noise        .git/build/third_party noise directories included (the exclusion-scan criteria)
//
// RUST-019 tiers (a preset only changes the generated file count of the large scenario):
//   S=200  M=2000  L=10000  XL=50000 (XRoot = the multi-root scenario, tier-independent)
//   the default 30000 is a covering superset of L (the v02Baseline bench uses the same parameters).
//
// Output content is deterministic (no randomness) — repeated runs with the same parameters match; by default it prints a per-scenario
// summary of file counts + sizes + symbol counts (.py class/def and .def methods).
// An existing directory is deleted and rebuilt first, keeping runs repeatable.

import { cpus } from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
function argValue(name, fallback) {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
}
const flagOn = name => args.includes(name);

const PRESET_LARGE_FILES = { S: 200, M: 2000, L: 10000, XL: 50000 };
const presetRaw = argValue('--preset', '');
const preset = presetRaw.toUpperCase();
if (presetRaw && !(preset in PRESET_LARGE_FILES)) {
  console.error(`unknown preset '${presetRaw}' (expected S|M|L|XL)`);
  process.exit(2);
}

const outRoot = path.resolve(argValue('--out', '.perf-assets'));
const largeFileCount = Number(
  argValue('--large-files', preset ? String(PRESET_LARGE_FILES[preset]) : '30000')
);
const keepExisting = flagOn('--keep');

const PY_SCAN_EXCLUDED_DIRS = new Set(['.git', 'build', 'third_party', '__pycache__']);

function writeFileSyncp(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function rmdirForceSafe(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

/** The KBEngine asset tree skeleton: scripts/{entity_defs,base,cell} + entities/types/alias.xml */
function scaffoldAssetRoot(root, { entity = 'Avatar' } = {}) {
  const scripts = path.join(root, 'scripts');
  writeFileSyncp(path.join(scripts, 'entities.xml'),
    `<root>\n  <${entity} config="kbengine_${entity.toLowerCase()}_defaults"/>\n</root>\n`);
  writeFileSyncp(path.join(scripts, 'types.xml'),
    '<root>\n  <JSONDATA type="UINT32"/>\n</root>\n');
  writeFileSyncp(path.join(root, 'scripts', 'entity_defs', 'alias.xml'),
    '<root>\n  <BOOL_LIST type="ARRAY" of="BOOL"/>\n</root>\n');
}

function defContent(entity, methodCount) {
  const methods = [];
  for (let i = 0; i < methodCount; i += 1) {
    methods.push(`    <onRpc${i} args="UInt32"/>`);
  }
  return `<root>\n  <Properties>\n    <hp type="UINT32" flags="BASE"/>\n  </Properties>\n`
    + `  <BaseMethods>\n${methods.join('\n')}\n  </BaseMethods>\n</root>\n`;
}

function pyModuleContent(name, classCount = 1, methodCount = 4) {
  const classes = [];
  for (let c = 0; c < classCount; c += 1) {
    const methods = [];
    for (let m = 0; m < methodCount; m += 1) {
      methods.push(`    def method_${m}(self):\n        return ${m}\n`);
    }
    classes.push(`class ${name}_${c}:\n${methods.join('')}`);
  }
  return classes.join('\n') + '\n';
}

const scenarios = {
  small(root) {
    scaffoldAssetRoot(root);
    writeFileSyncp(path.join(root, 'scripts/entity_defs/Avatar.def'), defContent('Avatar', 3));
    writeFileSyncp(path.join(root, 'scripts/entity_defs/Monster.def'), defContent('Monster', 2));
    writeFileSyncp(path.join(root, 'scripts/base/Avatar.py'),
      'class Avatar:\n    def onTimer(self):\n        return 0\n');
    writeFileSyncp(path.join(root, 'scripts/cell/Monster.py'),
      'class Monster:\n    def patrol(self):\n        return 1\n');
  },

  large(root) {
    scaffoldAssetRoot(root);
    writeFileSyncp(path.join(root, 'scripts/entity_defs/Avatar.def'), defContent('Avatar', 4));
    writeFileSyncp(path.join(root, 'scripts/base/Avatar.py'),
      'class Avatar:\n    def onEnterWorld(self):\n        return 0\n');
    // Tens-of-thousands simulation: small files with 1 class and 2 methods per module; directory tiering keeps any single directory's listing shallow
    for (let i = 0; i < largeFileCount; i += 1) {
      const shard = `m${Math.floor(i / 500)}`;
      writeFileSyncp(
        path.join(root, 'scripts/base/gen', shard, `Gen${i}.py`),
        pyModuleContent(`Gen${i}`, 1, 2)
      );
    }
  },

  'multi-root'(root) {
    // Three independent asset roots: the same-named entity Avatar and the same-named class Inventory, with per-root content distinguishable
    for (const name of ['root_a', 'root_b', 'root_c']) {
      const sub = path.join(root, name);
      scaffoldAssetRoot(sub);
      writeFileSyncp(path.join(sub, 'scripts/entity_defs/Avatar.def'), defContent(`Avatar_${name}`, 2));
      writeFileSyncp(path.join(sub, 'scripts/base/Avatar.py'),
        `class Avatar:\n    def home_of(self):\n        return '${name}'\n`
        + `class Inventory:\n    def size(self):\n        return 1\n`);
      writeFileSyncp(path.join(sub, 'scripts/cell/Inventory.py'),
        `class Inventory:\n    def clear(self):\n        return '${name}'\n`);
    }
  },

  'big-py'(root) {
    scaffoldAssetRoot(root);
    writeFileSyncp(path.join(root, 'scripts/entity_defs/BigEntity.def'), defContent('BigEntity', 8));
    // One huge single file: 8000 assignments + 8000 methods (the worst path for upward local-variable inference)
    const lines = ['class BigEntity:'];
    for (let i = 0; i < 8000; i += 1) {
      lines.push(`    def handler_${i}(self, arg):`);
      lines.push(`        data_${i} = loader.fetch(${i})`);
      lines.push(`        return data_${i}`);
    }
    writeFileSyncp(path.join(root, 'scripts/cell/BigEntity.py'), lines.join('\n') + '\n');
  },

  'def-heavy'(root) {
    scaffoldAssetRoot(root);
    // 1200 .def files + 40 variant directory sets of entities/types/alias
    for (let i = 0; i < 1200; i += 1) {
      writeFileSyncp(
        path.join(root, 'scripts/entity_defs', `Unit${i}.def`),
        defContent(`Unit${i}`, 6)
      );
    }
    for (let i = 0; i < 40; i += 1) {
      const sub = path.join(root, 'scripts', `space${i}`);
      writeFileSyncp(path.join(sub, 'entities.xml'), `<root><Unit${i}/></root>\n`);
      writeFileSyncp(path.join(sub, 'types.xml'),
        `<root><TYPE_${i} type="UINT64"/></root>\n`);
      writeFileSyncp(path.join(sub, 'entity_defs', 'alias.xml'),
        `<root><ALIAS_${i} type="ARRAY" of="UINT8"/></root>\n`);
    }
  },

  noise(root) {
    scaffoldAssetRoot(root);
    writeFileSyncp(path.join(root, 'scripts/entity_defs/Avatar.def'), defContent('Avatar', 2));
    writeFileSyncp(path.join(root, 'scripts/base/Avatar.py'),
      'class Avatar:\n    def hello(self):\n        return 0\n');
    // The exclusion-scan criteria: these directories must be excluded by PY_SCAN_EXCLUDE and stay out of the index
    writeFileSyncp(path.join(root, '.git/objects/pack', 'pack.idx'), 'binary-ish\n');
    for (let i = 0; i < 200; i += 1) {
      writeFileSyncp(path.join(root, 'build/obj', `Obj${i}.py`), pyModuleContent(`Obj${i}`, 1, 2));
      writeFileSyncp(path.join(root, 'third_party/lib', `Lib${i}.py`), pyModuleContent(`Lib${i}`, 1, 2));
    }
  },

  // RUST-020 adversarial samples: deep inheritance/cyclic aliases/truncated XML/non-ASCII paths/symbol conflicts
  adversarial(root) {
    scaffoldAssetRoot(root);
    // Deep inheritance: a def Parent chain Chain50->...->Chain0 (51 levels) + an isomorphic py inheritance chain
    for (let i = 0; i <= 50; i += 1) {
      const parent = i === 0 ? '' : `\n  <Parent>Chain${i - 1}</Parent>`;
      writeFileSyncp(
        path.join(root, 'scripts/entity_defs', `Chain${i}.def`),
        `<root>${parent}\n  <Properties>\n    <depth type="UINT32" flags="BASE"/>\n  </Properties>\n</root>\n`
      );
    }
    const pyChain = [];
    for (let i = 0; i <= 50; i += 1) {
      pyChain.push(`class Chain${i}${i === 0 ? '' : `(Chain${i - 1})`}:\n    def depth_of(self):\n        return ${i}\n`);
    }
    writeFileSyncp(path.join(root, 'scripts/base/deepchain.py'), pyChain.join(''));
    // Cyclic aliases: a type ring (TYPE_A<->TYPE_B) and a Parent ring (LoopA<->LoopB, the visited-truncation criteria)
    writeFileSyncp(path.join(root, 'scripts/entity_defs/circular_alias.xml'),
      '<root>\n  <TYPE_A type="ARRAY" of="TYPE_B"/>\n  <TYPE_B type="ARRAY" of="TYPE_A"/>\n</root>\n');
    writeFileSyncp(path.join(root, 'scripts/entity_defs/LoopA.def'),
      '<root>\n  <Parent>LoopB</Parent>\n</root>\n');
    writeFileSyncp(path.join(root, 'scripts/entity_defs/LoopB.def'),
      '<root>\n  <Parent>LoopA</Parent>\n</root>\n');
    // Truncated XML: a truncated def and a truncated entities (the fault-tolerant parsing must neither crash nor hang)
    writeFileSyncp(path.join(root, 'scripts/entity_defs/Truncated.def'),
      '<root>\n  <Properties>\n    <hp type="UINT32" flags="BASE"/>\n  <BaseMethods>\n    <onPartial args="UInt32"/>\n');
    writeFileSyncp(path.join(root, 'scripts/broken_entities.xml'),
      '<root>\n  <Avatar config="kbengine_avatar_defaults"/>\n  <Mon');
    // Non-ASCII paths: CJK directory/file names with valid class content
    writeFileSyncp(path.join(root, 'scripts/base/怪物/武器库/宝剑.py'),
      'class 宝剑:\n    def 挥舞(self):\n        return \'swish\'\n');
    // Symbol conflicts: the same class name in base/cell with different bodies (two implementations of the same-named Avatar)
    writeFileSyncp(path.join(root, 'scripts/base/Avatar.py'),
      'class Avatar:\n    def base_only(self):\n        return \'base\'\n');
    writeFileSyncp(path.join(root, 'scripts/cell/Avatar.py'),
      'class Avatar:\n    def cell_only(self):\n        return \'cell\'\n');
  }
};

const parent = outRoot;
if (!keepExisting) {
  rmdirForceSafe(parent);
}
fs.mkdirSync(parent, { recursive: true });

/** Scenario stats: file count/total bytes/py symbols (class/def)/def method count (RUST-019's attached stats criteria) */
function scenarioStats(root) {
  let files = 0;
  let bytes = 0;
  let pyClasses = 0;
  let pyDefs = 0;
  let defMethods = 0;
  const walk = dir => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        files += 1;
        const content = fs.readFileSync(full, 'utf8');
        bytes += Buffer.byteLength(content, 'utf8');
        if (entry.name.endsWith('.py')) {
          pyClasses += (content.match(/^class /gm) ?? []).length;
          pyDefs += (content.match(/^\s+def /gm) ?? []).length;
        } else if (entry.name.endsWith('.def')) {
          defMethods += (content.match(/<onRpc/g) ?? []).length;
        }
      }
    }
  };
  walk(root);
  return { files, bytes, pyClasses, pyDefs, defMethods };
}

const onlyScenario = argValue('--only', '');
for (const [name, build] of Object.entries(scenarios)) {
  if (onlyScenario && name !== onlyScenario) {
    continue;
  }
  const target = path.join(parent, name);
  if (fs.existsSync(target)) {
    rmdirForceSafe(target);
  }
  build(target);
  const stats = scenarioStats(target);
  const kib = (stats.bytes / 1024).toFixed(1);
  console.log(
    `${name.padEnd(10)} ${String(stats.files).padStart(7)} files ${kib.padStart(10)} KiB`
    + ` py-class=${stats.pyClasses} py-def=${stats.pyDefs} def-method=${stats.defMethods}`
    + ` -> ${target}`
  );
}
console.log(`cpus=${cpus().length} largeFiles=${largeFileCount}${preset ? ` preset=${preset}` : ''}`);
