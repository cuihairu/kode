// MCP-HTTP-003 test face: the pure core (src/backend/kodeMcpHttp.ts) and the
// injected-spawn process manager (src/mcpHttpProcess.ts).
//
// Pure-core cases pin the wire contract end to end: the READY-line parse (the
// only channel reporting the actual port for the port-0 case), the spawn argv
// (roots first, loopback --http/--token flags after), the external-agent
// config texts (token rides inside copyText only), and the persisted token
// generator (existing value wins; absent/empty/non-string regenerates).
//
// Manager cases drive startOnce through a fake ChildProcess (EventEmitter +
// PassThrough stderr, the same convention as tests/serverManager.test.ts):
// READY resolve, exit-before-READY refusal (the designed no-drift face for a
// taken fixed port), spawn error, timeout + kill, same-key promise sharing,
// key-change disposal, failed-start retry, and manager dispose.

import { describe, expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import {
  KODE_MCP_HTTP_READY_PREFIX,
  KODE_MCP_HTTP_TOKEN_STORAGE_KEY,
  buildKodeMcpHttpAgentConfig,
  buildKodeMcpHttpSpawnArgs,
  buildKodeMcpHttpUrl,
  generateKodeMcpHttpToken,
  parseKodeMcpHttpReadyLine,
  readOrCreateKodeMcpHttpToken,
  type KodeMcpTokenStorage
} from '../src/backend/kodeMcpHttp';
import {
  KodeMcpHttpStartError,
  createKodeMcpHttpManager,
  type KodeMcpSpawn
} from '../src/mcpHttpProcess';

/** Let readline emit the lines written above. */
const flush = async (): Promise<void> => {
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));
};

describe('parseKodeMcpHttpReadyLine', () => {
  it('extracts the bound address from a READY line', () => {
    expect(parseKodeMcpHttpReadyLine('KODE_MCP_HTTP_READY addr=127.0.0.1:9361')).toBe(
      '127.0.0.1:9361'
    );
    // port 0 case: the OS-assigned port only ever surfaces on this line
    expect(parseKodeMcpHttpReadyLine(`${KODE_MCP_HTTP_READY_PREFIX}127.0.0.1:41235`)).toBe(
      '127.0.0.1:41235'
    );
  });

  it('returns null for stderr noise and for a prefix without an address', () => {
    expect(parseKodeMcpHttpReadyLine('Compiling kode-mcp v0.1.0')).toBeNull();
    expect(parseKodeMcpHttpReadyLine('[INFO] knowledge index ready')).toBeNull();
    expect(parseKodeMcpHttpReadyLine(`noise before ${KODE_MCP_HTTP_READY_PREFIX}127.0.0.1:1`)).toBeNull();
    expect(parseKodeMcpHttpReadyLine(KODE_MCP_HTTP_READY_PREFIX)).toBeNull();
    expect(parseKodeMcpHttpReadyLine(`${KODE_MCP_HTTP_READY_PREFIX}   `)).toBeNull();
    expect(parseKodeMcpHttpReadyLine('')).toBeNull();
  });
});

describe('buildKodeMcpHttpSpawnArgs / buildKodeMcpHttpUrl', () => {
  it('puts every root first, then the loopback transport flags', () => {
    expect(buildKodeMcpHttpSpawnArgs(['/r1', '/r2'], 9361, 'tok')).toEqual([
      '/r1', '/r2',
      '--http', '127.0.0.1:9361',
      '--token', 'tok'
    ]);
    // port 0 stays expressible; the loopback host is hard-coded (the binary
    // refuses non-loopback binds as defense in depth)
    expect(buildKodeMcpHttpSpawnArgs([], 0, 'tok')).toEqual([
      '--http', '127.0.0.1:0', '--token', 'tok'
    ]);
  });

  it('pins the endpoint path to /mcp', () => {
    expect(buildKodeMcpHttpUrl('127.0.0.1:9361')).toBe('http://127.0.0.1:9361/mcp');
  });
});

describe('buildKodeMcpHttpAgentConfig', () => {
  it('builds the claude mcp add line with the bearer header', () => {
    const config = buildKodeMcpHttpAgentConfig('127.0.0.1:9361', 'sekrit');
    expect(config.claudeCommand).toBe(
      'claude mcp add --transport http kode-mcp http://127.0.0.1:9361/mcp ' +
        '-H "Authorization: Bearer sekrit"'
    );
  });

  it('builds a generic .mcp.json snippet that round-trips', () => {
    const config = buildKodeMcpHttpAgentConfig('127.0.0.1:9361', 'sekrit');
    const parsed = JSON.parse(config.mcpJsonSnippet) as {
      mcpServers: Record<string, { type: string; url: string; headers: { Authorization: string } }>;
    };
    expect(parsed.mcpServers['kode-mcp']).toEqual({
      type: 'http',
      url: 'http://127.0.0.1:9361/mcp',
      headers: { Authorization: 'Bearer sekrit' }
    });
    // the snippet is the full servers block: an agent host merges it under mcpServers
    expect(Object.keys(parsed)).toEqual(['mcpServers']);
  });
});

describe('generateKodeMcpHttpToken', () => {
  it('passes the injected generator through untouched', () => {
    expect(generateKodeMcpHttpToken(() => 'cafe')).toBe('cafe');
  });

  it('defaults to 64 hex chars (32 random bytes) and never repeats', () => {
    const first = generateKodeMcpHttpToken();
    const second = generateKodeMcpHttpToken();
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(second).toMatch(/^[0-9a-f]{64}$/);
    expect(first).not.toBe(second);
  });
});

describe('readOrCreateKodeMcpHttpToken', () => {
  /** Map-backed Memento stub that records every update. */
  function mapStorage(initial: Record<string, unknown> = {}): {
    storage: KodeMcpTokenStorage;
    map: Map<string, unknown>;
    updates: Array<[string, unknown]>;
  } {
    const map = new Map<string, unknown>(Object.entries(initial));
    const updates: Array<[string, unknown]> = [];
    return {
      storage: {
        get: (key: string) => map.get(key),
        update: (key: string, value: unknown) => {
          map.set(key, value);
          updates.push([key, value]);
          return Promise.resolve();
        }
      },
      map,
      updates
    };
  }

  it('returns the persisted token without writing', async () => {
    const { storage, updates } = mapStorage({ [KODE_MCP_HTTP_TOKEN_STORAGE_KEY]: 'kept' });
    await expect(readOrCreateKodeMcpHttpToken(storage, () => 'fresh')).resolves.toBe('kept');
    expect(updates).toEqual([]);
  });

  it('generates and persists one when absent', async () => {
    const { storage, map, updates } = mapStorage();
    await expect(readOrCreateKodeMcpHttpToken(storage, () => 'minted')).resolves.toBe('minted');
    expect(updates).toEqual([[KODE_MCP_HTTP_TOKEN_STORAGE_KEY, 'minted']]);
    expect(map.get(KODE_MCP_HTTP_TOKEN_STORAGE_KEY)).toBe('minted');
  });

  it('regenerates when the stored value is empty or not a string', async () => {
    const empty = mapStorage({ [KODE_MCP_HTTP_TOKEN_STORAGE_KEY]: '' });
    await expect(readOrCreateKodeMcpHttpToken(empty.storage, () => 'a')).resolves.toBe('a');

    const junk = mapStorage({ [KODE_MCP_HTTP_TOKEN_STORAGE_KEY]: 42 });
    await expect(readOrCreateKodeMcpHttpToken(junk.storage, () => 'b')).resolves.toBe('b');
    expect(junk.updates).toEqual([[KODE_MCP_HTTP_TOKEN_STORAGE_KEY, 'b']]);
  });
});

interface FakeChild {
  child: ChildProcess;
  stderr: PassThrough;
  wasKilled: () => boolean;
}

/** EventEmitter + PassThrough stderr, the fake-child convention of serverManager.test.ts. */
function makeFakeChild(withStderr = true): FakeChild {
  const stderr = new PassThrough();
  let killed = false;
  const child = Object.assign(new EventEmitter(), {
    stderr: withStderr ? stderr : null,
    kill: (): boolean => {
      killed = true;
      return true;
    },
    exitCode: null as number | null,
    signalCode: null as string | null
  }) as unknown as ChildProcess;
  return { child, stderr, wasKilled: () => killed };
}

interface SpawnHarness {
  spawnFn: KodeMcpSpawn;
  calls: Array<{ cmd: string; args: string[] }>;
  setChild: (next: FakeChild) => void;
}

function makeSpawnHarness(first: FakeChild): SpawnHarness {
  const calls: Array<{ cmd: string; args: string[] }> = [];
  let current = first;
  const spawnFn = ((cmd: string, args: ReadonlyArray<string>) => {
    calls.push({ cmd, args: [...args] });
    return current.child;
  }) as unknown as KodeMcpSpawn;
  return {
    spawnFn,
    calls,
    setChild: (next: FakeChild) => {
      current = next;
    }
  };
}

const INPUT = {
  binaryPath: '/bin/kode-mcp',
  args: ['/assets', '--http', '127.0.0.1:9361', '--token', 'tok']
};

describe('kodeMcpHttpProcess manager (fake spawn)', () => {
  it('resolves on the READY line, ignores stderr noise, and dispose kills the child', async () => {
    const fake = makeFakeChild();
    const { spawnFn, calls } = makeSpawnHarness(fake);
    const manager = createKodeMcpHttpManager(spawnFn);

    const pending = manager.ensure(INPUT);
    await flush();
    fake.stderr.write('parsing corpus...\n');
    fake.stderr.write(`${KODE_MCP_HTTP_READY_PREFIX}127.0.0.1:9361\n`);

    const handle = await pending;
    expect(handle.addr).toBe('127.0.0.1:9361');
    expect(handle.url).toBe('http://127.0.0.1:9361/mcp');
    expect(calls).toEqual([{ cmd: '/bin/kode-mcp', args: INPUT.args }]);
    handle.dispose();
    expect(fake.wasKilled()).toBe(true);
  });

  it('rejects with an honest startFace when the child exits before READY', async () => {
    const fake = makeFakeChild();
    const manager = createKodeMcpHttpManager(makeSpawnHarness(fake).spawnFn);
    const pending = manager.ensure(INPUT);
    await flush();
    // the designed refusal face: a taken fixed port makes the binary exit non-zero
    fake.child.emit('exit', 1, null);

    const failure = await pending.then(
      () => null,
      (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(KodeMcpHttpStartError);
    const startError = failure as KodeMcpHttpStartError;
    expect(startError.message).toContain('exited before the READY line');
    expect(startError.startFace).toEqual({ exitCode: 1, signal: null });
  });

  it('rejects when the child cannot be spawned at all', async () => {
    const fake = makeFakeChild();
    const manager = createKodeMcpHttpManager(makeSpawnHarness(fake).spawnFn);
    const pending = manager.ensure(INPUT);
    await flush();
    fake.child.emit('error', new Error('spawn ENOENT'));

    const failure = await pending.then(
      () => null,
      (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(KodeMcpHttpStartError);
    expect((failure as KodeMcpHttpStartError).message).toContain('could not be spawned');
    expect((failure as KodeMcpHttpStartError).message).toContain('ENOENT');
  });

  it('rejects when stderr is not piped', async () => {
    const fake = makeFakeChild(false);
    const manager = createKodeMcpHttpManager(makeSpawnHarness(fake).spawnFn);
    await expect(manager.ensure(INPUT)).rejects.toThrow('stderr is not piped');
  });

  it('times out honestly and kills the child when READY never arrives', async () => {
    const fake = makeFakeChild();
    const manager = createKodeMcpHttpManager(makeSpawnHarness(fake).spawnFn);
    const pending = manager.ensure({ ...INPUT, timeoutMs: 20 });

    const failure = await pending.then(
      () => null,
      (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(KodeMcpHttpStartError);
    expect((failure as KodeMcpHttpStartError).message).toContain(
      'did not report KODE_MCP_HTTP_READY'
    );
    expect(fake.wasKilled()).toBe(true);
  });

  it('concurrent ensures with the same spawn key share one child and one handle', async () => {
    const fake = makeFakeChild();
    const { spawnFn, calls } = makeSpawnHarness(fake);
    const manager = createKodeMcpHttpManager(spawnFn);

    const p1 = manager.ensure(INPUT);
    const p2 = manager.ensure(INPUT);
    await flush();
    fake.stderr.write(`${KODE_MCP_HTTP_READY_PREFIX}127.0.0.1:9361\n`);

    const [h1, h2] = await Promise.all([p1, p2]);
    expect(h1).toBe(h2);
    expect(calls).toHaveLength(1);
  });

  it('a different spawn key disposes the previous child and starts a new one', async () => {
    const first = makeFakeChild();
    const harness = makeSpawnHarness(first);
    const manager = createKodeMcpHttpManager(harness.spawnFn);

    const p1 = manager.ensure(INPUT);
    await flush();
    first.stderr.write(`${KODE_MCP_HTTP_READY_PREFIX}127.0.0.1:9361\n`);
    const h1 = await p1;

    const second = makeFakeChild();
    harness.setChild(second);
    const p2 = manager.ensure({
      ...INPUT,
      args: ['/assets', '/extra', '--http', '127.0.0.1:9362', '--token', 'tok']
    });
    await flush();
    // the previous child is disposed the moment a different key lands
    expect(first.wasKilled()).toBe(true);

    second.stderr.write(`${KODE_MCP_HTTP_READY_PREFIX}127.0.0.1:9362\n`);
    const h2 = await p2;
    expect(h2.addr).toBe('127.0.0.1:9362');
    expect(h1).not.toBe(h2);
    expect(harness.calls).toHaveLength(2);
    expect(harness.calls[1].args).toContain('/extra');
  });

  it('a failed start is not cached: the next ensure retries with a fresh spawn', async () => {
    const first = makeFakeChild();
    const harness = makeSpawnHarness(first);
    const manager = createKodeMcpHttpManager(harness.spawnFn);

    const p1 = manager.ensure(INPUT);
    await flush();
    first.child.emit('exit', 2, null);
    await expect(p1).rejects.toThrow('exited before the READY line');

    const second = makeFakeChild();
    harness.setChild(second);
    const p2 = manager.ensure(INPUT);
    expect(harness.calls).toHaveLength(2);
    await flush();
    second.stderr.write(`${KODE_MCP_HTTP_READY_PREFIX}127.0.0.1:9361\n`);
    const h2 = await p2;
    expect(h2.addr).toBe('127.0.0.1:9361');
  });

  it('manager dispose kills a pending child; the kill surfaces as the exit rejection', async () => {
    const fake = makeFakeChild();
    const manager = createKodeMcpHttpManager(makeSpawnHarness(fake).spawnFn);
    const pending = manager.ensure(INPUT);
    await flush();

    manager.dispose();
    // the kill must land synchronously: a still-pending start has no handle yet
    expect(fake.wasKilled()).toBe(true);
    // the real child dies from the kill; the in-flight promise settles honestly
    fake.child.emit('exit', null, 'SIGTERM');
    const failure = await pending.then(
      () => null,
      (error: unknown) => error
    );
    expect((failure as KodeMcpHttpStartError).startFace).toEqual({
      exitCode: null,
      signal: 'SIGTERM'
    });
  });
});
