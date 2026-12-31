/**
 * Linux login-shell PATH/proxy/CA hydration (`env -0` with random start/end sentinels) — ZERO Electron imports.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { access, lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ShellEnvHydrationResult } from '../types';

const DEFAULT_HYDRATION_TIMEOUT_MS = 1_500;
const MIN_HYDRATION_TIMEOUT_MS = 100;
const MAX_HYDRATION_TIMEOUT_MS = 10_000;
const MAX_SHELL_OUTPUT_BYTES = 256 * 1024;
const MAX_ENV_VALUE_LENGTH = 8_192;
const MAX_TEXT_READ_BYTES = 64 * 1024;

const SHELL_FUNC_VALUE_RE = /^\s*\(\s*\)\s*\{/;
const ALLOWED_PROXY_KEYS = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
] as const;
const ALLOWED_CA_KEYS = ['SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS'] as const;
const PROXY_KEY_SET = new Set<string>(ALLOWED_PROXY_KEYS);
const CA_KEY_SET = new Set<string>(ALLOWED_CA_KEYS);
const ALLOWED_EXTRACT_KEYS = new Set<string>(['PATH', ...ALLOWED_PROXY_KEYS, ...ALLOWED_CA_KEYS]);
const VALID_PROXY_PROTOCOLS = new Set([
  'http:',
  'https:',
  'socks5:',
  'socks5h:',
  'socks4:',
  'socks4a:',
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

export interface LinuxShellEnvDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly spawnFn?: typeof spawn;
  readonly killProcess?: (pid: number, signal: NodeJS.Signals) => void;
  readonly readFileTextFn?: (filePath: string) => Promise<string | undefined>;
  readonly isExecutableFileFn?: (filePath: string) => Promise<boolean>;
  readonly isExistingDirFn?: (dirPath: string) => Promise<boolean>;
}

let cachedShellProxyEnv: Record<string, string> = {};
let cachedHydratedLinuxPath: string | undefined;

export function resetLinuxShellEnvCacheForTest(): void {
  cachedShellProxyEnv = {};
  cachedHydratedLinuxPath = undefined;
}

export function getCachedLinuxShellProxyEnv(): Readonly<Record<string, string>> {
  return { ...cachedShellProxyEnv };
}

export async function defaultLinuxReadBoundedText(filePath: string): Promise<string | undefined> {
  try {
    const info = await lstat(filePath);
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      info.size === 0 ||
      info.size > MAX_TEXT_READ_BYTES
    ) {
      return undefined;
    }
    return await readFile(filePath, 'utf8');
  } catch {
    return undefined;
  }
}

async function defaultIsExistingDir(dirPath: string): Promise<boolean> {
  try {
    return (await stat(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

async function defaultIsExecutableFile(filePath: string): Promise<boolean> {
  try {
    const resolved = await realpath(filePath);
    if (!(await stat(resolved)).isFile()) return false;
    await access(resolved, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function splitLinuxColonPath(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(':')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !/[\0\r\n]/.test(s));
}

export function mergeLinuxPathWithUserBins(
  currentPath?: string,
  home: string = os.homedir(),
): string {
  return [
    ...new Set([...splitLinuxColonPath(currentPath), ...getLinuxStaticUserBinDirs(home)]),
  ].join(':');
}

export function getLinuxStaticUserBinDirs(home: string = os.homedir()): string[] {
  const normHome = home.replace(/\\/g, '/').replace(/\/+$/, '');
  const candidates: string[] = [];
  if (normHome) {
    candidates.push(
      path.posix.join(normHome, '.local', 'bin'),
      path.posix.join(normHome, '.npm-global', 'bin'),
      path.posix.join(normHome, '.volta', 'bin'),
      path.posix.join(normHome, '.asdf', 'shims'),
      path.posix.join(normHome, '.mise', 'shims'),
      path.posix.join(normHome, '.cargo', 'bin'),
      path.posix.join(normHome, '.bun', 'bin'),
      path.posix.join(normHome, '.local', 'share', 'pnpm'),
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

async function scanVersionedNodeBins(
  versionsRoot: string,
  tail: readonly string[],
  isDirFn: (d: string) => Promise<boolean>,
): Promise<string[]> {
  try {
    if (!(await isDirFn(versionsRoot))) return [];
    const entries = (await readdir(versionsRoot, { withFileTypes: true }))
      .filter((e) => e.isDirectory() || e.isSymbolicLink())
      .map((e) => e.name)
      .slice(0, 128)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    const out: string[] = [];
    for (const name of entries) {
      const binDir = path.posix.join(versionsRoot, name, ...tail);
      if (await isDirFn(binDir)) out.push(binDir);
    }
    return out;
  } catch {
    return [];
  }
}

function isSafeProxyValue(key: string, value: string): boolean {
  if (key === 'NO_PROXY' || key === 'no_proxy') {
    return value.length <= 2_048 && /^[A-Za-z0-9.,_:*[\]/\s-]+$/.test(value);
  }
  if (value.length > 512 || !/^[!-~]+$/.test(value)) return false;
  try {
    const parsed = new URL(value);
    return VALID_PROXY_PROTOCOLS.has(parsed.protocol) && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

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
    if (
      CA_KEY_SET.has(key) &&
      (!value.startsWith('/') || value.startsWith('//') || value.length > 4_096)
    ) {
      continue;
    }
    extracted[key] = value;
  }
  return extracted;
}

async function resolveSafeLinuxShell(
  candidate: string | undefined,
  deps: LinuxShellEnvDeps,
): Promise<string | undefined> {
  const isExec = deps.isExecutableFileFn ?? defaultIsExecutableFile;
  const readFn = deps.readFileTextFn ?? defaultLinuxReadBoundedText;
  const allowed = new Set<string>(SAFE_SHELL_ALLOWLIST);
  const etcShells = await readFn('/etc/shells').catch(() => undefined);
  if (etcShells) {
    for (const raw of etcShells.split(/\r?\n/)) {
      const line = raw.trim();
      if (line && !line.startsWith('#') && line.startsWith('/') && !/[\s\0]/.test(line)) {
        allowed.add(line);
      }
    }
  }
  const trimmed = candidate?.trim();
  if (trimmed && trimmed.startsWith('/') && !/[\s\0\r\n]/.test(trimmed) && allowed.has(trimmed)) {
    if (await isExec(trimmed)) return trimmed;
  }
  for (const fallback of FALLBACK_SHELLS) {
    if (await isExec(fallback)) return fallback;
  }
  return undefined;
}

async function probeLinuxLoginShellEnv(
  shell: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  spawnFn: typeof spawn,
  killProcess: (pid: number, signal: NodeJS.Signals) => void,
): Promise<{ extracted: Record<string, string>; succeeded: boolean; timedOut: boolean }> {
  const startSentinel = `__CLOSURE_ENV_START_${randomUUID()}__`;
  const endSentinel = `__CLOSURE_ENV_END_${randomUUID()}__`;
  const script = `printf '%s\\n' '${startSentinel}'; env -0; printf '\\n%s\\n' '${endSentinel}'`;

  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let outputBytes = 0;
    const chunks: Buffer[] = [];
    const timerRef: { current?: ReturnType<typeof setTimeout> } = {};

    const killGroup = (child: ChildProcess) => {
      if (typeof child.pid === 'number' && child.pid > 0) {
        try {
          killProcess(-child.pid, 'SIGKILL');
          return;
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === 'ESRCH') return;
        }
      }
      try {
        child.kill('SIGKILL');
      } catch {
        // Best-effort cleanup.
      }
    };

    const finish = (succeeded: boolean) => {
      if (settled) return;
      settled = true;
      if (timerRef.current) clearTimeout(timerRef.current);
      const rawText = Buffer.concat(chunks).toString('utf8');
      resolve({
        extracted: succeeded ? parseLinuxShellEnvOutput(rawText, startSentinel, endSentinel) : {},
        succeeded,
        timedOut,
      });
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

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child);
      finish(false);
    }, timeoutMs);
    timerRef.current = timer;
    (timer as { unref?: () => void }).unref?.();

    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      if (outputBytes + buf.length > MAX_SHELL_OUTPUT_BYTES) {
        killGroup(child);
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

export async function hydrateLinuxProcessPath(
  opts: { timeoutMs?: number } = {},
  deps: LinuxShellEnvDeps = {},
): Promise<ShellEnvHydrationResult> {
  const env = deps.env ?? process.env;
  if (env.CLOSURE_SKIP_SHELL_PATH === '1') {
    return {
      hydrated: false,
      path: env.PATH ?? '',
      addedPathDirs: [],
      hydratedProxyKeys: [],
      timedOut: false,
    };
  }
  const home = (deps.homeDir ?? env.HOME ?? os.homedir()).replace(/\\/g, '/');
  const isDirFn = deps.isExistingDirFn ?? defaultIsExistingDir;
  const spawnFn = deps.spawnFn ?? spawn;
  const killProcess = deps.killProcess ?? ((pid, sig) => process.kill(pid, sig));
  const rawTimeout = opts.timeoutMs ?? DEFAULT_HYDRATION_TIMEOUT_MS;
  const timeoutMs = Number.isFinite(rawTimeout)
    ? Math.max(MIN_HYDRATION_TIMEOUT_MS, Math.min(MAX_HYDRATION_TIMEOUT_MS, Math.trunc(rawTimeout)))
    : DEFAULT_HYDRATION_TIMEOUT_MS;

  const originalDirs = splitLinuxColonPath(env.PATH);
  const originalSet = new Set(originalDirs);

  let extracted: Record<string, string> = {};
  let shellSucceeded = false;
  let timedOut = false;

  const shell = await resolveSafeLinuxShell(env.SHELL, deps);
  if (shell) {
    const cwd = (await isDirFn(home)) ? home : '/';
    const probe = await probeLinuxLoginShellEnv(shell, cwd, env, timeoutMs, spawnFn, killProcess);
    extracted = probe.extracted;
    shellSucceeded = probe.succeeded;
    timedOut = probe.timedOut;
  }

  const versionedBins = [
    ...(await scanVersionedNodeBins(
      path.posix.join(home, '.nvm', 'versions', 'node'),
      ['bin'],
      isDirFn,
    )),
    ...(await scanVersionedNodeBins(
      path.posix.join(home, '.fnm', 'node-versions'),
      ['installation', 'bin'],
      isDirFn,
    )),
  ];
  const staticDirs = [...getLinuxStaticUserBinDirs(home), ...versionedBins];

  const merged: string[] = [];
  const seen = new Set<string>();
  for (const dir of [...originalDirs, ...splitLinuxColonPath(extracted.PATH)]) {
    if (!seen.has(dir)) {
      seen.add(dir);
      merged.push(dir);
    }
  }
  for (const dir of staticDirs) {
    if (!seen.has(dir) && (await isDirFn(dir))) {
      seen.add(dir);
      merged.push(dir);
    }
  }

  const mergedPath = merged.join(':');
  const addedPathDirs = merged.filter((d) => !originalSet.has(d));
  if (mergedPath && (addedPathDirs.length > 0 || !env.PATH)) env.PATH = mergedPath;
  if (!deps.env && !deps.spawnFn && mergedPath) cachedHydratedLinuxPath = mergedPath;

  const hydratedProxyKeys: string[] = [];
  const nextProxy: Record<string, string> = {};
  for (const key of ALLOWED_PROXY_KEYS) {
    const val = extracted[key];
    if (!val) continue;
    nextProxy[key] = val;
    if (!env[key]) {
      env[key] = val;
      hydratedProxyKeys.push(key);
    }
  }
  if (!deps.env && !deps.spawnFn) cachedShellProxyEnv = nextProxy;
  for (const key of ALLOWED_CA_KEYS) {
    const val = extracted[key];
    if (val && !env[key]) env[key] = val;
  }

  return {
    hydrated: shellSucceeded || addedPathDirs.length > 0 || hydratedProxyKeys.length > 0,
    path: mergedPath,
    addedPathDirs,
    hydratedProxyKeys,
    timedOut,
  };
}

export function getCachedLinuxHydratedPath(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = env.HOME ?? os.homedir(),
): string {
  if (cachedHydratedLinuxPath && env === process.env) return cachedHydratedLinuxPath;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const dir of [...splitLinuxColonPath(env.PATH), ...getLinuxStaticUserBinDirs(homeDir)]) {
    if (!seen.has(dir)) {
      seen.add(dir);
      out.push(dir);
    }
  }
  return out.join(':');
}
