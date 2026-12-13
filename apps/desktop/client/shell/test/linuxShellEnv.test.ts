import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  _setLinuxShellEnvDepsForTest,
  ensureLinuxShellEnvHydrated,
  getCachedLinuxShellProxyEnv,
  getLinuxStaticUserBinDirs,
  mergeLinuxPathWithUserBins,
  parseLinuxShellEnvOutput,
  resetLinuxShellEnvCacheForTest,
  resolveSafeLinuxLoginShell,
} from '../main/bootstrap/linuxShellEnv';

const tempDirs: string[] = [];

afterEach(async () => {
  _setLinuxShellEnvDepsForTest(null);
  resetLinuxShellEnvCacheForTest();
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

function createFakeChild(pid = 4242) {
  const child = new EventEmitter() as EventEmitter & {
    pid: number;
    stdout: PassThrough;
    kill: ReturnType<typeof vi.fn>;
  };
  child.pid = pid;
  child.stdout = new PassThrough();
  child.kill = vi.fn(() => true);
  return child;
}

describe('bootstrap/linuxShellEnv', () => {
  it('returns no-op on non-linux platforms and when CLOSURE_SKIP_SHELL_PATH=1', async () => {
    const spawnSpy = vi.fn();
    _setLinuxShellEnvDepsForTest({
      platform: 'darwin',
      env: { PATH: '/usr/bin' },
      spawnFn: spawnSpy as never,
    });
    expect(await ensureLinuxShellEnvHydrated()).toEqual({
      hydrated: false,
      addedPathDirs: [],
      hydratedProxyKeys: [],
      timedOut: false,
    });
    expect(spawnSpy).not.toHaveBeenCalled();

    _setLinuxShellEnvDepsForTest({
      platform: 'linux',
      env: { PATH: '/usr/bin', CLOSURE_SKIP_SHELL_PATH: '1' },
      spawnFn: spawnSpy as never,
    });
    expect(await ensureLinuxShellEnvHydrated()).toEqual({
      hydrated: false,
      addedPathDirs: [],
      hydratedProxyKeys: [],
      timedOut: false,
    });
    expect(spawnSpy).not.toHaveBeenCalled();
  });

  it('validates login shell against /etc/shells and allowlist, falling back to /bin/bash -> /bin/sh', () => {
    const etcShells = '# comment\n/bin/sh\n/bin/bash\n/usr/bin/fish\n/opt/custom/zsh\n';
    const executables = new Set(['/bin/bash', '/bin/sh', '/usr/bin/fish', '/opt/custom/zsh']);
    const deps = {
      readEtcShells: () => etcShells,
      isExecutableFile: (p: string) => executables.has(p),
    };

    expect(resolveSafeLinuxLoginShell('/usr/bin/fish', deps)).toBe('/usr/bin/fish');
    expect(resolveSafeLinuxLoginShell('/opt/custom/zsh', deps)).toBe('/opt/custom/zsh');
    // Rejects relative paths, whitespace/injection, unlisted shells, and non-executable files.
    expect(resolveSafeLinuxLoginShell('bash', deps)).toBe('/bin/bash');
    expect(resolveSafeLinuxLoginShell('/bin/bash -c evil', deps)).toBe('/bin/bash');
    expect(resolveSafeLinuxLoginShell('/tmp/evil-shell', deps)).toBe('/bin/bash');

    const shOnly = {
      readEtcShells: () => '/bin/sh\n',
      isExecutableFile: (p: string) => p === '/bin/sh',
    };
    expect(resolveSafeLinuxLoginShell('/usr/bin/zsh', shOnly)).toBe('/bin/sh');
  });

  it('extracts allowlisted env between random sentinels while filtering shell functions and secrets', () => {
    const start = '__CLOSURE_ENV_START_test-uuid__';
    const end = '__CLOSURE_ENV_END_test-uuid__';
    const raw = [
      'Welcome banner with PATH=/evil/banner\n',
      start,
      '\n',
      [
        'PATH=/home/u/.nvm/versions/node/v22.0.0/bin:/usr/bin',
        'HTTPS_PROXY=http://127.0.0.1:7890',
        'http_proxy=http://127.0.0.1:7890',
        'NO_PROXY=localhost,127.0.0.1,.corp.local',
        'ALL_PROXY=not-a-valid-url',
        'HTTP_PROXY=() { :; }; echo pwned',
        'SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt',
        'NODE_EXTRA_CA_CERTS=relative/ca.pem',
        'OPENAI_API_KEY=sk-secret-must-not-extract',
        'BASH_FUNC_myfn%%=() { echo hi; }',
      ].join('\0'),
      '\n',
      end,
      '\nPATH=/trailing/noise\n',
    ].join('');

    expect(parseLinuxShellEnvOutput(raw, start, end)).toEqual({
      PATH: '/home/u/.nvm/versions/node/v22.0.0/bin:/usr/bin',
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      http_proxy: 'http://127.0.0.1:7890',
      NO_PROXY: 'localhost,127.0.0.1,.corp.local',
      SSL_CERT_FILE: '/etc/ssl/certs/ca-certificates.crt',
    });
  });

  it('scans nvm and fnm node bin dirs in descending semver order and merges existing static user bins', async () => {
    const fakeHome = await mkdtemp(path.join(os.tmpdir(), 'closure-linux-shell-home-'));
    tempDirs.push(fakeHome);
    const localBin = path.join(fakeHome, '.local', 'bin');
    const cargoBin = path.join(fakeHome, '.cargo', 'bin');
    const nvm18 = path.join(fakeHome, '.nvm', 'versions', 'node', 'v18.20.4', 'bin');
    const nvm22 = path.join(fakeHome, '.nvm', 'versions', 'node', 'v22.14.0', 'bin');
    const nvm20 = path.join(fakeHome, '.nvm', 'versions', 'node', 'v20.11.0', 'bin');
    const fnm24 = path.join(fakeHome, '.fnm', 'node-versions', 'v24.1.0', 'installation', 'bin');
    const fnm21 = path.join(fakeHome, '.fnm', 'node-versions', 'v21.7.0', 'installation', 'bin');
    for (const dir of [localBin, cargoBin, nvm18, nvm22, nvm20, fnm24, fnm21]) {
      await mkdir(dir, { recursive: true });
    }

    const staticDirs = getLinuxStaticUserBinDirs(fakeHome);
    expect(staticDirs).toEqual(
      expect.arrayContaining([
        localBin,
        path.join(fakeHome, '.npm-global', 'bin'),
        path.join(fakeHome, '.volta', 'bin'),
        path.join(fakeHome, '.asdf', 'shims'),
        path.join(fakeHome, '.mise', 'shims'),
        cargoBin,
        path.join(fakeHome, '.bun', 'bin'),
        path.join(fakeHome, '.local', 'share', 'pnpm'),
        '/home/linuxbrew/.linuxbrew/bin',
        '/snap/bin',
        '/usr/local/bin',
        '/usr/bin',
        '/bin',
      ]),
    );
    // Native system bin dirs MUST strictly precede Snap wrappers.
    expect(staticDirs.indexOf('/usr/local/bin')).toBeLessThan(staticDirs.indexOf('/snap/bin'));
    expect(staticDirs.indexOf('/usr/bin')).toBeLessThan(staticDirs.indexOf('/snap/bin'));
    expect(staticDirs.indexOf('/bin')).toBeLessThan(staticDirs.indexOf('/snap/bin'));
    // Semver descending order for nvm and fnm.
    expect(staticDirs.indexOf(nvm22)).toBeLessThan(staticDirs.indexOf(nvm20));
    expect(staticDirs.indexOf(nvm20)).toBeLessThan(staticDirs.indexOf(nvm18));
    expect(staticDirs.indexOf(fnm24)).toBeLessThan(staticDirs.indexOf(fnm21));

    const merged = mergeLinuxPathWithUserBins(cargoBin, fakeHome);
    const delim = process.platform === 'win32' ? path.delimiter : ':';
    const parts = merged.split(delim);
    // Original PATH entry stays first and is never duplicated.
    expect(parts[0]).toBe(cargoBin);
    expect(parts.filter((p) => p === cargoBin)).toHaveLength(1);
    expect(parts).toContain(localBin);
    expect(parts).toContain(nvm22);
    expect(parts).toContain(fnm24);
    // Non-existent user dir is not appended into PATH.
    expect(parts).not.toContain(path.join(fakeHome, '.volta', 'bin'));
  });

  it('hydrates once (single-flight), preserves explicit env vars, and caches proxy keys', async () => {
    const env: NodeJS.ProcessEnv = {
      SHELL: '/usr/bin/fish',
      PATH: '/usr/bin:/bin',
      HTTP_PROXY: 'http://127.0.0.1:9999', // Explicit env must NOT be overwritten.
    };
    const existingDirs = new Set([
      '/home/alice',
      '/home/alice/.local/bin',
      '/usr/bin',
      '/bin',
      '/opt/custom/bin',
    ]);
    let spawnCount = 0;

    _setLinuxShellEnvDepsForTest({
      platform: 'linux',
      env,
      homedir: () => '/home/alice',
      readEtcShells: () => '/bin/bash\n/usr/bin/fish\n',
      isExecutableFile: (p) => p === '/usr/bin/fish',
      isExistingDir: (d) => existingDirs.has(d),
      spawnFn: ((_shell: string, args: readonly string[], opts: { detached?: boolean }) => {
        spawnCount++;
        expect(args[0]).toBe('-lc');
        expect(opts.detached).toBe(true);
        const script = args[1] ?? '';
        const startMatch = /__CLOSURE_ENV_START_[0-9a-f-]+__/.exec(script);
        const endMatch = /__CLOSURE_ENV_END_[0-9a-f-]+__/.exec(script);
        const child = createFakeChild(7777);
        queueMicrotask(() => {
          child.stdout.write(
            `${startMatch![0]}\n` +
              [
                'PATH=/opt/custom/bin:/usr/bin',
                'HTTP_PROXY=http://127.0.0.1:7890',
                'HTTPS_PROXY=http://127.0.0.1:7890',
                'SSL_CERT_FILE=/etc/ssl/custom.pem',
              ].join('\0') +
              `\n${endMatch![0]}\n`,
          );
          child.stdout.end();
          child.emit('close', 0);
        });
        return child;
      }) as never,
    });

    const [first, second] = await Promise.all([
      ensureLinuxShellEnvHydrated(),
      ensureLinuxShellEnvHydrated(),
    ]);
    expect(spawnCount).toBe(1);
    expect(first).toEqual(second);
    expect(first.hydrated).toBe(true);
    expect(first.timedOut).toBe(false);
    expect(first.addedPathDirs).toEqual(['/opt/custom/bin', '/home/alice/.local/bin']);
    expect(first.hydratedProxyKeys).toEqual(['HTTPS_PROXY']);
    // Original PATH order preserved first.
    expect(env.PATH).toBe('/usr/bin:/bin:/opt/custom/bin:/home/alice/.local/bin');
    // Explicit HTTP_PROXY kept untouched; unset HTTPS_PROXY & SSL_CERT_FILE hydrated.
    expect(env.HTTP_PROXY).toBe('http://127.0.0.1:9999');
    expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:7890');
    expect(env.SSL_CERT_FILE).toBe('/etc/ssl/custom.pem');
    expect(getCachedLinuxShellProxyEnv()).toEqual({
      HTTP_PROXY: 'http://127.0.0.1:7890',
      HTTPS_PROXY: 'http://127.0.0.1:7890',
    });
  });

  it('kills hung login shell process group (-pid SIGKILL) on hard timeout and falls back to static bins', async () => {
    const env: NodeJS.ProcessEnv = { SHELL: '/bin/bash', PATH: '/usr/bin' };
    const killedCalls: Array<{ pid: number; signal: NodeJS.Signals }> = [];

    _setLinuxShellEnvDepsForTest({
      platform: 'linux',
      env,
      homedir: () => '/home/bob',
      readEtcShells: () => '/bin/bash\n',
      isExecutableFile: (p) => p === '/bin/bash',
      isExistingDir: (d) => d === '/home/bob' || d === '/home/bob/.local/bin' || d === '/usr/bin',
      killProcess: (pid, signal) => {
        killedCalls.push({ pid, signal });
      },
      spawnFn: (() => createFakeChild(8888)) as never,
    });

    const res = await ensureLinuxShellEnvHydrated({ timeoutMs: 100 });
    expect(res.timedOut).toBe(true);
    expect(killedCalls).toEqual([{ pid: -8888, signal: 'SIGKILL' }]);
    expect(res.addedPathDirs).toContain('/home/bob/.local/bin');
    expect(env.PATH).toBe('/usr/bin:/home/bob/.local/bin');
  });

  it('enforces the 256 KiB stdout cap and terminates runaway login shells', async () => {
    const env: NodeJS.ProcessEnv = { SHELL: '/bin/bash', PATH: '/usr/bin' };
    const killedCalls: Array<{ pid: number; signal: NodeJS.Signals }> = [];

    _setLinuxShellEnvDepsForTest({
      platform: 'linux',
      env,
      homedir: () => '/home/carol',
      readEtcShells: () => '/bin/bash\n',
      isExecutableFile: (p) => p === '/bin/bash',
      isExistingDir: (d) => d === '/home/carol' || d === '/usr/bin',
      killProcess: (pid, signal) => {
        killedCalls.push({ pid, signal });
      },
      spawnFn: (() => {
        const child = createFakeChild(9999);
        queueMicrotask(() => {
          child.stdout.write(Buffer.alloc(300 * 1024, 0x41));
        });
        return child;
      }) as never,
    });

    const res = await ensureLinuxShellEnvHydrated({ timeoutMs: 500 });
    expect(res.timedOut).toBe(false);
    expect(killedCalls).toEqual([{ pid: -9999, signal: 'SIGKILL' }]);
  });
});
