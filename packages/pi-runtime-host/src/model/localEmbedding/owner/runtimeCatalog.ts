/**
 * Lazy runtime loader for the externalized closed local-embedding SHA-256 inventory
 * (`runtimeCatalog.json`, schemaVersion 2). Keeping the ~3,000-entry manifest out of
 * TypeScript source avoids multi-megabyte AST parsing during typecheck and eliminates
 * bundle bloat in `dist/main/index.cjs` and `dist/main/embeddingUtilityEntry.cjs`.
 *
 * Schema v2 splits cross-platform pure JS/TS/JSON files (`commonFiles`) from per-target
 * native deltas (`targets[<platform>-<arch>]`) so multi-platform manifests do not triple
 * in size. Uncalibrated targets honestly declare `checksumCalibrated: false` and structured
 * `missingArtifacts` and fail closed until real target binaries are calibrated.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RuntimeBuild } from '../types';

export const RUNTIME_CATALOG_SCHEMA_VERSION = 2 as const;

export const RUNTIME_TARGET_KEYS = Object.freeze([
  'win32-x64',
  'win32-arm64',
  'darwin-x64',
  'darwin-arm64',
  'linux-x64',
  'linux-arm64',
] as const);

export type RuntimeTargetKey = (typeof RUNTIME_TARGET_KEYS)[number];
export type RuntimeCatalogFile = Readonly<{ path: string; size: number; sha256: string }>;
export type RuntimeCatalogMissingArtifact = Readonly<{ name: string; version: string }>;
export type RuntimeCatalogVersions = Readonly<{ transformers: string; ort: string; sharp: string }>;

export interface RawRuntimeCatalogTargetV2 {
  readonly ortComponentFiles: readonly RuntimeCatalogFile[];
  readonly nativeDeltaFiles: readonly RuntimeCatalogFile[];
  readonly missingArtifacts: readonly RuntimeCatalogMissingArtifact[];
  readonly checksumCalibrated: boolean;
  readonly archiveUrl?: string;
  readonly archiveSha256?: string;
}

export interface RawRuntimeCatalogAssetV2 {
  readonly schemaVersion: 2;
  readonly versions: RuntimeCatalogVersions;
  readonly ortComponentEntry: string;
  readonly embeddingRuntimeEntry: string;
  readonly commonFiles: readonly RuntimeCatalogFile[];
  readonly targets: Record<RuntimeTargetKey, RawRuntimeCatalogTargetV2>;
}

/** Closed ordinary CPU closures, not optional-package presence or host emulation. */
export interface EmbeddingRuntimeCatalog {
  readonly platform: RuntimeBuild['platform'];
  readonly arch: RuntimeBuild['arch'];
  readonly targetKey: RuntimeTargetKey;
  readonly entry: string;
  readonly files: ReadonlyArray<RuntimeCatalogFile>;
  readonly missingArtifacts: ReadonlyArray<RuntimeCatalogMissingArtifact>;
  readonly checksumCalibrated: boolean;
  readonly archiveUrl?: string;
  readonly archiveSha256?: string;
}

export interface OrtComponentCatalog {
  readonly platform: RuntimeBuild['platform'];
  readonly arch: RuntimeBuild['arch'];
  readonly targetKey: RuntimeTargetKey;
  readonly entry: string;
  readonly files: ReadonlyArray<RuntimeCatalogFile>;
  readonly missingArtifacts: ReadonlyArray<RuntimeCatalogMissingArtifact>;
  readonly checksumCalibrated: boolean;
  readonly archiveUrl?: string;
  readonly archiveSha256?: string;
}

export interface LoadedRuntimeCatalogV2 {
  readonly schemaVersion: 2;
  readonly versions: RuntimeCatalogVersions;
  readonly ortComponentEntry: string;
  readonly embeddingRuntimeEntry: string;
  readonly commonFiles: ReadonlyArray<RuntimeCatalogFile>;
  readonly getEmbeddingCatalog: (targetKey: RuntimeTargetKey) => EmbeddingRuntimeCatalog;
  readonly getOrtComponentCatalog: (targetKey: RuntimeTargetKey) => OrtComponentCatalog;
  readonly getEmbeddingCatalogs: () => readonly EmbeddingRuntimeCatalog[];
}

export const ORT_COMPONENT_ENTRY = 'node_modules/onnxruntime-node/dist/index.js';
export const EMBEDDING_RUNTIME_ENTRY =
  'node_modules/@huggingface/transformers/dist/transformers.node.mjs';
export const MISSING_EMBEDDING_RUNTIME_ARTIFACTS: ReadonlyArray<RuntimeCatalogMissingArtifact> =
  Object.freeze([]);

const CATALOG_FILENAME = 'runtimeCatalog.json';
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const NATIVE_PAYLOAD_RE = /(?:\.node|\.dll|\.so(?:\.\d+)*|\.dylib)$/i;
const EMPTY_FILES: ReadonlyArray<RuntimeCatalogFile> = Object.freeze([]);
const DEFAULT_LEGACY_TARGET: RuntimeTargetKey = 'win32-x64';
const TARGET_KEY_SET = new Set<string>(RUNTIME_TARGET_KEYS);

let cachedCatalog: LoadedRuntimeCatalogV2 | undefined;

export function formatRuntimeTargetKey(platform: string, arch: string): RuntimeTargetKey | null {
  const key = `${platform}-${arch}`;
  return TARGET_KEY_SET.has(key) ? (key as RuntimeTargetKey) : null;
}

export function parseRuntimeTargetKey(
  key: string,
): Readonly<{ platform: RuntimeBuild['platform']; arch: RuntimeBuild['arch'] }> | null {
  if (!TARGET_KEY_SET.has(key)) return null;
  const separator = key.indexOf('-');
  return Object.freeze({
    platform: key.slice(0, separator) as RuntimeBuild['platform'],
    arch: key.slice(separator + 1) as RuntimeBuild['arch'],
  });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function validateFileEntry(entry: unknown, label: string): RuntimeCatalogFile {
  if (!isPlainRecord(entry)) {
    throw new Error(`Malformed catalog file entry in ${label}`);
  }
  const filePath = entry.path;
  const size = entry.size;
  const sha256 = entry.sha256;
  if (
    typeof filePath !== 'string' ||
    filePath.length === 0 ||
    path.posix.isAbsolute(filePath) ||
    filePath
      .split('/')
      .some(
        (seg) => !seg || seg === '.' || seg === '..' || /[\\:]/.test(seg) || seg.includes('\0'),
      ) ||
    typeof size !== 'number' ||
    !Number.isSafeInteger(size) ||
    size < 0 ||
    typeof sha256 !== 'string' ||
    !SHA256_HEX_RE.test(sha256)
  ) {
    throw new Error(`Malformed catalog file entry (${String(filePath)}) in ${label}`);
  }
  return Object.freeze({ path: filePath, size, sha256 });
}

function freezeFileList(entries: unknown, label: string): ReadonlyArray<RuntimeCatalogFile> {
  if (!Array.isArray(entries)) {
    throw new Error(`Expected file array for ${label}`);
  }
  const seen = new Set<string>();
  const frozen: RuntimeCatalogFile[] = [];
  for (const item of entries) {
    const validated = validateFileEntry(item, label);
    if (seen.has(validated.path)) {
      throw new Error(`Duplicate catalog file path (${validated.path}) in ${label}`);
    }
    seen.add(validated.path);
    frozen.push(validated);
  }
  return Object.freeze(frozen);
}

function freezeMissingList(
  entries: unknown,
  label: string,
): ReadonlyArray<RuntimeCatalogMissingArtifact> {
  if (!Array.isArray(entries)) {
    throw new Error(`Expected missingArtifacts array for ${label}`);
  }
  return Object.freeze(
    entries.map((item) => {
      if (
        !isPlainRecord(item) ||
        typeof item.name !== 'string' ||
        !item.name ||
        typeof item.version !== 'string' ||
        !item.version
      ) {
        throw new Error(`Malformed missingArtifact entry in ${label}`);
      }
      return Object.freeze({ name: item.name, version: item.version });
    }),
  );
}

/**
 * Deterministically merges cross-platform `commonFiles` with target-specific `nativeDeltaFiles`,
 * rejecting duplicate or conflicting paths and sorting strictly by code-point order so
 * `nativePayloadSha256` and directory inventory hashes remain reproducible across OSes.
 */
export function assembleTargetFiles(
  commonFiles: readonly RuntimeCatalogFile[],
  nativeDeltaFiles: readonly RuntimeCatalogFile[],
): ReadonlyArray<RuntimeCatalogFile> {
  const seen = new Set<string>();
  const merged: RuntimeCatalogFile[] = [];
  for (const entry of commonFiles) {
    const validated = validateFileEntry(entry, 'commonFiles');
    if (seen.has(validated.path)) {
      throw new Error(`Duplicate common runtime catalog path: ${validated.path}`);
    }
    seen.add(validated.path);
    merged.push(validated);
  }
  for (const entry of nativeDeltaFiles) {
    const validated = validateFileEntry(entry, 'nativeDeltaFiles');
    if (seen.has(validated.path)) {
      throw new Error(`Conflicting target delta runtime catalog path: ${validated.path}`);
    }
    seen.add(validated.path);
    merged.push(validated);
  }
  merged.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  return Object.freeze(merged);
}

interface ParsedTargetRecord {
  readonly targetKey: RuntimeTargetKey;
  readonly platform: RuntimeBuild['platform'];
  readonly arch: RuntimeBuild['arch'];
  readonly ortComponentFiles: ReadonlyArray<RuntimeCatalogFile>;
  readonly nativeDeltaFiles: ReadonlyArray<RuntimeCatalogFile>;
  readonly missingArtifacts: ReadonlyArray<RuntimeCatalogMissingArtifact>;
  readonly checksumCalibrated: boolean;
  readonly archiveUrl?: string;
  readonly archiveSha256?: string;
}

function parseTargetRecord(
  targetKey: RuntimeTargetKey,
  rawTarget: unknown,
  sourceLabel: string,
): ParsedTargetRecord {
  const parsedKey = parseRuntimeTargetKey(targetKey);
  if (!parsedKey || !isPlainRecord(rawTarget)) {
    throw new Error(`Malformed runtime catalog target (${targetKey}) in ${sourceLabel}`);
  }
  if (typeof rawTarget.checksumCalibrated !== 'boolean') {
    throw new Error(`Missing boolean checksumCalibrated for ${targetKey} in ${sourceLabel}`);
  }
  const ortComponentFiles = freezeFileList(
    rawTarget.ortComponentFiles,
    `${sourceLabel}:${targetKey}.ortComponentFiles`,
  );
  const nativeDeltaFiles = freezeFileList(
    rawTarget.nativeDeltaFiles,
    `${sourceLabel}:${targetKey}.nativeDeltaFiles`,
  );
  const missingArtifacts = freezeMissingList(
    rawTarget.missingArtifacts,
    `${sourceLabel}:${targetKey}.missingArtifacts`,
  );

  let archiveUrl: string | undefined;
  if (rawTarget.archiveUrl !== undefined) {
    if (
      typeof rawTarget.archiveUrl !== 'string' ||
      !/^https:\/\//i.test(rawTarget.archiveUrl.trim())
    ) {
      throw new Error(`Invalid archiveUrl for ${targetKey} in ${sourceLabel}`);
    }
    archiveUrl = rawTarget.archiveUrl.trim();
  }
  let archiveSha256: string | undefined;
  if (rawTarget.archiveSha256 !== undefined) {
    if (
      typeof rawTarget.archiveSha256 !== 'string' ||
      !SHA256_HEX_RE.test(rawTarget.archiveSha256)
    ) {
      throw new Error(`Invalid archiveSha256 for ${targetKey} in ${sourceLabel}`);
    }
    archiveSha256 = rawTarget.archiveSha256;
  }

  if (rawTarget.checksumCalibrated) {
    if (missingArtifacts.length > 0) {
      throw new Error(
        `Calibrated target ${targetKey} cannot declare missingArtifacts in ${sourceLabel}`,
      );
    }
    if (!nativeDeltaFiles.some((file) => NATIVE_PAYLOAD_RE.test(file.path))) {
      throw new Error(
        `Calibrated target ${targetKey} has no verified native payload in ${sourceLabel}`,
      );
    }
    if (
      ortComponentFiles.length > 0 &&
      !ortComponentFiles.some((file) => NATIVE_PAYLOAD_RE.test(file.path))
    ) {
      throw new Error(
        `Calibrated ORT component ${targetKey} has no verified native payload in ${sourceLabel}`,
      );
    }
  }

  return Object.freeze({
    targetKey,
    platform: parsedKey.platform,
    arch: parsedKey.arch,
    ortComponentFiles: rawTarget.checksumCalibrated ? ortComponentFiles : EMPTY_FILES,
    nativeDeltaFiles: rawTarget.checksumCalibrated ? nativeDeltaFiles : EMPTY_FILES,
    missingArtifacts,
    checksumCalibrated: rawTarget.checksumCalibrated,
    ...(archiveUrl ? { archiveUrl } : {}),
    ...(archiveSha256 ? { archiveSha256 } : {}),
  });
}

/**
 * Pure parser and lazy assembler for `runtimeCatalog.json` schema v2.
 * Exported so calibration tools and unit tests can validate and assemble external
 * target manifests without mutating the bundled catalog file.
 */
export function parseRuntimeCatalogAssetV2(
  raw: unknown,
  sourceLabel = CATALOG_FILENAME,
): LoadedRuntimeCatalogV2 {
  if (
    !isPlainRecord(raw) ||
    raw.schemaVersion !== RUNTIME_CATALOG_SCHEMA_VERSION ||
    !isPlainRecord(raw.versions) ||
    typeof raw.versions.transformers !== 'string' ||
    typeof raw.versions.ort !== 'string' ||
    typeof raw.versions.sharp !== 'string' ||
    raw.ortComponentEntry !== ORT_COMPONENT_ENTRY ||
    raw.embeddingRuntimeEntry !== EMBEDDING_RUNTIME_ENTRY ||
    !Array.isArray(raw.commonFiles) ||
    !isPlainRecord(raw.targets)
  ) {
    throw new Error(
      `Malformed externalized local-embedding runtime catalog asset (v2): ${sourceLabel}`,
    );
  }

  const versions: RuntimeCatalogVersions = Object.freeze({
    transformers: raw.versions.transformers,
    ort: raw.versions.ort,
    sharp: raw.versions.sharp,
  });
  const commonFiles = freezeFileList(raw.commonFiles, `${sourceLabel}:commonFiles`);
  const parsedTargets = new Map<RuntimeTargetKey, ParsedTargetRecord>();
  for (const key of RUNTIME_TARGET_KEYS) {
    parsedTargets.set(key, parseTargetRecord(key, raw.targets[key], sourceLabel));
  }

  const assembledEmbeddingCache = new Map<RuntimeTargetKey, EmbeddingRuntimeCatalog>();
  const ortCatalogCache = new Map<RuntimeTargetKey, OrtComponentCatalog>();
  let allEmbeddingCatalogs: readonly EmbeddingRuntimeCatalog[] | undefined;

  const getEmbeddingCatalog = (targetKey: RuntimeTargetKey): EmbeddingRuntimeCatalog => {
    const existing = assembledEmbeddingCache.get(targetKey);
    if (existing) return existing;
    const record = parsedTargets.get(targetKey);
    if (!record) {
      throw new Error(`Unknown runtime catalog target: ${targetKey}`);
    }
    const files = record.checksumCalibrated
      ? assembleTargetFiles(commonFiles, record.nativeDeltaFiles)
      : EMPTY_FILES;
    const catalog: EmbeddingRuntimeCatalog = Object.freeze({
      platform: record.platform,
      arch: record.arch,
      targetKey: record.targetKey,
      entry: EMBEDDING_RUNTIME_ENTRY,
      files,
      missingArtifacts: record.missingArtifacts,
      checksumCalibrated: record.checksumCalibrated,
      ...(record.archiveUrl ? { archiveUrl: record.archiveUrl } : {}),
      ...(record.archiveSha256 ? { archiveSha256: record.archiveSha256 } : {}),
    });
    assembledEmbeddingCache.set(targetKey, catalog);
    return catalog;
  };

  const getOrtComponentCatalog = (targetKey: RuntimeTargetKey): OrtComponentCatalog => {
    const existing = ortCatalogCache.get(targetKey);
    if (existing) return existing;
    const record = parsedTargets.get(targetKey);
    if (!record) {
      throw new Error(`Unknown runtime catalog target: ${targetKey}`);
    }
    const catalog: OrtComponentCatalog = Object.freeze({
      platform: record.platform,
      arch: record.arch,
      targetKey: record.targetKey,
      entry: ORT_COMPONENT_ENTRY,
      files: record.checksumCalibrated ? record.ortComponentFiles : EMPTY_FILES,
      missingArtifacts: record.missingArtifacts,
      checksumCalibrated: record.checksumCalibrated && record.ortComponentFiles.length > 0,
      ...(record.archiveUrl ? { archiveUrl: record.archiveUrl } : {}),
      ...(record.archiveSha256 ? { archiveSha256: record.archiveSha256 } : {}),
    });
    ortCatalogCache.set(targetKey, catalog);
    return catalog;
  };

  const getEmbeddingCatalogs = (): readonly EmbeddingRuntimeCatalog[] => {
    if (!allEmbeddingCatalogs) {
      allEmbeddingCatalogs = Object.freeze(
        RUNTIME_TARGET_KEYS.map((key) => getEmbeddingCatalog(key)),
      );
    }
    return allEmbeddingCatalogs;
  };

  return Object.freeze({
    schemaVersion: RUNTIME_CATALOG_SCHEMA_VERSION,
    versions,
    ortComponentEntry: ORT_COMPONENT_ENTRY,
    embeddingRuntimeEntry: EMBEDDING_RUNTIME_ENTRY,
    commonFiles,
    getEmbeddingCatalog,
    getOrtComponentCatalog,
    getEmbeddingCatalogs,
  });
}

function currentModuleDir(): string {
  if (typeof __dirname === 'string' && __dirname.length > 0) {
    return __dirname;
  }
  return path.dirname(fileURLToPath(import.meta.url));
}

function resolveCatalogAssetPath(): string {
  const baseDir = currentModuleDir();
  const candidates = [
    path.join(baseDir, CATALOG_FILENAME),
    path.resolve(baseDir, '..', 'local-embedding', CATALOG_FILENAME),
    path.resolve(baseDir, '..', '..', 'main', 'model', 'localEmbedding', 'owner', CATALOG_FILENAME),
    path.resolve(
      baseDir,
      '..',
      '..',
      '..',
      '..',
      '..',
      '..',
      'apps',
      'desktop',
      'client',
      'shell',
      'main',
      'model',
      'localEmbedding',
      'owner',
      CATALOG_FILENAME,
    ),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `Missing externalized local-embedding runtime catalog asset (${CATALOG_FILENAME}) near ${baseDir}`,
  );
}

export function loadRuntimeCatalogFromPath(assetPath: string): LoadedRuntimeCatalogV2 {
  const raw: unknown = JSON.parse(readFileSync(assetPath, 'utf8'));
  return parseRuntimeCatalogAssetV2(raw, assetPath);
}

function loadRuntimeCatalog(): LoadedRuntimeCatalogV2 {
  if (cachedCatalog) return cachedCatalog;
  cachedCatalog = loadRuntimeCatalogFromPath(resolveCatalogAssetPath());
  return cachedCatalog;
}

export function getCommonRuntimeFiles(): ReadonlyArray<RuntimeCatalogFile> {
  return loadRuntimeCatalog().commonFiles;
}

export function getEmbeddingRuntimeCatalog(
  platform: string = process.platform,
  arch: string = process.arch,
): EmbeddingRuntimeCatalog | undefined {
  const key = formatRuntimeTargetKey(platform, arch);
  if (!key) return undefined;
  return loadRuntimeCatalog().getEmbeddingCatalog(key);
}

export function getOrtComponentCatalog(
  platform: string = process.platform,
  arch: string = process.arch,
): OrtComponentCatalog | undefined {
  const key = formatRuntimeTargetKey(platform, arch);
  if (!key) return undefined;
  return loadRuntimeCatalog().getOrtComponentCatalog(key);
}

export function getOrtComponentFiles(
  platform?: string,
  arch?: string,
): ReadonlyArray<RuntimeCatalogFile> {
  const catalog = loadRuntimeCatalog();
  if (platform === undefined && arch === undefined) {
    return catalog.getOrtComponentCatalog(DEFAULT_LEGACY_TARGET).files;
  }
  const key = formatRuntimeTargetKey(platform ?? process.platform, arch ?? process.arch);
  return key ? catalog.getOrtComponentCatalog(key).files : EMPTY_FILES;
}

export function getEmbeddingRuntimeFiles(
  platform?: string,
  arch?: string,
): ReadonlyArray<RuntimeCatalogFile> {
  const catalog = loadRuntimeCatalog();
  if (platform === undefined && arch === undefined) {
    return catalog.getEmbeddingCatalog(DEFAULT_LEGACY_TARGET).files;
  }
  const key = formatRuntimeTargetKey(platform ?? process.platform, arch ?? process.arch);
  return key ? catalog.getEmbeddingCatalog(key).files : EMPTY_FILES;
}

export function getEmbeddingRuntimeCatalogs(): readonly EmbeddingRuntimeCatalog[] {
  return loadRuntimeCatalog().getEmbeddingCatalogs();
}

export function isRuntimeClosureAvailable(
  platform: string = process.platform,
  arch: string = process.arch,
): boolean {
  const catalog = getEmbeddingRuntimeCatalog(platform, arch);
  return Boolean(
    catalog &&
      catalog.checksumCalibrated &&
      catalog.files.length > 0 &&
      catalog.missingArtifacts.length === 0,
  );
}
