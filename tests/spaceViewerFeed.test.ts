import * as net from 'net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildSpaceViewerSubscribeBody,
  CONSOLE_PROFILE_CB_MSG_ID,
  parseSpaceViewerCellappFrame,
  parseSpaceViewerManagerFrame,
  SpaceViewerFeed
} from '../src/backend/kbengineProtocol';
import type { KBEngineComponentInfo } from '../src/backend/kbengineProtocol';

// KB-VIS-007 SpaceViewer face: push parsers are asserted against frames encoded
// byte-by-byte from the engine source (cellappmgr/space_viewer.cpp and
// cellapp/space_viewer.cpp — never from kode's own parser), and the persistent
// feed runs over real local TCP sockets: subscribe bytes, chunk reassembly,
// del=true on close, dead-port error path. Zero mocks of the wire.

const stoppers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (stoppers.length > 0) {
    await stoppers.pop()?.();
  }
});

const listen = (handler: (socket: net.Socket) => void): Promise<number> =>
  new Promise(resolve => {
    const server = net.createServer(socket => handler(socket));
    server.listen(0, '127.0.0.1', () => {
      resolve((server.address() as net.AddressInfo).port);
    });
    stoppers.push(() => new Promise<void>(done => server.close(() => done())));
  });

const makeTarget = (port: number, componentType: number): KBEngineComponentInfo =>
  ({
    componentType,
    componentID: 77n,
    uid: 0,
    globalOrder: 0,
    groupOrder: 0,
    componentTypeReal: 0,
    cpu: 0,
    mem: 0,
    usedmem: 0,
    usedmempeak: 0,
    entities: 0,
    clients: 0,
    proxices: 0,
    tools: 0,
    consolePort: 0,
    telnetPort: 0,
    intaddr: '127.0.0.1',
    intport: port,
    extaddr: '127.0.0.1',
    extaddrEx: '',
    extport: 0,
    backaddr: '',
    backport: 0,
    pid: 1000,
    cpuAvg1: 0,
    cpuAvg5: 0,
    cpuAvg15: 0,
    startTime: 0,
    componentName: 'test',
    machineName: 'localhost'
  } as unknown as KBEngineComponentInfo);

// --- independent engine-format encoders (source of truth = the C++ writers) ---

const u8 = (value: number): Buffer => Buffer.from([value & 0xff]);
const u16 = (value: number): Buffer => {
  const buffer = Buffer.alloc(2);
  buffer.writeUInt16LE(value, 0);
  return buffer;
};
const u32 = (value: number): Buffer => {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32LE(value >>> 0, 0);
  return buffer;
};
const i32 = (value: number): Buffer => {
  const buffer = Buffer.alloc(4);
  buffer.writeInt32LE(value, 0);
  return buffer;
};
const u64 = (value: bigint): Buffer => {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64LE(value, 0);
  return buffer;
};
const f32 = (value: number): Buffer => {
  const buffer = Buffer.alloc(4);
  buffer.writeFloatLE(value, 0);
  return buffer;
};
const cstr = (value: string): Buffer => Buffer.concat([Buffer.from(value, 'utf8'), Buffer.from([0])]);

/** mgr push body: int32 ctype + uint64 cid + entries (cellappmgr/space_viewer.cpp). */
const mgrPushBody = (entries: Array<{ cellappID: bigint; spaceID: number; geo: string; mod: string; cells: number[] }>): Buffer => {
  const parts: Buffer[] = [i32(4), u64(500n)];
  for (const entry of entries) {
    parts.push(u64(entry.cellappID), u32(entry.spaceID), cstr(entry.geo), cstr(entry.mod), u32(entry.cells.length));
    for (const cell of entry.cells) {
      parts.push(u32(cell));
    }
  }
  return Buffer.concat(parts);
};

/** cellapp push body: int32 ctype + uint64 cid + int32 type + payload. */
const cellappPushBody = (type: number, payload: Buffer): Buffer =>
  Buffer.concat([i32(4), u64(501n), i32(type), payload]);

const wrapFrame = (messageId: number, body: Buffer): Buffer =>
  Buffer.concat([u16(messageId), u16(body.length), body]);

const readFrame = (buffer: Buffer): { messageId: number; body: Buffer } => ({
  messageId: buffer.readUInt16LE(0),
  body: buffer.subarray(4, 4 + buffer.readUInt16LE(2))
});

describe('SpaceViewer push parsers', () => {
  it('parses the manager frame with several entries and cell lists', () => {
    const body = mgrPushBody([
      { cellappID: 900n, spaceID: 1, geo: 'spaces/x1001', mod: 'Space', cells: [101, 102] },
      { cellappID: 901n, spaceID: 7, geo: '', mod: 'SpaceDuplicate', cells: [] }
    ]);
    const frame = parseSpaceViewerManagerFrame(body);
    expect(frame.componentType).toBe(4);
    expect(frame.componentID).toBe(500n);
    expect(frame.entries).toHaveLength(2);
    expect(frame.entries[0]).toEqual({
      cellappID: 900n,
      spaceID: 1,
      geomappingPath: 'spaces/x1001',
      scriptModuleName: 'Space',
      cells: [101, 102]
    });
    expect(frame.entries[1].cells).toEqual([]);
    expect(frame.entries[1].scriptModuleName).toBe('SpaceDuplicate');
  });

  it('parses an empty manager tick (header only, no entries)', () => {
    const frame = parseSpaceViewerManagerFrame(mgrPushBody([]));
    expect(frame.entries).toEqual([]);
  });

  it('parses the cellapp module table (type 0, uint16 utype)', () => {
    const payload = Buffer.concat([u32(2), u16(5), cstr('Avatar'), u16(3), cstr('Monster')]);
    const frame = parseSpaceViewerCellappFrame(cellappPushBody(0, payload));
    expect(frame.componentID).toBe(501n);
    expect(frame.type).toBe(0);
    expect(frame.modules).toEqual([
      { utype: 5, name: 'Avatar' },
      { utype: 3, name: 'Monster' }
    ]);
  });

  it('parses entity deltas (type 1): alive rows with pose, destroy rows bare', () => {
    const payload = Buffer.concat([
      i32(12), u8(1), u16(5),
      f32(1.5), f32(2.25), f32(-3.0),
      f32(0.1), f32(0.2), f32(0.3),
      i32(13), u8(0)
    ]);
    const frame = parseSpaceViewerCellappFrame(cellappPushBody(1, payload));
    expect(frame.type).toBe(1);
    expect(frame.deltas).toEqual([
      {
        entityID: 12,
        alive: true,
        utype: 5,
        position: [1.5, 2.25, -3.0],
        direction: [0.10000000149011612, 0.20000000298023224, 0.30000001192092896]
      },
      { entityID: 13, alive: false }
    ]);
  });
});

describe('SpaceViewerFeed over real TCP', () => {
  it('sends the exact mgr subscribe bytes (50004, int8 del + uint32 spaceID)', async () => {
    const received: Buffer[] = [];
    const port = await listen(socket => {
      socket.on('data', chunk => received.push(chunk));
    });
    const feed = SpaceViewerFeed.openManager(makeTarget(port, 4), 42, { onFrame: () => {} });
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(received).toHaveLength(1);
    const subscribe = readFrame(received[0]);
    expect(subscribe.messageId).toBe(50004);
    expect(subscribe.body).toEqual(buildSpaceViewerSubscribeBody('manager', false, 42));
    expect(subscribe.body).toEqual(Buffer.from([0, 42, 0, 0, 0]));
    await feed.close();
  });

  it('sends the exact cellapp subscribe bytes (50005, + uint32 cellID)', async () => {
    const received: Buffer[] = [];
    const port = await listen(socket => {
      socket.on('data', chunk => received.push(chunk));
    });
    const feed = SpaceViewerFeed.openCellapp(makeTarget(port, 5), 7, { onFrame: () => {} }, 0);
    await new Promise(resolve => setTimeout(resolve, 30));
    const subscribe = readFrame(received[0]);
    expect(subscribe.messageId).toBe(50005);
    expect(subscribe.body).toEqual(Buffer.from([0, 7, 0, 0, 0, 0, 0, 0, 0]));
    await feed.close();
  });

  it('reassembles a push frame delivered in two chunks', async () => {
    const body = mgrPushBody([{ cellappID: 900n, spaceID: 42, geo: 'g', mod: 'Space', cells: [5] }]);
    const frame = wrapFrame(CONSOLE_PROFILE_CB_MSG_ID, body);
    const frames: unknown[] = [];
    const port = await listen(socket => {
      socket.on('data', () => {
        socket.write(frame.subarray(0, 5));
        socket.write(frame.subarray(5));
      });
    });
    const feed = SpaceViewerFeed.openManager(makeTarget(port, 4), 42, {
      onFrame: parsed => frames.push(parsed)
    });
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(frames).toHaveLength(1);
    const parsed = frames[0] as ReturnType<typeof parseSpaceViewerManagerFrame>;
    expect(parsed.entries[0].spaceID).toBe(42);
    expect(parsed.entries[0].cells).toEqual([5]);
    await feed.close();
  });

  it('close() sends del=true on the same socket and resolves', async () => {
    const received: Buffer[] = [];
    let finished = false;
    const port = await listen(socket => {
      socket.on('data', chunk => received.push(chunk));
      socket.on('end', () => {
        finished = true;
      });
    });
    const feed = SpaceViewerFeed.openManager(makeTarget(port, 4), 42, { onFrame: () => {} });
    await new Promise(resolve => setTimeout(resolve, 30));
    await feed.close();
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(received.length).toBeGreaterThanOrEqual(2);
    const delFrame = readFrame(received[received.length - 1]);
    expect(delFrame.messageId).toBe(50004);
    expect(delFrame.body).toEqual(Buffer.from([1, 0, 0, 0, 0]));
    expect(finished).toBe(true);
  });

  it('reports a dead target through onError', async () => {
    const dead = net.createServer();
    const port = await new Promise<number>(resolve => {
      dead.listen(0, '127.0.0.1', () => resolve((dead.address() as net.AddressInfo).port));
    });
    await new Promise<void>(resolve => dead.close(() => resolve()));
    const errors: Error[] = [];
    const feed = SpaceViewerFeed.openManager(makeTarget(port, 4), 42, {
      onFrame: () => {},
      onError: error => errors.push(error)
    });
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(errors.length).toBeGreaterThan(0);
    expect(feed.active).toBe(false);
  });

  it('ignores non-receipt frames but keeps decoding receipt frames', async () => {
    const good = wrapFrame(CONSOLE_PROFILE_CB_MSG_ID, mgrPushBody([{ cellappID: 1n, spaceID: 42, geo: '', mod: 'Space', cells: [] }]));
    const other = wrapFrame(12345, Buffer.from('noise'));
    const frames: unknown[] = [];
    const port = await listen(socket => {
      socket.on('data', () => {
        socket.write(other);
        socket.write(good);
      });
    });
    const feed = SpaceViewerFeed.openManager(makeTarget(port, 4), 42, {
      onFrame: parsed => frames.push(parsed)
    });
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(frames).toHaveLength(1);
    await feed.close();
  });
});
