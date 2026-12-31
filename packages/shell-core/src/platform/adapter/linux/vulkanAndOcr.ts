/**
 * Linux Tesseract offline OCR & `vulkanRouting.ts` re-exports — ZERO Electron imports, ZERO sync fs.
 */

import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { access, realpath, stat, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  isDetachedProcessGroupSupported,
  terminateProcessTree,
  type ActiveChildGroupTracker,
  type NativeOcrCapability,
} from '@closure/shared-contracts';
import { activeChildGroups as defaultActiveChildGroups } from '../../activeChildGroups';
import type { NativeOcrOptions, ProbeNativeOcrOptions } from '../types';
import { getLinuxStaticUserBinDirs, splitLinuxColonPath } from './shellEnv';
import {
  buildLinuxLlamaSpawnEnv,
  DEFAULT_LINUX_LIBVULKAN_PATHS,
  DEFAULT_LINUX_VULKAN_ICD_DIRS,
  probeLinuxVulkanAvailability,
  resolveLinuxInferenceRouting,
  type LinuxVulkanPrecheckDeps,
} from './vulkanRouting';

const execFileAsync = promisify(execFile);

const LINUX_OCR_TIMEOUT_MS = 15_000;
const LINUX_OCR_PROBE_TIMEOUT_MS = 5_000;
const LINUX_OCR_MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const LINUX_OCR_REQUIRED_LANGUAGES = ['chi_sim', 'eng'] as const;
const LINUX_OCR_DEFAULT_LANG_SPEC = 'chi_sim+eng';
const SAFE_LANG_SPEC_RE = /^[A-Za-z0-9_+-]{1,64}$/;
const SAFE_LANG_TOKEN_RE = /^[A-Za-z0-9_-]{2,32}$/;
const LINUX_OCR_SUPPORTED_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.bmp',
  '.tif',
  '.tiff',
]);

export interface LinuxVulkanAndOcrDeps extends LinuxVulkanPrecheckDeps {
  readonly homeDir?: string;
  readonly isExecutableFileFn?: (filePath: string) => Promise<boolean>;
  readonly fileExistsFn?: (filePath: string) => Promise<boolean>;
  readonly execFileFn?: (
    file: string,
    args: readonly string[],
    options: {
      env: NodeJS.ProcessEnv;
      timeout: number;
      maxBuffer: number;
      shell: false;
      signal?: AbortSignal;
    },
  ) => Promise<{ stdout: string; stderr: string }>;
  readonly spawnFn?: typeof spawn;
  readonly activeChildGroups?: ActiveChildGroupTracker;
}

export function parseTesseractLanguagesOutput(rawOutput: string): string[] {
  const langs: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of rawOutput.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.includes(' ') || line.includes(':') || line.includes('/')) continue;
    if (!SAFE_LANG_TOKEN_RE.test(line) || seen.has(line)) continue;
    seen.add(line);
    langs.push(line);
  }
  return langs;
}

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

function buildInstallHint(missingEngine: boolean, missingLanguages: readonly string[]): string {
  if (missingEngine) return 'sudo apt install tesseract-ocr tesseract-ocr-chi-sim';
  const pkgs = missingLanguages.map((lang) =>
    lang === 'chi_sim'
      ? 'tesseract-ocr-chi-sim'
      : lang === 'eng'
        ? 'tesseract-ocr-eng'
        : `tesseract-ocr-${lang.replace(/_/g, '-')}`,
  );
  return pkgs.length > 0
    ? `sudo apt install ${pkgs.join(' ')}`
    : 'sudo apt install tesseract-ocr tesseract-ocr-chi-sim';
}

async function defaultIsExecutableFile(p: string): Promise<boolean> {
  try {
    const resolved = await realpath(p);
    if (!(await stat(resolved)).isFile()) return false;
    await access(resolved, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function defaultFileExists(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isFile();
  } catch {
    return false;
  }
}

async function findTesseractExecutable(
  deps: LinuxVulkanAndOcrDeps,
): Promise<{ executablePath: string | null; hydratedPath: string }> {
  const env = deps.env ?? process.env;
  const isExec = deps.isExecutableFileFn ?? defaultIsExecutableFile;
  const dirs = [
    ...new Set([
      ...splitLinuxColonPath(env.PATH),
      ...getLinuxStaticUserBinDirs(deps.homeDir ?? env.HOME ?? os.homedir()),
    ]),
  ];
  const hydratedPath = dirs.join(':');
  for (const dir of dirs) {
    const candidate = path.posix.join(dir.replace(/\\/g, '/'), 'tesseract');
    if (await isExec(candidate)) return { executablePath: candidate, hydratedPath };
  }
  return { executablePath: null, hydratedPath };
}

export async function probeLinuxTesseractCapability(
  opts: ProbeNativeOcrOptions = {},
  deps: LinuxVulkanAndOcrDeps = {},
): Promise<NativeOcrCapability> {
  const required = opts.requiredLanguages ?? LINUX_OCR_REQUIRED_LANGUAGES;
  const baseEnv = deps.env ?? process.env;
  const { executablePath, hydratedPath } = await findTesseractExecutable(deps);
  if (!executablePath) {
    return {
      status: 'missing_engine',
      backend: 'linux-tesseract',
      platform: 'linux',
      availableLanguages: [],
      missingLanguages: [...required],
      installHint: buildInstallHint(true, required),
    };
  }
  const timeout = Math.max(200, Math.min(opts.timeoutMs ?? LINUX_OCR_PROBE_TIMEOUT_MS, 15_000));
  const execFn =
    deps.execFileFn ??
    ((file, args, options) => execFileAsync(file, [...args], { encoding: 'utf8', ...options }));
  try {
    const { stdout, stderr } = await execFn(executablePath, ['--list-langs'], {
      env: { ...baseEnv, PATH: hydratedPath },
      timeout,
      maxBuffer: 256 * 1024,
      shell: false,
      signal: opts.signal,
    });
    const availableLanguages = parseTesseractLanguagesOutput(`${stdout}\n${stderr}`);
    const availableSet = new Set(availableLanguages);
    const missingLanguages = required.filter((l) => !availableSet.has(l));
    if (missingLanguages.length > 0) {
      return {
        status: 'missing_lang_pack',
        backend: 'linux-tesseract',
        platform: 'linux',
        availableLanguages,
        missingLanguages,
        installHint: buildInstallHint(false, missingLanguages),
      };
    }
    return { status: 'ready', backend: 'linux-tesseract', platform: 'linux', availableLanguages };
  } catch {
    return {
      status: 'missing_engine',
      backend: 'linux-tesseract',
      platform: 'linux',
      availableLanguages: [],
      missingLanguages: [...required],
      installHint: buildInstallHint(true, required),
    };
  }
}

async function runTesseractDetached(
  executablePath: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  spawnFn: typeof spawn,
  childGroups: ActiveChildGroupTracker,
): Promise<string> {
  signal?.throwIfAborted();
  const detached = isDetachedProcessGroupSupported('linux');
  const child: ChildProcess = spawnFn(executablePath, [...args], {
    env,
    detached,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const untrack = childGroups.track(child.pid, 'linux-tesseract-ocr');
  let exited = child.exitCode !== null || child.signalCode !== null;
  const chunks: Buffer[] = [];
  let bytes = 0;
  let stoppedError: Error | null = null;
  let termPromise: Promise<unknown> | undefined;

  const stop = (reason: Error) => {
    if (stoppedError) return;
    stoppedError = reason;
    if (typeof child.pid === 'number' && child.pid > 0 && !exited) {
      termPromise = terminateProcessTree(child.pid, {
        platform: 'linux',
        graceSignal: 'SIGTERM',
        graceMs: 1_000,
        forceKillWaitMs: 300,
        detachedGroup: detached,
        unrefTimers: true,
        isExited: () => exited,
      }).catch(() => undefined);
    }
  };
  const onAbort = () => stop(new Error('linux-tesseract-ocr-aborted'));
  const timer = setTimeout(() => stop(new Error('linux-tesseract-ocr-timeout')), timeoutMs);
  (timer as { unref?: () => void }).unref?.();
  signal?.addEventListener('abort', onAbort, { once: true });

  child.stdout?.on('data', (chunk: Buffer | string) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    bytes += buf.byteLength;
    if (bytes > LINUX_OCR_MAX_BUFFER_BYTES) {
      stop(new Error('linux-tesseract-ocr-output-limit'));
      return;
    }
    chunks.push(buf);
  });

  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      if (exited) return resolve(child.exitCode);
      child.once('error', (err) => {
        exited = true;
        untrack();
        reject(err);
      });
      child.once('close', (exitCode) => {
        exited = true;
        untrack();
        resolve(exitCode);
      });
    });
    if (termPromise) await termPromise;
    if (stoppedError) throw stoppedError;
    if (code !== 0) throw new Error(`linux-tesseract-ocr-exit-${code ?? 'null'}`);
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    untrack();
  }
}

export async function runLinuxTesseractOcr(
  imagePath: string,
  opts: NativeOcrOptions = {},
  deps: LinuxVulkanAndOcrDeps = {},
): Promise<string | null> {
  if (opts.signal?.aborted || !imagePath.trim()) return null;
  if (!LINUX_OCR_SUPPORTED_EXTS.has(path.extname(imagePath.trim()).toLowerCase())) return null;
  const trimmed = imagePath.trim();
  const resolved = trimmed.startsWith('/') ? path.posix.resolve(trimmed) : path.resolve(trimmed);
  if (resolved.startsWith('-')) return null;

  const existsFn = deps.fileExistsFn ?? defaultFileExists;
  if (!(await existsFn(resolved))) return null;

  const { executablePath, hydratedPath } = await findTesseractExecutable(deps);
  if (!executablePath) return null;

  const langSpec =
    typeof opts.languages === 'string' && SAFE_LANG_SPEC_RE.test(opts.languages.trim())
      ? opts.languages.trim()
      : LINUX_OCR_DEFAULT_LANG_SPEC;
  const args = [resolved, 'stdout', '-l', langSpec] as const;
  const timeoutMs = Math.max(100, Math.min(opts.timeoutMs ?? LINUX_OCR_TIMEOUT_MS, 60_000));
  const env: NodeJS.ProcessEnv = { ...(deps.env ?? process.env), PATH: hydratedPath };

  try {
    const stdout = deps.execFileFn
      ? (
          await deps.execFileFn(executablePath, args, {
            env,
            timeout: timeoutMs,
            maxBuffer: LINUX_OCR_MAX_BUFFER_BYTES,
            shell: false,
            signal: opts.signal,
          })
        ).stdout
      : await runTesseractDetached(
          executablePath,
          args,
          env,
          timeoutMs,
          opts.signal,
          deps.spawnFn ?? spawn,
          deps.activeChildGroups ?? defaultActiveChildGroups,
        );
    const normalized = normalizeLinuxTesseractOcrText(stdout);
    return normalized.length > 0 ? normalized : null;
  } catch {
    return null;
  }
}

export async function runLinuxTesseractOcrBuffer(
  bytes: Buffer | Uint8Array,
  ext: string,
  opts: NativeOcrOptions = {},
  deps: LinuxVulkanAndOcrDeps = {},
): Promise<string | null> {
  if (opts.signal?.aborted || !bytes || bytes.byteLength === 0) return null;
  const normalizedExt = LINUX_OCR_SUPPORTED_EXTS.has(ext.toLowerCase())
    ? ext.toLowerCase()
    : '.png';
  const tempPath = path.join(
    os.tmpdir(),
    `closure-linux-ocr-${Date.now()}-${randomBytes(6).toString('hex')}${normalizedExt}`,
  );
  try {
    await writeFile(tempPath, bytes, { mode: 0o600 });
    return await runLinuxTesseractOcr(tempPath, opts, deps);
  } catch {
    return null;
  } finally {
    await unlink(tempPath).catch(() => undefined);
  }
}

export {
  buildLinuxLlamaSpawnEnv,
  DEFAULT_LINUX_LIBVULKAN_PATHS,
  DEFAULT_LINUX_VULKAN_ICD_DIRS,
  probeLinuxVulkanAvailability,
  resolveLinuxInferenceRouting,
};
