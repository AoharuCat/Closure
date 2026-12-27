import { isUtf8 } from 'node:buffer';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { decodeFileToUtf8 } from '@closure/shared-contracts/fs/decodeText';
import { registerProjectDocumentSyncReaders } from '@closure/shell-core/core/projectDocumentReaderPort';
import {
  CANON_SHARD_NAMES,
  assembleShardedProjectSync,
  computeCompositeShardedSha256,
  getCanonShardNameForPath,
  isShardedProjectRecord,
  resolveCanonShardPath,
  sha256Buffer,
  type CanonShardName,
} from './projectCanonShards';
import {
  getProjectShardedReadonlyCacheStats,
  invalidateProjectShardedReadonlyCache,
  readShardedRecordWithReadonlyCache,
  resetProjectShardedReadonlyCacheStats,
} from './projectShardedReadonlyCache';

export {
  getProjectShardedReadonlyCacheStats,
  invalidateProjectShardedReadonlyCache,
  resetProjectShardedReadonlyCacheStats,
};

export type ProjectDocumentReadErrorCode =
  'missing' | 'invalid-utf8' | 'invalid-root' | 'corrupt-shard';

export class ProjectDocumentReadError extends Error {
  readonly code: ProjectDocumentReadErrorCode;
  constructor(code: ProjectDocumentReadErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ProjectDocumentReadError';
    this.code = code;
  }
}

export interface ReadProjectDocumentSnapshotOptions {
  readonly assertPath?: (filePath: string) => void;
  readonly requireUtf8?: boolean;
  readonly decodeNonUtf8?: boolean;
  readonly includeRawTexts?: boolean;
  readonly throwOnError?: boolean;
  readonly throwOnMissing?: boolean;
}

export interface ProjectDocumentRawSnapshot {
  readonly doc: Record<string, unknown>;
  readonly rootSha256: string;
  readonly compositeSha256: string;
  readonly isSharded: boolean;
  readonly rawRootText: string;
  readonly rawShardTexts?: Partial<Record<CanonShardName, string>>;
}

function decodeYamlBytes(bytes: Buffer, options?: ReadProjectDocumentSnapshotOptions): string {
  if (options?.requireUtf8 && !isUtf8(bytes)) {
    throw new ProjectDocumentReadError('invalid-utf8', 'Project YAML is not valid UTF-8');
  }
  const text = options?.decodeNonUtf8 ? decodeFileToUtf8(bytes) : bytes.toString('utf8');
  return text.replace(/^\uFEFF/, '');
}

/**
 * Authoritative synchronous pure-read loader for `<projectPath>/project.yaml`
 * that transparently assembles Option A+ v2 `canon/*.yaml` shards via
 * `assembleShardedProjectSync`. Never modifies disk, never quarantines,
 * and never falls back to legacy `project.json`.
 */
export function readProjectDocumentSnapshotSync(
  projectPath: string,
  options?: ReadProjectDocumentSnapshotOptions,
): ProjectDocumentRawSnapshot | null {
  const rootPath = path.join(projectPath, 'project.yaml');
  try {
    options?.assertPath?.(rootPath);
    // sync-fs-allow: sharded-project-read
    if (!existsSync(rootPath)) {
      if (options?.throwOnMissing) {
        const err = new Error(
          `ENOENT: no such file or directory, open '${rootPath}'`,
        ) as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        throw err;
      }
      return null;
    }
    // sync-fs-allow: sharded-project-read
    const rawBuffer = readFileSync(rootPath);
    const rawRootText = decodeYamlBytes(rawBuffer, options);
    const parsed: unknown = YAML.parse(rawRootText);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new ProjectDocumentReadError('invalid-root', 'project.yaml parsed to non-object value');
    }

    const rootSha256 = sha256Buffer(rawBuffer);
    const rootRecord = parsed as Record<string, unknown>;
    if (!isShardedProjectRecord(rootRecord)) {
      return {
        doc: rootRecord,
        rootSha256,
        compositeSha256: rootSha256,
        isSharded: false,
        rawRootText,
      };
    }

    const rawShardTexts: Partial<Record<CanonShardName, string>> | undefined =
      options?.includeRawTexts ? {} : undefined;
    const assembled = assembleShardedProjectSync(
      projectPath,
      rootRecord,
      rootSha256,
      (shardPath) => {
        options?.assertPath?.(shardPath);
        // sync-fs-allow: sharded-project-read
        const shardBytes = readFileSync(shardPath);
        if (options?.requireUtf8 && !isUtf8(shardBytes)) {
          throw new ProjectDocumentReadError(
            'invalid-utf8',
            `Canon shard is not valid UTF-8: ${path.basename(shardPath)}`,
          );
        }
        const normalizedBuf =
          options?.decodeNonUtf8 && !isUtf8(shardBytes)
            ? Buffer.from(decodeFileToUtf8(shardBytes), 'utf8')
            : shardBytes;
        if (rawShardTexts) {
          const shardName = getCanonShardNameForPath(path.relative(projectPath, shardPath));
          if (shardName) {
            rawShardTexts[shardName] = normalizedBuf.toString('utf8').replace(/^\uFEFF/, '');
          }
        }
        return { rawBuffer: normalizedBuf, cacheStat: null, isSymlink: false };
      },
    );
    if (!assembled.ok) {
      throw new ProjectDocumentReadError('corrupt-shard', assembled.error);
    }
    return {
      doc: assembled.assembled,
      rootSha256,
      compositeSha256: assembled.compositeSha256,
      isSharded: true,
      rawRootText,
      ...(rawShardTexts ? { rawShardTexts } : {}),
    };
  } catch (err) {
    if (
      options?.throwOnError ||
      (options?.throwOnMissing && (err as NodeJS.ErrnoException)?.code === 'ENOENT')
    ) {
      throw err;
    }
    return null;
  }
}

/**
 * Convenience wrapper returning the assembled logical project record (or `null` when absent/invalid).
 */
export function readProjectDocumentRecordSync(
  projectPath: string,
  options?: ReadProjectDocumentSnapshotOptions,
): Record<string, unknown> | null {
  return readProjectDocumentSnapshotSync(projectPath, options)?.doc ?? null;
}

/**
 * Stat-verified, racy-write-guarded (100ms) readonly cached variant of
 * `readProjectDocumentRecordSync`. Returns a deep-frozen assembled record on cache hits
 * with 0 YAML parses across monolithic and v2 sharded projects.
 */
export function readProjectDocumentRecordReadonlyCached(
  projectPath: string,
  options?: Omit<ReadProjectDocumentSnapshotOptions, 'includeRawTexts'>,
): Readonly<Record<string, unknown>> | null {
  return readShardedRecordWithReadonlyCache(projectPath, options, () =>
    readProjectDocumentSnapshotSync(projectPath, options),
  );
}

/**
 * Deterministic byte-level content digest covering `project.yaml` and (for v2 sharded projects)
 * all present `canon/*.yaml` shards.
 */
export function hashProjectDocumentOnDiskSync(
  projectPath: string,
  options?: { readonly assertPath?: (filePath: string) => void },
): string {
  const rootPath = path.join(projectPath, 'project.yaml');
  options?.assertPath?.(rootPath);
  // sync-fs-allow: sharded-project-read
  const rootBytes = readFileSync(rootPath);
  const rootSha256 = sha256Buffer(rootBytes);
  const rootText = rootBytes.toString('utf8').replace(/^\uFEFF/, '');
  if (!rootText.includes('canon_layout_version')) {
    return rootSha256;
  }
  let parsed: unknown;
  try {
    parsed = YAML.parse(rootText);
  } catch {
    return rootSha256;
  }
  if (!isShardedProjectRecord(parsed)) {
    return rootSha256;
  }
  const shardShas: Partial<Record<CanonShardName, string>> = {};
  for (const shardName of CANON_SHARD_NAMES) {
    const shardPath = resolveCanonShardPath(projectPath, shardName);
    options?.assertPath?.(shardPath);
    // sync-fs-allow: sharded-project-read
    if (!existsSync(shardPath)) continue;
    // sync-fs-allow: sharded-project-read
    shardShas[shardName] = sha256Buffer(readFileSync(shardPath));
  }
  return computeCompositeShardedSha256(rootSha256, shardShas);
}

registerProjectDocumentSyncReaders({
  readRecordSync: (projectDir) =>
    readProjectDocumentRecordReadonlyCached(projectDir) as Record<string, unknown> | null,
  readSnapshotSync: (projectDir, options) => readProjectDocumentSnapshotSync(projectDir, options),
});
