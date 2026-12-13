import {
  copyFileSync,
  constants,
  existsSync,
  mkdirSync,
  promises as fsPromises,
  readFileSync,
  unlinkSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  projectDocumentSchema,
  markStaleFields,
  migrateNarrativeDomainProject,
  preserveNarrativeLegacyFields,
} from '@closure/shared-contracts';
import YAML from 'yaml';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { backupCorruptFile, salvageYamlPrefix } from './corruptRecovery';
import {
  PROJECT_FILE,
  deepFreezeObject,
  invalidateParsedProjectDocumentCache,
  readProjectFileAtomic,
  readValidCacheEntry,
  recordParsedProjectDocumentCacheHit,
  recordParsedProjectDocumentCacheMiss,
  writeCacheEntry,
  type CacheableProjectFileStat,
} from './projectDocumentCache';
import {
  assembleShardedProjectAsync,
  assembleShardedProjectSync,
  detectShardedProjectOnDisk,
  isShardedProjectRecord,
  splitProjectDocumentIntoShards,
  writeDirtyShardsSync,
  type CanonShardName,
  type DirtyShardWriteSummary,
} from './projectCanonShards';
import {
  LEGACY_META_FILE,
  NarrativeDomainMigrationError,
  applyInMemoryProjectMigrations,
  createEmptyProjectDocument,
  readLegacyMeta,
  repairMetaDefaults,
  type ProjectDocument,
} from './projectMigrations';

export {
  invalidateParsedProjectDocumentCache,
  getParsedProjectDocumentCacheStats,
  resetParsedProjectDocumentCacheStats,
  readCachedRawProjectYamlWithSha,
  readStrictCachedProjectDocument,
  readStrictCachedProjectDocumentReadonly,
  type CachedProjectDocumentSnapshot,
  type ReadonlyCachedProjectDocumentSnapshot,
} from './projectDocumentCache';
export {
  FIELD_TO_KEY,
  NarrativeDomainMigrationError,
  createEmptyProjectDocument,
  bootstrapProjectFromMeta,
} from './projectMigrations';

const projectSavedListeners = new Set<(projectPath: string) => void>();

/** 订阅 saveProject 成功落盘事件；返回退订函数。listener 抛错不影响落盘与其他订阅者。 */
export function subscribeProjectSaved(listener: (projectPath: string) => void): () => void {
  projectSavedListeners.add(listener);
  return () => {
    projectSavedListeners.delete(listener);
  };
}

/** 将 ProjectDocument 保存到 `<projectPath>/project.yaml`（sharded v2 项目自动仅写脏分片）。 */
export function saveProject(projectPath: string, document: ProjectDocument): void {
  prepareProjectSave(projectPath, document).commit();
}

/**
 * Save a `ProjectDocument` in sharded canon layout v2 (dirty-shard write-through)
 * and return the exact dirty/skipped shard write summary.
 */
export function saveProjectSharded(
  projectPath: string,
  document: ProjectDocument,
): DirtyShardWriteSummary {
  const prepared = prepareProjectSave(projectPath, document, { forceSharded: true });
  return prepared.commitWithSummary()!;
}

/** Internal synchronous preparation of the ONE existing writer. No filesystem/events occur here.
 * The exact serialization is consumed once in this turn, including after a failed commit. */
export function prepareProjectSave(
  projectPath: string,
  document: ProjectDocument,
  options?: { allowCrossTurn?: boolean; forceSharded?: boolean },
) {
  const validated = projectDocumentSchema.parse(preserveNarrativeLegacyFields(document));
  const filePath = path.join(projectPath, PROJECT_FILE);
  const cachedBefore = readValidCacheEntry(filePath);
  const sharded =
    options?.forceSharded === true ||
    cachedBefore?.isSharded === true ||
    (!cachedBefore && detectShardedProjectOnDisk(projectPath));

  const shardedLayout = sharded
    ? splitProjectDocumentIntoShards(validated as unknown as Record<string, unknown>, projectPath)
    : null;
  const serialized = shardedLayout ? null : YAML.stringify(validated);
  const byteLength = shardedLayout
    ? shardedLayout.totalByteLength
    : Buffer.byteLength(serialized!, 'utf8');
  let available = true;
  if (!options?.allowCrossTurn) {
    queueMicrotask(() => {
      available = false;
    });
  }

  const commitInternal = (): DirtyShardWriteSummary | null => {
    if (!available) throw new Error('project-save-prepared-expired');
    available = false;
    if (!existsSync(projectPath)) mkdirSync(projectPath, { recursive: true });
    let shardSummary: DirtyShardWriteSummary | null = null;
    if (shardedLayout) {
      const verifiedCache = readValidCacheEntry(filePath);
      const verifiedShardShas = verifiedCache?.isSharded ? verifiedCache.shardShas : undefined;
      invalidateParsedProjectDocumentCache(filePath);
      shardSummary = writeDirtyShardsSync(projectPath, shardedLayout, verifiedShardShas);
      invalidateParsedProjectDocumentCache(filePath);
    } else {
      invalidateParsedProjectDocumentCache(filePath);
      atomicWriteFileSync(filePath, serialized!, 'utf8');
      invalidateParsedProjectDocumentCache(filePath);
    }
    const resolved = path.resolve(projectPath);
    for (const listener of projectSavedListeners) {
      try {
        listener(resolved);
      } catch (err) {
        console.warn('[saveProject] project-saved listener failed', resolved, err);
      }
    }
    return shardSummary;
  };

  return Object.freeze({
    byteLength,
    isSharded: sharded,
    commit(): void {
      commitInternal();
    },
    commitWithSummary(): DirtyShardWriteSummary | null {
      return commitInternal();
    },
  });
}

export type ProjectQuarantineInfo = {
  /** `.corrupt-<timestamp>` 备份的绝对路径。null = 改名本身失败（文件被占用等），原文件原位保留。 */
  backupPath: string | null;
  /** 拒因摘要：schema reject / YAML 解析错误信息（与 loadProject 内 warn 日志同源）。 */
  reason: string;
  /** 隔离后是否仍抢救出了可用文档（YAML 前缀抢救且最终 schema 通过）。false = 上层以空工程/bootstrap 重建兜底。 */
  recovered: boolean;
};

export type ProjectLoadResult = {
  document: ProjectDocument | null;
  /** 非 null = 本次加载发生了判腐隔离（原 project.yaml 已被改名让位）；null = 正常加载零隔离。 */
  quarantined: ProjectQuarantineInfo | null;
};

export type ReadProjectDocumentResult =
  | { ok: true; document: ProjectDocument; missing: false }
  | { ok: true; document: null; missing: true }
  | {
      ok: false;
      kind: 'corrupt-yaml' | 'schema-invalid';
      error: string;
      salvagedDocument: ProjectDocument | null;
    };

export interface ProjectDocumentLenientWarning {
  readonly field: string;
  readonly action: 'defaulted' | 'salvaged-entries' | 'omitted';
  readonly issues: readonly string[];
}

export type LenientProjectDocumentParseResult =
  | {
      readonly ok: true;
      readonly document: ProjectDocument;
      readonly warnings: readonly ProjectDocumentLenientWarning[];
    }
  | { readonly ok: false; readonly error: string };

/**
 * Non-fatal lenient parser for `project.yaml` documents.
 * Uses `projectDocumentSchema.safeParse()` and salvages valid fields/defaults when
 * optional or secondary sections have minor schema drift instead of quarantining the
 * entire user project. Corrupted non-object inputs, invalid/missing `meta`, and
 * cross-project/domain custom invariants are still rejected cleanly.
 */
export function parseProjectDocumentLenient(
  input: unknown,
  contextLabel?: string,
): LenientProjectDocumentParseResult {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'Project YAML parsed to empty or non-object value' };
  }

  const strict = projectDocumentSchema.safeParse(input);
  if (strict.success) {
    return { ok: true, document: strict.data, warnings: [] };
  }

  const record = input as Record<string, unknown>;
  const metaCheck = projectDocumentSchema.shape.meta.safeParse(record.meta);
  if (!metaCheck.success) {
    return { ok: false, error: strict.error.message };
  }

  // Keep domain/cross-project superRefine invariants strict.
  if (strict.error.issues.some((issue) => issue.code === 'custom')) {
    return { ok: false, error: strict.error.message };
  }

  const issuesByField = new Map<string, string[]>();
  for (const issue of strict.error.issues) {
    const topKey = typeof issue.path[0] === 'string' ? issue.path[0] : '';
    if (!topKey || topKey === 'meta' || topKey === 'narrative_domain') {
      return { ok: false, error: strict.error.message };
    }
    const bucket = issuesByField.get(topKey) ?? [];
    bucket.push(`${issue.path.join('.')}: ${issue.message}`);
    issuesByField.set(topKey, bucket);
  }

  const candidate = structuredClone(record);
  const warnings: ProjectDocumentLenientWarning[] = [];

  for (const [field, issues] of issuesByField.entries()) {
    if (field === 'storyboard') {
      candidate.storyboard = { shots: [] };
      warnings.push({ field, action: 'defaulted', issues });
      continue;
    }

    if (
      field === 'field_metadata' &&
      candidate.field_metadata &&
      typeof candidate.field_metadata === 'object' &&
      !Array.isArray(candidate.field_metadata)
    ) {
      const rawMeta = candidate.field_metadata as Record<string, unknown>;
      const salvagedMeta: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rawMeta)) {
        const entryCheck = projectDocumentSchema.shape.field_metadata.safeParse({ [k]: v });
        if (
          entryCheck.success &&
          entryCheck.data &&
          Object.prototype.hasOwnProperty.call(entryCheck.data, k)
        ) {
          salvagedMeta[k] = (entryCheck.data as Record<string, unknown>)[k];
        }
      }
      candidate.field_metadata = salvagedMeta;
      warnings.push({ field, action: 'salvaged-entries', issues });
      continue;
    }

    delete candidate[field];
    warnings.push({ field, action: 'omitted', issues });
  }

  const recovered = projectDocumentSchema.safeParse(candidate);
  if (!recovered.success) {
    return { ok: false, error: strict.error.message };
  }

  console.warn('[parseProjectDocumentLenient] salvaged project document after minor schema drift', {
    contextLabel: contextLabel ?? null,
    salvagedFields: warnings.map((w) => ({
      field: w.field,
      action: w.action,
      issueCount: w.issues.length,
    })),
  });
  return { ok: true, document: recovered.data, warnings };
}

export interface ReadProjectDocumentOptions {
  /**
   * When true, returns the deep-frozen immutable cached `ProjectDocument`
   * snapshot directly on cache hits with ZERO `structuredClone()` calls.
   */
  readonly readonly?: boolean;
}

/**
 * Pure read-only loader for `<projectPath>/project.yaml` (and `canon/*.yaml`
 * shards when `canon_layout_version === 2`).
 * NEVER renames, deletes, migrates, or quarantines project files on disk.
 */
export function readProjectDocumentReadOnly(
  projectPath: string,
  observeRawProject?: (project: Record<string, unknown>) => void,
  options?: ReadProjectDocumentOptions,
): ReadProjectDocumentResult {
  const filePath = path.join(projectPath, PROJECT_FILE);
  if (!existsSync(filePath)) {
    invalidateParsedProjectDocumentCache(filePath);
    return { ok: true, document: null, missing: true };
  }

  const returnReadonly = options?.readonly === true;
  const cached = readValidCacheEntry(filePath);
  if (cached && (!observeRawProject || cached.rawParsed !== undefined)) {
    recordParsedProjectDocumentCacheHit();
    if (observeRawProject && cached.rawParsed) {
      observeRawProject(cached.rawParsed as Record<string, unknown>);
    }
    return {
      ok: true,
      document: returnReadonly
        ? (cached.document as ProjectDocument)
        : structuredClone(cached.document),
      missing: false,
    };
  }
  recordParsedProjectDocumentCacheMiss();

  let read: ReturnType<typeof readProjectFileAtomic>;
  try {
    read = readProjectFileAtomic(filePath);
  } catch (err) {
    invalidateParsedProjectDocumentCache(filePath);
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { ok: true, document: null, missing: true };
    }
    throw err;
  }

  const rawBuffer = read.rawBuffer;
  const cacheStat = read.cacheStat;
  const rootSha256 = createHash('sha256').update(rawBuffer).digest('hex');
  const raw = rawBuffer.toString('utf8');

  let parsed: any;
  try {
    parsed = YAML.parse(raw);
  } catch (e) {
    invalidateParsedProjectDocumentCache(filePath);
    const reason = e instanceof Error ? e.message : String(e);
    const salvagedRaw = salvageYamlPrefix(raw);
    let salvagedDocument: ProjectDocument | null = null;
    if (salvagedRaw) {
      repairMetaDefaults(salvagedRaw);
      try {
        const migrated = applyInMemoryProjectMigrations(salvagedRaw);
        const preserved = preserveNarrativeLegacyFields(migrated);
        const lenient = parseProjectDocumentLenient(preserved, `${filePath}#salvage`);
        salvagedDocument = lenient.ok ? lenient.document : null;
      } catch {
        salvagedDocument = null;
      }
    }
    return { ok: false, kind: 'corrupt-yaml', error: reason, salvagedDocument };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    invalidateParsedProjectDocumentCache(filePath);
    return {
      ok: false,
      kind: 'corrupt-yaml',
      error: 'Project YAML parsed to empty or non-object value',
      salvagedDocument: null,
    };
  }

  let effectiveSha256 = rootSha256;
  let isSharded = false;
  let shardStats: Partial<Record<CanonShardName, CacheableProjectFileStat>> | undefined;
  let shardShas: Partial<Record<CanonShardName, string>> | undefined;
  let canCache = cacheStat !== null;

  if (isShardedProjectRecord(parsed)) {
    const assembled = assembleShardedProjectSync(
      projectPath,
      parsed,
      rootSha256,
      readProjectFileAtomic,
    );
    if (!assembled.ok) {
      invalidateParsedProjectDocumentCache(filePath);
      return {
        ok: false,
        kind: assembled.kind,
        error: assembled.error,
        salvagedDocument: null,
      };
    }
    parsed = assembled.assembled;
    effectiveSha256 = assembled.compositeSha256;
    isSharded = true;
    shardStats = assembled.shardStats;
    shardShas = assembled.shardShas;
    canCache = canCache && assembled.allShardStatsValid;
  }

  const rawSnapshot = deepFreezeObject(structuredClone(parsed) as Record<string, unknown>);
  observeRawProject?.(rawSnapshot as Record<string, unknown>);

  parsed = applyInMemoryProjectMigrations(parsed);

  let preserved: unknown;
  try {
    preserved = preserveNarrativeLegacyFields(parsed);
  } catch (error) {
    throw new NarrativeDomainMigrationError('domain-data-unreadable', { cause: error });
  }

  const lenient = parseProjectDocumentLenient(preserved, filePath);
  if (lenient.ok) {
    const document = lenient.document;
    if (canCache && cacheStat) {
      writeCacheEntry(filePath, cacheStat, {
        sha256: effectiveSha256,
        rootSha256,
        document: returnReadonly ? document : structuredClone(document),
        rawParsed: rawSnapshot,
        isSharded,
        shardStats,
        shardShas,
      });
    }
    return {
      ok: true,
      document: returnReadonly ? (deepFreezeObject(document) as ProjectDocument) : document,
      missing: false,
    };
  }

  invalidateParsedProjectDocumentCache(filePath);
  return {
    ok: false,
    kind: 'schema-invalid',
    error: lenient.error,
    salvagedDocument: null,
  };
}

/**
 * Explicitly quarantine a corrupt or schema-invalid `<projectPath>/project.yaml`
 * into the path-hashed quarantine directory and attempt bounded prefix salvage.
 */
export function quarantineCorruptProjectFile(
  projectPath: string,
  options?: {
    assertLocked?: () => void;
    observeRawProject?: (project: Record<string, unknown>) => void;
  },
): ProjectLoadResult {
  const readResult = readProjectDocumentReadOnly(projectPath, options?.observeRawProject);
  if (readResult.ok) {
    return { document: readResult.document, quarantined: null };
  }

  const filePath = path.join(projectPath, PROJECT_FILE);

  if (
    readResult.kind === 'corrupt-yaml' &&
    readResult.error === 'Project YAML parsed to empty or non-object value'
  ) {
    return { document: null, quarantined: null };
  }

  options?.assertLocked?.();
  invalidateParsedProjectDocumentCache(filePath);

  if (readResult.kind === 'schema-invalid') {
    console.warn('[loadProject] schema reject — quarantining', readResult.error, filePath);
  }

  const backupPath = backupCorruptFile(filePath);
  return {
    document: readResult.salvagedDocument,
    quarantined: {
      backupPath,
      reason: readResult.error,
      recovered: readResult.salvagedDocument !== null,
    },
  };
}

/**
 * Explicit quarantine-capable loader reserved for explicit repair/write paths
 * holding `withProjectLock(projectPath, ...)`. Read/scan IPC paths MUST use
 * `readProjectDocumentReadOnly` or `loadProject` instead.
 */
export function loadProjectWithQuarantine(
  projectPath: string,
  observeRawProject?: (project: Record<string, unknown>) => void,
  options?: { assertLocked?: () => void },
): ProjectLoadResult {
  return quarantineCorruptProjectFile(projectPath, {
    observeRawProject,
    assertLocked: options?.assertLocked,
  });
}

/**
 * Pure read-only loader for `<projectPath>/project.yaml` (and `canon/*.yaml` shards).
 * Strictly read-only: NEVER renames, migrates, or quarantines files on disk.
 */
export function loadProject(
  projectPath: string,
  observeRawProject?: (project: Record<string, unknown>) => void,
): ProjectDocument | null {
  const result = readProjectDocumentReadOnly(projectPath, observeRawProject);
  if (result.ok) {
    return result.document;
  }
  const filePath = path.join(projectPath, PROJECT_FILE);
  if (
    result.kind === 'schema-invalid' ||
    result.error !== 'Project YAML parsed to empty or non-object value'
  ) {
    console.warn(
      '[loadProject] read-only load rejected corrupt/invalid project.yaml (not quarantining)',
      result.kind,
      result.error,
      filePath,
    );
  }
  return null;
}

/**
 * Zero-clone immutable read-only loader for `<projectPath>/project.yaml` (and shards).
 * Returns a deep-frozen cached `Readonly<ProjectDocument>` directly on cache hits
 * with ZERO `structuredClone()` overhead. Callers MUST NOT mutate the returned object.
 */
export function loadProjectReadonly(
  projectPath: string,
  observeRawProject?: (project: Record<string, unknown>) => void,
): Readonly<ProjectDocument> | null {
  const result = readProjectDocumentReadOnly(projectPath, observeRawProject, { readonly: true });
  if (result.ok) {
    return result.document;
  }
  const filePath = path.join(projectPath, PROJECT_FILE);
  if (
    result.kind === 'schema-invalid' ||
    result.error !== 'Project YAML parsed to empty or non-object value'
  ) {
    console.warn(
      '[loadProjectReadonly] read-only load rejected corrupt/invalid project.yaml (not quarantining)',
      result.kind,
      result.error,
      filePath,
    );
  }
  return null;
}

/**
 * Parallel async pure-read loader (`Promise.all` across `canon/*.yaml` shards).
 * Uses the stat-verified frozen cache on hits and NEVER touches disk.
 */
export async function loadProjectAsync(
  projectPath: string,
  options?: ReadProjectDocumentOptions,
): Promise<Readonly<ProjectDocument> | null> {
  const filePath = path.join(projectPath, PROJECT_FILE);
  const returnReadonly = options?.readonly === true;
  const cached = readValidCacheEntry(filePath);
  if (cached) {
    recordParsedProjectDocumentCacheHit();
    return returnReadonly ? cached.document : structuredClone(cached.document);
  }
  recordParsedProjectDocumentCacheMiss();

  let rawBuffer: Buffer;
  try {
    rawBuffer = await fsPromises.readFile(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }

  const rootSha256 = createHash('sha256').update(rawBuffer).digest('hex');
  let parsed: any;
  try {
    parsed = YAML.parse(rawBuffer.toString('utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;

  if (isShardedProjectRecord(parsed)) {
    const assembled = await assembleShardedProjectAsync(projectPath, parsed, rootSha256);
    if (!assembled.ok) return null;
    parsed = assembled.assembled;
  }

  parsed = applyInMemoryProjectMigrations(parsed);
  let preserved: unknown;
  try {
    preserved = preserveNarrativeLegacyFields(parsed);
  } catch (error) {
    throw new NarrativeDomainMigrationError('domain-data-unreadable', { cause: error });
  }
  const lenient = parseProjectDocumentLenient(preserved, filePath);
  if (!lenient.ok) return null;
  return returnReadonly ? deepFreezeObject(lenient.document) : lenient.document;
}

/** Explicit upgrade, called by the host inside withProjectLock before admitting editors. */
export function upgradeNarrativeDomainProject(
  projectPath: string,
  assertProjectLocked: () => void,
  loadedDocument?: ProjectDocument,
): ProjectDocument | null {
  assertProjectLocked();
  const filePath = path.join(projectPath, PROJECT_FILE);
  if (!existsSync(filePath)) {
    invalidateParsedProjectDocumentCache(filePath);
    return null;
  }
  const cached = readValidCacheEntry(filePath);
  if (cached && cached.rawParsed && cached.rawParsed.narrative_domain !== undefined) {
    recordParsedProjectDocumentCacheHit();
    return structuredClone(cached.document);
  }
  try {
    const original = readFileSync(filePath, 'utf8');
    const raw: unknown = YAML.parse(original);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
      throw new Error('project-document-unreadable');
    let input = raw as Record<string, unknown>;
    if (isShardedProjectRecord(input)) {
      const rootSha256 = createHash('sha256').update(Buffer.from(original, 'utf8')).digest('hex');
      const assembled = assembleShardedProjectSync(
        projectPath,
        input,
        rootSha256,
        readProjectFileAtomic,
      );
      if (!assembled.ok) throw new Error(assembled.error);
      input = assembled.assembled;
    }
    if (input.narrative_domain !== undefined)
      return projectDocumentSchema.parse(preserveNarrativeLegacyFields(input));
    const migrated = migrateNarrativeDomainProject({
      ...(loadedDocument ?? input),
      ...('asset_cards' in input ? { asset_cards: input.asset_cards } : {}),
      ...('relationship_graph' in input ? { relationship_graph: input.relationship_graph } : {}),
    });
    const next = projectDocumentSchema.parse(migrated);
    next.meta.version++;
    next.meta.updated_at = new Date().toISOString();
    next.field_metadata ??= {};
    for (const field of ['asset_cards', 'relationship_graph'] as const) {
      const previous = next.field_metadata[field];
      next.field_metadata[field] = {
        ...previous,
        version: (previous?.version ?? 0) + 1,
        source: previous?.source ?? 'imported',
        locked: previous?.locked ?? false,
        dependsOn: previous?.dependsOn ?? [],
        stale: previous?.stale ?? false,
      };
    }
    const affected = new Set([
      ...markStaleFields([], 'asset_cards'),
      ...markStaleFields([], 'relationship_graph'),
    ]);
    for (const field of affected) {
      if (field === 'asset_cards' || field === 'relationship_graph') continue;
      const metadata = next.field_metadata[field];
      if (metadata) next.field_metadata[field] = { ...metadata, stale: true };
    }
    const prepared = prepareProjectSave(projectPath, next);
    assertProjectLocked();
    if (readFileSync(filePath, 'utf8') !== original) throw new Error('project-version-changed');
    const hash = createHash('sha256').update(original).digest('hex');
    const backup = `${filePath}.pre-nwm-v1-${hash}`;
    if (!existsSync(backup)) copyFileSync(filePath, backup, constants.COPYFILE_EXCL);
    if (readFileSync(backup, 'utf8') !== original) throw new Error('original-backup-mismatch');
    prepared.commit();
    return next;
  } catch (error) {
    throw new NarrativeDomainMigrationError(
      error instanceof Error ? error.message : String(error),
      { cause: error },
    );
  }
}

export function migrateLegacyProjectJsonWithQuarantine(projectPath: string): ProjectLoadResult {
  const legacyPath = path.join(projectPath, LEGACY_META_FILE);
  if (!existsSync(legacyPath)) return loadProjectWithQuarantine(projectPath);

  const legacy = readLegacyMeta(projectPath);
  const loaded = loadProjectWithQuarantine(projectPath);

  if (loaded.quarantined && !loaded.document)
    throw new NarrativeDomainMigrationError('quarantined-source-not-upgradeable');

  const doc = (
    loaded.document
      ? structuredClone(loaded.document)
      : createEmptyProjectDocument(
          legacy.name ?? path.basename(projectPath),
          legacy.type ?? 'novel',
        )
  ) as Record<string, any>;

  if (!doc.meta.name && legacy.name) doc.meta.name = legacy.name;
  if (legacy.type && loaded.document == null) doc.meta.type = legacy.type;
  for (const [key, value] of Object.entries(legacy.extra)) {
    if (doc.meta[key] === undefined) doc.meta[key] = value;
  }

  const validated = projectDocumentSchema.parse(doc);
  saveProject(projectPath, validated);
  try {
    unlinkSync(legacyPath);
  } catch {
    // 删不掉（占用/权限）不阻断：yaml 已是真相源，残留 json 下次再试。
  }
  return { document: validated, quarantined: loaded.quarantined };
}

export function migrateLegacyProjectJson(projectPath: string): ProjectDocument | null {
  return migrateLegacyProjectJsonWithQuarantine(projectPath).document;
}
