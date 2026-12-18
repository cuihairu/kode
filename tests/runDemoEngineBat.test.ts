import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { removeDirBestEffort } from './extensionTestShared';

// DEMO-GAME-072: Windows twin of scripts/run-demo-engine.sh. The bat must keep
// the same contract as the POSIX twin: env knobs (KBE_DEMO_DB / DB_USER /
// DB_PASS / ASSETS / DB_RESET / RUN / GROUP / NIC / MYSQL_BIN), the four
// actions (start / bots / stop / clean), the DB reset before boot, and the
// evidence-file env slot. The full boot leg (engine binaries + MySQL) runs on
// the win32 machine (see docs/acceptance-evidence/evidence/DEMO-GAME-072-windows-run.log);
// these cases lock the contract surface: actions, run-dir assembly, the
// generated kbengine.xml (group1 + group2 ports), and every abort gate.
// Non-win32 CI legs skip -- the batch file is Windows-only.
const SKIP = process.platform !== 'win32';
const REPO = path.join(__dirname, '..');
const SCRIPT = path.join(REPO, 'scripts', 'run-demo-engine.bat');
const ASSETS = path.join(REPO, 'templates', 'assets');

interface RunResult {
  code: number;
  output: string;
}

const runBat = (args: string[], env: NodeJS.ProcessEnv = {}): Promise<RunResult> =>
  new Promise((resolve) => {
    // node quotes the script path itself only when it contains spaces
    const child = spawn('cmd.exe', ['/d', '/c', SCRIPT, ...args], {
      env: { ...process.env, ...env },
      windowsHide: true
    });
    let output = '';
    child.stdout.on('data', (d) => (output += d.toString()));
    child.stderr.on('data', (d) => (output += d.toString()));
    child.on('close', (code) => resolve({ code: code ?? -1, output }));
  });

const tmpDirs: string[] = [];
const mkTmp = (name: string): string => {
  // cmd.exe must access these paths. In sandboxed Windows runs, os.tmpdir()
  // can point at a virtualized package path that Node can write but cmd.exe
  // cannot resolve, so keep this test's scratch dirs under the checked-out repo.
  const dir = fs.mkdtempSync(path.join(REPO, `.tmp-kode-demo-${name}-`));
  tmpDirs.push(dir);
  return dir;
};

// A mysql-client stand-in that always succeeds: exercises the DB-reset gate
// (drop+create emitted with the same SQL as the .sh twin) so start proceeds
// to the engine-binary gate.
let fakeMysql = '';
let missingMysql = '';
let mysqlDir = '';

beforeAll(() => {
  // kept outside tmpDirs: afterEach cleans the run dirs after every case, and
  // the fake client must survive until afterAll.
  mysqlDir = fs.mkdtempSync(path.join(REPO, '.tmp-kode-demo-mysql-bin-'));
  fakeMysql = path.join(mysqlDir, 'fake-mysql.bat');
  writeFakeMysql();
  missingMysql = path.join(mysqlDir, 'definitely-not-mysql.exe');
});

const writeFakeMysql = (): void => {
  fs.writeFileSync(fakeMysql, ['@echo off', 'echo fake-mysql + %*', ''].join('\r\n'));
};

afterEach(async () => {
  await Promise.all(tmpDirs.splice(0).map(dir => removeDirBestEffort(dir)));
  writeFakeMysql();
});

afterAll(async () => {
  await Promise.all([mysqlDir, ...tmpDirs.splice(0)].map(dir => removeDirBestEffort(dir)));
});

describe.skipIf(SKIP)('DEMO-GAME-072 scripts/run-demo-engine.bat (win32 contract)', () => {
  it('usage on no/unknown action prints the contract and exits 2', { timeout: 30000 }, async () => {
    const noArgs = await runBat([]);
    expect(noArgs.code).toBe(2);
    expect(noArgs.output).toMatch(/Usage: scripts\\run-demo-engine\.bat/);
    expect(noArgs.output).toMatch(/KBE_DEMO_DB_RESET/);

    const unknown = await runBat(['frobnicate']);
    expect(unknown.code).toBe(2);
  });

  it('stop is idempotent and exits 0 when no engine processes exist', { timeout: 30000 }, async () => {
    const res = await runBat(['stop']);
    expect(res.code).toBe(0);
    expect(res.output).toMatch(/engine processes stopped/);
  });

  it('bots refuses to launch against an unprepared run dir', { timeout: 30000 }, async () => {
    const runDir = path.join(mkTmp('bots-gate'), 'run');
    const res = await runBat(['bots'], { KBE_DEMO_RUN: runDir });
    expect(res.code).toBe(1);
    expect(res.output).toMatch(/run dir not prepared/);
  });

  it('start aborts before touching the DB when the mysql client is missing', { timeout: 30000 }, async () => {
    const runDir = mkTmp('no-mysql');
    const res = await runBat(['start'], {
      KBE_DEMO_RUN: runDir,
      KBE_DEMO_NIC: '127.0.0.1',
      KBE_DEMO_MYSQL_BIN: missingMysql
    });
    expect(res.code).toBe(1);
    expect(res.output).toMatch(/mysql client not found/);
  });

  it('defaults to the project template, not the training fixture mirror', { timeout: 30000 }, async () => {
    const runDir = mkTmp('default-assets');
    const originalAssets = process.env.KBE_DEMO_ASSETS;
    delete process.env.KBE_DEMO_ASSETS;
    let res: RunResult;
    try {
      res = await runBat(['start'], {
        KBE_DEMO_RUN: runDir,
        KBE_DEMO_NIC: '127.0.0.1',
        KBE_DEMO_MYSQL_BIN: fakeMysql
      });
    } finally {
      if (originalAssets === undefined) delete process.env.KBE_DEMO_ASSETS;
      else process.env.KBE_DEMO_ASSETS = originalAssets;
    }
    expect(res.code).toBe(1);
    expect(fs.existsSync(path.join(runDir, 'scripts', 'entities.xml'))).toBe(true);
    expect(fs.existsSync(path.join(runDir, 'scripts', 'entity_defs', 'Avatar.def'))).toBe(true);
    expect(fs.existsSync(path.join(runDir, 'scripts', 'entity_defs', 'TrainingAvatar.def'))).toBe(false);
  });

  it('start resets the DB with the .sh twin SQL then aborts at the engine-binary gate', { timeout: 30000 }, async () => {
    const runDir = mkTmp('engine-gate');
    const res = await runBat(['start'], {
      KBE_DEMO_RUN: runDir,
      KBE_DEMO_ASSETS: ASSETS,
      KBE_DEMO_NIC: '127.0.0.1',
      KBE_DEMO_MYSQL_BIN: fakeMysql
    });
    expect(res.code).toBe(1);
    expect(res.output).toMatch(/fake-mysql \+ -h 127\.0\.0\.1 -P 3306 -u root -e "DROP DATABASE IF EXISTS kode_demo; CREATE DATABASE kode_demo;"/);
    expect(res.output).toMatch(/engine binary not found/);
    expect(res.output).toMatch(/kbe\/bin\/server\/machine\.exe/);
    // the run dir is assembled even on the abort (logs/inspection stay usable)
    expect(fs.existsSync(path.join(runDir, 'res', 'server', 'kbengine.xml'))).toBe(true);
    expect(fs.existsSync(path.join(runDir, 'scripts', 'entities.xml'))).toBe(true);
    // KBE_DEMO_EVIDENCE evidence-file env slot is pointed at the run dir
    expect(res.output).toContain(`KBE_DEMO_EVIDENCE=${path.join(runDir, 'evidence.log')}`);
  });

  it('accepts a packaged KBE_ROOT whose bin and res directories are at its root', { timeout: 30000 }, async () => {
    const root = mkTmp('nightly-root');
    fs.mkdirSync(path.join(root, 'bin', 'server'), { recursive: true });
    fs.mkdirSync(path.join(root, 'res'), { recursive: true });
    const runDir = mkTmp('nightly-run');
    const res = await runBat(['start', root], {
      KBE_DEMO_RUN: runDir,
      KBE_DEMO_ASSETS: ASSETS,
      KBE_DEMO_NIC: '127.0.0.1',
      KBE_DEMO_MYSQL_BIN: fakeMysql
    });
    expect(res.code).toBe(1);
    expect(res.output).toContain(`KBE_BIN_PATH=${root}/bin/server/`);
    expect(res.output).toContain(`KBE_RES_PATH=${root}/res/;${runDir}/res/;${runDir}/scripts/;${runDir}/`);
    expect(res.output).toMatch(/engine binary not found/);
  });
  it('group1 kbengine.xml mirrors the .sh twin (dbmgr + NIC + telnet defaults)', { timeout: 30000 }, async () => {
    const runDir = mkTmp('xml-g1');
    const res = await runBat(['start'], {
      KBE_DEMO_RUN: runDir,
      KBE_DEMO_ASSETS: ASSETS,
      KBE_DEMO_NIC: '127.0.0.1',
      KBE_DEMO_MYSQL_BIN: fakeMysql
    });
    expect(res.code).toBe(1);
    const xml = fs.readFileSync(path.join(runDir, 'res', 'server', 'kbengine.xml'), 'utf8');
    expect(xml).toMatch(/<host> 127\.0\.0\.1 <\/host>/);
    expect(xml).toMatch(/<port> 3306 <\/port>/);
    expect(xml).toMatch(/<databaseName> kode_demo <\/databaseName>/);
    expect(xml).toMatch(/<shareDB> true <\/shareDB>/);
    for (const component of ['machine', 'logger', 'interfaces', 'baseappmgr', 'cellappmgr', 'cellapp', 'loginapp', 'bots']) {
      expect(xml).toMatch(new RegExp(`<${component}><internalInterface> 127\\.0\\.0\\.1 <\\/internalInterface>`));
    }
    // baseapp carries the backupPeriod child before its internalInterface
    expect(xml).toMatch(
      /<baseapp><backupPeriod> 500 <\/backupPeriod><internalInterface> 127\.0\.0\.1 <\/internalInterface>/
    );
    expect(xml).toMatch(/<port> 33301 <\/port>/);
    expect(xml).toMatch(/<password> kbe-demo-cell <\/password>/);
    expect(xml).toMatch(/<password> kbe-demo-base <\/password>/);
    // group1 keeps the default client-facing ports
    expect(xml).not.toMatch(/externalTcpPorts_min/);
  });

  it('group2 arena shifts ports +100, skips DB reset, relabels the run dir', { timeout: 30000 }, async () => {
    const base = mkTmp('xml-g2');
    const runDir = `${base}-arena`;
    const res = await runBat(['start'], {
      KBE_DEMO_GROUP: '2',
      KBE_DEMO_RUN: base,
      KBE_DEMO_ASSETS: ASSETS,
      KBE_DEMO_NIC: '127.0.0.1',
      KBE_DEMO_MYSQL_BIN: fakeMysql
    });
    expect(res.code).toBe(1);
    expect(res.output).toMatch(/run dir: .*group=2/);
    expect(res.output).toMatch(/db reset skipped \(group2 shares the home database/);
    expect(res.output).toMatch(/engine binary not found[\s\S]*logger\.exe/);
    const xml = fs.readFileSync(path.join(runDir, 'res', 'server', 'kbengine.xml'), 'utf8');
    expect(xml).toMatch(/<externalTcpPorts_min> 20113 <\/externalTcpPorts_min>/);
    expect(xml).toMatch(/<http_cbport> 21113 <\/http_cbport>/);
    expect(xml).toMatch(/<externalTcpPorts_min> 20115 <\/externalTcpPorts_min><externalTcpPorts_max> 20119 <\/externalTcpPorts_max>/);
    expect(xml).toMatch(/<externalUdpPorts_min> 20105 <\/externalUdpPorts_min><externalUdpPorts_max> 20109 <\/externalUdpPorts_max>/);
    expect(xml).toMatch(/<port_min> 30198 <\/port_min><port_max> 30199 <\/port_max>/);
    expect(xml).toMatch(/<port> 33401 <\/port>/);
    expect(xml).toMatch(/<port> 33400 <\/port>/);
    // group2 must not reset the shared DB even with a working mysql client
    expect(res.output).not.toMatch(/fake-mysql/);
  });

  it('stagger-starts the Windows component discovery owner before other services', () => {
    const source = fs.readFileSync(SCRIPT, 'utf8');
    const machineLaunch = source.indexOf('call :launch machine.exe');
    const sleep = source.indexOf('Start-Sleep -Milliseconds 1000');
    const loggerLaunch = source.indexOf('call :launch logger.exe');
    expect(machineLaunch).toBeGreaterThanOrEqual(0);
    expect(sleep).toBeGreaterThan(machineLaunch);
    expect(loggerLaunch).toBeGreaterThan(sleep);
    expect(source).not.toMatch(/timeout\s+\/t|ping\s+-n/i);
  });

  it('clean removes the run dir', { timeout: 30000 }, async () => {
    const runDir = mkTmp('clean');
    fs.mkdirSync(path.join(runDir, 'res', 'server'), { recursive: true });
    const res = await runBat(['clean'], { KBE_DEMO_RUN: runDir });
    expect(res.code).toBe(0);
    expect(res.output).toMatch(/cleaned/);
    expect(fs.existsSync(runDir)).toBe(false);
  });
});
