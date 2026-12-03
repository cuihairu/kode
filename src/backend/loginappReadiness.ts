import { createConnection } from 'net';
import { buildCString, buildFrame } from './kbengineProtocol';

// Fixed message IDs from KBEngine messages_fixed_defaults.xml.
const HELLO = 4;
const HELLO_CALLBACK = 521;
const SCRIPT_VERSION_MISMATCH = 522;
const ENGINE_VERSION_MISMATCH = 523;

interface HelloReply {
  id: number;
  version: string;
}

function exchangeHello(host: string, port: number, engineVersion: string, scriptVersion: string): Promise<HelloReply | undefined> {
  return new Promise(resolve => {
    const socket = createConnection({ host, port });
    let data = Buffer.alloc(0);
    const finish = (reply?: HelloReply) => {
      clearTimeout(deadline);
      socket.destroy();
      resolve(reply);
    };
    const deadline = setTimeout(() => finish(), 750);
    socket.once('error', () => finish());
    socket.once('end', () => finish());
    socket.once('connect', () => socket.write(buildFrame(HELLO, Buffer.concat([
      buildCString(engineVersion), buildCString(scriptVersion), Buffer.alloc(4)
    ]))));
    socket.on('data', chunk => {
      if (data.length + chunk.length > 8192) {
        finish();
        return;
      }
      data = Buffer.concat([data, chunk]);
      if (data.length < 4) return;
      const end = 4 + data.readUInt16LE(2);
      if (end > 8192) {
        finish();
        return;
      }
      if (data.length < end) return;
      const versionEnd = data.indexOf(0, 4);
      if (versionEnd <= 4 || versionEnd >= end) {
        finish();
        return;
      }
      finish({ id: data.readUInt16LE(0), version: data.toString('ascii', 4, versionEnd) });
    });
  });
}

export async function probeLoginappReady(host: string, port: number): Promise<boolean> {
  let engineVersion = '';
  let scriptVersion = '';
  // The engine returns its required version on mismatch. Learn each version
  // once, then require the actual hello callback with a version rather than
  // "Getting", which LoginApp sends while initialization is in progress.
  for (let attempt = 0; attempt < 3; attempt++) {
    const reply = await exchangeHello(host, port, engineVersion, scriptVersion);
    if (!reply) return false;
    if (reply.id === HELLO_CALLBACK) return /^\d+\.\d+/.test(reply.version);
    if (reply.id === ENGINE_VERSION_MISMATCH && !engineVersion) {
      engineVersion = reply.version;
    } else if (reply.id === SCRIPT_VERSION_MISMATCH && !scriptVersion) {
      scriptVersion = reply.version;
    } else {
      return false;
    }
  }
  return false;
}
