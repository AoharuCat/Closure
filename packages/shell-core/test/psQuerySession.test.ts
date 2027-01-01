import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  runWin32PrivateRootCreate,
  runWin32TrustedAclCheck,
} from '../src/platform/adapter/win32/privateAcl';
import {
  attachWindowsProcessGuardian,
  getWindowsProcessIdentity,
  inspectWindowsProcessIdentity,
  isWindowsProcessWindowHidden,
  resolveWindowsPowerShellExecutable,
  snapshotWindowsProcesses,
} from '../src/platform/adapter/win32/processJob';
import { runWin32PowerShellQuery } from '../src/platform/adapter/win32/psQuerySession';

describe('resolveWindowsPowerShellExecutable', () => {
  it('uses trimmed SystemRoot and falls back to C:\\Windows', () => {
    expect(resolveWindowsPowerShellExecutable({ SystemRoot: '  D:\\WinDir  ' })).toBe(
      'D:\\WinDir\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    );
    expect(resolveWindowsPowerShellExecutable({ SystemRoot: '   ' })).toBe(
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    );
  });
});

describe.skipIf(process.platform !== 'win32')('Win32 warm PowerShell query session', () => {
  it('propagates errors fail-closed and preserves multiline scripts with comments', async () => {
    await expect(
      runWin32PowerShellQuery("throw 'simulated-cim-failure'", { timeoutMs: 15_000 }),
    ).rejects.toThrow(/win32-ps-query-error:.*simulated-cim-failure/);

    // Subsequent query on the same warm session succeeds cleanly.
    const multiline = [
      '# leading comment must not swallow the next line',
      "$a = 'hello'",
      '# second comment',
      "Write-Output ($a + '-world')",
    ].join('\n');
    expect(await runWin32PowerShellQuery(multiline, { timeoutMs: 15_000 })).toBe('hello-world');
  }, 30_000);

  it('isolates a single-query timeout so queued queries succeed on a fresh session', async () => {
    const slow = runWin32PowerShellQuery('Start-Sleep -Seconds 5; Write-Output late', {
      timeoutMs: 400,
    });
    const queued = runWin32PowerShellQuery("Write-Output 'after-timeout'", {
      timeoutMs: 15_000,
    });
    await expect(slow).rejects.toThrow(/win32-ps-query-timeout/);
    expect(await queued).toBe('after-timeout');
  }, 30_000);

  it('queries live Windows process snapshot, single-PID identity, and hidden window state under Stop mode', async () => {
    const self = await getWindowsProcessIdentity(process.pid);
    expect(self).toBeDefined();
    expect(self?.pid).toBe(process.pid);
    expect(self?.creationIso.length).toBeGreaterThan(0);

    const all = await snapshotWindowsProcesses();
    expect(all.some((row) => row.pid === process.pid)).toBe(true);

    const hidden = await isWindowsProcessWindowHidden(process.pid);
    expect(typeof hidden).toBe('boolean');
  }, 30_000);

  it('keeps guarded child alive after attach, lets it exit cleanly, and terminates it when parent exits', async () => {
    const child = spawn(
      process.execPath,
      [
        '-e',
        'process.stdin.resume(); process.stdin.on("end", () => { console.log("GUARDED_CHILD_OK"); process.exit(0); });',
      ],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
    );
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    const guardian = attachWindowsProcessGuardian({
      childPid: child.pid!,
      expectedExecutablePath: process.execPath,
      attachTimeoutMs: 45_000,
    });
    try {
      const attachResult = await guardian.attached;
      expect(attachResult.attached).toBe(true);
      expect(attachResult.pid).toBe(child.pid);
      expect(attachResult.createTime?.length).toBeGreaterThan(0);

      // Child must NOT be killed immediately after attach (regression for PowerShell 5.1 `[uint32]0xFFFFFFFF` overflow).
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      expect(child.exitCode).toBeNull();
      expect(child.signalCode).toBeNull();

      child.stdin.end();
      const exitCode = await new Promise<number | null>((resolve) => {
        if (child.exitCode !== null) resolve(child.exitCode);
        else child.once('close', (code) => resolve(code));
      });
      expect(exitCode).toBe(0);
      expect(stdout).toContain('GUARDED_CHILD_OK');
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await guardian.dispose();
    }

    // Verify parent-exit termination: killing the watched parent must terminate the guarded child via Job Object.
    const watchedParent = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    const guardedChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    const parentGuardian = attachWindowsProcessGuardian({
      childPid: guardedChild.pid!,
      parentPid: watchedParent.pid!,
      expectedExecutablePath: process.execPath,
      attachTimeoutMs: 45_000,
    });
    try {
      const attachResult = await parentGuardian.attached;
      expect(attachResult.attached).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(guardedChild.exitCode).toBeNull();
      expect(guardedChild.signalCode).toBeNull();

      watchedParent.kill('SIGKILL');
      let termTimer: ReturnType<typeof setTimeout> | undefined;
      const terminated = await Promise.race([
        new Promise<boolean>((resolve) => {
          if (guardedChild.exitCode !== null || guardedChild.signalCode !== null) resolve(true);
          else guardedChild.once('close', () => resolve(true));
        }),
        new Promise<boolean>((resolve) => {
          termTimer = setTimeout(() => resolve(false), 5_000);
          termTimer.unref?.();
        }),
      ]).finally(() => {
        if (termTimer !== undefined) {
          clearTimeout(termTimer);
          termTimer = undefined;
        }
      });
      expect(terminated).toBe(true);
    } finally {
      if (watchedParent.exitCode === null && watchedParent.signalCode === null) {
        watchedParent.kill('SIGKILL');
      }
      if (guardedChild.exitCode === null && guardedChild.signalCode === null) {
        guardedChild.kill('SIGKILL');
      }
      await parentGuardian.dispose();
    }

    const identity = await inspectWindowsProcessIdentity(process.pid, { timeoutMs: 30_000 });
    expect(identity?.pid).toBe(process.pid);
    expect(path.basename(identity?.executablePath ?? '').toLowerCase()).toBe(
      path.basename(process.execPath).toLowerCase(),
    );
  }, 90_000);

  it('creates and verifies an owner-only Win32 private root directory', async () => {
    const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'closure-acl-reg-'));
    const privateRoot = path.join(tmpBase, 'private-root');
    try {
      const created = await runWin32PrivateRootCreate(privateRoot);
      expect(created.ok).toBe(true);
      expect(created.output).toContain('closure-owned-root-created');
      const verified = await runWin32TrustedAclCheck([privateRoot]);
      expect(verified.ok).toBe(true);
      expect(verified.output).toContain('closure-owned-acl-ok');
    } finally {
      try {
        await fs.rm(tmpBase, { recursive: true, force: true });
      } catch (cleanupErr) {
        // catch-allow: best-effort temp directory cleanup after ACL test
        void cleanupErr;
      }
    }
  }, 120_000);
});
