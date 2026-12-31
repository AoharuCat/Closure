/**
 * Lightweight read-only Linux Vulkan availability precheck (zero subprocesses).
 *
 * Inspects standard Vulkan ICD manifest directories (`/usr/share/vulkan/icd.d`,
 * `/etc/vulkan/icd.d`), `VK_ICD_FILENAMES` / `VK_DRIVER_FILES` env overrides,
 * and common multi-arch `libvulkan.so.1` locations before invoking Vulkan-based
 * optional local visual tools (such as `realesrgan-ncnn-vulkan`).
 */

import {
  accessSync,
  constants as fsConstants,
  lstatSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import {
  hasDangerousMacosBundleSegment,
  type VulkanPrecheckReasonCode,
  type VulkanPrecheckStatus,
} from '@closure/shared-contracts';
import { assertNotInternalProjectMetadataPath } from '@closure/shell-core/core/pathGuard';
import {
  validateDarwinHomebrewSymlinkTarget,
  type ValidateManagedToolPathDeps,
} from '@closure/shell-core/platform/macosPath';

export type { VulkanPrecheckReasonCode, VulkanPrecheckStatus };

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
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly icdDirs?: readonly string[];
  readonly libVulkanPaths?: readonly string[];
  readonly readdirSync?: (dirPath: string) => readonly string[];
  readonly statSync?: (filePath: string) => { isFile(): boolean };
  readonly accessSync?: (filePath: string, mode?: number) => void;
}

function isReadableRegularFile(
  filePath: string,
  statFn: (p: string) => { isFile(): boolean },
  accessFn: (p: string, mode?: number) => void,
): boolean {
  if (!filePath || filePath.includes('\0')) return false;
  try {
    const st = statFn(filePath);
    if (!st.isFile()) return false;
    accessFn(filePath, fsConstants.R_OK);
    return true;
  } catch {
    return false;
  }
}

function splitColonPaths(raw: string | undefined): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  return raw
    .split(':')
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
}

/**
 * Pure read-only Linux Vulkan availability precheck.
 * Non-Linux hosts immediately return `{ available: true, skipped: true }`.
 */
export function checkLinuxVulkanPrecheck(deps?: LinuxVulkanPrecheckDeps): VulkanPrecheckStatus {
  const platform = deps?.platform ?? process.platform;
  if (platform !== 'linux') {
    return { available: true, skipped: true };
  }

  const env = deps?.env ?? process.env;
  const icdDirs = deps?.icdDirs ?? DEFAULT_LINUX_VULKAN_ICD_DIRS;
  const baseLibPaths = deps?.libVulkanPaths ?? DEFAULT_LINUX_LIBVULKAN_PATHS;
  const readdirFn = deps?.readdirSync ?? ((p: string) => readdirSync(p));
  const statFn = deps?.statSync ?? ((p: string) => statSync(p));
  const accessFn = deps?.accessSync ?? ((p: string, mode?: number) => accessSync(p, mode));

  const seenIcd = new Set<string>();
  const icdFiles: string[] = [];
  const recordIcd = (candidate: string): void => {
    if (seenIcd.has(candidate)) return;
    if (!isReadableRegularFile(candidate, statFn, accessFn)) return;
    seenIcd.add(candidate);
    icdFiles.push(candidate);
  };

  // 1. Explicit env overrides (`VK_DRIVER_FILES` / `VK_ICD_FILENAMES`, colon-separated readable files)
  for (const envVar of [env.VK_DRIVER_FILES, env.VK_ICD_FILENAMES]) {
    for (const candidate of splitColonPaths(envVar)) {
      recordIcd(candidate);
    }
  }

  // 2. Standard system ICD JSON manifest directories
  for (const dir of icdDirs) {
    let entries: readonly string[];
    try {
      entries = readdirFn(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.toLowerCase().endsWith('.json')) continue;
      recordIcd(path.posix.join(dir, entry));
    }
  }

  // 3. `libvulkan.so.1` availability across LD_LIBRARY_PATH + common multi-arch system paths
  const ldLibCandidates = splitColonPaths(env.LD_LIBRARY_PATH).map((dir) =>
    path.posix.join(dir, 'libvulkan.so.1'),
  );
  let libVulkanPath: string | null = null;
  for (const candidate of [...ldLibCandidates, ...baseLibPaths]) {
    if (isReadableRegularFile(candidate, statFn, accessFn)) {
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

const UNC_OR_DEVICE_PATH_RE = /^(\\\\|\/\/)/;
const RAW_ARCHIVE_EXTS = new Set(['.zip', '.bin', '.7z', '.tar', '.gz', '.tgz', '.rar']);
const LINUX_FORBIDDEN_SYMLINK_TARGET_PREFIXES = ['/etc', '/proc', '/sys', '/dev', '/root'] as const;

export interface OptionalVisualToolPathValidationDeps extends ValidateManagedToolPathDeps {
  readonly accessSync?: (filePath: string, mode?: number) => void;
  readonly hostPlatform?: NodeJS.Platform;
}

export function isAllowedVisualToolExecutableBasename(
  candidates: readonly string[] | undefined,
  filePath: string,
  platform: NodeJS.Platform,
): boolean {
  if (!candidates || candidates.length === 0) return false;
  const rawBase = path.basename(filePath.replace(/\\/g, '/'));
  const cleaned = rawBase
    .trim()
    .replace(/[. ]+$/, '')
    .toLowerCase();
  if (!cleaned || cleaned !== rawBase.toLowerCase()) return false;
  if (platform === 'win32' && !cleaned.endsWith('.exe')) return false;
  if (RAW_ARCHIVE_EXTS.has(path.extname(cleaned).toLowerCase())) return false;
  return candidates.some((c) => c.toLowerCase() === cleaned);
}

/**
 * Low-level cross-platform executable path validator shared by optional local visual tools.
 * Enforces: absolute non-UNC path, no internal project metadata (`.git`/`.closure`/`.orison`),
 * no macOS executable bundle segments, platform-specific symlink & realpath safety, POSIX `X_OK`,
 * and strict executable basename allowlist on both original and resolved real paths.
 */
export function verifyVisualToolExecutableFilePath(
  toolId: string,
  rawPath: string,
  allowedCandidates: readonly string[],
  platform: NodeJS.Platform,
  fsDeps?: OptionalVisualToolPathValidationDeps,
): string {
  const trimmed = typeof rawPath === 'string' ? rawPath.trim() : '';
  const isAbs =
    platform === 'win32'
      ? path.win32.isAbsolute(trimmed)
      : trimmed.startsWith('/') || path.isAbsolute(trimmed);
  if (
    !trimmed ||
    rawPath !== trimmed ||
    trimmed.includes('\0') ||
    !isAbs ||
    UNC_OR_DEVICE_PATH_RE.test(trimmed)
  ) {
    throw new Error('VISUAL_TOOL_CUSTOM_PATH_INVALID: 无效的可执行文件路径。');
  }
  if (hasDangerousMacosBundleSegment(trimmed)) {
    throw new Error(
      `VISUAL_TOOL_CUSTOM_PATH_INVALID: 禁止绑定可执行 Bundle 目录内的路径：${trimmed}`,
    );
  }
  assertNotInternalProjectMetadataPath(trimmed);

  const usePosix = platform !== 'win32' && trimmed.startsWith('/');
  const resolved = usePosix ? path.posix.resolve(trimmed) : path.resolve(trimmed);
  assertNotInternalProjectMetadataPath(resolved);
  if (hasDangerousMacosBundleSegment(resolved)) {
    throw new Error(
      `VISUAL_TOOL_CUSTOM_PATH_INVALID: 禁止绑定可执行 Bundle 目录内的路径：${resolved}`,
    );
  }

  const lsSync = fsDeps?.lstatSync ?? ((p: string) => lstatSync(p));
  const rpSync = fsDeps?.realpathSync ?? ((p: string) => realpathSync(p));
  const acSync = fsDeps?.accessSync ?? ((p: string, mode?: number) => accessSync(p, mode));
  const enforcePosixExecBit = (target: string): void => {
    if (platform === 'win32') return;
    if (!fsDeps?.accessSync && (fsDeps?.hostPlatform ?? process.platform) === 'win32') return;
    try {
      acSync(target, fsConstants.X_OK);
    } catch {
      throw new Error(`VISUAL_TOOL_CUSTOM_PATH_INVALID: 所选文件缺少可执行权限 (X_OK)：${target}`);
    }
  };

  let st: { isSymbolicLink(): boolean; isFile(): boolean };
  try {
    st = lsSync(resolved);
  } catch {
    throw new Error(`VISUAL_TOOL_CUSTOM_PATH_INVALID: 所选文件不存在或不可访问：${resolved}`);
  }

  let realTarget: string;
  if (platform === 'linux') {
    if (resolved.replace(/\\/g, '/').startsWith('/opt/homebrew/') && st.isSymbolicLink()) {
      throw new Error(`VISUAL_TOOL_CUSTOM_PATH_INVALID: 禁止使用非法符号链接：${resolved}`);
    }
    try {
      realTarget = rpSync(resolved);
    } catch {
      throw new Error(`VISUAL_TOOL_CUSTOM_PATH_INVALID: 无法解析真实路径：${resolved}`);
    }
    assertNotInternalProjectMetadataPath(realTarget);
    if (hasDangerousMacosBundleSegment(realTarget)) {
      throw new Error(
        `VISUAL_TOOL_CUSTOM_PATH_INVALID: 软链目标落入受禁 Bundle 目录：${realTarget}`,
      );
    }
    const normReal = realTarget.replace(/\\/g, '/').toLowerCase();
    if (
      st.isSymbolicLink() &&
      LINUX_FORBIDDEN_SYMLINK_TARGET_PREFIXES.some(
        (p) => normReal === p || normReal.startsWith(`${p}/`),
      )
    ) {
      throw new Error(
        `VISUAL_TOOL_CUSTOM_PATH_INVALID: 软链目标越权指向受限系统目录：${realTarget}`,
      );
    }
    let realStat: { isSymbolicLink(): boolean; isFile(): boolean };
    try {
      realStat = lsSync(realTarget);
    } catch {
      throw new Error(`VISUAL_TOOL_CUSTOM_PATH_INVALID: 目标文件不存在：${realTarget}`);
    }
    if (realStat.isSymbolicLink() || !realStat.isFile()) {
      throw new Error(`VISUAL_TOOL_CUSTOM_PATH_INVALID: 目标不是有效常规文件：${realTarget}`);
    }
    enforcePosixExecBit(realTarget);
  } else if (platform === 'darwin') {
    if (st.isSymbolicLink()) {
      try {
        realTarget = validateDarwinHomebrewSymlinkTarget(
          resolved,
          'darwin',
          assertNotInternalProjectMetadataPath,
          fsDeps,
        );
      } catch (err) {
        throw new Error(
          `VISUAL_TOOL_CUSTOM_PATH_INVALID: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } else {
      if (!st.isFile())
        throw new Error(`VISUAL_TOOL_CUSTOM_PATH_INVALID: 所选目标不是常规文件：${resolved}`);
      try {
        realTarget = rpSync(resolved);
      } catch {
        throw new Error(`VISUAL_TOOL_CUSTOM_PATH_INVALID: 无法解析真实路径：${resolved}`);
      }
      assertNotInternalProjectMetadataPath(realTarget);
    }
    if (hasDangerousMacosBundleSegment(realTarget)) {
      throw new Error(
        `VISUAL_TOOL_CUSTOM_PATH_INVALID: 真实目标落入受禁 Bundle 目录：${realTarget}`,
      );
    }
    let realStat: { isSymbolicLink(): boolean; isFile(): boolean };
    try {
      realStat = lsSync(realTarget);
    } catch {
      throw new Error(`VISUAL_TOOL_CUSTOM_PATH_INVALID: 目标文件不存在：${realTarget}`);
    }
    if (realStat.isSymbolicLink() || !realStat.isFile()) {
      throw new Error(`VISUAL_TOOL_CUSTOM_PATH_INVALID: 目标不是有效常规文件：${realTarget}`);
    }
    enforcePosixExecBit(realTarget);
  } else {
    if (st.isSymbolicLink()) {
      throw new Error(
        `VISUAL_TOOL_CUSTOM_PATH_INVALID: Windows 下禁止绑定符号链接作为工具可执行文件：${resolved}`,
      );
    }
    if (!st.isFile())
      throw new Error(`VISUAL_TOOL_CUSTOM_PATH_INVALID: 所选目标不是常规文件：${resolved}`);
    try {
      realTarget = rpSync(resolved);
    } catch {
      realTarget = resolved;
    }
    assertNotInternalProjectMetadataPath(realTarget);
    if (hasDangerousMacosBundleSegment(realTarget)) {
      throw new Error(`VISUAL_TOOL_CUSTOM_PATH_INVALID: 禁止绑定受限目录内的文件：${realTarget}`);
    }
  }

  if (
    !isAllowedVisualToolExecutableBasename(allowedCandidates, resolved, platform) ||
    !isAllowedVisualToolExecutableBasename(allowedCandidates, realTarget, platform)
  ) {
    throw new Error(
      `VISUAL_TOOL_CUSTOM_PATH_INVALID: 所选文件 "${path.basename(realTarget)}" 不在 "${toolId}" 允许的可执行文件名白名单内。`,
    );
  }
  return realTarget;
}
