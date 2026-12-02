import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  activationTraceLine,
  readBuildCommit,
  readPackageVersion
} from '../src/backend/buildCommit';

// IDE-UX-015: the activation trace reads the ACTUAL package version (from the
// installed package.json, same file the manifest ships) and the build commit
// (out/buildCommit.json written at build time) — never a compile-time
// constant, so the log reconciles with the manifest and the build metadata
// by construction. Missing files degrade to 'unknown' without guessing.

let root = '';

afterEach(() => {
  if (root) {
    fs.rmSync(root, { recursive: true, force: true });
    root = '';
  }
});

const makeExt = (files: Record<string, string>): string => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-act-trace-'));
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  return root;
};

describe('readPackageVersion', () => {
  it('reads the version from the installed package.json', () => {
    const ext = makeExt({ 'package.json': '{"name":"kode","version":"1.2.3"}' });
    expect(readPackageVersion(ext)).toBe('1.2.3');
  });

  it('missing/odd package.json degrades to unknown, never guesses', () => {
    expect(readPackageVersion(makeExt({}))).toBe('unknown');
    expect(readPackageVersion(makeExt({ 'package.json': '{"version":42}' }))).toBe('unknown');
  });
});

describe('activationTraceLine', () => {
  it('carries the actual version and the build commit next to host facts', () => {
    const line = activationTraceLine('1.2.3', 'abc1234', 'linux', 'x64', '/ext');
    expect(line).toContain('v1.2.3');
    expect(line).toContain('commit=abc1234');
    expect(line).toContain('host=linux');
    expect(line).toContain('arch=x64');
    expect(line).toContain('ext=/ext');
  });

  it('unknown facts are visible as unknown, not silently dropped', () => {
    const line = activationTraceLine('unknown', 'unknown', 'win32', 'x64', 'C:\\ext');
    expect(line).toContain('vunknown');
    expect(line).toContain('commit=unknown');
  });
});

describe('readBuildCommit (existing contract, kept green)', () => {
  it('reads out/buildCommit.json; corrupt file = unknown', () => {
    const ext = makeExt({ 'out/buildCommit.json': '{"commit":"deadbeef"}' });
    expect(readBuildCommit(ext)).toBe('deadbeef');
    const broken = makeExt({ 'out/buildCommit.json': 'not json' });
    expect(readBuildCommit(broken)).toBe('unknown');
  });
});
