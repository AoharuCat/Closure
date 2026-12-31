import { it, expect, vi } from 'vitest';
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { rmBestEffort } from './rmBestEffort';
vi.mock('@closure/storage-engine/db', () => ({ closeDb: vi.fn() }));

it('qualifies real Electron research Session single-hop redirects, cookies, binary and cancellation', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'closure-browser-transport-'));
  const entry = path.join(directory, 'entry.cjs'),
    reportPath = path.join(directory, 'result.json');
  await build({
    entryPoints: [path.resolve('test/browserTransport.electron.ts')],
    outfile: entry,
    platform: 'node',
    format: 'cjs',
    bundle: true,
    external: ['electron'],
  });
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP']) {
    env[key] = path.join(directory, key.toLowerCase());
    await mkdir(env[key], { recursive: true });
  }
  const electron = createRequire(path.resolve('package.json'))('electron');
  const lifecycle: Record<string, unknown> = {
    parentPid: process.pid,
    executable: electron,
    events: [],
  };
  const linuxArgs = process.platform === 'linux' ? ['--no-sandbox', '--disable-gpu'] : [];
  let executionError: unknown;
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        electron,
        [entry, path.join(directory, 'profile'), reportPath, ...linuxArgs],
        {
          cwd: directory,
          env,
          windowsHide: true,
          stdio: 'ignore',
        },
      );
      lifecycle.childPid = child.pid;
      const record = (event: string, details = {}) =>
        (lifecycle.events as unknown[]).push({ event, at: new Date().toISOString(), ...details });
      child.once('spawn', () => record('spawn'));
      child.once('close', (code, signal) => record('close', { code, signal }));
      const deadline = setTimeout(() => {
        record('deadline', {
          exitCode: child.exitCode,
          signalCode: child.signalCode,
          killed: child.killed,
        });
        child.kill();
        reject(new Error('Real Electron transport process did not exit within 30s'));
      }, 30000);
      child.once('error', (error) => {
        clearTimeout(deadline);
        reject(error);
      });
      child.once('exit', (code, signal) => {
        record('exit', { code, signal });
        clearTimeout(deadline);
        code === 0 ? resolve() : reject(new Error(`Real Electron transport exit ${code}`));
      });
    });
  } catch (error) {
    executionError = error;
  }
  await writeFile(
    path.join(directory, 'process-lifecycle.json'),
    JSON.stringify(lifecycle, null, 2),
  );
  const report = JSON.parse(
    await readFile(reportPath, 'utf8').catch((error) => {
      throw new Error(`Real transport report missing at ${reportPath}`, {
        cause: executionError ?? error,
      });
    }),
  );
  expect(report.failure, `Real transport report: ${reportPath}`).toBeUndefined();
  expect(executionError).toBeUndefined();
  expect(report.passed).toBe(true);
  expect(report.checks).toHaveLength(11);
  rmBestEffort(directory);
}, 45000);
