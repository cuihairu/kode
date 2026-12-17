/**
 * Late-landing bin/ binary: the re-discovery flips the serving track (or
 * restarts the client on a serverPath change), and the corpus must be mirrored
 * to the new process. Before the fix rerediscoverCore only pushed the config,
 * so the Rust face kept answering "no references" with full authority on an
 * empty corpus until the next configuration edit or Core restart.
 *
 * The corpus mirror module is mocked here: the assertions are about the wiring
 * decision (when to re-mirror / cancel the stale run), not the mirror itself.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Call order across the two mocked entries ('cancel' / 'mirror'). */
const order = vi.hoisted(() => ({ calls: [] as string[] }));

vi.mock('../src/kodeCoreCorpusMirror', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/kodeCoreCorpusMirror')>();
  return {
    ...actual,
    mirrorCorpusToRust: vi.fn(async () => {
      order.calls.push('mirror');
    }),
    cancelCorpusMirrorRuns: vi.fn(() => {
      order.calls.push('cancel');
    })
  };
});

import { KodeCoreGate } from '../src/backend/kodeCoreGate';
import { cancelCorpusMirrorRuns, mirrorCorpusToRust } from '../src/kodeCoreCorpusMirror';
import { resetCoreRediscoveryRefreshersForTests, rerediscoverCore } from '../src/kodeCoreGateWiring';
import { commandRegistry } from './fake-vscode/commandRegistry';
import { windowState } from './fake-vscode/windowState';
import { configurationOverrides, workspaceEvents } from './fake-vscode/workspaceState';
import { workspaceState as fakeWorkspaceState } from './helpers/vscodeStub';

const mirrorMock = vi.mocked(mirrorCorpusToRust);
const cancelMock = vi.mocked(cancelCorpusMirrorRuns);

/** A runnable ELF header so matchesPlatformFormat accepts the binary. */
const writeBinary = (file: string): string => {
  const executable = process.platform === 'win32' && !file.toLowerCase().endsWith('.exe') ? `${file}.exe` : file;
  fs.mkdirSync(path.dirname(executable), { recursive: true });
  fs.writeFileSync(executable, Buffer.from(process.platform === 'win32' ? '4d5a0000' : '7f454c46', 'hex'));
  return executable;
};

const setCore = (core: Record<string, unknown>): void => {
  configurationOverrides.set('kbengine', { ...core });
};

beforeEach(() => {
  commandRegistry.reset();
  windowState.reset();
  configurationOverrides.clear();
  workspaceEvents.configurationChanged.dispose();
  resetCoreRediscoveryRefreshersForTests();
  fakeWorkspaceState.reset();
  mirrorMock.mockClear();
  cancelMock.mockClear();
  order.calls.length = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
  resetCoreRediscoveryRefreshersForTests();
});

describe('KODE-COREDISCOVER-002: re-discovery re-mirrors the corpus on a serving transition', () => {
  it('late binary landing flips ts -> rust serving: the corpus is mirrored to the new process', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-corediscover-mirror-'));
    try {
      setCore({ 'core.backend': 'rust' });
      const gate = new KodeCoreGate();
      gate.setConfig({ backend: 'rust', serverPath: '', shadowTimeoutMs: 2000 });
      expect(gate.servingMode).toBe('ts');

      writeBinary(path.join(root, 'bin', 'kode-server'));
      rerediscoverCore(gate, root);

      expect(gate.servingMode).toBe('rust');
      expect(mirrorMock).toHaveBeenCalledTimes(1);
      expect(mirrorMock.mock.calls[0]?.[0]).toBe(gate);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('serverPath change while serving: cancel the stale mirror run first, then re-mirror', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-corediscover-replace-'));
    try {
      // A user-configured path that moves to another build (same as the
      // config-watcher case: setConfig stops the old client, the new one is empty).
      const first = writeBinary(path.join(root, 'build-a', 'kode-server'));
      setCore({ 'core.backend': 'rust', 'core.serverPath': first });
      const gate = new KodeCoreGate();
      gate.setConfig({ backend: 'rust', serverPath: first, shadowTimeoutMs: 2000 });
      expect(gate.servingMode).toBe('rust');

      const second = writeBinary(path.join(root, 'build-b', 'kode-server'));
      setCore({ 'core.backend': 'rust', 'core.serverPath': second });
      rerediscoverCore(gate, root);

      expect(gate.state.serverPath).toBe(second);
      // Cancel precedes the new run: an in-flight old run must not revive the
      // client that setConfig just stopped.
      expect(order.calls).toEqual(['cancel', 'mirror']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('no transition (same binary, same track): no mirror, no cancel', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-corediscover-noop-'));
    try {
      setCore({ 'core.backend': 'rust' });
      const gate = new KodeCoreGate();
      const binary = writeBinary(path.join(root, 'bin', 'kode-server'));
      gate.setConfig({ backend: 'rust', serverPath: binary, shadowTimeoutMs: 2000 });

      rerediscoverCore(gate, root);
      rerediscoverCore(gate, root);

      expect(order.calls).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('binary removed while serving: track drops to ts; the stale run is cancelled, the mirror entry is a no-op', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-corediscover-removed-'));
    try {
      setCore({ 'core.backend': 'rust' });
      const gate = new KodeCoreGate();
      const binary = writeBinary(path.join(root, 'bin', 'kode-server'));
      gate.setConfig({ backend: 'rust', serverPath: binary, shadowTimeoutMs: 2000 });
      fs.rmSync(binary);

      rerediscoverCore(gate, root);

      expect(gate.servingMode).toBe('ts');
      expect(order.calls).toEqual(['cancel', 'mirror']);
      // mirrorCorpusToRust itself returns at once off the serving track
      // (pinned in its own suite); the wiring still hands it the transition.
      expect(mirrorMock.mock.calls[0]?.[0]).toBe(gate);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
