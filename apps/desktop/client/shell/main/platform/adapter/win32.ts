/**
 * Windows (`win32`) `HostPlatformAdapter` implementation — ZERO Electron imports.
 *
 * Aggregates process management (taskkill + Job Object + CIM), WinINET system proxy,
 * Windows App Paths browser discovery, case-insensitive path folding, named pipes,
 * Win32 ACL verification, DPAPI diagnostics seam, CUDA/DirectML/CPU inference routing,
 * and WinRT offline OCR.
 */

import {
  foldPathForDenyOrKey,
  normalizePathForAllowCompare,
  terminateProcessTree,
  type ActiveChildGroupTracker,
  type PosixSignalDelivery,
  type TerminateProcessTreeOptions,
  type TerminateProcessTreeResult,
} from '@closure/shared-contracts';
import { activeChildGroups as defaultActiveChildGroups } from '../activeChildGroups';
import { evaluateKeyEncryptionDiagnostics } from './sharedCredentials';
import { buildMergedCliProxyEnv, isolateTmpDirInEnv } from './sharedProxy';
import { listSystemFontsAsync, type ListSystemFontsAsyncDeps } from './sharedSystemFonts';
import type {
  HostPlatformAdapter,
  LocalInferenceRoutingPlan,
  SecretStorageBackendPort,
} from './types';
import {
  ensureWindowsPrivateDirectoryAcl,
  probeWindowsNativeOcrCapability,
  runWindowsNativeOcr,
  runWindowsNativeOcrBuffer,
  type Win32AclAndOcrDeps,
} from './win32/aclAndOcr';
import {
  attachWindowsProcessGuardian,
  inspectWindowsProcessIdentity,
  snapshotWindowsProcesses,
  type Win32ProcessDeps,
} from './win32/processJob';
import {
  queryWindowsInstalledBrowsers,
  resolveWindowsSystemProxy,
  type Win32ProxyAndRegDeps,
} from './win32/proxyAndReg';

export interface Win32PlatformAdapterDeps {
  readonly arch?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly activeChildGroups?: ActiveChildGroupTracker;
  readonly secretStorageBackend?: SecretStorageBackendPort;
  readonly resolveSessionProxy?: (targetUrl: string) => Promise<string | undefined>;
  readonly processDeps?: Win32ProcessDeps;
  readonly proxyAndRegDeps?: Win32ProxyAndRegDeps;
  readonly aclAndOcrDeps?: Win32AclAndOcrDeps;
  readonly fontsDeps?: ListSystemFontsAsyncDeps;
}

const DEFAULT_PROXY_TARGET_URL = 'https://api.openai.com';

export function resolveWin32InferenceRouting(
  arch: string = process.arch,
): LocalInferenceRoutingPlan {
  if (arch === 'arm64') {
    return Object.freeze({
      platform: 'win32',
      arch,
      llamaBackend: 'cpu',
      llamaGpuLayers: 0,
      onnxProviders: Object.freeze(['dml', 'cpu'] as const),
      preferredAccelerators: Object.freeze(['directml', 'cpu'] as const),
      requiredSharedLibGlobs: Object.freeze(['llama*.dll', 'ggml*.dll'] as const),
    });
  }
  return Object.freeze({
    platform: 'win32',
    arch,
    llamaBackend: 'cuda',
    llamaGpuLayers: 99,
    onnxProviders: Object.freeze(['dml', 'cuda', 'cpu'] as const),
    preferredAccelerators: Object.freeze(['cuda', 'directml', 'cpu'] as const),
    requiredSharedLibGlobs: Object.freeze(['llama*.dll', 'ggml*.dll'] as const),
  });
}

export function buildWin32LlamaSpawnEnv(
  baseEnv: NodeJS.ProcessEnv,
  runtimeRoot: string,
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...baseEnv };
  if (runtimeRoot && runtimeRoot.trim()) {
    const existingPath = next.PATH ?? next.Path ?? '';
    next.PATH = existingPath ? `${runtimeRoot};${existingPath}` : runtimeRoot;
  }
  return next;
}

export function createWin32PlatformAdapter(
  deps: Win32PlatformAdapterDeps = {},
): HostPlatformAdapter {
  const arch = deps.arch ?? process.arch;
  const env = deps.env ?? process.env;
  const childGroups = deps.activeChildGroups ?? defaultActiveChildGroups;
  const processDeps: Win32ProcessDeps = { env, ...deps.processDeps };
  const proxyAndRegDeps: Win32ProxyAndRegDeps = { env, ...deps.proxyAndRegDeps };
  const aclAndOcrDeps: Win32AclAndOcrDeps = { env, ...deps.aclAndOcrDeps };

  const resolveProxy = (
    targetUrl: string,
    opts?: Parameters<HostPlatformAdapter['shellEnv']['resolveSystemProxy']>[1],
  ) =>
    resolveWindowsSystemProxy(
      targetUrl,
      {
        ...(deps.resolveSessionProxy ? { resolveSessionProxy: deps.resolveSessionProxy } : {}),
        ...opts,
      },
      proxyAndRegDeps,
    );

  return {
    platform: 'win32',
    arch,
    hostMode: 'desktop-electron',

    process: {
      isDetachedGroupSupported: () => false,
      terminateProcessTree: (
        pid: number,
        opts?: TerminateProcessTreeOptions,
      ): Promise<TerminateProcessTreeResult> =>
        terminateProcessTree(pid, { ...opts, platform: 'win32' }),
      sendGroupSignal: (pid: number, signal: NodeJS.Signals | number): PosixSignalDelivery => {
        if (!Number.isSafeInteger(pid) || pid <= 0) return 'esrch';
        try {
          process.kill(pid, signal);
          return 'single';
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === 'ESRCH') return 'esrch';
          throw err;
        }
      },
      snapshotProcesses: () => snapshotWindowsProcesses(processDeps),
      inspectProcessIdentity: (pid, opts) => inspectWindowsProcessIdentity(pid, opts, processDeps),
      attachProcessGuardian: (opts) => attachWindowsProcessGuardian(opts, processDeps),
      activeChildGroups: childGroups,
    },

    shellEnv: {
      hydrateProcessPath: async () => ({
        hydrated: false,
        path: env.PATH ?? env.Path ?? '',
        addedPathDirs: [],
        hydratedProxyKeys: [],
        timedOut: false,
      }),
      getHydratedPath: () => env.PATH ?? env.Path ?? '',
      resolveSystemProxy: resolveProxy,
      buildCliProxyEnv: async (baseEnv, targetUrl = DEFAULT_PROXY_TARGET_URL) => {
        const resolved = await resolveProxy(targetUrl, { env: baseEnv });
        return buildMergedCliProxyEnv(baseEnv, resolved);
      },
      inspectQuarantine: async () => ({ quarantined: false }),
      isolateTmpDir: (dirPath, baseEnv) => isolateTmpDirInEnv(dirPath, baseEnv),
      queryInstalledBrowsers: () => queryWindowsInstalledBrowsers(proxyAndRegDeps),
    },

    filesystem: {
      isCaseInsensitiveVolumeSync: () => true,
      foldPathForDenyOrKey: (targetPath) => foldPathForDenyOrKey(targetPath, 'win32'),
      normalizeScopePathForCompare: (targetPath) =>
        normalizePathForAllowCompare(targetPath, {
          platform: 'win32',
          caseInsensitiveVolume: true,
        }),
      ensureExecutableMode: () => {
        // No-op on Windows (PE executables do not use POSIX chmod mode bits).
      },
      resolveExtractedFileMode: () => undefined,
      isSystemRootSymlinkAlias: () => false,
      buildBridgeSocketPath: (pipeId) => `\\\\.\\pipe\\closure-${pipeId}`,
      secureSocketFile: () => {
        // Windows named pipe ACLs are managed by the pipe server, not POSIX chmod.
      },
      cleanupSocketFile: () => false,
      sweepStaleSockets: () => [],
      ensurePrivateDirectoryAcl: (dirPath, opts) =>
        ensureWindowsPrivateDirectoryAcl(dirPath, opts, aclAndOcrDeps),
    },

    credentials: {
      probeKeyEncryptionDiagnostics: (opts) =>
        evaluateKeyEncryptionDiagnostics({
          platform: 'win32',
          defaultBackend: deps.secretStorageBackend,
          options: { env, ...opts },
        }),
      probeExternalCliCredentials: async () => null,
      getSecretStorageBackend: () => deps.secretStorageBackend,
    },

    computeBackend: {
      resolveInferenceRouting: (targetArch) => resolveWin32InferenceRouting(targetArch ?? arch),
      buildLlamaSpawnEnv: (baseEnv, runtimeRoot) => buildWin32LlamaSpawnEnv(baseEnv, runtimeRoot),
      probeVulkanAvailability: () => ({ available: true, skipped: true }),
      probeNativeOcrCapability: (opts) => probeWindowsNativeOcrCapability(opts, aclAndOcrDeps),
      runNativeOcr: (imagePath, opts) => runWindowsNativeOcr(imagePath, opts, aclAndOcrDeps),
      runNativeOcrBuffer: (bytes, ext, opts) =>
        runWindowsNativeOcrBuffer(bytes, ext, opts, aclAndOcrDeps),
      listSystemFonts: () =>
        listSystemFontsAsync({
          platform: 'win32',
          windir: env.WINDIR ?? env.SystemRoot ?? 'C:\\Windows',
          localAppData: env.LOCALAPPDATA,
          ...deps.fontsDeps,
        }),
    },
  };
}
