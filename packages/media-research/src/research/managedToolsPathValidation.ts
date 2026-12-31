import { accessSync, constants as fsConstants, lstatSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ResearchManagedToolId } from '@closure/shared-contracts';
import { assertNotInternalProjectMetadataPath } from '@closure/shell-core/core/pathGuard';
import {
  validateDarwinHomebrewSymlinkTarget,
  type ValidateManagedToolPathDeps,
} from '@closure/shell-core/platform/macosPath';
import { classifyLinuxManagedToolWrapper } from './browser/linuxBrowserSupport';

export const MANAGED_TOOL_SET_PATH_REQUIRES_PICKER_ERROR = 'managed-tool-set-path-requires-picker';

const EXPECTED_TOOL_EXECUTABLE_BASENAMES: Readonly<
  Record<ResearchManagedToolId, ReadonlySet<string>>
> = Object.freeze({
  ffmpeg: new Set(['ffmpeg.exe', 'ffmpeg']),
  ytDlp: new Set([
    'yt-dlp.exe',
    'yt-dlp_x86.exe',
    'yt-dlp_arm64.exe',
    'yt-dlp',
    'yt-dlp_macos',
    'yt-dlp_linux',
    'yt-dlp_linux_aarch64',
  ]),
  whisper: new Set([
    'whisper-cli.exe',
    'whisper-cli',
    'whisper-cpp.exe',
    'whisper-cpp',
    'whisper.exe',
    'whisper',
    'faster-whisper.exe',
    'faster-whisper',
    'faster-whisper-xxl.exe',
    'faster-whisper-xxl',
  ]),
  browser: new Set([
    'chrome.exe',
    'msedge.exe',
    'brave.exe',
    'chromium.exe',
    'vivaldi.exe',
    'google chrome',
    'chromium',
    'microsoft edge',
    'brave browser',
    'arc',
    'vivaldi',
    'google-chrome',
    'google-chrome-stable',
    'chromium-browser',
    'microsoft-edge',
    'microsoft-edge-stable',
    'brave-browser',
    'brave',
    'chrome',
    'msedge',
    'com.google.chrome',
    'org.chromium.chromium',
    'com.microsoft.edge',
    'com.brave.browser',
  ]),
});

const UNC_OR_DEVICE_PATH_RE = /^(\\\\|\/\/)/;

export interface ManagedToolPathValidationFsDeps extends ValidateManagedToolPathDeps {
  accessSync?: (filePath: string, mode?: number) => void;
  hostPlatform?: NodeJS.Platform;
  homedir?: string;
}

export function isAllowedManagedToolExecutableName(
  toolId: ResearchManagedToolId,
  filePath: string,
  platform: NodeJS.Platform,
): boolean {
  const rawBase = path.basename(filePath);
  const cleaned = rawBase
    .trim()
    .replace(/[. ]+$/, '')
    .toLowerCase();
  if (!cleaned || cleaned !== rawBase.toLowerCase()) return false;
  if (platform === 'win32' && !cleaned.endsWith('.exe')) return false;
  return EXPECTED_TOOL_EXECUTABLE_BASENAMES[toolId].has(cleaned);
}

export function assertRawManagedToolPathValid(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (
    !trimmed ||
    rawPath !== trimmed ||
    rawPath.includes('\0') ||
    !path.isAbsolute(trimmed) ||
    UNC_OR_DEVICE_PATH_RE.test(trimmed)
  ) {
    throw new Error('managed-tool-invalid-path: 无效的工具路径');
  }
  return trimmed;
}

export function assertValidManagedToolExecutablePath(
  toolId: ResearchManagedToolId,
  rawPath: string,
  resolved: string,
  platform: NodeJS.Platform,
  fsDeps?: ManagedToolPathValidationFsDeps,
): string {
  const safeRaw = assertRawManagedToolPathValid(rawPath);
  if (
    !resolved ||
    !path.isAbsolute(resolved) ||
    UNC_OR_DEVICE_PATH_RE.test(resolved) ||
    resolved.includes('\0')
  ) {
    throw new Error('managed-tool-invalid-path: 无效的工具路径');
  }
  assertNotInternalProjectMetadataPath(safeRaw);
  assertNotInternalProjectMetadataPath(resolved);
  const rpSync = fsDeps?.realpathSync ?? realpathSync;
  const lsSync = fsDeps?.lstatSync ?? lstatSync;
  const acSync = fsDeps?.accessSync ?? accessSync;
  if (platform === 'linux') {
    const normResolved = resolved.replace(/\\/g, '/');
    try {
      if (normResolved.startsWith('/opt/homebrew/') && lsSync(resolved).isSymbolicLink()) {
        throw new Error(`managed-tool-symlink-forbidden: 所选工具路径不能为符号链接：${resolved}`);
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('managed-tool-symlink-forbidden:'))
        throw err;
    }
    let realTarget: string;
    try {
      realTarget = rpSync(resolved);
    } catch {
      throw new Error(`所选文件不存在或不可用：${resolved}`);
    }
    assertNotInternalProjectMetadataPath(realTarget);
    let targetStat;
    try {
      targetStat = lsSync(realTarget);
    } catch {
      throw new Error(`所选文件不存在或不可用：${realTarget}`);
    }
    if (targetStat.isSymbolicLink() || !targetStat.isFile())
      throw new Error(`所选文件不存在或不是有效普通文件：${realTarget}`);
    if ((fsDeps?.hostPlatform ?? process.platform) === 'linux') {
      try {
        acSync(realTarget, fsConstants.X_OK);
      } catch {
        throw new Error(`managed-tool-not-executable: 所选工具文件缺少可执行权限：${realTarget}`);
      }
    }
    const { snap, flatpak } = classifyLinuxManagedToolWrapper(
      toolId,
      resolved,
      realTarget,
      fsDeps?.homedir ?? os.homedir(),
    );
    if (snap || flatpak) {
      if (
        !isAllowedManagedToolExecutableName(toolId, resolved, platform) &&
        !(flatpak && isAllowedManagedToolExecutableName(toolId, realTarget, platform))
      ) {
        throw new Error(
          `managed-tool-unexpected-executable: 所选文件不是受支持的 ${toolId} 可执行文件 (${path.basename(resolved)})`,
        );
      }
      return resolved;
    }
    if (!isAllowedManagedToolExecutableName(toolId, realTarget, platform))
      throw new Error(
        `managed-tool-unexpected-executable: 所选文件不是受支持的 ${toolId} 可执行文件 (${path.basename(realTarget)})`,
      );
    return realTarget;
  }
  const usePosix = platform !== 'win32' && safeRaw.startsWith('/');
  const normalizedRaw = usePosix ? path.posix.resolve(safeRaw) : path.resolve(safeRaw);
  let effectiveExecutable = resolved;
  for (const candidate of [normalizedRaw, resolved]) {
    let st;
    try {
      st = lsSync(candidate);
    } catch {
      throw new Error(`所选文件不存在或不可用：${candidate}`);
    }
    if (st.isSymbolicLink()) {
      const realTarget = validateDarwinHomebrewSymlinkTarget(
        candidate,
        platform,
        assertNotInternalProjectMetadataPath,
        fsDeps,
      );
      if (candidate === resolved) effectiveExecutable = realTarget;
      continue;
    }
    if (candidate === resolved && !st.isFile())
      throw new Error(`所选文件不存在或不是有效普通文件：${resolved}`);
  }
  if (
    !isAllowedManagedToolExecutableName(toolId, resolved, platform) ||
    !isAllowedManagedToolExecutableName(toolId, effectiveExecutable, platform)
  ) {
    throw new Error(
      `managed-tool-unexpected-executable: 所选文件不是受支持的 ${toolId} 可执行文件 (${path.basename(resolved)})`,
    );
  }
  return resolved;
}
