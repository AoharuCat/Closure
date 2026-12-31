import { readNamespaceEnvironment } from '@closure/shared-contracts/contracts/namespace-env';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import pino from 'pino';
import { fileURLToPath } from 'node:url';
import { createPinoLogSanitizer } from '@closure/shared-contracts/logging/sanitize';
import { LOCAL_LOG_EVENT_NAMES } from '@closure/shared-contracts/logging/eventNames';
import { recordRecentSafeLog } from '@closure/shared-contracts/logging/recentRecords';
import { resolveClosureLogsDir } from './bootstrap/closureUserDirs';
import { createDesktopLogSink, type DesktopLogSinkStatus } from './logging/desktopLogSink';
import { registerSecretRevealObserver } from './security/secretRevealBus';

const MAX_RUNTIME_KNOWN_SECRETS = 256;
const MIN_RUNTIME_SECRET_LENGTH = 6;
const MAX_RUNTIME_SECRET_LENGTH = 512;
const JSON_SECRET_LEAF_KEY_RE =
  /(?:api.?key|access.?key|secret|token|password|passwd|credential|private.?key|^key$)/i;
const runtimeKnownSecrets: string[] = [];
const runtimeKnownSecretSet = new Set<string>();

function trackRuntimeSecretValue(candidate: string): void {
  const trimmed = candidate.trim();
  if (
    trimmed.length < MIN_RUNTIME_SECRET_LENGTH ||
    trimmed.length > MAX_RUNTIME_SECRET_LENGTH ||
    /[\r\n]/.test(trimmed)
  ) {
    return;
  }
  if (runtimeKnownSecretSet.has(trimmed)) return;
  if (runtimeKnownSecrets.length >= MAX_RUNTIME_KNOWN_SECRETS) {
    const evicted = runtimeKnownSecrets.shift();
    if (evicted !== undefined) runtimeKnownSecretSet.delete(evicted);
  }
  runtimeKnownSecretSet.add(trimmed);
  runtimeKnownSecrets.push(trimmed);
}

function extractJsonLeafSecrets(value: unknown, depth = 0): void {
  if (depth > 4 || !value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) extractJsonLeafSecrets(item, depth + 1);
    return;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === 'string' && JSON_SECRET_LEAF_KEY_RE.test(k)) {
      trackRuntimeSecretValue(v);
    } else if (v && typeof v === 'object') {
      extractJsonLeafSecrets(v, depth + 1);
    }
  }
}

function observeRevealedSecretForLogRedaction(secret: string): void {
  const trimmed = secret.trim();
  if (!trimmed) return;
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      extractJsonLeafSecrets(JSON.parse(trimmed) as unknown);
      return;
    } catch {
      // Fall through to raw string tracking when not valid JSON.
    }
  }
  trackRuntimeSecretValue(trimmed);
}

registerSecretRevealObserver(observeRevealedSecretForLogRedaction);

let _logger: pino.Logger | null = null;
let _logsDir: string | null = null;
let fileSink: ReturnType<typeof createDesktopLogSink> | undefined;
let errorsInstalled = false;
type DesktopLogErrorListener = (error: NonNullable<DesktopLogSinkStatus['lastError']>) => void;
const desktopLogErrorListeners = new Set<DesktopLogErrorListener>();
function notifyDesktopLogError(error: NonNullable<DesktopLogSinkStatus['lastError']>): void {
  for (const listener of desktopLogErrorListeners) {
    try {
      listener(error);
    } catch {
      // Keep logger error fanout isolated.
    }
  }
}
// electron-vite bundles main (including agent) into dist/main/*.cjs. In source
// ESM/tests use this module's own URL; neither cwd nor the Node/Electron install is code.
const logCodeDirectory =
  typeof __dirname === 'string'
    ? __dirname
    : typeof import.meta.url === 'string' && import.meta.url.startsWith('file:')
      ? path.dirname(fileURLToPath(import.meta.url))
      : undefined;

function resolveLogCodeRoots(codeDir: string | undefined): string[] {
  if (!codeDir) return [];
  const normalized = codeDir.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized.endsWith('/packages/shell-core/src')) {
    return [codeDir];
  }
  const repoRoot = path.resolve(codeDir, '..', '..', '..');
  const roots: string[] = [];
  const shellMainDir = path.join(repoRoot, 'apps', 'desktop', 'client', 'shell', 'main');
  if (existsSync(shellMainDir)) roots.push(shellMainDir);
  roots.push(codeDir);
  const packagesDir = path.join(repoRoot, 'packages');
  try {
    for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const pkgSrc = path.join(packagesDir, entry.name, 'src');
      if (pkgSrc !== codeDir && existsSync(pkgSrc)) {
        roots.push(pkgSrc);
      }
    }
  } catch {
    // Keep already-resolved roots when sibling packages directory is unavailable.
  }
  return roots;
}

const logCodeRoots = resolveLogCodeRoots(logCodeDirectory);

function getLogsDir(): string {
  if (_logsDir) return _logsDir;
  // dogfood #104-a：ORISON_LOG_DIR 重定向口（mirror main/index.ts ORISON_CDP_PORT 的 env 覆盖
  // 惯例）——测试/诊断时把日志目录引离真实 ~/.orison/logs；空串视同未设。
  const override = readNamespaceEnvironment('LOG_DIR');
  const dir = override ? path.resolve(override) : resolveClosureLogsDir();
  _logsDir = dir;
  return dir;
}

function buildLogger(): pino.Logger {
  const isDev = !!process.env.ELECTRON_RENDERER_URL;
  const sanitizer = createPinoLogSanitizer({
    appRoots: logCodeRoots,
    eventNames: LOCAL_LOG_EVENT_NAMES,
    knownSecrets: runtimeKnownSecrets,
  });
  const sanitizeWrite = sanitizer.hooks.streamWrite;
  sanitizer.hooks.streamWrite = (line) => {
    const safe = sanitizeWrite(line);
    recordRecentSafeLog(JSON.parse(safe) as unknown, 'main', logCodeDirectory ? 'main' : null);
    return safe;
  };
  // dogfood #104-a 测试隔离：logger 是唯一不认 electron mock 的全局单例——db 走 app.getPath
  // 可被测试 mock 引去 temp，getLogsDir 直读 os.homedir 引不走，任何 import 了 shell main
  // 模块图的测试首调 getLogger() 就在真实 ~/.orison/logs 开句柄写行。vitest 进程（VITEST
  // env 是 vitest 对测试进程的内置标记，全包通用）禁 file transport，stderr-only。设了
  // ORISON_LOG_DIR 则优先级更高（重定向到该目录——测试里想看日志时用）。e2e harness
  // 启动的是真 app（非 vitest 进程），行为不变。不引入 electron 依赖（logger 保持纯 node
  // 依赖面，preload/早期可用）。
  if (process.env.VITEST && !readNamespaceEnvironment('LOG_DIR')) {
    return pino(
      { level: isDev ? 'debug' : 'info', base: null, ...sanitizer },
      pino.multistream([{ level: 'info', stream: process.stderr }]),
    );
  }
  fileSink = createDesktopLogSink({ directory: getLogsDir(), onError: notifyDesktopLogError });
  const streams: pino.StreamEntry[] = [{ level: isDev ? 'debug' : 'info', stream: fileSink }];
  if (isDev) {
    streams.push({
      level: 'debug',
      stream: pino.transport({
        target: 'pino-pretty',
        options: { colorize: true, translateTime: 'SYS:HH:MM:ss.l' },
      }),
    });
  }
  return pino(
    { level: isDev ? 'debug' : 'info', base: null, ...sanitizer },
    pino.multistream(streams),
  );
}

export function getLogger(): pino.Logger {
  if (!_logger) _logger = buildLogger();
  return _logger;
}

export function getLogsDirPath(): string {
  return getLogsDir();
}

export function normalizeUnhandledRejectionError(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  const err = new Error('unhandledRejection');
  if (reason !== null && typeof reason === 'object') {
    const nameDesc = Object.getOwnPropertyDescriptor(reason, 'name');
    if (nameDesc && 'value' in nameDesc && typeof nameDesc.value === 'string') {
      err.name = nameDesc.value;
    }
    const codeDesc = Object.getOwnPropertyDescriptor(reason, 'code');
    if (codeDesc && 'value' in codeDesc && typeof codeDesc.value === 'string') {
      (err as NodeJS.ErrnoException).code = codeDesc.value;
    }
    const stackDesc = Object.getOwnPropertyDescriptor(reason, 'stack');
    if (stackDesc && 'value' in stackDesc && typeof stackDesc.value === 'string') {
      err.stack = stackDesc.value;
    }
    const causeDesc = Object.getOwnPropertyDescriptor(reason, 'cause');
    if (causeDesc && 'value' in causeDesc && causeDesc.value !== undefined) {
      (err as Error & { cause?: unknown }).cause = causeDesc.value;
    }
  }
  return err;
}

export function installGlobalErrorHandlers(): void {
  if (errorsInstalled) return;
  errorsInstalled = true;
  const logger = getLogger();
  process.on('uncaughtException', (err) => {
    logger.fatal({ err }, 'uncaughtException');
  });
  process.on('unhandledRejection', (reason) => {
    logger.fatal({ err: normalizeUnhandledRejectionError(reason) }, 'unhandledRejection');
  });
}

export function getDesktopLogStatus(): DesktopLogSinkStatus | undefined {
  return fileSink?.getStatus();
}
export function subscribeDesktopLogErrors(listener: DesktopLogErrorListener): () => void {
  desktopLogErrorListeners.add(listener);
  return () => {
    desktopLogErrorListeners.delete(listener);
  };
}
export async function flushDesktopLogs(): Promise<DesktopLogSinkStatus | undefined> {
  return fileSink?.flush();
}
export async function closeDesktopLogs(): Promise<DesktopLogSinkStatus | undefined> {
  return fileSink?.close();
}
export { readRecentSafeLogRecords } from '@closure/shared-contracts/logging/recentRecords';
