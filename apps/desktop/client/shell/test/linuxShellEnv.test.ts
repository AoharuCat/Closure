import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { spawn } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import {
  getCachedLinuxHydratedPath,
  getLinuxStaticUserBinDirs,
  hydrateLinuxProcessPath,
  mergeLinuxPathWithUserBins,
  parseLinuxShellEnvOutput,
  resetLinuxShellEnvCacheForTest,
} from '@closure/shell-core/platform/adapter/linux/shellEnv';

afterEach(() => {
  resetLinuxShellEnvCacheForTest();
});

function createFakeSpawn(stdoutData: string): typeof spawn {
  return (() => {
    const child = new EventEmitter() as EventEmitter & {
      pid: number;
      stdout: PassThrough;
      stderr: PassThrough;
      kill: () => boolean;
    };
    child.pid = 4242;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => true;
    queueMicrotask(() => {
      child.stdout.end(stdoutData);
      child.emit('close', 0);
    });
    return child;
  }) as unknown as typeof spawn;
}

describe('platform/adapter/linux/shellEnv', () => {
  it('merges static Linux user bin dirs without duplicates', () => {
    const dirs = getLinuxStaticUserBinDirs('/home/alice');
    expect(dirs).toContain('/home/alice/.local/bin');
    expect(dirs).toContain('/home/alice/.npm-global/bin');

    const merged = mergeLinuxPathWithUserBins('/usr/bin:/home/alice/.local/bin', '/home/alice');
    const parts = merged.split(':');
    expect(parts.filter((p) => p === '/home/alice/.local/bin')).toHaveLength(1);
    expect(parts).toContain('/usr/bin');
  });

  it('parses marker-delimited login shell env output and strips noisy banners', () => {
    const stdout = [
      'Welcome to Ubuntu 24.04',
      '__S__',
      'PATH=/opt/node/bin:/usr/bin:/bin',
      'HTTPS_PROXY=http://127.0.0.1:7890',
      'UNSAFE_IGNORE=should-not-pass',
      '__E__',
    ].join('\n');

    const parsed = parseLinuxShellEnvOutput(stdout, '__S__', '__E__');
    expect(parsed.PATH).toBe('/opt/node/bin:/usr/bin:/bin');
    expect(parsed.HTTPS_PROXY).toBe('http://127.0.0.1:7890');
    expect('UNSAFE_IGNORE' in parsed).toBe(false);
  });

  it('hydrates Linux PATH using injected login shell spawner and updates cached path', async () => {
    const env: NodeJS.ProcessEnv = {
      PATH: '/usr/bin:/bin',
      HOME: '/home/alice',
      SHELL: '/bin/bash',
    };
    const res = await hydrateLinuxProcessPath(
      { timeoutMs: 2_000 },
      {
        env,
        homeDir: '/home/alice',
        readFileTextFn: async () => '/bin/bash\n',
        isExecutableFileFn: async (p) => p === '/bin/bash',
        isExistingDirFn: async () => true,
        spawnFn: createFakeSpawn(
          '__CLOSURE_LINUX_ENV_START__\nPATH=/home/alice/.local/bin:/usr/bin:/bin\n__CLOSURE_LINUX_ENV_END__\n',
        ),
      },
    );
    expect(res.path).toContain('/home/alice/.local/bin');
    expect(getCachedLinuxHydratedPath(env, '/home/alice')).toContain('/home/alice/.local/bin');
  });
});
