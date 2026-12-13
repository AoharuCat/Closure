import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PATH_START_MARKER = '__CLOSURE_PATH_START__';
const PATH_END_MARKER = '__CLOSURE_PATH_END__';
const DEFAULT_SHELL_PROBE_TIMEOUT_MS = 1500;
const ALLOWED_SHELL_BASENAMES = new Set(['zsh', 'bash', 'sh', 'fish', 'ksh', 'dash']);
const TRUSTED_SHELL_DIR_PREFIXES = [
  '/bin/',
  '/usr/bin/',
  '/usr/local/bin/',
  '/opt/homebrew/bin/',
  '/run/current-system/sw/bin/',
] as const;

export interface MacosShellPathDeps {
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly execFileSyncFn?: (
    file: string,
    args: readonly string[],
    options: {
      encoding: 'utf8';
      timeout: number;
      stdio: ['ignore', 'pipe', 'ignore'];
      env?: NodeJS.ProcessEnv;
    },
  ) => string;
  readonly existsSyncFn?: (target: string) => boolean;
  readonly readdirSyncFn?: (target: string) => string[];
  readonly isDirectorySyncFn?: (target: string) => boolean;
  readonly readEtcShellsSyncFn?: () => string | undefined;
  /** Bypass module-level cache (useful for deterministic unit tests). */
  readonly bypassCache?: boolean;
}

let cachedDarwinProbeEntries: readonly string[] | undefined;

export function resetMacosShellPathCacheForTest(): void {
  cachedDarwinProbeEntries = undefined;
}

function defaultExecFileSync(
  file: string,
  args: readonly string[],
  options: {
    encoding: 'utf8';
    timeout: number;
    stdio: ['ignore', 'pipe', 'ignore'];
    env?: NodeJS.ProcessEnv;
  },
): string {
  return execFileSync(file, [...args], options);
}

function defaultIsDirectorySync(target: string): boolean {
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function isSafePosixPathEntry(entry: string): boolean {
  if (!entry || entry.length > 1024) return false;
  if (/[\0\r\n]/.test(entry)) return false;
  return true;
}

function splitPosixPath(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(':')
    .map((segment) => segment.trim())
    .filter(isSafePosixPathEntry);
}

function readTrustedEtcShells(readEtcShellsFn?: () => string | undefined): Set<string> {
  const out = new Set<string>();
  try {
    const raw = readEtcShellsFn ? readEtcShellsFn() : readFileSync('/etc/shells', 'utf8');
    if (!raw) return out;
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#') || !trimmed.startsWith('/')) continue;
      out.add(trimmed);
    }
  } catch {
    // /etc/shells may be unavailable in restricted/sandboxed environments.
  }
  return out;
}

function isTrustedShellPath(candidate: string, etcShells: ReadonlySet<string>): boolean {
  if (etcShells.has(candidate)) return true;
  return TRUSTED_SHELL_DIR_PREFIXES.some((prefix) => {
    if (!candidate.startsWith(prefix)) return false;
    const rest = candidate.slice(prefix.length);
    return rest.length > 0 && !rest.includes('/');
  });
}

function sanitizeLoginShell(
  rawShell: string | undefined,
  existsFn: (p: string) => boolean,
  readEtcShellsFn?: () => string | undefined,
): string {
  const trimmed = rawShell?.trim();
  if (trimmed && trimmed.startsWith('/') && !/[\0\r\n\s;&|`$<>'"]/.test(trimmed)) {
    const base = path.posix.basename(trimmed);
    const etcShells = readTrustedEtcShells(readEtcShellsFn);
    if (
      ALLOWED_SHELL_BASENAMES.has(base) &&
      isTrustedShellPath(trimmed, etcShells) &&
      existsFn(trimmed)
    ) {
      return trimmed;
    }
  }
  return '/bin/zsh';
}

function extractMarkedPath(output: string): string | undefined {
  const start = output.indexOf(PATH_START_MARKER);
  if (start < 0) return undefined;
  const contentStart = start + PATH_START_MARKER.length;
  const end = output.indexOf(PATH_END_MARKER, contentStart);
  if (end < 0) return undefined;
  return output.slice(contentStart, end).trim();
}

export function parsePathHelperOutput(output: string): string | undefined {
  const match = /\bPATH="([^"\r\n]+)"/.exec(output);
  return match?.[1]?.trim() || undefined;
}

function parseSemverTuple(name: string): readonly [number, number, number] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(name.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareSemverDesc(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
): number {
  if (a[0] !== b[0]) return b[0] - a[0];
  if (a[1] !== b[1]) return b[1] - a[1];
  return b[2] - a[2];
}

function resolveLatestNvmNodeBin(
  homeDir: string,
  existsFn: (p: string) => boolean,
  readdirFn: (p: string) => string[],
  isDirFn: (p: string) => boolean,
): string | undefined {
  const nvmVersionsRoot = path.posix.join(homeDir, '.nvm', 'versions', 'node');
  if (!existsFn(nvmVersionsRoot)) return undefined;
  let entries: string[];
  try {
    entries = readdirFn(nvmVersionsRoot);
  } catch {
    return undefined;
  }
  const candidates: Array<{ bin: string; semver: readonly [number, number, number] }> = [];
  for (const name of entries) {
    const semver = parseSemverTuple(name);
    if (!semver) continue;
    const binDir = path.posix.join(nvmVersionsRoot, name, 'bin');
    if (isDirFn(binDir)) {
      candidates.push({ bin: binDir, semver });
    }
  }
  if (candidates.length === 0) return undefined;
  candidates.sort((a, b) => compareSemverDesc(a.semver, b.semver));
  return candidates[0]!.bin;
}

export function buildDarwinCommonToolchainPaths(
  homeDir: string,
  deps: Pick<MacosShellPathDeps, 'existsSyncFn' | 'readdirSyncFn' | 'isDirectorySyncFn'> = {},
): string[] {
  const existsFn = deps.existsSyncFn ?? existsSync;
  const readdirFn = deps.readdirSyncFn ?? ((target: string) => readdirSync(target));
  const isDirFn = deps.isDirectorySyncFn ?? defaultIsDirectorySync;

  const normalizedHome = homeDir.replace(/\\/g, '/').replace(/\/+$/, '');
  const nvmLatestBin = resolveLatestNvmNodeBin(normalizedHome, existsFn, readdirFn, isDirFn);

  const candidates = [
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    '/usr/local/sbin',
    path.posix.join(normalizedHome, '.local', 'bin'),
    path.posix.join(normalizedHome, '.volta', 'bin'),
    path.posix.join(normalizedHome, '.cargo', 'bin'),
    path.posix.join(normalizedHome, '.pyenv', 'shims'),
    path.posix.join(normalizedHome, '.local', 'share', 'mise', 'shims'),
    ...(nvmLatestBin ? [nvmLatestBin] : []),
    path.posix.join(normalizedHome, '.fnm', 'aliases', 'default', 'bin'),
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ];
  return candidates.filter(isSafePosixPathEntry);
}

function probeDarwinLoginShellPathEntries(
  baseEnv: NodeJS.ProcessEnv,
  deps: MacosShellPathDeps,
): readonly string[] {
  const useCache = !deps.bypassCache && !deps.execFileSyncFn && !deps.env;
  if (useCache && cachedDarwinProbeEntries !== undefined) {
    return cachedDarwinProbeEntries;
  }

  const execFn = deps.execFileSyncFn ?? defaultExecFileSync;
  const existsFn = deps.existsSyncFn ?? existsSync;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_SHELL_PROBE_TIMEOUT_MS;
  const shell = sanitizeLoginShell(baseEnv.SHELL, existsFn, deps.readEtcShellsSyncFn);
  const shellBase = path.posix.basename(shell);

  let probedRaw: string | undefined;
  try {
    const command =
      shellBase === 'fish'
        ? `printf "${PATH_START_MARKER}%s${PATH_END_MARKER}" (string join ":" $PATH)`
        : `printf "${PATH_START_MARKER}%s${PATH_END_MARKER}" "$PATH"`;
    const output = execFn(shell, ['-lc', command], {
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: {
        ...baseEnv,
        DISABLE_AUTO_UPDATE: 'true',
        ZSH_DISABLE_COMPFIX: 'true',
      },
    });
    probedRaw = extractMarkedPath(output);
  } catch {
    probedRaw = undefined;
  }

  if (!probedRaw) {
    try {
      const helperOut = execFn('/usr/libexec/path_helper', ['-s'], {
        encoding: 'utf8',
        timeout: timeoutMs,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: baseEnv,
      });
      probedRaw = parsePathHelperOutput(helperOut);
    } catch {
      probedRaw = undefined;
    }
  }

  const entries = splitPosixPath(probedRaw);
  if (useCache) {
    cachedDarwinProbeEntries = entries;
  }
  return entries;
}

function dedupePathEntries(groups: readonly (readonly string[])[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const group of groups) {
    for (const raw of group) {
      const normalized = raw.length > 1 ? raw.replace(/\/+$/, '') : raw;
      if (!isSafePosixPathEntry(normalized) || seen.has(normalized)) continue;
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

/**
 * Computes a deduplicated POSIX `PATH` string enriched on macOS (`darwin`) with
 * the user's login shell PATH (or `/usr/libexec/path_helper` fallback) plus
 * standard Homebrew / user toolchain directories.
 */
export function getHydratedPosixPath(
  baseEnv: NodeJS.ProcessEnv = process.env,
  deps: MacosShellPathDeps = {},
): string {
  const platform = deps.platform ?? process.platform;
  const effectiveEnv = deps.env ?? baseEnv;
  if (platform !== 'darwin') {
    return effectiveEnv.PATH ?? '';
  }

  const homeDir = deps.homeDir ?? effectiveEnv.HOME ?? os.homedir();
  const existingEntries = splitPosixPath(effectiveEnv.PATH);
  const probedEntries = probeDarwinLoginShellPathEntries(effectiveEnv, deps);
  const commonEntries = buildDarwinCommonToolchainPaths(homeDir, deps);

  // Order: existing explicit entries -> login-shell probed entries -> standard macOS toolchain dirs.
  // When GUI launches with bare `/usr/bin:/bin:/usr/sbin:/sbin`, prioritize probed & Homebrew/user
  // entries ahead of stock system directories so user-installed `node`/`claude`/`codex`/`agy` win.
  const isBareSystemOnly =
    existingEntries.length > 0 &&
    existingEntries.every(
      (entry) =>
        entry === '/usr/bin' || entry === '/bin' || entry === '/usr/sbin' || entry === '/sbin',
    );

  const merged = isBareSystemOnly
    ? dedupePathEntries([probedEntries, commonEntries, existingEntries])
    : dedupePathEntries([existingEntries, probedEntries, commonEntries]);

  return merged.join(':');
}

/**
 * Synchronously hydrates `process.env.PATH` on macOS (`darwin`) GUI launches
 * (idempotent, bounded timeout, zero shell injection).
 */
export function hydrateMacosProcessPathSync(deps: MacosShellPathDeps = {}): string {
  const platform = deps.platform ?? process.platform;
  const targetEnv = deps.env ?? process.env;
  if (platform !== 'darwin') {
    return targetEnv.PATH ?? '';
  }
  const hydrated = getHydratedPosixPath(targetEnv, deps);
  if (hydrated) {
    targetEnv.PATH = hydrated;
  }
  return hydrated;
}
