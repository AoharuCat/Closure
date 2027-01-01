/**
 * macOS (`darwin`) `HostPlatformAdapter` implementation — ZERO Electron imports.
 *
 * Aggregates POSIX PGID & BSD `ps` process management, login-shell + `path_helper` PATH,
 * `scutil --proxy`, Gatekeeper `xattr` quarantine inspection, Keychain CLI probes,
 * zero-write APFS case-sensitivity detection, Metal/CPU routing, and Apple Vision JXA OCR.
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readdirSync, realpathSync, unlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  foldPathForDenyOrKey,
  normalizePathForAllowCompare,
  sendPosixSignalWithFallback,
  terminateProcessTree,
  type ActiveChildGroupTracker,
  type PosixSignalDelivery,
  type TerminateProcessTreeOptions,
  type TerminateProcessTreeResult,
} from '@closure/shared-contracts';
import { activeChildGroups as defaultActiveChildGroups } from '../activeChildGroups';
import {
  ensurePosixExecutableMode,
  ensurePosixPrivateDirectoryAcl,
  isDarwinCaseInsensitiveVolumeSync,
  isDarwinSystemRootSymlinkAlias,
  probeDarwinExternalCliCredentials,
  resolvePosixExtractedFileMode,
  type DarwinKeychainAndPathDeps,
} from './darwin/keychainAndPath';
import {
  getCachedDarwinHydratedPath,
  hydrateDarwinProcessPath,
  inspectDarwinQuarantine,
  queryDarwinInstalledBrowsers,
  resolveDarwinSystemProxy,
  type DarwinExecFileFn,
  type DarwinShellAndProxyDeps,
} from './darwin/shellAndProxy';
import {
  buildDarwinLlamaSpawnEnv,
  probeDarwinVisionOcrCapability,
  resolveDarwinInferenceRouting,
  runDarwinVisionOcr,
  runDarwinVisionOcrBuffer,
  type DarwinVisionAndMetalDeps,
} from './darwin/visionAndMetal';
import { evaluateKeyEncryptionDiagnostics } from './sharedCredentials';
import { buildMergedCliProxyEnv, isolateTmpDirInEnv } from './sharedProxy';
import { listSystemFontsAsync, type ListSystemFontsAsyncDeps } from './sharedSystemFonts';
import type {
  HostPlatformAdapter,
  InspectProcessIdentityOptions,
  LiveProcessIdentity,
  ProcessIdentity,
  SecretStorageBackendPort,
} from './types';

const execFileAsync = promisify(execFile);
const DEFAULT_PROXY_TARGET_URL = 'https://api.openai.com';
const POSIX_PS_LINE_RE =
  /^\s*(\d+)\s+(\d+)\s+([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/;
const BRIDGE_SOCK_RE = /^closure-[0-9a-f]{12}\.sock$/;
/** macOS `sockaddr_un.sun_path` is 104 bytes including trailing NUL (103 usable bytes). */
const DARWIN_UDS_MAX_PATH_BYTES = 103;
const PROBE_SOCK_NAME = 'closure-000000000000.sock';

function resolveDarwinUid(): number | undefined {
  return typeof process.getuid === 'function' ? process.getuid() : undefined;
}

function fallbackDarwinSocketDir(uid: number | undefined): string {
  return uid !== undefined ? `/tmp/cl-${uid}` : '/tmp/cl-darwin';
}

function needsDarwinFallbackDir(normalizedTmp: string): boolean {
  return (
    Buffer.byteLength(path.posix.join(normalizedTmp, PROBE_SOCK_NAME), 'utf8') >
    DARWIN_UDS_MAX_PATH_BYTES
  );
}

function canonicalizePosixDir(dirPath: string): string {
  const normalized = dirPath.replace(/\\/g, '/');
  try {
    return realpathSync(normalized).replace(/\\/g, '/');
  } catch {
    return path.posix.normalize(normalized);
  }
}

function verifyOwnedPrivateDir(dirPath: string, expectedUid: number | undefined): boolean {
  try {
    // sync-fs-allow: synchronous UDS directory verification required by HostFilesystemPort contract
    const st = lstatSync(dirPath);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    if (expectedUid !== undefined && st.uid !== expectedUid) return false;
    if (process.platform !== 'win32' && (st.mode & 0o777) !== 0o700) {
      // sync-fs-allow: synchronous UDS directory chmod 0o700 required by HostFilesystemPort contract
      chmodSync(dirPath, 0o700);
    }
    return true;
  } catch {
    return false;
  }
}

function ensureOwnedPrivateDir(dirPath: string, expectedUid: number | undefined): boolean {
  try {
    // sync-fs-allow: synchronous UDS directory creation required by HostFilesystemPort contract
    mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  } catch {
    return false;
  }
  return verifyOwnedPrivateDir(dirPath, expectedUid);
}

function expandActiveSocketKeys(active?: ReadonlySet<string>): Set<string> {
  const keys = new Set<string>();
  if (!active) return keys;
  for (const entry of active) {
    const normalized = path.posix.normalize(entry.replace(/\\/g, '/'));
    keys.add(normalized);
    keys.add(
      path.posix.join(
        canonicalizePosixDir(path.posix.dirname(normalized)),
        path.posix.basename(normalized),
      ),
    );
  }
  return keys;
}

export interface DarwinPlatformAdapterDeps {
  readonly arch?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly tmpDir?: string;
  readonly activeChildGroups?: ActiveChildGroupTracker;
  readonly secretStorageBackend?: SecretStorageBackendPort;
  readonly resolveSessionProxy?: (targetUrl: string) => Promise<string | undefined>;
  readonly psExecFileFn?: DarwinExecFileFn;
  readonly shellAndProxyDeps?: DarwinShellAndProxyDeps;
  readonly keychainAndPathDeps?: DarwinKeychainAndPathDeps;
  readonly visionAndMetalDeps?: DarwinVisionAndMetalDeps;
  readonly fontsDeps?: ListSystemFontsAsyncDeps;
}

export function parseDarwinPsSnapshot(stdout: string): ProcessIdentity[] {
  const out: ProcessIdentity[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    const match = POSIX_PS_LINE_RE.exec(rawLine);
    if (!match) continue;
    const pid = Number.parseInt(match[1]!, 10);
    const parentPid = Number.parseInt(match[2]!, 10);
    if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(parentPid) || parentPid < 0)
      continue;
    const lstartNormalized = match[3]!.trim().replace(/\s+/g, ' ');
    const parsedTime = Date.parse(lstartNormalized);
    const creationIso = Number.isFinite(parsedTime)
      ? new Date(parsedTime).toISOString()
      : lstartNormalized;
    const rawCommand = match[4]!.trim();
    const commandLine = rawCommand.length > 0 ? rawCommand : null;
    const firstToken = commandLine ? (commandLine.split(/\s+/)[0] ?? '') : '';
    const name = firstToken ? path.posix.basename(firstToken) : '';
    out.push({ pid, parentPid, name, commandLine, creationIso });
  }
  return out;
}

export function createDarwinPlatformAdapter(
  deps: DarwinPlatformAdapterDeps = {},
): HostPlatformAdapter {
  const arch = deps.arch ?? process.arch;
  const env = deps.env ?? process.env;
  const homeDir = deps.homeDir ?? env.HOME ?? os.homedir();
  const tmpDir = deps.tmpDir ?? os.tmpdir();
  const childGroups = deps.activeChildGroups ?? defaultActiveChildGroups;
  const shellAndProxyDeps: DarwinShellAndProxyDeps = { env, homeDir, ...deps.shellAndProxyDeps };
  const keychainAndPathDeps: DarwinKeychainAndPathDeps = { ...deps.keychainAndPathDeps };
  const visionAndMetalDeps: DarwinVisionAndMetalDeps = {
    env,
    activeChildGroups: childGroups,
    ...deps.visionAndMetalDeps,
  };

  const runPs: DarwinExecFileFn =
    deps.psExecFileFn ??
    ((file, args, opts) =>
      execFileAsync(file, [...args], {
        encoding: 'utf8',
        timeout: opts.timeout ?? 15_000,
        maxBuffer: opts.maxBuffer ?? 32 * 1024 * 1024,
        env: opts.env,
      }));

  const resolveProxy = (
    targetUrl: string,
    opts?: Parameters<HostPlatformAdapter['shellEnv']['resolveSystemProxy']>[1],
  ) =>
    resolveDarwinSystemProxy(
      targetUrl,
      {
        ...(deps.resolveSessionProxy ? { resolveSessionProxy: deps.resolveSessionProxy } : {}),
        ...opts,
      },
      shellAndProxyDeps,
    );

  return {
    platform: 'darwin',
    arch,
    hostMode: 'desktop-electron',

    process: {
      isDetachedGroupSupported: () => true,
      terminateProcessTree: (
        pid: number,
        opts?: TerminateProcessTreeOptions,
      ): Promise<TerminateProcessTreeResult> =>
        terminateProcessTree(pid, { platform: 'darwin', ...opts }),
      sendGroupSignal: (pid: number, signal: NodeJS.Signals | number): PosixSignalDelivery =>
        sendPosixSignalWithFallback(pid, signal, { detachedGroup: true }),
      snapshotProcesses: async (): Promise<readonly ProcessIdentity[]> => {
        const psEnv = { ...env, LC_ALL: 'C', LANG: 'C' };
        for (const args of [
          ['-axww', '-o', 'pid=', '-o', 'ppid=', '-o', 'lstart=', '-o', 'args='],
          ['-axww', '-o', 'pid=', '-o', 'ppid=', '-o', 'lstart=', '-o', 'comm='],
        ]) {
          try {
            const { stdout } = await runPs('/bin/ps', args, { timeout: 15_000, env: psEnv });
            return parseDarwinPsSnapshot(stdout);
          } catch {
            // Try fallback format.
          }
        }
        return [];
      },
      inspectProcessIdentity: async (
        pid: number,
        opts: InspectProcessIdentityOptions = {},
      ): Promise<LiveProcessIdentity | null> => {
        if (!Number.isSafeInteger(pid) || pid <= 0 || opts.signal?.aborted) return null;
        try {
          const { stdout } = await runPs('/bin/ps', ['-p', String(pid), '-o', 'lstart=,comm='], {
            timeout: Math.max(500, opts.timeoutMs ?? 8_000),
            env: { ...env, LC_ALL: 'C', LANG: 'C' },
            maxBuffer: 256 * 1024,
          });
          const line = stdout.trim();
          const m = /^([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/.exec(
            line,
          );
          if (!m) return null;
          const createTime = m[1]!.trim().replace(/\s+/g, ' ');
          const executablePath = m[2]!.trim();
          return createTime && executablePath ? { pid, executablePath, createTime } : null;
        } catch {
          return null;
        }
      },
      attachProcessGuardian: (opts) => ({
        attached: Promise.resolve({
          attached: false,
          pid: opts.childPid,
          reason: 'not-required-on-darwin',
        }),
        dispose: async () => {},
      }),
      probeProcessIds: async (pids: readonly number[]): Promise<readonly number[]> => {
        const valid = [...new Set(pids.filter((p) => Number.isSafeInteger(p) && p > 0))];
        if (valid.length === 0) return [];
        try {
          const { stdout } = await runPs(
            '/bin/ps',
            ['-p', valid.join(','), '-o', 'pid=', '-o', 'stat=', '-o', 'comm='],
            { timeout: 1_500 },
          );
          const live = new Set<number>();
          for (const rawLine of stdout.split(/\r?\n/)) {
            const m = /^\s*(\d+)\s+(\S+)\s+/.exec(rawLine);
            if (m && !m[2]!.toUpperCase().startsWith('Z')) {
              live.add(Number(m[1]));
            }
          }
          return valid.filter((p) => live.has(p));
        } catch {
          return valid.filter((p) => {
            try {
              process.kill(p, 0);
              return true;
            } catch (e) {
              return (e as NodeJS.ErrnoException)?.code === 'EPERM';
            }
          });
        }
      },
      activeChildGroups: childGroups,
    },

    shellEnv: {
      hydrateProcessPath: (opts) => hydrateDarwinProcessPath(opts, shellAndProxyDeps),
      getHydratedPath: () => getCachedDarwinHydratedPath(env, homeDir),
      resolveSystemProxy: resolveProxy,
      buildCliProxyEnv: async (baseEnv, targetUrl = DEFAULT_PROXY_TARGET_URL) => {
        const resolved = await resolveProxy(targetUrl, { env: baseEnv });
        return buildMergedCliProxyEnv(baseEnv, resolved);
      },
      inspectQuarantine: (filePath) => inspectDarwinQuarantine(filePath, shellAndProxyDeps),
      isolateTmpDir: (dirPath, baseEnv) => isolateTmpDirInEnv(dirPath, baseEnv),
      queryInstalledBrowsers: () => queryDarwinInstalledBrowsers(shellAndProxyDeps),
    },

    filesystem: {
      isCaseInsensitiveVolumeSync: (targetPath) =>
        isDarwinCaseInsensitiveVolumeSync(targetPath, keychainAndPathDeps),
      foldPathForDenyOrKey: (targetPath) => foldPathForDenyOrKey(targetPath, 'darwin'),
      normalizeScopePathForCompare: (targetPath) =>
        normalizePathForAllowCompare(targetPath, {
          platform: 'darwin',
          caseInsensitiveVolume: isDarwinCaseInsensitiveVolumeSync(targetPath, keychainAndPathDeps),
        }),
      ensureExecutableMode: (filePath) => ensurePosixExecutableMode(filePath, keychainAndPathDeps),
      resolveExtractedFileMode: (unixPermissions) => resolvePosixExtractedFileMode(unixPermissions),
      isSystemRootSymlinkAlias: (probe, real) => isDarwinSystemRootSymlinkAlias(probe, real),
      buildBridgeSocketPath: (pipeId) => {
        const hex12 = createHash('sha256').update(pipeId, 'utf8').digest('hex').slice(0, 12);
        const fileName = `closure-${hex12}.sock`;
        const normalizedTmp = tmpDir.replace(/\\/g, '/');
        if (!needsDarwinFallbackDir(normalizedTmp)) {
          return path.posix.join(normalizedTmp, fileName);
        }
        const uid = resolveDarwinUid();
        const fbDir = fallbackDarwinSocketDir(uid);
        const fbPath = path.posix.join(fbDir, fileName);
        if (Buffer.byteLength(fbPath, 'utf8') > DARWIN_UDS_MAX_PATH_BYTES) {
          throw new Error(`darwin-uds-socket-path-too-long:${fbPath}`);
        }
        if (process.platform !== 'win32' && !ensureOwnedPrivateDir(fbDir, uid)) {
          throw new Error(`darwin-uds-socket-dir-unsafe:${fbDir}`);
        }
        return fbPath;
      },
      secureSocketFile: (socketPath) => {
        if (!socketPath) return;
        try {
          // sync-fs-allow: synchronous socket chmod 0o600 required by HostFilesystemPort contract
          const st = lstatSync(socketPath);
          const uid = resolveDarwinUid();
          if (
            !st.isSymbolicLink() &&
            process.platform !== 'win32' &&
            st.isSocket() &&
            (uid === undefined || st.uid === uid)
          ) {
            // sync-fs-allow: synchronous socket chmod 0o600 required by HostFilesystemPort contract
            chmodSync(socketPath, 0o600);
          }
        } catch {
          // Best-effort.
        }
      },
      cleanupSocketFile: (socketPath) => {
        if (!socketPath) return false;
        const normalized = socketPath.replace(/\\/g, '/');
        const base = path.posix.basename(normalized);
        if (!BRIDGE_SOCK_RE.test(base)) return false;
        const uid = resolveDarwinUid();
        const dir = path.posix.dirname(normalized);
        if (
          process.platform !== 'win32' &&
          canonicalizePosixDir(dir) === canonicalizePosixDir(fallbackDarwinSocketDir(uid)) &&
          !verifyOwnedPrivateDir(dir, uid)
        ) {
          return false;
        }
        try {
          // sync-fs-allow: synchronous socket cleanup required by HostFilesystemPort contract
          const st = lstatSync(socketPath);
          if (st.isSymbolicLink() || st.isDirectory()) return false;
          if (process.platform !== 'win32' && !st.isSocket()) return false;
          if (uid !== undefined && st.uid !== uid) return false;
          // sync-fs-allow: synchronous socket cleanup required by HostFilesystemPort contract
          unlinkSync(socketPath);
          return true;
        } catch {
          return false;
        }
      },
      sweepStaleSockets: (active) => {
        const removed: string[] = [];
        const uid = resolveDarwinUid();
        const normalizedTmp = tmpDir.replace(/\\/g, '/');
        const fbDir = fallbackDarwinSocketDir(uid);
        const candidates = needsDarwinFallbackDir(normalizedTmp)
          ? [normalizedTmp, fbDir]
          : [normalizedTmp];
        const seenCanonDirs = new Set<string>();
        const activeKeys = expandActiveSocketKeys(active);
        const canonFbDir = canonicalizePosixDir(fbDir);
        for (const dir of candidates) {
          const canonDir = canonicalizePosixDir(dir);
          if (seenCanonDirs.has(canonDir)) continue;
          seenCanonDirs.add(canonDir);
          if (
            process.platform !== 'win32' &&
            canonDir === canonFbDir &&
            !verifyOwnedPrivateDir(dir, uid)
          ) {
            continue;
          }
          try {
            // sync-fs-allow: synchronous stale socket sweep required by HostFilesystemPort contract
            for (const name of readdirSync(dir)) {
              if (!BRIDGE_SOCK_RE.test(name)) continue;
              const fullPath = path.posix.join(dir, name);
              const canonPath = path.posix.join(canonDir, name);
              if (activeKeys.has(path.posix.normalize(fullPath)) || activeKeys.has(canonPath)) {
                continue;
              }
              try {
                // sync-fs-allow: synchronous stale socket sweep required by HostFilesystemPort contract
                const st = lstatSync(fullPath);
                if (st.isSymbolicLink() || st.isDirectory()) continue;
                if (process.platform !== 'win32' && !st.isSocket()) continue;
                if (uid !== undefined && st.uid !== uid) continue;
                // sync-fs-allow: synchronous stale socket sweep required by HostFilesystemPort contract
                unlinkSync(fullPath);
                removed.push(fullPath);
              } catch {
                // catch-allow: concurrent stale socket removal race is benign during sweep
              }
            }
          } catch {
            // catch-allow: missing or unreadable temp directory yields no stale sockets to sweep
          }
        }
        return removed;
      },
      ensurePrivateDirectoryAcl: (dirPath, opts) =>
        ensurePosixPrivateDirectoryAcl(dirPath, opts, keychainAndPathDeps),
    },

    credentials: {
      probeKeyEncryptionDiagnostics: (opts) =>
        evaluateKeyEncryptionDiagnostics({
          platform: 'darwin',
          defaultBackend: deps.secretStorageBackend,
          options: { env, ...opts },
        }),
      probeExternalCliCredentials: (tool) =>
        probeDarwinExternalCliCredentials(tool, keychainAndPathDeps),
      getSecretStorageBackend: () => deps.secretStorageBackend,
    },

    computeBackend: {
      resolveInferenceRouting: (targetArch) => resolveDarwinInferenceRouting(targetArch ?? arch),
      buildLlamaSpawnEnv: (baseEnv, runtimeRoot) =>
        buildDarwinLlamaSpawnEnv(baseEnv, runtimeRoot, visionAndMetalDeps),
      probeVulkanAvailability: () => ({ available: true, skipped: true }),
      probeNativeOcrCapability: (opts) => probeDarwinVisionOcrCapability(opts, visionAndMetalDeps),
      runNativeOcr: (imagePath, opts) => runDarwinVisionOcr(imagePath, opts, visionAndMetalDeps),
      runNativeOcrBuffer: (bytes, ext, opts) =>
        runDarwinVisionOcrBuffer(bytes, ext, opts, visionAndMetalDeps),
      listSystemFonts: () =>
        listSystemFontsAsync({
          platform: 'darwin',
          homeDir,
          ...deps.fontsDeps,
        }),
    },
  };
}
