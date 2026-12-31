/**
 * macOS (`darwin`) Keychain CLI credential reader (`/usr/bin/security`),
 * zero-write per-volume APFS case-sensitivity probing, `/private/{tmp,var,etc}` alias matching,
 * and POSIX permissions / private directory verification — ZERO Electron imports.
 */

import { execFile } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, readdirSync, type Stats } from 'node:fs';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  isMacosSystemSymlinkPrefix,
  normalizePathForAllowCompare,
  normalizeUnicodePath,
  stripMacosPrivatePrefix,
} from '@closure/shared-contracts';
import type { ExternalCliCredentialProbe, PrivateAclOptions } from '../types';

const execFileAsync = promisify(execFile);

const MACOS_SECURITY_BIN = '/usr/bin/security';
const DEFAULT_KEYCHAIN_TIMEOUT_MS = 2_000;
const MAX_KEYCHAIN_OUTPUT_BYTES = 256 * 1024;
const ASCII_LETTER_RE = /[a-zA-Z]/;
const MACOS_PRIVATE_SYSTEM_PREFIX_RE = /^\/private\/(?:tmp|var|etc)(?:\/|$)/;
const MAX_DIR_ENTRIES_TO_SCAN = 64;

const CLAUDE_CODE_KEYCHAIN_SERVICES = ['Claude Code-credentials'] as const;
const CODEX_KEYCHAIN_SERVICES = ['Codex Auth', 'codex-auth', 'openai-codex'] as const;

const darwinVolumeCaseCache = new Map<string, boolean>();

export function clearDarwinVolumeCaseCacheForTest(): void {
  darwinVolumeCaseCache.clear();
}

export interface DarwinKeychainAndPathDeps {
  readonly execFileFn?: (
    file: string,
    args: readonly string[],
    options: { timeout: number; maxBuffer: number; encoding: 'utf8' },
  ) => Promise<{ stdout: string; stderr: string }>;
  readonly lstatSyncFn?: (
    p: string,
  ) => Pick<Stats, 'dev' | 'ino' | 'isDirectory' | 'isSymbolicLink'>;
  readonly readdirSyncFn?: (p: string) => readonly string[];
  readonly existsSyncFn?: (p: string) => boolean;
  readonly chmodSyncFn?: (p: string, mode: number) => void;
  readonly getUidFn?: () => number | undefined;
}

function flipAsciiCase(value: string): string {
  return value.replace(/[a-zA-Z]/g, (ch) =>
    ch >= 'a' && ch <= 'z' ? ch.toUpperCase() : ch.toLowerCase(),
  );
}

function isErrnoCode(err: unknown, code: string): boolean {
  return Boolean(
    err && typeof err === 'object' && 'code' in err && (err as { code?: unknown }).code === code,
  );
}

function probeFlippedNameOnSameVolume(
  parentDir: string,
  entryName: string,
  expectedDev: number | bigint,
  origStat: Pick<Stats, 'dev' | 'ino'>,
  lstatFn: NonNullable<DarwinKeychainAndPathDeps['lstatSyncFn']>,
): boolean | null {
  if (!ASCII_LETTER_RE.test(entryName)) return null;
  const flipped = flipAsciiCase(entryName);
  if (flipped === entryName || origStat.dev !== expectedDev) return null;
  try {
    if (lstatFn(parentDir).dev !== expectedDev) return null;
  } catch {
    return null;
  }
  try {
    const flippedStat = lstatFn(path.posix.join(parentDir, flipped));
    return flippedStat.dev === origStat.dev && flippedStat.ino === origStat.ino;
  } catch (err) {
    if (isErrnoCode(err, 'ENOENT') || isErrnoCode(err, 'ENOTDIR')) return false;
    return null;
  }
}

/**
 * Zero-disk-write per-volume (`st.dev`) APFS case-sensitivity probe.
 * Returns `false` (Fail-Closed) when indeterminate.
 */
export function isDarwinCaseInsensitiveVolumeSync(
  targetPath: string,
  deps: DarwinKeychainAndPathDeps = {},
): boolean {
  if (typeof targetPath !== 'string' || !targetPath.trim()) return false;
  // sync-fs-allow: synchronous APFS volume case-sensitivity probe required by path-comparison contract
  const lstatFn = deps.lstatSyncFn ?? ((p: string) => lstatSync(p));
  // sync-fs-allow: synchronous APFS directory scan fallback when nearest path has no ASCII letters
  const readdirFn = deps.readdirSyncFn ?? ((p: string) => readdirSync(p));
  const resolved = path.posix.resolve(normalizeUnicodePath(targetPath.replace(/\\/g, '/')));

  let probePath = resolved;
  let existingPath: string | null = null;
  let existingStat: Pick<Stats, 'dev' | 'ino' | 'isDirectory' | 'isSymbolicLink'> | null = null;
  for (;;) {
    try {
      existingStat = lstatFn(probePath);
      existingPath = probePath;
      break;
    } catch {
      const parent = path.posix.dirname(probePath);
      if (parent === probePath) return false;
      probePath = parent;
    }
  }

  let dirPath = existingPath;
  let dirStat = existingStat;
  if (!dirStat.isDirectory()) {
    const parent = path.posix.dirname(existingPath);
    if (parent !== existingPath) {
      try {
        const parentStat = lstatFn(parent);
        if (parentStat.isDirectory()) {
          dirPath = parent;
          dirStat = parentStat;
        }
      } catch {
        // Keep existingStat if parent cannot be stated.
      }
    }
  }

  const useCache = !deps.lstatSyncFn && !deps.readdirSyncFn;
  const devKey = String(dirStat.dev);
  if (useCache && darwinVolumeCaseCache.has(devKey)) {
    return darwinVolumeCaseCache.get(devKey)!;
  }

  const save = (verdict: boolean): boolean => {
    if (useCache) darwinVolumeCaseCache.set(devKey, verdict);
    return verdict;
  };

  if (existingPath !== path.posix.dirname(existingPath)) {
    const fast = probeFlippedNameOnSameVolume(
      path.posix.dirname(existingPath),
      path.posix.basename(existingPath),
      dirStat.dev,
      existingStat,
      lstatFn,
    );
    if (fast !== null) return save(fast);
  }

  try {
    let checked = 0;
    for (const name of readdirFn(dirPath)) {
      if (checked >= MAX_DIR_ENTRIES_TO_SCAN) break;
      if (!ASCII_LETTER_RE.test(name)) continue;
      checked += 1;
      try {
        const entryStat = lstatFn(path.posix.join(dirPath, name));
        const verdict = probeFlippedNameOnSameVolume(
          dirPath,
          name,
          dirStat.dev,
          entryStat,
          lstatFn,
        );
        if (verdict !== null) return save(verdict);
      } catch {
        // Skip transient/unreadable entry.
      }
    }
  } catch {
    // Directory unreadable: continue to ancestor walk.
  }

  let cursor = dirPath;
  for (;;) {
    const parent = path.posix.dirname(cursor);
    if (parent === cursor) break;
    try {
      const parentStat = lstatFn(parent);
      if (parentStat.dev !== dirStat.dev) break;
      const curStat = lstatFn(cursor);
      if (curStat.dev !== dirStat.dev) break;
      const verdict = probeFlippedNameOnSameVolume(
        parent,
        path.posix.basename(cursor),
        dirStat.dev,
        curStat,
        lstatFn,
      );
      if (verdict !== null) return save(verdict);
    } catch {
      break;
    }
    cursor = parent;
  }

  return false;
}

export function isDarwinSystemRootSymlinkAlias(inputPath: string, realPath: string): boolean {
  if (!inputPath || !realPath) return false;
  const normInput = normalizePathForAllowCompare(inputPath, {
    platform: 'darwin',
    caseInsensitiveVolume: false,
  });
  const normReal = normalizePathForAllowCompare(realPath, {
    platform: 'darwin',
    caseInsensitiveVolume: false,
  });
  if (normInput === normReal) return false;
  if (!isMacosSystemSymlinkPrefix(normInput) || !isMacosSystemSymlinkPrefix(normReal)) return false;
  const inputHasPrivate = MACOS_PRIVATE_SYSTEM_PREFIX_RE.test(normInput);
  const realHasPrivate = MACOS_PRIVATE_SYSTEM_PREFIX_RE.test(normReal);
  if (inputHasPrivate === realHasPrivate) return false;
  return stripMacosPrivatePrefix(normInput) === stripMacosPrivatePrefix(normReal);
}

export function ensurePosixExecutableMode(
  filePath: string,
  deps: Pick<DarwinKeychainAndPathDeps, 'existsSyncFn' | 'chmodSyncFn'> = {},
): void {
  if (!filePath.trim()) return;
  // sync-fs-allow: synchronous POSIX chmod 0o755 required by HostFilesystemPort contract
  const existsFn = deps.existsSyncFn ?? existsSync;
  // sync-fs-allow: synchronous POSIX chmod 0o755 required by HostFilesystemPort contract
  const chmodFn = deps.chmodSyncFn ?? chmodSync;
  if (!existsFn(filePath)) return;
  chmodFn(filePath, 0o755);
}

export function resolvePosixExtractedFileMode(unixPermissions: number): number | undefined {
  if (!Number.isFinite(unixPermissions)) return undefined;
  const sanitized = unixPermissions & ~0o7000;
  return (sanitized & 0o111) !== 0 ? 0o755 : undefined;
}

export async function ensurePosixPrivateDirectoryAcl(
  dirPath: string,
  opts: PrivateAclOptions = {},
  deps: Pick<DarwinKeychainAndPathDeps, 'getUidFn'> = {},
): Promise<void> {
  if (opts.signal?.aborted) throw new Error('posix-private-acl-aborted');
  const st = await lstat(dirPath);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error('posix-private-acl-not-regular-directory');
  }
  const uid = deps.getUidFn ? deps.getUidFn() : process.getuid?.();
  if (typeof uid === 'number' && st.uid !== uid) {
    throw new Error('posix-private-acl-owner-mismatch');
  }
  if ((st.mode & 0o077) !== 0) {
    throw new Error('posix-private-acl-mode-too-permissive');
  }
}

function classifySecurityError(err: unknown): string {
  if (!err || typeof err !== 'object') return 'error';
  const rec = err as { code?: unknown; killed?: unknown; signal?: unknown; stderr?: unknown };
  if (rec.killed === true || rec.code === 'ETIMEDOUT' || rec.signal === 'SIGTERM') return 'timeout';
  if (rec.code === 44) return 'not-found';
  if (rec.code === 36) return 'locked';
  if (rec.code === 128) return 'denied';
  const stderr = typeof rec.stderr === 'string' ? rec.stderr : '';
  if (/could not be found|SecKeychainSearchCopyNext|errSecItemNotFound/i.test(stderr)) {
    return 'not-found';
  }
  if (/User interaction is not allowed|keychain is locked/i.test(stderr)) return 'locked';
  if (/User canceled|denied/i.test(stderr)) return 'denied';
  return 'error';
}

async function readGenericKeychainPassword(
  service: string,
  deps: DarwinKeychainAndPathDeps,
): Promise<{ found: true; secret: string } | { found: false; reason: string }> {
  if (!service || service.length > 256 || /[\0\r\n]/.test(service)) {
    return { found: false, reason: 'invalid-query' };
  }
  const execFn = deps.execFileFn ?? ((file, args, opts) => execFileAsync(file, [...args], opts));
  try {
    const { stdout } = await execFn(
      MACOS_SECURITY_BIN,
      ['find-generic-password', '-s', service, '-w'],
      {
        timeout: DEFAULT_KEYCHAIN_TIMEOUT_MS,
        maxBuffer: MAX_KEYCHAIN_OUTPUT_BYTES,
        encoding: 'utf8',
      },
    );
    const secret = stdout.replace(/\r?\n$/, '');
    return secret ? { found: true, secret } : { found: false, reason: 'not-found' };
  } catch (err) {
    return { found: false, reason: classifySecurityError(err) };
  }
}

export async function probeDarwinExternalCliCredentials(
  tool: 'claude-code' | 'codex',
  deps: DarwinKeychainAndPathDeps = {},
): Promise<ExternalCliCredentialProbe> {
  if (tool === 'claude-code') {
    let lastReason = 'not-found';
    for (const service of CLAUDE_CODE_KEYCHAIN_SERVICES) {
      const res = await readGenericKeychainPassword(service, deps);
      if (!res.found) {
        lastReason = res.reason;
        continue;
      }
      try {
        const parsed = JSON.parse(res.secret) as Record<string, unknown>;
        const oauth = parsed?.claudeAiOauth as Record<string, unknown> | undefined;
        if (!oauth || typeof oauth.accessToken !== 'string' || !oauth.accessToken.length) {
          return { tool, found: false, reason: 'invalid-payload' };
        }
        const expiresAt = oauth.expiresAt;
        const expired =
          typeof expiresAt === 'number' &&
          Number.isSafeInteger(expiresAt) &&
          expiresAt > 0 &&
          expiresAt <= Date.now();
        return { tool, found: true, rawJson: res.secret, expired };
      } catch {
        return { tool, found: false, reason: 'invalid-payload' };
      }
    }
    return { tool, found: false, reason: lastReason };
  }

  let lastReason = 'not-found';
  for (const service of CODEX_KEYCHAIN_SERVICES) {
    const res = await readGenericKeychainPassword(service, deps);
    if (!res.found) {
      lastReason = res.reason;
      continue;
    }
    try {
      const rec = JSON.parse(res.secret) as Record<string, unknown>;
      const hasApiKey =
        typeof rec?.OPENAI_API_KEY === 'string' && rec.OPENAI_API_KEY.trim().length > 0;
      const tokens = rec?.tokens as Record<string, unknown> | undefined;
      const hasTokens = Boolean(
        tokens && typeof tokens.access_token === 'string' && tokens.access_token.length > 0,
      );
      if (!hasApiKey && !hasTokens) {
        return { tool, found: false, reason: 'invalid-payload' };
      }
      return { tool, found: true, rawJson: res.secret, hasApiKey, hasTokens };
    } catch {
      return { tool, found: false, reason: 'invalid-payload' };
    }
  }
  return { tool, found: false, reason: lastReason };
}
