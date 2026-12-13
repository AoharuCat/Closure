/**
 * Zero-footprint macOS native offline OCR via Apple Vision (`VNRecognizeTextRequest`)
 * executed through the system built-in JXA host (`/usr/bin/osascript -l JavaScript`).
 *
 * Security & runtime invariants:
 * - Never invokes `/usr/bin/swift` or Xcode CLT tools (prevents macOS CLT install popups).
 * - Non-darwin hosts immediately return `null` without spawning any child process.
 * - The target image path is NEVER interpolated into the JXA script string; it is passed
 *   strictly via `CLOSURE_OCR_IMAGE_PATH` in the child environment to eliminate injection.
 * - Detached POSIX process group + `activeChildGroups.track()` + 15s hard timeout with
 *   `terminateProcessTree` cleanup so no orphaned `osascript` processes survive shutdown.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDetachedProcessGroupSupported, terminateProcessTree } from '@closure/shared-contracts';
import { activeChildGroups } from '../platform/activeChildGroups';

export const MACOS_OCR_TIMEOUT_MS = 15_000;
export const MACOS_OCR_MAX_BUFFER_BYTES = 4 * 1024 * 1024;
export const MACOS_OSASCRIPT_EXECUTABLE = '/usr/bin/osascript';

export const MACOS_OCR_IMAGE_EXTENSIONS = [
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.bmp',
  '.tif',
  '.tiff',
  '.heic',
] as const;

export type MacosOcrImageExtension = (typeof MACOS_OCR_IMAGE_EXTENSIONS)[number];

const SUPPORTED_EXT_SET = new Set<string>(MACOS_OCR_IMAGE_EXTENSIONS);

/**
 * Fixed JXA script that invokes Apple Vision `VNRecognizeTextRequest`.
 * Reads the target image path strictly from `CLOSURE_OCR_IMAGE_PATH` — zero dynamic interpolation.
 * Returns a JSON payload `{ "lines": [...] }` on stdout.
 */
export const MACOS_VISION_OCR_JXA_SCRIPT = [
  "ObjC.import('Foundation');",
  "ObjC.import('Vision');",
  "ObjC.import('AppKit');",
  'function run() {',
  '  var env = $.NSProcessInfo.processInfo.environment;',
  "  var rawPath = env.objectForKey('CLOSURE_OCR_IMAGE_PATH');",
  '  if (!rawPath || rawPath.isNil()) {',
  '    return JSON.stringify({ lines: [], error: "missing-image-path" });',
  '  }',
  '  var imgPath = ObjC.unwrap(rawPath);',
  '  if (!imgPath || !$.NSFileManager.defaultManager.fileExistsAtPath(imgPath)) {',
  '    return JSON.stringify({ lines: [], error: "file-not-found" });',
  '  }',
  '  var fileUrl = $.NSURL.fileURLWithPath(imgPath);',
  '  var req = $.VNRecognizeTextRequest.alloc.init;',
  '  req.recognitionLevel = typeof $.VNRequestTextRecognitionLevelAccurate !== "undefined" ? $.VNRequestTextRecognitionLevelAccurate : 0;',
  '  req.usesLanguageCorrection = true;',
  '  try {',
  "    req.recognitionLanguages = $(['zh-Hans', 'zh-Hant', 'en-US', 'ja-JP', 'ko-KR']);",
  '  } catch (e) {}',
  '  try {',
  '    req.automaticallyDetectsLanguage = true;',
  '  } catch (e) {}',
  '  var handler;',
  '  var ok = false;',
  '  try {',
  '    handler = $.VNImageRequestHandler.alloc.initWithURLOptions(fileUrl, $({}));',
  '    if (!handler || handler.isNil()) {',
  '      return JSON.stringify({ lines: [], error: "vision-handler-nil" });',
  '    }',
  '    var errRef = Ref();',
  '    ok = handler.performRequestsError($([req]), errRef);',
  '  } catch (e) {',
  '    return JSON.stringify({ lines: [], error: "vision-handler-error" });',
  '  }',
  '  if (!ok) {',
  '    return JSON.stringify({ lines: [], error: "vision-perform-failed" });',
  '  }',
  '  var results = req.results;',
  '  var lines = [];',
  '  if (results && !results.isNil()) {',
  '    var count = results.count;',
  '    for (var i = 0; i < count; i++) {',
  '      var obs = results.objectAtIndex(i);',
  '      var cands = obs.topCandidates(1);',
  '      if (cands && !cands.isNil() && cands.count > 0) {',
  '        var text = ObjC.unwrap(cands.objectAtIndex(0).string);',
  '        if (typeof text === "string") {',
  '          var trimmed = text.trim();',
  '          if (trimmed.length > 0) lines.push(trimmed);',
  '        }',
  '      }',
  '    }',
  '  }',
  '  return JSON.stringify({ lines: lines });',
  '}',
].join('\n');

export const MACOS_VISION_OCR_ARGS: readonly string[] = Object.freeze([
  '-l',
  'JavaScript',
  '-e',
  MACOS_VISION_OCR_JXA_SCRIPT,
]);

export interface MacosOcrExecOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly timeout: number;
  readonly maxBuffer: number;
  readonly signal?: AbortSignal;
}

export type MacosOcrExecFn = (
  file: string,
  args: readonly string[],
  options: MacosOcrExecOptions,
) => Promise<{ stdout: string; stderr: string }>;

export interface MacosVisionOcrOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  /** Test seam for platform gating (defaults to `process.platform`). */
  readonly platform?: NodeJS.Platform;
  /** Test seam for file existence check (defaults to `fs.existsSync`). */
  readonly fileExists?: (filePath: string) => boolean;
  /** Test seam for execFile-style execution. */
  readonly execFileFn?: MacosOcrExecFn;
  /** Test seam for child_process.spawn (used by default detached process-group runner). */
  readonly spawnFn?: typeof spawn;
  /** Test seam for process-group termination on timeout/abort. */
  readonly terminateTreeFn?: (pid: number) => Promise<unknown>;
}

export function isMacosOcrSupportedImagePath(filePath: string): boolean {
  if (typeof filePath !== 'string' || !filePath.trim()) return false;
  const ext = path.extname(filePath.trim()).toLowerCase();
  return SUPPORTED_EXT_SET.has(ext);
}

/**
 * Parses stdout from the macOS Apple Vision JXA runner (`{ "lines": [...] }`,
 * JSON string array, or plain multiline text fallback) and normalizes line breaks.
 */
export function parseMacosVisionOcrOutput(rawStdout: string): string | null {
  const cleaned = rawStdout.replace(/^\uFEFF/, '').trim();
  if (!cleaned) return null;

  try {
    const parsed: unknown = JSON.parse(cleaned);
    if (Array.isArray(parsed)) {
      const lines = parsed
        .filter((item): item is string => typeof item === 'string')
        .map((line) => line.replace(/\r\n?/g, '\n').trim())
        .filter((line) => line.length > 0);
      return lines.length > 0 ? lines.join('\n') : null;
    }
    if (parsed && typeof parsed === 'object') {
      const rec = parsed as { lines?: unknown; text?: unknown };
      if (Array.isArray(rec.lines)) {
        const lines = rec.lines
          .filter((item): item is string => typeof item === 'string')
          .map((line) => line.replace(/\r\n?/g, '\n').trim())
          .filter((line) => line.length > 0);
        return lines.length > 0 ? lines.join('\n') : null;
      }
      if (typeof rec.text === 'string') {
        const lines = rec.text
          .replace(/\r\n?/g, '\n')
          .split('\n')
          .map((line) => line.trim())
          .filter((line) => line.length > 0);
        return lines.length > 0 ? lines.join('\n') : null;
      }
      return null;
    }
  } catch {
    // Plain multiline fallback when a caller/test stub emits raw recognized lines.
  }

  const fallbackLines = cleaned
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return fallbackLines.length > 0 ? fallbackLines.join('\n') : null;
}

async function runOsascriptDetached(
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
  const child: ChildProcess = options.spawnFn(MACOS_OSASCRIPT_EXECUTABLE, [...args], {
    env: options.env,
    detached,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const untrack = activeChildGroups.track(child.pid, 'macos-vision-ocr');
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

  const onAbort = () => stopChild(new Error('macos-vision-ocr-aborted'));
  const timer = setTimeout(
    () => stopChild(new Error('macos-vision-ocr-timeout')),
    options.timeoutMs,
  );
  if (typeof (timer as { unref?: () => void }).unref === 'function') {
    (timer as { unref: () => void }).unref();
  }
  options.signal?.addEventListener('abort', onAbort, { once: true });

  child.stdout?.on('data', (chunk: Buffer | string) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    stdoutBytes += buf.byteLength;
    if (stdoutBytes > MACOS_OCR_MAX_BUFFER_BYTES) {
      stopChild(new Error('macos-vision-ocr-output-limit'));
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
        `macos-vision-ocr-exit-${exitCode ?? 'null'}: ${stderr.trim().slice(0, 240)}`,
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
 * Extracts text from a local image file on macOS via Apple Vision (`VNRecognizeTextRequest`)
 * hosted in `/usr/bin/osascript -l JavaScript`.
 * Returns `null` on non-darwin platforms, unsupported extensions, missing files, timeout,
 * abort, or when no text is recognized.
 */
export async function runMacosVisionOcr(
  imagePath: string,
  options: MacosVisionOcrOptions = {},
): Promise<string | null> {
  const platform = options.platform ?? process.platform;
  if (platform !== 'darwin') return null;
  if (options.signal?.aborted) return null;
  if (!isMacosOcrSupportedImagePath(imagePath)) return null;

  const trimmedPath = imagePath.trim();
  const resolvedPath = trimmedPath.startsWith('/')
    ? path.posix.resolve(trimmedPath)
    : path.resolve(trimmedPath);
  const exists = options.fileExists ?? existsSync;
  if (!exists(resolvedPath)) return null;

  const timeoutMs = Math.max(100, Math.min(options.timeoutMs ?? MACOS_OCR_TIMEOUT_MS, 60_000));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CLOSURE_OCR_IMAGE_PATH: resolvedPath,
  };

  try {
    const { stdout } = options.execFileFn
      ? await options.execFileFn(MACOS_OSASCRIPT_EXECUTABLE, MACOS_VISION_OCR_ARGS, {
          env,
          timeout: timeoutMs,
          maxBuffer: MACOS_OCR_MAX_BUFFER_BYTES,
          signal: options.signal,
        })
      : await runOsascriptDetached(MACOS_VISION_OCR_ARGS, {
          env,
          timeoutMs,
          signal: options.signal,
          platform,
          spawnFn: options.spawnFn ?? spawn,
          terminateTreeFn: options.terminateTreeFn,
        });
    return parseMacosVisionOcrOutput(stdout);
  } catch {
    return null;
  }
}

/**
 * Convenience wrapper for in-memory image bytes on macOS: writes a temporary file
 * in `os.tmpdir()`, invokes `runMacosVisionOcr`, and unconditionally removes it in `finally`.
 */
export async function runMacosVisionOcrBuffer(
  bytes: Buffer | Uint8Array,
  extension: MacosOcrImageExtension = '.png',
  options: MacosVisionOcrOptions = {},
): Promise<string | null> {
  const platform = options.platform ?? process.platform;
  if (platform !== 'darwin') return null;
  if (options.signal?.aborted) return null;
  if (!bytes || bytes.byteLength === 0) return null;

  const ext = SUPPORTED_EXT_SET.has(extension) ? extension : '.png';
  const tempPath = path.join(
    os.tmpdir(),
    `closure-macos-ocr-${Date.now()}-${randomBytes(6).toString('hex')}${ext}`,
  );
  try {
    writeFileSync(tempPath, bytes);
    return await runMacosVisionOcr(tempPath, options);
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
