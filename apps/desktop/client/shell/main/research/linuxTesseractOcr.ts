/**
 * Linux native offline OCR backed by system `tesseract` executable.
 *
 * Security & runtime invariants:
 * - Non-Linux hosts immediately return `null` (or `unsupported` on capability probe)
 *   without spawning any child process.
 * - Reuses `linuxShellEnv.ts` PATH hydration so GUI-launched Electron discovers `tesseract`
 *   in standard system, Homebrew/Linuxbrew, Snap, or user bin directories.
 * - Zero shell interpolation: capability probe runs `execFile(bin, ['--list-langs'], { shell: false, timeout: 5000 })`;
 *   OCR execution runs with `shell: false`, explicit argument array `[resolvedPath, 'stdout', '-l', langSpec]`,
 *   15s hard timeout, detached POSIX process group, `activeChildGroups.track()`, and `terminateProcessTree` cleanup.
 */

import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isDetachedProcessGroupSupported,
  terminateProcessTree,
  type NativeOcrCapability,
} from '@closure/shared-contracts';
import { ensureLinuxShellEnvHydrated, getLinuxStaticUserBinDirs } from '../bootstrap/linuxShellEnv';
import { activeChildGroups } from '../platform/activeChildGroups';

export const LINUX_OCR_TIMEOUT_MS = 15_000;
export const LINUX_OCR_PROBE_TIMEOUT_MS = 5_000;
export const LINUX_OCR_SYNC_PROBE_TIMEOUT_MS = 2_000;
export const LINUX_OCR_MAX_BUFFER_BYTES = 4 * 1024 * 1024;
export const LINUX_OCR_PROBE_MAX_BUFFER_BYTES = 256 * 1024;

export const LINUX_OCR_REQUIRED_LANGUAGES = ['chi_sim', 'eng'] as const;
export const LINUX_OCR_DEFAULT_LANG_SPEC = 'chi_sim+eng';

export const LINUX_OCR_IMAGE_EXTENSIONS = [
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.bmp',
  '.tif',
  '.tiff',
] as const;

export type LinuxOcrImageExtension = (typeof LINUX_OCR_IMAGE_EXTENSIONS)[number];

const SUPPORTED_EXT_SET = new Set<string>(LINUX_OCR_IMAGE_EXTENSIONS);
const SAFE_LANG_SPEC_RE = /^[A-Za-z0-9_+-]{1,64}$/;
const SAFE_LANG_TOKEN_RE = /^[A-Za-z0-9_-]{2,32}$/;

export interface LinuxOcrExecOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly timeout: number;
  readonly maxBuffer: number;
  readonly shell: false;
  readonly signal?: AbortSignal;
}

export type LinuxOcrExecFn = (
  file: string,
  args: readonly string[],
  options: LinuxOcrExecOptions,
) => Promise<{ stdout: string; stderr: string }>;

export interface LinuxTesseractProbeOptions {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly home?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly requiredLanguages?: readonly string[];
  readonly skipEnvHydration?: boolean;
  readonly isExecutableFile?: (filePath: string) => boolean;
  readonly execFileFn?: LinuxOcrExecFn;
  readonly spawnSyncFn?: (
    file: string,
    args: readonly string[],
    options: {
      env: NodeJS.ProcessEnv;
      timeout: number;
      maxBuffer: number;
      encoding: 'utf8';
      shell: false;
    },
  ) => { status: number | null; stdout?: string | null; stderr?: string | null; error?: Error };
}

export interface LinuxTesseractOcrOptions
  extends Omit<LinuxTesseractProbeOptions, 'requiredLanguages' | 'spawnSyncFn'> {
  readonly languages?: string;
  readonly fileExists?: (filePath: string) => boolean;
  readonly spawnFn?: typeof spawn;
  readonly terminateTreeFn?: (pid: number) => Promise<unknown>;
}

export function isLinuxOcrSupportedImagePath(filePath: string): boolean {
  if (typeof filePath !== 'string' || !filePath.trim()) return false;
  const ext = path.extname(filePath.trim()).toLowerCase();
  return SUPPORTED_EXT_SET.has(ext);
}

/**
 * Tesseract `chi_sim` frequently inserts spaces between adjacent CJK characters;
 * collapse CJK-to-CJK whitespace while preserving Latin word boundaries.
 */
export function normalizeLinuxTesseractOcrText(raw: string): string {
  return raw
    .replace(/^\uFEFF/, '')
    .replace(/\f/g, '\n')
    .replace(/\r\n?/g, '\n')
    .replace(
      /([\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef])[ \t]+(?=[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef])/g,
      '$1',
    )
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join('\n')
    .trim();
}

/**
 * Parses `tesseract --list-langs` output (which prints a header line followed by
 * one language code per line, occasionally on stderr on older builds).
 */
export function parseTesseractLanguagesOutput(rawOutput: string): string[] {
  const langs: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of rawOutput.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.includes(' ') || line.includes(':') || line.includes('/')) continue;
    if (!SAFE_LANG_TOKEN_RE.test(line)) continue;
    if (seen.has(line)) continue;
    seen.add(line);
    langs.push(line);
  }
  return langs;
}

export function buildLinuxTesseractInstallHint(
  missingEngine: boolean,
  missingLanguages: readonly string[] = LINUX_OCR_REQUIRED_LANGUAGES,
): string {
  if (missingEngine) {
    return 'sudo apt install tesseract-ocr tesseract-ocr-chi-sim';
  }
  const packages: string[] = [];
  for (const lang of missingLanguages) {
    if (lang === 'chi_sim') packages.push('tesseract-ocr-chi-sim');
    else if (lang === 'eng') packages.push('tesseract-ocr-eng');
    else if (SAFE_LANG_TOKEN_RE.test(lang))
      packages.push(`tesseract-ocr-${lang.replace(/_/g, '-')}`);
  }
  if (packages.length === 0) {
    return 'sudo apt install tesseract-ocr tesseract-ocr-chi-sim';
  }
  return `sudo apt install ${packages.join(' ')}`;
}

function defaultIsExecutableFile(filePath: string): boolean {
  try {
    const resolved = realpathSync(filePath);
    if (!statSync(resolved).isFile()) return false;
    accessSync(resolved, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Searches Linux hydrated PATH directories (always colon-delimited POSIX PATH plus
 * `linuxShellEnv.ts` static user/system bin dirs) for an executable `tesseract` binary.
 */
export function findLinuxTesseractExecutable(
  options: {
    env?: NodeJS.ProcessEnv;
    home?: string;
    isExecutableFile?: (filePath: string) => boolean;
  } = {},
): { executablePath: string | null; hydratedPath: string } {
  const env = options.env ?? process.env;
  const isExecutableFile = options.isExecutableFile ?? defaultIsExecutableFile;
  const rawDirs = (env.PATH ?? '')
    .split(':')
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0 && !/[\0\r\n]/.test(segment));
  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const dir of [...rawDirs, ...getLinuxStaticUserBinDirs(options.home)]) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    dirs.push(dir);
  }
  const hydratedPath = dirs.join(':');

  for (const dir of dirs) {
    const candidate = dir.startsWith('/')
      ? path.posix.join(dir, 'tesseract')
      : path.join(dir, 'tesseract');
    if (isExecutableFile(candidate)) {
      return { executablePath: candidate, hydratedPath };
    }
  }
  return { executablePath: null, hydratedPath };
}

const defaultExecFileFn: LinuxOcrExecFn = (file, args, options) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      {
        encoding: 'utf8',
        env: options.env,
        timeout: options.timeout,
        maxBuffer: options.maxBuffer,
        shell: false,
        signal: options.signal,
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(error);
          return;
        }
        resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      },
    );
  });

function evaluateTesseractLanguages(
  availableLanguages: string[],
  requiredLanguages: readonly string[],
): NativeOcrCapability {
  const availableSet = new Set(availableLanguages);
  const missingLanguages = requiredLanguages.filter((lang) => !availableSet.has(lang));
  if (missingLanguages.length > 0) {
    return {
      status: 'missing_lang_pack',
      backend: 'linux-tesseract',
      platform: 'linux',
      availableLanguages,
      missingLanguages,
      installHint: buildLinuxTesseractInstallHint(false, missingLanguages),
    };
  }
  return {
    status: 'ready',
    backend: 'linux-tesseract',
    platform: 'linux',
    availableLanguages,
  };
}

/**
 * Probes Linux `tesseract` binary and `chi_sim`/`eng` tessdata language packs.
 */
export async function probeLinuxTesseractCapability(
  options: LinuxTesseractProbeOptions = {},
): Promise<NativeOcrCapability> {
  const platform = options.platform ?? process.platform;
  if (platform !== 'linux') {
    return { status: 'unsupported', backend: 'none', platform };
  }

  const requiredLanguages = options.requiredLanguages ?? LINUX_OCR_REQUIRED_LANGUAGES;
  if (!options.skipEnvHydration && !options.env) {
    await ensureLinuxShellEnvHydrated().catch(() => undefined);
  }

  const baseEnv = options.env ?? process.env;
  const { executablePath, hydratedPath } = findLinuxTesseractExecutable({
    env: baseEnv,
    home: options.home,
    isExecutableFile: options.isExecutableFile,
  });

  if (!executablePath) {
    return {
      status: 'missing_engine',
      backend: 'linux-tesseract',
      platform: 'linux',
      availableLanguages: [],
      missingLanguages: [...requiredLanguages],
      installHint: buildLinuxTesseractInstallHint(true, requiredLanguages),
    };
  }

  const timeout = Math.max(200, Math.min(options.timeoutMs ?? LINUX_OCR_PROBE_TIMEOUT_MS, 15_000));
  const execFn = options.execFileFn ?? defaultExecFileFn;
  try {
    const { stdout, stderr } = await execFn(executablePath, ['--list-langs'], {
      env: { ...baseEnv, PATH: hydratedPath },
      timeout,
      maxBuffer: LINUX_OCR_PROBE_MAX_BUFFER_BYTES,
      shell: false,
      signal: options.signal,
    });
    const availableLanguages = parseTesseractLanguagesOutput(`${stdout}\n${stderr}`);
    return evaluateTesseractLanguages(availableLanguages, requiredLanguages);
  } catch {
    return {
      status: 'missing_engine',
      backend: 'linux-tesseract',
      platform: 'linux',
      availableLanguages: [],
      missingLanguages: [...requiredLanguages],
      installHint: buildLinuxTesseractInstallHint(true, requiredLanguages),
    };
  }
}

/**
 * Bounded synchronous probe used by synchronous settings view reads on Linux.
 * When `tesseract` is not installed, finishes in `<1ms` without spawning.
 */
export function probeLinuxTesseractCapabilitySync(
  options: Omit<LinuxTesseractProbeOptions, 'signal' | 'execFileFn'> = {},
): NativeOcrCapability {
  const platform = options.platform ?? process.platform;
  if (platform !== 'linux') {
    return { status: 'unsupported', backend: 'none', platform };
  }

  const requiredLanguages = options.requiredLanguages ?? LINUX_OCR_REQUIRED_LANGUAGES;
  const baseEnv = options.env ?? process.env;
  const { executablePath, hydratedPath } = findLinuxTesseractExecutable({
    env: baseEnv,
    home: options.home,
    isExecutableFile: options.isExecutableFile,
  });

  if (!executablePath) {
    return {
      status: 'missing_engine',
      backend: 'linux-tesseract',
      platform: 'linux',
      availableLanguages: [],
      missingLanguages: [...requiredLanguages],
      installHint: buildLinuxTesseractInstallHint(true, requiredLanguages),
    };
  }

  const timeout = Math.max(
    200,
    Math.min(options.timeoutMs ?? LINUX_OCR_SYNC_PROBE_TIMEOUT_MS, 5_000),
  );
  try {
    const syncOpts = {
      env: { ...baseEnv, PATH: hydratedPath },
      timeout,
      maxBuffer: LINUX_OCR_PROBE_MAX_BUFFER_BYTES,
      encoding: 'utf8' as const,
      shell: false as const,
    };
    const res = options.spawnSyncFn
      ? options.spawnSyncFn(executablePath, ['--list-langs'], syncOpts)
      : spawnSync(executablePath, ['--list-langs'], syncOpts);
    if (res.error || res.status !== 0) {
      throw res.error ?? new Error(`tesseract-list-langs-exit-${res.status ?? 'null'}`);
    }
    const combined = `${String(res.stdout ?? '')}\n${String(res.stderr ?? '')}`;
    const availableLanguages = parseTesseractLanguagesOutput(combined);
    return evaluateTesseractLanguages(availableLanguages, requiredLanguages);
  } catch {
    return {
      status: 'missing_engine',
      backend: 'linux-tesseract',
      platform: 'linux',
      availableLanguages: [],
      missingLanguages: [...requiredLanguages],
      installHint: buildLinuxTesseractInstallHint(true, requiredLanguages),
    };
  }
}

async function runTesseractDetached(
  executablePath: string,
  args: readonly string[],
  options: {
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    signal?: AbortSignal;
    platform: NodeJS.Platform;
    spawnFn: typeof spawn;
    terminateTreeFn?: (pid: number) => Promise<unknown>;
  },
): Promise<{ stdout: string; stderr: string }> {
  options.signal?.throwIfAborted();
  const detached = isDetachedProcessGroupSupported(options.platform);
  const child: ChildProcess = options.spawnFn(executablePath, [...args], {
    env: options.env,
    detached,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const untrack = activeChildGroups.track(child.pid, 'linux-tesseract-ocr');
  let childExited = child.exitCode !== null || child.signalCode !== null;
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let stoppedError: Error | null = null;
  let terminatePromise: Promise<unknown> | undefined;

  const stopChild = (reason: Error) => {
    if (stoppedError) return;
    stoppedError = reason;
    if (typeof child.pid === 'number' && child.pid > 0 && !childExited) {
      terminatePromise = options.terminateTreeFn
        ? options.terminateTreeFn(child.pid).catch(() => undefined)
        : terminateProcessTree(child.pid, {
            platform: options.platform,
            graceSignal: 'SIGTERM',
            graceMs: 1_000,
            forceKillWaitMs: 300,
            detachedGroup: detached,
            unrefTimers: true,
            isExited: () => childExited,
          }).catch(() => undefined);
    }
  };

  const onAbort = () => stopChild(new Error('linux-tesseract-ocr-aborted'));
  const timer = setTimeout(
    () => stopChild(new Error('linux-tesseract-ocr-timeout')),
    options.timeoutMs,
  );
  if (typeof (timer as { unref?: () => void }).unref === 'function') {
    (timer as { unref: () => void }).unref();
  }
  options.signal?.addEventListener('abort', onAbort, { once: true });

  child.stdout?.on('data', (chunk: Buffer | string) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    stdoutBytes += buf.byteLength;
    if (stdoutBytes > LINUX_OCR_MAX_BUFFER_BYTES) {
      stopChild(new Error('linux-tesseract-ocr-output-limit'));
      return;
    }
    stdoutChunks.push(buf);
  });

  child.stderr?.on('data', (chunk: Buffer | string) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    if (stderrBytes < 16_384) {
      const remaining = 16_384 - stderrBytes;
      const slice = buf.byteLength > remaining ? buf.subarray(0, remaining) : buf;
      stderrChunks.push(slice);
      stderrBytes += slice.byteLength;
    }
  });

  try {
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      if (childExited) {
        resolve(child.exitCode);
        return;
      }
      child.once('error', (err) => {
        childExited = true;
        untrack();
        reject(err);
      });
      child.once('close', (code) => {
        childExited = true;
        untrack();
        resolve(code);
      });
    });

    if (terminatePromise) await terminatePromise;
    if (stoppedError) throw stoppedError;
    const stdout = Buffer.concat(stdoutChunks).toString('utf8');
    const stderr = Buffer.concat(stderrChunks).toString('utf8');
    if (exitCode !== 0) {
      throw new Error(
        `linux-tesseract-ocr-exit-${exitCode ?? 'null'}: ${stderr.trim().slice(0, 240)}`,
      );
    }
    return { stdout, stderr };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
    untrack();
  }
}

/**
 * Extracts text from a local image file on Linux via system `tesseract`.
 * Zero shell interpolation; detached process group tracked in `activeChildGroups` with
 * 15s hard timeout and `terminateProcessTree` cleanup.
 */
export async function runLinuxTesseractOcr(
  imagePath: string,
  options: LinuxTesseractOcrOptions = {},
): Promise<string | null> {
  const platform = options.platform ?? process.platform;
  if (platform !== 'linux') return null;
  if (options.signal?.aborted) return null;
  if (!isLinuxOcrSupportedImagePath(imagePath)) return null;

  const trimmedPath = imagePath.trim();
  const resolvedPath = trimmedPath.startsWith('/')
    ? path.posix.resolve(trimmedPath)
    : path.resolve(trimmedPath);
  if (resolvedPath.startsWith('-')) return null;

  const exists = options.fileExists ?? existsSync;
  if (!exists(resolvedPath)) return null;

  if (!options.skipEnvHydration && !options.env) {
    await ensureLinuxShellEnvHydrated().catch(() => undefined);
  }

  const baseEnv = options.env ?? process.env;
  const { executablePath, hydratedPath } = findLinuxTesseractExecutable({
    env: baseEnv,
    home: options.home,
    isExecutableFile: options.isExecutableFile,
  });
  if (!executablePath) return null;

  const langSpec =
    typeof options.languages === 'string' && SAFE_LANG_SPEC_RE.test(options.languages.trim())
      ? options.languages.trim()
      : LINUX_OCR_DEFAULT_LANG_SPEC;
  const args = [resolvedPath, 'stdout', '-l', langSpec] as const;
  const timeoutMs = Math.max(100, Math.min(options.timeoutMs ?? LINUX_OCR_TIMEOUT_MS, 60_000));
  const env: NodeJS.ProcessEnv = { ...baseEnv, PATH: hydratedPath };

  try {
    const { stdout } = options.execFileFn
      ? await options.execFileFn(executablePath, args, {
          env,
          timeout: timeoutMs,
          maxBuffer: LINUX_OCR_MAX_BUFFER_BYTES,
          shell: false,
          signal: options.signal,
        })
      : await runTesseractDetached(executablePath, args, {
          env,
          timeoutMs,
          signal: options.signal,
          platform,
          spawnFn: options.spawnFn ?? spawn,
          terminateTreeFn: options.terminateTreeFn,
        });
    const normalized = normalizeLinuxTesseractOcrText(stdout);
    return normalized.length > 0 ? normalized : null;
  } catch {
    return null;
  }
}

/**
 * Convenience wrapper for in-memory image bytes on Linux: writes a `0o600` temp file
 * in `os.tmpdir()`, invokes `runLinuxTesseractOcr`, and unconditionally removes it in `finally`.
 */
export async function runLinuxTesseractOcrBuffer(
  bytes: Buffer | Uint8Array,
  extension: LinuxOcrImageExtension = '.png',
  options: LinuxTesseractOcrOptions = {},
): Promise<string | null> {
  const platform = options.platform ?? process.platform;
  if (platform !== 'linux') return null;
  if (options.signal?.aborted) return null;
  if (!bytes || bytes.byteLength === 0) return null;

  const ext = SUPPORTED_EXT_SET.has(extension) ? extension : '.png';
  const tempPath = path.join(
    os.tmpdir(),
    `closure-linux-ocr-${Date.now()}-${randomBytes(6).toString('hex')}${ext}`,
  );
  try {
    writeFileSync(tempPath, bytes, { mode: 0o600 });
    return await runLinuxTesseractOcr(tempPath, options);
  } catch {
    return null;
  } finally {
    try {
      unlinkSync(tempPath);
    } catch {
      // Best-effort cleanup.
    }
  }
}
