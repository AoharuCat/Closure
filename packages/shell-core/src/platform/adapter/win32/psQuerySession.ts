/**
 * Warm, idle-expiring Windows PowerShell query session — ZERO Electron imports.
 *
 * Reuses a single hidden `powershell.exe` runspace across consecutive Win32 CIM /
 * process queries instead of paying ~2s–20s cold CLR + module startup per call.
 * Scripts are Base64-encoded before execution with `$ErrorActionPreference = 'Stop'`
 * and unique line-anchored result/error sentinels so errors propagate fail-closed.
 * All stdio handles and timers are `.unref()`'d while idle and the process exits
 * automatically after `IDLE_TIMEOUT_MS` (with a hard kill fallback).
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

const IDLE_TIMEOUT_MS = 10_000;
const IDLE_KILL_FALLBACK_MS = 2_000;
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

interface PendingQuery {
  readonly script: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly resolve: (stdout: string) => void;
  readonly reject: (error: Error) => void;
}

interface Unrefable {
  ref?: () => void;
  unref?: () => void;
}

function setHandlesRef(child: ChildProcessWithoutNullStreams, active: boolean): void {
  const fn = active ? 'ref' : 'unref';
  (child as unknown as Unrefable)[fn]?.();
  (child.stdin as unknown as Unrefable)[fn]?.();
  (child.stdout as unknown as Unrefable)[fn]?.();
  (child.stderr as unknown as Unrefable)[fn]?.();
}

export function resolveWindowsPowerShellExecutable(env: NodeJS.ProcessEnv = process.env): string {
  const systemRoot = env.SystemRoot?.trim() || 'C:\\Windows';
  return path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

class Win32PowerShellQuerySession {
  private child: ChildProcessWithoutNullStreams | null = null;
  private childExe = '';
  private readonly queue: PendingQuery[] = [];
  private active: PendingQuery | null = null;
  private sentinel = '';
  private errSentinel = '';
  private stdoutBuf = '';
  private stderrBuf = '';
  private activeTimer: ReturnType<typeof setTimeout> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private exitHookRegistered = false;

  run(script: string, options: { env?: NodeJS.ProcessEnv; timeoutMs: number }): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      this.queue.push({
        script,
        env: options.env ?? process.env,
        timeoutMs: options.timeoutMs,
        resolve,
        reject,
      });
      this.pump();
    });
  }

  private ensureExitHook(): void {
    if (this.exitHookRegistered) return;
    this.exitHookRegistered = true;
    process.once('exit', () => {
      this.teardown(new Error('process-exiting'), { rejectQueue: true });
    });
  }

  private killChildBestEffort(child: ChildProcessWithoutNullStreams): void {
    if (child.exitCode === null && !child.killed) {
      try {
        child.kill();
      } catch {
        // catch-allow: best-effort kill when powershell child already exited
      }
    }
  }

  private ensureChild(env: NodeJS.ProcessEnv): ChildProcessWithoutNullStreams {
    const exe = resolveWindowsPowerShellExecutable(env);
    if (
      this.child &&
      this.childExe === exe &&
      this.child.exitCode === null &&
      !this.child.killed &&
      this.child.stdin.writable &&
      !this.child.stdin.destroyed
    ) {
      return this.child;
    }
    if (this.child) {
      const stale = this.child;
      this.child = null;
      this.childExe = '';
      this.killChildBestEffort(stale);
    }
    this.ensureExitHook();
    const child = spawn(
      exe,
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', '-'],
      {
        env,
        windowsHide: true,
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdin.on('error', (error) => {
      if (this.child === child) {
        this.teardown(error, { rejectQueue: false });
        this.pump();
      }
    });
    child.stdin.write(
      "$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8\n",
    );
    child.stdout.on('data', (chunk: string) => {
      if (this.child !== child || !this.active) return;
      this.stdoutBuf += chunk;
      if (this.stdoutBuf.length > MAX_OUTPUT_BYTES) {
        this.teardown(new Error('win32-ps-query-max-buffer-exceeded'), { rejectQueue: false });
        this.pump();
        return;
      }
      const endMatch = new RegExp(`(?:^|\\r?\\n)${this.sentinel}\\r?\\n`).exec(this.stdoutBuf);
      if (!endMatch) return;
      const payload = this.stdoutBuf.slice(0, endMatch.index);
      const remainder = this.stdoutBuf.slice(endMatch.index + endMatch[0].length);
      const errSentinel = this.errSentinel;
      const stderrDetail = this.stderrBuf.trim().slice(0, 400);
      const finished = this.active;
      this.clearActive();
      this.stdoutBuf = remainder;
      const errMatch = new RegExp(`(?:^|\\r?\\n)${errSentinel}:(.*)`).exec(payload);
      if (errMatch) {
        const msg = (errMatch[1] ?? '').trim() || stderrDetail || 'unknown-powershell-error';
        finished.reject(new Error(`win32-ps-query-error:${msg}`));
      } else {
        finished.resolve(payload.trim());
      }
      this.pump();
    });
    child.stderr.on('data', (chunk: string) => {
      if (this.child !== child) return;
      if (this.stderrBuf.length < 4096) {
        this.stderrBuf += chunk.slice(0, 4096 - this.stderrBuf.length);
      }
    });
    child.once('error', (error) => {
      if (this.child === child) {
        this.teardown(error, { rejectQueue: true });
      }
    });
    child.once('close', (code) => {
      if (this.child === child) {
        const detail = this.stderrBuf.trim().slice(0, 400);
        this.teardown(
          new Error(`win32-ps-query-closed:${String(code)}${detail ? `:${detail}` : ''}`),
          { rejectQueue: false },
        );
        this.pump();
      }
    });
    this.child = child;
    this.childExe = exe;
    return child;
  }

  private clearActive(): void {
    this.active = null;
    this.sentinel = '';
    this.errSentinel = '';
    this.stdoutBuf = '';
    this.stderrBuf = '';
    if (this.activeTimer) {
      clearTimeout(this.activeTimer);
      this.activeTimer = null;
    }
  }

  private scheduleIdleClose(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.child) setHandlesRef(this.child, false);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.active || this.queue.length > 0) return;
      const child = this.child;
      this.child = null;
      this.childExe = '';
      if (!child || child.exitCode !== null || child.killed) return;
      const killFallback = setTimeout(() => {
        this.killChildBestEffort(child);
      }, IDLE_KILL_FALLBACK_MS);
      (killFallback as unknown as Unrefable).unref?.();
      child.once('close', () => clearTimeout(killFallback));
      try {
        if (child.stdin.writable && !child.stdin.destroyed) {
          child.stdin.end('exit\n');
        } else {
          this.killChildBestEffort(child);
        }
      } catch {
        this.killChildBestEffort(child);
      }
    }, IDLE_TIMEOUT_MS);
    (this.idleTimer as unknown as Unrefable).unref?.();
  }

  private pump(): void {
    if (this.active) return;
    const next = this.queue.shift();
    if (!next) {
      this.scheduleIdleClose();
      return;
    }
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    let child: ChildProcessWithoutNullStreams;
    try {
      child = this.ensureChild(next.env);
    } catch (error) {
      next.reject(error instanceof Error ? error : new Error(String(error)));
      this.pump();
      return;
    }
    if (!child.stdin.writable || child.stdin.destroyed) {
      this.killChildBestEffort(child);
      if (this.child === child) {
        this.child = null;
        this.childExe = '';
      }
      next.reject(new Error('win32-ps-query-stdin-closed'));
      this.pump();
      return;
    }
    setHandlesRef(child, true);
    const token = randomBytes(8).toString('hex');
    this.active = next;
    this.sentinel = `__CL_PS_END_${token}__`;
    this.errSentinel = `__CL_PS_ERR_${token}__`;
    this.stdoutBuf = '';
    this.stderrBuf = '';
    this.activeTimer = setTimeout(() => {
      this.teardown(new Error(`win32-ps-query-timeout:${next.timeoutMs}ms`), {
        rejectQueue: false,
      });
      this.pump();
    }, next.timeoutMs);
    (this.activeTimer as unknown as Unrefable).unref?.();
    const b64 = Buffer.from(next.script, 'utf8').toString('base64');
    const command =
      `try { & ([scriptblock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}')))) } ` +
      `catch { Write-Output ('${this.errSentinel}:' + ($_.Exception.Message -replace '[\\r\\n]+', ' ')) }\n` +
      `Write-Output '${this.sentinel}'\n`;
    child.stdin.write(command);
  }

  private teardown(reason: Error, options: { rejectQueue: boolean }): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const active = this.active;
    this.clearActive();
    const child = this.child;
    this.child = null;
    this.childExe = '';
    if (child) this.killChildBestEffort(child);
    if (active) active.reject(reason);
    if (options.rejectQueue) {
      while (this.queue.length > 0) {
        const queued = this.queue.shift();
        queued?.reject(reason);
      }
    }
  }
}

let sharedSession: Win32PowerShellQuerySession | null = null;

export function runWin32PowerShellQuery(
  script: string,
  options: { env?: NodeJS.ProcessEnv; timeoutMs: number },
): Promise<string> {
  if (!sharedSession) sharedSession = new Win32PowerShellQuerySession();
  return sharedSession.run(script, options);
}
