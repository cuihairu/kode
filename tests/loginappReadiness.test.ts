import { createServer } from 'net';
import { describe, expect, it } from 'vitest';
import { buildCString, buildFrame } from '../src/backend/kbengineProtocol';
import { probeLoginappReady } from '../src/backend/loginappReadiness';

describe('development server login readiness', () => {
  it.each([
    ['Getting', 521, false],
    ['2.5.12', 521, true],
    ['2.5.12', 9, false]
  ] as const)('interprets the LoginApp hello response %s with message %i', async (version, messageId, ready) => {
    const server = createServer(socket => {
      socket.once('data', request => {
        if (request.readUInt16LE(0) !== 4) {
          socket.end();
          return;
        }
        const response = buildFrame(messageId, buildCString(version));
        socket.write(response.subarray(0, 3));
        setImmediate(() => socket.end(response.subarray(3)));
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected a test TCP address');
      expect(await probeLoginappReady(address.address, address.port)).toBe(ready);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
  it('negotiates engine and script versions before checking readiness', async () => {
    const received: string[][] = [];
    const server = createServer(socket => {
      socket.once('data', request => {
        const versions = request.subarray(4).toString().split('\0').slice(0, 2);
        received.push(versions);
        const reply = !versions[0] ? [523, '2.5.12'] as const
          : !versions[1] ? [522, '0.1.0'] as const : [521, '2.5.12'] as const;
        socket.end(buildFrame(reply[0], buildCString(reply[1])));
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected a test TCP address');
      expect(await probeLoginappReady(address.address, address.port)).toBe(true);
      expect(received).toEqual([['', ''], ['2.5.12', ''], ['2.5.12', '0.1.0']]);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

});
