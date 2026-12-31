/**
 * On-Demand Optional Local Visual Tool Downloader & Auto-Mosaics External Hook Config.
 * Extracted from `visualPipelineService.ts` to keep module size under the god-file ceiling
 * while preserving 100% re-export compatibility from `visualPipelineService.ts`.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  OPTIONAL_LOCAL_VISUAL_TOOL_REGISTRY_META,
  optionalLocalVisualToolDescriptorSchema,
  type OptionalLocalVisualToolCalibrationStatus,
  type OptionalLocalVisualToolDescriptor,
  type OptionalLocalVisualToolId,
  type OptionalLocalVisualToolOsPlatform,
  type OptionalLocalVisualToolRegistryMeta,
  type OptionalLocalVisualToolStatus,
  type VulkanPrecheckStatus,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { isStrictlyInside } from '@closure/shell-core/core/pathGuard';
import { ensurePosixExecutableMode } from '@closure/shell-core/platform/macosPath';
import { assertPublicHttpUrl } from '@closure/shell-core/research/netGuard';
import {
  GITHUB_RELEASE_REDIRECT_DOMAINS,
  HF_TRUSTED_DOWNLOAD_DOMAINS,
  expandHfMirrorUrls,
} from '@closure/shell-core/tools/artifactMirrors';
import { atomicSwapDirectorySync } from '@closure/shell-core/tools/atomicDirSwap';
import {
  ArtifactIntegrityError,
  ArtifactSecurityError,
  downloadVerifiedArtifactToFile,
  extractVerifiedZipArchive,
  isHostnameAllowed,
  type ArtifactFetchFn,
  type ArtifactUrlGuard,
} from '@closure/shell-core/tools/verifiedArtifactDownloader';
import {
  checkLinuxVulkanPrecheck,
  isAllowedVisualToolExecutableBasename,
  verifyVisualToolExecutableFilePath,
  type LinuxVulkanPrecheckDeps,
  type OptionalVisualToolPathValidationDeps,
} from './linuxVulkanPrecheck';
export type { OptionalVisualToolPathValidationDeps } from './linuxVulkanPrecheck';

export class VisualPipelineError extends Error {
  constructor(
    readonly code:
      | 'VISUAL_PIPELINE_AUTHOR_ACTION_REQUIRED'
      | 'VISUAL_PIPELINE_PROPOSAL_NOT_FOUND'
      | 'VISUAL_PIPELINE_JOB_NOT_FOUND'
      | 'VISUAL_PIPELINE_MAX_IMAGES_EXCEEDED'
      | 'VISUAL_PIPELINE_UNKNOWN_REQUIRES_RECONCILE'
      | 'VISUAL_PIPELINE_INVALID_TRANSITION'
      | 'VISUAL_PIPELINE_INVALID_PROMPT'
      | 'VISUAL_PIPELINE_UNSUPPORTED_OPERATION'
      | 'VISUAL_EXECUTOR_NOT_CONFIGURED'
      | 'VISUAL_PROVIDER_NOT_CONFIGURED'
      | 'VISUAL_TOOL_CONFIRMATION_REQUIRED'
      | 'VISUAL_TOOL_PLATFORM_UNSUPPORTED'
      | 'VISUAL_TOOL_CHECKSUM_NOT_CALIBRATED'
      | 'VISUAL_TOOL_SHA256_MISMATCH'
      | 'VISUAL_TOOL_EXTRACT_FAILED'
      | 'VISUAL_TOOL_DOWNLOAD_FAILED'
      | 'VISUAL_TOOL_DOWNLOAD_ABORTED'
      | 'VISUAL_TOOL_CUSTOM_PATH_INVALID'
      | 'VISUAL_TOOL_UNSUPPORTED_PICK_PATH',
    message: string,
  ) {
    super(message);
    this.name = 'VisualPipelineError';
  }
}

export type VisualToolFetchImpl = (
  url: string,
  init?: RequestInit,
) => Promise<
  | Response
  | {
      ok: boolean;
      status: number;
      statusText?: string;
      headers?: { get(name: string): string | null };
      body?: ReadableStream<Uint8Array> | null;
      arrayBuffer(): Promise<ArrayBuffer>;
    }
>;

export interface OptionalLocalVisualToolPlatformArtifactSpec {
  readonly pinnedDownloadUrl: string;
  readonly pinnedSha256: string | null;
  readonly checksumCalibrated: boolean;
  readonly archiveFormat: 'zip' | 'single_file';
}

export interface OptionalLocalVisualToolPolicy {
  readonly toolId: OptionalLocalVisualToolId;
  readonly allowedDomains: readonly string[];
  readonly allowedPathPrefixes: readonly string[];
  readonly maxBytes: number;
  readonly pinnedVersion: string;
  readonly pinnedDownloadUrl: string;
  /** Pinned SHA-256 digest (null until calibrated from official release artifacts; fail-closed). */
  readonly pinnedSha256: string | null;
  readonly archiveFormat: 'zip' | 'single_file';
  readonly supportedPlatforms: readonly OptionalLocalVisualToolOsPlatform[];
  readonly platformArtifacts: Readonly<
    Partial<Record<NodeJS.Platform, OptionalLocalVisualToolPlatformArtifactSpec>>
  >;
  readonly requiresVulkanOnLinux?: boolean;
  readonly executableCandidates?: Readonly<{
    readonly win32: readonly string[];
    readonly posix: readonly string[];
  }>;
}

export interface TrustedVisualToolManifestOverride {
  readonly version?: string;
  readonly downloadUrl: string;
  readonly sha256: string | null;
}

export const OPTIONAL_LOCAL_VISUAL_TOOL_REDIRECT_DOMAINS: readonly string[] = Object.freeze([
  ...new Set(['github.com', ...GITHUB_RELEASE_REDIRECT_DOMAINS, ...HF_TRUSTED_DOWNLOAD_DOMAINS]),
]);

export const OPTIONAL_LOCAL_VISUAL_TOOL_MAX_BYTES = 512 * 1024 * 1024;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const RAW_ARCHIVE_OR_BLOB_EXTS = new Set(['.zip', '.bin', '.7z', '.tar', '.gz', '.tgz', '.rar']);
const ZIP_SECURITY_ERROR_CODES = new Set([
  'zip-invalid-archive',
  'zip-unsafe-path',
  'zip-symlink-blocked',
  'zip-bounds-exceeded',
]);
const ALL_THREE_PLATFORMS: readonly OptionalLocalVisualToolOsPlatform[] = Object.freeze([
  'win32',
  'darwin',
  'linux',
]);
const WIN32_ONLY_PLATFORMS: readonly OptionalLocalVisualToolOsPlatform[] = Object.freeze(['win32']);
const CUSTOM_PATHS_FILE_NAME = 'custom-tool-paths.json';

function sharedOnnxArtifacts(
  pinnedDownloadUrl: string,
): Readonly<Partial<Record<NodeJS.Platform, OptionalLocalVisualToolPlatformArtifactSpec>>> {
  const entry = Object.freeze({
    pinnedDownloadUrl,
    pinnedSha256: null,
    checksumCalibrated: false,
    archiveFormat: 'single_file' as const,
  });
  return Object.freeze({ win32: entry, darwin: entry, linux: entry });
}

export const OPTIONAL_LOCAL_VISUAL_TOOL_CATALOG: Readonly<
  Record<OptionalLocalVisualToolId, OptionalLocalVisualToolPolicy>
> = Object.freeze({
  realesrgan_ncnn_vulkan: {
    toolId: 'realesrgan_ncnn_vulkan',
    allowedDomains: ['github.com'],
    allowedPathPrefixes: ['/xinntao/Real-ESRGAN/releases/'],
    maxBytes: 128 * 1024 * 1024,
    pinnedVersion: 'v0.2.5.0',
    pinnedDownloadUrl:
      'https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesrgan-ncnn-vulkan-20220424-windows.zip',
    pinnedSha256: null,
    archiveFormat: 'zip',
    supportedPlatforms: ALL_THREE_PLATFORMS,
    requiresVulkanOnLinux: true,
    platformArtifacts: Object.freeze({
      win32: Object.freeze({
        pinnedDownloadUrl:
          'https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesrgan-ncnn-vulkan-20220424-windows.zip',
        pinnedSha256: null,
        checksumCalibrated: false,
        archiveFormat: 'zip' as const,
      }),
      darwin: Object.freeze({
        pinnedDownloadUrl:
          'https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesrgan-ncnn-vulkan-20220424-macos.zip',
        pinnedSha256: null,
        checksumCalibrated: false,
        archiveFormat: 'zip' as const,
      }),
      linux: Object.freeze({
        pinnedDownloadUrl:
          'https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesrgan-ncnn-vulkan-20220424-ubuntu.zip',
        pinnedSha256: null,
        checksumCalibrated: false,
        archiveFormat: 'zip' as const,
      }),
    }),
    executableCandidates: {
      win32: ['realesrgan-ncnn-vulkan.exe'],
      posix: ['realesrgan-ncnn-vulkan'],
    },
  },
  waifu2x_caffe: {
    toolId: 'waifu2x_caffe',
    allowedDomains: ['github.com'],
    allowedPathPrefixes: ['/lltcggie/waifu2x-caffe/releases/'],
    maxBytes: 160 * 1024 * 1024,
    pinnedVersion: '1.2.0.4',
    pinnedDownloadUrl:
      'https://github.com/lltcggie/waifu2x-caffe/releases/download/1.2.0.4/waifu2x-caffe.zip',
    pinnedSha256: null,
    archiveFormat: 'zip',
    supportedPlatforms: WIN32_ONLY_PLATFORMS,
    platformArtifacts: Object.freeze({
      win32: Object.freeze({
        pinnedDownloadUrl:
          'https://github.com/lltcggie/waifu2x-caffe/releases/download/1.2.0.4/waifu2x-caffe.zip',
        pinnedSha256: null,
        checksumCalibrated: false,
        archiveFormat: 'zip' as const,
      }),
    }),
    executableCandidates: {
      win32: ['waifu2x-caffe-cui.exe', 'waifu2x-caffe.exe'],
      posix: ['waifu2x-caffe-cui', 'waifu2x-caffe'],
    },
  },
  camie_tagger_v2: {
    toolId: 'camie_tagger_v2',
    allowedDomains: ['huggingface.co', 'hf-mirror.com', 'github.com'],
    allowedPathPrefixes: ['/Camais03/camie-tagger-v2/', '/Camais03/camie-tagger/releases/'],
    maxBytes: 512 * 1024 * 1024,
    pinnedVersion: 'v2.0',
    pinnedDownloadUrl:
      'https://huggingface.co/Camais03/camie-tagger-v2/resolve/main/camie-tagger-v2.onnx',
    pinnedSha256: null,
    archiveFormat: 'single_file',
    supportedPlatforms: ALL_THREE_PLATFORMS,
    platformArtifacts: sharedOnnxArtifacts(
      'https://huggingface.co/Camais03/camie-tagger-v2/resolve/main/camie-tagger-v2.onnx',
    ),
  },
  joytag: {
    toolId: 'joytag',
    allowedDomains: ['huggingface.co', 'hf-mirror.com'],
    allowedPathPrefixes: ['/fancyfeast/joytag/'],
    maxBytes: 512 * 1024 * 1024,
    pinnedVersion: 'v1.0',
    pinnedDownloadUrl: 'https://huggingface.co/fancyfeast/joytag/resolve/main/model.onnx',
    pinnedSha256: null,
    archiveFormat: 'single_file',
    supportedPlatforms: ALL_THREE_PLATFORMS,
    platformArtifacts: sharedOnnxArtifacts(
      'https://huggingface.co/fancyfeast/joytag/resolve/main/model.onnx',
    ),
  },
  wd14_tagger: {
    toolId: 'wd14_tagger',
    allowedDomains: ['huggingface.co', 'hf-mirror.com'],
    allowedPathPrefixes: ['/SmilingWolf/'],
    maxBytes: 512 * 1024 * 1024,
    pinnedVersion: 'v3.0',
    pinnedDownloadUrl:
      'https://huggingface.co/SmilingWolf/wd-eva02-large-tagger-v3/resolve/main/model.onnx',
    pinnedSha256: null,
    archiveFormat: 'single_file',
    supportedPlatforms: ALL_THREE_PLATFORMS,
    platformArtifacts: sharedOnnxArtifacts(
      'https://huggingface.co/SmilingWolf/wd-eva02-large-tagger-v3/resolve/main/model.onnx',
    ),
  },
  florence_2: {
    toolId: 'florence_2',
    allowedDomains: ['huggingface.co', 'hf-mirror.com'],
    allowedPathPrefixes: ['/microsoft/Florence-2-'],
    maxBytes: 512 * 1024 * 1024,
    pinnedVersion: 'base-ft',
    pinnedDownloadUrl:
      'https://huggingface.co/microsoft/Florence-2-base-ft/resolve/main/onnx/encoder_model.onnx',
    pinnedSha256: null,
    archiveFormat: 'single_file',
    supportedPlatforms: ALL_THREE_PLATFORMS,
    platformArtifacts: sharedOnnxArtifacts(
      'https://huggingface.co/microsoft/Florence-2-base-ft/resolve/main/onnx/encoder_model.onnx',
    ),
  },
});

export interface OptionalLocalVisualToolPlatformArtifact {
  readonly downloadUrl: string | null;
  readonly sha256: string | null;
  readonly checksumCalibrated: boolean;
  readonly platformUnsupported: boolean;
  readonly archiveFormat?: 'zip' | 'single_file';
  readonly unsupportedReason?: string;
}

function formatUnsupportedReason(
  toolId: OptionalLocalVisualToolId,
  platform: NodeJS.Platform,
): string {
  if (toolId === 'waifu2x_caffe') {
    if (platform === 'darwin')
      return 'waifu2x_caffe requires Windows CUDA/cuDNN and is unsupported on macOS (darwin)';
    if (platform === 'linux')
      return 'waifu2x_caffe requires Windows CUDA/cuDNN and is unsupported on Linux';
  }
  return `${toolId} is unsupported on platform "${platform}"`;
}

function buildMatrixEntry(
  policy: OptionalLocalVisualToolPolicy,
  platform: OptionalLocalVisualToolOsPlatform,
): OptionalLocalVisualToolPlatformArtifact {
  if (!policy.supportedPlatforms.includes(platform)) {
    return Object.freeze({
      downloadUrl: null,
      sha256: null,
      checksumCalibrated: false,
      platformUnsupported: true,
      unsupportedReason: formatUnsupportedReason(policy.toolId, platform),
    });
  }
  const spec = policy.platformArtifacts[platform];
  const sha = spec?.pinnedSha256 ?? policy.pinnedSha256;
  const calibrated = Boolean(
    spec
      ? spec.checksumCalibrated && sha && SHA256_HEX_RE.test(sha)
      : sha && SHA256_HEX_RE.test(sha),
  );
  return Object.freeze({
    downloadUrl: spec?.pinnedDownloadUrl ?? policy.pinnedDownloadUrl,
    sha256: calibrated ? sha : null,
    checksumCalibrated: calibrated,
    platformUnsupported: false,
    archiveFormat: spec?.archiveFormat ?? policy.archiveFormat,
  });
}

export const OPTIONAL_LOCAL_VISUAL_TOOL_PLATFORM_MATRIX: Readonly<
  Partial<
    Record<
      OptionalLocalVisualToolId,
      Readonly<Partial<Record<NodeJS.Platform, OptionalLocalVisualToolPlatformArtifact>>>
    >
  >
> = Object.freeze({
  realesrgan_ncnn_vulkan: Object.freeze({
    win32: buildMatrixEntry(OPTIONAL_LOCAL_VISUAL_TOOL_CATALOG.realesrgan_ncnn_vulkan, 'win32'),
    darwin: buildMatrixEntry(OPTIONAL_LOCAL_VISUAL_TOOL_CATALOG.realesrgan_ncnn_vulkan, 'darwin'),
    linux: buildMatrixEntry(OPTIONAL_LOCAL_VISUAL_TOOL_CATALOG.realesrgan_ncnn_vulkan, 'linux'),
  }),
  waifu2x_caffe: Object.freeze({
    win32: buildMatrixEntry(OPTIONAL_LOCAL_VISUAL_TOOL_CATALOG.waifu2x_caffe, 'win32'),
    darwin: buildMatrixEntry(OPTIONAL_LOCAL_VISUAL_TOOL_CATALOG.waifu2x_caffe, 'darwin'),
    linux: buildMatrixEntry(OPTIONAL_LOCAL_VISUAL_TOOL_CATALOG.waifu2x_caffe, 'linux'),
  }),
});

export function resolveOptionalVisualToolPlatformSpec(
  toolId: OptionalLocalVisualToolId,
  platform: NodeJS.Platform = process.platform,
): OptionalLocalVisualToolPlatformArtifact {
  const policy = OPTIONAL_LOCAL_VISUAL_TOOL_CATALOG[toolId];
  if (!policy)
    return {
      downloadUrl: null,
      sha256: null,
      checksumCalibrated: false,
      platformUnsupported: true,
      unsupportedReason: `Unknown tool "${toolId}"`,
    };
  if (!policy.supportedPlatforms.includes(platform as OptionalLocalVisualToolOsPlatform)) {
    return {
      downloadUrl: null,
      sha256: null,
      checksumCalibrated: false,
      platformUnsupported: true,
      unsupportedReason: formatUnsupportedReason(toolId, platform),
    };
  }
  const matrixHit = OPTIONAL_LOCAL_VISUAL_TOOL_PLATFORM_MATRIX[toolId]?.[platform];
  if (matrixHit) return matrixHit;
  const artifact = policy.platformArtifacts[platform];
  const sha = artifact?.pinnedSha256 ?? policy.pinnedSha256;
  const calibrated = Boolean(
    (artifact ? artifact.checksumCalibrated : true) && sha && SHA256_HEX_RE.test(sha),
  );
  return {
    downloadUrl: artifact?.pinnedDownloadUrl ?? policy.pinnedDownloadUrl,
    sha256: calibrated ? sha : null,
    checksumCalibrated: calibrated,
    platformUnsupported: false,
    archiveFormat: artifact?.archiveFormat ?? policy.archiveFormat,
  };
}

export function isUnextractedArchiveOrBlobPath(filePath: string): boolean {
  return RAW_ARCHIVE_OR_BLOB_EXTS.has(path.extname(filePath).toLowerCase());
}

export function isAllowedOptionalVisualToolExecutableName(
  toolId: OptionalLocalVisualToolId,
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const policy = OPTIONAL_LOCAL_VISUAL_TOOL_CATALOG[toolId];
  const candidates =
    platform === 'win32'
      ? policy?.executableCandidates?.win32
      : policy?.executableCandidates?.posix;
  return isAllowedVisualToolExecutableBasename(candidates, filePath, platform);
}

export function validateOptionalVisualToolExecutablePath(
  toolId: OptionalLocalVisualToolId,
  rawPath: string,
  platform: NodeJS.Platform = process.platform,
  fsDeps?: OptionalVisualToolPathValidationDeps,
): string {
  const policy = OPTIONAL_LOCAL_VISUAL_TOOL_CATALOG[toolId];
  if (!policy)
    throw new VisualPipelineError(
      'VISUAL_TOOL_CUSTOM_PATH_INVALID',
      `Unknown visual tool "${toolId}".`,
    );
  const platformSpec = resolveOptionalVisualToolPlatformSpec(toolId, platform);
  if (platformSpec.platformUnsupported) {
    throw new VisualPipelineError(
      'VISUAL_TOOL_PLATFORM_UNSUPPORTED',
      `VISUAL_TOOL_PLATFORM_UNSUPPORTED: ${platformSpec.unsupportedReason ?? `unsupported on ${platform}`}`,
    );
  }
  if (!policy.executableCandidates) {
    throw new VisualPipelineError(
      'VISUAL_TOOL_UNSUPPORTED_PICK_PATH',
      `VISUAL_TOOL_UNSUPPORTED_PICK_PATH: Tool "${toolId}" uses ONNX weights rather than a custom executable binary.`,
    );
  }
  const allowedCandidates =
    platform === 'win32' ? policy.executableCandidates.win32 : policy.executableCandidates.posix;
  try {
    return verifyVisualToolExecutableFilePath(toolId, rawPath, allowedCandidates, platform, fsDeps);
  } catch (err) {
    if (err instanceof VisualPipelineError) throw err;
    throw new VisualPipelineError(
      'VISUAL_TOOL_CUSTOM_PATH_INVALID',
      err instanceof Error ? err.message : String(err),
    );
  }
}

function hasZipLocalHeaderMagic(filePath: string): boolean {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const header = Buffer.alloc(4);
    const bytesRead = fs.readSync(fd, header, 0, 4, 0);
    return (
      bytesRead >= 4 &&
      header[0] === 0x50 &&
      header[1] === 0x4b &&
      header[2] === 0x03 &&
      header[3] === 0x04
    );
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

function isZipDownloadTarget(policy: OptionalLocalVisualToolPolicy, rawUrl: string): boolean {
  if (policy.archiveFormat === 'zip') return true;
  try {
    return new URL(rawUrl).pathname.toLowerCase().endsWith('.zip');
  } catch {
    return rawUrl.toLowerCase().endsWith('.zip');
  }
}

function normalizeSafeRelPath(relPath: string): string | null {
  if (typeof relPath !== 'string') return null;
  const trimmed = relPath.trim().replace(/\\/g, '/');
  if (!trimmed || trimmed.includes('\0') || trimmed.startsWith('/') || /^[a-zA-Z]:/.test(trimmed))
    return null;
  const segments = trimmed.split('/').filter(Boolean);
  return segments.length === 0 || segments.some((seg) => seg === '.' || seg === '..')
    ? null
    : segments.join('/');
}

function resolveRegularFileStrictlyInside(
  baseDir: string,
  relPath: string,
): { absPath: string; relPath: string; stat: fs.Stats } | null {
  const safeRel = normalizeSafeRelPath(relPath);
  if (!safeRel) return null;
  const candidate = path.resolve(baseDir, safeRel);
  if (!isStrictlyInside(baseDir, candidate)) return null;
  try {
    const stat = fs.lstatSync(candidate);
    return !stat.isSymbolicLink() && stat.isFile()
      ? { absPath: candidate, relPath: safeRel, stat }
      : null;
  } catch {
    return null;
  }
}

function findExtractedExecutable(
  extractRoot: string,
  policy: OptionalLocalVisualToolPolicy,
  platform: NodeJS.Platform,
): string | null {
  const candidates =
    platform === 'win32' ? policy.executableCandidates?.win32 : policy.executableCandidates?.posix;
  if (!candidates || candidates.length === 0) return null;
  const lowerCandidates = candidates.map((c) => c.toLowerCase());
  const queue: Array<{ dir: string; depth: number }> = [{ dir: extractRoot, depth: 0 }];
  let best: { absPath: string; rank: number; depth: number } | null = null;
  let visitedDirs = 0;
  while (queue.length > 0 && visitedDirs < 512) {
    const current = queue.shift()!;
    visitedDirs += 1;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const fullPath = path.join(current.dir, entry.name);
      if (!isStrictlyInside(extractRoot, fullPath)) continue;
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(fullPath);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        if (current.depth < 8) queue.push({ dir: fullPath, depth: current.depth + 1 });
        continue;
      }
      if (!stat.isFile()) continue;
      const rank = lowerCandidates.indexOf(entry.name.toLowerCase());
      if (
        rank === -1 ||
        isUnextractedArchiveOrBlobPath(fullPath) ||
        hasZipLocalHeaderMagic(fullPath)
      )
        continue;
      if (
        !best ||
        rank < best.rank ||
        (rank === best.rank && current.depth < best.depth) ||
        (rank === best.rank &&
          current.depth === best.depth &&
          fullPath.localeCompare(best.absPath) < 0)
      ) {
        best = { absPath: fullPath, rank, depth: current.depth };
      }
    }
  }
  return best?.absPath ?? null;
}

export type ResolvedUpscalerExecutableResult =
  | {
      readonly ok: true;
      readonly executablePath: string;
      readonly executableRelPath: string;
      readonly extractedDir: string | null;
    }
  | {
      readonly ok: false;
      readonly reason:
        | 'manifest_missing'
        | 'unsafe_path'
        | 'reinstall_required_raw_archive'
        | 'executable_missing';
      readonly detail: string;
    };

export function applyExtractedPosixModes(
  extractRoot: string,
  foundExecAbs: string | null,
  platform: NodeJS.Platform,
  chmodFn?: (p: string, mode: number) => void,
): string[] {
  if (platform === 'win32') return [];
  const deps = chmodFn ? { chmodSync: chmodFn } : undefined;
  const updated: string[] = [];
  if (foundExecAbs) {
    try {
      ensurePosixExecutableMode(foundExecAbs, platform, deps);
      updated.push(foundExecAbs);
    } catch {
      /* best-effort */
    }
  }
  const queue: Array<{ dir: string; depth: number }> = [{ dir: extractRoot, depth: 0 }];
  let visited = 0;
  while (queue.length > 0 && visited < 512) {
    const cur = queue.shift()!;
    visited += 1;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const fullPath = path.join(cur.dir, entry.name);
      if (!isStrictlyInside(extractRoot, fullPath)) continue;
      let st: fs.Stats;
      try {
        st = fs.lstatSync(fullPath);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (cur.depth < 8) queue.push({ dir: fullPath, depth: cur.depth + 1 });
        continue;
      }
      if (st.isFile() && /\.(dylib|so)$/i.test(entry.name)) {
        try {
          ensurePosixExecutableMode(fullPath, platform, deps);
          updated.push(fullPath);
        } catch {
          /* best-effort */
        }
      }
    }
  }
  return updated;
}

export function resolveInstalledUpscalerExecutable(
  toolDir: string,
  toolId: OptionalLocalVisualToolId,
  platform: NodeJS.Platform = process.platform,
): ResolvedUpscalerExecutableResult {
  const manifestPath = path.join(toolDir, 'tool-manifest.json');
  if (!fs.existsSync(manifestPath))
    return { ok: false, reason: 'manifest_missing', detail: 'tool-manifest.json not found' };
  let manifest: InstalledToolManifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as InstalledToolManifest;
  } catch {
    return { ok: false, reason: 'manifest_missing', detail: 'tool-manifest.json is malformed' };
  }
  if (manifest.toolId !== toolId || !SHA256_HEX_RE.test(manifest.verifiedSha256 ?? '')) {
    return {
      ok: false,
      reason: 'manifest_missing',
      detail: 'tool-manifest.json failed integrity fields',
    };
  }
  const rawCandidate =
    typeof manifest.executableRelPath === 'string' && manifest.executableRelPath.trim().length > 0
      ? manifest.executableRelPath
      : manifest.fileName;
  if (typeof rawCandidate !== 'string' || rawCandidate.trim().length === 0)
    return {
      ok: false,
      reason: 'executable_missing',
      detail: 'manifest declares no executable path',
    };
  const safeRel = normalizeSafeRelPath(rawCandidate);
  if (!safeRel)
    return { ok: false, reason: 'unsafe_path', detail: `invalid relative path "${rawCandidate}"` };
  const candidateAbs = path.resolve(toolDir, safeRel);
  if (!isStrictlyInside(toolDir, candidateAbs))
    return {
      ok: false,
      reason: 'unsafe_path',
      detail: `path escapes tool directory: "${rawCandidate}"`,
    };
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(candidateAbs);
  } catch {
    return { ok: false, reason: 'executable_missing', detail: `file does not exist: "${safeRel}"` };
  }
  if (stat.isSymbolicLink())
    return {
      ok: false,
      reason: 'unsafe_path',
      detail: `symbolic link executable is forbidden: "${safeRel}"`,
    };
  if (!stat.isFile())
    return {
      ok: false,
      reason: 'executable_missing',
      detail: `target is not a regular file: "${safeRel}"`,
    };
  if (isUnextractedArchiveOrBlobPath(candidateAbs) || hasZipLocalHeaderMagic(candidateAbs)) {
    return {
      ok: false,
      reason: 'reinstall_required_raw_archive',
      detail: `legacy unextracted archive "${safeRel}" cannot be executed directly`,
    };
  }
  if (platform !== 'win32' && process.platform !== 'win32' && (stat.mode & 0o111) === 0) {
    return {
      ok: false,
      reason: 'executable_missing',
      detail: `file lacks execute permission: "${safeRel}"`,
    };
  }
  return {
    ok: true,
    executablePath: candidateAbs,
    executableRelPath: safeRel,
    extractedDir:
      typeof manifest.extractedDir === 'string' && manifest.extractedDir.trim()
        ? manifest.extractedDir
        : null,
  };
}

function assertAuthoritativeToolDownloadUrl(
  toolId: OptionalLocalVisualToolId,
  rawUrl: string,
): OptionalLocalVisualToolPolicy {
  const policy = OPTIONAL_LOCAL_VISUAL_TOOL_CATALOG[toolId];
  if (!policy)
    throw new ArtifactSecurityError(
      'domain-not-allowed',
      `Unknown optional visual tool "${toolId}" is not in the authoritative catalog`,
      rawUrl,
    );
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch (err) {
    throw new ArtifactSecurityError(
      'invalid-url',
      `Invalid tool download URL: "${rawUrl}"`,
      rawUrl,
      err,
    );
  }
  if (parsed.protocol !== 'https:')
    throw new ArtifactSecurityError(
      'non-https',
      `Tool download requires HTTPS protocol (got "${parsed.protocol}")`,
      rawUrl,
    );
  if (rawUrl.includes('\\') || /%2e/i.test(rawUrl))
    throw new ArtifactSecurityError(
      'invalid-url',
      `Tool download URL contains disallowed path encoding: "${rawUrl}"`,
      rawUrl,
    );
  const host = parsed.hostname
    .replace(/^\[|\]$/g, '')
    .toLowerCase()
    .replace(/\.$/, '');
  if (!policy.allowedDomains.includes(host))
    throw new ArtifactSecurityError(
      'domain-not-allowed',
      `Tool "${toolId}" download host "${host}" is not in the official allowlist`,
      rawUrl,
    );
  if (!policy.allowedPathPrefixes.some((prefix) => parsed.pathname.startsWith(prefix))) {
    throw new ArtifactSecurityError(
      'domain-not-allowed',
      `Tool "${toolId}" download path "${parsed.pathname}" is outside official release prefixes`,
      rawUrl,
    );
  }
  return policy;
}

export interface OptionalLocalToolDownloadProgress {
  readonly toolId: OptionalLocalVisualToolId;
  readonly state: OptionalLocalVisualToolStatus['state'];
  readonly progressRatio: number;
  readonly errorMessage?: string | null;
}
export interface DownloadOptionalLocalToolOptions {
  readonly toolsRootDir: string;
  readonly explicitUserConfirmed: boolean;
  readonly fetchImpl?: VisualToolFetchImpl;
  readonly urlGuard?: ArtifactUrlGuard;
  readonly maxBytes?: number;
  readonly trustedManifestOverride?: Partial<
    Record<OptionalLocalVisualToolId, TrustedVisualToolManifestOverride>
  >;
  readonly platform?: NodeJS.Platform;
  readonly chmodSync?: (p: string, mode: number) => void;
  readonly onProgress?: (progress: OptionalLocalToolDownloadProgress) => void;
  readonly signal?: AbortSignal;
}
interface InstalledToolManifest {
  toolId: OptionalLocalVisualToolId;
  version: string;
  verifiedSha256: string;
  fileName: string;
  archiveFormat?: 'zip' | 'single_file';
  extractedDir?: string | null;
  executableRelPath?: string | null;
  installedAt: string;
}
interface CustomToolPathsStore {
  version: 1;
  paths: Partial<Record<OptionalLocalVisualToolId, string>>;
}

function readCustomToolPathsMap(
  toolsRootDir: string,
): Partial<Record<OptionalLocalVisualToolId, string>> {
  const filePath = path.join(toolsRootDir, CUSTOM_PATHS_FILE_NAME);
  if (!fs.existsSync(filePath)) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<CustomToolPathsStore>;
    if (!raw || typeof raw !== 'object' || !raw.paths || typeof raw.paths !== 'object') return {};
    const out: Partial<Record<OptionalLocalVisualToolId, string>> = {};
    for (const [k, v] of Object.entries(raw.paths)) {
      if (k in OPTIONAL_LOCAL_VISUAL_TOOL_CATALOG && typeof v === 'string' && v.trim().length > 0)
        out[k as OptionalLocalVisualToolId] = v.trim();
    }
    return out;
  } catch {
    return {};
  }
}

function writeCustomToolPathsMap(
  toolsRootDir: string,
  map: Partial<Record<OptionalLocalVisualToolId, string>>,
): void {
  fs.mkdirSync(toolsRootDir, { recursive: true });
  atomicWriteFileSync(
    path.join(toolsRootDir, CUSTOM_PATHS_FILE_NAME),
    JSON.stringify({ version: 1, paths: map } satisfies CustomToolPathsStore, null, 2),
  );
}

export interface AutoMosaicsExternalHookConfig {
  /** Invariant: auto_mosaics is NEVER bundled into Closure's installer or source. */
  readonly bundled: false;
  readonly enabled: boolean;
  readonly executablePath: string | null;
  readonly extraArgs: readonly string[];
}
export const DEFAULT_AUTO_MOSAICS_HOOK_CONFIG: AutoMosaicsExternalHookConfig = Object.freeze({
  bundled: false,
  enabled: false,
  executablePath: null,
  extraArgs: [],
});
interface ActiveToolDownload {
  readonly token: number;
  readonly controller: AbortController;
  cancelledByUser: boolean;
  superseded: boolean;
}
export interface OptionalLocalVisualToolManagerOptions {
  readonly platform?: NodeJS.Platform;
  readonly vulkanPrecheck?: (deps?: LinuxVulkanPrecheckDeps) => VulkanPrecheckStatus;
  readonly pathValidationDeps?: OptionalVisualToolPathValidationDeps;
}

export class OptionalLocalVisualToolManager {
  private nextDownloadToken = 0;
  private readonly defaultPlatform?: NodeJS.Platform;
  private readonly vulkanPrecheckFn: (deps?: LinuxVulkanPrecheckDeps) => VulkanPrecheckStatus;
  private readonly pathValidationDeps?: OptionalVisualToolPathValidationDeps;
  private readonly activeDownloads = new Map<OptionalLocalVisualToolId, ActiveToolDownload>();
  private readonly latestDownloadTokens = new Map<OptionalLocalVisualToolId, number>();
  private readonly transientStates = new Map<
    OptionalLocalVisualToolId,
    {
      state: OptionalLocalVisualToolStatus['state'];
      progressRatio?: number;
      errorMessage?: string | null;
    }
  >();

  constructor(options?: OptionalLocalVisualToolManagerOptions) {
    this.defaultPlatform = options?.platform;
    this.vulkanPrecheckFn = options?.vulkanPrecheck ?? checkLinuxVulkanPrecheck;
    this.pathValidationDeps = options?.pathValidationDeps;
  }

  getRegistryMeta(): readonly OptionalLocalVisualToolRegistryMeta[] {
    return OPTIONAL_LOCAL_VISUAL_TOOL_REGISTRY_META;
  }
  getCustomExecutablePath(toolsRootDir: string, toolId: OptionalLocalVisualToolId): string | null {
    return readCustomToolPathsMap(toolsRootDir)[toolId] ?? null;
  }

  assertToolSupportsCustomExecutable(
    toolId: OptionalLocalVisualToolId,
    platform?: NodeJS.Platform,
  ): void {
    const effectivePlatform = platform ?? this.defaultPlatform ?? process.platform;
    const policy = OPTIONAL_LOCAL_VISUAL_TOOL_CATALOG[toolId];
    if (!policy)
      throw new VisualPipelineError(
        'VISUAL_TOOL_CUSTOM_PATH_INVALID',
        `Unknown optional visual tool "${toolId}".`,
      );
    const spec = resolveOptionalVisualToolPlatformSpec(toolId, effectivePlatform);
    if (spec.platformUnsupported)
      throw new VisualPipelineError(
        'VISUAL_TOOL_PLATFORM_UNSUPPORTED',
        `VISUAL_TOOL_PLATFORM_UNSUPPORTED: ${spec.unsupportedReason ?? `unsupported on ${effectivePlatform}`}`,
      );
    if (!policy.executableCandidates)
      throw new VisualPipelineError(
        'VISUAL_TOOL_UNSUPPORTED_PICK_PATH',
        `VISUAL_TOOL_UNSUPPORTED_PICK_PATH: Tool "${toolId}" does not accept a custom executable path.`,
      );
  }

  setVerifiedCustomExecutablePath(
    toolsRootDir: string,
    toolId: OptionalLocalVisualToolId,
    rawPickedPath: string,
    platform?: NodeJS.Platform,
    fsDeps?: OptionalVisualToolPathValidationDeps,
  ): OptionalLocalVisualToolStatus {
    const effectivePlatform = platform ?? this.defaultPlatform ?? process.platform;
    const verifiedPath = validateOptionalVisualToolExecutablePath(
      toolId,
      rawPickedPath,
      effectivePlatform,
      fsDeps ?? this.pathValidationDeps,
    );
    const map = readCustomToolPathsMap(toolsRootDir);
    map[toolId] = verifiedPath;
    writeCustomToolPathsMap(toolsRootDir, map);
    return this.getToolStatus(toolsRootDir, toolId, effectivePlatform);
  }

  clearCustomExecutablePath(
    toolsRootDir: string,
    toolId: OptionalLocalVisualToolId,
    platform?: NodeJS.Platform,
  ): OptionalLocalVisualToolStatus {
    const effectivePlatform = platform ?? this.defaultPlatform ?? process.platform;
    const map = readCustomToolPathsMap(toolsRootDir);
    if (toolId in map) {
      delete map[toolId];
      writeCustomToolPathsMap(toolsRootDir, map);
    }
    return this.getToolStatus(toolsRootDir, toolId, effectivePlatform);
  }

  getToolStatus(
    toolsRootDir: string,
    toolId: OptionalLocalVisualToolId,
    platform?: NodeJS.Platform,
  ): OptionalLocalVisualToolStatus {
    const effectivePlatform = platform ?? this.defaultPlatform ?? process.platform;
    const transient = this.transientStates.get(toolId);
    const policy = OPTIONAL_LOCAL_VISUAL_TOOL_CATALOG[toolId];
    const platformSpec = resolveOptionalVisualToolPlatformSpec(toolId, effectivePlatform);
    const platformSupported = !platformSpec.platformUnsupported;
    const supportedPlatforms = policy ? [...policy.supportedPlatforms] : ['win32' as const];
    const vulkanPrecheck =
      effectivePlatform === 'linux' && policy?.requiresVulkanOnLinux
        ? this.vulkanPrecheckFn({ platform: effectivePlatform })
        : undefined;
    const downloadAvailable =
      platformSupported &&
      platformSpec.checksumCalibrated &&
      Boolean(platformSpec.sha256 && SHA256_HEX_RE.test(platformSpec.sha256));
    const calibrationStatus: OptionalLocalVisualToolCalibrationStatus = downloadAvailable
      ? 'ready'
      : 'pending_sha256_calibration';
    const unsupportedError = !platformSupported
      ? `platformUnsupported: ${platformSpec.unsupportedReason ?? `unsupported on ${effectivePlatform}`}`
      : null;
    const customPath = this.getCustomExecutablePath(toolsRootDir, toolId);
    const commonExtras = {
      supportedPlatforms,
      platformSupported,
      ...(vulkanPrecheck ? { vulkanPrecheck } : {}),
      customExecutablePath: customPath,
    };

    if (customPath && platformSupported) {
      try {
        const verifiedCustom = validateOptionalVisualToolExecutablePath(
          toolId,
          customPath,
          effectivePlatform,
          this.pathValidationDeps,
        );
        return {
          toolId,
          installed: true,
          verifiedSha256: null,
          installedVersion: 'custom',
          installDir: path.dirname(verifiedCustom),
          state: transient?.state ?? 'ready',
          downloadAvailable,
          calibrationStatus,
          executableReady: true,
          executableRelPath: null,
          ...commonExtras,
          customExecutablePath: verifiedCustom,
          ...(transient?.progressRatio !== undefined
            ? { progressRatio: transient.progressRatio }
            : {}),
          errorMessage: transient?.errorMessage ?? null,
        };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        return {
          toolId,
          installed: false,
          verifiedSha256: null,
          installedVersion: null,
          installDir: null,
          state: transient?.state ?? 'error',
          downloadAvailable,
          calibrationStatus,
          executableReady: false,
          executableRelPath: null,
          ...commonExtras,
          ...(transient?.progressRatio !== undefined
            ? { progressRatio: transient.progressRatio }
            : {}),
          errorMessage: transient?.errorMessage ?? errMsg,
        };
      }
    }

    const toolDir = path.join(toolsRootDir, toolId);
    const manifestPath = path.join(toolDir, 'tool-manifest.json');
    if (fs.existsSync(manifestPath)) {
      try {
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as InstalledToolManifest;
        if (manifest.toolId === toolId && SHA256_HEX_RE.test(manifest.verifiedSha256 ?? '')) {
          const expectsExtractedExec =
            policy?.archiveFormat === 'zip' ||
            manifest.archiveFormat === 'zip' ||
            (typeof manifest.executableRelPath === 'string' &&
              manifest.executableRelPath.trim().length > 0);
          const base = {
            toolId,
            installed: true,
            verifiedSha256: manifest.verifiedSha256,
            installedVersion: manifest.version,
            installDir: toolDir,
            state: transient?.state ?? ('ready' as const),
            downloadAvailable,
            calibrationStatus,
            ...commonExtras,
            ...(transient?.progressRatio !== undefined
              ? { progressRatio: transient.progressRatio }
              : {}),
            errorMessage: transient?.errorMessage ?? unsupportedError,
          };
          if (expectsExtractedExec) {
            const resolvedExec = resolveInstalledUpscalerExecutable(
              toolDir,
              toolId,
              effectivePlatform,
            );
            if (resolvedExec.ok)
              return {
                ...base,
                executableReady: true,
                executableRelPath: resolvedExec.executableRelPath,
              };
            if (resolvedExec.reason === 'reinstall_required_raw_archive')
              return { ...base, executableReady: false, executableRelPath: null };
          } else {
            const artifact = resolveRegularFileStrictlyInside(toolDir, manifest.fileName);
            if (artifact) {
              const isRawZip =
                path.extname(artifact.absPath).toLowerCase() === '.zip' ||
                hasZipLocalHeaderMagic(artifact.absPath);
              return { ...base, executableReady: !isRawZip, executableRelPath: null };
            }
          }
        }
      } catch {
        /* Treat corrupt manifest as not installed */
      }
    }
    return {
      toolId,
      installed: false,
      verifiedSha256: null,
      installedVersion: null,
      installDir: null,
      state: transient?.state ?? 'not_installed',
      downloadAvailable,
      calibrationStatus,
      executableReady: false,
      executableRelPath: null,
      ...commonExtras,
      ...(transient?.progressRatio !== undefined ? { progressRatio: transient.progressRatio } : {}),
      errorMessage: transient?.errorMessage ?? unsupportedError,
    };
  }

  listToolStatuses(
    toolsRootDir: string,
    platform?: NodeJS.Platform,
  ): Array<OptionalLocalVisualToolStatus & { meta: OptionalLocalVisualToolRegistryMeta }> {
    return OPTIONAL_LOCAL_VISUAL_TOOL_REGISTRY_META.map((meta) => ({
      ...this.getToolStatus(toolsRootDir, meta.toolId, platform),
      meta,
    }));
  }

  async downloadToolById(
    toolId: OptionalLocalVisualToolId,
    options: DownloadOptionalLocalToolOptions,
  ): Promise<OptionalLocalVisualToolStatus> {
    if (options.explicitUserConfirmed !== true) {
      throw new VisualPipelineError(
        'VISUAL_TOOL_CONFIRMATION_REQUIRED',
        'Downloading optional local visual tools requires explicitUserConfirmed=true.',
      );
    }
    const basePolicy = OPTIONAL_LOCAL_VISUAL_TOOL_CATALOG[toolId];
    if (!basePolicy)
      throw new VisualPipelineError(
        'VISUAL_TOOL_DOWNLOAD_FAILED',
        `Unknown optional visual tool "${toolId}" is not in the authoritative catalog`,
      );
    const platform = options.platform ?? this.defaultPlatform ?? process.platform;
    const platformSpec = resolveOptionalVisualToolPlatformSpec(toolId, platform);
    if (platformSpec.platformUnsupported) {
      throw new VisualPipelineError(
        'VISUAL_TOOL_PLATFORM_UNSUPPORTED',
        `VISUAL_TOOL_PLATFORM_UNSUPPORTED: ${platformSpec.unsupportedReason ?? `Optional local visual tool "${toolId}" is not supported on platform "${platform}".`}`,
      );
    }
    const override = options.trustedManifestOverride?.[toolId];
    const authoritativeUrl =
      override?.downloadUrl ?? platformSpec.downloadUrl ?? basePolicy.pinnedDownloadUrl;
    const authoritativeVersion = override?.version ?? basePolicy.pinnedVersion;
    const authoritativeSha256 = override
      ? override.sha256
      : platformSpec.checksumCalibrated
        ? platformSpec.sha256
        : null;

    let policy: OptionalLocalVisualToolPolicy;
    try {
      policy = assertAuthoritativeToolDownloadUrl(toolId, authoritativeUrl);
    } catch (err) {
      if (err instanceof ArtifactSecurityError)
        throw new VisualPipelineError('VISUAL_TOOL_DOWNLOAD_FAILED', err.message);
      throw err;
    }
    if (!authoritativeSha256 || !authoritativeSha256.trim()) {
      throw new VisualPipelineError(
        'VISUAL_TOOL_CHECKSUM_NOT_CALIBRATED',
        `VISUAL_TOOL_CHECKSUM_NOT_CALIBRATED: Optional local visual tool "${toolId}" is pending official SHA-256 calibration (missing-sha256).`,
      );
    }

    const previous = this.activeDownloads.get(toolId);
    if (previous) {
      previous.superseded = true;
      previous.controller.abort(new Error('superseded-by-new-download'));
    }
    const token = ++this.nextDownloadToken;
    const ac = new AbortController();
    const entry: ActiveToolDownload = {
      token,
      controller: ac,
      cancelledByUser: false,
      superseded: false,
    };
    this.activeDownloads.set(toolId, entry);
    this.latestDownloadTokens.set(toolId, token);
    const isCurrentGeneration = (): boolean => this.latestDownloadTokens.get(toolId) === token;
    const assertActive = (): void => {
      if (ac.signal.aborted || !isCurrentGeneration())
        throw new VisualPipelineError('VISUAL_TOOL_DOWNLOAD_ABORTED', 'Tool download aborted');
    };
    const onOuterAbort = () => ac.abort(options.signal?.reason);
    if (options.signal) {
      if (options.signal.aborted) ac.abort(options.signal.reason);
      else options.signal.addEventListener('abort', onOuterAbort, { once: true });
    }
    const updateState = (
      state: OptionalLocalVisualToolStatus['state'],
      progressRatio: number,
      errorMessage: string | null = null,
    ) => {
      if (!isCurrentGeneration()) return;
      this.transientStates.set(toolId, { state, progressRatio, errorMessage });
      options.onProgress?.({ toolId, state, progressRatio, errorMessage });
    };
    const toolDir = path.join(options.toolsRootDir, toolId);
    const safeVersion = authoritativeVersion.replace(/[^a-zA-Z0-9._-]/g, '_') || 'v0';
    const isZipArchive = isZipDownloadTarget(policy, authoritativeUrl);
    const singleFileExt = (() => {
      try {
        const ext = path.extname(new URL(authoritativeUrl).pathname).toLowerCase();
        return /^\.[a-z0-9]{1,10}$/.test(ext) && ext !== '.zip' ? ext : '.bin';
      } catch {
        return '.bin';
      }
    })();
    const runTag = `${token}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    const singleFileName = `${toolId}-${safeVersion}${singleFileExt}`;
    const singleFileStagingPath = path.join(
      toolDir,
      `${toolId}-${safeVersion}.${runTag}${singleFileExt}.download`,
    );
    const archiveStagingPath = path.join(
      toolDir,
      `${toolId}-${safeVersion}.${runTag}.zip.download`,
    );
    const stagingExtractDir = path.join(toolDir, `extracted-${safeVersion}.staging-${runTag}`);
    const downloadDestPath = isZipArchive ? archiveStagingPath : singleFileStagingPath;

    try {
      const effectiveMaxBytes = Math.min(
        typeof options.maxBytes === 'number' && options.maxBytes > 0
          ? Math.floor(options.maxBytes)
          : policy.maxBytes,
        OPTIONAL_LOCAL_VISUAL_TOOL_MAX_BYTES,
      );
      assertActive();
      updateState('downloading', 0.1);
      const fetchFn: ArtifactFetchFn | undefined = options.fetchImpl
        ? (url, init) => options.fetchImpl!(url, init) as Promise<Response>
        : undefined;
      const syntheticTestDns = async () => ['93.184.216.34'];
      const effectiveGuard: ArtifactUrlGuard | undefined =
        options.urlGuard ??
        (options.fetchImpl
          ? (url, sig) => assertPublicHttpUrl(url, [], syntheticTestDns, sig)
          : undefined);

      const mirrorCandidates = expandHfMirrorUrls(authoritativeUrl, [
        new URL(authoritativeUrl).origin,
        'https://hf-mirror.com',
        'https://huggingface.co',
      ]).filter((c) => isHostnameAllowed(new URL(c).hostname, policy.allowedDomains));
      const downloaded = await downloadVerifiedArtifactToFile({
        urls: mirrorCandidates.length > 0 ? mirrorCandidates : [authoritativeUrl],
        destPath: downloadDestPath,
        resume: true,
        allowedDomains: policy.allowedDomains,
        redirectAllowedDomains: OPTIONAL_LOCAL_VISUAL_TOOL_REDIRECT_DOMAINS,
        maxBytes: effectiveMaxBytes,
        expectedSha256: authoritativeSha256,
        requireSha256: true,
        ...(fetchFn ? { fetchFn } : {}),
        ...(effectiveGuard ? { guard: effectiveGuard } : {}),
        signal: ac.signal,
        onProgress: (receivedBytes, totalBytes) => {
          if (ac.signal.aborted || entry.cancelledByUser || !isCurrentGeneration()) return;
          const ratio =
            totalBytes && totalBytes > 0
              ? Math.min(0.75, 0.1 + (receivedBytes / totalBytes) * 0.65)
              : 0.4;
          updateState('downloading', ratio);
        },
      });
      assertActive();
      updateState('verifying', 0.85);

      let manifest: InstalledToolManifest;
      if (isZipArchive) {
        await extractVerifiedZipArchive(archiveStagingPath, stagingExtractDir, {
          maxEntries: 2_000,
          maxUncompressedBytes: OPTIONAL_LOCAL_VISUAL_TOOL_MAX_BYTES,
          maxSingleEntryBytes: effectiveMaxBytes,
          signal: ac.signal,
        });
        assertActive();
        const foundExecAbs = findExtractedExecutable(stagingExtractDir, policy, platform);
        if (policy.executableCandidates && !foundExecAbs) {
          throw new VisualPipelineError(
            'VISUAL_TOOL_EXTRACT_FAILED',
            `VISUAL_TOOL_EXTRACT_FAILED: Extracted archive for "${toolId}" does not contain a supported executable for platform "${platform}".`,
          );
        }
        applyExtractedPosixModes(stagingExtractDir, foundExecAbs, platform, options.chmodSync);
        const extractedRelDir = path.posix.join('extracted', safeVersion);
        const finalExtractDir = path.join(toolDir, 'extracted', safeVersion);
        const execSubRel = foundExecAbs
          ? path.relative(stagingExtractDir, foundExecAbs).replace(/\\/g, '/')
          : null;
        const executableRelPath = execSubRel ? path.posix.join(extractedRelDir, execSubRel) : null;
        assertActive();
        atomicSwapDirectorySync(stagingExtractDir, finalExtractDir);
        fs.rmSync(archiveStagingPath, { force: true });
        manifest = {
          toolId,
          version: authoritativeVersion,
          verifiedSha256: downloaded.sha256,
          fileName: executableRelPath ?? extractedRelDir,
          archiveFormat: 'zip',
          extractedDir: extractedRelDir,
          executableRelPath,
          installedAt: new Date().toISOString(),
        };
      } else {
        assertActive();
        fs.mkdirSync(toolDir, { recursive: true });
        fs.renameSync(singleFileStagingPath, path.join(toolDir, singleFileName));
        manifest = {
          toolId,
          version: authoritativeVersion,
          verifiedSha256: downloaded.sha256,
          fileName: singleFileName,
          archiveFormat: 'single_file',
          extractedDir: null,
          executableRelPath: null,
          installedAt: new Date().toISOString(),
        };
      }
      assertActive();
      updateState('verifying', 0.95);
      atomicWriteFileSync(
        path.join(toolDir, 'tool-manifest.json'),
        JSON.stringify(manifest, null, 2),
      );
      updateState('ready', 1);
      return this.getToolStatus(options.toolsRootDir, toolId, platform);
    } catch (err) {
      const cleanupPaths = isZipArchive
        ? [stagingExtractDir, archiveStagingPath]
        : [singleFileStagingPath];
      for (const p of cleanupPaths) {
        try {
          fs.rmSync(p, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      }
      const isAbortErr =
        ac.signal.aborted ||
        (err instanceof VisualPipelineError && err.code === 'VISUAL_TOOL_DOWNLOAD_ABORTED') ||
        (err instanceof Error && err.name === 'AbortError');
      if (isAbortErr) {
        const abortErr =
          err instanceof VisualPipelineError && err.code === 'VISUAL_TOOL_DOWNLOAD_ABORTED'
            ? err
            : new VisualPipelineError('VISUAL_TOOL_DOWNLOAD_ABORTED', 'Tool download aborted');
        if (isCurrentGeneration()) {
          this.transientStates.delete(toolId);
          const fallbackState = this.getToolStatus(options.toolsRootDir, toolId).state;
          options.onProgress?.({
            toolId,
            state: fallbackState,
            progressRatio: fallbackState === 'ready' ? 1 : 0,
            errorMessage: null,
          });
        }
        throw abortErr;
      }
      if (err instanceof ArtifactIntegrityError) {
        updateState('error', 0, err.message);
        throw new VisualPipelineError('VISUAL_TOOL_SHA256_MISMATCH', err.message);
      }
      if (err instanceof ArtifactSecurityError) {
        updateState('error', 0, err.message);
        const code = ZIP_SECURITY_ERROR_CODES.has(err.code)
          ? 'VISUAL_TOOL_EXTRACT_FAILED'
          : 'VISUAL_TOOL_DOWNLOAD_FAILED';
        throw new VisualPipelineError(code, `${code}: ${err.message}`);
      }
      if (err instanceof VisualPipelineError) {
        if (err.code !== 'VISUAL_TOOL_SHA256_MISMATCH') updateState('error', 0, err.message);
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      updateState('error', 0, message);
      throw new VisualPipelineError('VISUAL_TOOL_DOWNLOAD_FAILED', message);
    } finally {
      if (this.activeDownloads.get(toolId)?.token === token) this.activeDownloads.delete(toolId);
      if (options.signal) options.signal.removeEventListener('abort', onOuterAbort);
    }
  }

  async downloadTool(
    rawDescriptor: OptionalLocalVisualToolDescriptor,
    options: DownloadOptionalLocalToolOptions,
  ): Promise<OptionalLocalVisualToolStatus> {
    if (options.explicitUserConfirmed !== true) {
      throw new VisualPipelineError(
        'VISUAL_TOOL_CONFIRMATION_REQUIRED',
        'Downloading optional local visual tools requires explicitUserConfirmed=true.',
      );
    }
    const descriptor = optionalLocalVisualToolDescriptorSchema.parse(rawDescriptor);
    const basePolicy = OPTIONAL_LOCAL_VISUAL_TOOL_CATALOG[descriptor.toolId];
    const platform = options.platform ?? this.defaultPlatform ?? process.platform;
    const platformSpec = resolveOptionalVisualToolPlatformSpec(descriptor.toolId, platform);
    const expectedUrl =
      options.trustedManifestOverride?.[descriptor.toolId]?.downloadUrl ??
      platformSpec.downloadUrl ??
      basePolicy?.pinnedDownloadUrl;
    try {
      assertAuthoritativeToolDownloadUrl(descriptor.toolId, descriptor.downloadUrl);
      if (expectedUrl && descriptor.downloadUrl !== expectedUrl) {
        throw new ArtifactSecurityError(
          'domain-not-allowed',
          `Tool "${descriptor.toolId}" downloadUrl does not match authoritative pinned manifest URL`,
          descriptor.downloadUrl,
        );
      }
    } catch (err) {
      if (err instanceof ArtifactSecurityError)
        throw new VisualPipelineError('VISUAL_TOOL_DOWNLOAD_FAILED', err.message);
      throw err;
    }
    return this.downloadToolById(descriptor.toolId, options);
  }

  cancelDownload(toolId: OptionalLocalVisualToolId): boolean {
    const entry = this.activeDownloads.get(toolId);
    if (!entry) return false;
    entry.cancelledByUser = true;
    entry.controller.abort(new Error('cancelled-by-user'));
    this.activeDownloads.delete(toolId);
    this.transientStates.delete(toolId);
    return true;
  }

  dispose(): void {
    for (const [toolId, entry] of this.activeDownloads.entries()) {
      entry.cancelledByUser = true;
      entry.controller.abort(new Error('OptionalLocalVisualToolManager disposed'));
      this.transientStates.delete(toolId);
    }
    this.activeDownloads.clear();
  }
}

export function readAutoMosaicsExternalHookConfig(
  configDir: string,
): AutoMosaicsExternalHookConfig {
  const filePath = path.join(configDir, 'visual-auto-mosaics-hook.json');
  if (!fs.existsSync(filePath)) return DEFAULT_AUTO_MOSAICS_HOOK_CONFIG;
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    const execPath =
      typeof raw.executablePath === 'string' && raw.executablePath.trim().length > 0
        ? raw.executablePath.trim()
        : null;
    return {
      bundled: false,
      enabled: raw.enabled === true && execPath !== null,
      executablePath: execPath,
      extraArgs: Array.isArray(raw.extraArgs)
        ? raw.extraArgs.filter((v): v is string => typeof v === 'string')
        : [],
    };
  } catch {
    return DEFAULT_AUTO_MOSAICS_HOOK_CONFIG;
  }
}

export function saveAutoMosaicsExternalHookConfig(
  configDir: string,
  patch: { enabled?: boolean; executablePath?: string | null; extraArgs?: readonly string[] },
): AutoMosaicsExternalHookConfig {
  const prev = readAutoMosaicsExternalHookConfig(configDir);
  const executablePath =
    patch.executablePath !== undefined
      ? patch.executablePath?.trim()
        ? patch.executablePath.trim()
        : null
      : prev.executablePath;
  const next: AutoMosaicsExternalHookConfig = {
    bundled: false,
    enabled: Boolean(patch.enabled ?? prev.enabled) && executablePath !== null,
    executablePath,
    extraArgs: patch.extraArgs ? [...patch.extraArgs] : [...prev.extraArgs],
  };
  fs.mkdirSync(configDir, { recursive: true });
  atomicWriteFileSync(
    path.join(configDir, 'visual-auto-mosaics-hook.json'),
    JSON.stringify(next, null, 2),
  );
  return next;
}
