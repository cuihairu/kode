import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import {
  buildTelnetQuickPickItems,
  TELNET_DEPENDENT_FEATURES
} from '../src/telnetStatusBarQuickPick';
import type { TelnetProbeState } from '../src/telnetService';

// TELNET-BAR-002:依赖功能注册表与 QuickPick 组装面。注册表完整性
// (每项命令 id 存在于 package.json contributes.commands)按设计验收钉死;
// 组装面钉「依赖满足=带命令可点/不满足=灰显+原因但不消失」两态。

const repoRoot = path.join(__dirname, '..');
const packageJson = JSON.parse(
  fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')
) as { contributes: { commands: { command: string }[] } };
const registeredCommands = new Set(
  packageJson.contributes.commands.map(entry => entry.command)
);

const states = (...values: TelnetProbeState[]) => values;

describe('TELNET_DEPENDENT_FEATURES registry', () => {
  it('every feature command id exists in package.json contributes.commands', () => {
    for (const feature of TELNET_DEPENDENT_FEATURES) {
      expect(
        registeredCommands.has(feature.command),
        `${feature.command} must be registered in package.json`
      ).toBe(true);
    }
  });

  it('covers the five designed faces: bots / debugpy / hotReload / memoryMonitor / memoryTrace', () => {
    const commands = TELNET_DEPENDENT_FEATURES.map(feature => feature.command);
    expect(commands).toEqual([
      'kbengine.bots.add',
      'kbengine.debug.debugpyInject',
      'kbengine.hotReload.toggle',
      'kbengine.memoryMonitor.show',
      // MEMTRACE-001: memory tracing rides the same short-lived injection
      // mechanism as debugpy, so the same portReachable gate (not the
      // panel-session 'connected' state)
      'kbengine.memoryTrace.show'
    ]);
  });
});

describe('buildTelnetQuickPickItems', () => {
  it('connected-only features are grey with reason when nothing is connected', () => {
    const items = buildTelnetQuickPickItems({
      states: states('open', 'closed'),
      connectedCount: 0,
      targetCount: 2
    });
    const bots = items.find(item => item.label.includes('Bot 控制'));
    expect(bots?.command).toBeUndefined();
    expect(bots?.description).toContain('已连接');
    // 不消失:灰显项仍在列表里
    expect(bots).toBeDefined();
    const debugpy = items.find(item => item.label.includes('debugpy'));
    // 端口可达面(open)满足 → 带命令
    expect(debugpy?.command).toBe('kbengine.debug.debugpyInject');
  });

  it('all features carry commands when a target is connected', () => {
    const items = buildTelnetQuickPickItems({
      states: states('connected', 'open'),
      connectedCount: 1,
      targetCount: 2
    });
    for (const feature of TELNET_DEPENDENT_FEATURES) {
      const item = items.find(entry => entry.command === feature.command);
      expect(item, `${feature.command} should be clickable`).toBeDefined();
      expect(item?.description).toBeUndefined();
    }
  });

  it('header shows the n/m summary and fixed faces keep their command ids', () => {
    const items = buildTelnetQuickPickItems({
      states: states('connected'),
      connectedCount: 1,
      targetCount: 1
    });
    expect(items[0].label).toBe('KBEngine telnet (1/1 已连接)');
    expect(items.find(item => item.label.includes('控制面板'))?.command).toBe(
      'kbengine.telnet.showPanel'
    );
    expect(items.find(item => item.label.includes('重新探测'))?.command).toBe(
      'kbengine.telnet.reprobe'
    );
    expect(items.find(item => item.label === 'telnet 设置…')?.command).toBe(
      'kbengine.telnet.openSettings'
    );
    expect(items.filter(item => item.kind === 'separator')).toHaveLength(2);
  });

  it('action command ids are registered in package.json too', () => {
    for (const id of [
      'kbengine.telnet.showPanel',
      'kbengine.telnet.reprobe',
      'kbengine.telnet.openSettings'
    ]) {
      expect(registeredCommands.has(id), `${id} must be registered`).toBe(true);
    }
  });
});
