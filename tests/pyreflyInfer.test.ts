import { describe, expect, it } from 'vitest';
import * as path from 'path';
import {
  MIN_PYREFLY_VERSION,
  MIN_PYREFLY_VERSION_WINDOWS,
  PLATFORM_ASSETS,
  SOURCE_WRITE_SCOPE_MANAGED,
  SOURCE_WRITE_SCOPE_USER,
  assertWritable,
  autoInstallPyrefly,
  currentPlatformAssetKey,
  discoverPyrefly,
  isPyreflyPathOnUnsupportedPython,
  isPyreflyVersionSufficient,
  minPyreflyVersion,
  parsePyreflyVersion,
  parsePyreflyStubgenCapabilities,
  probePyreflyStubgenCapabilities,
  resetPyreflyStubgenCapabilityCacheForTests,
  pyreflyManualDownloadUrls,
  pythonVersionFromBinaryPath
} from '../src/backend/pyreflyInfer';

describe('pyreflyInfer', () => {
  it('detects the two stubgen inference flags from option declarations, not prose', () => {
    const capabilities = parsePyreflyStubgenCapabilities([
      '  --check-unannotated-defs[=<BOOL>]',
      '      --infer-return-types <MODE>',
      '      Deprecated: use --unrelated-option instead'
    ].join('\n'));
    expect([...capabilities]).toEqual(['check-unannotated-defs', 'infer-return-types']);
    expect([...parsePyreflyStubgenCapabilities('This help mentions --infer-return-types but does not declare it.')]).toEqual([]);
  });

  it('memoizes capability probes by canonical binary path and exact version', async () => {
    resetPyreflyStubgenCapabilityCacheForTests();
    const calls: string[][] = [];
    const spawn = async (_command: string, args: readonly string[]) => {
      calls.push([...args]);
      return { code: 0, stdout: '--check-unannotated-defs[=<BOOL>]\n', stderr: '' };
    };
    const first = await probePyreflyStubgenCapabilities('/tools/pyrefly', '1.5.2', spawn);
    const same = await probePyreflyStubgenCapabilities('/tools/./pyrefly', '1.5.2', spawn);
    const upgraded = await probePyreflyStubgenCapabilities('/tools/pyrefly', '1.6.0', spawn);
    expect(first.cached).toBe(false);
    expect(first.unsupported).toEqual(['infer-return-types']);
    expect(same.cached).toBe(true);
    expect(upgraded.cached).toBe(false);
    expect(calls).toHaveLength(2);
  });

  describe('assertWritable (write-scope gate)', () => {
    const ws = '/ws';
    const managed = '.kbengine';

    it('allows writes inside managed dir in managed scope', () => {
      const decision = assertWritable('/ws/.kbengine/inferred/scripts/base/Avatar.py', SOURCE_WRITE_SCOPE_MANAGED, ws, managed, '/ws/scripts');
      expect(decision.allowed).toBe(true);
    });
    it('denies writes to user source in managed scope (default)', () => {
      const decision = assertWritable('/ws/scripts/base/Avatar.py', SOURCE_WRITE_SCOPE_MANAGED, ws, managed, '/ws/scripts');
      expect(decision.allowed).toBe(false);
      expect(decision.reason).toContain('outside managed dir');
    });
    it('denies writes outside both scopes even in user scope', () => {
      const decision = assertWritable('/etc/passwd', SOURCE_WRITE_SCOPE_USER, ws, managed, '/ws/scripts');
      expect(decision.allowed).toBe(false);
      expect(decision.reason).toBeDefined();
    });
    it('allows user source only in user scope (explicit opt-in)', () => {
      const decision = assertWritable('/ws/scripts/base/Avatar.py', SOURCE_WRITE_SCOPE_USER, ws, managed, '/ws/scripts');
      expect(decision.allowed).toBe(true);
    });
    it('never allows writes outside workspace root', () => {
      const decision = assertWritable('/other/place', SOURCE_WRITE_SCOPE_MANAGED, ws, managed, '/ws/scripts');
      expect(decision.allowed).toBe(false);
    });
  });

  describe('discoverPyrefly', () => {
    const noExists = () => false;
    it('honors explicit setting path when it exists', () => {
      const deps = { exists: (p: string) => p === '/opt/pyrefly', homeDir: '/home/u' };
      expect(discoverPyrefly('/opt/pyrefly', deps)).toBe('/opt/pyrefly');
    });
    it('falls back to PATH search', () => {
      // WIN-3:envPath 按平台分隔符拼——win32 split(';') 下 ':' 串不切分。
      const deps = {
        exists: (p: string) => p === '/usr/local/bin/pyrefly',
        envPath: ['/usr/bin', '/usr/local/bin'].join(path.delimiter),
        homeDir: '/home/u'
      };
      expect(discoverPyrefly('', deps)).toBe('/usr/local/bin/pyrefly');
    });
    it('falls back to pipx default location (~/.local/bin)', () => {
      const deps = { exists: (p: string) => p === '/home/u/.local/bin/pyrefly', envPath: '/usr/bin', homeDir: '/home/u' };
      expect(discoverPyrefly('', deps)).toBe('/home/u/.local/bin/pyrefly');
    });
    it('falls back to USERPROFILE pipx location when HOME is unset (Windows)', () => {
      // Host-agnostic assertion: pathApiFor joins by input style, so match the
      // normalized tail instead of pinning a separator flavor.
      const deps = {
        exists: (p: string) => p.replace(/\\/g, '/').endsWith('C:/Users/u/.local/bin/pyrefly.exe'),
        envPath: 'C:\\bin;C:\\Windows',
        userProfileDir: 'C:\\Users\\u'
      };
      expect(discoverPyrefly('', deps)).not.toBeNull();
    });
    it('tries both binary names under the Windows home fallback', () => {
      const deps = {
        exists: (p: string) => p.replace(/\\/g, '/').endsWith('C:/Users/u/.local/bin/pyrefly'),
        envPath: 'C:\\bin;C:\\Windows',
        userProfileDir: 'C:\\Users\\u'
      };
      expect(discoverPyrefly('', deps)).not.toBeNull();
    });
    it('HOME keeps precedence over USERPROFILE in the pipx fallback', () => {
      const deps = {
        exists: (p: string) => p === '/home/u/.local/bin/pyrefly' || p === 'C:\\Users\\u\\.local\\bin\\pyrefly',
        envPath: '/usr/bin',
        homeDir: '/home/u',
        userProfileDir: 'C:\\Users\\u'
      };
      expect(discoverPyrefly('', deps)).toBe('/home/u/.local/bin/pyrefly');
    });
    it('returns null when not found anywhere', () => {
      expect(discoverPyrefly('', { exists: noExists, envPath: '/usr/bin', homeDir: '/home/u' })).toBeNull();
    });
    it('returns null when setting path does not exist', () => {
      expect(discoverPyrefly('/nope', { exists: noExists })).toBeNull();
    });
  });

  describe('version gate (INFER-VERSION-GATE-001)', () => {
    it('parses the first three-component semver out of --version output', () => {
      expect(parsePyreflyVersion('pyrefly 1.5.1')).toBe('1.5.1');
      expect(parsePyreflyVersion('1.2.0')).toBe('1.2.0');
      expect(parsePyreflyVersion('pyrefly 0.14.0 (build 9f3c)')).toBe('0.14.0');
      expect(parsePyreflyVersion('pyrefly beta snapshot')).toBeNull();
      expect(parsePyreflyVersion('')).toBeNull();
      // K-INFER-VERSION-GATE-002: wrapper binaries often banner on stderr;
      // stdout wins when both streams carry a semver.
      expect(parsePyreflyVersion('', 'pyrefly 1.4.0')).toBe('1.4.0');
      expect(parsePyreflyVersion('pyrefly 1.5.1', 'legacy 0.9.9')).toBe('1.5.1');
      expect(parsePyreflyVersion('', 'unrelated banner')).toBeNull();
    });

    it('accepts 1.5.1 / 1.2.0, rejects 0.14.0 and unknown versions', () => {
      expect(isPyreflyVersionSufficient('1.5.1')).toBe(true);
      expect(isPyreflyVersionSufficient('1.2.0')).toBe(true);
      expect(isPyreflyVersionSufficient('1.3.7')).toBe(true);
      expect(isPyreflyVersionSufficient('0.14.0')).toBe(false);
      expect(isPyreflyVersionSufficient('1.1.9')).toBe(false);
      // Unparsable = unknown version, treated the same; never admitted to a doomed stubgen
      expect(isPyreflyVersionSufficient(null)).toBe(false);
      expect(isPyreflyVersionSufficient('garbage')).toBe(false);
      expect(isPyreflyVersionSufficient('1.2')).toBe(false);
    });

    // PYREFLY-WIN37 root-cause revision: 1.5.1's Windows stubgen exits 0 while
    // writing no .pyi (fixed in 1.5.2, user-verified on a real Windows
    // workspace). The floor is platform-conditional so the other platforms keep
    // the 1.2.0 stubgen floor.
    it('windows floor: minPyreflyVersion raises to 1.5.2 on win32 only', () => {
      expect(MIN_PYREFLY_VERSION_WINDOWS).toBe('1.5.2');
      expect(minPyreflyVersion('win32')).toBe('1.5.2');
      expect(minPyreflyVersion('linux')).toBe(MIN_PYREFLY_VERSION);
      expect(minPyreflyVersion('darwin')).toBe(MIN_PYREFLY_VERSION);
      expect(minPyreflyVersion()).toBe(minPyreflyVersion(process.platform));
    });

    it('windows floor rejects 1.5.1 but admits 1.5.2; the linux floor still admits 1.5.1', () => {
      expect(isPyreflyVersionSufficient('1.5.1', minPyreflyVersion('win32'))).toBe(false);
      expect(isPyreflyVersionSufficient('1.5.2', minPyreflyVersion('win32'))).toBe(true);
      expect(isPyreflyVersionSufficient('1.5.1', minPyreflyVersion('linux'))).toBe(true);
      expect(isPyreflyVersionSufficient('1.2.0', minPyreflyVersion('win32'))).toBe(false);
    });

    it('manual download urls pin the platform floor', () => {
      const win = pyreflyManualDownloadUrls(minPyreflyVersion('win32'), 'windows-x86_64')!;
      expect(win.assetUrl).toBe('https://github.com/facebook/pyrefly/releases/download/1.5.2/pyrefly-windows-x86_64.zip');
      const linux = pyreflyManualDownloadUrls(minPyreflyVersion('linux'), 'linux-x86_64')!;
      expect(linux.assetUrl).toBe('https://github.com/facebook/pyrefly/releases/download/1.2.0/pyrefly-linux-x86_64.tar.gz');
    });

    it('auto-install: pip success; windows falls back to python -m pip; posix tries pip only', async () => {
      const directCalls: string[][] = [];
      const ok = await autoInstallPyrefly(async (command, args) => {
        directCalls.push([command, ...args]);
        return { code: 0, stdout: '', stderr: '' };
      }, false);
      expect(ok).toBe(true);
      expect(directCalls).toEqual([['pip', 'install', 'pyrefly']]);

      const winCalls: string[][] = [];
      const viaFallback = await autoInstallPyrefly(async (command, args) => {
        winCalls.push([command, ...args]);
        return winCalls.length === 1
          ? { code: 1, stdout: '', stderr: 'pip not found' }
          : { code: 0, stdout: '', stderr: '' };
      }, true);
      expect(viaFallback).toBe(true);
      expect(winCalls).toEqual([
        ['pip', 'install', 'pyrefly'],
        ['python', '-m', 'pip', 'install', 'pyrefly']
      ]);

      const posixBothFailCalls: string[][] = [];
      const failed = await autoInstallPyrefly(async (command, args) => {
        posixBothFailCalls.push([command, ...args]);
        return { code: 1, stdout: '', stderr: '' };
      }, false);
      expect(failed).toBe(false);
      expect(posixBothFailCalls).toEqual([['pip', 'install', 'pyrefly']]);

      const winBothFailCalls: string[][] = [];
      const winFailed = await autoInstallPyrefly(async (command, args) => {
        winBothFailCalls.push([command, ...args]);
        return { code: 1, stdout: '', stderr: '' };
      }, true);
      expect(winFailed).toBe(false);
      expect(winBothFailCalls).toEqual([
        ['pip', 'install', 'pyrefly'],
        ['python', '-m', 'pip', 'install', 'pyrefly']
      ]);
    });
  });

  describe('interpreter provenance (PYREFLY-WIN37)', () => {
    it('reads a pythonXY version directory out of the binary path', () => {
      // The reported real-machine shape: pyrefly.exe inside a Python 3.7 install.
      expect(pythonVersionFromBinaryPath('C:\\Users\\Administrator\\AppData\\Local\\Programs\\Python\\Python37\\Scripts\\pyrefly.exe'))
        .toEqual({ major: 3, minor: 7 });
      expect(pythonVersionFromBinaryPath('c:/python37/scripts/pyrefly.exe')).toEqual({ major: 3, minor: 7 });
      expect(pythonVersionFromBinaryPath('/opt/Python312/bin/pyrefly')).toEqual({ major: 3, minor: 12 });
      expect(pythonVersionFromBinaryPath('D:\\py\\Python39\\Scripts\\pyrefly.exe')).toEqual({ major: 3, minor: 9 });
      // pythonXY must be its own path segment: these shapes never match.
      expect(pythonVersionFromBinaryPath('/usr/local/bin/pyrefly')).toBeNull();
      expect(pythonVersionFromBinaryPath('C:\\tools\\pyrefly.exe')).toBeNull();
      // Bare `python3`, dot-forms (python3.14 site-packages) and pypy do not match.
      expect(pythonVersionFromBinaryPath('C:\\venv\\python3\\Scripts\\pyrefly.exe')).toBeNull();
      expect(pythonVersionFromBinaryPath('/home/u/venv/lib/python3.14/site-packages/pyrefly')).toBeNull();
      expect(pythonVersionFromBinaryPath('C:\\pypy37\\Scripts\\pyrefly.exe')).toBeNull();
    });

    it('flags only installs older than the pyrefly floor (>= 3.8)', () => {
      expect(isPyreflyPathOnUnsupportedPython('C:\\Python\\Python37\\Scripts\\pyrefly.exe')).toBe(true);
      expect(isPyreflyPathOnUnsupportedPython('C:\\Python\\Python36\\Scripts\\pyrefly.exe')).toBe(true);
      expect(isPyreflyPathOnUnsupportedPython('C:\\Python\\Python27\\Scripts\\pyrefly.exe')).toBe(true);
      // 3.8 is the floor itself; 3.12 and undetectable paths stay quiet.
      expect(isPyreflyPathOnUnsupportedPython('C:\\Python\\Python38\\Scripts\\pyrefly.exe')).toBe(false);
      expect(isPyreflyPathOnUnsupportedPython('C:\\Python\\Python312\\Scripts\\pyrefly.exe')).toBe(false);
      expect(isPyreflyPathOnUnsupportedPython('/opt/pyrefly')).toBe(false);
    });
  });

  describe('manual offline download URLs (INFER-VERSION-GATE-001 follow-up)', () => {
    it('maps every platform onto the real release asset name', () => {
      // Asset names follow the real gh api repos/facebook/pyrefly/releases/latest
      // listing (2026-12-02 tag 1.5.1: windows ships .zip; sha256 sits next to it)
      expect(PLATFORM_ASSETS['windows-x86_64']).toBe('pyrefly-windows-x86_64.zip');
      expect(PLATFORM_ASSETS['windows-arm64']).toBe('pyrefly-windows-arm64.zip');
      expect(PLATFORM_ASSETS['linux-x86_64']).toBe('pyrefly-linux-x86_64.tar.gz');
      expect(PLATFORM_ASSETS['linux-arm64']).toBe('pyrefly-linux-arm64.tar.gz');
      expect(PLATFORM_ASSETS['macos-arm64']).toBe('pyrefly-macos-arm64.tar.gz');
      expect(PLATFORM_ASSETS['darwin-x86_64']).toBe('pyrefly-macos-x86_64.tar.gz');

      expect(currentPlatformAssetKey('win32', 'x64')).toBe('windows-x86_64');
      expect(currentPlatformAssetKey('win32', 'arm64')).toBe('windows-arm64');
      expect(currentPlatformAssetKey('linux', 'x64')).toBe('linux-x86_64');
      expect(currentPlatformAssetKey('linux', 'arm64')).toBe('linux-arm64');
      expect(currentPlatformAssetKey('darwin', 'arm64')).toBe('macos-arm64');
      expect(currentPlatformAssetKey('darwin', 'x64')).toBe('darwin-x86_64');
      expect(currentPlatformAssetKey('freebsd', 'x64')).toBeNull();
    });

    it('builds the URL set with the release version embedded (latest version in URL)', () => {
      const urls = pyreflyManualDownloadUrls('1.5.1', 'windows-x86_64')!;
      expect(urls.assetUrl).toBe('https://github.com/facebook/pyrefly/releases/download/1.5.1/pyrefly-windows-x86_64.zip');
      expect(urls.sha256Url).toBe('https://github.com/facebook/pyrefly/releases/download/1.5.1/pyrefly-windows-x86_64.zip.sha256');
      expect(urls.pypiUrl).toBe('https://pypi.org/project/pyrefly/1.5.1/#files');
      expect(urls.releasesPage).toBe('https://github.com/facebook/pyrefly/releases/latest');

      // Offline manual face pins the gate floor: the version sits in the URL, artifacts known to pass
      const floor = pyreflyManualDownloadUrls(MIN_PYREFLY_VERSION, 'linux-arm64')!;
      expect(floor.assetUrl).toContain(`download/${MIN_PYREFLY_VERSION}/`);
      expect(floor.pypiUrl).toContain(`/project/pyrefly/${MIN_PYREFLY_VERSION}/`);

      expect(pyreflyManualDownloadUrls('1.5.1', 'sunos')).toBeNull();
    });
  });
});
