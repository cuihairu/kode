import { readFileSync } from 'fs';
import { resolve } from 'path';
import { pathToFileURL } from 'url';
import { it, expect } from 'vitest';
import { KodeCoreClient } from '../src/backend/kodeCoreClient';

const binary = process.env.KODE_TEST_R2_SERVER;

it.skipIf(!binary)('serves interactive F12 while property diagnostics drain in the background', async () => {
  const samples: Record<string, number[]> = { Background: [], Interactive: [] };
  const client = new KodeCoreClient({
    binaryPath: binary!,
    onStderr(line) {
      const match = /analyzePropertyDirection start .*queueUs=(\d+) lane=(\w+)/.exec(line);
      if (match) { samples[match[2]].push(Number(match[1])); }
    }
  });
  try {
    await client.start();
    const root = resolve('templates/assets/scripts');
    const text = readFileSync(resolve(root, 'base/Avatar.py'), 'utf8');
    const def = resolve(root, 'entity_defs/Avatar.def');
    const uri = pathToFileURL(def).href;
    client.notify('textDocument/didOpen', { textDocument: {
      uri, languageId: 'kbengine-def', version: 1, text: readFileSync(def, 'utf8')
    } });
    const submit = (priority: 'foreground' | 'background') => client.request('$/kode/rpc', {
      method: '$/kode/lint/analyzePropertyDirection', params: { text },
      context: { source: priority === 'foreground' ? 'inlay' : 'diagnostic', priority, documentVersion: 1, deadlineMs: 10000 }
    }, { timeoutMs: 10000 });
    const background = Array.from({ length: 24 }, () => submit('background'));
    const start = performance.now();
    const navigation = client.request('textDocument/definition', {
      textDocument: { uri }, position: { line: 84, character: 5 }
    }).then(() => performance.now() - start);
    const [completed, visible, f12] = await Promise.all([Promise.all(background), submit('foreground'), navigation]);
    expect(completed).toHaveLength(24);
    expect(visible).toEqual(completed[0]);
    expect(samples.Background).toHaveLength(24);
    expect(samples.Interactive).toHaveLength(1);
    console.info('ARCH-R2 RPC', JSON.stringify({
      completed: completed.length, inlayUs: samples.Interactive[0], maxDiagnosticUs: Math.max(...samples.Background), f12Ms: f12
    }));
  } finally { await client.dispose(); }
}, 30000);
