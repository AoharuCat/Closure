/**
 * macOS (`darwin`) `HostPlatformAdapter` implementation — ZERO Electron imports.
 *
 * Aggregates POSIX PGID & BSD `ps` process management, login-shell + `path_helper` PATH,
 * `scutil --proxy`, Gatekeeper `xattr` quarantine inspection, Keychain CLI probes,
 * zero-write APFS case-sensitivity detection, Metal/CPU routing, and Apple Vision JXA OCR.
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, readdirSync, unlinkSync } from 'node:fs';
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
        return path.posix.join(tmpDir.replace(/\\/g, '/'), `closure-${hex12}.sock`);
      },
      secureSocketFile: (socketPath) => {
        if (!socketPath) return;
        try {
          // sync-fs-allow: synchronous socket chmod 0o600 required by HostFilesystemPort contract
          const st = lstatSync(socketPath);
          if (!st.isSymbolicLink() && process.platform !== 'win32') {
            // sync-fs-allow: synchronous socket chmod 0o600 required by HostFilesystemPort contract
            chmodSync(socketPath, 0o600);
          }
        } catch {
          // Best-effort.
        }
      },
      cleanupSocketFile: (socketPath) => {
        if (!socketPath) return false;
        const base = path.posix.basename(socketPath.replace(/\\/g, '/'));
        if (!BRIDGE_SOCK_RE.test(base)) return false;
        try {
          // sync-fs-allow: synchronous socket cleanup required by HostFilesystemPort contract
          const st = lstatSync(socketPath);
          if (st.isSymbolicLink() || st.isDirectory()) return false;
          // sync-fs-allow: synchronous socket cleanup required by HostFilesystemPort contract
          unlinkSync(socketPath);
          return true;
        } catch {
          return false;
        }
      },
      sweepStaleSockets: (active) => {
        const removed: string[] = [];
        try {
          // sync-fs-allow: synchronous stale socket sweep required by HostFilesystemPort contract
          for (const name of readdirSync(tmpDir)) {
            if (!BRIDGE_SOCK_RE.test(name)) continue;
            const fullPath = path.posix.join(tmpDir.replace(/\\/g, '/'), name);
            if (active?.has(fullPath)) continue;
            try {
              // sync-fs-allow: synchronous stale socket sweep required by HostFilesystemPort contract
              const st = lstatSync(fullPath);
              if (st.isSymbolicLink() || st.isDirectory()) continue;
              // sync-fs-allow: synchronous stale socket sweep required by HostFilesystemPort contract
              unlinkSync(fullPath);
              removed.push(fullPath);
            } catch {
              // Ignore raced removals.
            }
          }
        } catch {
          // tmpDir unreadable.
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
