import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface LinuxShellEnvHydrationResult {
  hydrated: boolean;
  addedPathDirs: string[];
  hydratedProxyKeys: string[];
  timedOut: boolean;
}

export type LinuxShellProxyEnvKey =
  | 'HTTP_PROXY'
  | 'HTTPS_PROXY'
  | 'ALL_PROXY'
  | 'NO_PROXY'
  | 'http_proxy'
  | 'https_proxy'
  | 'all_proxy'
  | 'no_proxy';

export type LinuxShellProxyEnv = Partial<Record<LinuxShellProxyEnvKey, string>>;

const DEFAULT_HYDRATION_TIMEOUT_MS = 1_500;
const MIN_HYDRATION_TIMEOUT_MS = 100;
const MAX_HYDRATION_TIMEOUT_MS = 10_000;
const MAX_SHELL_OUTPUT_BYTES = 256 * 1024;
const MAX_ENV_VALUE_LENGTH = 8_192;
const MAX_VERSION_DIRS_SCAN = 128;

const LINUX_SHELL_PROXY_KEYS: readonly LinuxShellProxyEnvKey[] = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
];

const LINUX_SHELL_CA_KEYS = ['SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS'] as const;

const PROXY_KEY_SET = new Set<string>(LINUX_SHELL_PROXY_KEYS);
const CA_KEY_SET = new Set<string>(LINUX_SHELL_CA_KEYS);
const ALLOWED_EXTRACT_KEYS = new Set<string>([
  'PATH',
  ...LINUX_SHELL_PROXY_KEYS,
  ...LINUX_SHELL_CA_KEYS,
]);

const SAFE_SHELL_ALLOWLIST: readonly string[] = [
  '/bin/bash',
  '/usr/bin/bash',
  '/bin/zsh',
  '/usr/bin/zsh',
  '/bin/sh',
  '/usr/bin/sh',
  '/bin/dash',
  '/usr/bin/dash',
  '/usr/bin/fish',
  '/bin/fish',
  '/usr/local/bin/bash',
  '/usr/local/bin/zsh',
  '/usr/local/bin/fish',
  '/bin/ksh',
  '/usr/bin/ksh',
];

const FALLBACK_SHELLS: readonly string[] = ['/bin/bash', '/usr/bin/bash', '/bin/sh', '/usr/bin/sh'];
const SHELL_FUNC_VALUE_RE = /^\s*\(\s*\)\s*\{/;
const VALID_PROXY_PROTOCOLS = new Set([
  'http:',
  'https:',
  'socks5:',
  'socks5h:',
  'socks4:',
  'socks4a:',
]);

export interface LinuxShellEnvDeps {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly homedir?: () => string;
  readonly readEtcShells?: () => string | undefined;
  readonly isExecutableFile?: (filePath: string) => boolean;
  readonly isExistingDir?: (dirPath: string) => boolean;
  readonly spawnFn?: typeof spawn;
  readonly killProcess?: (pid: number, signal: NodeJS.Signals) => void;
}

let depsOverrideForTest: LinuxShellEnvDeps | null = null;
let hydrationPromise: Promise<LinuxShellEnvHydrationResult> | undefined;
let cachedShellProxyEnv: LinuxShellProxyEnv = {};

export function _setLinuxShellEnvDepsForTest(override: LinuxShellEnvDeps | null): void {
  depsOverrideForTest = override;
  hydrationPromise = undefined;
  cachedShellProxyEnv = {};
}

export function resetLinuxShellEnvCacheForTest(): void {
  hydrationPromise = undefined;
  cachedShellProxyEnv = {};
}

function defaultIsExistingDir(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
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

function defaultReadEtcShells(): string | undefined {
  try {
    if (!existsSync('/etc/shells')) return undefined;
    return readFileSync('/etc/shells', 'utf8');
  } catch {
    return undefined;
  }
}

function joinPathForHome(base: string, ...segments: string[]): string {
  return base.startsWith('/') ? path.posix.join(base, ...segments) : path.join(base, ...segments);
}

function parseSemverTuple(name: string): readonly [number, number, number] {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(name);
  if (!match) return [-1, -1, -1];
  return [
    Number.parseInt(match[1] ?? '-1', 10),
    Number.parseInt(match[2] ?? '0', 10),
    Number.parseInt(match[3] ?? '0', 10),
  ];
}

function compareSemverDesc(a: string, b: string): number {
  const ta = parseSemverTuple(a);
  const tb = parseSemverTuple(b);
  for (let i = 0; i < 3; i++) {
    if (ta[i] !== tb[i]) return tb[i]! - ta[i]!;
  }
  return b.localeCompare(a);
}

function scanVersionedNodeBins(
  versionsRoot: string,
  tailSegments: readonly string[],
  isExistingDir: (dirPath: string) => boolean,
): string[] {
  try {
    if (!isExistingDir(versionsRoot)) return [];
    const entries = readdirSync(versionsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => entry.name)
      .slice(0, MAX_VERSION_DIRS_SCAN)
      .sort(compareSemverDesc);
    const out: string[] = [];
    for (const name of entries) {
      const binDir = joinPathForHome(versionsRoot, name, ...tailSegments);
      if (isExistingDir(binDir)) out.push(binDir);
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Common Linux user & package-manager bin directories (including shallow semver-descending
 * scans of `~/.nvm/versions/node/*\/bin` and `~/.fnm/node-versions/*\/installation/bin`).
 */
export function getLinuxStaticUserBinDirs(home?: string): string[] {
  const effectiveHome = home ?? (depsOverrideForTest?.homedir ?? os.homedir)();
  const isExistingDir = depsOverrideForTest?.isExistingDir ?? defaultIsExistingDir;
  const candidates: string[] = [];

  if (effectiveHome) {
    candidates.push(
      joinPathForHome(effectiveHome, '.local', 'bin'),
      joinPathForHome(effectiveHome, '.npm-global', 'bin'),
      joinPathForHome(effectiveHome, '.volta', 'bin'),
      joinPathForHome(effectiveHome, '.asdf', 'shims'),
      joinPathForHome(effectiveHome, '.mise', 'shims'),
      joinPathForHome(effectiveHome, '.cargo', 'bin'),
      joinPathForHome(effectiveHome, '.bun', 'bin'),
      joinPathForHome(effectiveHome, '.local', 'share', 'pnpm'),
      ...scanVersionedNodeBins(
        joinPathForHome(effectiveHome, '.nvm', 'versions', 'node'),
        ['bin'],
        isExistingDir,
      ),
      ...scanVersionedNodeBins(
        joinPathForHome(effectiveHome, '.fnm', 'node-versions'),
        ['installation', 'bin'],
        isExistingDir,
      ),
      ...scanVersionedNodeBins(
        joinPathForHome(effectiveHome, '.local', 'share', 'fnm', 'node-versions'),
        ['installation', 'bin'],
        isExistingDir,
      ),
    );
  }

  candidates.push(
    '/home/linuxbrew/.linuxbrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/snap/bin',
  );

  return [...new Set(candidates)];
}

function splitPathList(rawPath: string | undefined, delimiter: string): string[] {
  if (!rawPath) return [];
  return rawPath
    .split(delimiter)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0 && !/[\0\r\n]/.test(segment));
}

/**
 * Merges `currentPath` (preserving its exact leading order) with existing Linux user/system
 * bin directories (deduplicated).
 */
export function mergeLinuxPathWithUserBins(currentPath?: string, home?: string): string {
  const isExistingDir = depsOverrideForTest?.isExistingDir ?? defaultIsExistingDir;
  const platform = depsOverrideForTest?.platform ?? process.platform;
  const delimiter = platform === 'win32' ? path.delimiter : ':';
  const merged: string[] = [];
  const seen = new Set<string>();

  for (const dir of splitPathList(currentPath, delimiter)) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    merged.push(dir);
  }
  for (const dir of getLinuxStaticUserBinDirs(home)) {
    if (seen.has(dir)) continue;
    if (!isExistingDir(dir)) continue;
    seen.add(dir);
    merged.push(dir);
  }
  return merged.join(delimiter);
}

export function resolveSafeLinuxLoginShell(
  shellCandidate: string | undefined,
  deps?: Pick<LinuxShellEnvDeps, 'readEtcShells' | 'isExecutableFile'>,
): string | undefined {
  const readEtcShells =
    deps?.readEtcShells ?? depsOverrideForTest?.readEtcShells ?? defaultReadEtcShells;
  const isExecutableFile =
    deps?.isExecutableFile ?? depsOverrideForTest?.isExecutableFile ?? defaultIsExecutableFile;

  const allowed = new Set<string>(SAFE_SHELL_ALLOWLIST);
  const etcShells = readEtcShells();
  if (etcShells) {
    for (const rawLine of etcShells.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || !line.startsWith('/') || /[\s\0]/.test(line)) continue;
      allowed.add(line);
    }
  }

  const trimmed = shellCandidate?.trim();
  if (
    trimmed &&
    trimmed.startsWith('/') &&
    !/[\s\0\r\n]/.test(trimmed) &&
    allowed.has(trimmed) &&
    isExecutableFile(trimmed)
  ) {
    return trimmed;
  }

  for (const fallback of FALLBACK_SHELLS) {
    if (isExecutableFile(fallback)) return fallback;
  }
  return undefined;
}

function isSafeProxyValue(key: string, value: string): boolean {
  if (key === 'NO_PROXY' || key === 'no_proxy') {
    return value.length <= 2_048 && /^[A-Za-z0-9.,_:*[\]/\s-]+$/.test(value);
  }
  if (value.length > 512 || !/^[!-~]+$/.test(value)) return false;
  try {
    const parsed = new URL(value);
    if (!VALID_PROXY_PROTOCOLS.has(parsed.protocol)) return false;
    return parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

function isSafeCaPath(value: string): boolean {
  return (
    value.startsWith('/') &&
    !value.startsWith('//') &&
    value.length <= 4_096 &&
    !/[\0\r\n]/.test(value)
  );
}

/**
 * Extracts allowlisted PATH / proxy / CA variables strictly between the random start & end
 * sentinels. Handles NUL-delimited (`env -0`) and line-delimited output, rejecting shell
 * function definitions (`() {`) and malformed values.
 */
export function parseLinuxShellEnvOutput(
  output: string,
  startSentinel: string,
  endSentinel: string,
): Record<string, string> {
  const startIdx = output.indexOf(startSentinel);
  if (startIdx < 0) return {};
  const bodyStart = startIdx + startSentinel.length;
  const endIdx = output.indexOf(endSentinel, bodyStart);
  if (endIdx < 0) return {};

  const body = output
    .slice(bodyStart, endIdx)
    .replace(/^[\r\n]+/, '')
    .replace(/[\r\n]+$/, '');
  const rawEntries = body.includes('\0') ? body.split('\0') : body.split(/\r?\n/);
  const extracted: Record<string, string> = {};

  for (const rawEntry of rawEntries) {
    const entry = rawEntry.replace(/^[\r\n]+/, '').replace(/[\r\n]+$/, '');
    const eq = entry.indexOf('=');
    if (eq <= 0) continue;
    const key = entry.slice(0, eq);
    if (!ALLOWED_EXTRACT_KEYS.has(key)) continue;
    const value = entry.slice(eq + 1);
    if (!value || value.length > MAX_ENV_VALUE_LENGTH) continue;
    if (/[\0\r\n]/.test(value) || SHELL_FUNC_VALUE_RE.test(value)) continue;
    if (PROXY_KEY_SET.has(key) && !isSafeProxyValue(key, value)) continue;
    if (CA_KEY_SET.has(key) && !isSafeCaPath(value)) continue;
    extracted[key] = value;
  }

  return extracted;
}

function killShellProcessGroup(
  child: ChildProcess,
  killProcess: (pid: number, signal: NodeJS.Signals) => void,
): void {
  const pid = child.pid;
  if (typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0) {
    try {
      killProcess(-pid, 'SIGKILL');
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ESRCH') return;
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // Best-effort cleanup if child already exited.
  }
}

async function probeLoginShellEnv(
  shell: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  spawnFn: typeof spawn,
  killProcess: (pid: number, signal: NodeJS.Signals) => void,
): Promise<{ extracted: Record<string, string>; succeeded: boolean; timedOut: boolean }> {
  const startSentinel = `__CLOSURE_ENV_START_${randomUUID()}__`;
  const endSentinel = `__CLOSURE_ENV_END_${randomUUID()}__`;
  // Compatible with POSIX sh/dash/bash/zsh/ksh and fish (`env -0` is external /usr/bin/env).
  const script = `printf '%s\\n' '${startSentinel}'; env -0; printf '\\n%s\\n' '${endSentinel}'`;

  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let outputBytes = 0;
    const chunks: Buffer[] = [];
    const timerRef: { current?: ReturnType<typeof setTimeout> } = {};

    const finish = (succeeded: boolean) => {
      if (settled) return;
      settled = true;
      if (timerRef.current) clearTimeout(timerRef.current);
      const rawText = Buffer.concat(chunks).toString('utf8');
      const extracted = succeeded
        ? parseLinuxShellEnvOutput(rawText, startSentinel, endSentinel)
        : {};
      resolve({ extracted, succeeded, timedOut });
    };

    let child: ChildProcess;
    try {
      child = spawnFn(shell, ['-lc', script], {
        cwd,
        env: { ...env, TERM: env.TERM ?? 'dumb' },
        stdio: ['ignore', 'pipe', 'ignore'],
        detached: true,
      });
    } catch {
      finish(false);
      return;
    }

    timerRef.current = setTimeout(() => {
      timedOut = true;
      killShellProcessGroup(child, killProcess);
      finish(false);
    }, timeoutMs);
    timerRef.current.unref?.();

    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      if (outputBytes + buf.length > MAX_SHELL_OUTPUT_BYTES) {
        const remaining = MAX_SHELL_OUTPUT_BYTES - outputBytes;
        if (remaining > 0) chunks.push(buf.subarray(0, remaining));
        killShellProcessGroup(child, killProcess);
        finish(false);
        return;
      }
      outputBytes += buf.length;
      chunks.push(buf);
    });

    child.once('error', () => finish(false));
    child.once('close', (code) => finish(!timedOut && code === 0));
  });
}

async function runLinuxShellEnvHydration(opts?: {
  timeoutMs?: number;
}): Promise<LinuxShellEnvHydrationResult> {
  const platform = depsOverrideForTest?.platform ?? process.platform;
  const env = depsOverrideForTest?.env ?? process.env;
  if (platform !== 'linux' || env.CLOSURE_SKIP_SHELL_PATH === '1') {
    return { hydrated: false, addedPathDirs: [], hydratedProxyKeys: [], timedOut: false };
  }

  const home = (depsOverrideForTest?.homedir ?? os.homedir)();
  const isExistingDir = depsOverrideForTest?.isExistingDir ?? defaultIsExistingDir;
  const spawnFn = depsOverrideForTest?.spawnFn ?? spawn;
  const killProcess = depsOverrideForTest?.killProcess ?? ((pid, sig) => process.kill(pid, sig));

  const rawTimeout = opts?.timeoutMs ?? DEFAULT_HYDRATION_TIMEOUT_MS;
  const timeoutMs = Number.isFinite(rawTimeout)
    ? Math.max(MIN_HYDRATION_TIMEOUT_MS, Math.min(MAX_HYDRATION_TIMEOUT_MS, Math.trunc(rawTimeout)))
    : DEFAULT_HYDRATION_TIMEOUT_MS;

  const originalPathDirs = splitPathList(env.PATH, ':');
  const originalPathSet = new Set(originalPathDirs);

  let extracted: Record<string, string> = {};
  let shellSucceeded = false;
  let timedOut = false;

  const shell = resolveSafeLinuxLoginShell(env.SHELL);
  if (shell) {
    const cwd = isExistingDir(home) ? home : '/';
    const probe = await probeLoginShellEnv(shell, cwd, env, timeoutMs, spawnFn, killProcess);
    extracted = probe.extracted;
    shellSucceeded = probe.succeeded;
    timedOut = probe.timedOut;
  }

  const combinedInputDirs = [...originalPathDirs, ...splitPathList(extracted.PATH, ':')];
  const mergedPath = mergeLinuxPathWithUserBins(combinedInputDirs.join(':'), home);
  const mergedDirs = splitPathList(mergedPath, ':');
  const addedPathDirs = mergedDirs.filter((dir) => !originalPathSet.has(dir));
  if (mergedPath && (addedPathDirs.length > 0 || !env.PATH)) {
    env.PATH = mergedPath;
  }

  const hydratedProxyKeys: string[] = [];
  const nextProxyCache: LinuxShellProxyEnv = {};
  for (const key of LINUX_SHELL_PROXY_KEYS) {
    const value = extracted[key];
    if (!value) continue;
    nextProxyCache[key] = value;
    if (!env[key]) {
      env[key] = value;
      hydratedProxyKeys.push(key);
    }
  }
  cachedShellProxyEnv = nextProxyCache;

  for (const key of LINUX_SHELL_CA_KEYS) {
    const value = extracted[key];
    if (value && !env[key]) {
      env[key] = value;
    }
  }

  return {
    hydrated: shellSucceeded || addedPathDirs.length > 0 || hydratedProxyKeys.length > 0,
    addedPathDirs,
    hydratedProxyKeys,
    timedOut,
  };
}

/**
 * Hydrates Linux desktop GUI process `PATH`, proxy, and CA environment variables once per process
 * from the user's login shell (with 1500ms hard timeout & process-group kill) plus static user bin
 * fallbacks. Safe no-op on non-Linux platforms or when `CLOSURE_SKIP_SHELL_PATH=1`.
 */
export function ensureLinuxShellEnvHydrated(opts?: {
  timeoutMs?: number;
}): Promise<LinuxShellEnvHydrationResult> {
  const platform = depsOverrideForTest?.platform ?? process.platform;
  const env = depsOverrideForTest?.env ?? process.env;
  if (platform !== 'linux' || env.CLOSURE_SKIP_SHELL_PATH === '1') {
    return Promise.resolve({
      hydrated: false,
      addedPathDirs: [],
      hydratedProxyKeys: [],
      timedOut: false,
    });
  }
  hydrationPromise ??= runLinuxShellEnvHydration(opts);
  return hydrationPromise;
}

/** Returns a shallow copy of proxy environment variables captured during Linux login shell hydration. */
export function getCachedLinuxShellProxyEnv(): Partial<
  Record<
    | 'HTTP_PROXY'
    | 'HTTPS_PROXY'
    | 'ALL_PROXY'
    | 'NO_PROXY'
    | 'http_proxy'
    | 'https_proxy'
    | 'all_proxy'
    | 'no_proxy',
    string
  >
> {
  return { ...cachedShellProxyEnv };
}
