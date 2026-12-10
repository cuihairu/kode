import * as fs from 'fs';
import * as path from 'path';

import { describe, expect, it } from 'vitest';

// IDXRECON-01 standard regression pin: the realNavBurst two-file (runner + suite)
// set is the repo standard live regression -- one command `pnpm run test:navburst`
// prints the COLD/WARM/STORM table. The runner cannot run without an extension host
// (VS Code window), so the must-hold faces are pinned in source so later edits do
// not silently drop a CI leg: platform probe, download cache, display gate,
// ELECTRON_RUN_AS_NODE cleanup, env passthrough, exit-code contract.

const repo = path.resolve(__dirname, '..');
const runnerPath = path.join(repo, 'tests', 'perf', 'realNavBurst.runner.cjs');
const suitePath = path.join(repo, 'tests', 'perf', 'realNavBurst.suite.cjs');
const readmePath = path.join(repo, 'tests', 'perf', 'realNavBurst.README.md');
const runner = fs.readFileSync(runnerPath, 'utf8');
const suite = fs.readFileSync(suitePath, 'utf8');
const readme = fs.readFileSync(readmePath, 'utf8');

describe('realNavBurst runner(IDXRECON-01)', () => {
	it('package.json one command + two files present', () => {
		const pkg = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'));
		expect(pkg.scripts['test:navburst']).toBe('node tests/perf/realNavBurst.runner.cjs');
		expect(fs.existsSync(runnerPath)).toBe(true);
		expect(fs.existsSync(suitePath)).toBe(true);
	});

	it('download fallback follows host platform + cached across runs (no win32-x64 literal)', () => {
		expect(runner).not.toMatch(/platform:\s*'win32-x64'/);
		expect(runner).toContain('cachePath: path.join(os.homedir(), \'.vscode-test\')');
		expect(runner).toContain('process.platform');
	});

	it('Linux leg without DISPLAY fails loudly (no silent fallback)', () => {
		expect(runner).toContain('xvfb-run -a pnpm run test:navburst');
		expect(runner).toMatch(/if \(process\.platform === 'linux' && !process\.env\.DISPLAY\)/);
	});

	it('ELECTRON_RUN_AS_NODE / NODE_OPTIONS cleared before launch', () => {
		expect(runner).toContain('delete process.env.ELECTRON_RUN_AS_NODE');
		expect(runner).toContain('delete process.env.NODE_OPTIONS');
	});

	it('env passthrough: BURST / JUMPLOG / CODELENS', () => {
		expect(runner).toContain('KODE_NAV_BURST: String(BURST)');
		expect(runner).toContain('KODE_NAV_JUMPLOG');
		expect(runner).toContain('KODE_NAV_CODELENS');
		expect(suite).toContain('process.env.KODE_NAV_JUMPLOG');
	});

	it('three phases + exit-code contract (0 no stall / 2 reproduced / 1 error)', () => {
		expect(suite).toContain(`cycle('COLD'`);
		expect(suite).toContain(`cycle('WARM'`);
		expect(suite).toContain('say(`STORM ');
		expect(suite).toContain('result.pressStorm.push');
		expect(runner).toContain('NAV-REAL RESULT');
		expect(runner).toContain('process.exit(slow > 1000 ? 2 : 0)');
		expect(runner).toContain('process.exit(1)');
	});

	it('invMro ceiling defaults to the probe baseline 1008; README agrees (IDXRECON-02)', () => {
		expect(runner).toContain(`? Number(process.env.KODE_NAV_INVMRO_MAX) : 1008`);
		expect(suite).toContain('api.getInvalidateMroCallCount()');
		expect(suite).toContain('invMro=${invMro}');
		const row = readme.split('\n').find((l) => l.includes('`KODE_NAV_INVMRO_MAX`'));
		expect(row).toMatch(/\| 1008 \|/);
	});

	it('RESCAN phase: backlog A/B passthrough, missing export is recorded not fatal (IDXRECON-14)', () => {
		expect(runner).toContain(`KODE_NAV_RESCANS: process.env.KODE_NAV_RESCANS || ''`);
		expect(runner).toContain(`KODE_NAV_SKIP_PYCOLD: process.env.KODE_NAV_SKIP_PYCOLD || ''`);
		expect(suite).toContain('api.rescanForTests()');
		expect(suite).toContain('missing: true');
	});

	it('TRACE phase: boot marks passthrough (IDXRECON-15 cold attribution)', () => {
		expect(runner).toContain(`KODE_NAV_TRACE: process.env.KODE_NAV_TRACE || ''`);
		expect(suite).toContain('api.setBootTrace(true)');
	});

	it('boot marks pair: cancelled requests leave too, runner prints the pair count', () => {
		const provider = fs.readFileSync(path.join(repo, 'src', 'languageProviders', 'pythonDefinition.ts'), 'utf8');
		const start = provider.indexOf('async provideDefinition(');
		const segment = provider.slice(start, provider.indexOf('\n  }', provider.indexOf("traceExit('exit');", start)));
		expect((segment.match(/traceExit\('exit-cancel'\)/g) || []).length).toBe(2);
		expect((segment.match(/traceExit\('exit'\)/g) || []).length).toBe(2);
		// only the pre-entry guard (before any mark) may return without leaving
		const cancels = segment.split('\n').filter((line) => line.includes('token?.isCancellationRequested) { return null; }'));
		expect(cancels.length).toBe(1);
		expect(segment.indexOf(cancels[0])).toBeLessThan(segment.indexOf("bootTrace('entry')"));
		expect(runner).toContain('BOOT-MARKS = entries');
	});

	it('README lists the full env table', () => {
		for (const name of ['KODE_NAV_FILES', 'KODE_NAV_ASSIGN', 'KODE_NAV_BURST', 'KODE_NAV_JUMPLOG',
			'KODE_NAV_CODELENS', 'KODE_NAV_INVMRO_MAX', 'KODE_NAV_RESCANS', 'KODE_NAV_SKIP_PYCOLD',
			'KODE_NAV_TRACE', 'KODE_NAV_TRACE_DETAILED',
			'KODE_NAV_KEEP', 'KODE_VSCODE_EXE']) {
			expect(readme).toContain(name);
		}
	});
});
