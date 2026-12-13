import { execFile as defaultExecFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  AGY_EAGER_MCP_META_MIN_VERSION,
  AGY_SESSION_FORK_MIN_VERSION,
  compareSemver,
  isAgyVersionOutdated,
  parseAgySemver,
} from '@closure/shared-contracts';

export interface AntigravityAcpVersionCapabilities {
  readonly parsedVersion?: string;
  readonly supportsEagerMcpMeta: boolean;
  readonly supportsSessionFork: boolean;
  readonly upgradeRecommended: boolean;
}

export interface AntigravityAcpCliCapabilities extends AntigravityAcpVersionCapabilities {
  readonly executable: string;
  readonly version: string;
  readonly flags: ReadonlySet<string>;
  readonly supportsStdio: boolean;
  readonly supportsGeminiDir: boolean;
  readonly supportsAppDataDir: boolean;
  readonly supportsIncludeDefaultCustomizations: boolean;
  readonly supportsDisableTelemetry: boolean;
  readonly supportsLogFile: boolean;
  readonly logFileFlag?: '--log-file' | '--cli-log-file';
  readonly supportsSandbox: boolean;
  readonly supportsAgentFlag: boolean;
  readonly supportsLoginFlag: boolean;
}

export interface ProbeAntigravityAcpCliDeps {
  readonly execFile?: (
    executable: string,
    args: readonly string[],
    signal?: AbortSignal,
  ) => Promise<{ readonly stdout: string; readonly stderr: string }>;
}

const SUPPORTED_ACP_PLATFORMS = new Set<NodeJS.Platform>(['win32', 'darwin', 'linux']);
const SUPPORTED_ACP_ARCHES = new Set<string>(['x64', 'arm64']);
const PROBE_TIMEOUT_MS = 10_000;
const PROBE_MAX_BUFFER_BYTES = 512 * 1024;
const MAX_PROBE_CACHE_ENTRIES = 16;

const probeCache = new Map<string, AntigravityAcpCliCapabilities | null>();

function normalizeFlagName(rawFlag: string): string {
  return rawFlag.toLowerCase().replace(/_/g, '-');
}

/**
 * Parse a version string from `agy --version` output.
 * Accepts any non-empty version token (e.g. `1.5.14`, `v2.0.0-beta.1`, `1.6.0+build`)
 * without pinning to a specific `1.5.x` version range.
 */
export function parseAgyVersionOutput(stdout: string, stderr = ''): string | undefined {
  const combined = `${stdout}\n${stderr}`;
  for (const rawLine of combined.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const semver = /(?:^|\s)v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)(?:\s|$)/.exec(line);
    if (semver?.[1]) return semver[1];
    const majorMinor = /(?:^|\s)v?(\d+\.\d+)(?:\s|$)/.exec(line);
    if (majorMinor?.[1]) return majorMinor[1];
  }
  return undefined;
}

/**
 * Derives readonly version capability flags from a probed `agy` version string without
 * imposing any hard version lock (keeps `1.5.14+` backward-compatible).
 * When the version cannot be parsed as semver, `supportsEagerMcpMeta` defaults to `true`
 * so unknown forward builds safely receive the eager-MCP hint.
 */
export function deriveAgyVersionCapabilities(
  version: string | undefined,
): AntigravityAcpVersionCapabilities {
  const parsed = parseAgySemver(version);
  return {
    ...(parsed ? { parsedVersion: parsed.normalized } : {}),
    supportsEagerMcpMeta: parsed
      ? compareSemver(parsed, AGY_EAGER_MCP_META_MIN_VERSION) >= 0
      : true,
    supportsSessionFork: parsed ? compareSemver(parsed, AGY_SESSION_FORK_MIN_VERSION) >= 0 : false,
    upgradeRecommended: isAgyVersionOutdated(version),
  };
}

/**
 * Parse public CLI flags advertised by `agy acp --help`.
 * Normalizes both `--flag-name` and `--flag_name` aliases into canonical kebab-case tokens.
 */
export function parseAgyAcpHelpFlags(helpText: string): Set<string> {
  const flags = new Set<string>();
  for (const match of helpText.matchAll(/(?:^|[\s,([])(--[A-Za-z0-9][A-Za-z0-9_-]*)/gm)) {
    const token = match[1];
    if (token) {
      flags.add(normalizeFlagName(token));
    }
  }
  return flags;
}

function defaultRunProbeCommand(
  executable: string,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('CLI probe cancelled', 'AbortError'));
      return;
    }
    const env: NodeJS.ProcessEnv = {};
    for (const key of [
      'SystemRoot',
      'WINDIR',
      'SystemDrive',
      'COMSPEC',
      'PATH',
      'PATHEXT',
      'HOME',
      'USERPROFILE',
      'LANG',
      'LC_ALL',
      'TMP',
      'TEMP',
      'TMPDIR',
    ]) {
      if (process.env[key] !== undefined) env[key] = process.env[key];
    }
    env.NO_COLOR = '1';
    env.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';

    defaultExecFile(
      executable,
      [...args],
      {
        cwd: os.tmpdir(),
        env,
        timeout: PROBE_TIMEOUT_MS,
        maxBuffer: PROBE_MAX_BUFFER_BYTES,
        windowsHide: true,
        signal,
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
}

function statCacheKey(canonical: string, size: bigint, mtimeNs: bigint): string {
  const normalized = process.platform === 'win32' ? canonical.toLowerCase() : canonical;
  return `${normalized}\0${size}\0${mtimeNs}`;
}

function setCachedProbe(key: string, value: AntigravityAcpCliCapabilities | null): void {
  if (probeCache.size >= MAX_PROBE_CACHE_ENTRIES && !probeCache.has(key)) {
    const oldest = probeCache.keys().next().value;
    if (oldest !== undefined) probeCache.delete(oldest);
  }
  probeCache.delete(key);
  probeCache.set(key, value);
}

/**
 * Pure public CLI capability probe: executes `agy --version` and `agy acp --help`
 * (cached in memory by canonical path + size + mtimeNs).
 * Zero binary decompilation, zero `pclntab` scanning, zero SHA-256 whitelist,
 * and zero `1.5.x` version lock.
 */
export async function probeAntigravityAcpCli(
  executable: string,
  signal?: AbortSignal,
  deps?: ProbeAntigravityAcpCliDeps,
): Promise<AntigravityAcpCliCapabilities | undefined> {
  signal?.throwIfAborted();
  if (!SUPPORTED_ACP_PLATFORMS.has(process.platform) || !SUPPORTED_ACP_ARCHES.has(process.arch)) {
    return undefined;
  }
  const canonical = await fs.realpath(executable).catch(() => undefined);
  if (!canonical) return undefined;
  const stat = await fs.lstat(canonical, { bigint: true }).catch(() => undefined);
  if (!stat || !stat.isFile() || stat.isSymbolicLink()) return undefined;
  if (process.platform === 'win32' && path.extname(canonical).toLowerCase() !== '.exe') {
    return undefined;
  }

  const useCache = deps?.execFile === undefined;
  const cacheKey = statCacheKey(canonical, stat.size, stat.mtimeNs);
  if (useCache && probeCache.has(cacheKey)) {
    const cached = probeCache.get(cacheKey);
    probeCache.delete(cacheKey);
    probeCache.set(cacheKey, cached ?? null);
    return cached ?? undefined;
  }

  const runCmd = deps?.execFile ?? defaultRunProbeCommand;
  let versionOut: { readonly stdout: string; readonly stderr: string };
  let helpOut: { readonly stdout: string; readonly stderr: string };
  try {
    [versionOut, helpOut] = await Promise.all([
      runCmd(canonical, ['--version'], signal),
      runCmd(canonical, ['acp', '--help'], signal),
    ]);
  } catch (error) {
    if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
      throw error;
    }
    if (useCache) setCachedProbe(cacheKey, null);
    return undefined;
  }

  signal?.throwIfAborted();
  const version = parseAgyVersionOutput(versionOut.stdout, versionOut.stderr);
  const helpText = `${helpOut.stdout}\n${helpOut.stderr}`;
  const flags = parseAgyAcpHelpFlags(helpText);

  const supportsStdio = flags.has('--stdio');
  const supportsGeminiDir = flags.has('--gemini-dir');
  const supportsAppDataDir = flags.has('--app-data-dir');
  const supportsIncludeDefaultCustomizations = flags.has('--include-default-customizations');
  const supportsDisableTelemetry = flags.has('--disable-telemetry');
  const logFileFlag: '--log-file' | '--cli-log-file' | undefined = flags.has('--log-file')
    ? '--log-file'
    : flags.has('--cli-log-file')
      ? '--cli-log-file'
      : undefined;
  const supportsLogFile = logFileFlag !== undefined;
  const supportsSandbox = flags.has('--sandbox');
  const supportsAgentFlag = flags.has('--agent');
  const supportsLoginFlag = flags.has('--login');

  // Verify the binary genuinely supports the `acp` subcommand (either via `--stdio` or
  // `--gemini-dir` or ACP help banner) and reports a valid version string.
  const looksLikeAcpSubcommand =
    supportsStdio || supportsGeminiDir || /\bagent client protocol\b|\bacp\b/i.test(helpText);

  if (!version || !looksLikeAcpSubcommand) {
    if (useCache) setCachedProbe(cacheKey, null);
    return undefined;
  }

  const versionCaps = deriveAgyVersionCapabilities(version);
  const result: AntigravityAcpCliCapabilities = Object.freeze({
    executable: canonical,
    version,
    ...versionCaps,
    flags,
    supportsStdio,
    supportsGeminiDir,
    supportsAppDataDir,
    supportsIncludeDefaultCustomizations,
    supportsDisableTelemetry,
    supportsLogFile,
    ...(logFileFlag ? { logFileFlag } : {}),
    supportsSandbox,
    supportsAgentFlag,
    supportsLoginFlag,
  });
  if (useCache) setCachedProbe(cacheKey, result);
  return result;
}

/**
 * Compatibility helper: any non-empty version reported by an ACP server is supported.
 * Feature compatibility is negotiated dynamically via ACP `initialize` capabilities.
 */
export function isSupportedAntigravityAcpServerVersion(version: string | undefined): boolean {
  return typeof version === 'string' && version.trim().length > 0;
}

/** Clear the in-memory public CLI probe cache (for tests). */
export function clearAntigravityAcpProbeCache(): void {
  probeCache.clear();
}
