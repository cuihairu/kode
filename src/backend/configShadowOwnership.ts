import { createHash } from 'crypto';

export function signedShadow(body: string): string {
  const hash = createHash('sha256').update(body).digest('hex');
  return body + '# kode-config-sha256: ' + hash + '\n';
}

export function isGeneratedConfigShadow(text: string): boolean {
  const marker = text.lastIndexOf('\n# kode-config-sha256: ');
  return marker >= 0 && signedShadow(text.slice(0, marker + 1)) === text;
}
