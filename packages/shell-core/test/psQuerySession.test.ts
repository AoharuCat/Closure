import { describe, expect, it } from 'vitest';
import {
  getWindowsProcessIdentity,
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
});
