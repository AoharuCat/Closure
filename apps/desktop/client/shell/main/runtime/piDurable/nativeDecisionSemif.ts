import { spawn } from 'node:child_process';
import { lstat, mkdir, mkdtemp, open, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join, dirname, resolve } from 'node:path';
import type { PreparedSemifJob, SemifJobOutput } from '@closure/model-protocols';
import { isDetachedProcessGroupSupported } from '@closure/shared-contracts';
import { activeChildGroups } from '@closure/shell-core/platform/activeChildGroups';
import { bounded, isExited, killOwnedClaudeProcess } from '../cliBridge/claudeCode/process';
import {
  NativeDecisionExecutionError,
  type NativeDecisionTransportLimits,
} from './nativeDecisionHttp';

export interface NativeDecisionWorkspace {
  readonly directory: string;
  readonly inputPath: string;
  readonly outputPath: string;
  dispose(): Promise<void>;
}
/** A private ephemeral CLI input is required by the pinned SemIf file protocol.
 * HTTP decisions never create this workspace. No original validator is edited. */
export async function createNativeDecisionWorkspace(
  privateRoot: string,
): Promise<NativeDecisionWorkspace> {
  if (!isAbsolute(privateRoot)) throw new NativeDecisionExecutionError('private-root-required');
  await mkdir(privateRoot, { recursive: true, mode: 0o700 });
  const root = await realpath(privateRoot);
  const directory = await mkdtemp(join(root, 'decision-'));
  const owned = await realpath(directory);
  return {
    directory,
    inputPath: join(directory, 'input.jsonl'),
    outputPath: join(directory, 'output.jsonl'),
    async dispose() {
      // Verify the exact owned absolute target before a recursive Windows delete.
      const current = await realpath(directory);
      if (current !== owned || dirname(current) !== root || resolve(current) === resolve(root))
        throw new NativeDecisionExecutionError('private-workspace-changed');
      await rm(current, { recursive: true, force: false, maxRetries: 2 });
    },
  };
}

function privateEnvironment(directory: string, prepared: PreparedSemifJob): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    'SystemRoot',
    'WINDIR',
    'PATH',
    'PATHEXT',
    'COMSPEC',
    'NUMBER_OF_PROCESSORS',
    'PROCESSOR_ARCHITECTURE',
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return {
    ...env,
    ...prepared.env,
    HOME: join(directory, 'home'),
    USERPROFILE: join(directory, 'home'),
    APPDATA: join(directory, 'appdata'),
    LOCALAPPDATA: join(directory, 'localappdata'),
    TEMP: join(directory, 'tmp'),
    TMP: join(directory, 'tmp'),
    TMPDIR: join(directory, 'tmp'),
    XDG_CONFIG_HOME: join(directory, 'config'),
    XDG_CACHE_HOME: join(directory, 'cache'),
    XDG_DATA_HOME: join(directory, 'data'),
    XDG_STATE_HOME: join(directory, 'state'),
    HF_HOME: join(directory, 'cache'),
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
    HF_DATASETS_OFFLINE: '1',
  };
}

async function outputFile(file: string, limit: number): Promise<string> {
  const before = await lstat(file);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > limit)
    throw new NativeDecisionExecutionError('semif-output-file-invalid');
  const handle = await open(file, 'r');
  try {
    const opened = await handle.stat();
    if (
      !opened.isFile() ||
      opened.ino !== before.ino ||
      opened.dev !== before.dev ||
      opened.size !== before.size
    )
      throw new NativeDecisionExecutionError('semif-output-file-changed');
    // Read a bounded amount, even if another process grows the file after stat.
    const bytes = Buffer.alloc(opened.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const read = await handle.read(bytes, length, bytes.length - length, length);
      if (!read.bytesRead) break;
      length += read.bytesRead;
    }
    if (length !== opened.size) throw new NativeDecisionExecutionError('semif-output-file-changed');
    return bytes.subarray(0, length).toString('utf8');
  } finally {
    await handle.close();
  }
}

/** One local offline invocation. The configured executable/module prefix is a
 * qualified native resource, never model-generated shell text. */
export async function dispatchNativeDecisionSemif(
  prepared: PreparedSemifJob,
  workspace: NativeDecisionWorkspace,
  signal: AbortSignal,
  limits: NativeDecisionTransportLimits,
  onDispatch: () => void,
  prefixArgs: readonly string[] = [],
): Promise<SemifJobOutput> {
  signal.throwIfAborted();
  if (
    prepared.inputPath !== workspace.inputPath ||
    prepared.outputPath !== workspace.outputPath ||
    !isAbsolute(prepared.executable) ||
    !isAbsolute(prepared.modelPath)
  )
    throw new NativeDecisionExecutionError('semif-workspace-binding');
  if (
    !(await stat(prepared.executable)).isFile() ||
    !(await stat(prepared.modelPath)).isDirectory()
  )
    throw new NativeDecisionExecutionError('semif-local-resources-required');
  if (Buffer.byteLength(prepared.inputJsonl) > limits.maxRequestBytes)
    throw new NativeDecisionExecutionError('request-size-limit');
  await writeFile(prepared.inputPath, prepared.inputJsonl, { flag: 'wx', mode: 0o600 });
  const env = privateEnvironment(workspace.directory, prepared);
  for (const value of new Set([
    env.HOME,
    env.APPDATA,
    env.LOCALAPPDATA,
    env.TEMP,
    env.TMPDIR,
    env.XDG_CONFIG_HOME,
    env.XDG_CACHE_HOME,
    env.XDG_DATA_HOME,
    env.XDG_STATE_HOME,
  ]))
    await mkdir(value!, { mode: 0o700 });
  signal.throwIfAborted();
  const child = spawn(prepared.executable, [...prefixArgs, ...prepared.args], {
    cwd: workspace.directory,
    env,
    shell: false,
    windowsHide: true,
    detached: isDetachedProcessGroupSupported(),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const untrackChildGroup = activeChildGroups.track(child.pid, 'native-decision-semif');
  child.once('spawn', onDispatch);
  child.stdin.end();
  // Diagnostics may contain private criteria or model material. Drain both;
  // only the create-only output file is the protocol response.
  child.stdout.on('data', () => undefined);
  child.stderr.on('data', () => undefined);
  const closed = new Promise<number | null>((done, reject) => {
    child.once('close', (code) => {
      untrackChildGroup();
      done(code);
    });
    child.once('error', () => {
      untrackChildGroup();
      reject(new NativeDecisionExecutionError('semif-launch-failed'));
    });
  });
  let stopping: Promise<void> | undefined;
  let cleanupFailure: unknown;
  const stop = () => {
    if (!stopping)
      stopping = killOwnedClaudeProcess(child).catch((error) => {
        cleanupFailure = error;
      });
  };
  signal.addEventListener('abort', stop, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    stop();
  }, limits.timeoutMs);
  let result: SemifJobOutput | undefined;
  let hasPrimaryError = false;
  let primaryError: unknown;
  try {
    const exitCode = await bounded(
      closed,
      limits.timeoutMs + 10_000,
      'native-decision:semif-process-exit-unconfirmed',
    );
    await stopping;
    if (cleanupFailure) throw new NativeDecisionExecutionError('semif-cleanup-failed');
    if (signal.aborted || timedOut || exitCode !== 0) {
      result = { exitCode, outputJsonl: '', cancelled: signal.aborted, timedOut };
    } else {
      result = {
        exitCode,
        outputJsonl: await outputFile(prepared.outputPath, limits.maxResponseBytes),
      };
    }
  } catch (error) {
    hasPrimaryError = true;
    primaryError = error;
  } finally {
    untrackChildGroup();
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
    if (!isExited(child)) {
      stop();
      await stopping;
    }
  }
  if (!isExited(child) || cleanupFailure)
    throw new NativeDecisionExecutionError('semif-cleanup-unconfirmed');
  if (hasPrimaryError) throw primaryError;
  return result!;
}
