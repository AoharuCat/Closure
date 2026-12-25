import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  rmdirSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import {
  isDetachedProcessGroupSupported,
  terminateProcessTree,
  type TerminateProcessTreeOptions,
} from '@closure/shared-contracts';
import { assertWithinProject } from '../../core/pathGuard';
import { activeChildGroups } from '../../platform/activeChildGroups';
import { resolveManagedFfmpegExecutables, resolveManagedSystemFallbackDirs } from '../managedTools';

export interface MediaExecutables {
  node: string;
  worker: string;
  ffmpeg: string;
  ffprobe: string;
}

function isExecutableMediaFile(candidate: string): boolean {
  if (!path.isAbsolute(candidate) || !existsSync(candidate)) return false;
  try {
    if (!statSync(candidate).isFile()) return false;
    if (process.platform !== 'win32') {
      accessSync(candidate, fsConstants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

export function findMediaExecutable(name: 'ffmpeg' | 'ffprobe', configured?: string): string {
  if (configured) {
    if (isExecutableMediaFile(configured)) {
      return configured;
    }
    throw new Error(
      `media-dependency-missing:${name} — 指定的本地媒体组件路径不可用（${configured}），请前往「设置 → 联网研究 → 本地媒体与扩展组件」重新选择或一键下载 FFmpeg。`,
    );
  }
  const managed = resolveManagedFfmpegExecutables()[name];
  if (managed && isExecutableMediaFile(managed)) {
    return managed;
  }
  const pathRaw = process.env.PATH ?? process.env.Path ?? '';
  const searchDirs = [
    ...pathRaw
      .split(path.delimiter)
      .map((dir) => dir.replace(/^"|"$/g, '').trim())
      .filter(Boolean),
    ...resolveManagedSystemFallbackDirs(),
  ];
  const candidates = searchDirs.map((dir) =>
    path.join(dir, name + (process.platform === 'win32' ? '.exe' : '')),
  );
  const found = candidates.find((candidate) => isExecutableMediaFile(candidate));
  if (!found) {
    throw new Error(
      `media-dependency-missing:${name} — 未检测到本地 FFmpeg 组件，请前往「设置 → 联网研究 → 本地媒体与扩展组件」一键下载安装 FFmpeg 或指定本机路径。`,
    );
  }
  return found;
}

export function isolatedMediaEnvironment(root: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of [
    'PATH',
    'Path',
    'SystemRoot',
    'SYSTEMROOT',
    'WINDIR',
    'PATHEXT',
    'LANG',
    'LC_ALL',
    ...(process.platform === 'linux' ? ['LD_LIBRARY_PATH'] : []),
  ]) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  const fallbackDirs = resolveManagedSystemFallbackDirs();
  if (fallbackDirs.length > 0) {
    const existingPath = env.PATH ?? env.Path ?? '';
    const merged = [
      ...new Set([...existingPath.split(path.delimiter).filter(Boolean), ...fallbackDirs]),
    ];
    env.PATH = merged.join(path.delimiter);
  }
  for (const name of [
    'HOME',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'XDG_CONFIG_HOME',
    'XDG_CACHE_HOME',
    'XDG_DATA_HOME',
    'XDG_STATE_HOME',
    'DSH_HOME',
    'DSH_VIDEO_CACHE_DIR',
    'DSH_VIDEO_MEDIA_DIR',
    'TEMP',
    'TMP',
    'TMPDIR',
  ]) {
    const dir = path.join(root, name.toLowerCase());
    mkdirSync(dir, { recursive: true });
    env[name] = dir;
  }
  env.ELECTRON_RUN_AS_NODE = '1';
  return env;
}

function defaultWin32Taskkill(pid: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const executable = path.join(process.env.SystemRoot ?? 'C:/Windows', 'System32/taskkill.exe');
    const child = spawn(executable, ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    child.on('error', reject);
    child.on('exit', (code) =>
      code === 0 || code === 128
        ? resolve()
        : reject(new Error('media-process-tree-stop-failed:' + code)),
    );
  });
}

export async function terminateTree(
  pid: number,
  opts?: TerminateProcessTreeOptions,
): Promise<void> {
  const platform = opts?.platform ?? process.platform;
  await terminateProcessTree(pid, {
    platform,
    graceSignal: 'SIGTERM',
    graceMs: 1500,
    forceKillWaitMs: 300,
    detachedGroup: isDetachedProcessGroupSupported(platform),
    unrefTimers: true,
    taskkillFn: opts?.taskkillFn ?? defaultWin32Taskkill,
    ...opts,
  });
}

/** One physical OS process per call, with a real process-tree cancellation barrier. */
export async function runMediaWorker<T>(options: {
  projectPath: string;
  directory: string;
  executables: MediaExecutables;
  request: Record<string, unknown>;
  deadlineMs: number;
  signal?: AbortSignal;
  onSpawn?: (pid: number) => void;
}): Promise<T> {
  options.signal?.throwIfAborted();
  assertWithinProject(options.projectPath, options.directory);
  mkdirSync(options.directory, { recursive: true });
  const env = isolatedMediaEnvironment(options.directory);
  // Windows CreateProcess rejects a long cwd even when its executable exists.
  // Keep the OS cwd short and invocation-owned; every evidence/env path stays absolute.
  const workingDirectory = path.join(
    options.projectPath,
    'materials',
    '.derived',
    '.media-process',
    randomUUID(),
  );
  assertWithinProject(options.projectPath, workingDirectory);
  mkdirSync(workingDirectory, { recursive: true });
  const detached = isDetachedProcessGroupSupported();
  const child = spawn(options.executables.node, [options.executables.worker], {
    cwd: workingDirectory,
    env,
    windowsHide: true,
    detached,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const untrackChildGroup = activeChildGroups.track(child.pid, 'media-worker');
  let childClosed = false;
  let rejectLifetime!: (error: Error) => void;
  const lifetime = new Promise<number | null>((resolve, reject) => {
    rejectLifetime = reject;
    child.on('error', (err) => {
      untrackChildGroup();
      reject(err);
    });
    child.on('close', (code) => {
      childClosed = true;
      untrackChildGroup();
      resolve(code);
    });
  });
  const output: Buffer[] = [];
  let bytes = 0;
  let stopReason: Error | undefined;
  let stopping: Promise<void> | undefined;
  let stderrTail = '';
  const stop = (reason: Error) => {
    stopReason ??= reason;
    if (child.pid && !childClosed && !stopping)
      stopping = terminateTree(child.pid, { isExited: () => childClosed }).catch((error) => {
        const failure = new Error(
          'media-process-tree-stop-failed:pid=' + child.pid + ':' + String(error),
          { cause: error },
        );
        // A failed terminator may leave the worker alive: do not wait for its close to report failure.
        rejectLifetime(failure);
        throw failure;
      });
    stopping?.catch(() => {});
  };
  const aborted = () => stop(new Error('media-operation-cancelled'));
  const timer = setTimeout(
    () => stop(new Error('media-worker-deadline-exceeded')),
    options.deadlineMs,
  );
  options.signal?.addEventListener('abort', aborted, { once: true });
  child.stdout.on('data', (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes > 4 * 1024 * 1024) stop(new Error('media-worker-output-limit'));
    else output.push(chunk);
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-16_384);
  });
  child.stdout.on('error', stop);
  child.stderr.on('error', stop);
  child.stdin.on('error', (error) => {
    if (!stopReason) stop(error);
  });
  child.stdin.end(
    JSON.stringify({
      ...options.request,
      outputDir: options.directory,
      ffmpegPath: options.executables.ffmpeg,
      ffprobePath: options.executables.ffprobe,
    }),
  );
  if (child.pid) options.onSpawn?.(child.pid);
  if (options.signal?.aborted) aborted();
  try {
    const code = await lifetime;
    await stopping;
    if (stopReason) throw stopReason;
    let response: { ok: boolean; value?: T; error?: string };
    try {
      response = JSON.parse(Buffer.concat(output).toString('utf8')) as typeof response;
    } catch {
      throw new Error('media-worker-invalid-result:' + code + ':' + stderrTail);
    }
    if (code !== 0 || !response.ok)
      throw new Error(response.error ?? 'media-worker-failed:' + code);
    return response.value as T;
  } finally {
    untrackChildGroup();
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', aborted);
    // A live worker still owns its cwd after a real termination failure.
    // Preserve it and the original failure; never pretend its resources were stopped.
    if (childClosed) rmdirSync(workingDirectory);
  }
}
