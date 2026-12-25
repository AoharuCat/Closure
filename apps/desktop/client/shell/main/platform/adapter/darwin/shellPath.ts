/**
 * macOS (`darwin`) login-shell & `/usr/libexec/path_helper` PATH hydration — ZERO Electron imports.
 */

import { execFile } from 'node:child_process';
import { readdir, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ShellEnvHydrationResult } from '../types';

const execFileAsync = promisify(execFile);

const PATH_START_MARKER = '__CLOSURE_PATH_START__';
const PATH_END_MARKER = '__CLOSURE_PATH_END__';
const DEFAULT_SHELL_PROBE_TIMEOUT_MS = 1_500;
const ALLOWED_SHELL_BASENAMES = new Set(['zsh', 'bash', 'sh', 'fish', 'ksh', 'dash']);
const TRUSTED_SHELL_DIR_PREFIXES = [
  '/bin/',
  '/usr/bin/',
  '/usr/local/bin/',
  '/opt/homebrew/bin/',
  '/run/current-system/sw/bin/',
] as const;

export type DarwinExecFileFn = (
  file: string,
  args: readonly string[],
  options: { timeout?: number; encoding?: 'utf8'; env?: NodeJS.ProcessEnv; maxBuffer?: number },
) => Promise<{ stdout: string; stderr: string }>;

export interface DarwinShellPathDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly execFileFn?: DarwinExecFileFn;
  readonly readFileFn?: (filePath: string) => Promise<string>;
  readonly readdirFn?: (dirPath: string) => Promise<string[]>;
  readonly isFileFn?: (filePath: string) => Promise<boolean>;
  readonly isDirFn?: (dirPath: string) => Promise<boolean>;
}

let cachedHydratedDarwinPath: string | undefined;

export function resetDarwinShellPathCacheForTest(): void {
  cachedHydratedDarwinPath = undefined;
}

export const defaultDarwinExecFile: DarwinExecFileFn = (file, args, opts) =>
  execFileAsync(file, [...args], {
    encoding: 'utf8',
    timeout: opts.timeout ?? DEFAULT_SHELL_PROBE_TIMEOUT_MS,
    env: opts.env,
    maxBuffer: opts.maxBuffer ?? 512 * 1024,
  });

export async function defaultDarwinIsFile(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isFile();
  } catch {
    return false;
  }
}

async function defaultIsDir(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}

function isSafePosixPathEntry(entry: string): boolean {
  return entry.length > 0 && entry.length <= 1024 && !/[\0\r\n]/.test(entry);
}

function splitPosixPath(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(':')
    .map((s) => s.trim())
    .filter(isSafePosixPathEntry);
}

export function parsePathHelperOutput(output: string): string | undefined {
  const match = /\bPATH="([^"\r\n]+)"/.exec(output);
  return match?.[1]?.trim() || undefined;
}

function extractMarkedPath(output: string): string | undefined {
  const start = output.indexOf(PATH_START_MARKER);
  if (start < 0) return undefined;
  const contentStart = start + PATH_START_MARKER.length;
  const end = output.indexOf(PATH_END_MARKER, contentStart);
  if (end < 0) return undefined;
  return output.slice(contentStart, end).trim();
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

export function buildDarwinStaticToolchainPaths(homeDir: string): string[] {
  const normHome = homeDir.replace(/\\/g, '/').replace(/\/+$/, '');
  return [
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    '/usr/local/sbin',
    path.posix.join(normHome, '.local', 'bin'),
    path.posix.join(normHome, '.volta', 'bin'),
    path.posix.join(normHome, '.cargo', 'bin'),
    path.posix.join(normHome, '.pyenv', 'shims'),
    path.posix.join(normHome, '.local', 'share', 'mise', 'shims'),
    path.posix.join(normHome, '.fnm', 'aliases', 'default', 'bin'),
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ].filter(isSafePosixPathEntry);
}

async function resolveLatestNvmNodeBin(
  homeDir: string,
  readdirFn: (dir: string) => Promise<string[]>,
  isDirFn: (dir: string) => Promise<boolean>,
): Promise<string | undefined> {
  const nvmRoot = path.posix.join(
    homeDir.replace(/\\/g, '/').replace(/\/+$/, ''),
    '.nvm',
    'versions',
    'node',
  );
  let entries: string[];
  try {
    entries = await readdirFn(nvmRoot);
  } catch {
    return undefined;
  }
  const parsed = entries
    .map((name) => {
      const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(name.trim());
      return m ? { name, v: [Number(m[1]), Number(m[2]), Number(m[3])] as const } : null;
    })
    .filter((x): x is { name: string; v: readonly [number, number, number] } => x !== null)
    .sort((a, b) => b.v[0] - a.v[0] || b.v[1] - a.v[1] || b.v[2] - a.v[2]);

  for (const item of parsed) {
    const binDir = path.posix.join(nvmRoot, item.name, 'bin');
    if (await isDirFn(binDir)) return binDir;
  }
  return undefined;
}

async function sanitizeDarwinLoginShell(
  rawShell: string | undefined,
  readFileFn: (p: string) => Promise<string>,
  isFileFn: (p: string) => Promise<boolean>,
): Promise<string> {
  const trimmed = rawShell?.trim();
  if (trimmed && trimmed.startsWith('/') && !/[\0\r\n\s;&|`$<>'"]/.test(trimmed)) {
    const base = path.posix.basename(trimmed);
    const etcShells = new Set<string>();
    try {
      const text = await readFileFn('/etc/shells');
      for (const line of text.split(/\r?\n/)) {
        const t = line.trim();
        if (t && !t.startsWith('#') && t.startsWith('/')) etcShells.add(t);
      }
    } catch {
      // /etc/shells may be restricted.
    }
    const trusted =
      etcShells.has(trimmed) ||
      TRUSTED_SHELL_DIR_PREFIXES.some((prefix) => {
        if (!trimmed.startsWith(prefix)) return false;
        const rest = trimmed.slice(prefix.length);
        return rest.length > 0 && !rest.includes('/');
      });
    if (ALLOWED_SHELL_BASENAMES.has(base) && trusted && (await isFileFn(trimmed))) {
      return trimmed;
    }
  }
  return '/bin/zsh';
}

export async function hydrateDarwinProcessPath(
  opts: { timeoutMs?: number } = {},
  deps: DarwinShellPathDeps = {},
): Promise<ShellEnvHydrationResult> {
  const env = deps.env ?? process.env;
  const homeDir = deps.homeDir ?? env.HOME ?? os.homedir();
  const execFn = deps.execFileFn ?? defaultDarwinExecFile;
  const readFileFn = deps.readFileFn ?? ((p) => readFile(p, 'utf8'));
  const readdirFn = deps.readdirFn ?? ((d) => readdir(d));
  const isFileFn = deps.isFileFn ?? defaultDarwinIsFile;
  const isDirFn = deps.isDirFn ?? defaultIsDir;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_SHELL_PROBE_TIMEOUT_MS;

  const existing = splitPosixPath(env.PATH);
  const existingSet = new Set(existing);
  const shell = await sanitizeDarwinLoginShell(env.SHELL, readFileFn, isFileFn);
  const shellBase = path.posix.basename(shell);

  let probedRaw: string | undefined;
  let timedOut = false;
  try {
    const cmd =
      shellBase === 'fish'
        ? `printf "${PATH_START_MARKER}%s${PATH_END_MARKER}" (string join ":" $PATH)`
        : `printf "${PATH_START_MARKER}%s${PATH_END_MARKER}" "$PATH"`;
    const { stdout } = await execFn(shell, ['-lc', cmd], {
      timeout: timeoutMs,
      env: { ...env, DISABLE_AUTO_UPDATE: 'true', ZSH_DISABLE_COMPFIX: 'true' },
    });
    probedRaw = extractMarkedPath(stdout);
  } catch (err) {
    if (
      (err as { killed?: boolean; code?: string })?.killed ||
      (err as { code?: string })?.code === 'ETIMEDOUT'
    ) {
      timedOut = true;
    }
  }

  if (!probedRaw) {
    try {
      const { stdout } = await execFn('/usr/libexec/path_helper', ['-s'], {
        timeout: timeoutMs,
        env,
      });
      probedRaw = parsePathHelperOutput(stdout);
    } catch {
      probedRaw = undefined;
    }
  }

  const probedEntries = splitPosixPath(probedRaw);
  const nvmBin = await resolveLatestNvmNodeBin(homeDir, readdirFn, isDirFn);
  const commonEntries = [...buildDarwinStaticToolchainPaths(homeDir), ...(nvmBin ? [nvmBin] : [])];

  const isBareSystemOnly =
    existing.length > 0 &&
    existing.every((e) => e === '/usr/bin' || e === '/bin' || e === '/usr/sbin' || e === '/sbin');

  const merged = isBareSystemOnly
    ? dedupePathEntries([probedEntries, commonEntries, existing])
    : dedupePathEntries([existing, probedEntries, commonEntries]);

  const hydratedPath = merged.join(':');
  const addedPathDirs = merged.filter((d) => !existingSet.has(d));
  if (hydratedPath) {
    env.PATH = hydratedPath;
    if (!deps.env && !deps.execFileFn) {
      cachedHydratedDarwinPath = hydratedPath;
    }
  }

  return {
    hydrated: probedEntries.length > 0 || addedPathDirs.length > 0,
    path: hydratedPath,
    addedPathDirs,
    hydratedProxyKeys: [],
    timedOut,
  };
}

export function getCachedDarwinHydratedPath(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = env.HOME ?? os.homedir(),
): string {
  if (cachedHydratedDarwinPath && env === process.env) return cachedHydratedDarwinPath;
  const existing = splitPosixPath(env.PATH);
  const common = buildDarwinStaticToolchainPaths(homeDir);
  return dedupePathEntries([existing, common]).join(':');
}
