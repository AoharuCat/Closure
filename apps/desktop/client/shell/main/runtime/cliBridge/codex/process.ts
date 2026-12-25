import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  readdirSync,
  realpathSync,
  statSync,
  createReadStream,
} from 'node:fs';
import { access, mkdir, lstat, readFile, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import {
  CODEX_REQUIRED_SCHEMAS,
  qualifyCodexProtocolSchemas,
  CodexCliError,
  CodexRpcRejectedError,
  CodexRpcTimeoutError,
  parseRpcMessage,
  type CodexProtocolSchemas,
  type CodexRpcConnection,
  type RpcId,
  type RpcMessage,
} from '@closure/model-protocols/codex-cli';
import { isDetachedProcessGroupSupported, terminateProcessTree } from '@closure/shared-contracts';
import { assertWithinProject } from '../../../core/pathGuard';
import {
  getLinuxStaticUserBinDirs,
  mergeLinuxPathWithUserBins,
} from '../../../bootstrap/linuxShellEnv';
import { activeChildGroups } from '../../../platform/activeChildGroups';
import { getHydratedPosixPath } from '../../../platform/macosShellPath';
import type { CodexOriginalImageEcho } from './originalImages';
import { codexLoginRejection } from './loginProtocol';

export interface CodexCommand {
  executable: string;
  command: string;
  prefix: readonly string[];
  extraPathDirs?: readonly string[];
}
function isLinuxExecutableFile(filePath: string): boolean {
  try {
    const resolved = realpathSync(filePath);
    if (!statSync(resolved).isFile()) return false;
    accessSync(resolved, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}
function findLinuxNodeBinDir(dirs: readonly string[]): string | undefined {
  for (const dir of dirs) {
    if (dir && isLinuxExecutableFile(path.join(dir, 'node'))) return dir;
  }
  return undefined;
}
function linuxCodexSearchDirs(env: NodeJS.ProcessEnv): string[] {
  const merged = mergeLinuxPathWithUserBins(env.PATH).split(path.delimiter).filter(Boolean);
  return [...new Set([...merged, ...getLinuxStaticUserBinDirs()])];
}
export function resolveCodexCommand(
  executable?: string,
  env: NodeJS.ProcessEnv = process.env,
): CodexCommand {
  const effectivePath =
    process.platform === 'darwin' ? getHydratedPosixPath(env) : (env.PATH ?? '');
  const candidates: string[] = [];
  const linuxDirs = process.platform === 'linux' ? linuxCodexSearchDirs(env) : [];
  if (executable) candidates.push(executable.trim());
  else {
    const pathDirs =
      process.platform === 'linux'
        ? linuxDirs
        : effectivePath.split(path.delimiter).filter(Boolean);
    for (const dir of pathDirs) {
      for (const name of process.platform === 'win32'
        ? ['codex.exe', 'codex.cmd', 'codex']
        : ['codex'])
        candidates.push(path.join(dir, name));
    }
    if (process.platform === 'win32') {
      const bin = path.join(
        env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'),
        'OpenAI',
        'Codex',
        'bin',
      );
      if (existsSync(bin))
        for (const entry of readdirSync(bin, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .sort((a, b) => b.name.localeCompare(a.name))) {
          candidates.push(path.join(bin, entry.name, 'codex.exe'));
        }
    } else if (process.platform !== 'linux') {
      candidates.push(
        path.join(os.homedir(), '.local', 'bin', 'codex'),
        '/usr/local/bin/codex',
        '/opt/homebrew/bin/codex',
      );
    }
  }
  for (const candidate of candidates) {
    if (!path.isAbsolute(candidate)) {
      if (executable && !candidate.includes(path.sep) && !candidate.includes('/')) {
        const bareDirs =
          process.platform === 'linux'
            ? linuxDirs
            : effectivePath.split(path.delimiter).filter(Boolean);
        for (const dir of bareDirs) {
          const found = path.resolve(dir, candidate);
          if (existsSync(found)) return resolveCodexCommand(found, env);
        }
      }
      continue;
    }
    let existsAsFile = false;
    try {
      existsAsFile = existsSync(candidate) && statSync(candidate).isFile();
    } catch {
      existsAsFile = false;
    }
    if (!existsAsFile) continue;
    let resolvedCandidate = candidate;
    let extraPathDirs: string[] | undefined;
    if (process.platform === 'linux') {
      try {
        resolvedCandidate = realpathSync(candidate);
        const st = lstatSync(resolvedCandidate);
        if (!st.isFile() || st.isSymbolicLink()) continue;
        accessSync(resolvedCandidate, fsConstants.X_OK);
        const symlinkDir = path.dirname(path.resolve(candidate));
        const nodeBinDir = findLinuxNodeBinDir([symlinkDir, ...linuxDirs]);
        const extras = [...new Set([symlinkDir, ...(nodeBinDir ? [nodeBinDir] : [])])];
        if (extras.length > 0) extraPathDirs = extras;
      } catch {
        continue;
      }
    } else {
      // Expand symlinks (Homebrew / npm -g / ~/.local/bin) to the real regular file so
      // downstream lstat anti-swap checks verify the actual binary without breaking macOS installs.
      try {
        resolvedCandidate =
          process.platform === 'win32' ? realpathSync.native(candidate) : realpathSync(candidate);
        const targetStat = lstatSync(resolvedCandidate);
        if (!targetStat.isFile() || targetStat.isSymbolicLink()) continue;
      } catch {
        continue;
      }
    }
    if (/\.(cmd|bat|ps1)$/i.test(resolvedCandidate)) {
      // Resolve the official npm launcher directly; never concatenate a shell command.
      const launcher = path.join(
        path.dirname(resolvedCandidate),
        'node_modules',
        '@openai',
        'codex',
        'bin',
        'codex.js',
      );
      if (!/^codex\.(cmd|ps1)$/i.test(path.basename(resolvedCandidate)) || !existsSync(launcher))
        throw new CodexCliError('codex-executable-shim-unsupported');
      return { executable: resolvedCandidate, command: process.execPath, prefix: [launcher] };
    }
    return {
      executable: resolvedCandidate,
      command: resolvedCandidate,
      prefix: [],
      ...(extraPathDirs ? { extraPathDirs } : {}),
    };
  }
  throw new CodexCliError('codex-executable-not-found');
}
export function codexVersion(
  command: CodexCommand,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile(
      command.command,
      [...command.prefix, '--version'],
      { env, windowsHide: true, timeout: 10_000, maxBuffer: 64 * 1024, signal },
      (error, stdout) => {
        if (error) {
          reject(
            new CodexCliError(
              signal?.aborted ? 'codex-discovery-cancelled' : 'codex-version-probe-failed',
            ),
          );
          return;
        }
        const match = /^codex-cli ([0-9A-Za-z.+-]+)\s*$/.exec(stdout.trim());
        if (!match) reject(new CodexCliError('codex-version-invalid'));
        else resolve(match[1]);
      },
    ),
  );
}

/** Fresh public export on the same owned environment; no login or model probe.
 * No success cache survives an executable update. The digest scopes only the
 * short-lived model-success receipt; main separately owns dispatch source proof. */
export async function qualifyCodexPublicProtocol(
  command: CodexCommand,
  profile: { root: string; cwd: string; env: NodeJS.ProcessEnv },
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) throw new DOMException('Codex schema qualification aborted', 'AbortError');
  const checked = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(15_000)]);
  const check = () => {
    if (signal?.aborted) throw new DOMException('Codex schema qualification aborted', 'AbortError');
    if (checked.aborted) throw new CodexCliError('codex-public-schema-timeout');
  };
  const out = path.join(profile.root, 'protocol-schema');
  assertWithinProject(profile.root, out);
  await mkdir(out, { mode: 0o700 });
  const generator = new CodexStdioConnection(
    command,
    ['app-server', 'generate-json-schema', '--experimental', '--out', out],
    profile.cwd,
    profile.env,
    undefined,
    false,
  );
  try {
    await generator.waitForExit(checked);
  } catch (error) {
    if (signal?.aborted) throw new DOMException('Codex schema qualification aborted', 'AbortError');
    if (checked.aborted) throw new CodexCliError('codex-public-schema-timeout');
    throw error;
  } finally {
    await generator.close();
  }
  const files: Record<string, unknown> = {};
  let bytes = 0;
  for (const name of CODEX_REQUIRED_SCHEMAS) {
    check();
    const file = path.join(out, name);
    assertWithinProject(out, file);
    const stat = await lstat(file).catch(() => undefined);
    if (
      !stat ||
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.size > 8 * 1024 * 1024 ||
      (bytes += stat.size) > 32 * 1024 * 1024
    )
      throw new CodexCliError('codex-public-schema-artifact-invalid');
    try {
      files[name] = JSON.parse(await readFile(file, 'utf8'));
    } catch {
      throw new CodexCliError('codex-public-schema-artifact-invalid');
    }
  }
  qualifyCodexProtocolSchemas(files as CodexProtocolSchemas);
  const digest = createHash('sha256');
  // Fixed literal argv is not an executable artifact. Official npm prefix is a
  // single absolute codex.js; direct installers have no prefix.
  for (const file of [
    ...new Set([command.command, ...command.prefix.filter((value) => path.isAbsolute(value))]),
  ]) {
    check();
    let targetFile = file;
    if (process.platform === 'linux') {
      try {
        targetFile = await realpath(file);
      } catch {
        throw new CodexCliError('codex-public-source-invalid');
      }
    }
    const before = await lstat(targetFile);
    if (!before.isFile() || before.isSymbolicLink() || before.size > 512 * 1024 * 1024)
      throw new CodexCliError('codex-public-source-invalid');
    if (process.platform === 'linux' && file === command.command) {
      try {
        await access(targetFile, fsConstants.X_OK);
      } catch {
        throw new CodexCliError('codex-public-source-invalid');
      }
    }
    digest.update(targetFile);
    try {
      for await (const chunk of createReadStream(targetFile, { signal: checked }))
        digest.update(chunk);
    } catch (error) {
      check();
      throw error;
    }
    const after = await lstat(targetFile);
    if (
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs ||
      before.ino !== after.ino
    )
      throw new CodexCliError('codex-public-source-changed');
  }
  check();
  return digest.digest('hex');
}

interface Pending {
  method: string;
  startedAt: number;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  cleanup: () => void;
}
export const CODEX_RPC_TIMEOUT_MS = 15_000;
export const CODEX_AUTHENTICATION_TIMEOUT_MS = 45_000;
/** Newline JSON over an owned process; no shell, port, private daemon or process pool. */
export class CodexStdioConnection implements CodexRpcConnection {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly listeners = new Set<(frame: RpcMessage) => void>();
  private readonly closeListeners = new Set<(error: Error) => void>();
  private readonly pending = new Map<RpcId, Pending>();
  private readonly expiredIds = new Set<RpcId>();
  private buffer = Buffer.alloc(0);
  private sequence = 0;
  private failure?: Error;
  private lastCompletedMethod?: string;
  private exited = false;
  private closing?: Promise<void>;
  private readonly closed: Promise<void>;
  private originalImageEcho?: CodexOriginalImageEcho;
  private readonly untrackChildGroup: () => void;
  /** Main-only source fact, never renderer/native history. */
  protocolIdentity?: string;
  constructor(
    command: CodexCommand,
    args: readonly string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
    private readonly requestTimeoutMs?: number,
    readProtocol = true,
  ) {
    this.child = spawn(command.command, [...command.prefix, ...args], {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      detached: isDetachedProcessGroupSupported(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.untrackChildGroup = activeChildGroups.track(this.child.pid, 'codex-cli');
    this.closed = new Promise<void>((resolve) =>
      this.child.once('close', () => {
        this.exited = true;
        this.untrackChildGroup();
        if (readProtocol || this.child.exitCode !== 0)
          this.fail(
            new CodexCliError(
              this.buffer.length ? 'codex-protocol-incomplete-frame' : 'codex-process-exited',
            ),
          );
        resolve();
      }),
    );
    this.child.on('error', () => {
      this.untrackChildGroup();
      this.fail(new CodexCliError('codex-process-start-failed'));
    });
    if (readProtocol) this.child.stdout.on('data', (chunk: Buffer) => this.read(chunk));
    else this.child.stdout.resume();
    this.child.stdout.on('error', () => this.fail(new CodexCliError('codex-stdout-failed')));
    this.child.stdin.on('error', () => this.fail(new CodexCliError('codex-stdin-failed')));
    // Drain stderr without exposing provider config/auth/input diagnostics to the renderer.
    this.child.stderr.resume();
    // exit precedes pipe close; buffered final usage must still reach subscribers.
    this.child.once('exit', () => {
      this.exited = true;
    });
  }
  get pid(): number | undefined {
    return this.child.pid;
  }
  /** Main-owned, one-epoch echo proof; never a renderer-configurable frame cap. */
  expectOriginalImageEcho(echo: CodexOriginalImageEcho | undefined): void {
    if (this.failure || this.closing || this.exited)
      throw this.failure ?? new CodexCliError('codex-stdin-closed');
    this.revokeOriginalImageEcho();
    this.originalImageEcho = echo;
  }
  revokeOriginalImageEcho(): void {
    this.originalImageEcho?.revoke();
    this.originalImageEcho = undefined;
  }
  async waitForExit(signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw signal.reason;
    let stop!: () => void;
    const cancelled = new Promise<never>((_resolve, reject) => {
      stop = () => reject(signal.reason);
      signal.addEventListener('abort', stop, { once: true });
    });
    try {
      await Promise.race([this.closed, cancelled]);
      if (this.child.exitCode !== 0) throw new CodexCliError('codex-public-schema-export-failed');
    } finally {
      signal.removeEventListener('abort', stop);
    }
  }
  subscribe(listener: (message: RpcMessage) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  onClose(listener: (error: Error) => void): () => void {
    this.closeListeners.add(listener);
    if (this.failure) listener(this.failure);
    return () => this.closeListeners.delete(listener);
  }
  async request(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (this.failure) throw this.failure;
    if (signal?.aborted) throw new DOMException('Codex request aborted', 'AbortError');
    if (method === 'turn/interrupt' || method === 'thread/start') this.revokeOriginalImageEcho();
    const id = `closure:${++this.sequence}`;
    const startedAt = Date.now();
    const timeoutMs =
      this.requestTimeoutMs ??
      (['account/read', 'account/login/start'].includes(method)
        ? CODEX_AUTHENTICATION_TIMEOUT_MS
        : CODEX_RPC_TIMEOUT_MS);
    const result = new Promise<unknown>((resolve, reject) => {
      const cancel = () => {
        this.revokeOriginalImageEcho();
        this.expiredIds.add(id);
        this.pending.get(id)?.cleanup();
        this.pending.delete(id);
        reject(
          signal?.reason instanceof DOMException && signal.reason.name === 'TimeoutError'
            ? new CodexRpcTimeoutError(
                method,
                Math.max(1, Date.now() - startedAt),
                this.lastCompletedMethod,
              )
            : new DOMException('Codex request aborted', 'AbortError'),
        );
      };
      const timer = setTimeout(() => {
        this.revokeOriginalImageEcho();
        this.expiredIds.add(id);
        this.pending.get(id)?.cleanup();
        this.pending.delete(id);
        reject(new CodexRpcTimeoutError(method, timeoutMs, this.lastCompletedMethod));
      }, timeoutMs);
      signal?.addEventListener('abort', cancel, { once: true });
      this.pending.set(id, {
        method,
        startedAt,
        resolve,
        reject,
        cleanup: () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', cancel);
        },
      });
    });
    void result.catch(() => undefined);
    try {
      await this.write({ id, method, params });
    } catch (error) {
      this.fail(error instanceof Error ? error : new CodexCliError('codex-stdin-failed'));
    }
    return result;
  }
  notify(method: string, params?: Record<string, unknown>): Promise<void> {
    return this.write({ method, ...(params ? { params } : {}) });
  }
  reply(
    id: RpcId,
    response: { result: unknown } | { error: { code: number; message: string } },
  ): Promise<void> {
    return this.write({ id, ...response });
  }
  private write(message: RpcMessage): Promise<void> {
    if (this.failure || !this.child.stdin.writable)
      return Promise.reject(this.failure ?? new CodexCliError('codex-stdin-closed'));
    return new Promise((resolve, reject) =>
      this.child.stdin.write(`${JSON.stringify(message)}\n`, 'utf8', (error) =>
        error ? reject(new CodexCliError('codex-stdin-failed')) : resolve(),
      ),
    );
  }
  private read(chunk: Buffer): void {
    if (this.failure) return;
    this.buffer = Buffer.concat([this.buffer, chunk]);
    try {
      for (;;) {
        const newline = this.buffer.indexOf(10);
        const size = newline < 0 ? this.buffer.length : newline;
        if (size > (this.originalImageEcho?.maxFrameBytes ?? 8 * 1024 * 1024))
          throw new CodexCliError('codex-protocol-frame-too-large');
        if (newline < 0) return;
        const line = this.buffer.subarray(0, newline).toString('utf8').replace(/\r$/, '');
        this.buffer = this.buffer.subarray(newline + 1);
        if (!line.trim()) continue;
        const frame = parseRpcMessage(line);
        if (size > 8 * 1024 * 1024 && !this.originalImageEcho?.accept(frame, size))
          throw new CodexCliError('codex-protocol-frame-too-large');
        this.originalImageEcho?.observe(frame);
        if ('method' in frame && frame.method === 'turn/completed') this.revokeOriginalImageEcho();
        if ('id' in frame && !('method' in frame)) {
          const pending = this.pending.get(frame.id);
          if (!pending) {
            if (this.expiredIds.delete(frame.id)) continue;
            throw new CodexCliError('codex-rpc-response-identity-invalid');
          }
          pending.cleanup();
          this.pending.delete(frame.id);
          if ('error' in frame)
            pending.reject(
              codexLoginRejection(pending.method, frame.error.code, frame.error.message) ??
                new CodexRpcRejectedError(pending.method, frame.id, frame.error.code, {
                  elapsedMs: Date.now() - pending.startedAt,
                  lastCompletedMethod: this.lastCompletedMethod,
                }),
            );
          else {
            this.lastCompletedMethod = pending.method;
            pending.resolve(frame.result);
          }
        } else {
          for (const listener of this.listeners) listener(frame);
          if ('id' in frame && this.listeners.size === 0)
            void this.reply(frame.id, {
              error: { code: -32601, message: 'Closure denies unsolicited provider requests' },
            }).catch((error) => this.fail(error));
        }
      }
    } catch (error) {
      this.fail(error instanceof Error ? error : new CodexCliError('codex-protocol-frame-invalid'));
    }
  }
  private fail(error: Error): void {
    if (this.failure) return;
    this.revokeOriginalImageEcho();
    this.failure = error;
    for (const pending of this.pending.values()) {
      pending.cleanup();
      pending.reject(error);
    }
    this.pending.clear();
    for (const listener of this.closeListeners) listener(error);
  }
  close(): Promise<void> {
    this.closing ??= this.closeOwned();
    return this.closing;
  }
  private async closeOwned(): Promise<void> {
    this.revokeOriginalImageEcho();
    const alive = () =>
      !this.exited && this.child.exitCode === null && this.child.signalCode === null;
    if (!alive()) {
      await this.closed;
      return;
    }
    this.child.stdin.end();
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.closed,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 500);
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (!alive()) return;
    if (this.child.pid !== undefined) {
      try {
        await terminateProcessTree(this.child.pid, {
          graceSignal: 'SIGTERM',
          graceMs: 1000,
          forceKillWaitMs: 300,
          detachedGroup: isDetachedProcessGroupSupported(),
          unrefTimers: true,
          isExited: () => !alive(),
          taskkillFn: (targetPid) =>
            new Promise<void>((resolve) =>
              execFile(
                'taskkill',
                ['/PID', String(targetPid), '/T', '/F'],
                { windowsHide: true, timeout: 3_000 },
                (error) => {
                  if (error && alive()) this.child.kill();
                  resolve();
                },
              ),
            ),
        });
      } catch {
        if (alive()) this.child.kill('SIGKILL');
      }
    } else if (alive()) {
      this.child.kill('SIGKILL');
    }
    await Promise.race([
      this.closed,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 3_000);
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (alive()) throw new CodexCliError('codex-owned-process-cleanup-failed');
  }
}
