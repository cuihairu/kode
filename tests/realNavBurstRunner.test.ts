import * as fs from 'fs';
import * as path from 'path';

import { describe, expect, it } from 'vitest';

// IDXRECON-01 标准回归钉:realNavBurst 二文件(runner + suite)是仓库标准真机回归,
// 一条命令 `pnpm run test:navburst` 跑完出 COLD/WARM/STORM 三相数字表。runner 在
// 本机不可跑(扩展宿主/VS Code 窗口),这里把它的「必须成立」面钉在源码上,防后续
// 改动悄悄拆掉 CI 腿:平台探测、下载缓存、display 闸、ELECTRON_RUN_AS_NODE 清理、
// 环境位透传、退出码合同。

const repo = path.resolve(__dirname, '..');
const runnerPath = path.join(repo, 'tests', 'perf', 'realNavBurst.runner.cjs');
const suitePath = path.join(repo, 'tests', 'perf', 'realNavBurst.suite.cjs');
const readmePath = path.join(repo, 'tests', 'perf', 'realNavBurst.README.md');
const runner = fs.readFileSync(runnerPath, 'utf8');
const suite = fs.readFileSync(suitePath, 'utf8');
const readme = fs.readFileSync(readmePath, 'utf8');

describe('realNavBurst runner(IDXRECON-01)', () => {
	it('package.json 一条命令 + 二文件在位', () => {
		const pkg = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'));
		expect(pkg.scripts['test:navburst']).toBe('node tests/perf/realNavBurst.runner.cjs');
		expect(fs.existsSync(runnerPath)).toBe(true);
		expect(fs.existsSync(suitePath)).toBe(true);
	});

	it('下载回落按宿主平台 + 跨次缓存,不再写死 win32-x64', () => {
		expect(runner).not.toMatch(/platform:\s*'win32-x64'/);
		expect(runner).toContain('cachePath: path.join(os.homedir(), \'.vscode-test\')');
		expect(runner).toContain('process.platform');
	});

	it('Linux 腿缺 DISPLAY 显式报错(不静默兜底)', () => {
		expect(runner).toContain('xvfb-run -a pnpm run test:navburst');
		expect(runner).toMatch(/if \(process\.platform === 'linux' && !process\.env\.DISPLAY\)/);
	});

	it('ELECTRON_RUN_AS_NODE / NODE_OPTIONS 启动前清理', () => {
		expect(runner).toContain('delete process.env.ELECTRON_RUN_AS_NODE');
		expect(runner).toContain('delete process.env.NODE_OPTIONS');
	});

	it('环境位透传:BURST / JUMPLOG / CODELENS', () => {
		expect(runner).toContain('KODE_NAV_BURST: String(BURST)');
		expect(runner).toContain('KODE_NAV_JUMPLOG');
		expect(runner).toContain('KODE_NAV_CODELENS');
		expect(suite).toContain('process.env.KODE_NAV_JUMPLOG');
	});

	it('三相 + 退出码合同(0 无卡顿 / 2 复现 / 1 运行错误)', () => {
		expect(suite).toContain(`cycle('COLD'`);
		expect(suite).toContain(`cycle('WARM'`);
		expect(suite).toContain('say(`STORM ');
		expect(suite).toContain('result.pressStorm.push');
		expect(runner).toContain('NAV-REAL RESULT');
		expect(runner).toContain('process.exit(slow > 1000 ? 2 : 0)');
		expect(runner).toContain('process.exit(1)');
	});

	it('README 列全环境位表', () => {
		for (const name of ['KODE_NAV_FILES', 'KODE_NAV_ASSIGN', 'KODE_NAV_BURST', 'KODE_NAV_JUMPLOG',
			'KODE_NAV_CODELENS', 'KODE_NAV_INVMRO_MAX', 'KODE_NAV_KEEP', 'KODE_VSCODE_EXE']) {
			expect(readme).toContain(name);
		}
	});
});
