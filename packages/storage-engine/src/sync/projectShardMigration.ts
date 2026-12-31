import { existsSync, promises as fsPromises } from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import {
  WORKSPACE_DIRECTORY_NAME,
  preserveNarrativeLegacyFields,
  requireProjectDocumentLenient,
} from '@closure/shared-contracts';
import { atomicWriteFileAsync } from '../fs/asyncAtomicFs';
import {
  CANON_DIR_NAME,
  CANON_LAYOUT_VERSION,
  CANON_SHARD_FILES,
  CANON_SHARD_NAMES,
  isShardedProjectRecord,
  notifyCanonShardSelfWrite,
  resolveCanonShardPath,
  sha256Buffer,
  splitProjectDocumentIntoShards,
  type CanonShardName,
} from './projectCanonShards';
import { PROJECT_FILE, invalidateParsedProjectDocumentCache } from './projectDocumentCache';
import { readProjectDocumentReadOnly } from './localProjectRepository';

const SHOWCASE_SANDBOX_PROJECT_ID = '00000';
const SHOWCASE_SANDBOX_POSIX_SEGMENT = 'showcase-sandbox/magical-girl-rice-shower';

export interface CanonShardMigrationManifest {
  readonly version: 1;
  readonly migration: 'canon-shards-v2';
  readonly createdAt: string;
  readonly sourceFile: 'project.yaml';
  readonly originalSha256: string;
  readonly originalBytes: number;
  readonly targetLayoutVersion: typeof CANON_LAYOUT_VERSION;
  readonly targetRoot: {
    readonly file: 'project.yaml';
    readonly sha256: string;
    readonly bytes: number;
  };
  readonly targetShards: Readonly<
    Record<
      CanonShardName,
      { readonly file: string; readonly sha256: string; readonly bytes: number }
    >
  >;
}

export interface MigrateProjectToCanonShardsOptions {
  /** Authoritative 5-digit projectId if known (used for `00000` sandbox guard). */
  readonly projectId?: string;
  /** Optional lock runner override (defaults to `runWithinProjectLock`). */
  readonly runWithProjectLock?: <T>(projectDir: string, op: () => Promise<T> | T) => Promise<T>;
  /** Optional timestamp override for deterministic tests. */
  readonly now?: () => Date;
}

export type MigrateProjectToCanonShardsResult =
  | {
      readonly status: 'migrated';
      readonly migrated: true;
      readonly backupDir: string;
      readonly backupFilePath: string;
      readonly manifestPath: string;
      readonly originalSha256: string;
      readonly originalBytes: number;
      readonly rootBytes: number;
      readonly shardBytes: Readonly<Record<CanonShardName, number>>;
      readonly shardShas: Readonly<Record<CanonShardName, string>>;
    }
  | {
      readonly status: 'already-sharded';
      readonly migrated: false;
    }
  | {
      readonly status: 'skipped-sandbox';
      readonly migrated: false;
      readonly reason: 'showcase-sandbox-readonly';
    }
  | {
      readonly status: 'missing';
      readonly migrated: false;
    }
  | {
      readonly status: 'invalid-source';
      readonly migrated: false;
      readonly error: string;
    };

function isShowcaseSandboxPathLexical(projectPath: string): boolean {
  const posix = path.resolve(projectPath).replace(/\\/g, '/').toLowerCase();
  return (
    posix.includes(`/${SHOWCASE_SANDBOX_POSIX_SEGMENT}`) ||
    posix.endsWith(SHOWCASE_SANDBOX_POSIX_SEGMENT)
  );
}

function registerProjectDocumentSelfWrites(projectPath: string): void {
  notifyCanonShardSelfWrite(path.join(projectPath, PROJECT_FILE));
  for (const shardName of CANON_SHARD_NAMES) {
    notifyCanonShardSelfWrite(resolveCanonShardPath(projectPath, shardName));
  }
}

async function isShowcaseSandboxProject(
  projectPath: string,
  options?: { projectId?: string; parsedMetaProjectId?: unknown },
): Promise<boolean> {
  if (
    options?.projectId === SHOWCASE_SANDBOX_PROJECT_ID ||
    options?.parsedMetaProjectId === SHOWCASE_SANDBOX_PROJECT_ID ||
    isShowcaseSandboxPathLexical(projectPath)
  ) {
    return true;
  }
  try {
    const policy = await import('@closure/shell-core/core/showcaseExecutionPolicy');
    if (typeof policy.isShowcaseSandboxTarget === 'function') {
      return policy.isShowcaseSandboxTarget({
        projectDir: projectPath,
        projectPath,
        projectId: options?.projectId ?? options?.parsedMetaProjectId,
      });
    }
  } catch {
    // Isolated unit tests without full Electron/DB bootstrap fall back to lexical + meta checks above.
  }
  return false;
}

function stableDeepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== typeof b) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!stableDeepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a === 'object') {
    const recA = a as Record<string, unknown>;
    const recB = b as Record<string, unknown>;
    const keysA = Object.keys(recA).filter((k) => recA[k] !== undefined);
    const keysB = Object.keys(recB).filter((k) => recB[k] !== undefined);
    if (keysA.length !== keysB.length) return false;
    for (const k of keysA) {
      if (!Object.prototype.hasOwnProperty.call(recB, k)) return false;
      if (!stableDeepEqual(recA[k], recB[k])) return false;
    }
    return true;
  }
  return false;
}

/**
 * Backup-safe, idempotent, convert-once migrator from monolithic `project.yaml`
 * to Option A+ 5-file sharded canon layout (`project.yaml` + `canon/{outline,scenes,cards,promises}.yaml`).
 *
 * Guarantees:
 * - Always runs inside `withProjectLock` (via `runWithinProjectLock` or injected lock runner).
 * - NEVER runs on `00000` showcase sandbox (zero disk writes).
 * - NEVER invoked by pure-read `loadProject()`.
 * - Copies original `project.yaml` + SHA-256 `manifest.json` into
 *   `.closure/migration-backup/canon-shards-<ts>/` and verifies backup integrity BEFORE mutating live files.
 * - Writes all 4 shards atomically BEFORE atomically swapping `project.yaml`.
 * - Verifies lossless round-trip assembly and rolls back `project.yaml` from backup on mismatch.
 */
export async function migrateProjectToCanonShards(
  projectPath: string,
  options?: MigrateProjectToCanonShardsOptions,
): Promise<MigrateProjectToCanonShardsResult> {
  if (await isShowcaseSandboxProject(projectPath, { projectId: options?.projectId })) {
    return { status: 'skipped-sandbox', migrated: false, reason: 'showcase-sandbox-readonly' };
  }

  const lockRunner =
    options?.runWithProjectLock ?? (await import('../fs/projectWriteLock')).runWithinProjectLock;
  return lockRunner(projectPath, async () => {
    const rootPath = path.join(projectPath, PROJECT_FILE);
    if (!existsSync(rootPath)) {
      return { status: 'missing', migrated: false };
    }

    const originalBytes = await fsPromises.readFile(rootPath);
    const originalSha256 = sha256Buffer(originalBytes);
    const rawText = originalBytes.toString('utf8').replace(/^\uFEFF/, '');

    let rawParsed: unknown;
    try {
      rawParsed = YAML.parse(rawText);
    } catch (err) {
      return {
        status: 'invalid-source',
        migrated: false,
        error: `Corrupt project.yaml cannot be migrated: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (!rawParsed || typeof rawParsed !== 'object' || Array.isArray(rawParsed)) {
      return {
        status: 'invalid-source',
        migrated: false,
        error: 'project.yaml parsed to non-object value',
      };
    }

    const parsedRecord = rawParsed as Record<string, unknown>;
    const metaProjectId =
      parsedRecord.meta &&
      typeof parsedRecord.meta === 'object' &&
      !Array.isArray(parsedRecord.meta)
        ? (parsedRecord.meta as Record<string, unknown>).project_id
        : undefined;

    if (
      await isShowcaseSandboxProject(projectPath, {
        projectId: options?.projectId,
        parsedMetaProjectId: metaProjectId,
      })
    ) {
      return { status: 'skipped-sandbox', migrated: false, reason: 'showcase-sandbox-readonly' };
    }

    // Idempotent check: already in sharded v2 layout and readable cleanly.
    if (isShardedProjectRecord(parsedRecord)) {
      const check = readProjectDocumentReadOnly(projectPath, undefined, { readonly: true });
      if (check.ok && check.document !== null) {
        return { status: 'already-sharded', migrated: false };
      }
      return {
        status: 'invalid-source',
        migrated: false,
        error: !check.ok ? check.error : 'Sharded project.yaml returned null document',
      };
    }

    // Parse full canonical ProjectDocument via existing pure-read loader (applies in-memory migrations).
    invalidateParsedProjectDocumentCache(rootPath);
    const loaded = readProjectDocumentReadOnly(projectPath, undefined, { readonly: true });
    if (!loaded.ok) {
      return { status: 'invalid-source', migrated: false, error: loaded.error };
    }
    if (loaded.document === null) {
      return { status: 'missing', migrated: false };
    }

    const validated = requireProjectDocumentLenient(
      preserveNarrativeLegacyFields(loaded.document),
      'migrateProjectToCanonShards',
    );
    const layout = splitProjectDocumentIntoShards(
      validated as unknown as Record<string, unknown>,
      projectPath,
    );

    // 1. Create verified backup + SHA-256 manifest BEFORE writing any live shard or root file.
    const nowDate = options?.now ? options.now() : new Date();
    const createdAt = nowDate.toISOString();
    const safeTs = createdAt.replace(/[:.]/g, '-');
    const backupRoot = path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'migration-backup');
    let backupDir = path.join(backupRoot, `canon-shards-${safeTs}`);
    let collision = 2;
    while (existsSync(backupDir) && collision <= 999) {
      backupDir = path.join(backupRoot, `canon-shards-${safeTs}-${collision}`);
      collision += 1;
    }
    await fsPromises.mkdir(backupDir, { recursive: true });

    const backupFilePath = path.join(backupDir, PROJECT_FILE);
    await atomicWriteFileAsync(backupFilePath, originalBytes);

    // Byte-for-byte SHA-256 verification of backup before touching live files.
    const verifiedBackupBytes = await fsPromises.readFile(backupFilePath);
    if (
      verifiedBackupBytes.byteLength !== originalBytes.byteLength ||
      sha256Buffer(verifiedBackupBytes) !== originalSha256
    ) {
      throw new Error('canon-shard-migration: backup SHA-256 verification failed');
    }

    const manifestPath = path.join(backupDir, 'manifest.json');
    const manifest: CanonShardMigrationManifest = {
      version: 1,
      migration: 'canon-shards-v2',
      createdAt,
      sourceFile: 'project.yaml',
      originalSha256,
      originalBytes: originalBytes.byteLength,
      targetLayoutVersion: CANON_LAYOUT_VERSION,
      targetRoot: {
        file: 'project.yaml',
        sha256: layout.rootSha256,
        bytes: layout.rootByteLength,
      },
      targetShards: {
        outline: {
          file: CANON_SHARD_FILES.outline,
          sha256: layout.shards.outline.sha256,
          bytes: layout.shards.outline.byteLength,
        },
        scenes: {
          file: CANON_SHARD_FILES.scenes,
          sha256: layout.shards.scenes.sha256,
          bytes: layout.shards.scenes.byteLength,
        },
        cards: {
          file: CANON_SHARD_FILES.cards,
          sha256: layout.shards.cards.sha256,
          bytes: layout.shards.cards.byteLength,
        },
        promises: {
          file: CANON_SHARD_FILES.promises,
          sha256: layout.shards.promises.sha256,
          bytes: layout.shards.promises.byteLength,
        },
      },
    };
    await atomicWriteFileAsync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

    // 2. Write all 4 shards atomically BEFORE swapping root `project.yaml`.
    registerProjectDocumentSelfWrites(projectPath);
    const canonDir = path.join(projectPath, CANON_DIR_NAME);
    await fsPromises.mkdir(canonDir, { recursive: true });
    await Promise.all(
      CANON_SHARD_NAMES.map((shardName) =>
        atomicWriteFileAsync(
          resolveCanonShardPath(projectPath, shardName),
          layout.shards[shardName].bytes,
        ),
      ),
    );

    // 3. Atomic commit point: swap root `project.yaml` to lightweight v2 manifest.
    invalidateParsedProjectDocumentCache(rootPath);
    await atomicWriteFileAsync(rootPath, layout.rootBytes);
    invalidateParsedProjectDocumentCache(rootPath);

    // 4. Lossless round-trip verification with automatic rollback to backup on any mismatch.
    const verified = readProjectDocumentReadOnly(projectPath, undefined, { readonly: true });
    if (
      !verified.ok ||
      verified.document === null ||
      !stableDeepEqual(validated, verified.document)
    ) {
      registerProjectDocumentSelfWrites(projectPath);
      await atomicWriteFileAsync(rootPath, originalBytes);
      invalidateParsedProjectDocumentCache(rootPath);
      throw new Error(
        `canon-shard-migration: lossless round-trip verification failed (${!verified.ok ? verified.error : 'document-mismatch'}); restored original project.yaml from backup`,
      );
    }

    return {
      status: 'migrated',
      migrated: true,
      backupDir,
      backupFilePath,
      manifestPath,
      originalSha256,
      originalBytes: originalBytes.byteLength,
      rootBytes: layout.rootByteLength,
      shardBytes: {
        outline: layout.shards.outline.byteLength,
        scenes: layout.shards.scenes.byteLength,
        cards: layout.shards.cards.byteLength,
        promises: layout.shards.promises.byteLength,
      },
      shardShas: layout.shardShas,
    };
  });
}
