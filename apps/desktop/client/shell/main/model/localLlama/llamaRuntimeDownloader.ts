import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { cpus } from 'node:os';
import path from 'node:path';
import { LLAMA_DECISION_SOURCE_REVISION } from '@closure/model-protocols';
import {
  GITHUB_MIRROR_DOMAINS,
  GITHUB_MIRROR_PREFIXES,
  expandGitHubMirrorUrls,
} from '@closure/shell-core/tools/artifactMirrors';
import { atomicSwapDirectory } from '@closure/shell-core/tools/atomicDirSwap';
import {
  VerifiedArtifactDownloader,
  extractVerifiedArchive,
  type ArtifactFetchFn,
  type ArtifactUrlGuard,
} from '@closure/shell-core/tools/verifiedArtifactDownloader';
import {
  LocalLlamaError,
  localLlamaCatalogSchema,
  type LocalLlamaCatalog,
} from '@closure/shell-core/model/localLlama/catalog';
import { ensurePosixExecutableMode } from '@closure/shell-core/platform/macosPath';
import { resolveMacosOfficialLlamaArtifactSpec } from './macosRuntimeSupport';
import {
  DEFAULT_H2O_LLAMA_PORT,
  H2O_CATALOG_PRESET,
  H2O_DEFAULT_MODEL_REVISION,
  H2O_GGUF_FILENAME,
  H2O_LICENSE_FILENAME,
  H2O_LLAMA_COMPATIBILITY,
} from '@closure/shell-core/model/localLlama/h2oCatalogPreset';
import { IMPORTED_GGUF_METADATA_FILENAME } from './resources';

export const LOCAL_LLAMA_CATALOG_FILENAME = 'catalog.json' as const;
export const LLAMA_RUNTIME_MAX_ARCHIVE_BYTES = 128 * 1024 * 1024;
export const LLAMA_RUNTIME_MAX_ZIP_ENTRIES = 256;
export const LLAMA_RUNTIME_MAX_UNCOMPRESSED_BYTES = 256 * 1024 * 1024;
export const LLAMA_RUNTIME_MAX_SINGLE_ENTRY_BYTES = 64 * 1024 * 1024;

export const LLAMA_RUNTIME_ALLOWED_DOMAINS: readonly string[] = Object.freeze(['github.com']);

export const LLAMA_RUNTIME_REDIRECT_ALLOWED_DOMAINS: readonly string[] = Object.freeze([
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
]);

export interface PinnedLlamaRuntimeArtifact {
  readonly tag: string;
  readonly buildId: string;
  readonly assetName: string;
  readonly url: string;
  readonly expectedBytes: number;
  readonly expectedSha256: string;
  readonly target: {
    readonly platform: 'win32' | 'linux' | 'darwin';
    readonly arch: 'x64' | 'arm64';
    readonly backend: 'cpu' | 'cuda' | 'metal' | 'vulkan';
  };
  readonly executableName: string;
}

export type LlamaRuntimeTargetKey =
  | 'win32-x64-cpu'
  | 'linux-x64-cpu'
  | 'linux-x64-vulkan'
  | 'linux-arm64-cpu'
  | 'darwin-arm64-metal'
  | 'darwin-x64-cpu';

export interface OfficialLlamaRuntimeSpec {
  readonly key: LlamaRuntimeTargetKey;
  readonly tag: string;
  readonly buildId: string;
  readonly assetName: string;
  readonly archiveFormat: 'zip' | 'tar.gz' | 'tar.xz';
  readonly url: string;
  /**
   * Honest provenance flag: ONLY `true` when `expectedBytes` and `expectedSha256` have been
   * empirically measured from an official release artifact. Uncalibrated entries MUST Fail-Closed.
   */
  readonly checksumCalibrated: boolean;
  readonly expectedBytes: number | null;
  readonly expectedSha256: string | null;
  readonly target: {
    readonly platform: 'win32' | 'linux' | 'darwin';
    readonly arch: 'x64' | 'arm64';
    readonly backend: 'cpu' | 'cuda' | 'metal' | 'vulkan';
  };
  readonly executableName: string;
  readonly gpuLayers: number;
}

/**
 * Official prebuilt Windows x64 CPU release of `ggml-org/llama.cpp` (`b12676`,
 * published 2026-11-24T13:24:35Z) with native `/v1/systemone` H2O-Lightning
 * decision server support and zero external GPU runtime DLL dependencies.
 */
export const OFFICIAL_LLAMA_RUNTIME_WIN32_X64: PinnedLlamaRuntimeArtifact = Object.freeze({
  tag: 'b12676',
  buildId: 'ggml-org/llama.cpp@b12676',
  assetName: 'llama-b12676-bin-win-cpu-x64.zip',
  url: 'https://github.com/ggml-org/llama.cpp/releases/download/b12676/llama-b12676-bin-win-cpu-x64.zip',
  expectedBytes: 25_216_675,
  expectedSha256: 'fdf78a3924fe92ccfb24af58544a6dccbc1feeb0587e77fca9ec3bef6737086c',
  target: Object.freeze({
    platform: 'win32' as const,
    arch: 'x64' as const,
    backend: 'cpu' as const,
  }),
  executableName: 'llama-server.exe',
});

const DARWIN_ARM64_SPEC = resolveMacosOfficialLlamaArtifactSpec('arm64');
const DARWIN_X64_SPEC = resolveMacosOfficialLlamaArtifactSpec('x64');

function inferSpecArchiveFormat(assetName: string): 'zip' | 'tar.gz' | 'tar.xz' {
  const lower = assetName.toLowerCase();
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) return 'tar.gz';
  if (lower.endsWith('.tar.xz') || lower.endsWith('.txz')) return 'tar.xz';
  return 'zip';
}

/**
 * Single-source cross-platform official `ggml-org/llama.cpp` artifact matrix.
 * Non-calibrated platforms explicitly set `checksumCalibrated: false`, `expectedSha256: null`,
 * and `expectedBytes: null` so online download Fails Closed without fabricated digests.
 */
export const OFFICIAL_LLAMA_RUNTIME_MATRIX: Readonly<
  Record<LlamaRuntimeTargetKey, OfficialLlamaRuntimeSpec>
> = Object.freeze({
  'win32-x64-cpu': Object.freeze({
    key: 'win32-x64-cpu' as const,
    tag: OFFICIAL_LLAMA_RUNTIME_WIN32_X64.tag,
    buildId: OFFICIAL_LLAMA_RUNTIME_WIN32_X64.buildId,
    assetName: OFFICIAL_LLAMA_RUNTIME_WIN32_X64.assetName,
    archiveFormat: 'zip' as const,
    url: OFFICIAL_LLAMA_RUNTIME_WIN32_X64.url,
    checksumCalibrated: true,
    expectedBytes: OFFICIAL_LLAMA_RUNTIME_WIN32_X64.expectedBytes,
    expectedSha256: OFFICIAL_LLAMA_RUNTIME_WIN32_X64.expectedSha256,
    target: OFFICIAL_LLAMA_RUNTIME_WIN32_X64.target,
    executableName: OFFICIAL_LLAMA_RUNTIME_WIN32_X64.executableName,
    gpuLayers: 0,
  }),
  'linux-x64-cpu': Object.freeze({
    key: 'linux-x64-cpu' as const,
    tag: 'b12676',
    buildId: 'ggml-org/llama.cpp@b12676',
    assetName: 'llama-b12676-bin-ubuntu-x64.tar.gz',
    archiveFormat: 'tar.gz' as const,
    url: 'https://github.com/ggml-org/llama.cpp/releases/download/b12676/llama-b12676-bin-ubuntu-x64.tar.gz',
    checksumCalibrated: false,
    expectedBytes: null,
    expectedSha256: null,
    target: Object.freeze({
      platform: 'linux' as const,
      arch: 'x64' as const,
      backend: 'cpu' as const,
    }),
    executableName: 'llama-server',
    gpuLayers: 0,
  }),
  'linux-x64-vulkan': Object.freeze({
    key: 'linux-x64-vulkan' as const,
    tag: 'b12676',
    buildId: 'ggml-org/llama.cpp@b12676',
    assetName: 'llama-b12676-bin-ubuntu-vulkan-x64.tar.gz',
    archiveFormat: 'tar.gz' as const,
    url: 'https://github.com/ggml-org/llama.cpp/releases/download/b12676/llama-b12676-bin-ubuntu-vulkan-x64.tar.gz',
    checksumCalibrated: false,
    expectedBytes: null,
    expectedSha256: null,
    target: Object.freeze({
      platform: 'linux' as const,
      arch: 'x64' as const,
      backend: 'vulkan' as const,
    }),
    executableName: 'llama-server',
    gpuLayers: 99,
  }),
  'linux-arm64-cpu': Object.freeze({
    key: 'linux-arm64-cpu' as const,
    tag: 'b12676',
    buildId: 'ggml-org/llama.cpp@b12676',
    assetName: 'llama-b12676-bin-ubuntu-arm64.tar.gz',
    archiveFormat: 'tar.gz' as const,
    url: 'https://github.com/ggml-org/llama.cpp/releases/download/b12676/llama-b12676-bin-ubuntu-arm64.tar.gz',
    checksumCalibrated: false,
    expectedBytes: null,
    expectedSha256: null,
    target: Object.freeze({
      platform: 'linux' as const,
      arch: 'arm64' as const,
      backend: 'cpu' as const,
    }),
    executableName: 'llama-server',
    gpuLayers: 0,
  }),
  'darwin-arm64-metal': Object.freeze({
    key: 'darwin-arm64-metal' as const,
    tag: DARWIN_ARM64_SPEC.tag,
    buildId: DARWIN_ARM64_SPEC.buildId,
    assetName: DARWIN_ARM64_SPEC.assetName,
    archiveFormat: inferSpecArchiveFormat(DARWIN_ARM64_SPEC.assetName),
    url: DARWIN_ARM64_SPEC.url,
    checksumCalibrated: DARWIN_ARM64_SPEC.checksumCalibrated,
    expectedBytes: DARWIN_ARM64_SPEC.expectedBytes,
    expectedSha256: DARWIN_ARM64_SPEC.expectedSha256,
    target: DARWIN_ARM64_SPEC.target,
    executableName: DARWIN_ARM64_SPEC.executableName,
    gpuLayers: DARWIN_ARM64_SPEC.gpuLayers,
  }),
  'darwin-x64-cpu': Object.freeze({
    key: 'darwin-x64-cpu' as const,
    tag: DARWIN_X64_SPEC.tag,
    buildId: DARWIN_X64_SPEC.buildId,
    assetName: DARWIN_X64_SPEC.assetName,
    archiveFormat: inferSpecArchiveFormat(DARWIN_X64_SPEC.assetName),
    url: DARWIN_X64_SPEC.url,
    checksumCalibrated: DARWIN_X64_SPEC.checksumCalibrated,
    expectedBytes: DARWIN_X64_SPEC.expectedBytes,
    expectedSha256: DARWIN_X64_SPEC.expectedSha256,
    target: DARWIN_X64_SPEC.target,
    executableName: DARWIN_X64_SPEC.executableName,
    gpuLayers: DARWIN_X64_SPEC.gpuLayers,
  }),
});

export function resolveOfficialLlamaRuntimeSpec(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  backend?: 'cpu' | 'vulkan' | 'metal',
): OfficialLlamaRuntimeSpec {
  if (platform === 'win32' && arch === 'x64' && (!backend || backend === 'cpu')) {
    return OFFICIAL_LLAMA_RUNTIME_MATRIX['win32-x64-cpu'];
  }
  if (platform === 'linux' && arch === 'x64') {
    if (backend === 'vulkan') return OFFICIAL_LLAMA_RUNTIME_MATRIX['linux-x64-vulkan'];
    if (!backend || backend === 'cpu') return OFFICIAL_LLAMA_RUNTIME_MATRIX['linux-x64-cpu'];
  }
  if (platform === 'linux' && arch === 'arm64' && (!backend || backend === 'cpu')) {
    return OFFICIAL_LLAMA_RUNTIME_MATRIX['linux-arm64-cpu'];
  }
  if (platform === 'darwin' && arch === 'arm64' && (!backend || backend === 'metal')) {
    return OFFICIAL_LLAMA_RUNTIME_MATRIX['darwin-arm64-metal'];
  }
  if (platform === 'darwin' && arch === 'x64' && (!backend || backend === 'cpu')) {
    return OFFICIAL_LLAMA_RUNTIME_MATRIX['darwin-x64-cpu'];
  }
  throw new LocalLlamaError('unsupported-target');
}

export function resolveOfficialLlamaRuntimeArtifact(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  backend?: 'cpu' | 'vulkan' | 'metal',
): PinnedLlamaRuntimeArtifact {
  const spec = resolveOfficialLlamaRuntimeSpec(platform, arch, backend);
  if (!spec.checksumCalibrated || !spec.expectedSha256 || !spec.expectedBytes) {
    const errorCode =
      spec.target.platform === 'darwin'
        ? 'macos-runtime-checksum-uncalibrated'
        : 'runtime-checksum-uncalibrated';
    throw new LocalLlamaError(
      errorCode,
      new Error(
        `${spec.target.platform} (${spec.target.arch}/${spec.target.backend}) llama.cpp release "${spec.assetName}" checksum is not calibrated (checksumCalibrated: false); online download refused Fail-Closed — use a locally provisioned runtime or wait for official SHA-256 calibration.`,
      ),
    );
  }
  if (spec.key === 'win32-x64-cpu') {
    return OFFICIAL_LLAMA_RUNTIME_WIN32_X64;
  }
  return Object.freeze({
    tag: spec.tag,
    buildId: spec.buildId,
    assetName: spec.assetName,
    url: spec.url,
    expectedBytes: spec.expectedBytes,
    expectedSha256: spec.expectedSha256,
    target: spec.target,
    executableName: spec.executableName,
  });
}

export interface DownloadLlamaRuntimeOptions {
  readonly baseDir: string;
  readonly modelsDir?: string;
  readonly port?: number;
  readonly threads?: number;
  readonly signal?: AbortSignal;
  readonly onProgress?: (
    receivedBytes: number,
    totalBytes: number | null,
    speedBytesPerSec?: number | null,
  ) => void;
  readonly githubMirrorPrefixes?: readonly string[];
  /** Test seam overrides; production always uses official pinned artifact & GitHub allowlist. */
  readonly artifact?: PinnedLlamaRuntimeArtifact;
  readonly allowedDomains?: readonly string[];
  readonly redirectAllowedDomains?: readonly string[];
  readonly fetchFn?: ArtifactFetchFn;
  readonly guard?: ArtifactUrlGuard;
}

export interface DownloadLlamaRuntimeResult {
  readonly runtimeRoot: string;
  readonly manifestPath: string;
  readonly executablePath: string;
  readonly archiveSha256: string;
  readonly archiveBytes: number;
  readonly buildId: string;
  readonly catalog: LocalLlamaCatalog;
}

async function computeFileSha256(filePath: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath, { signal })) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

async function collectHashedFiles(
  root: string,
  signal?: AbortSignal,
  prefix = '',
): Promise<Array<{ path: string; bytes: number; sha256: string }>> {
  const entries = await readdir(path.join(root, prefix), { withFileTypes: true });
  const collected: Array<{ path: string; bytes: number; sha256: string }> = [];
  for (const entry of entries) {
    signal?.throwIfAborted();
    const relative = prefix + entry.name;
    const full = path.join(root, relative);
    if (entry.isSymbolicLink()) {
      throw new LocalLlamaError('runtime-inventory-not-ordinary');
    }
    if (entry.isDirectory()) {
      collected.push(...(await collectHashedFiles(root, signal, `${relative}/`)));
    } else if (entry.isFile()) {
      const stat = await lstat(full);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0) {
        throw new LocalLlamaError('runtime-inventory-not-ordinary');
      }
      const sha256 = await computeFileSha256(full, signal);
      collected.push({ path: relative, bytes: stat.size, sha256 });
    } else {
      throw new LocalLlamaError('runtime-inventory-not-ordinary');
    }
  }
  return collected.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function findRuntimeExecutable(
  files: ReadonlyArray<{ path: string }>,
  executableName: string,
): string | null {
  const targetLower = executableName.toLowerCase();
  const rootMatch = files.find((file) => file.path.toLowerCase() === targetLower);
  if (rootMatch) return rootMatch.path;
  const nestedMatch = files.find(
    (file) => path.posix.basename(file.path).toLowerCase() === targetLower,
  );
  return nestedMatch?.path ?? null;
}

function findRuntimeLicense(files: ReadonlyArray<{ path: string }>): string | null {
  const preferred = ['license', 'license.txt', 'license-llvm-openmp'];
  for (const candidate of preferred) {
    const found = files.find((file) => file.path.toLowerCase() === candidate);
    if (found) return found.path;
  }
  const byPrefix = files.find((file) =>
    path.posix.basename(file.path).toLowerCase().startsWith('license'),
  );
  return byPrefix?.path ?? null;
}

async function readExistingModelDigest(
  modelsDir: string | undefined,
  signal?: AbortSignal,
): Promise<{ bytes: number; sha256: string } | null> {
  if (!modelsDir) return null;
  const metaPath = path.join(modelsDir, IMPORTED_GGUF_METADATA_FILENAME);
  if (!existsSync(metaPath)) return null;
  try {
    const raw = JSON.parse(await readFile(metaPath, { encoding: 'utf8', signal })) as {
      filename?: unknown;
      bytes?: unknown;
      sha256?: unknown;
    };
    if (
      raw.filename === H2O_GGUF_FILENAME &&
      typeof raw.bytes === 'number' &&
      Number.isSafeInteger(raw.bytes) &&
      raw.bytes >= 64 &&
      typeof raw.sha256 === 'string' &&
      /^[a-f0-9]{64}$/.test(raw.sha256)
    ) {
      return { bytes: raw.bytes, sha256: raw.sha256 };
    }
  } catch {
    // Ignore malformed optional metadata here; admission checks it strictly at load time.
  }
  return null;
}

function resolveDefaultThreads(explicitThreads?: number): number {
  if (
    explicitThreads !== undefined &&
    Number.isSafeInteger(explicitThreads) &&
    explicitThreads > 0
  ) {
    return explicitThreads;
  }
  const logical = cpus().length || 4;
  return Math.max(1, Math.min(8, Math.floor(logical / 2)));
}

/**
 * Download, SHA-256 verify, safely extract (ZipSlip/symlink/zip-bomb protected),
 * inventory-hash, and atomically publish the official `llama-server` runtime into
 * `<baseDir>/runtime` alongside a schema-validated `<baseDir>/catalog.json`.
 */
export async function downloadLlamaRuntime(
  options: DownloadLlamaRuntimeOptions,
): Promise<DownloadLlamaRuntimeResult> {
  const baseDir = path.resolve(options.baseDir);
  const artifact = options.artifact ?? resolveOfficialLlamaRuntimeArtifact();
  const port = options.port ?? DEFAULT_H2O_LLAMA_PORT;
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new LocalLlamaError('invalid-port');
  }
  options.signal?.throwIfAborted();

  await mkdir(baseDir, { recursive: true });
  const stagingDir = path.join(baseDir, `.runtime-staging-${randomUUID()}`);
  const archiveLower = artifact.assetName.toLowerCase();
  const archiveSuffix =
    archiveLower.endsWith('.tar.gz') || archiveLower.endsWith('.tgz')
      ? '.tar.gz'
      : archiveLower.endsWith('.tar.xz') || archiveLower.endsWith('.txz')
        ? '.tar.xz'
        : '.zip';
  const archivePath = path.join(stagingDir, `runtime${archiveSuffix}`);
  const extractDir = path.join(stagingDir, 'runtime');
  const runtimeDir = path.join(baseDir, 'runtime');
  const manifestPath = path.join(baseDir, LOCAL_LLAMA_CATALOG_FILENAME);
  const catalogPartPath = path.join(baseDir, `.catalog-${randomUUID()}.json.part`);
  const backupDir = path.join(baseDir, `.runtime-backup-${randomUUID()}`);

  try {
    await mkdir(stagingDir, { recursive: true });

    const useMirrors = !options.allowedDomains || Boolean(options.githubMirrorPrefixes);
    const candidateUrls = useMirrors
      ? expandGitHubMirrorUrls(
          [artifact.url],
          options.githubMirrorPrefixes ?? GITHUB_MIRROR_PREFIXES,
        )
      : [artifact.url];
    const downloader = new VerifiedArtifactDownloader({
      allowedDomains: options.allowedDomains ?? [
        ...LLAMA_RUNTIME_ALLOWED_DOMAINS,
        ...GITHUB_MIRROR_DOMAINS,
      ],
      redirectAllowedDomains:
        options.redirectAllowedDomains ?? LLAMA_RUNTIME_REDIRECT_ALLOWED_DOMAINS,
      maxBytes: LLAMA_RUNTIME_MAX_ARCHIVE_BYTES,
      fetchFn: options.fetchFn,
      guard: options.guard,
    });
    const downloaded = await downloader.downloadToFile({
      urls: candidateUrls,
      destPath: archivePath,
      resume: true,
      expectedSha256: artifact.expectedSha256,
      requireSha256: true,
      signal: options.signal,
      onProgress: (r, t, s) => options.onProgress?.(r, t ?? artifact.expectedBytes, s),
    });

    options.signal?.throwIfAborted();
    await extractVerifiedArchive(archivePath, extractDir, {
      signal: options.signal,
      maxEntries: LLAMA_RUNTIME_MAX_ZIP_ENTRIES,
      maxUncompressedBytes: LLAMA_RUNTIME_MAX_UNCOMPRESSED_BYTES,
      maxSingleEntryBytes: LLAMA_RUNTIME_MAX_SINGLE_ENTRY_BYTES,
      platform: artifact.target.platform,
      materializeSameDirSonameSymlinks: true,
    });
    await rm(archivePath, { force: true }).catch(() => {});

    options.signal?.throwIfAborted();
    let runtimeFiles = await collectHashedFiles(extractDir, options.signal);
    const executable = findRuntimeExecutable(runtimeFiles, artifact.executableName);
    if (!executable) {
      throw new LocalLlamaError('runtime-executable-missing');
    }
    ensurePosixExecutableMode(path.join(extractDir, executable), artifact.target.platform);
    for (const file of runtimeFiles) {
      if (/\.(?:dylib|so(?:\.\d+)*)$/i.test(file.path)) {
        ensurePosixExecutableMode(path.join(extractDir, file.path), artifact.target.platform);
      }
    }

    let runtimeLicense = findRuntimeLicense(runtimeFiles);
    if (!runtimeLicense) {
      const noticePath = path.join(extractDir, 'LICENSE');
      await writeFile(
        noticePath,
        `llama.cpp (${artifact.buildId}) — MIT License (https://github.com/ggml-org/llama.cpp)\n`,
        'utf8',
      );
      runtimeFiles = await collectHashedFiles(extractDir, options.signal);
      runtimeLicense = 'LICENSE';
    }

    const existingModel = await readExistingModelDigest(options.modelsDir, options.signal);
    const placeholderSha = '0'.repeat(64);
    const catalog: LocalLlamaCatalog = localLlamaCatalogSchema.parse({
      version: 1,
      serverRevision: LLAMA_DECISION_SOURCE_REVISION,
      buildId: artifact.buildId,
      target: {
        platform: artifact.target.platform,
        arch: artifact.target.arch,
        backend: artifact.target.backend,
      },
      executable,
      runtimeFiles,
      runtimeLicense,
      model: {
        id: H2O_CATALOG_PRESET.modelId,
        revision: H2O_DEFAULT_MODEL_REVISION,
        gguf: H2O_GGUF_FILENAME,
        license: H2O_LICENSE_FILENAME,
        files: [
          {
            path: H2O_GGUF_FILENAME,
            bytes: existingModel?.bytes ?? 64,
            sha256: existingModel?.sha256 ?? placeholderSha,
          },
          {
            path: H2O_LICENSE_FILENAME,
            bytes: 1,
            sha256: placeholderSha,
          },
        ],
        questionTypes: [...H2O_LLAMA_COMPATIBILITY.questionTypes],
        maxChoices: H2O_LLAMA_COMPATIBILITY.maxChoices,
        noBatching: true,
      },
      port,
      contextSize: H2O_LLAMA_COMPATIBILITY.contextSize,
      threads: resolveDefaultThreads(options.threads),
      gpuLayers: artifact.target.backend === 'cpu' ? 0 : 99,
    });

    options.signal?.throwIfAborted();
    await writeFile(catalogPartPath, `${JSON.stringify(catalog, null, 2)}\n`, 'utf8');

    await atomicSwapDirectory(extractDir, runtimeDir, {
      backupDir,
      afterSwap: () => rename(catalogPartPath, manifestPath),
    });

    return {
      runtimeRoot: runtimeDir,
      manifestPath,
      executablePath: path.join(runtimeDir, executable),
      archiveSha256: downloaded.sha256,
      archiveBytes: downloaded.byteLength,
      buildId: artifact.buildId,
      catalog,
    };
  } finally {
    await rm(catalogPartPath, { force: true }).catch(() => {});
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
  }
}
