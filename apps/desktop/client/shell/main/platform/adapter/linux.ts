/**
 * Linux (`linux`) `HostPlatformAdapter` implementation — ZERO Electron imports.
 *
 * Aggregates `/proc` procfs + POSIX PGID process management, login-shell PATH/proxy/CA
 * hydration, KDE `kioslaverc` + GNOME `gsettings` system proxy, XDG UDS sockets
 * (`0o700`/`0o600`, `sun_path <= 104B`), strict libsecret/kwallet Fail-Closed allowlist,
 * Vulkan precheck, ROCm/Vulkan/CPU routing, and Tesseract offline OCR.
 */

import { execFile } from 'node:child_process';
import { chmodSync, existsSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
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
  getCachedLinuxHydratedPath,
  hydrateLinuxProcessPath,
  queryLinuxInstalledBrowsers,
  resolveLinuxSystemProxy,
  type LinuxShellAndProxyDeps,
} from './linux/shellAndProxy';
import {
  buildLinuxBridgeSocketPath,
  cleanupLinuxUdsSocketFile,
  inspectLinuxProcessIdentity,
  secureLinuxUdsSocketFile,
  snapshotLinuxProcesses,
  sweepStaleLinuxUdsSockets,
  type LinuxProcAndUdsDeps,
} from './linux/udsAndProc';
import {
  buildLinuxLlamaSpawnEnv,
  probeLinuxTesseractCapability,
  probeLinuxVulkanAvailability,
  resolveLinuxInferenceRouting,
  runLinuxTesseractOcr,
  runLinuxTesseractOcrBuffer,
  type LinuxVulkanAndOcrDeps,
} from './linux/vulkanAndOcr';
import { evaluateKeyEncryptionDiagnostics } from './sharedCredentials';
import { buildMergedCliProxyEnv, isolateTmpDirInEnv } from './sharedProxy';
import { listSystemFontsAsync, type ListSystemFontsAsyncDeps } from './sharedSystemFonts';
import type {
  HostPlatformAdapter,
  InspectProcessIdentityOptions,
  LiveProcessIdentity,
  PrivateAclOptions,
  ProcessIdentity,
  SecretStorageBackendPort,
} from './types';

const execFileAsync = promisify(execFile);
const DEFAULT_PROXY_TARGET_URL = 'https://api.openai.com';
const POSIX_PS_LINE_RE =
  /^\s*(\d+)\s+(\d+)\s+([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/;

export interface LinuxPlatformAdapterDeps {
  readonly arch?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly activeChildGroups?: ActiveChildGroupTracker;
  readonly secretStorageBackend?: SecretStorageBackendPort;
  readonly resolveSessionProxy?: (targetUrl: string) => Promise<string | undefined>;
  readonly shellAndProxyDeps?: LinuxShellAndProxyDeps;
  readonly procAndUdsDeps?: LinuxProcAndUdsDeps;
  readonly vulkanAndOcrDeps?: LinuxVulkanAndOcrDeps;
  readonly fontsDeps?: ListSystemFontsAsyncDeps;
  readonly existsSyncFn?: (filePath: string) => boolean;
  readonly chmodSyncFn?: (filePath: string, mode: number) => void;
  readonly getUidFn?: () => number | undefined;
}

function parsePosixPsFallback(stdout: string): ProcessIdentity[] {
  const out: ProcessIdentity[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const m = POSIX_PS_LINE_RE.exec(rawLine);
    if (!m) continue;
    const pid = Number.parseInt(m[1]!, 10);
    const parentPid = Number.parseInt(m[2]!, 10);
    if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(parentPid) || parentPid < 0)
      continue;
    const lstart = m[3]!.trim().replace(/\s+/g, ' ');
    const ts = Date.parse(lstart);
    const commandLine = m[4]!.trim() || null;
    const first = commandLine ? (commandLine.split(/\s+/)[0] ?? '') : '';
    out.push({
      pid,
      parentPid,
      name: first ? path.posix.basename(first) : '',
      commandLine,
      creationIso: Number.isFinite(ts) ? new Date(ts).toISOString() : lstart,
    });
  }
  return out;
}

export function createLinuxPlatformAdapter(
  deps: LinuxPlatformAdapterDeps = {},
): HostPlatformAdapter {
  const arch = deps.arch ?? process.arch;
  const env = deps.env ?? process.env;
  const homeDir = deps.homeDir ?? env.HOME ?? os.homedir();
  const childGroups = deps.activeChildGroups ?? defaultActiveChildGroups;

  const shellAndProxyDeps: LinuxShellAndProxyDeps = { env, homeDir, ...deps.shellAndProxyDeps };
  const procAndUdsDeps: LinuxProcAndUdsDeps = { env, ...deps.procAndUdsDeps };
  const vulkanAndOcrDeps: LinuxVulkanAndOcrDeps = {
    env,
    homeDir,
    activeChildGroups: childGroups,
    ...deps.vulkanAndOcrDeps,
  };

  const resolveProxy = (
    targetUrl: string,
    opts?: Parameters<HostPlatformAdapter['shellEnv']['resolveSystemProxy']>[1],
  ) =>
    resolveLinuxSystemProxy(
      targetUrl,
      {
        ...(deps.resolveSessionProxy ? { resolveSessionProxy: deps.resolveSessionProxy } : {}),
        ...opts,
      },
      shellAndProxyDeps,
    );

  return {
    platform: 'linux',
    arch,
    hostMode: 'desktop-electron',

    process: {
      isDetachedGroupSupported: () => true,
      terminateProcessTree: (
        pid: number,
        opts?: TerminateProcessTreeOptions,
      ): Promise<TerminateProcessTreeResult> =>
        terminateProcessTree(pid, { platform: 'linux', ...opts }),
      sendGroupSignal: (pid: number, signal: NodeJS.Signals | number): PosixSignalDelivery =>
        sendPosixSignalWithFallback(pid, signal, { detachedGroup: true }),
      snapshotProcesses: async (): Promise<readonly ProcessIdentity[]> => {
        const fromProc = await snapshotLinuxProcesses(procAndUdsDeps);
        if (fromProc !== null) return fromProc;
        try {
          const { stdout } = await execFileAsync(
            'ps',
            ['-axww', '-o', 'pid=', '-o', 'ppid=', '-o', 'lstart=', '-o', 'args='],
            {
              encoding: 'utf8',
              timeout: 15_000,
              maxBuffer: 32 * 1024 * 1024,
              env: { ...env, LC_ALL: 'C', LANG: 'C' },
            },
          );
          return parsePosixPsFallback(stdout);
        } catch {
          return [];
        }
      },
      inspectProcessIdentity: async (
        pid: number,
        opts: InspectProcessIdentityOptions = {},
      ): Promise<LiveProcessIdentity | null> => {
        const fromProc = await inspectLinuxProcessIdentity(pid, opts, procAndUdsDeps);
        if (fromProc) return fromProc;
        if (!Number.isSafeInteger(pid) || pid <= 0 || opts.signal?.aborted) return null;
        try {
          const { stdout } = await execFileAsync('ps', ['-p', String(pid), '-o', 'lstart=,args='], {
            encoding: 'utf8',
            timeout: Math.max(500, opts.timeoutMs ?? 8_000),
            maxBuffer: 256 * 1024,
            env: { ...env, LC_ALL: 'C', LANG: 'C' },
          });
          const m = /^([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/.exec(
            stdout.trim(),
          );
          if (!m) return null;
          const createTime = m[1]!.trim().replace(/\s+/g, ' ');
          const executablePath = (m[2]!.trim().split(/\s+/)[0] ?? '').trim();
          return createTime && executablePath ? { pid, executablePath, createTime } : null;
        } catch {
          return null;
        }
      },
      attachProcessGuardian: (opts) => ({
        attached: Promise.resolve({
          attached: false,
          pid: opts.childPid,
          reason: 'not-required-on-linux',
        }),
        dispose: async () => {},
      }),
      activeChildGroups: childGroups,
    },

    shellEnv: {
      hydrateProcessPath: (opts) => hydrateLinuxProcessPath(opts, shellAndProxyDeps),
      getHydratedPath: () => getCachedLinuxHydratedPath(env, homeDir),
      resolveSystemProxy: resolveProxy,
      buildCliProxyEnv: async (baseEnv, targetUrl = DEFAULT_PROXY_TARGET_URL) => {
        const resolved = await resolveProxy(targetUrl, { env: baseEnv });
        return buildMergedCliProxyEnv(baseEnv, resolved);
      },
      inspectQuarantine: async () => ({ quarantined: false }),
      isolateTmpDir: (dirPath, baseEnv) => isolateTmpDirInEnv(dirPath, baseEnv),
      queryInstalledBrowsers: () => queryLinuxInstalledBrowsers(shellAndProxyDeps),
    },

    filesystem: {
      isCaseInsensitiveVolumeSync: () => false,
      foldPathForDenyOrKey: (targetPath) => foldPathForDenyOrKey(targetPath, 'linux'),
      normalizeScopePathForCompare: (targetPath) =>
        normalizePathForAllowCompare(targetPath, {
          platform: 'linux',
          caseInsensitiveVolume: false,
        }),
      ensureExecutableMode: (filePath) => {
        if (!filePath.trim()) return;
        // sync-fs-allow: synchronous POSIX chmod 0o755 required by HostFilesystemPort contract
        const existsFn = deps.existsSyncFn ?? existsSync;
        // sync-fs-allow: synchronous POSIX chmod 0o755 required by HostFilesystemPort contract
        const chmodFn = deps.chmodSyncFn ?? chmodSync;
        if (!existsFn(filePath)) return;
        chmodFn(filePath, 0o755);
      },
      resolveExtractedFileMode: (unixPermissions) => {
        if (!Number.isFinite(unixPermissions)) return undefined;
        return (unixPermissions & ~0o7000 & 0o111) !== 0 ? 0o755 : undefined;
      },
      isSystemRootSymlinkAlias: () => false,
      buildBridgeSocketPath: (pipeId) => buildLinuxBridgeSocketPath(pipeId, procAndUdsDeps),
      secureSocketFile: (socketPath) => secureLinuxUdsSocketFile(socketPath),
      cleanupSocketFile: (socketPath) => cleanupLinuxUdsSocketFile(socketPath, procAndUdsDeps),
      sweepStaleSockets: (active) => sweepStaleLinuxUdsSockets(active, procAndUdsDeps),
      ensurePrivateDirectoryAcl: async (dirPath: string, opts: PrivateAclOptions = {}) => {
        if (opts.signal?.aborted) throw new Error('linux-private-acl-aborted');
        const st = await lstat(dirPath);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new Error('linux-private-acl-not-regular-directory');
        }
        const uid = deps.getUidFn ? deps.getUidFn() : process.getuid?.();
        if (typeof uid === 'number' && st.uid !== uid) {
          throw new Error('linux-private-acl-owner-mismatch');
        }
        if ((st.mode & 0o077) !== 0) {
          throw new Error('linux-private-acl-mode-too-permissive');
        }
      },
    },

    credentials: {
      probeKeyEncryptionDiagnostics: (opts) =>
        evaluateKeyEncryptionDiagnostics({
          platform: 'linux',
          defaultBackend: deps.secretStorageBackend,
          options: { env, ...opts },
        }),
      probeExternalCliCredentials: async () => null,
      getSecretStorageBackend: () => deps.secretStorageBackend,
    },

    computeBackend: {
      resolveInferenceRouting: (targetArch) => {
        const vulkan = probeLinuxVulkanAvailability(vulkanAndOcrDeps);
        return resolveLinuxInferenceRouting(targetArch ?? arch, vulkan.available);
      },
      buildLlamaSpawnEnv: (baseEnv, runtimeRoot) =>
        buildLinuxLlamaSpawnEnv(baseEnv, runtimeRoot, env),
      probeVulkanAvailability: () => probeLinuxVulkanAvailability(vulkanAndOcrDeps),
      probeNativeOcrCapability: (opts) => probeLinuxTesseractCapability(opts, vulkanAndOcrDeps),
      runNativeOcr: (imagePath, opts) => runLinuxTesseractOcr(imagePath, opts, vulkanAndOcrDeps),
      runNativeOcrBuffer: (bytes, ext, opts) =>
        runLinuxTesseractOcrBuffer(bytes, ext, opts, vulkanAndOcrDeps),
      listSystemFonts: () =>
        listSystemFontsAsync({
          platform: 'linux',
          homeDir,
          ...deps.fontsDeps,
        }),
    },
  };
}
