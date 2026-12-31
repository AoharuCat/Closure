/**
 * macOS (`darwin`) Metal/CPU inference routing, `llama-server` spawn env (`TMPDIR` +
 * `DYLD_FALLBACK_LIBRARY_PATH` + `GGML_METAL_PATH_RESOURCES`), and Apple Vision JXA offline OCR
 * (`/usr/bin/osascript -l JavaScript`) — ZERO Electron imports.
 */

import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { stat, unlink, writeFile } from 'node:fs/promises';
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
import type { LocalInferenceRoutingPlan, NativeOcrOptions, ProbeNativeOcrOptions } from '../types';

const execFileAsync = promisify(execFile);

export const MACOS_OSASCRIPT_BIN = '/usr/bin/osascript';
const MACOS_OCR_TIMEOUT_MS = 15_000;
const MACOS_OCR_PROBE_TIMEOUT_MS = 5_000;
const MACOS_OCR_MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const MACOS_METAL_FILE_RE = /\.(?:metallib|metal)$/i;

const MACOS_OCR_SUPPORTED_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.bmp',
  '.tif',
  '.tiff',
  '.heic',
]);

const MACOS_DEFAULT_LANGUAGES = ['zh-Hans', 'zh-Hant', 'en-US', 'ja-JP', 'ko-KR'] as const;

const MACOS_VISION_PROBE_ARGS: readonly string[] = Object.freeze([
  '-l',
  'JavaScript',
  '-e',
  "ObjC.import('Vision'); typeof $.VNRecognizeTextRequest !== 'undefined' ? 'ok' : 'missing'",
]);

const MACOS_VISION_OCR_JXA_SCRIPT = [
  "ObjC.import('Foundation');",
  "ObjC.import('Vision');",
  "ObjC.import('AppKit');",
  'function run() {',
  '  var env = $.NSProcessInfo.processInfo.environment;',
  "  var rawPath = env.objectForKey('CLOSURE_OCR_IMAGE_PATH');",
  '  if (!rawPath || rawPath.isNil()) return JSON.stringify({ lines: [], error: "missing-image-path" });',
  '  var imgPath = ObjC.unwrap(rawPath);',
  '  if (!imgPath || !$.NSFileManager.defaultManager.fileExistsAtPath(imgPath)) return JSON.stringify({ lines: [], error: "file-not-found" });',
  '  var fileUrl = $.NSURL.fileURLWithPath(imgPath);',
  '  var req = $.VNRecognizeTextRequest.alloc.init;',
  '  req.recognitionLevel = typeof $.VNRequestTextRecognitionLevelAccurate !== "undefined" ? $.VNRequestTextRecognitionLevelAccurate : 0;',
  '  req.usesLanguageCorrection = true;',
  "  try { req.recognitionLanguages = $(['zh-Hans', 'zh-Hant', 'en-US', 'ja-JP', 'ko-KR']); } catch (e) {}",
  '  try { req.automaticallyDetectsLanguage = true; } catch (e) {}',
  '  var handler; var ok = false;',
  '  try {',
  '    handler = $.VNImageRequestHandler.alloc.initWithURLOptions(fileUrl, $({}));',
  '    if (!handler || handler.isNil()) return JSON.stringify({ lines: [], error: "vision-handler-nil" });',
  '    var errRef = Ref();',
  '    ok = handler.performRequestsError($([req]), errRef);',
  '  } catch (e) { return JSON.stringify({ lines: [], error: "vision-handler-error" }); }',
  '  if (!ok) return JSON.stringify({ lines: [], error: "vision-perform-failed" });',
  '  var results = req.results; var lines = [];',
  '  if (results && !results.isNil()) {',
  '    for (var i = 0; i < results.count; i++) {',
  '      var cands = results.objectAtIndex(i).topCandidates(1);',
  '      if (cands && !cands.isNil() && cands.count > 0) {',
  '        var text = ObjC.unwrap(cands.objectAtIndex(0).string);',
  '        if (typeof text === "string" && text.trim().length > 0) lines.push(text.trim());',
  '      }',
  '    }',
  '  }',
  '  return JSON.stringify({ lines: lines });',
  '}',
].join('\n');

const MACOS_VISION_OCR_ARGS: readonly string[] = Object.freeze([
  '-l',
  'JavaScript',
  '-e',
  MACOS_VISION_OCR_JXA_SCRIPT,
]);

export interface DarwinVisionAndMetalDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly tmpdirFn?: () => string;
  readonly existsSyncFn?: (p: string) => boolean;
  readonly readdirSyncFn?: (p: string) => readonly string[];
  readonly fileExistsFn?: (p: string) => Promise<boolean>;
  readonly execFileFn?: (
    file: string,
    args: readonly string[],
    options: {
      env?: NodeJS.ProcessEnv;
      timeout?: number;
      maxBuffer?: number;
      signal?: AbortSignal;
    },
  ) => Promise<{ stdout: string; stderr: string }>;
  readonly spawnFn?: typeof spawn;
  readonly activeChildGroups?: ActiveChildGroupTracker;
}

export function resolveDarwinInferenceRouting(
  arch: string = process.arch,
): LocalInferenceRoutingPlan {
  if (arch === 'arm64') {
    return Object.freeze({
      platform: 'darwin',
      arch,
      llamaBackend: 'metal',
      llamaGpuLayers: 99,
      onnxProviders: Object.freeze(['coreml', 'cpu'] as const),
      preferredAccelerators: Object.freeze(['metal', 'cpu'] as const),
      requiredSharedLibGlobs: Object.freeze([
        'libllama*.dylib',
        'libggml*.dylib',
        'libggml-metal*.dylib',
      ] as const),
    });
  }
  return Object.freeze({
    platform: 'darwin',
    arch,
    llamaBackend: 'cpu',
    llamaGpuLayers: 0,
    onnxProviders: Object.freeze(['cpu'] as const),
    preferredAccelerators: Object.freeze(['cpu'] as const),
    requiredSharedLibGlobs: Object.freeze(['libllama*.dylib', 'libggml*.dylib'] as const),
  });
}

function hasMetalResourcesInDir(
  runtimeRoot: string,
  existsFn: (p: string) => boolean,
  readdirFn: (p: string) => readonly string[],
): boolean {
  if (
    existsFn(path.posix.join(runtimeRoot, 'default.metallib')) ||
    existsFn(path.posix.join(runtimeRoot, 'ggml-metal.metal'))
  ) {
    return true;
  }
  try {
    return readdirFn(runtimeRoot).some((entry) => MACOS_METAL_FILE_RE.test(entry));
  } catch {
    return false;
  }
}

export function buildDarwinLlamaSpawnEnv(
  baseEnv: NodeJS.ProcessEnv,
  runtimeRoot: string,
  deps: Pick<DarwinVisionAndMetalDeps, 'env' | 'tmpdirFn' | 'existsSyncFn' | 'readdirSyncFn'> = {},
): NodeJS.ProcessEnv {
  const nextEnv: NodeJS.ProcessEnv = { ...baseEnv };
  const hostEnv = deps.env ?? process.env;
  const tmpdirFn = deps.tmpdirFn ?? os.tmpdir;
  // sync-fs-allow: synchronous Metal shader resource check required by buildLlamaSpawnEnv contract
  const existsFn = deps.existsSyncFn ?? existsSync;
  // sync-fs-allow: synchronous Metal shader resource check required by buildLlamaSpawnEnv contract
  const readdirFn = deps.readdirSyncFn ?? ((d: string) => readdirSync(d));

  const tmpdir = nextEnv.TMPDIR?.trim() || hostEnv.TMPDIR?.trim() || tmpdirFn();
  if (tmpdir) nextEnv.TMPDIR = tmpdir;

  if (runtimeRoot && runtimeRoot.trim()) {
    const existingDyld = nextEnv.DYLD_FALLBACK_LIBRARY_PATH?.trim();
    nextEnv.DYLD_FALLBACK_LIBRARY_PATH = existingDyld
      ? `${runtimeRoot}:${existingDyld}`
      : runtimeRoot;
    if (hasMetalResourcesInDir(runtimeRoot, existsFn, readdirFn)) {
      nextEnv.GGML_METAL_PATH_RESOURCES = runtimeRoot;
    }
  }
  return nextEnv;
}

export function parseDarwinVisionOcrOutput(rawStdout: string): string | null {
  const cleaned = rawStdout.replace(/^\uFEFF/, '').trim();
  if (!cleaned) return null;
  try {
    const parsed: unknown = JSON.parse(cleaned);
    if (Array.isArray(parsed)) {
      const lines = parsed
        .filter((x): x is string => typeof x === 'string')
        .map((l) => l.replace(/\r\n?/g, '\n').trim())
        .filter(Boolean);
      return lines.length > 0 ? lines.join('\n') : null;
    }
    if (parsed && typeof parsed === 'object') {
      const rec = parsed as { lines?: unknown; text?: unknown };
      if (Array.isArray(rec.lines)) {
        const lines = rec.lines
          .filter((x): x is string => typeof x === 'string')
          .map((l) => l.replace(/\r\n?/g, '\n').trim())
          .filter(Boolean);
        return lines.length > 0 ? lines.join('\n') : null;
      }
      if (typeof rec.text === 'string') {
        const lines = rec.text
          .replace(/\r\n?/g, '\n')
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean);
        return lines.length > 0 ? lines.join('\n') : null;
      }
      return null;
    }
  } catch {
    // Plain multiline fallback.
  }
  const fallback = cleaned
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  return fallback.length > 0 ? fallback.join('\n') : null;
}

async function defaultFileExists(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isFile();
  } catch {
    return false;
  }
}

export async function probeDarwinVisionOcrCapability(
  opts: ProbeNativeOcrOptions = {},
  deps: DarwinVisionAndMetalDeps = {},
): Promise<NativeOcrCapability> {
  const existsFn = deps.fileExistsFn ?? defaultFileExists;
  if (!(await existsFn(MACOS_OSASCRIPT_BIN))) {
    return { status: 'missing_engine', backend: 'macos-vision', platform: 'darwin' };
  }
  const execFn =
    deps.execFileFn ??
    ((file, args, options) => execFileAsync(file, [...args], { encoding: 'utf8', ...options }));
  const timeout = Math.max(200, Math.min(opts.timeoutMs ?? MACOS_OCR_PROBE_TIMEOUT_MS, 15_000));
  try {
    const { stdout } = await execFn(MACOS_OSASCRIPT_BIN, MACOS_VISION_PROBE_ARGS, {
      env: deps.env ?? process.env,
      timeout,
      maxBuffer: 64 * 1024,
      signal: opts.signal,
    });
    return stdout.trim() === 'ok'
      ? {
          status: 'ready',
          backend: 'macos-vision',
          platform: 'darwin',
          availableLanguages: [...MACOS_DEFAULT_LANGUAGES],
        }
      : { status: 'missing_engine', backend: 'macos-vision', platform: 'darwin' };
  } catch {
    return { status: 'missing_engine', backend: 'macos-vision', platform: 'darwin' };
  }
}

async function runOsascriptDetached(
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  spawnFn: typeof spawn,
  childGroups: ActiveChildGroupTracker,
): Promise<string> {
  signal?.throwIfAborted();
  const detached = isDetachedProcessGroupSupported('darwin');
  const child: ChildProcess = spawnFn(MACOS_OSASCRIPT_BIN, [...MACOS_VISION_OCR_ARGS], {
    env,
    detached,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const untrack = childGroups.track(child.pid, 'macos-vision-ocr');
  let childExited = child.exitCode !== null || child.signalCode !== null;
  const stdoutChunks: Buffer[] = [];
  let stdoutBytes = 0;
  let stoppedError: Error | null = null;
  let terminatePromise: Promise<unknown> | undefined;

  const stopChild = (reason: Error) => {
    if (stoppedError) return;
    stoppedError = reason;
    if (typeof child.pid === 'number' && child.pid > 0 && !childExited) {
      terminatePromise = terminateProcessTree(child.pid, {
        platform: 'darwin',
        graceSignal: 'SIGTERM',
        graceMs: 1_000,
        forceKillWaitMs: 300,
        detachedGroup: detached,
        unrefTimers: true,
        isExited: () => childExited,
      }).catch(() => undefined);
    }
  };

  const onAbort = () => stopChild(new Error('macos-vision-ocr-aborted'));
  const timer = setTimeout(() => stopChild(new Error('macos-vision-ocr-timeout')), timeoutMs);
  (timer as { unref?: () => void }).unref?.();
  signal?.addEventListener('abort', onAbort, { once: true });

  child.stdout?.on('data', (chunk: Buffer | string) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    stdoutBytes += buf.byteLength;
    if (stdoutBytes > MACOS_OCR_MAX_BUFFER_BYTES) {
      stopChild(new Error('macos-vision-ocr-output-limit'));
      return;
    }
    stdoutChunks.push(buf);
  });

  try {
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      if (childExited) return resolve(child.exitCode);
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
    if (exitCode !== 0) throw new Error(`macos-vision-ocr-exit-${exitCode ?? 'null'}`);
    return Buffer.concat(stdoutChunks).toString('utf8');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    untrack();
  }
}

export async function runDarwinVisionOcr(
  imagePath: string,
  opts: NativeOcrOptions = {},
  deps: DarwinVisionAndMetalDeps = {},
): Promise<string | null> {
  if (opts.signal?.aborted || !imagePath.trim()) return null;
  if (!MACOS_OCR_SUPPORTED_EXTS.has(path.extname(imagePath.trim()).toLowerCase())) return null;

  const trimmed = imagePath.trim();
  const resolved = trimmed.startsWith('/') ? path.posix.resolve(trimmed) : path.resolve(trimmed);
  const existsFn = deps.fileExistsFn ?? defaultFileExists;
  if (!(await existsFn(resolved))) return null;

  const timeoutMs = Math.max(100, Math.min(opts.timeoutMs ?? MACOS_OCR_TIMEOUT_MS, 60_000));
  const env: NodeJS.ProcessEnv = { ...(deps.env ?? process.env), CLOSURE_OCR_IMAGE_PATH: resolved };
  try {
    const stdout = deps.execFileFn
      ? (
          await deps.execFileFn(MACOS_OSASCRIPT_BIN, MACOS_VISION_OCR_ARGS, {
            env,
            timeout: timeoutMs,
            maxBuffer: MACOS_OCR_MAX_BUFFER_BYTES,
            signal: opts.signal,
          })
        ).stdout
      : await runOsascriptDetached(
          env,
          timeoutMs,
          opts.signal,
          deps.spawnFn ?? spawn,
          deps.activeChildGroups ?? defaultActiveChildGroups,
        );
    return parseDarwinVisionOcrOutput(stdout);
  } catch {
    return null;
  }
}

export async function runDarwinVisionOcrBuffer(
  bytes: Buffer | Uint8Array,
  ext: string,
  opts: NativeOcrOptions = {},
  deps: DarwinVisionAndMetalDeps = {},
): Promise<string | null> {
  if (opts.signal?.aborted || !bytes || bytes.byteLength === 0) return null;
  const normalizedExt = MACOS_OCR_SUPPORTED_EXTS.has(ext.toLowerCase())
    ? ext.toLowerCase()
    : '.png';
  const tempPath = path.join(
    os.tmpdir(),
    `closure-macos-ocr-${Date.now()}-${randomBytes(6).toString('hex')}${normalizedExt}`,
  );
  try {
    await writeFile(tempPath, bytes, { mode: 0o600 });
    return await runDarwinVisionOcr(tempPath, opts, deps);
  } catch {
    return null;
  } finally {
    await unlink(tempPath).catch(() => undefined);
  }
}
