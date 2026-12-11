/**
 * NAV-REAL-001 node-side runner.
 *
 *   node tests/perf/realNavBurst.runner.cjs
 *
 * Builds a large KBEngine workspace (identical fixture shape to the old fake
 * repro), launches the LOCAL VS Code in an isolated extension host, runs
 * realNavBurst.suite.cjs, then prints the measured F12 latencies.
 * No user interaction, no VSIX install, repeatable.
 *
 * Env: KODE_NAV_FILES (default 2000), KODE_NAV_ASSIGN (default 300),
 *      KODE_NAV_BURST (default 10), KODE_NAV_JUMPLOG (0 = off),
 *      KODE_NAV_CODELENS (0 = off), KODE_NAV_KEEP=1 keeps fixture,
 *      KODE_NAV_INVMRO_MAX (invMro per-request ceiling, default 1008),
 *      KODE_NAV_RESCANS=N forces N full re-scans before COLD (IDXRECON-14 backlog A/B),
 *      KODE_NAV_TRACE=1 adds sub-ms boot marks to the jump log (cold attribution),
 *      KODE_NAV_SKIP_PYCOLD=1 skips the PYCOLD probe (keeps the scan backlog for the first press),
 *      KODE_NAV_BACKEND=ts|rust pins kbengine.core.backend for the whole run (IDXRECON-19 dual-track
 *      A/B; rust needs a built kode-server under target/{debug,release}),
 *      KODE_VSCODE_EXE (override local VS Code path), KODE_VSCODE_VERSION (download fallback).
 *
 * Real-machine pitfalls built in (see realNavBurst.README.md):
 *  - ELECTRON_RUN_AS_NODE / NODE_OPTIONS are stripped before launch, otherwise
 *    Code.exe starts in node mode and extensionHost/shared-process die with code 5;
 *  - the local install is reused when present (Windows install path or
 *    KODE_VSCODE_EXE); otherwise the matching standalone build is downloaded for
 *    the HOST platform (win32-x64 on Windows, linux-x64 on CI) and reused across
 *    runs so a cold machine need not finish the download inside the test timeout;
 *  - in a virtual (Xvfb) session the packaged code binary is started with
 *    --no-sandbox (it refuses the setuid sandbox there).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { runTests, downloadAndUnzipVSCode } = require('@vscode/test-electron');

const REPO = path.resolve(__dirname, '..', '..');
const FILES = Number(process.env.KODE_NAV_FILES || '2000');
const ASSIGN = Number(process.env.KODE_NAV_ASSIGN || '300');
const BURST = Number(process.env.KODE_NAV_BURST || '10');
const TMP = path.join(os.tmpdir(), 'kode-nav-real');
const ROOT = path.join(TMP, 'large');
const OUT = path.join(TMP, 'result.json');
const VSC_VERSION = process.env.KODE_VSCODE_VERSION || '1.141.0';
const USER_DATA = path.join(TMP, 'user-data');
const EXT_DIR = path.join(TMP, 'extensions');
// IDXRECON-19 dual-track A/B: '' = leave kbengine.core.backend at its default.
const BACKEND = process.env.KODE_NAV_BACKEND || '';
if (BACKEND && BACKEND !== 'ts' && BACKEND !== 'rust') {
  throw new Error('KODE_NAV_BACKEND must be ts|rust: ' + BACKEND);
}

const write = (rel, content) => {
  const t = path.join(ROOT, ...rel.split('/'));
  fs.mkdirSync(path.dirname(t), { recursive: true });
  fs.writeFileSync(t, content, 'utf8');
};

// Heavy jump target: many methods on an inherited chain, so that opening the
// target page triggers a full CodeLens sweep (MroChain resolves per method)
// just like the user's real item_base.py does.
function buildItemBase() {
  const lines = ['class TItemInfoMeta(type):', '    meta_tag = "item"', ''];
  lines.push('class TItemInfoDict(dict):', '    def keys2(self):', '        return list(self.keys())', '');
  lines.push('class TItemInfoBase(TItemInfoDict, metaclass=TItemInfoMeta):');
  const methods = ['getItemID', 'getName', 'getCount', 'getLevel', 'getBind', 'getQuality',
    'getExpire', 'getOwner', 'getFlags', 'getExtra', 'isBound', 'isExpired', 'summary',
    'asDict', 'copy2', 'merge', 'diff', 'validate', 'migrate', 'clone'];
  for (const m of methods) {
    lines.push(`    def ${m}(self${m === 'merge' || m === 'diff' ? ', other' : ''}):`);
    lines.push(m === 'getItemID' ? '        return self["itemId"]' : '        return self.get("' + m + '")');
    lines.push('');
  }
  return lines.join('\n');
}

function buildFixture() {
  write('scripts/entity_defs/Avatar.def', [
    '<root>', '  <Properties>', '    <equipPlusList>',
    '      <Type> ITEMINFO_LIST </Type>', '    </equipPlusList>',
    '  </Properties>', '</root>'].join('\n'));
  write('scripts/base/Avatar.py', [
    'class Avatar:', '    def onClientEnabled(self, entityCall):', '        pass', '',
    '    def useEquip(self, uuid):', '        equipInfo = self.equipPlusList.get(uuid)',
    '        equipInfo.getItemID()'].join('\n'));
  const itemTypes = [
    '  <ITEM_INFO>', '    FIXED_DICT', '    <Properties>',
    '      <uuid><Type> UINT64 </Type></uuid>', '      <itemId><Type> UINT32 </Type></itemId>',
    '    </Properties>', '    <implementedBy> ITEM_INFO_IMPL.item_inst </implementedBy>', '  </ITEM_INFO>',
    '  <ITEMINFO_LIST>', '    FIXED_DICT', '    <Properties>', '      <values>',
    '        <Type>', '          ARRAY <of> ITEM_INFO </of>', '        </Type>', '      </values>',
    '    </Properties>', '    <implementedBy> ITEM_INFO_LIST.item_info_list_inst </implementedBy>',
    '  </ITEMINFO_LIST>'].join('\n');
  const typesPath = path.join(ROOT, 'scripts', 'entity_defs', 'types.xml');
  const existing = fs.existsSync(typesPath) ? fs.readFileSync(typesPath, 'utf8') : '<root>\n</root>';
  fs.writeFileSync(typesPath, existing.replace(/<\/root>\s*$/, itemTypes + '\n</root>\n'), 'utf8');
  write('scripts/common/item_base.py', buildItemBase());
  // Realistic jump target weight: the user's real project target files carry
  // deep inheritance + dozens of methods, so every re-open of the jumped-to
  // page re-runs ALL CodeLens providers (MroChain resolves per method) and the
  // work accumulates when the user loops F12 -> close -> F12 rapidly.
  write('scripts/common/item_ext.py', [
    'from common.item_base import TItemInfoBase', '',
    'class TItemInfoExt(TItemInfoBase):',
    '    def getExtValue(self, key):',
    '        return self.get(key)', '',
    '    def setExtValue(self, key, value):',
    '        self[key] = value', '',
    '    def extSummary(self):',
    '        return dict(self)'].join('\n'));
  write('scripts/user_type/ITEM_INFO_IMPL.py', [
    'from common.item_base import TItemInfoBase', '', '',
    'class ITEM_INFO_PICKLER:', '    def createObjFromDict(self, dictData):', '        return TItemInfo(dictData)', '',
    '    def getDictFromObj(self, obj):', '        return obj.asDict()', '',
    '    def isSameType(self, obj):', '        return isinstance(obj, TItemInfo)', '', '',
    'class TItemInfo(TItemInfoBase, dict):', '    def asDict(self):', '        return dict(self)', '', '',
    'item_inst = ITEM_INFO_PICKLER()'].join('\n'));
  write('scripts/user_type/ITEM_INFO_LIST.py', [
    'class ITEM_INFO_LIST_PICKLER:', '    def createObjFromDict(self, dictData):',
    '        inst = TItemInfoList()', '        inst.createFromDict(dictData)', '        return inst', '',
    '    def getDictFromObj(self, obj):', '        return obj.asDict()', '',
    '    def isSameType(self, obj):', '        return isinstance(obj, TItemInfoList)', '', '',
    'class TItemInfoList(dict):', '    def asDict(self):', '        return {"values": list(self.values())}', '',
    '    def createFromDict(self, dictData):', '        for data in dictData["values"]:',
    '            self[data["uuid"]] = data', '        return self', '', '',
    'item_info_list_inst = ITEM_INFO_LIST_PICKLER()'].join('\n'));
  for (let i = 0; i < ASSIGN; i++) {
    write(`scripts/common/inst/Inst${i}.py`,
      `from user_type.ITEM_INFO_IMPL import ITEM_INFO_PICKLER\ng_inst${i} = ITEM_INFO_PICKLER()\n`);
  }
  // Workspace settings: jump log on by default (KODE_NAV_JUMPLOG=0 turns it off
  // to separate OutputChannel logging I/O cost from core stall cost);
  // editor.codeLens follows KODE_NAV_CODELENS (0 = off) to A/B whether the
  // CodeLens providers computed on the jumped-to page hold up the F12 command.
  const jumpLog = process.env.KODE_NAV_JUMPLOG !== '0';
  const codeLens = process.env.KODE_NAV_CODELENS !== '0';
  const settings = {
    'kbengine.jumpLog': jumpLog,
    'editor.codeLens': codeLens,
    'kbengine.showFinalConfigOnOpen': false,
    'kbengine.python.stubExport': false,
    // IDXRECON-19: keep the pyrefly stub writer off (same discipline as the
    // teardown-race gates); no stubs are read by any phase.
    'kbengine.infer.enabled': false,
    'kbengine.python.extraPathsSync': false
  };
  // IDXRECON-19: pin the Core serving track (the suite writes it to user scope
  // before activation; this copy is for humans reading the kept fixture).
  if (BACKEND) {
    settings['kbengine.core.backend'] = BACKEND;
  }
  fs.mkdirSync(path.join(ROOT, '.vscode'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, '.vscode', 'settings.json'), JSON.stringify(settings, null, 2));
}

async function main() {
  // The agent host ships with ELECTRON_RUN_AS_NODE=1, which is inherited by
  // every child process: Code.exe then starts in Electron node mode (treats the
  // workspace path as a JS entry) and crashes extensionHost/shared-process with
  // code 5. Strip it (and NODE_OPTIONS, rejected by packaged apps) before
  // launching the real extension host.
  delete process.env.ELECTRON_RUN_AS_NODE;
  delete process.env.NODE_OPTIONS;
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(ROOT, { recursive: true });
  console.log(`[NAV-REAL] generating ${FILES}+${ASSIGN} files ...`);
  execFileSync(process.execPath, [
    path.join(REPO, 'scripts', 'generate-perf-assets.mjs'),
    '--out', TMP, '--large-files', String(FILES), '--keep'
  ], { stdio: 'inherit', cwd: REPO });
  buildFixture();

  // With ELECTRON_RUN_AS_NODE stripped, the machine's installed VS Code launches
  // its GUI main process directly from Code.exe even in the new
  // "<commit>/resources/app" layout, so reuse it first; fall back to a
  // standalone download only when it is missing.
  let exe = process.env.KODE_VSCODE_EXE;
  if (!exe) {
    const local = 'C:\\Users\\admin\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe';
    if (fs.existsSync(local)) {
      exe = local;
    } else {
      // Host platform, not a hard-coded win32: the same runner also serves the
      // Linux CI leg. @vscode/test-electron keeps the download cache between
      // runs (~/.vscode-test) and reports progress, so a cold download is visible.
      console.log(`[NAV-REAL] resolving standalone VS Code ${VSC_VERSION} for ${process.platform}-${process.arch} ...`);
      exe = await downloadAndUnzipVSCode({ version: VSC_VERSION, cachePath: path.join(os.homedir(), '.vscode-test') });
    }
  }
  if (!fs.existsSync(exe)) { throw new Error('VS Code exe not found: ' + exe); }

  console.log('[NAV-REAL] launching real extension host: ' + exe);
  // The Linux packaged binary needs a display (CI leg: Xvfb) and is launched
  // with --no-sandbox below (it refuses the setuid sandbox there).
  if (process.platform === 'linux' && !process.env.DISPLAY) {
    throw new Error('DISPLAY is not set: start Xvfb first (e.g. xvfb-run -a pnpm run test:navburst)');
  }
  await runTests({
    vscodeExecutablePath: exe,
    reuseMachineInstall: false,
    extensionDevelopmentPath: REPO,
    extensionTestsPath: path.join(__dirname, 'realNavBurst.suite.cjs'),
    extensionTestsEnv: {
      KODE_NAV_ROOT: ROOT,
      KODE_NAV_OUT: OUT,
      KODE_NAV_BURST: String(BURST),
      KODE_NAV_JUMPLOG: process.env.KODE_NAV_JUMPLOG || '1',
      KODE_NAV_CODELENS: process.env.KODE_NAV_CODELENS || '1',
      KODE_NAV_SKIP_PYCOLD: process.env.KODE_NAV_SKIP_PYCOLD || '',
      KODE_NAV_RESCANS: process.env.KODE_NAV_RESCANS || '',
      KODE_NAV_TRACE: process.env.KODE_NAV_TRACE || '',
      KODE_NAV_BACKEND: BACKEND
    },
    launchArgs: [
      ROOT,
      '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage',
      '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes',
      '--user-data-dir', USER_DATA,
      '--extensions-dir', EXT_DIR
    ]
  });

  const result = JSON.parse(fs.readFileSync(OUT, 'utf8'));
  const fmt = (rows) => (rows || []).map((r) => `${r.k}:${r.f12}/${r.pyOnly}`).join(' ');
  const worst = (rows) => Math.max(0, ...(rows || []).map((r) => r.f12));
  console.log('\n===== NAV-REAL RESULT =====');
  console.log('activationMs   :', result.activationMs);
  // IDXRECON-19: the track the extension actually served on (config read back
  // from the extension, not the requested env value) and whether the Rust
  // server leg ever answered.
  console.log('core track     :', JSON.stringify(result.track));
  console.log('scanResume     :', JSON.stringify(result.scanResume),
    '(adopted=checkpoint take-over; IDXRECON-14 runs need adopted=0/scanned=FILES)');
  console.log('afterColdQueue :', JSON.stringify(result.afterColdQueue),
    '| scanResume after COLD', JSON.stringify(result.scanResumeAfterCold));
  console.log('PYCOLD chain   :', result.pyColdMs, 'ms');
  for (const r of result.rescans || []) {
    console.log(`RESCAN ${r.round}     : ${r.ms}ms resume=${JSON.stringify(r.resume)}`);
  }
  console.log('COLD f12/pyOnly:', fmt(result.coldCycles), '| worst', worst(result.coldCycles));
  console.log('COLD invMro    :', (result.coldCycles || []).map((r) => r.invMro).join(','));
  console.log('COLD afterF    :', (result.coldCycles || []).map((r) => r.afterF).join(','));
  console.log('WARM f12(ms)   :', fmt(result.warmCycles), '| worst', worst(result.warmCycles));
  console.log('WARM invMro    :', (result.warmCycles || []).map((r) => r.invMro).join(','));
  console.log('WARM queue     :', (result.warmCycles || []).map((r) => r.pw1 && r.pw1.indexTasksQueued).join(','));
  for (const phase of ['coldCycles', 'warmCycles']) {
    for (const c of result[phase] || []) {
      if (c.f12 > 400 || c.close > 400) {
        console.log(`SLOW ${phase} #${c.k} f12=${c.f12}ms close=${c.close}ms logs:`);
        for (const line of (c.logs || [])) { console.log('   ', line); }
      }
    }
  }
  for (const row of result.serveFaces || []) {
    console.log('SERVE-FACE     :', JSON.stringify(row));
  }
  console.log('STORM queue    :', (result.pressStorm || [])
    .map((s) => `r${s.round}[${(s.queued || []).join(',')}]`).join(' '));
  console.log('hoverTimeouts  :', (result.hoverTimeouts || []).map((h) => `${h.layer}=${h.elapsedMs}/${h.budgetMs}`).join(' '));
  // IDXRECON-02 anchor: the probe-measured baseline is 1008 invalidateMroForFile
  // calls per cold request (2026-12-09; the earlier 148 log count was a jumpLog
  // ring-buffer truncation underestimate). After the L3 redesign this MUST be 0.
  // KODE_NAV_INVMRO_MAX overrides the ceiling (post-refactor: KODE_NAV_INVMRO_MAX=0).
  const invMros = [
    ...(result.coldCycles || []).map((r) => r.invMro),
    ...(result.trace || []).map((t) => t.invMro)
  ].filter((n) => typeof n === 'number' && n >= 0);
  const invMroMax = Math.max(0, ...invMros);
  const invMroCeiling = process.env.KODE_NAV_INVMRO_MAX !== undefined
    ? Number(process.env.KODE_NAV_INVMRO_MAX) : 1008;
  console.log(`invMro max     : ${invMroMax} (baseline anchor ${invMroCeiling}/request; ` +
    `${invMroMax <= invMroCeiling ? 'PASS' : 'FAIL'} vs ceiling, IDXRECON-02)`);
  for (const t of result.trace || []) {
    console.log(`TRACE ${t.k} wall=${t.wall}ms chain=${t.elapsedMs}ms invMro=${t.invMro} loc=${t.location ? require('path').basename(t.location) : 'null'}`);
    for (const line of (t.logs || []).slice(-12)) { console.log('   ', line); }
    console.log('    health:', t.health1);
  }
  for (const s of result.pressStorm || []) {
    console.log(`STORM ${s.round} f12(ms) :`, s.f12s.join(', '), '| after', s.after);
  }
  console.log('error          :', result.error);
  console.log('===========================\n');
  const storm = (result.pressStorm || []).flatMap((s) => s.f12s);
  const slow = Math.max(worst(result.coldCycles), worst(result.warmCycles), Math.max(0, ...storm));
  // IDXRECON-15: boot-mark pairing -- every request entry needs its exit
  // (exit-cancel covered), else marks pair across requests and the in-chain
  // span reads as one long press.
  const bootMarks = (result.allLogs || []).filter((line) => String(line).includes('[kode-jump][boot] '));
  const entries = bootMarks.filter((line) => /\] entry /.test(String(line))).length;
  const exits = bootMarks.filter((line) => /\] exit(-cancel)? /.test(String(line))).length;
  console.log(`[NAV-REAL] BOOT-MARKS = entries ${entries} / exits ${exits}`,
    entries === exits ? 'PASS' : 'FAIL (unpaired boot marks)');
  console.log('[NAV-REAL] SLOWEST =', slow, 'ms', slow > 1000 ? '=> REPRODUCED' : '=> no stall');
  if (!process.env.KODE_NAV_KEEP) { fs.rmSync(TMP, { recursive: true, force: true }); }
  process.exit(slow > 1000 ? 2 : 0);
}

main().catch((e) => { console.error('[NAV-REAL] runner failed:', e); process.exit(1); });
