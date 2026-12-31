import { it, expect, vi } from 'vitest';
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { mkdtemp, readFile, writeFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { rmBestEffort } from './rmBestEffort';
vi.mock('@closure/storage-engine/db', () => ({ closeDb: vi.fn() }));

const STRIP_ELECTRON_ENV_RE =
  /^(electron_run_as_node|closure_smoke|orison_smoke|electron_renderer_url|node_options)$/i;

it('qualifies real Electron research Session single-hop redirects, cookies, binary and cancellation', async () => {
  const baseTmp =
    typeof realpathSync.native === 'function'
      ? realpathSync.native(os.tmpdir())
      : realpathSync(os.tmpdir());
  const directory = await mkdtemp(path.join(baseTmp, 'closure-browser-transport-'));
  const entry = path.join(directory, 'entry.cjs'),
    profileDir = path.join(directory, 'profile'),
    reportPath = path.join(directory, 'result.json');
  await mkdir(profileDir, { recursive: true });
  await build({
    entryPoints: [path.resolve('test/browserTransport.electron.ts')],
    outfile: entry,
    platform: 'node',
    format: 'cjs',
    bundle: true,
    external: ['electron'],
  });
  const env = { ...process.env };
  const overrideDirKeys = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP'];
  const overrideDirRe = new RegExp(`^(${overrideDirKeys.join('|')})$`, 'i');
  for (const key of Object.keys(env)) {
    if (STRIP_ELECTRON_ENV_RE.test(key) || overrideDirRe.test(key)) delete env[key];
  }
  for (const key of overrideDirKeys) {
    env[key] = path.join(directory, key.toLowerCase());
    await mkdir(env[key], { recursive: true });
  }
  const electron = createRequire(path.resolve('package.json'))('electron');
  const lifecycle: Record<string, unknown> = {
    parentPid: process.pid,
    executable: electron,
    events: [],
  };
  const chromeLogPath = path.join(directory, 'electron-chrome.log');
  const platformArgs =
    process.platform === 'linux'
      ? ['--no-sandbox', '--disable-gpu']
      : process.platform === 'win32' && process.env.CI
        ? ['--enable-logging', `--log-file=${chromeLogPath}`, '--v=1']
        : [];
  let stdoutTail = '';
  let stderrTail = '';
  let executionError: unknown;
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(electron, [entry, profileDir, reportPath, ...platformArgs], {
        cwd: directory,
        env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        stdoutTail = (stdoutTail + chunk).slice(-4000);
      });
      child.stderr?.on('data', (chunk: string) => {
        stderrTail = (stderrTail + chunk).slice(-4000);
      });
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
        reject(
          new Error(
            `Real Electron transport process did not exit within 30s (stderr: ${stderrTail.trim() || 'none'})`,
          ),
        );
      }, 30000);
      child.once('error', (error) => {
        clearTimeout(deadline);
        reject(error);
      });
      child.once('close', (code, signal) => {
        clearTimeout(deadline);
        if (code === 0) {
          resolve();
          return;
        }
        const detail = [stderrTail.trim(), stdoutTail.trim()].filter(Boolean).join(' | ');
        reject(
          new Error(
            `Real Electron transport exit ${String(code)}${signal ? ` (signal ${signal})` : ''}${detail ? `: ${detail}` : ''}`,
          ),
        );
      });
    });
  } catch (error) {
    let chromeLogTail = '';
    try {
      chromeLogTail = (await readFile(chromeLogPath, 'utf8')).slice(-2000).trim();
    } catch {
      // Chromium log file is only present on win32 CI diagnostics.
    }
    executionError =
      chromeLogTail && error instanceof Error
        ? new Error(`${error.message}\n[chrome.log]\n${chromeLogTail}`, { cause: error })
        : error;
  }
  lifecycle.stdoutTail = stdoutTail;
  lifecycle.stderrTail = stderrTail;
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
