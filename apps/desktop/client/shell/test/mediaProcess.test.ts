import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it } from 'vitest';
import {
  _resetManagedToolsStateForTest,
  _setManagedToolsDepsForTest,
  _setManagedToolsRootForTest,
} from '@closure/media-research/research/managedTools';
import {
  findMediaExecutable,
  runMediaWorker,
} from '@closure/media-research/research/media/mediaProcess';
import { rmBestEffort } from './rmBestEffort';

it('isolates all DSH homes and really terminates its OS worker and FFmpeg descendant, not another process', async () => {
  const base = realpathSync(os.tmpdir());
  const root = mkdtempSync(path.join(base, 'closure-media-process-'));
  const marker = path.join(root, 'ready.json');
  const controller = new AbortController();
  const witness = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    windowsHide: true,
    stdio: 'ignore',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  let result: Promise<unknown> | undefined;
  try {
    result = runMediaWorker({
      projectPath: root,
      directory: path.join(root, 'owned'),
      executables: {
        node: process.execPath,
        worker: path.resolve('test/fixtures/mediaCancellationWorker.mjs'),
        ffmpeg: findMediaExecutable('ffmpeg'),
        ffprobe: 'unused',
      },
      request: { marker },
      deadlineMs: 30_000,
      signal: controller.signal,
    });
    let failure: unknown;
    void result.catch((error) => {
      failure = error;
    });
    const startupDeadline = Date.now() + 20_000;
    while (!existsSync(marker) && !failure && Date.now() < startupDeadline) await delay(30);
    if (failure) throw failure;
    expect(existsSync(marker)).toBe(true);
    const proof = JSON.parse(readFileSync(marker, 'utf8'));
    expect(proof.worker).not.toBe(process.pid);
    expect(() => process.kill(proof.descendant, 0)).not.toThrow();
    for (const key of ['DSH_HOME', 'DSH_VIDEO_CACHE_DIR', 'DSH_VIDEO_MEDIA_DIR', 'TEMP', 'TMP']) {
      expect(path.relative(path.join(root, 'owned'), proof.env[key])).not.toMatch(/^\.\./);
      expect(proof.env[key]).toBeTruthy();
    }
    expect(proof.env.GOOGLE_API_KEY).toBeUndefined();
    controller.abort();
    await expect(result).rejects.toThrow('media-operation-cancelled');
    for (const pid of [proof.worker, proof.descendant])
      expect(() => process.kill(pid, 0)).toThrow();
    expect(() => process.kill(witness.pid!, 0)).not.toThrow();
  } finally {
    controller.abort();
    await result?.catch(() => {});
    witness.kill();
    rmBestEffort(root);
  }
}, 40_000);

it.runIf(process.platform === 'win32')(
  'reports a real process tree stop failure promptly while the worker is still alive',
  async () => {
    const base = realpathSync(os.tmpdir());
    const root = mkdtempSync(path.join(base, 'closure-media-stop-failure-')),
      marker = path.join(root, 'ready.json');
    const controller = new AbortController(),
      originalSystemRoot = process.env.SystemRoot;
    let result: Promise<unknown> | undefined, pid: number | undefined;
    try {
      result = runMediaWorker({
        projectPath: root,
        directory: path.join(root, 'owned'),
        executables: {
          node: process.execPath,
          worker: path.resolve('test/fixtures/mediaCancellationWorker.mjs'),
          ffmpeg: findMediaExecutable('ffmpeg'),
          ffprobe: 'unused',
        },
        request: { marker },
        deadlineMs: 60_000,
        signal: controller.signal,
        onSpawn(value) {
          pid = value;
        },
      });
      let failure: unknown;
      void result.catch((error) => {
        failure = error;
      });
      const until = Date.now() + 20_000;
      while (!existsSync(marker) && !failure && Date.now() < until) await delay(30);
      if (failure) throw failure;
      expect(existsSync(marker)).toBe(true);
      const proof = JSON.parse(readFileSync(marker, 'utf8'));
      // Only this fixture's terminator lookup fails. The already-running worker keeps its original environment.
      process.env.SystemRoot = path.join(root, 'missing-system-root');
      controller.abort();
      const outcome = await Promise.race([
        result.then(
          () => 'unexpected-success',
          (error) => String(error),
        ),
        delay(3000).then(() => 'still-waiting-for-close'),
      ]);
      expect(outcome).toContain('media-process-tree-stop-failed:pid=' + pid);
      expect(outcome).toContain('ENOENT');
      expect(() => process.kill(proof.worker, 0)).not.toThrow();
      expect(() => process.kill(proof.descendant, 0)).not.toThrow();
    } finally {
      if (originalSystemRoot === undefined) delete process.env.SystemRoot;
      else process.env.SystemRoot = originalSystemRoot;
      if (pid)
        execFileSync(
          path.join(originalSystemRoot ?? 'C:/Windows', 'System32/taskkill.exe'),
          ['/PID', String(pid), '/T', '/F'],
          { windowsHide: true, stdio: 'ignore' },
        );
      await result?.catch(() => {});
      rmBestEffort(root);
    }
  },
  40_000,
);

it('resolves ffmpeg/ffprobe via managedTools 3-tier discovery when PATH is empty and surfaces actionable settings hint when missing', () => {
  const base = realpathSync(os.tmpdir());
  const root = mkdtempSync(path.join(base, 'closure-managed-ffmpeg-'));
  const originalPath = process.env.PATH;
  const originalWinPath = process.env.Path;
  try {
    process.env.PATH = '';
    process.env.Path = '';
    _setManagedToolsRootForTest(root);
    _setManagedToolsDepsForTest({
      env: {},
      homedir: root,
      platform: 'win32',
      verifyExecFn: async () => 'ffmpeg version 7.1',
    });

    expect(() => findMediaExecutable('ffmpeg')).toThrow(/设置 → 联网研究 → 本地媒体与扩展组件/);

    const managedFfmpegDir = path.join(root, 'managed-tools', 'ffmpeg');
    mkdirSync(managedFfmpegDir, { recursive: true });
    const fakeFfmpeg = path.join(managedFfmpegDir, 'ffmpeg.exe');
    const fakeFfprobe = path.join(managedFfmpegDir, 'ffprobe.exe');
    writeFileSync(fakeFfmpeg, 'MZ-fake');
    writeFileSync(fakeFfprobe, 'MZ-fake');
    if (process.platform !== 'win32') {
      chmodSync(fakeFfmpeg, 0o755);
      chmodSync(fakeFfprobe, 0o755);
    }

    expect(findMediaExecutable('ffmpeg')).toBe(fakeFfmpeg);
    expect(findMediaExecutable('ffprobe')).toBe(fakeFfprobe);
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    if (originalWinPath === undefined) delete process.env.Path;
    else process.env.Path = originalWinPath;
    _resetManagedToolsStateForTest();
    _setManagedToolsDepsForTest(null);
    _setManagedToolsRootForTest(null);
    rmBestEffort(root);
  }
});
