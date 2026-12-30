import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import type * as nodeFs from 'node:fs';
import path from 'node:path';
import * as yaml from 'yaml';
import {
  MANUSCRIPT_EXPORT_LIMITS,
  type ManuscriptExportErrorCode,
  type ManuscriptExportFileProof,
  type ManuscriptExportLimits,
  type SourceRef,
} from '@closure/shared-contracts';
import {
  CANON_SHARD_FILES,
  CANON_SHARD_KEYS,
  CANON_SHARD_NAMES,
  computeCompositeShardedSha256,
  isShardedProjectRecord,
  type CanonShardName,
} from '@closure/storage-engine/sync/projectCanonShards';

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const CANON_LAYOUT_METADATA_KEYS = new Set(['canon_layout_version', 'canon_shards']);

const sha256Hex = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

export interface AssembledManuscriptDocument {
  readonly raw: unknown;
  readonly sha256: string;
  readonly byteLength: number;
  readonly isSharded: boolean;
}

export function resolveManuscriptLimits(
  value: Partial<ManuscriptExportLimits>,
  fail: AssembleManuscriptProjectDocumentInput['fail'],
): ManuscriptExportLimits {
  const limits = { ...MANUSCRIPT_EXPORT_LIMITS, ...value };
  for (const key of Object.keys(MANUSCRIPT_EXPORT_LIMITS) as (keyof ManuscriptExportLimits)[]) {
    if (
      !Number.isSafeInteger(limits[key]) ||
      limits[key] <= 0 ||
      limits[key] > MANUSCRIPT_EXPORT_LIMITS[key]
    ) {
      fail('limit-exceeded', `Invalid or raised manuscript export limit: ${key}`);
    }
  }
  return limits;
}

export function checkRawManuscriptBounds(
  raw: unknown,
  limits: ManuscriptExportLimits,
  fail: AssembleManuscriptProjectDocumentInput['fail'],
): void {
  if (raw === null || typeof raw !== 'object' || !('novel' in raw)) return;
  const novel = raw.novel;
  if (
    novel === null ||
    typeof novel !== 'object' ||
    !('chapters' in novel) ||
    !Array.isArray(novel.chapters)
  )
    return;
  if (novel.chapters.length > limits.chapterCount)
    fail('limit-exceeded', 'Chapter count limit exceeded');
  for (const chapter of novel.chapters) {
    if (
      chapter !== null &&
      typeof chapter === 'object' &&
      'sections' in chapter &&
      Array.isArray(chapter.sections) &&
      chapter.sections.length !== 1
    )
      fail(
        'chapter-list-mismatch',
        'Canonical disk derivation requires exactly one source file per chapter',
      );
  }
}

export function buildManuscriptDocumentProof(input: {
  readonly work: SourceRef['work'];
  readonly version: number;
  readonly assembled: AssembledManuscriptDocument;
  readonly absolutePath: string;
  readonly realPath: string;
}): ManuscriptExportFileProof {
  const { work, version, assembled, absolutePath, realPath } = input;
  const sourceRef: SourceRef = {
    work,
    domain: 'project-document',
    sourceId: 'project.yaml',
    clock: 'project-document-version',
    revision: String(version),
    contentHash: assembled.sha256,
    locator: { kind: 'project-document', key: 'project.yaml' },
  };
  return {
    relativePath: 'project.yaml',
    absolutePath,
    realPath,
    byteLength: assembled.byteLength,
    sha256: assembled.sha256,
    sourceRef,
  };
}

export interface AssembleManuscriptProjectDocumentInput {
  readonly projectPath: string;
  readonly rawRoot: unknown;
  readonly rootBytes: Buffer;
  readonly maxProjectDocumentBytes: number;
  readonly lstatSync: typeof nodeFs.lstatSync;
  readonly readShard: (
    relativePath: string,
    maxBytes: number,
  ) => Promise<{ readonly bytes: Buffer }>;
  readonly fail: (code: ManuscriptExportErrorCode, message: string, relativePath?: string) => never;
}

function isEnoentError(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

function parseDeclaredShards(
  rawRoot: Record<string, unknown>,
  fail: AssembleManuscriptProjectDocumentInput['fail'],
): ReadonlySet<CanonShardName> {
  if (!Object.prototype.hasOwnProperty.call(rawRoot, 'canon_shards')) {
    return new Set();
  }
  const declared = rawRoot.canon_shards;
  if (declared === undefined) return new Set();
  if (!declared || typeof declared !== 'object' || Array.isArray(declared)) {
    return fail(
      'project-read-failed',
      'Invalid canon_shards manifest in project.yaml',
      'project.yaml',
    );
  }
  const set = new Set<CanonShardName>();
  for (const shardName of CANON_SHARD_NAMES) {
    if (!Object.prototype.hasOwnProperty.call(declared, shardName)) continue;
    const expectedSha = (declared as Record<string, unknown>)[shardName];
    if (typeof expectedSha !== 'string' || !SHA256_HEX_RE.test(expectedSha)) {
      return fail(
        'project-read-failed',
        `Invalid canon_shards hash for ${CANON_SHARD_FILES[shardName]}`,
        'project.yaml',
      );
    }
    set.add(shardName);
  }
  return set;
}

function isUndeclaredShardAbsent(
  projectPath: string,
  relPath: string,
  lstatSync: typeof nodeFs.lstatSync,
): boolean {
  try {
    const canonStat = lstatSync(path.resolve(projectPath, 'canon'), { bigint: true });
    if (canonStat.isSymbolicLink() || !canonStat.isDirectory()) return false;
  } catch (err) {
    if (isEnoentError(err)) return true;
    return false;
  }
  try {
    lstatSync(path.resolve(projectPath, relPath), { bigint: true });
    return false;
  } catch (err) {
    return isEnoentError(err);
  }
}

/**
 * Pure read-only assembly for manuscript export snapshots.
 * Keeps monolithic v1 `project.yaml` byte-identical; for v2 sharded projects,
 * reads every `canon/*.yaml` shard through the caller's `readShard` (preserving
 * symlink, hardlink, TOCTOU identity, UTF-8, and cumulative byte-budget checks)
 * and folds shard SHA-256 digests into `computeCompositeShardedSha256`.
 */
export async function assembleManuscriptProjectDocument(
  input: AssembleManuscriptProjectDocumentInput,
): Promise<AssembledManuscriptDocument> {
  const { projectPath, rawRoot, rootBytes, maxProjectDocumentBytes, lstatSync, readShard, fail } =
    input;
  const rootSha256 = sha256Hex(rootBytes);
  if (!isShardedProjectRecord(rawRoot)) {
    return {
      raw: rawRoot,
      sha256: rootSha256,
      byteLength: rootBytes.length,
      isSharded: false,
    };
  }

  const declared = parseDeclaredShards(rawRoot, fail);
  const assembled: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawRoot)) {
    if (!CANON_LAYOUT_METADATA_KEYS.has(key)) {
      assembled[key] = value;
    }
  }

  let totalByteLength = rootBytes.length;
  let remainingDocBytes = maxProjectDocumentBytes - rootBytes.length;
  const shardShas: Partial<Record<CanonShardName, string>> = {};

  for (const shardName of CANON_SHARD_NAMES) {
    const relPath = CANON_SHARD_FILES[shardName];
    if (!declared.has(shardName) && isUndeclaredShardAbsent(projectPath, relPath, lstatSync)) {
      continue;
    }
    if (remainingDocBytes < 0) {
      return fail(
        'limit-exceeded',
        `Project document and shards exceed ${maxProjectDocumentBytes} bytes`,
        relPath,
      );
    }
    const shardFile = await readShard(relPath, remainingDocBytes);
    if (!isUtf8(shardFile.bytes)) {
      return fail('project-read-failed', `Canon shard is not UTF-8: ${relPath}`, relPath);
    }
    totalByteLength += shardFile.bytes.length;
    remainingDocBytes -= shardFile.bytes.length;

    const text = shardFile.bytes.toString('utf8').replace(/^\uFEFF/, '');
    if (text.trim().length > 0) {
      let parsed: unknown;
      try {
        parsed = yaml.parse(text);
      } catch (error) {
        return fail('project-read-failed', `Canon shard is invalid: ${String(error)}`, relPath);
      }
      if (parsed !== null && parsed !== undefined) {
        if (typeof parsed !== 'object' || Array.isArray(parsed)) {
          return fail(
            'project-read-failed',
            `Canon shard must parse to a YAML object: ${relPath}`,
            relPath,
          );
        }
        const allowedKeys = new Set(CANON_SHARD_KEYS[shardName]);
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
          if (allowedKeys.has(key)) {
            assembled[key] = value;
          }
        }
      }
    }
    shardShas[shardName] = sha256Hex(shardFile.bytes);
  }

  return {
    raw: assembled,
    sha256: computeCompositeShardedSha256(rootSha256, shardShas),
    byteLength: totalByteLength,
    isSharded: true,
  };
}
