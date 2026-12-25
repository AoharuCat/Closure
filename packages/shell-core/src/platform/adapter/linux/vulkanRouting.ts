/**
 * Linux Vulkan ICD / `libvulkan.so.1` read-only precheck, ROCm/Vulkan/CPU inference routing,
 * and `LD_LIBRARY_PATH` `llama-server` spawn env — ZERO Electron imports.
 */

import { accessSync, constants as fsConstants, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import type { VulkanPrecheckReasonCode, VulkanPrecheckStatus } from '@closure/shared-contracts';
import type { LocalInferenceRoutingPlan } from '../types';

export const DEFAULT_LINUX_VULKAN_ICD_DIRS: readonly string[] = Object.freeze([
  '/usr/share/vulkan/icd.d',
  '/etc/vulkan/icd.d',
]);

export const DEFAULT_LINUX_LIBVULKAN_PATHS: readonly string[] = Object.freeze([
  '/usr/lib/x86_64-linux-gnu/libvulkan.so.1',
  '/usr/lib/aarch64-linux-gnu/libvulkan.so.1',
  '/usr/lib64/libvulkan.so.1',
  '/usr/lib/libvulkan.so.1',
  '/lib/x86_64-linux-gnu/libvulkan.so.1',
  '/lib/aarch64-linux-gnu/libvulkan.so.1',
  '/lib64/libvulkan.so.1',
  '/lib/libvulkan.so.1',
  '/run/opengl-driver/lib/libvulkan.so.1',
  '/usr/lib/x86_64-linux-gnu/GL/default/lib/libvulkan.so.1',
]);

export interface LinuxVulkanPrecheckDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly icdDirs?: readonly string[];
  readonly libVulkanPaths?: readonly string[];
  readonly readdirSyncFn?: (dirPath: string) => readonly string[];
  readonly statSyncFn?: (filePath: string) => { isFile(): boolean };
  readonly accessSyncFn?: (filePath: string, mode?: number) => void;
}

function splitColonPaths(raw: string | undefined): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  return raw
    .split(':')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function isReadableRegularFileSync(
  filePath: string,
  statFn: (p: string) => { isFile(): boolean },
  accessFn: (p: string, mode?: number) => void,
): boolean {
  if (!filePath || filePath.includes('\0')) return false;
  try {
    if (!statFn(filePath).isFile()) return false;
    accessFn(filePath, fsConstants.R_OK);
    return true;
  } catch {
    return false;
  }
}

export function probeLinuxVulkanAvailability(
  deps: LinuxVulkanPrecheckDeps = {},
): VulkanPrecheckStatus {
  const env = deps.env ?? process.env;
  const icdDirs = deps.icdDirs ?? DEFAULT_LINUX_VULKAN_ICD_DIRS;
  const baseLibPaths = deps.libVulkanPaths ?? DEFAULT_LINUX_LIBVULKAN_PATHS;
  // sync-fs-allow: synchronous read-only Vulkan ICD precheck required by HostComputeBackendPort
  const readdirFn = deps.readdirSyncFn ?? ((p: string) => readdirSync(p));
  // sync-fs-allow: synchronous read-only Vulkan ICD precheck required by HostComputeBackendPort
  const statFn = deps.statSyncFn ?? ((p: string) => statSync(p));
  // sync-fs-allow: synchronous read-only Vulkan ICD precheck required by HostComputeBackendPort
  const accessFn = deps.accessSyncFn ?? ((p: string, mode?: number) => accessSync(p, mode));

  const seenIcd = new Set<string>();
  const icdFiles: string[] = [];
  const recordIcd = (candidate: string) => {
    if (seenIcd.has(candidate) || !isReadableRegularFileSync(candidate, statFn, accessFn)) return;
    seenIcd.add(candidate);
    icdFiles.push(candidate);
  };

  for (const envVar of [env.VK_DRIVER_FILES, env.VK_ICD_FILENAMES]) {
    for (const candidate of splitColonPaths(envVar)) recordIcd(candidate);
  }
  for (const dir of icdDirs) {
    let entries: readonly string[];
    try {
      entries = readdirFn(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.toLowerCase().endsWith('.json')) recordIcd(path.posix.join(dir, entry));
    }
  }

  const ldLibCandidates = splitColonPaths(env.LD_LIBRARY_PATH).map((dir) =>
    path.posix.join(dir, 'libvulkan.so.1'),
  );
  let libVulkanPath: string | null = null;
  for (const candidate of [...ldLibCandidates, ...baseLibPaths]) {
    if (isReadableRegularFileSync(candidate, statFn, accessFn)) {
      libVulkanPath = candidate;
      break;
    }
  }

  const hasIcd = icdFiles.length > 0;
  const hasLibVulkan = libVulkanPath !== null;
  const available = hasIcd && hasLibVulkan;
  const reasonCode: VulkanPrecheckReasonCode | undefined = available
    ? undefined
    : !hasIcd && !hasLibVulkan
      ? 'missing_both'
      : !hasIcd
        ? 'missing_icd'
        : 'missing_libvulkan';

  return {
    available,
    skipped: false,
    icdFiles,
    hasLibVulkan,
    libVulkanPath,
    ...(reasonCode ? { reasonCode } : {}),
  };
}

export function resolveLinuxInferenceRouting(
  arch: string = process.arch,
  vulkanAvailable = false,
): LocalInferenceRoutingPlan {
  const isArm64 = arch === 'arm64';
  return Object.freeze({
    platform: 'linux',
    arch,
    llamaBackend: vulkanAvailable ? 'vulkan' : 'cpu',
    llamaGpuLayers: vulkanAvailable ? 99 : 0,
    onnxProviders: Object.freeze(isArm64 ? (['cpu'] as const) : (['rocm', 'cuda', 'cpu'] as const)),
    preferredAccelerators: Object.freeze(
      isArm64 ? (['vulkan', 'cpu'] as const) : (['vulkan', 'rocm', 'cuda', 'cpu'] as const),
    ),
    requiredSharedLibGlobs: Object.freeze(['libllama*.so*', 'libggml*.so*'] as const),
  });
}

export function buildLinuxLlamaSpawnEnv(
  baseEnv: NodeJS.ProcessEnv,
  runtimeRoot: string,
  hostEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of ['VK_ICD_FILENAMES', 'VK_DRIVER_FILES', 'XDG_DATA_DIRS', 'XDG_RUNTIME_DIR']) {
    if (next[key] === undefined && hostEnv[key] !== undefined) next[key] = hostEnv[key];
  }
  if (runtimeRoot && runtimeRoot.trim()) {
    const existingLd = next.LD_LIBRARY_PATH ?? hostEnv.LD_LIBRARY_PATH;
    next.LD_LIBRARY_PATH = existingLd ? `${runtimeRoot}:${existingLd}` : runtimeRoot;
  }
  return next;
}
