import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  accessSync,
  constants as fsConstants,
  copyFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { app, dialog, BrowserWindow } from 'electron';
import JSZip from 'jszip';
import {
  flatQuoted,
  isMacosSystemJunkName,
  parseFlatYaml,
  researchManagedToolActionInputSchema,
  stringifyFlatYaml,
  type FlatQuotedString,
  type ResearchAsrMode,
  type ResearchManagedToolActionInput,
  type ResearchManagedToolId,
  type ResearchManagedToolProgress,
  type ResearchManagedToolStatus,
  type ResearchManagedToolsSnapshot,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { resolveClosureDataDir } from '../bootstrap/closureUserDirs';
import {
  ensureLinuxShellEnvHydrated,
  getLinuxStaticUserBinDirs,
} from '../bootstrap/linuxShellEnv.js';
import { getLogger } from '../logger';
import {
  copyStagedSharedLibrariesWithMode,
  ensurePosixExecutableMode,
  type ValidateManagedToolPathDeps,
} from '../platform/macosPath';
import {
  DEFAULT_MANAGED_TOOL_VERIFY_TIMEOUT_MS,
  augmentMacosExecutionErrorWithQuarantine,
  getMacosWhisperModelDirs,
  resolveManagedToolProbeTimeoutMs,
  runManagedChildExecAsync,
} from '../platform/macosQuarantine';
import { discoverLinuxSystemBrowsers } from './browser/linuxBrowserSupport';
import { MACOS_BROWSER_APP_SPECS } from './browser/macosProcess';
import {
  MANAGED_TOOL_SET_PATH_REQUIRES_PICKER_ERROR,
  assertRawManagedToolPathValid,
  assertValidManagedToolExecutablePath,
  isAllowedManagedToolExecutableName,
} from './managedToolsPathValidation';
export type { ValidateManagedToolPathDeps };
import { assertPublicHttpUrl } from './netGuard';
import {
  ArtifactIntegrityError,
  ArtifactSecurityError,
  VerifiedArtifactDownloader,
  extractVerifiedArchive,
  formatArtifactTransportError,
  normalizeExpectedSha256,
  type SafeArchiveExtractOptions,
} from '../tools/verifiedArtifactDownloader';

const execFileAsync = promisify(execFile);

type DownloadableToolId = 'ffmpeg' | 'ytDlp' | 'whisper';

export const MANAGED_TOOLS_SWR_TTL_MS = 5 * 60 * 1_000;

export interface ManagedToolsPersistedConfig {
  asrMode: ResearchAsrMode;
  asrModeExplicit?: boolean;
  customPath: Partial<Record<ResearchManagedToolId, string>>;
}

export interface ManagedToolsDeps {
  fetchFn?: (url: string, init?: RequestInit) => Promise<Response>;
  guard?: (url: string, signal?: AbortSignal) => Promise<void>;
  verifyExecFn: (executable: string, args: string[], cwd?: string) => Promise<string>;
  probeVersionFn?: (executable: string, args: string[], cwd?: string) => Promise<string>;
  regQueryFn: (regKey: string) => string | null;
  regQueryAsyncFn?: (regKey: string) => Promise<string | null>;
  nowFn?: () => number;
  pickFileFn: (toolId: ResearchManagedToolId) => Promise<string | null>;
  extractZipFn?: (zipPath: string, destDir: string, signal: AbortSignal) => Promise<void>;
  /** Optional archive extractor options (e.g. `.tar.xz` DI seam for tests). */
  archiveExtractOptions?: Pick<
    SafeArchiveExtractOptions,
    'xzExecutable' | 'xzTimeoutMs' | 'xzDecompressStreamFn'
  >;
  env: NodeJS.ProcessEnv;
  homedir: string;
  platform: NodeJS.Platform;
  arch: string;
  githubMirrorPrefixes: readonly string[];
  systemFallbackDirs: readonly string[];
  toolDownloadUrls?: Partial<
    Record<DownloadableToolId, { binaryUrls: string[]; modelUrls?: string[] }>
  >;
  /**
   * Authoritative main-process SHA-256 checksum manifest (keyed by artifact filename or
   * tool key such as `ffmpeg`, `ytDlp`, `whisper`, `whisperModel`). Never accepted from renderer.
   */
  artifactSha256Manifest?: Readonly<Record<string, string>>;
  /** Optional override for official HTTPS checksum manifest URLs (for testing). */
  checksumManifestUrls?: Partial<Record<DownloadableToolId, string>>;
}

interface ActiveDownload {
  operationId: string;
  controller: AbortController;
  cancelledByUser: boolean;
  progress: ResearchManagedToolProgress;
  promise: Promise<void>;
}

const GITHUB_MIRROR_PREFIXES = [
  '',
  'https://ghfast.top/',
  'https://gh-proxy.com/',
  'https://mirror.ghproxy.com/',
] as const;

const FFMPEG_GITHUB_ZIP_URLS = [
  'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-lgpl.zip',
  'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip',
] as const;

const FFMPEG_WIN_ARM64_ZIP_URLS = [
  'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-winarm64-lgpl.zip',
] as const;

export const FFMPEG_LINUX_X64_TAR_XZ_URLS = [
  'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-linux64-gpl.tar.xz',
] as const;

export const FFMPEG_LINUX_ARM64_TAR_XZ_URLS = [
  'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-linuxarm64-gpl.tar.xz',
] as const;

const WHISPER_GITHUB_ZIP_URLS = [
  'https://github.com/ggml-org/whisper.cpp/releases/latest/download/whisper-bin-x64.zip',
] as const;

const WHISPER_MODEL_URLS = [
  'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin',
  'https://hf-mirror.com/ggerganov/whisper.cpp/resolve/main/ggml-base.bin',
] as const;

/**
 * Trusted HTTPS host allowlist for managed tool downloads (M-P1-08).
 * Any non-HTTPS URL, private/loopback IP, or untrusted redirect domain is rejected by VerifiedArtifactDownloader.
 */
export const MANAGED_TOOLS_ALLOWED_DOMAINS: readonly string[] = Object.freeze([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'githubusercontent.com',
  'gyan.dev',
  'huggingface.co',
  'hf-mirror.com',
  'cdn-lfs.huggingface.co',
  'cdn-lfs-us-1.huggingface.co',
  'cas-bridge.xethub.hf.co',
  'xethub.hf.co',
  'ghfast.top',
  'gh-proxy.com',
  'mirror.ghproxy.com',
]);

/** Official upstream domains allowed to serve authoritative SHA-256 checksum manifests (never 3rd-party mirrors). */
const OFFICIAL_CHECKSUM_ALLOWED_DOMAINS: readonly string[] = Object.freeze([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'githubusercontent.com',
  'gyan.dev',
]);

const OFFICIAL_CHECKSUM_MANIFEST_URLS: Readonly<Partial<Record<DownloadableToolId, string>>> =
  Object.freeze({
    ytDlp: 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/SHA2-256SUMS',
    ffmpeg: 'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/checksums.sha256',
  });

/** Per-artifact official SHA-256 sidecar URLs (prevents cross-source hash mismatch across fallback providers). */
const OFFICIAL_ASSET_CHECKSUM_URLS: Readonly<Record<string, string>> = Object.freeze({
  'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip':
    'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip.sha256',
});

/** Immutable built-in SHA-256 entries for content-addressed / fixed artifacts (never trusted from renderer). */
export const BUILTIN_MANAGED_TOOL_SHA256_MANIFEST: Readonly<Record<string, string>> = Object.freeze(
  {
    // Official Hugging Face ggerganov/whisper.cpp ggml-base.bin immutable LFS SHA-256
    'ggml-base.bin': '60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe',
  },
);

function parseSha256SumsLine(
  text: string,
  assetName: string,
  allowBareDigest = false,
): string | undefined {
  const target = assetName.toLowerCase();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line);
    if (!match) continue;
    const fileField = match[2].trim().replace(/^\.\//, '');
    const base = path.posix.basename(fileField).toLowerCase();
    if (base === target || fileField.toLowerCase() === target) {
      return match[1].toLowerCase();
    }
  }
  if (allowBareDigest) {
    const trimmed = text.trim();
    if (/^[0-9a-f]{64}$/i.test(trimmed)) return trimmed.toLowerCase();
  }
  return undefined;
}

function hasWhisperBinaryChecksum(deps: ManagedToolsDeps): boolean {
  if (deps.checksumManifestUrls?.whisper) return true;
  const manifest = deps.artifactSha256Manifest;
  if (!manifest) return false;
  const baseUrls = deps.toolDownloadUrls?.whisper?.binaryUrls ?? WHISPER_GITHUB_ZIP_URLS;
  let assetName = 'whisper-bin-x64.zip';
  try {
    if (baseUrls[0]) assetName = path.posix.basename(new URL(baseUrls[0]).pathname) || assetName;
  } catch {
    /* fallback */
  }
  return Boolean(
    manifest.whisper || manifest[`whisper:${deps.platform}:${deps.arch}`] || manifest[assetName],
  );
}

function prioritizeDownloadError(prev: unknown, next: unknown): unknown {
  const rank = (e: unknown) =>
    e instanceof ArtifactIntegrityError ? 3 : e instanceof ArtifactSecurityError ? 2 : 1;
  return !prev || rank(next) > rank(prev) ? next : prev;
}

function buildEffectiveToolAllowedDomains(deps: ManagedToolsDeps): string[] {
  const domains = new Set<string>(MANAGED_TOOLS_ALLOWED_DOMAINS);
  const addHttpsHost = (rawUrl: string) => {
    if (!rawUrl) return;
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol === 'https:' && parsed.hostname)
        domains.add(parsed.hostname.toLowerCase());
    } catch {
      /* downloader validates strictly */
    }
  };
  for (const prefix of deps.githubMirrorPrefixes) addHttpsHost(prefix);
  if (deps.toolDownloadUrls) {
    for (const entry of Object.values(deps.toolDownloadUrls)) {
      for (const rawUrl of [...(entry?.binaryUrls ?? []), ...(entry?.modelUrls ?? [])])
        addHttpsHost(rawUrl);
    }
  }
  return [...domains];
}

async function resolveAuthoritativeArtifactSha256(options: {
  toolId: DownloadableToolId;
  manifestKeys: readonly string[];
  assetName: string;
  deps: ManagedToolsDeps;
  signal: AbortSignal;
  checksumUrlOverride?: string | null;
  allowBareDigest?: boolean;
}): Promise<string> {
  const {
    toolId,
    manifestKeys,
    assetName,
    deps,
    signal,
    checksumUrlOverride,
    allowBareDigest = false,
  } = options;
  for (const key of [...manifestKeys, assetName]) {
    const injected = deps.artifactSha256Manifest?.[key];
    if (injected) return normalizeExpectedSha256(injected, true)!;
    const builtin = BUILTIN_MANAGED_TOOL_SHA256_MANIFEST[key];
    if (builtin) return normalizeExpectedSha256(builtin, true)!;
  }

  const checksumUrl =
    checksumUrlOverride !== undefined
      ? checksumUrlOverride
      : (deps.checksumManifestUrls?.[toolId] ?? OFFICIAL_CHECKSUM_MANIFEST_URLS[toolId]);
  if (checksumUrl) {
    const checksumDownloader = new VerifiedArtifactDownloader({
      allowedDomains: OFFICIAL_CHECKSUM_ALLOWED_DOMAINS,
      maxBytes: 512 * 1024,
      fetchFn: deps.fetchFn,
      ...(deps.guard ? { guard: deps.guard } : {}),
    });
    const res = await checksumDownloader.downloadToBuffer({
      url: checksumUrl,
      requireSha256: false,
      signal,
    });
    const parsed = parseSha256SumsLine(res.bytes.toString('utf8'), assetName, allowBareDigest);
    if (parsed) return parsed;
    throw new ArtifactIntegrityError(
      'missing-sha256',
      `官方校验清单中未找到 "${assetName}" 的 SHA-256 摘要，已中止下载执行`,
    );
  }
  throw new ArtifactIntegrityError(
    'missing-sha256',
    `缺少工具产物 "${assetName}" 的权威 SHA-256 校验摘要，拒绝执行未经验签的下载文件`,
  );
}

export function defaultFallbackDirsForPlatform(
  platform: NodeJS.Platform,
  homedir: string,
): string[] {
  if (platform === 'win32') return ['C:\\ProgramData\\chocolatey\\bin', 'C:\\ffmpeg\\bin'];
  if (platform === 'darwin')
    return ['/opt/homebrew/bin', '/usr/local/bin', path.join(homedir, '.local', 'bin')];
  const raw = [
    path.join(homedir, '.local', 'bin'),
    ...getLinuxStaticUserBinDirs(homedir),
    '/usr/local/bin',
    '/usr/bin',
  ];
  return [...new Set([...raw.filter((dir) => dir !== '/snap/bin'), '/snap/bin'])];
}

let rootOverrideForTest: string | null = null;
let depsOverrideForTest: Partial<ManagedToolsDeps> | null = null;

const activeDownloads = new Map<DownloadableToolId, ActiveDownload>();
const lastDownloadErrors = new Map<DownloadableToolId, string>();
const progressListeners = new Set<(snapshot: ResearchManagedToolsSnapshot) => void>();
const versionCache = new Map<
  string,
  { mtimeMs: number; size: number; cachedAt: number; version?: string }
>();
let registryBrowserCache: {
  at: number;
  entries: Array<{ backend: 'chrome' | 'edge' | 'brave'; path: string; label: string }>;
} | null = null;
let snapshotSwrCache: {
  fingerprint: string;
  cachedAt: number;
  snapshot: ResearchManagedToolsSnapshot;
} | null = null;
let inflightBackgroundProbe: Promise<ResearchManagedToolsSnapshot> | null = null;

export function _setManagedToolsRootForTest(dir: string | null): void {
  rootOverrideForTest = dir;
  snapshotSwrCache = null;
}

export function _setManagedToolsDepsForTest(deps: Partial<ManagedToolsDeps> | null): void {
  depsOverrideForTest = deps;
  snapshotSwrCache = null;
}

export function _resetManagedToolsStateForTest(): void {
  for (const active of activeDownloads.values()) {
    active.cancelledByUser = true;
    active.controller.abort();
  }
  activeDownloads.clear();
  lastDownloadErrors.clear();
  versionCache.clear();
  registryBrowserCache = null;
  snapshotSwrCache = null;
  inflightBackgroundProbe = null;
}

function currentDeps(): ManagedToolsDeps {
  const effectivePlatform = depsOverrideForTest?.platform ?? process.platform;
  const effectiveHomedir = depsOverrideForTest?.homedir ?? os.homedir();
  const defaultSystemFallbackDirs = depsOverrideForTest?.env
    ? []
    : defaultFallbackDirsForPlatform(effectivePlatform, effectiveHomedir);
  const syntheticTestDnsResolver = async () => ['93.184.216.34'];
  const defaultGuard = depsOverrideForTest?.fetchFn
    ? (url: string, signal?: AbortSignal) =>
        assertPublicHttpUrl(url, [], syntheticTestDnsResolver, signal)
    : undefined;
  return {
    fetchFn: undefined,
    guard: defaultGuard,
    verifyExecFn: defaultVerifyExec,
    regQueryFn: defaultRegQuery,
    pickFileFn: defaultPickFile,
    env: process.env,
    homedir: effectiveHomedir,
    platform: effectivePlatform,
    arch: process.arch,
    githubMirrorPrefixes: GITHUB_MIRROR_PREFIXES,
    systemFallbackDirs: defaultSystemFallbackDirs,
    ...depsOverrideForTest,
  };
}

export function resolveManagedSystemFallbackDirs(): readonly string[] {
  return currentDeps().systemFallbackDirs;
}

function getUserDataRoot(): string {
  if (rootOverrideForTest) return rootOverrideForTest;
  try {
    return app.getPath('userData');
  } catch {
    return resolveClosureDataDir();
  }
}

export function getManagedToolsConfigPath(): string {
  return path.join(getUserDataRoot(), 'config', 'managed-tools.yaml');
}

export function getManagedToolsDir(): string {
  return path.join(getUserDataRoot(), 'managed-tools');
}

export function readManagedToolsConfig(): ManagedToolsPersistedConfig {
  try {
    const file = getManagedToolsConfigPath();
    if (!existsSync(file)) return { asrMode: 'api', asrModeExplicit: false, customPath: {} };
    const raw = parseFlatYaml(readFileSync(file, 'utf8')) as Record<string, unknown>;
    const asrModeExplicit = raw.asrMode === 'local' || raw.asrMode === 'api';
    const asrMode: ResearchAsrMode = raw.asrMode === 'local' ? 'local' : 'api';
    const customPath: Partial<Record<ResearchManagedToolId, string>> = {};
    for (const id of ['ffmpeg', 'ytDlp', 'whisper', 'browser'] as const) {
      const val = raw[`customPath.${id}`];
      if (typeof val === 'string' && val.trim().length > 0) {
        customPath[id] = val.trim();
      }
    }
    return { asrMode, asrModeExplicit, customPath };
  } catch {
    return { asrMode: 'api', asrModeExplicit: false, customPath: {} };
  }
}

export function writeManagedToolsConfig(config: ManagedToolsPersistedConfig): void {
  const file = getManagedToolsConfigPath();
  const dir = path.dirname(file);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const flat: Record<string, string | number | boolean | null | FlatQuotedString> = {};
  if (config.asrModeExplicit) {
    flat.asrMode = config.asrMode;
  }
  for (const id of ['ffmpeg', 'ytDlp', 'whisper', 'browser'] as const) {
    const val = config.customPath[id]?.trim();
    if (val) flat[`customPath.${id}`] = flatQuoted(val);
  }
  atomicWriteFileSync(file, stringifyFlatYaml(flat), 'utf8');
  snapshotSwrCache = null;
}

function resolveEffectiveAsrMode(
  config: ManagedToolsPersistedConfig,
  whisperResult: { status: ResearchManagedToolStatus; whisperModelReady: boolean },
): ResearchAsrMode {
  if (config.asrModeExplicit) {
    return config.asrMode;
  }
  if (whisperResult.status.state === 'ready' && whisperResult.whisperModelReady) {
    return 'local';
  }
  return 'api';
}

export function getResearchAsrMode(): ResearchAsrMode {
  const config = readManagedToolsConfig();
  if (config.asrModeExplicit) return config.asrMode;
  return resolveEffectiveAsrMode(config, probeWhisper(config, currentDeps()));
}

function exeSuffix(platform: NodeJS.Platform): string {
  return platform === 'win32' ? '.exe' : '';
}

function isRegularFile(filePath: string | undefined): filePath is string {
  if (!filePath || !path.isAbsolute(filePath)) return false;
  try {
    if (!existsSync(filePath) || !statSync(filePath).isFile()) return false;
    if (process.platform === 'linux' && currentDeps().platform === 'linux') {
      accessSync(filePath, fsConstants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function findInPath(
  binaryNames: readonly string[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | undefined {
  const pathRaw = env.PATH ?? env.Path ?? '';
  const dirs = pathRaw
    .split(path.delimiter)
    .map((d) => d.replace(/^"|"$/g, '').trim())
    .filter(Boolean);
  for (const dir of dirs) {
    for (const base of binaryNames) {
      const hasExt = platform === 'win32' && /\.(exe|cmd|bat)$/i.test(base);
      const candidate = path.join(dir, hasExt ? base : base + exeSuffix(platform));
      if (isRegularFile(candidate)) return candidate;
    }
  }
  return undefined;
}

function findRecursiveFile(
  rootDir: string,
  targetFileNamesLower: ReadonlySet<string>,
  maxDepth = 4,
  depth = 0,
): string | undefined {
  if (depth > maxDepth || !existsSync(rootDir)) return undefined;
  let entries;
  try {
    entries = readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return undefined;
  }
  for (const entry of entries) {
    if (entry.isFile() && targetFileNamesLower.has(entry.name.toLowerCase())) {
      const full = path.join(rootDir, entry.name);
      if (isRegularFile(full)) return full;
    }
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      const found = findRecursiveFile(
        path.join(rootDir, entry.name),
        targetFileNamesLower,
        maxDepth,
        depth + 1,
      );
      if (found) return found;
    }
  }
  return undefined;
}

function findInWingetPackages(
  env: NodeJS.ProcessEnv,
  packageMatcher: RegExp,
  exeNamesLower: readonly string[],
): string | undefined {
  const localAppData = env.LOCALAPPDATA;
  if (!localAppData) return undefined;

  const linksDir = path.join(localAppData, 'Microsoft', 'WinGet', 'Links');
  for (const exe of exeNamesLower) {
    const linkCandidate = path.join(linksDir, exe);
    if (isRegularFile(linkCandidate)) return linkCandidate;
  }

  const packagesDir = path.join(localAppData, 'Microsoft', 'WinGet', 'Packages');
  if (!existsSync(packagesDir)) return undefined;
  let pkgDirs;
  try {
    pkgDirs = readdirSync(packagesDir, { withFileTypes: true });
  } catch {
    return undefined;
  }
  const targetSet = new Set(exeNamesLower.map((n) => n.toLowerCase()));
  for (const entry of pkgDirs) {
    if (!entry.isDirectory() || !packageMatcher.test(entry.name)) continue;
    const found = findRecursiveFile(path.join(packagesDir, entry.name), targetSet, 4);
    if (found) return found;
  }
  return undefined;
}

function peekCachedVersion(executablePath: string): string | undefined {
  try {
    const stat = statSync(executablePath);
    const cached = versionCache.get(executablePath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.version;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

async function defaultProbeVersionExec(
  executablePath: string,
  args: string[],
  cwd?: string,
): Promise<string> {
  const platform = currentDeps().platform;
  return runManagedChildExecAsync(executablePath, args, {
    cwd,
    platform,
    timeoutMs: resolveManagedToolProbeTimeoutMs(executablePath, platform),
    label: 'managed-tool-probe',
  });
}

async function probeExecutableVersionAsync(
  executablePath: string | undefined,
  args: string[],
  deps: ManagedToolsDeps,
  force = false,
): Promise<string | undefined> {
  if (!executablePath) return undefined;
  const now = (deps.nowFn ?? Date.now)();
  try {
    const stat = statSync(executablePath);
    const cached = versionCache.get(executablePath);
    if (
      !force &&
      cached &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.size === stat.size &&
      now - cached.cachedAt < MANAGED_TOOLS_SWR_TTL_MS
    ) {
      return cached.version;
    }
    if (depsOverrideForTest && !depsOverrideForTest.probeVersionFn) {
      versionCache.set(executablePath, {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        cachedAt: now,
        version: cached?.version,
      });
      return cached?.version;
    }
    const runner = deps.probeVersionFn ?? defaultProbeVersionExec;
    const raw = await runner(executablePath, args, path.dirname(executablePath));
    const firstLine = raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean)
      ?.slice(0, 96);
    versionCache.set(executablePath, {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      cachedAt: (deps.nowFn ?? Date.now)(),
      version: firstLine,
    });
    return firstLine;
  } catch {
    return undefined;
  }
}

function readCachedVersion(
  executablePath: string,
  _args: string[],
  _deps: ManagedToolsDeps,
): string | undefined {
  return peekCachedVersion(executablePath);
}

// ── Tier 1 Discovery per Tool ──

function discoverSystemOrManagedFfprobe(
  ffmpegPath: string | undefined,
  deps: ManagedToolsDeps,
): string | undefined {
  const ext = exeSuffix(deps.platform);
  if (ffmpegPath) {
    const sibling = path.join(path.dirname(ffmpegPath), `ffprobe${ext}`);
    if (isRegularFile(sibling)) return sibling;
  }
  const managed = path.join(getManagedToolsDir(), 'ffmpeg', `ffprobe${ext}`);
  if (isRegularFile(managed)) return managed;
  const fromPath = findInPath(['ffprobe'], deps.env, deps.platform);
  if (fromPath) return fromPath;
  if (deps.platform === 'win32') {
    const winget = findInWingetPackages(deps.env, /^(Gyan\.FFmpeg|BtbN\.FFmpeg)/i, ['ffprobe.exe']);
    if (winget) return winget;
    const scoop = path.join(
      deps.homedir,
      'scoop',
      'apps',
      'ffmpeg',
      'current',
      'bin',
      'ffprobe.exe',
    );
    if (isRegularFile(scoop)) return scoop;
  }
  const fallback = deps.systemFallbackDirs
    .map((dir) => path.join(dir, `ffprobe${ext}`))
    .find(isRegularFile);
  if (fallback) return fallback;
  return undefined;
}

function probeFfmpeg(
  config: ManagedToolsPersistedConfig,
  deps: ManagedToolsDeps,
): ResearchManagedToolStatus {
  const ext = exeSuffix(deps.platform);
  const isLinuxFfmpegSupported =
    deps.platform === 'linux' && (deps.arch === 'x64' || deps.arch === 'arm64');
  const canDownload =
    deps.platform === 'win32' || isLinuxFfmpegSupported || Boolean(deps.toolDownloadUrls?.ffmpeg);
  const installCommand =
    deps.platform === 'win32'
      ? 'winget install Gyan.FFmpeg'
      : deps.platform === 'darwin'
        ? 'brew install ffmpeg'
        : 'sudo apt install ffmpeg  # 或 dnf / pacman 安装 ffmpeg';
  const installGuideUrl = 'https://ffmpeg.org/download.html';

  const active = activeDownloads.get('ffmpeg');
  if (active) {
    return {
      id: 'ffmpeg',
      state: 'downloading',
      source: 'managed',
      canDownload,
      installCommand,
      installGuideUrl,
      progress: { ...active.progress },
    };
  }

  const downloadErr = lastDownloadErrors.get('ffmpeg');
  const custom = config.customPath.ffmpeg;
  if (custom) {
    if (isRegularFile(custom)) {
      const ffprobe = discoverSystemOrManagedFfprobe(custom, deps);
      return {
        id: 'ffmpeg',
        state: 'ready',
        source: 'custom',
        executablePath: custom,
        ...(ffprobe ? { auxExecutablePath: ffprobe } : {}),
        version: readCachedVersion(custom, ['-version'], deps),
        label: 'FFmpeg（手动指定）',
        canDownload,
        installCommand,
        installGuideUrl,
      };
    }
    return {
      id: 'ffmpeg',
      state: 'error',
      source: 'custom',
      executablePath: custom,
      canDownload,
      installCommand,
      installGuideUrl,
      errorMessage: '手动指定的 FFmpeg 可执行文件不存在，请重新选择或恢复自动识别。',
    };
  }

  const managedExe = path.join(getManagedToolsDir(), 'ffmpeg', `ffmpeg${ext}`);
  if (isRegularFile(managedExe)) {
    const ffprobe = discoverSystemOrManagedFfprobe(managedExe, deps);
    return {
      id: 'ffmpeg',
      state: 'ready',
      source: 'managed',
      executablePath: managedExe,
      ...(ffprobe ? { auxExecutablePath: ffprobe } : {}),
      version: readCachedVersion(managedExe, ['-version'], deps),
      label: 'FFmpeg（内置托管组件）',
      canDownload,
      installCommand,
      installGuideUrl,
    };
  }

  let systemExe = findInPath(['ffmpeg'], deps.env, deps.platform);
  if (!systemExe && deps.platform === 'win32') {
    systemExe =
      findInWingetPackages(deps.env, /^(Gyan\.FFmpeg|BtbN\.FFmpeg)/i, ['ffmpeg.exe']) ??
      [path.join(deps.homedir, 'scoop', 'apps', 'ffmpeg', 'current', 'bin', 'ffmpeg.exe')].find(
        isRegularFile,
      );
  }
  if (!systemExe) {
    systemExe = deps.systemFallbackDirs
      .map((dir) => path.join(dir, `ffmpeg${ext}`))
      .find(isRegularFile);
  }
  if (systemExe) {
    const ffprobe = discoverSystemOrManagedFfprobe(systemExe, deps);
    return {
      id: 'ffmpeg',
      state: 'ready',
      source: 'system',
      executablePath: systemExe,
      ...(ffprobe ? { auxExecutablePath: ffprobe } : {}),
      version: readCachedVersion(systemExe, ['-version'], deps),
      label: 'FFmpeg（系统已安装）',
      canDownload,
      installCommand,
      installGuideUrl,
    };
  }

  return {
    id: 'ffmpeg',
    state: downloadErr ? 'error' : 'missing',
    source: 'none',
    canDownload,
    installCommand,
    installGuideUrl,
    ...(downloadErr ? { errorMessage: downloadErr } : {}),
  };
}

function probeYtDlp(
  config: ManagedToolsPersistedConfig,
  deps: ManagedToolsDeps,
): ResearchManagedToolStatus {
  const ext = exeSuffix(deps.platform);
  const canDownload = true;
  const installCommand =
    deps.platform === 'win32'
      ? 'winget install yt-dlp.yt-dlp'
      : deps.platform === 'darwin'
        ? 'brew install yt-dlp'
        : 'pipx install yt-dlp';
  const installGuideUrl = 'https://github.com/yt-dlp/yt-dlp#installation';

  const active = activeDownloads.get('ytDlp');
  if (active) {
    return {
      id: 'ytDlp',
      state: 'downloading',
      source: 'managed',
      canDownload,
      installCommand,
      installGuideUrl,
      progress: { ...active.progress },
    };
  }

  const downloadErr = lastDownloadErrors.get('ytDlp');
  const custom = config.customPath.ytDlp;
  if (custom) {
    if (isRegularFile(custom)) {
      return {
        id: 'ytDlp',
        state: 'ready',
        source: 'custom',
        executablePath: custom,
        version: readCachedVersion(custom, ['--version'], deps),
        label: 'yt-dlp（手动指定）',
        canDownload,
        installCommand,
        installGuideUrl,
      };
    }
    return {
      id: 'ytDlp',
      state: 'error',
      source: 'custom',
      executablePath: custom,
      canDownload,
      installCommand,
      installGuideUrl,
      errorMessage: '手动指定的 yt-dlp 可执行文件不存在，请重新选择或恢复自动识别。',
    };
  }

  const managedExe = path.join(getManagedToolsDir(), 'yt-dlp', `yt-dlp${ext}`);
  if (isRegularFile(managedExe)) {
    return {
      id: 'ytDlp',
      state: 'ready',
      source: 'managed',
      executablePath: managedExe,
      version: readCachedVersion(managedExe, ['--version'], deps),
      label: 'yt-dlp（内置托管组件）',
      canDownload,
      installCommand,
      installGuideUrl,
    };
  }

  let systemExe = findInPath(['yt-dlp'], deps.env, deps.platform);
  if (!systemExe && deps.platform === 'win32') {
    systemExe =
      findInWingetPackages(deps.env, /^yt-dlp\.yt-dlp/i, ['yt-dlp.exe']) ??
      [path.join(deps.homedir, 'scoop', 'apps', 'yt-dlp', 'current', 'yt-dlp.exe')].find(
        isRegularFile,
      );
  }
  if (!systemExe) {
    systemExe = deps.systemFallbackDirs
      .map((dir) => path.join(dir, `yt-dlp${ext}`))
      .find(isRegularFile);
  }
  if (systemExe) {
    return {
      id: 'ytDlp',
      state: 'ready',
      source: 'system',
      executablePath: systemExe,
      version: readCachedVersion(systemExe, ['--version'], deps),
      label: 'yt-dlp（系统已安装）',
      canDownload,
      installCommand,
      installGuideUrl,
    };
  }

  return {
    id: 'ytDlp',
    state: downloadErr ? 'error' : 'missing',
    source: 'none',
    canDownload,
    installCommand,
    installGuideUrl,
    ...(downloadErr ? { errorMessage: downloadErr } : {}),
  };
}

function getBundledWhisperDir(): string | undefined {
  if (rootOverrideForTest) return undefined;
  const resourcesRoot = process.resourcesPath;
  if (!resourcesRoot || !path.isAbsolute(resourcesRoot)) return undefined;
  for (const sub of [
    path.join(resourcesRoot, 'local-embedding', 'whisper'),
    path.join(resourcesRoot, 'managed-tools', 'whisper'),
  ]) {
    if (existsSync(sub)) return sub;
  }
  return undefined;
}

function findWhisperModelFile(
  whisperExe?: string,
  deps?: Pick<ManagedToolsDeps, 'homedir' | 'platform'>,
): string | undefined {
  const effective = deps ?? currentDeps();
  const candidates: string[] = [];
  const managedModelsDir = path.join(getManagedToolsDir(), 'whisper', 'models');
  candidates.push(path.join(managedModelsDir, 'ggml-base.bin'));
  const scanDirs: string[] = [managedModelsDir];
  const bundledWhisperDir = getBundledWhisperDir();
  if (bundledWhisperDir) {
    const bundledModelsDir = path.join(bundledWhisperDir, 'models');
    candidates.push(
      path.join(bundledModelsDir, 'ggml-base.bin'),
      path.join(bundledWhisperDir, 'ggml-base.bin'),
    );
    scanDirs.push(bundledModelsDir, bundledWhisperDir);
  }
  if (whisperExe) {
    const exeDir = path.dirname(whisperExe);
    scanDirs.push(path.join(exeDir, 'models'), exeDir, path.join(exeDir, '..', 'models'));
  }
  scanDirs.push(...getMacosWhisperModelDirs(effective.homedir, effective.platform));
  for (const dir of scanDirs) {
    if (!existsSync(dir)) continue;
    try {
      for (const name of readdirSync(dir)) {
        if (isMacosSystemJunkName(name)) continue;
        if (name.toLowerCase().endsWith('.bin')) candidates.push(path.join(dir, name));
      }
    } catch {
      /* ignore */
    }
  }
  for (const file of candidates) {
    try {
      if (existsSync(file)) {
        const st = statSync(file);
        if (st.isFile() && st.size > 0) return file;
      }
    } catch {
      /* ignore */
    }
  }
  return undefined;
}

function discoverWhisperExecutables(
  config: ManagedToolsPersistedConfig,
  deps: ManagedToolsDeps,
): { customExe?: string; managedExe?: string; systemExe?: string } {
  const custom = config.customPath.whisper;
  const customExe = custom && isRegularFile(custom) ? custom : undefined;

  const managedWhisperDir = path.join(getManagedToolsDir(), 'whisper');
  const managedNames =
    deps.platform === 'win32'
      ? ['whisper-cli.exe', 'main.exe', 'faster-whisper-xxl.exe']
      : ['whisper-cli', 'whisper-cpp', 'main'];
  const bundledWhisperDir = getBundledWhisperDir();
  const managedExe =
    managedNames.map((n) => path.join(managedWhisperDir, n)).find(isRegularFile) ??
    findRecursiveFile(managedWhisperDir, new Set(managedNames.map((n) => n.toLowerCase())), 2) ??
    (bundledWhisperDir
      ? (managedNames.map((n) => path.join(bundledWhisperDir, n)).find(isRegularFile) ??
        findRecursiveFile(bundledWhisperDir, new Set(managedNames.map((n) => n.toLowerCase())), 2))
      : undefined);

  const systemBinaryNames =
    deps.platform === 'win32'
      ? ['whisper-cli', 'faster-whisper-xxl', 'whisper-cpp']
      : ['whisper-cli', 'whisper-cpp'];
  let systemExe = findInPath(systemBinaryNames, deps.env, deps.platform);
  if (!systemExe && deps.platform === 'win32') {
    systemExe =
      findInWingetPackages(deps.env, /whisper/i, [
        'whisper-cli.exe',
        'main.exe',
        'faster-whisper-xxl.exe',
      ]) ??
      [
        path.join(deps.homedir, 'scoop', 'apps', 'whisper-cpp', 'current', 'whisper-cli.exe'),
        path.join(deps.homedir, 'scoop', 'apps', 'whisper-cpp', 'current', 'main.exe'),
      ].find(isRegularFile);
  }
  if (!systemExe) {
    for (const dir of deps.systemFallbackDirs) {
      for (const base of systemBinaryNames) {
        const candidate = path.join(dir, base + exeSuffix(deps.platform));
        if (isRegularFile(candidate)) {
          systemExe = candidate;
          break;
        }
      }
      if (systemExe) break;
    }
  }
  return { customExe, managedExe, systemExe };
}

function probeWhisper(
  config: ManagedToolsPersistedConfig,
  deps: ManagedToolsDeps,
): { status: ResearchManagedToolStatus; whisperModelReady: boolean } {
  const hasFullBundleDownload =
    (deps.platform === 'win32' || Boolean(deps.toolDownloadUrls?.whisper?.binaryUrls)) &&
    hasWhisperBinaryChecksum(deps);
  const installCommand =
    deps.platform === 'win32'
      ? 'winget install GeorgiGerganov.Whisper.cpp'
      : deps.platform === 'darwin'
        ? 'brew install whisper-cpp'
        : '通过系统包管理器或源码编译安装 whisper.cpp（推荐优先使用云端语音 API）';
  const installGuideUrl = 'https://github.com/ggml-org/whisper.cpp';

  const { customExe, managedExe, systemExe } = discoverWhisperExecutables(config, deps);
  const detectedAnyExe = customExe ?? managedExe ?? systemExe;
  const canDownload =
    hasFullBundleDownload || Boolean(detectedAnyExe) || activeDownloads.has('whisper');

  const active = activeDownloads.get('whisper');
  if (active) {
    return {
      status: {
        id: 'whisper',
        state: 'downloading',
        source: 'managed',
        canDownload,
        installCommand,
        installGuideUrl,
        progress: { ...active.progress },
      },
      whisperModelReady: Boolean(findWhisperModelFile(detectedAnyExe, deps)),
    };
  }

  const downloadErr = lastDownloadErrors.get('whisper');
  const custom = config.customPath.whisper;
  if (custom) {
    if (customExe) {
      const modelPath = findWhisperModelFile(customExe, deps);
      const isFasterWhisper = /faster-whisper/i.test(path.basename(customExe));
      return {
        status: {
          id: 'whisper',
          state: 'ready',
          source: 'custom',
          executablePath: customExe,
          ...(modelPath ? { auxExecutablePath: modelPath } : {}),
          label:
            modelPath || isFasterWhisper
              ? 'Whisper（手动指定）'
              : 'Whisper（手动指定，尚缺离线语音模型，可一键补齐）',
          canDownload,
          installCommand,
          installGuideUrl,
        },
        whisperModelReady: Boolean(modelPath) || isFasterWhisper,
      };
    }
    return {
      status: {
        id: 'whisper',
        state: 'error',
        source: 'custom',
        executablePath: custom,
        canDownload,
        installCommand,
        installGuideUrl,
        errorMessage: '手动指定的 Whisper 可执行文件不存在，请重新选择或恢复自动识别。',
      },
      whisperModelReady: Boolean(findWhisperModelFile(undefined, deps)),
    };
  }

  const managedModel = findWhisperModelFile(managedExe, deps);
  if (managedExe && managedModel) {
    return {
      status: {
        id: 'whisper',
        state: 'ready',
        source: 'managed',
        executablePath: managedExe,
        auxExecutablePath: managedModel,
        label: 'whisper.cpp + ggml-base（内置离线组件）',
        canDownload,
        installCommand,
        installGuideUrl,
      },
      whisperModelReady: true,
    };
  }

  if (systemExe) {
    const modelPath = findWhisperModelFile(systemExe, deps);
    const isFasterWhisper = /faster-whisper/i.test(path.basename(systemExe));
    if (modelPath || isFasterWhisper) {
      return {
        status: {
          id: 'whisper',
          state: 'ready',
          source: 'system',
          executablePath: systemExe,
          ...(modelPath ? { auxExecutablePath: modelPath } : {}),
          label: 'Whisper（系统已安装）',
          canDownload,
          installCommand,
          installGuideUrl,
        },
        whisperModelReady: true,
      };
    }
  }

  const missingBinaryLabel =
    deps.platform === 'win32'
      ? '未检测到 whisper-cli.exe，请先手动安装或指定程序，随后可一键补齐 ggml-base.bin 离线模型（或使用云端语音 API）'
      : deps.platform === 'darwin'
        ? '未检测到 whisper-cli，请运行 brew install whisper-cpp 安装后再一键补齐模型（或使用云端语音 API）'
        : '未检测到 whisper-cli，Linux 请通过系统包管理器或源码编译安装 whisper.cpp（推荐优先使用云端语音 API）';

  return {
    status: {
      id: 'whisper',
      state: downloadErr ? 'error' : 'missing',
      source: 'none',
      ...(managedExe || systemExe ? { executablePath: managedExe ?? systemExe } : {}),
      canDownload,
      installCommand,
      installGuideUrl,
      ...(downloadErr
        ? { errorMessage: downloadErr }
        : managedExe || systemExe
          ? { label: '已检测到 Whisper 程序，尚缺离线语音模型（可一键补齐）' }
          : !hasFullBundleDownload
            ? { label: missingBinaryLabel }
            : {}),
    },
    whisperModelReady: Boolean(managedModel),
  };
}

function defaultRegQuery(_regKey: string): string | null {
  // Synchronous reg.exe spawning is banned on the main-process UI path;
  // registry browser paths are populated asynchronously into `registryBrowserCache`
  // via `refreshRegistryBrowserCacheAsync`. Unit tests may still inject `regQueryFn`.
  return null;
}

async function defaultRegQueryAsync(regKey: string): Promise<string | null> {
  if (process.platform !== 'win32') return null;
  const sysRoot = process.env.SystemRoot ?? 'C:\\Windows';
  const regExe = path.join(sysRoot, 'System32', 'reg.exe');
  try {
    const { stdout } = await execFileAsync(regExe, ['query', regKey, '/ve'], {
      windowsHide: true,
      timeout: 2_000,
      encoding: 'utf8',
    });
    return stdout ?? null;
  } catch {
    return null;
  }
}

async function refreshRegistryBrowserCacheAsync(
  deps: ManagedToolsDeps,
  force = false,
): Promise<void> {
  if (deps.platform !== 'win32') return;
  if (depsOverrideForTest?.regQueryFn && !depsOverrideForTest.regQueryAsyncFn) return;
  const now = (deps.nowFn ?? Date.now)();
  if (!force && registryBrowserCache && now - registryBrowserCache.at < MANAGED_TOOLS_SWR_TTL_MS) {
    return;
  }
  const queryAsync =
    deps.regQueryAsyncFn ?? (depsOverrideForTest ? async () => null : defaultRegQueryAsync);
  const regSpecs: Array<{ backend: 'chrome' | 'edge' | 'brave'; exe: string; label: string }> = [
    { backend: 'chrome', exe: 'chrome.exe', label: 'Google Chrome' },
    { backend: 'edge', exe: 'msedge.exe', label: 'Microsoft Edge' },
    { backend: 'brave', exe: 'brave.exe', label: 'Brave Browser' },
  ];
  const regEntries = (
    await Promise.all(
      regSpecs.map(async (spec) => {
        const [hkcuOut, hklmOut] = await Promise.all([
          queryAsync(`HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${spec.exe}`),
          queryAsync(`HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${spec.exe}`),
        ]);
        const parsed =
          parseRegQueryDefaultValue(hkcuOut, deps.env) ??
          parseRegQueryDefaultValue(hklmOut, deps.env);
        return parsed ? { backend: spec.backend, path: parsed, label: spec.label } : null;
      }),
    )
  ).filter(
    (entry): entry is { backend: 'chrome' | 'edge' | 'brave'; path: string; label: string } =>
      entry !== null,
  );

  registryBrowserCache = { at: (deps.nowFn ?? Date.now)(), entries: regEntries };
}

function expandWindowsEnvVars(raw: string, env: NodeJS.ProcessEnv): string {
  return raw.replace(
    /%([^%]+)%/g,
    (full, name: string) => env[name] ?? env[name.toUpperCase()] ?? full,
  );
}

export function parseRegQueryDefaultValue(
  output: string | null,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (!output) return undefined;
  for (const line of output.split(/\r?\n/)) {
    const match = /\bREG_(?:EXPAND_)?SZ\s+(.+)$/i.exec(line.trim());
    if (!match) continue;
    let candidate = match[1].trim();
    if (candidate.startsWith('"')) {
      const endQuote = candidate.indexOf('"', 1);
      candidate = endQuote > 0 ? candidate.slice(1, endQuote) : candidate.replace(/^"+|"+$/g, '');
    }
    candidate = expandWindowsEnvVars(candidate.trim(), env);
    if (isRegularFile(candidate)) return candidate;
  }
  return undefined;
}

export function resolveSelectedExecutablePath(rawPath: string, platform: NodeJS.Platform): string {
  const resolved = path.resolve(rawPath.trim());
  if (platform === 'darwin' && /\.app$/i.test(resolved)) {
    try {
      if (existsSync(resolved) && statSync(resolved).isDirectory()) {
        const contentsDir = path.join(resolved, 'Contents');
        const macosDir = path.join(contentsDir, 'MacOS');
        const plistPath = path.join(contentsDir, 'Info.plist');
        if (isRegularFile(plistPath)) {
          const plistText = readFileSync(plistPath, 'utf8');
          const match =
            /<key>\s*CFBundleExecutable\s*<\/key>\s*<string>\s*([^<]+?)\s*<\/string>/i.exec(
              plistText,
            );
          const execName = match?.[1]?.trim();
          if (execName && !execName.includes('/') && !execName.includes('\\')) {
            const candidate = path.join(macosDir, execName);
            if (isRegularFile(candidate)) return candidate;
          }
        }
        const appStem = path.basename(resolved).replace(/\.app$/i, '');
        const stemCandidate = path.join(macosDir, appStem);
        if (isRegularFile(stemCandidate)) return stemCandidate;
        if (existsSync(macosDir) && statSync(macosDir).isDirectory()) {
          const entries = readdirSync(macosDir, { withFileTypes: true }).filter((e) => e.isFile());
          const execEntry =
            entries.find((e) => {
              try {
                return (statSync(path.join(macosDir, e.name)).mode & 0o111) !== 0;
              } catch {
                return false;
              }
            }) ?? entries[0];
          if (execEntry) {
            const fallbackCandidate = path.join(macosDir, execEntry.name);
            if (isRegularFile(fallbackCandidate)) return fallbackCandidate;
          }
        }
      }
    } catch {
      // Fall back to resolved path; caller validates regular file.
    }
  }
  return resolved;
}

function inferBrowserLabel(executablePath: string): string {
  const lower = path.basename(executablePath).toLowerCase();
  if (
    lower.includes('msedge') ||
    lower.includes('microsoft-edge') ||
    lower.includes('microsoft.edge')
  )
    return 'Microsoft Edge';
  if (lower.includes('chromium')) return 'Chromium';
  if (lower.includes('chrome')) return 'Google Chrome';
  if (lower.includes('brave')) return 'Brave Browser';
  if (lower === 'arc') return 'Arc';
  if (lower.includes('vivaldi')) return 'Vivaldi';
  return path.basename(executablePath);
}

function discoverSystemBrowsers(
  deps: ManagedToolsDeps,
): Array<{ backend: 'chrome' | 'edge' | 'brave'; path: string; label: string }> {
  const results: Array<{ backend: 'chrome' | 'edge' | 'brave'; path: string; label: string }> = [];
  const seen = new Set<string>();
  const pushIfValid = (
    backend: 'chrome' | 'edge' | 'brave',
    candidate: string | undefined,
    label: string,
  ) => {
    if (!candidate || !isRegularFile(candidate)) return;
    const norm =
      deps.platform === 'win32' || deps.platform === 'darwin' ? candidate.toLowerCase() : candidate;
    if (seen.has(norm)) return;
    seen.add(norm);
    results.push({ backend, path: candidate, label });
  };

  if (deps.platform === 'win32') {
    const roots = [
      deps.env.ProgramFiles,
      deps.env['ProgramFiles(x86)'],
      deps.env.LOCALAPPDATA,
    ].filter((r): r is string => Boolean(r));
    for (const root of roots) {
      pushIfValid(
        'chrome',
        path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        'Google Chrome',
      );
    }
    for (const root of roots) {
      pushIfValid(
        'edge',
        path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        'Microsoft Edge',
      );
    }
    for (const root of roots) {
      pushIfValid(
        'brave',
        path.join(root, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
        'Brave Browser',
      );
    }

    if (depsOverrideForTest?.regQueryFn) {
      const regSpecs: Array<{ backend: 'chrome' | 'edge' | 'brave'; exe: string; label: string }> =
        [
          { backend: 'chrome', exe: 'chrome.exe', label: 'Google Chrome' },
          { backend: 'edge', exe: 'msedge.exe', label: 'Microsoft Edge' },
          { backend: 'brave', exe: 'brave.exe', label: 'Brave Browser' },
        ];
      for (const spec of regSpecs) {
        for (const hive of ['HKCU', 'HKLM']) {
          const regKey = `${hive}\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${spec.exe}`;
          const parsed = parseRegQueryDefaultValue(deps.regQueryFn(regKey), deps.env);
          if (parsed) {
            pushIfValid(spec.backend, parsed, spec.label);
            break;
          }
        }
      }
    } else if (registryBrowserCache) {
      for (const entry of registryBrowserCache.entries) {
        pushIfValid(entry.backend, entry.path, entry.label);
      }
    }
  } else if (deps.platform === 'darwin') {
    const appRoots = ['/Applications', path.join(deps.homedir, 'Applications')];
    for (const root of appRoots) {
      for (const spec of MACOS_BROWSER_APP_SPECS) {
        const bundlePath = path.join(root, spec.bundle);
        const resolved = resolveSelectedExecutablePath(bundlePath, 'darwin');
        if (resolved !== path.resolve(bundlePath)) {
          pushIfValid(spec.backend, resolved, spec.label);
        } else {
          pushIfValid(
            spec.backend,
            path.join(bundlePath, 'Contents', 'MacOS', spec.executableName),
            spec.label,
          );
        }
      }
    }
  } else {
    for (const entry of discoverLinuxSystemBrowsers({
      env: deps.env,
      homedir: deps.homedir,
      systemFallbackDirs: deps.systemFallbackDirs,
      isRegularFile,
    })) {
      pushIfValid(entry.backend, entry.path, entry.label);
    }
  }

  return results;
}

function probeBrowser(
  config: ManagedToolsPersistedConfig,
  deps: ManagedToolsDeps,
): ResearchManagedToolStatus {
  const installCommand =
    deps.platform === 'win32'
      ? 'winget install Microsoft.Edge'
      : deps.platform === 'darwin'
        ? 'brew install --cask google-chrome'
        : deps.platform === 'linux'
          ? 'sudo apt install chromium  # 或安装官方 Google Chrome (.deb / .rpm)'
          : undefined;
  const installGuideUrl =
    deps.platform === 'darwin'
      ? 'https://www.google.com/chrome/'
      : 'https://www.microsoft.com/edge/download';

  const custom = config.customPath.browser;
  if (custom) {
    if (isRegularFile(custom)) {
      return {
        id: 'browser',
        state: 'ready',
        source: 'custom',
        executablePath: custom,
        label: `${inferBrowserLabel(custom)}（手动指定）`,
        canDownload: false,
        ...(installCommand ? { installCommand } : {}),
        installGuideUrl,
      };
    }
    return {
      id: 'browser',
      state: 'error',
      source: 'custom',
      executablePath: custom,
      canDownload: false,
      ...(installCommand ? { installCommand } : {}),
      installGuideUrl,
      errorMessage: '手动指定的浏览器路径不存在，请重新选择或恢复自动识别。',
    };
  }

  const browsers = discoverSystemBrowsers(deps);
  if (browsers.length > 0) {
    const primary = browsers[0];
    return {
      id: 'browser',
      state: 'ready',
      source: 'system',
      executablePath: primary.path,
      label: primary.label,
      canDownload: false,
      ...(installCommand ? { installCommand } : {}),
      installGuideUrl,
    };
  }

  return {
    id: 'browser',
    state: 'missing',
    source: 'none',
    canDownload: false,
    ...(installCommand ? { installCommand } : {}),
    installGuideUrl,
  };
}

// ── Public Resolution Seams for Runtime Consumers ──

export function resolveManagedFfmpegExecutables(): { ffmpeg?: string; ffprobe?: string } {
  const config = readManagedToolsConfig();
  const deps = currentDeps();
  const status = probeFfmpeg(config, deps);
  if (status.state === 'ready' && status.executablePath) {
    return {
      ffmpeg: status.executablePath,
      ffprobe:
        status.auxExecutablePath ?? discoverSystemOrManagedFfprobe(status.executablePath, deps),
    };
  }
  return {
    ffmpeg: undefined,
    ffprobe: discoverSystemOrManagedFfprobe(undefined, deps),
  };
}

export function resolveManagedYtDlpExecutable(): string | undefined {
  const status = probeYtDlp(readManagedToolsConfig(), currentDeps());
  return status.state === 'ready' ? status.executablePath : undefined;
}

export function resolveManagedWhisperRuntime(): {
  executable?: string;
  modelPath?: string;
  isFasterWhisper: boolean;
} {
  const { status } = probeWhisper(readManagedToolsConfig(), currentDeps());
  const executable =
    status.executablePath && isRegularFile(status.executablePath)
      ? status.executablePath
      : undefined;
  const modelPath = findWhisperModelFile(executable);
  const isFasterWhisper = executable ? /faster-whisper/i.test(path.basename(executable)) : false;
  return { executable, modelPath, isFasterWhisper };
}

export function resolveResearchBrowserExecutable(
  preferredBackend?: 'chrome' | 'edge',
): string | undefined {
  const config = readManagedToolsConfig();
  const custom = config.customPath.browser;
  if (custom && isRegularFile(custom)) return custom;

  const browsers = discoverSystemBrowsers(currentDeps());
  if (preferredBackend) {
    const exact = browsers.find((b) => b.backend === preferredBackend);
    if (exact) return exact.path;
  }
  return browsers[0]?.path;
}

// ── Snapshot & Progress Broadcast ──

function fileStatToken(filePath: string | undefined): string {
  if (!filePath) return 'none';
  try {
    const st = statSync(filePath);
    return `${filePath}:${st.mtimeMs}:${st.size}`;
  } catch {
    return `${filePath}:missing`;
  }
}

function computeSnapshotStatFingerprint(snapshot: ResearchManagedToolsSnapshot): string {
  const cfgPath = getManagedToolsConfigPath();
  return [
    `cfg=${fileStatToken(existsSync(cfgPath) ? cfgPath : undefined)}`,
    `asr=${snapshot.asrMode}`,
    `wm=${snapshot.whisperModelReady ? '1' : '0'}`,
    `ff=${snapshot.tools.ffmpeg.state}:${fileStatToken(snapshot.tools.ffmpeg.executablePath)}:${fileStatToken(snapshot.tools.ffmpeg.auxExecutablePath)}:${snapshot.tools.ffmpeg.errorMessage ?? ''}`,
    `yt=${snapshot.tools.ytDlp.state}:${fileStatToken(snapshot.tools.ytDlp.executablePath)}:${snapshot.tools.ytDlp.errorMessage ?? ''}`,
    `wh=${snapshot.tools.whisper.state}:${fileStatToken(snapshot.tools.whisper.executablePath)}:${fileStatToken(snapshot.tools.whisper.auxExecutablePath)}:${snapshot.tools.whisper.errorMessage ?? ''}`,
    `br=${snapshot.tools.browser.state}:${fileStatToken(snapshot.tools.browser.executablePath)}:${snapshot.tools.browser.errorMessage ?? ''}`,
  ].join('|');
}

export function getManagedToolsSnapshotSync(): ResearchManagedToolsSnapshot {
  const config = readManagedToolsConfig();
  const deps = currentDeps();
  const whisperResult = probeWhisper(config, deps);
  return {
    tools: {
      ffmpeg: probeFfmpeg(config, deps),
      ytDlp: probeYtDlp(config, deps),
      whisper: whisperResult.status,
      browser: probeBrowser(config, deps),
    },
    asrMode: resolveEffectiveAsrMode(config, whisperResult),
    whisperModelReady: whisperResult.whisperModelReady,
  };
}

async function probeManagedToolsAsync(force: boolean): Promise<ResearchManagedToolsSnapshot> {
  if (!depsOverrideForTest && process.platform === 'linux') {
    await ensureLinuxShellEnvHydrated().catch(() => undefined);
  }
  const deps = currentDeps();
  const preSnapshot = getManagedToolsSnapshotSync();
  await Promise.all([
    refreshRegistryBrowserCacheAsync(deps, force),
    preSnapshot.tools.ffmpeg.state === 'ready'
      ? probeExecutableVersionAsync(
          preSnapshot.tools.ffmpeg.executablePath,
          ['-version'],
          deps,
          force,
        )
      : Promise.resolve(undefined),
    preSnapshot.tools.ytDlp.state === 'ready'
      ? probeExecutableVersionAsync(
          preSnapshot.tools.ytDlp.executablePath,
          ['--version'],
          deps,
          force,
        )
      : Promise.resolve(undefined),
  ]);
  const fresh = getManagedToolsSnapshotSync();
  if (activeDownloads.size === 0) {
    snapshotSwrCache = {
      fingerprint: computeSnapshotStatFingerprint(fresh),
      cachedAt: (deps.nowFn ?? Date.now)(),
      snapshot: fresh,
    };
  }
  return fresh;
}

export async function getManagedToolsStatus(options?: {
  force?: boolean;
}): Promise<ResearchManagedToolsSnapshot> {
  const force = options?.force === true;
  const deps = currentDeps();
  const now = (deps.nowFn ?? Date.now)();

  if (!force && activeDownloads.size === 0 && snapshotSwrCache) {
    const currentFast = getManagedToolsSnapshotSync();
    const currentFingerprint = computeSnapshotStatFingerprint(currentFast);
    if (snapshotSwrCache.fingerprint === currentFingerprint) {
      if (now - snapshotSwrCache.cachedAt < MANAGED_TOOLS_SWR_TTL_MS) {
        return snapshotSwrCache.snapshot;
      }
      // Stale-while-revalidate: return <1ms cached snapshot immediately and refresh in background.
      if (!inflightBackgroundProbe) {
        const previousSerialized = JSON.stringify(snapshotSwrCache.snapshot);
        inflightBackgroundProbe = probeManagedToolsAsync(true)
          .then((refreshed) => {
            if (JSON.stringify(refreshed) !== previousSerialized) {
              emitManagedToolsProgress();
            }
            return refreshed;
          })
          .finally(() => {
            inflightBackgroundProbe = null;
          });
      }
      return snapshotSwrCache.snapshot;
    }
  }

  return await probeManagedToolsAsync(force);
}

export function subscribeManagedToolsProgress(
  listener: (snapshot: ResearchManagedToolsSnapshot) => void,
): () => void {
  progressListeners.add(listener);
  return () => {
    progressListeners.delete(listener);
  };
}

function emitManagedToolsProgress(): void {
  if (progressListeners.size === 0) return;
  const snapshot = getManagedToolsSnapshotSync();
  for (const listener of progressListeners) {
    try {
      listener(snapshot);
    } catch (err) {
      getLogger().warn({ err }, 'managedTools: progress listener error');
    }
  }
}

// ── Tier 2 Streaming Downloader + Mirror Fallback + Extraction + Verification ──

async function defaultVerifyExec(
  executable: string,
  args: string[],
  cwd?: string,
): Promise<string> {
  const platform = currentDeps().platform;
  try {
    return await runManagedChildExecAsync(executable, args, {
      cwd,
      platform,
      timeoutMs: DEFAULT_MANAGED_TOOL_VERIFY_TIMEOUT_MS,
      label: 'managed-tool-verify',
    });
  } catch (err) {
    throw await augmentMacosExecutionErrorWithQuarantine(
      executable,
      err,
      path.basename(executable),
      { platform },
    );
  }
}

export function buildToolPickerDialogOptions(
  toolId: ResearchManagedToolId,
  platform: NodeJS.Platform,
): Electron.OpenDialogOptions {
  const isWin = platform === 'win32';
  const titles: Record<ResearchManagedToolId, string> = isWin
    ? {
        ffmpeg: '选择本机 FFmpeg 可执行文件 (ffmpeg.exe)',
        ytDlp: '选择本机 yt-dlp 可执行文件 (yt-dlp.exe)',
        whisper: '选择本机 Whisper 可执行文件 (whisper-cli.exe)',
        browser: '选择本机 Chromium 浏览器可执行文件 (msedge.exe / chrome.exe)',
      }
    : {
        ffmpeg: '选择本机 FFmpeg 可执行文件 (ffmpeg)',
        ytDlp: '选择本机 yt-dlp 可执行文件 (yt-dlp)',
        whisper: '选择本机 Whisper 可执行文件 (whisper-cli)',
        browser:
          platform === 'darwin'
            ? '选择本机 Chromium 浏览器应用或可执行文件 (Google Chrome / Chromium / Microsoft Edge / Arc / Vivaldi)'
            : '选择本机 Chromium 浏览器可执行文件 (google-chrome / chromium / microsoft-edge)',
      };
  return {
    title: titles[toolId],
    properties: ['openFile'],
    ...(isWin
      ? {
          filters: [
            { name: '可执行文件', extensions: ['exe'] },
            { name: '所有文件', extensions: ['*'] },
          ],
        }
      : {}),
  };
}

async function defaultPickFile(toolId: ResearchManagedToolId): Promise<string | null> {
  const dialogOpts = buildToolPickerDialogOptions(toolId, currentDeps().platform);
  const focused =
    typeof BrowserWindow.getFocusedWindow === 'function' ? BrowserWindow.getFocusedWindow() : null;
  const all =
    typeof BrowserWindow.getAllWindows === 'function' ? BrowserWindow.getAllWindows() : [];
  const win = focused ?? all[0];
  const result = win
    ? await dialog.showOpenDialog(win, dialogOpts)
    : await dialog.showOpenDialog(dialogOpts);
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0];
}

function expandUrlCandidatesWithMirrors(
  baseUrls: readonly string[],
  mirrorPrefixes: readonly string[],
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const url of baseUrls) {
    if (url.startsWith('https://github.com/')) {
      for (const prefix of mirrorPrefixes) {
        const candidate = prefix ? `${prefix}${url}` : url;
        if (!seen.has(candidate)) {
          seen.add(candidate);
          out.push(candidate);
        }
      }
    } else if (!seen.has(url)) {
      seen.add(url);
      out.push(url);
    }
  }
  return out;
}

async function streamUrlToFileWithFallback(options: {
  urls: readonly string[];
  destPartPath: string;
  signal: AbortSignal;
  deps: ManagedToolsDeps;
  expectedSha256: string;
  maxBytes?: number;
  onBytes: (receivedBytes: number, totalBytes: number | null) => void;
}): Promise<void> {
  const { urls, destPartPath, signal, deps, expectedSha256, maxBytes, onBytes } = options;
  const downloader = new VerifiedArtifactDownloader({
    allowedDomains: buildEffectiveToolAllowedDomains(deps),
    redirectAllowedDomains: MANAGED_TOOLS_ALLOWED_DOMAINS,
    maxBytes: maxBytes ?? 512 * 1024 * 1024,
    fetchFn: deps.fetchFn,
    ...(deps.guard ? { guard: deps.guard } : {}),
  });

  await downloader.downloadToFile({
    urls,
    destPath: destPartPath,
    expectedSha256,
    requireSha256: true,
    signal,
    onProgress: onBytes,
  });
}

async function extractZipArchive(
  zipPath: string,
  destDir: string,
  signal: AbortSignal,
  deps: ManagedToolsDeps,
): Promise<void> {
  signal.throwIfAborted();
  mkdirSync(destDir, { recursive: true });
  if (deps.extractZipFn) {
    await deps.extractZipFn(zipPath, destDir, signal);
    return;
  }

  // M-P1-08 + P2-5 + Group B Item 2：统一使用 VerifiedArtifactDownloader 的安全预检+流式有界解压
  // （支持 .zip / .tar.gz / .tar.xz，拦截路径穿越、非白名单软链、解压炸弹，并安全实体化同目录 SONAME 软链）。
  await extractVerifiedArchive(zipPath, destDir, {
    signal,
    maxEntries: 2000,
    maxUncompressedBytes: 512 * 1024 * 1024,
    platform: deps.platform,
    materializeSameDirSonameSymlinks: true,
    ...(deps.archiveExtractOptions ?? {}),
  });
}

function collectFilesByPredicate(
  rootDir: string,
  predicate: (fileName: string) => boolean,
): string[] {
  const matches: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 6 || !existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (entry.isFile() && predicate(entry.name)) matches.push(full);
    }
  };
  walk(rootDir, 0);
  return matches;
}

function swapStageIntoTarget(stageDir: string, targetDir: string): void {
  mkdirSync(path.dirname(targetDir), { recursive: true });
  const backupDir = `${targetDir}.bak-${randomUUID().slice(0, 8)}`;
  let movedExisting = false;
  try {
    if (existsSync(targetDir)) {
      renameSync(targetDir, backupDir);
      movedExisting = true;
    }
    renameSync(stageDir, targetDir);
    if (movedExisting) {
      rmSync(backupDir, { recursive: true, force: true });
    }
  } catch (err) {
    if (movedExisting && !existsSync(targetDir) && existsSync(backupDir)) {
      try {
        renameSync(backupDir, targetDir);
      } catch {
        // ignore best-effort rollback
      }
    }
    throw err;
  }
}

async function performToolDownload(
  toolId: DownloadableToolId,
  active: ActiveDownload,
): Promise<void> {
  const deps = currentDeps();
  const signal = active.controller.signal;
  const tempRoot = path.join(getManagedToolsDir(), '.tmp', `${toolId}-${active.operationId}`);
  mkdirSync(tempRoot, { recursive: true });

  let lastEmitAt = 0;
  const updateProgress = (
    phase: ResearchManagedToolProgress['phase'],
    receivedBytes: number,
    totalBytes: number | null,
    forceEmit = false,
  ) => {
    const percent =
      totalBytes && totalBytes > 0
        ? Math.min(100, Math.round((receivedBytes / totalBytes) * 100))
        : null;
    active.progress = {
      operationId: active.operationId,
      phase,
      percent,
      receivedBytes,
      totalBytes,
    };
    const now = Date.now();
    if (forceEmit || now - lastEmitAt >= 100) {
      lastEmitAt = now;
      emitManagedToolsProgress();
    }
  };

  try {
    if (toolId === 'ffmpeg') {
      const isLinuxFfmpegSupported =
        deps.platform === 'linux' && (deps.arch === 'x64' || deps.arch === 'arm64');
      if (
        deps.platform !== 'win32' &&
        !isLinuxFfmpegSupported &&
        !deps.toolDownloadUrls?.ffmpeg?.binaryUrls
      ) {
        throw new Error(
          deps.platform === 'darwin'
            ? 'macOS 暂不提供内置 FFmpeg 压缩包直连下载，请在终端运行 brew install ffmpeg 安装后点击「重新检测」或手动选择可执行文件'
            : `当前架构 (${deps.platform}/${deps.arch}) 暂不提供内置 FFmpeg 压缩包直连下载，请通过系统包管理器（如 sudo apt install ffmpeg / dnf / pacman）安装后点击「重新检测」或手动选择可执行文件`,
        );
      }
      const baseUrls =
        deps.toolDownloadUrls?.ffmpeg?.binaryUrls ??
        (deps.platform === 'linux'
          ? deps.arch === 'arm64'
            ? FFMPEG_LINUX_ARM64_TAR_XZ_URLS
            : FFMPEG_LINUX_X64_TAR_XZ_URLS
          : deps.arch === 'arm64'
            ? FFMPEG_WIN_ARM64_ZIP_URLS
            : FFMPEG_GITHUB_ZIP_URLS);
      let archivePath = path.join(tempRoot, 'ffmpeg.zip');
      let lastFfmpegErr: unknown;
      let downloadedFfmpeg = false;
      for (let i = 0; i < baseUrls.length; i += 1) {
        const baseUrl = baseUrls[i]!;
        const ffmpegAssetName = path.posix.basename(new URL(baseUrl).pathname) || 'ffmpeg.zip';
        const lowerAsset = ffmpegAssetName.toLowerCase();
        const archiveExt =
          lowerAsset.endsWith('.tar.xz') || lowerAsset.endsWith('.txz')
            ? '.tar.xz'
            : lowerAsset.endsWith('.tar.gz') || lowerAsset.endsWith('.tgz')
              ? '.tar.gz'
              : '.zip';
        const candidateArchivePath = path.join(tempRoot, `ffmpeg${archiveExt}`);
        const assetChecksumUrl = OFFICIAL_ASSET_CHECKSUM_URLS[baseUrl];
        try {
          const expectedFfmpegSha = await resolveAuthoritativeArtifactSha256({
            toolId: 'ffmpeg',
            manifestKeys:
              i === 0
                ? [ffmpegAssetName, 'ffmpeg', `ffmpeg:${deps.platform}:${deps.arch}`]
                : [ffmpegAssetName],
            assetName: ffmpegAssetName,
            checksumUrlOverride:
              i === 0
                ? (deps.checksumManifestUrls?.ffmpeg ?? assetChecksumUrl)
                : (assetChecksumUrl ?? null),
            allowBareDigest: Boolean(assetChecksumUrl),
            deps,
            signal,
          });
          await streamUrlToFileWithFallback({
            urls: expandUrlCandidatesWithMirrors([baseUrl], deps.githubMirrorPrefixes),
            destPartPath: `${candidateArchivePath}.part`,
            signal,
            deps,
            expectedSha256: expectedFfmpegSha,
            onBytes: (received, total) => updateProgress('downloading', received, total),
          });
          archivePath = candidateArchivePath;
          downloadedFfmpeg = true;
          break;
        } catch (err) {
          rmSync(`${candidateArchivePath}.part`, { force: true });
          if (signal.aborted) throw err;
          lastFfmpegErr = prioritizeDownloadError(lastFfmpegErr, err);
        }
      }
      if (!downloadedFfmpeg) throw lastFfmpegErr ?? new Error('FFmpeg 下载失败');
      renameSync(`${archivePath}.part`, archivePath);

      updateProgress('extracting', active.progress.receivedBytes, active.progress.totalBytes, true);
      const extractDir = path.join(tempRoot, 'extracted');
      await extractZipArchive(archivePath, extractDir, signal, deps);

      const ext = exeSuffix(deps.platform);
      const ffmpegFound = collectFilesByPredicate(
        extractDir,
        (n) => n.toLowerCase() === `ffmpeg${ext}`,
      )[0];
      const ffprobeFound = collectFilesByPredicate(
        extractDir,
        (n) => n.toLowerCase() === `ffprobe${ext}`,
      )[0];
      if (!ffmpegFound || !ffprobeFound) {
        throw new Error('压缩包中未找到完整的 ffmpeg 与 ffprobe 可执行文件');
      }

      const stageDir = path.join(tempRoot, 'stage');
      mkdirSync(stageDir, { recursive: true });
      const stagedFfmpeg = path.join(stageDir, `ffmpeg${ext}`);
      const stagedFfprobe = path.join(stageDir, `ffprobe${ext}`);
      copyFileSync(ffmpegFound, stagedFfmpeg);
      copyFileSync(ffprobeFound, stagedFfprobe);
      ensurePosixExecutableMode(stagedFfmpeg, deps.platform);
      ensurePosixExecutableMode(stagedFfprobe, deps.platform);
      const ffmpegSharedLibs = collectFilesByPredicate(extractDir, (n) =>
        /\.(?:dylib|so(?:\.\d+)*)$/i.test(n),
      );
      copyStagedSharedLibrariesWithMode(ffmpegSharedLibs, stageDir, deps.platform);
      for (const libFile of ffmpegSharedLibs) {
        if (/\.so\.\d+/i.test(libFile)) {
          ensurePosixExecutableMode(path.join(stageDir, path.basename(libFile)), deps.platform);
        }
      }

      updateProgress('verifying', active.progress.receivedBytes, active.progress.totalBytes, true);
      signal.throwIfAborted();
      await deps.verifyExecFn(stagedFfmpeg, ['-version'], stageDir);
      await deps.verifyExecFn(stagedFfprobe, ['-version'], stageDir);

      swapStageIntoTarget(stageDir, path.join(getManagedToolsDir(), 'ffmpeg'));
    } else if (toolId === 'ytDlp') {
      const assetName =
        deps.platform === 'win32'
          ? deps.arch === 'arm64'
            ? 'yt-dlp_arm64.exe'
            : 'yt-dlp.exe'
          : deps.platform === 'darwin'
            ? 'yt-dlp_macos'
            : deps.arch === 'arm64'
              ? 'yt-dlp_linux_aarch64'
              : 'yt-dlp_linux';
      const baseUrls = deps.toolDownloadUrls?.ytDlp?.binaryUrls ?? [
        `https://github.com/yt-dlp/yt-dlp/releases/latest/download/${assetName}`,
      ];
      const expectedYtDlpSha = await resolveAuthoritativeArtifactSha256({
        toolId: 'ytDlp',
        manifestKeys: ['ytDlp', `ytDlp:${deps.platform}:${deps.arch}`],
        assetName,
        deps,
        signal,
      });
      const urls = expandUrlCandidatesWithMirrors(baseUrls, deps.githubMirrorPrefixes);

      const stageDir = path.join(tempRoot, 'stage');
      mkdirSync(stageDir, { recursive: true });
      const ext = exeSuffix(deps.platform);
      const stagedExe = path.join(stageDir, `yt-dlp${ext}`);
      await streamUrlToFileWithFallback({
        urls,
        destPartPath: `${stagedExe}.part`,
        signal,
        deps,
        expectedSha256: expectedYtDlpSha,
        onBytes: (received, total) => updateProgress('downloading', received, total),
      });
      renameSync(`${stagedExe}.part`, stagedExe);
      ensurePosixExecutableMode(stagedExe, deps.platform);

      updateProgress('verifying', active.progress.receivedBytes, active.progress.totalBytes, true);
      signal.throwIfAborted();
      await deps.verifyExecFn(stagedExe, ['--version'], stageDir);

      swapStageIntoTarget(stageDir, path.join(getManagedToolsDir(), 'yt-dlp'));
    } else if (toolId === 'whisper') {
      const downloadWhisperModel = async (
        destPath: string,
        onBytes: (received: number, total: number | null) => void,
      ) => {
        const expectedModelSha = await resolveAuthoritativeArtifactSha256({
          toolId: 'whisper',
          manifestKeys: ['whisperModel', 'ggml-base.bin'],
          assetName: 'ggml-base.bin',
          deps,
          signal,
        });
        await streamUrlToFileWithFallback({
          urls: deps.toolDownloadUrls?.whisper?.modelUrls ?? WHISPER_MODEL_URLS,
          destPartPath: `${destPath}.part`,
          signal,
          deps,
          expectedSha256: expectedModelSha,
          onBytes,
        });
        renameSync(`${destPath}.part`, destPath);
      };

      const config = readManagedToolsConfig();
      const { customExe, managedExe, systemExe } = discoverWhisperExecutables(config, deps);
      const existingWhisperExe = customExe ?? managedExe ?? systemExe;
      const hasFullBundleDownload =
        (deps.platform === 'win32' || Boolean(deps.toolDownloadUrls?.whisper?.binaryUrls)) &&
        hasWhisperBinaryChecksum(deps);

      if (existingWhisperExe) {
        const stageModelsDir = path.join(tempRoot, 'stage-models');
        mkdirSync(stageModelsDir, { recursive: true });
        await downloadWhisperModel(path.join(stageModelsDir, 'ggml-base.bin'), (received, total) =>
          updateProgress('downloading', received, total),
        );
        updateProgress(
          'verifying',
          active.progress.receivedBytes,
          active.progress.totalBytes,
          true,
        );
        signal.throwIfAborted();
        await deps.verifyExecFn(existingWhisperExe, ['--help'], path.dirname(existingWhisperExe));
        swapStageIntoTarget(stageModelsDir, path.join(getManagedToolsDir(), 'whisper', 'models'));
      } else if (!hasFullBundleDownload) {
        throw new Error(
          deps.platform === 'win32'
            ? '未检测到本机 whisper-cli.exe，内置二进制压缩包尚未提供权威 SHA-256 校验摘要；请先手动安装或指定 whisper-cli.exe，随后可一键补齐 ggml-base.bin 离线模型（或使用云端语音 API）'
            : deps.platform === 'darwin'
              ? '未检测到本机 whisper-cli，请先运行 brew install whisper-cpp 安装语音识别程序后再下载模型，或使用云端语音 API'
              : '未检测到本机 whisper-cli，Linux 请通过系统包管理器或源码编译安装 whisper.cpp 后再下载模型，推荐优先使用云端语音 API',
        );
      } else {
        const ext = exeSuffix(deps.platform);
        const stageDir = path.join(tempRoot, 'stage');
        const stageModelsDir = path.join(stageDir, 'models');
        mkdirSync(stageModelsDir, { recursive: true });

        const baseZipUrls = deps.toolDownloadUrls?.whisper?.binaryUrls ?? WHISPER_GITHUB_ZIP_URLS;
        const whisperZipName =
          path.posix.basename(new URL(baseZipUrls[0]).pathname) || 'whisper-bin-x64.zip';
        const expectedWhisperZipSha = await resolveAuthoritativeArtifactSha256({
          toolId: 'whisper',
          manifestKeys: ['whisper', `whisper:${deps.platform}:${deps.arch}`],
          assetName: whisperZipName,
          deps,
          signal,
        });
        const zipUrls = expandUrlCandidatesWithMirrors(baseZipUrls, deps.githubMirrorPrefixes);
        const zipPath = path.join(tempRoot, 'whisper.zip');
        let zipBytes = 0;
        await streamUrlToFileWithFallback({
          urls: zipUrls,
          destPartPath: `${zipPath}.part`,
          signal,
          deps,
          expectedSha256: expectedWhisperZipSha,
          onBytes: (received, total) => {
            zipBytes = received;
            updateProgress('downloading', received, total);
          },
        });
        renameSync(`${zipPath}.part`, zipPath);

        updateProgress('extracting', zipBytes, zipBytes, true);
        const extractDir = path.join(tempRoot, 'extracted');
        await extractZipArchive(zipPath, extractDir, signal, deps);

        const whisperExeFound = collectFilesByPredicate(
          extractDir,
          (n) => n.toLowerCase() === `whisper-cli${ext}` || n.toLowerCase() === `main${ext}`,
        )[0];
        if (!whisperExeFound) {
          throw new Error('压缩包中未找到 whisper-cli 可执行文件');
        }
        const stagedExe = path.join(stageDir, `whisper-cli${ext}`);
        copyFileSync(whisperExeFound, stagedExe);
        ensurePosixExecutableMode(stagedExe, deps.platform);
        const whisperSharedLibs = collectFilesByPredicate(extractDir, (n) =>
          /\.(?:dll|dylib|so(?:\.\d+)*)$/i.test(n),
        );
        copyStagedSharedLibrariesWithMode(whisperSharedLibs, stageDir, deps.platform);
        for (const libFile of whisperSharedLibs) {
          if (/\.so\.\d+/i.test(libFile)) {
            ensurePosixExecutableMode(path.join(stageDir, path.basename(libFile)), deps.platform);
          }
        }

        await downloadWhisperModel(path.join(stageModelsDir, 'ggml-base.bin'), (received, total) =>
          updateProgress('downloading', zipBytes + received, total ? zipBytes + total : null),
        );

        updateProgress(
          'verifying',
          active.progress.receivedBytes,
          active.progress.totalBytes,
          true,
        );
        signal.throwIfAborted();
        await deps.verifyExecFn(stagedExe, ['--help'], stageDir);

        swapStageIntoTarget(stageDir, path.join(getManagedToolsDir(), 'whisper'));
      }
    }

    lastDownloadErrors.delete(toolId);
    versionCache.clear();
    snapshotSwrCache = null;
  } catch (err) {
    if (!active.cancelledByUser && !signal.aborted) {
      const msg = formatArtifactTransportError(err);
      lastDownloadErrors.set(toolId, `下载安装失败：${msg}`);
      getLogger().warn({ toolId, err: msg }, 'managedTools: download failed');
    } else {
      lastDownloadErrors.delete(toolId);
    }
  } finally {
    activeDownloads.delete(toolId);
    rmSync(tempRoot, { recursive: true, force: true });
    emitManagedToolsProgress();
  }
}

function startToolDownload(toolId: DownloadableToolId): ActiveDownload {
  const existing = activeDownloads.get(toolId);
  if (existing) {
    return existing;
  }
  lastDownloadErrors.delete(toolId);
  const controller = new AbortController();
  const operationId = randomUUID();
  const active: ActiveDownload = {
    operationId,
    controller,
    cancelledByUser: false,
    progress: {
      operationId,
      phase: 'downloading',
      percent: 0,
      receivedBytes: 0,
      totalBytes: null,
    },
    promise: Promise.resolve(),
  };
  activeDownloads.set(toolId, active);
  emitManagedToolsProgress();
  active.promise = performToolDownload(toolId, active);
  return active;
}

export async function waitForActiveManagedToolDownload(toolId: DownloadableToolId): Promise<void> {
  const active = activeDownloads.get(toolId);
  if (active) await active.promise;
}

// ── Unified Action Dispatcher ──

export {
  MANAGED_TOOL_SET_PATH_REQUIRES_PICKER_ERROR,
  assertValidManagedToolExecutablePath,
  isAllowedManagedToolExecutableName,
};

export interface RunManagedToolActionOptions {
  readonly source?: 'ipc' | 'internal';
}

export async function runManagedToolAction(
  rawInput: ResearchManagedToolActionInput,
  options?: RunManagedToolActionOptions,
): Promise<ResearchManagedToolsSnapshot> {
  const input = researchManagedToolActionInputSchema.parse(rawInput);
  const persistCustomPath = async (
    toolId: ResearchManagedToolId,
    rawPath: string,
  ): Promise<ResearchManagedToolsSnapshot> => {
    const safeRaw = assertRawManagedToolPathValid(rawPath);
    const deps = currentDeps();
    const resolved = assertValidManagedToolExecutablePath(
      toolId,
      safeRaw,
      resolveSelectedExecutablePath(safeRaw, deps.platform),
      deps.platform,
    );
    const config = readManagedToolsConfig();
    config.customPath[toolId] = resolved;
    writeManagedToolsConfig(config);
    lastDownloadErrors.delete(toolId as DownloadableToolId);
    versionCache.delete(resolved);
    const snapshot = await getManagedToolsStatus({ force: true });
    emitManagedToolsProgress();
    return snapshot;
  };
  switch (input.action) {
    case 'probe': {
      versionCache.clear();
      registryBrowserCache = null;
      snapshotSwrCache = null;
      const snapshot = await getManagedToolsStatus({ force: true });
      emitManagedToolsProgress();
      return snapshot;
    }
    case 'download': {
      const active = startToolDownload(input.toolId);
      await active.promise;
      snapshotSwrCache = null;
      return await getManagedToolsStatus({ force: true });
    }
    case 'cancel-download': {
      const active = activeDownloads.get(input.toolId);
      if (active) {
        active.cancelledByUser = true;
        active.controller.abort();
        await active.promise.catch(() => undefined);
      }
      lastDownloadErrors.delete(input.toolId);
      snapshotSwrCache = null;
      emitManagedToolsProgress();
      return await getManagedToolsStatus();
    }
    case 'pick-path': {
      const picked = await currentDeps().pickFileFn(input.toolId);
      return picked ? await persistCustomPath(input.toolId, picked) : await getManagedToolsStatus();
    }
    case 'set-path': {
      if (options?.source === 'ipc') throw new Error(MANAGED_TOOL_SET_PATH_REQUIRES_PICKER_ERROR);
      return await persistCustomPath(input.toolId, input.executablePath);
    }
    case 'clear-path': {
      const config = readManagedToolsConfig();
      delete config.customPath[input.toolId];
      writeManagedToolsConfig(config);
      const snapshot = await getManagedToolsStatus({ force: true });
      emitManagedToolsProgress();
      return snapshot;
    }
    case 'set-asr-mode': {
      const config = readManagedToolsConfig();
      config.asrMode = input.asrMode;
      config.asrModeExplicit = true;
      writeManagedToolsConfig(config);
      const snapshot = await getManagedToolsStatus();
      emitManagedToolsProgress();
      return snapshot;
    }
  }
}
