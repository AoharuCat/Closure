import { existsSync } from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import * as yaml from 'yaml';
import { emitRuntimeIncident } from '@closure/shell-core/observability/incidentSink';
import {
  shouldExcludeChapterFromTrack,
  splitChapterFrontmatter,
  type ChapterTrackMetadata,
} from '@closure/shared-contracts';
import { getLogger } from '@closure/shell-core/logger';
import { buildProjectChapterTrackMap } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { isRestrictedAdultRelativePath } from '@closure/shell-core/core/restrictedBlockSanitizer';
import { resolveProductionThreeWayEmbedder } from '../graphRag/threeWayProductionBridge';
import { getDb, isDbOpen, registerManagedDbCloser } from '@closure/storage-engine/db';
import {
  migrateLegacyProjectIdInProjectDb,
  openProjectSqliteDatabase,
  resolveAuthoritativeProjectId,
} from '@closure/storage-engine/db/projectDatabase';
import { syncEpistemicBeliefVectors } from '@closure/storage-engine/db/epistemicDistortedVectorIndex';
import {
  isSandboxVectorProbeTarget,
  loadReusableDerivedChunkVectors,
  resolveEquivalentSpaceKeys,
} from '@closure/storage-engine/db/vectorSpaceProbe';
import {
  hasDocumentAdultFrontmatter,
  hasDocumentAuthorOnlyFrontmatter,
  parseFrontmatterExplicitRatingScope,
  parseSettingMd,
  resolveSettingMdRatingScope,
  sanitizeIndexableTextForScope,
} from '@closure/storage-engine/db/settingMd';
import {
  encodeFloat32Blob,
  getSharedEmbeddingCache,
  hashEmbeddingText,
  type EmbeddingRatingScope,
  type SharedEmbeddingCache,
} from '@closure/storage-engine/db/sharedEmbeddingCache';
import {
  ALL_DERIVED_INDEX_TARGETS,
  buildTornFallbackStagedFile,
  commitDerivedGenerationTx,
  defaultIoAdapter,
  defaultMaterializeGraph,
  defaultSplitDerivedChunks,
  deriveChapterIdFromRelPath,
  discoverProjectSourceFiles,
  normalizeProjectKey,
  readFileTearProof,
  sha256Hex,
  toPosixRel,
  type DerivedChunkInput,
  type DerivedGraphBuildContext,
  type DerivedIndexBusOptions,
  type DerivedIndexCoalescingMetrics,
  type DerivedIndexPriority,
  type DerivedIndexScope,
  type DerivedIndexSnapshot,
  type DerivedIndexTarget,
  type FileStatWitness,
  type PrevFileRow,
  type SourceChangedEvent,
  type StagedDerivedChunk,
  type StagedDerivedFile,
  type TearProofIoAdapter,
  type TearProofReadResult,
} from './derivedIndexBusHelpers';

export type * from './derivedIndexBusHelpers';
export { ALL_DERIVED_INDEX_TARGETS, defaultSplitDerivedChunks, readFileTearProof };
interface PendingBatch {
  projectDir: string;
  projectId: string;
  scopes: Set<DerivedIndexScope>;
  targets: Set<DerivedIndexTarget>;
  coalescedEventCount: number;
  chapterIds: Set<string>;
  fileRelPaths: Set<string>;
  fileRatingScopes: Map<string, EmbeddingRatingScope>;
  broadRatingScope?: EmbeddingRatingScope;
  revision: string;
  modelSig: string;
  priority: DerivedIndexPriority;
  firstEnqueuedAtMs: number;
}
interface ProjectQueueState {
  readonly projectKey: string;
  readonly projectDir: string;
  cancelled: boolean;
  generation: number;
  pending: PendingBatch | null;
  timer: ReturnType<typeof setTimeout> | null;
  running: Promise<void> | null;
  graphRunning: Promise<void> | null;
  graphRetryTimer: ReturnType<typeof setTimeout> | null;
  graphConsecutiveFailures: number;
  graphDegraded: boolean;
  activeAbort: AbortController | null;
  graphAbort: AbortController | null;
  dirtyUnitsSinceGraph: number;
  latestGenerationId: number;
  latestProjectId: string;
  latestTotalUnits: number;
  latestDb: Database.Database | null;
  tornRetryCounts: Map<string, number>;
  snapshot: DerivedIndexSnapshot | null;
  publishedEvents: number;
  coalescedEvents: number;
  executedBatches: number;
  dedupedTargetTriggers: number;
  idleWaiters: Array<() => void>;
  graphIdleWaiters: Array<() => void>;
}
const DEFAULT_BATCH_WINDOW_MS = 250;
const DEFAULT_DRAFT_BATCH_WINDOW_MS = 1_200;
const DEFAULT_DRAFT_MAX_WAIT_MS = 4_000;
const DEFAULT_GRAPH_REBUILD_DIRTY_RATIO = 0.01;
const DEFAULT_MAX_TEAR_RETRIES = 3;
const DEFAULT_MAX_TORN_BATCH_RETRIES = 5;
const DEFAULT_TEAR_RETRY_DELAY_MS = 25;
const DEFAULT_MODEL_SIG = 'default-embed:v1';
const DEFAULT_GRAPH_RETRY_BASE_MS = 1_000;
const DEFAULT_GRAPH_RETRY_MULTIPLIER = 4;
const DEFAULT_MAX_GRAPH_REBUILD_FAILURES = 3;
export type DerivedIndexBusExtendedOptions = DerivedIndexBusOptions & {
  readonly graphRetryBaseDelayMs?: number;
  readonly graphRetryMultiplier?: number;
  readonly maxGraphRebuildFailures?: number;
};
function normalizeRatingScope(raw: EmbeddingRatingScope | undefined): EmbeddingRatingScope {
  return raw === 'adult_only' ? 'adult_only' : 'general';
}

function inferSourceFileRatingScope(
  relPath: string,
  content: string,
  chapterTrackMap: ReadonlyMap<string, ChapterTrackMetadata>,
): EmbeddingRatingScope | null {
  if (isRestrictedAdultRelativePath(relPath) || hasDocumentAdultFrontmatter(content))
    return 'adult_only';
  const chapterId = deriveChapterIdFromRelPath(relPath);
  if (chapterId) {
    const trackMeta = chapterTrackMap.get(chapterId);
    if (trackMeta && shouldExcludeChapterFromTrack(trackMeta, 'all_ages')) return 'adult_only';
    try {
      const split = splitChapterFrontmatter(content);
      if (split.frontmatter) {
        const inner = split.frontmatter
          .replace(/^\uFEFF?\s*---[ \t]*\r?\n/, '')
          .replace(/\r?\n---[ \t]*\r?\n?$/, '');
        const parsed = yaml.parse(inner);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parseFrontmatterExplicitRatingScope(parsed as Record<string, unknown>);
        }
      }
    } catch {
      /* malformed YAML adult signals already caught Fail-Closed above */
    }
    return null;
  }
  if (relPath.startsWith('settings/')) {
    const parsed = parseSettingMd(content);
    if (resolveSettingMdRatingScope(parsed.frontmatter, parsed.body, relPath) === 'adult_only')
      return 'adult_only';
    return parsed.frontmatter.rating_scope ?? null;
  }
  return null;
}
function stripTornRetrySuffix(revision: string): string {
  return revision.replace(/:torn-retry(?:-\d+)?$/u, '');
}
function computeDirtyRatio(dirtyUnits: number, totalUnits: number): number {
  return dirtyUnits <= 0 ? 0 : totalUnits > 0 ? dirtyUnits / totalUnits : 1;
}
export class DerivedIndexBus {
  private readonly batchWindowMs: number;
  private readonly draftBatchWindowMs: number;
  private readonly draftMaxWaitMs: number;
  private readonly now: () => number;
  private readonly graphRebuildDirtyRatio: number;
  private readonly maxTearRetries: number;
  private readonly maxTornBatchRetries: number;
  private readonly tearRetryDelayMs: number;
  private readonly graphRetryBaseDelayMs: number;
  private readonly graphRetryMultiplier: number;
  private readonly maxGraphRebuildFailures: number;
  private readonly defaultModelSig: string;
  private readonly embeddingCache: SharedEmbeddingCache;
  private readonly embedTexts?: DerivedIndexBusOptions['embedTexts'];
  private readonly rebuildGraph?: DerivedIndexBusOptions['rebuildGraph'];
  private readonly splitChunks: (content: string) => readonly DerivedChunkInput[];
  private readonly io: TearProofIoAdapter;
  private readonly openDb: (projectDir: string) => Database.Database;
  private readonly onSnapshotUpdated?: (snapshot: DerivedIndexSnapshot) => void;
  private readonly onTargetsCoalesced?: DerivedIndexBusOptions['onTargetsCoalesced'];
  private readonly onTornFileAbandoned?: DerivedIndexBusOptions['onTornFileAbandoned'];
  private readonly projects = new Map<string, ProjectQueueState>();
  private disposed = false;
  constructor(options: DerivedIndexBusExtendedOptions = {}) {
    const clamp = (val: number | undefined, def: number, min = 0) =>
      Math.max(min, Math.floor(val ?? def));
    this.batchWindowMs = clamp(options.batchWindowMs, DEFAULT_BATCH_WINDOW_MS);
    this.draftBatchWindowMs = clamp(
      options.draftBatchWindowMs,
      DEFAULT_DRAFT_BATCH_WINDOW_MS,
      this.batchWindowMs,
    );
    this.draftMaxWaitMs = clamp(
      options.draftMaxWaitMs,
      DEFAULT_DRAFT_MAX_WAIT_MS,
      this.draftBatchWindowMs,
    );
    this.now = options.now ?? Date.now;
    this.graphRebuildDirtyRatio =
      typeof options.graphRebuildDirtyRatio === 'number' && options.graphRebuildDirtyRatio > 0
        ? options.graphRebuildDirtyRatio
        : DEFAULT_GRAPH_REBUILD_DIRTY_RATIO;
    this.maxTearRetries = clamp(options.maxTearRetries, DEFAULT_MAX_TEAR_RETRIES);
    this.maxTornBatchRetries = clamp(options.maxTornBatchRetries, DEFAULT_MAX_TORN_BATCH_RETRIES);
    this.tearRetryDelayMs = clamp(options.tearRetryDelayMs, DEFAULT_TEAR_RETRY_DELAY_MS);
    this.graphRetryBaseDelayMs = clamp(options.graphRetryBaseDelayMs, DEFAULT_GRAPH_RETRY_BASE_MS);
    this.graphRetryMultiplier = clamp(
      options.graphRetryMultiplier,
      DEFAULT_GRAPH_RETRY_MULTIPLIER,
      1,
    );
    this.maxGraphRebuildFailures = clamp(
      options.maxGraphRebuildFailures,
      DEFAULT_MAX_GRAPH_REBUILD_FAILURES,
      1,
    );
    this.defaultModelSig = options.defaultModelSig?.trim() || DEFAULT_MODEL_SIG;
    this.embeddingCache = options.embeddingCache ?? getSharedEmbeddingCache();
    this.embedTexts = options.embedTexts;
    this.rebuildGraph = options.rebuildGraph;
    this.splitChunks = options.splitChunks ?? defaultSplitDerivedChunks;
    this.io = options.io ?? defaultIoAdapter;
    this.openDb = options.openDb ?? ((dir) => openProjectSqliteDatabase(dir));
    this.onSnapshotUpdated = options.onSnapshotUpdated;
    this.onTargetsCoalesced = options.onTargetsCoalesced;
    this.onTornFileAbandoned = options.onTornFileAbandoned;
  }

  isDisposed(): boolean {
    return this.disposed;
  }
  getSnapshot(projectDir: string): DerivedIndexSnapshot | null {
    return this.projects.get(normalizeProjectKey(projectDir))?.snapshot ?? null;
  }
  getCoalescingMetrics(projectDir: string): DerivedIndexCoalescingMetrics {
    const s = this.projects.get(normalizeProjectKey(projectDir));
    return {
      publishedEvents: s?.publishedEvents ?? 0,
      coalescedEvents: s?.coalescedEvents ?? 0,
      executedBatches: s?.executedBatches ?? 0,
      dedupedTargetTriggers: s?.dedupedTargetTriggers ?? 0,
      pendingEventCount: s?.pending?.coalescedEventCount ?? 0,
    };
  }
  isGraphDegraded(projectDir: string): boolean {
    return this.projects.get(normalizeProjectKey(projectDir))?.graphDegraded ?? false;
  }
  getGraphFailureCount(projectDir: string): number {
    return this.projects.get(normalizeProjectKey(projectDir))?.graphConsecutiveFailures ?? 0;
  }
  publish(event: SourceChangedEvent): void {
    this.enqueueEvent(event, false);
  }
  enqueueDirtyPaths(event: SourceChangedEvent): void {
    this.enqueueEvent(event, false);
  }

  private enqueueEvent(event: SourceChangedEvent, isInternalTornRetry: boolean): void {
    if (this.disposed) return;
    const trimmedDir = event.projectDir?.trim();
    if (!trimmedDir) return;
    const projectDir = path.resolve(trimmedDir);
    if (isSandboxVectorProbeTarget(event.projectId, projectDir)) return;
    const projectKey = normalizeProjectKey(projectDir);

    let state = this.projects.get(projectKey);
    if (state?.cancelled) return;
    if (!state) {
      state = {
        projectKey,
        projectDir,
        cancelled: false,
        generation: 0,
        pending: null,
        timer: null,
        running: null,
        graphRunning: null,
        graphRetryTimer: null,
        graphConsecutiveFailures: 0,
        graphDegraded: false,
        activeAbort: null,
        graphAbort: null,
        dirtyUnitsSinceGraph: 0,
        latestGenerationId: 0,
        latestProjectId: '',
        latestTotalUnits: 0,
        latestDb: null,
        tornRetryCounts: new Map(),
        snapshot: null,
        publishedEvents: 0,
        coalescedEvents: 0,
        executedBatches: 0,
        dedupedTargetTriggers: 0,
        idleWaiters: [],
        graphIdleWaiters: [],
      };
      this.projects.set(projectKey, state);
    }

    const explicitPaths: string[] = [];
    for (const rel of event.fileRelPaths ?? []) {
      const norm = toPosixRel(rel);
      if (norm) explicitPaths.push(norm);
    }
    for (const id of event.chapterIds ?? []) {
      const clean = id.replace(/\.md$/i, '').trim();
      if (clean) explicitPaths.push(`chapters/${clean}.md`);
    }
    const explicitFileScopes = new Map<string, EmbeddingRatingScope>();
    if (event.fileRatingScopes) {
      for (const [rel, scope] of Object.entries(event.fileRatingScopes)) {
        const norm = toPosixRel(rel);
        if (norm) {
          explicitFileScopes.set(norm, normalizeRatingScope(scope));
          explicitPaths.push(norm);
        }
      }
    }

    if (!isInternalTornRetry) {
      state.graphConsecutiveFailures = 0;
      state.graphDegraded = false;
      if (state.graphRetryTimer !== null) {
        clearTimeout(state.graphRetryTimer);
        state.graphRetryTimer = null;
        this.notifyGraphIdle(state);
      }
      if (explicitPaths.length) for (const rel of explicitPaths) state.tornRetryCounts.delete(rel);
      else state.tornRetryCounts.clear();
    }

    const modelSig = event.modelSig?.trim() || state.pending?.modelSig || this.defaultModelSig;
    const revision = event.revision !== undefined ? String(event.revision) : String(Date.now());
    const incomingTargets =
      event.targets && event.targets.length > 0 ? event.targets : ALL_DERIVED_INDEX_TARGETS;
    if (!isInternalTornRetry) state.publishedEvents += 1;

    const incomingPriority: DerivedIndexPriority =
      event.priority === 'draft' ? 'draft' : 'finalized';
    let upgradedToFinalized = false;
    if (!state.pending) {
      state.pending = {
        projectDir,
        projectId: event.projectId ?? '',
        scopes: new Set([event.scope]),
        targets: new Set(incomingTargets),
        coalescedEventCount: isInternalTornRetry ? 0 : 1,
        chapterIds: new Set(event.chapterIds ?? []),
        fileRelPaths: new Set(explicitPaths),
        fileRatingScopes: new Map(),
        revision,
        modelSig,
        priority: incomingPriority,
        firstEnqueuedAtMs: this.now(),
      };
    } else {
      if (!isInternalTornRetry) {
        state.coalescedEvents += 1;
        state.pending.coalescedEventCount += 1;
      }
      state.pending.scopes.add(event.scope);
      for (const t of incomingTargets) {
        if (state.pending.targets.has(t)) state.dedupedTargetTriggers += 1;
        else state.pending.targets.add(t);
      }
      if (event.projectId) state.pending.projectId = event.projectId;
      for (const id of event.chapterIds ?? []) state.pending.chapterIds.add(id);
      for (const rel of explicitPaths) state.pending.fileRelPaths.add(rel);
      state.pending.revision = revision;
      state.pending.modelSig = modelSig;
      if (incomingPriority === 'finalized' && state.pending.priority === 'draft') {
        state.pending.priority = 'finalized';
        upgradedToFinalized = true;
      }
    }

    if (event.ratingScope !== undefined) {
      const normalizedScope = normalizeRatingScope(event.ratingScope);
      if (explicitPaths.length > 0) {
        for (const rel of explicitPaths) state.pending.fileRatingScopes.set(rel, normalizedScope);
      } else if (normalizedScope === 'adult_only' || state.pending.broadRatingScope === undefined) {
        state.pending.broadRatingScope = normalizedScope;
      }
    }
    for (const [rel, scope] of explicitFileScopes) {
      state.pending.fileRatingScopes.set(rel, scope);
    }

    this.armBatchTimer(state, upgradedToFinalized);
  }

  async waitForIdle(
    projectDir: string,
    options?: { includeGraph?: boolean },
  ): Promise<DerivedIndexSnapshot | null> {
    const state = this.projects.get(normalizeProjectKey(projectDir));
    if (!state) return null;
    while (!this.disposed && !state.cancelled && (state.timer || state.running || state.pending)) {
      await new Promise<void>((resolve) => state.idleWaiters.push(resolve));
    }
    if (options?.includeGraph) {
      while (!this.disposed && !state.cancelled && (state.graphRunning || state.graphRetryTimer)) {
        await new Promise<void>((resolve) => state.graphIdleWaiters.push(resolve));
      }
    }
    return state.snapshot;
  }

  private cancelState(state: ProjectQueueState, reason: string): Promise<unknown>[] {
    state.cancelled = true;
    state.generation += 1;
    if (state.timer !== null) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    if (state.graphRetryTimer !== null) {
      clearTimeout(state.graphRetryTimer);
      state.graphRetryTimer = null;
    }
    state.pending = null;
    state.latestDb = null;
    state.activeAbort?.abort(new Error(reason));
    state.graphAbort?.abort(new Error(reason));
    this.notifyIdle(state);
    this.notifyGraphIdle(state);
    return [state.running, state.graphRunning].filter((p): p is Promise<void> => p !== null);
  }

  async cancelAndDrainProject(projectDir: string): Promise<void> {
    const trimmedDir = projectDir?.trim();
    if (!trimmedDir) return;
    const projectKey = normalizeProjectKey(trimmedDir);
    const state = this.projects.get(projectKey);
    if (!state) return;
    await Promise.allSettled(this.cancelState(state, 'derived-index-bus/project-cancelled'));
    if (this.projects.get(projectKey) === state) this.projects.delete(projectKey);
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const inflight = [...this.projects.values()].flatMap((s) =>
      this.cancelState(s, 'derived-index-bus/disposed'),
    );
    await Promise.allSettled(inflight);
    this.projects.clear();
  }

  private armBatchTimer(state: ProjectQueueState, forceRearm = false): void {
    if (this.disposed || state.cancelled || state.running !== null || !state.pending) return;
    const isDraft = state.pending.priority === 'draft';
    if (state.timer !== null) {
      if (!isDraft && !forceRearm) return;
      clearTimeout(state.timer);
      state.timer = null;
    }
    const delayMs = isDraft
      ? Math.min(
          this.draftBatchWindowMs,
          Math.max(0, this.draftMaxWaitMs - (this.now() - state.pending.firstEnqueuedAtMs)),
        )
      : this.batchWindowMs;
    state.timer = setTimeout(() => {
      state.timer = null;
      void this.drainProjectQueue(state);
    }, delayMs);
    state.timer.unref?.();
  }

  private notifyIdle(state: ProjectQueueState): void {
    if (!this.disposed && !state.cancelled && (state.timer || state.running || state.pending))
      return;
    for (const resolve of state.idleWaiters.splice(0)) resolve();
  }

  private notifyGraphIdle(state: ProjectQueueState): void {
    if (!this.disposed && !state.cancelled && (state.graphRunning || state.graphRetryTimer)) return;
    for (const resolve of state.graphIdleWaiters.splice(0)) resolve();
  }

  private async drainProjectQueue(state: ProjectQueueState): Promise<void> {
    if (this.disposed || state.cancelled || state.running !== null || !state.pending) {
      this.notifyIdle(state);
      return;
    }
    const batch = state.pending;
    state.pending = null;
    const runGen = state.generation;
    const controller = new AbortController();
    state.activeAbort = controller;
    const runPromise = this.executeBatch(state, batch, controller.signal, runGen)
      .catch(() => {
        /* Fail-closed: preserve previous committed snapshot intact. */
      })
      .finally(() => {
        if (state.activeAbort === controller) state.activeAbort = null;
        state.running = null;
        if (!this.disposed && !state.cancelled && state.pending) this.armBatchTimer(state);
        else {
          this.notifyIdle(state);
          this.notifyGraphIdle(state);
        }
      });
    state.running = runPromise;
    await runPromise;
  }

  private async executeBatch(
    state: ProjectQueueState,
    batch: PendingBatch,
    signal: AbortSignal,
    runGen: number,
  ): Promise<void> {
    signal.throwIfAborted();
    if (this.disposed || state.cancelled || state.generation !== runGen) return;

    const db = this.openDb(batch.projectDir);
    if (!db.open) return;

    const effectiveProjectId = resolveAuthoritativeProjectId(
      batch.projectDir,
      batch.projectId || undefined,
    );
    try {
      migrateLegacyProjectIdInProjectDb(db, batch.projectDir, effectiveProjectId);
    } catch {
      /* noop */
    }
    let chapterTrackMap: Map<string, ChapterTrackMetadata> = new Map();
    try {
      chapterTrackMap = buildProjectChapterTrackMap(batch.projectDir);
    } catch {
      /* noop */
    }

    const discoveredFiles = discoverProjectSourceFiles(batch.projectDir, batch.scopes);
    const candidateFiles = new Set<string>([...discoveredFiles, ...batch.fileRelPaths]);
    for (const chapterId of batch.chapterIds) {
      const cleanId = chapterId.replace(/\.md$/i, '').trim();
      if (cleanId) candidateFiles.add(`chapters/${cleanId}.md`);
    }

    const metaRow = db
      .prepare('SELECT active_generation, graph_generation FROM project_meta WHERE singleton = 1')
      .get() as { active_generation: number; graph_generation: number } | undefined;
    const prevGenerationId = metaRow?.active_generation ?? 0;
    const currentGraphGeneration = metaRow?.graph_generation ?? 0;
    const nextGenerationId = prevGenerationId + 1;

    const prevFilesRows = db
      .prepare(
        'SELECT file_rel_path, content_hash, size_bytes, mtime_ms, rating_scope FROM derived_index_files WHERE generation_id = ?',
      )
      .all(prevGenerationId) as PrevFileRow[];
    const prevFilesByPath = new Map(prevFilesRows.map((r) => [r.file_rel_path, r]));
    const prevPathsByHash = new Map<string, Set<string>>();
    for (const row of prevFilesRows) {
      const key = `${row.rating_scope}\0${row.content_hash}`;
      const set = prevPathsByHash.get(key) ?? new Set<string>();
      set.add(row.file_rel_path);
      prevPathsByHash.set(key, set);
    }

    // Resolve effectiveModelSig BEFORE L1 reuse query so default batches read & write the same model_sig.
    let effectiveModelSig = batch.modelSig;
    if (this.embedTexts && effectiveModelSig === this.defaultModelSig) {
      signal.throwIfAborted();
      const prod = await resolveProductionThreeWayEmbedder(effectiveProjectId).catch(() => null);
      if (prod) effectiveModelSig = prod.modelSig;
      signal.throwIfAborted();
      if (this.disposed || state.cancelled || state.generation !== runGen || !db.open) return;
    }

    const reusableVectorsByRailAndHash = await loadReusableDerivedChunkVectors({
      db,
      projectId: effectiveProjectId,
      projectDir: batch.projectDir,
      targetModelSig: effectiveModelSig,
      signal,
      ...(this.embedTexts
        ? {
            embedTexts: (texts, s) =>
              this.embedTexts!({
                projectDir: batch.projectDir,
                modelSig: effectiveModelSig,
                ratingScope: 'general',
                texts,
                signal: s ?? signal,
              }),
          }
        : {}),
    });
    signal.throwIfAborted();
    if (this.disposed || state.cancelled || state.generation !== runGen || !db.open) return;

    const allFilesToKeep = new Set<string>(candidateFiles);
    if (!batch.scopes.has('all') && !batch.scopes.has('project')) {
      for (const prev of prevFilesRows) allFilesToKeep.add(prev.file_rel_path);
    }

    const stagedFiles: StagedDerivedFile[] = [];
    const deferredTornFiles: string[] = [];
    const retryableTornFiles: Array<{
      relPath: string;
      ratingScope: EmbeddingRatingScope;
      attempt: number;
    }> = [];
    const abandonedTornFiles: string[] = [];
    const chunksNeedingEmbed: StagedDerivedChunk[] = [];
    let reusedChunkVectors = 0;
    let renamedFileReuses = 0;
    let dirtyUnits = 0;

    for (const relPath of [...allFilesToKeep].sort()) {
      signal.throwIfAborted();
      const absPath = path.join(batch.projectDir, ...relPath.split('/'));
      const prevFile = prevFilesByPath.get(relPath);
      const fallbackScope: EmbeddingRatingScope =
        batch.fileRatingScopes.get(relPath) ??
        prevFile?.rating_scope ??
        batch.broadRatingScope ??
        'general';

      const readRes = await readFileTearProof(absPath, this.io, {
        maxRetries: this.maxTearRetries,
        retryDelayMs: this.tearRetryDelayMs,
        signal,
      });

      if (readRes.status === 'missing') {
        state.tornRetryCounts.delete(relPath);
        if (prevFile) dirtyUnits += 1;
        continue;
      }

      if (readRes.status === 'torn') {
        const nextAttempt = (state.tornRetryCounts.get(relPath) ?? 0) + 1;
        state.tornRetryCounts.set(relPath, nextAttempt);
        if (nextAttempt <= this.maxTornBatchRetries) {
          deferredTornFiles.push(relPath);
          retryableTornFiles.push({
            relPath,
            ratingScope: prevFile?.rating_scope ?? fallbackScope,
            attempt: nextAttempt,
          });
        } else {
          abandonedTornFiles.push(relPath);
          this.onTornFileAbandoned?.({
            projectDir: batch.projectDir,
            fileRelPath: relPath,
            retries: this.maxTornBatchRetries,
          });
          try {
            getLogger().warn(
              {
                projectDir: batch.projectDir,
                fileRelPath: relPath,
                maxTornBatchRetries: this.maxTornBatchRetries,
              },
              'derived-index-bus: persistently torn file exceeded max retries; retaining prior snapshot',
            );
          } catch {
            /* noop */
          }
        }
        if (prevFile) {
          stagedFiles.push(
            buildTornFallbackStagedFile(db, prevGenerationId, nextGenerationId, relPath, prevFile),
          );
        }
        continue;
      }

      if (hasDocumentAuthorOnlyFrontmatter(readRes.content)) {
        state.tornRetryCounts.delete(relPath);
        if (prevFile) dirtyUnits += 1;
        continue;
      }

      const explicitPerFile = batch.fileRatingScopes.get(relPath);
      const inferredScope = inferSourceFileRatingScope(relPath, readRes.content, chapterTrackMap);
      let fileRatingScope: EmbeddingRatingScope;
      if (explicitPerFile !== undefined) {
        fileRatingScope = inferredScope === 'adult_only' ? 'adult_only' : explicitPerFile;
      } else if (inferredScope === 'adult_only' || batch.broadRatingScope === 'adult_only') {
        fileRatingScope = 'adult_only';
      } else if (prevFile?.rating_scope === 'adult_only') {
        // Never allow broadRatingScope='general' or omitted scope to wash an existing adult_only file.
        fileRatingScope = inferredScope === 'general' ? 'general' : 'adult_only';
      } else {
        fileRatingScope =
          inferredScope ?? batch.broadRatingScope ?? prevFile?.rating_scope ?? 'general';
      }

      state.tornRetryCounts.delete(relPath);
      const indexableContent = sanitizeIndexableTextForScope(readRes.content, fileRatingScope);
      const contentHash = sha256Hex(indexableContent.replace(/\r\n?/g, '\n'));
      const changed =
        !prevFile ||
        prevFile.content_hash !== contentHash ||
        prevFile.rating_scope !== fileRatingScope;
      if (!prevFile) {
        const priorPaths = prevPathsByHash.get(`${fileRatingScope}\0${contentHash}`);
        if (
          priorPaths &&
          [...priorPaths].some(
            (p) =>
              !candidateFiles.has(p) || !existsSync(path.join(batch.projectDir, ...p.split('/'))),
          )
        ) {
          renamedFileReuses += 1;
        }
      }
      if (changed) dirtyUnits += 1;

      const chapterId = deriveChapterIdFromRelPath(relPath);
      const stagedChunks: StagedDerivedChunk[] = [];
      for (const piece of this.splitChunks(indexableContent)) {
        const normalizedChunkHash = hashEmbeddingText(piece.text);
        const reusable = reusableVectorsByRailAndHash.get(
          `${fileRatingScope}\0${normalizedChunkHash}`,
        );
        const chunk: StagedDerivedChunk = {
          chunkKey: `g${nextGenerationId}:${relPath}#c${piece.chunkIndex}`,
          fileRelPath: relPath,
          chapterId,
          chunkIndex: piece.chunkIndex,
          charStart: piece.charStart,
          charEnd: piece.charEnd,
          normalizedChunkHash,
          ratingScope: fileRatingScope,
          text: piece.text,
          embeddingBlob: reusable ? reusable.blob : null,
          embeddingDim: reusable ? reusable.dim : 0,
        };
        if (reusable) {
          reusedChunkVectors += 1;
        } else if (this.embedTexts) {
          chunksNeedingEmbed.push(chunk);
        }
        stagedChunks.push(chunk);
      }

      stagedFiles.push({
        fileRelPath: relPath,
        chapterId,
        contentHash,
        sizeBytes: readRes.stat.size,
        mtimeMs: readRes.stat.mtimeMs,
        ratingScope: fileRatingScope,
        chunks: stagedChunks,
      });
    }

    const shouldComputeVectors = batch.targets.has('sqlite-vec');
    // Bucket embedding misses strictly by each chunk's physical ratingScope so rails never mix in SharedEmbeddingCache.
    let computedChunkVectors = 0;
    if (shouldComputeVectors && chunksNeedingEmbed.length > 0 && this.embedTexts) {
      signal.throwIfAborted();
      const embedFn = this.embedTexts;
      const buckets = new Map<EmbeddingRatingScope, StagedDerivedChunk[]>();
      for (const chunk of chunksNeedingEmbed) {
        const list = buckets.get(chunk.ratingScope) ?? [];
        list.push(chunk);
        buckets.set(chunk.ratingScope, list);
      }
      for (const [bucketScope, bucketChunks] of buckets) {
        signal.throwIfAborted();
        try {
          const embedRes = await this.embeddingCache.embedBatch({
            projectDir: batch.projectDir,
            db,
            modelSig: effectiveModelSig,
            ratingScope: bucketScope,
            texts: bucketChunks.map((c) => c.text),
            computeBatch: (missingTexts, s) =>
              embedFn({
                projectDir: batch.projectDir,
                modelSig: effectiveModelSig,
                ratingScope: bucketScope,
                texts: missingTexts,
                signal: s ?? signal,
              }),
            signal,
          });
          computedChunkVectors += embedRes.computed;
          reusedChunkVectors +=
            embedRes.memoryHits + embedRes.sqliteHits + embedRes.singleFlightHits;
          for (let i = 0; i < bucketChunks.length; i++) {
            const vec = embedRes.vectors[i];
            if (!vec || vec.length === 0) continue;
            bucketChunks[i]!.embeddingBlob = encodeFloat32Blob(vec);
            bucketChunks[i]!.embeddingDim = vec.length;
          }
        } catch (err) {
          if (signal.aborted) throw err;
          // Graceful degradation when embedding service is unavailable or fails transiently: keep lexical+graph chunks.
        }
      }
    }

    signal.throwIfAborted();
    if (this.disposed || state.cancelled || state.generation !== runGen || !db.open) return;

    const now = Date.now();
    const totalUnits = stagedFiles.length;
    const totalChunks = stagedFiles.reduce((acc, f) => acc + f.chunks.length, 0);

    commitDerivedGenerationTx(db, {
      projectId: effectiveProjectId,
      revision: batch.revision,
      modelSig: effectiveModelSig,
      prevGenerationId,
      nextGenerationId,
      currentGraphGeneration,
      dirtyUnits,
      stagedFiles,
      now,
    });
    if (shouldComputeVectors && this.embedTexts && isDbOpen()) {
      const embedCb = this.embedTexts;
      const adultEpisodeIds = new Set<string>();
      for (const [k, m] of chapterTrackMap)
        if (m.ratingScope === 'adult_only' || m.explicitAdult) adultEpisodeIds.add(k);
      try {
        const { collectAdultProjectEpisodeIds } = await import('./worldStateRepository');
        for (const id of collectAdultProjectEpisodeIds(batch.projectDir)) adultEpisodeIds.add(id);
      } catch {
        /* fallback */
      }
      await syncEpistemicBeliefVectors({
        db,
        projectId: effectiveProjectId,
        projectDir: batch.projectDir,
        modelSig: effectiveModelSig,
        equivalentModelSigs: resolveEquivalentSpaceKeys(db, effectiveModelSig),
        worldDb: getDb(),
        adultEpisodeIds,
        signal,
        embedTexts: ({ ratingScope, texts, signal: s }) =>
          embedCb({
            projectDir: batch.projectDir,
            modelSig: effectiveModelSig,
            ratingScope,
            texts,
            signal: s ?? signal,
          }),
      }).catch(() => undefined);
    }

    state.executedBatches += 1;
    state.dirtyUnitsSinceGraph += dirtyUnits;
    state.latestGenerationId = nextGenerationId;
    state.latestProjectId = effectiveProjectId;
    state.latestTotalUnits = totalUnits;
    state.latestDb = db;

    const shouldTriggerAsyncGraph =
      batch.targets.has('graph') &&
      computeDirtyRatio(state.dirtyUnitsSinceGraph, totalUnits) >= this.graphRebuildDirtyRatio;
    const snapshotRatingScope: EmbeddingRatingScope = stagedFiles.some(
      (f) => f.ratingScope === 'adult_only',
    )
      ? 'adult_only'
      : (batch.broadRatingScope ?? 'general');

    const snapshot: DerivedIndexSnapshot = Object.freeze({
      projectDir: batch.projectDir,
      projectId: effectiveProjectId,
      generationId: nextGenerationId,
      graphGeneration: currentGraphGeneration,
      sourceRevision: batch.revision,
      ratingScope: snapshotRatingScope,
      modelSig: effectiveModelSig,
      indexedFileCount: totalUnits,
      indexedChunkCount: totalChunks,
      reusedChunkVectors,
      renamedFileReuses,
      computedChunkVectors,
      deferredTornFiles: Object.freeze([...deferredTornFiles]),
      abandonedTornFiles: Object.freeze([...abandonedTornFiles]),
      dirtyUnitsSinceGraph: state.dirtyUnitsSinceGraph,
      totalUnits,
      graphRebuildPending: shouldTriggerAsyncGraph || state.graphRunning !== null,
      updatedAtMs: now,
    });
    state.snapshot = snapshot;
    this.onSnapshotUpdated?.(snapshot);
    this.onTargetsCoalesced?.({
      projectDir: batch.projectDir,
      projectId: effectiveProjectId,
      generationId: nextGenerationId,
      targets: [...batch.targets],
      coalescedEventCount: batch.coalescedEventCount,
      fileRelPaths: stagedFiles.map((f) => f.fileRelPath),
    });

    if (
      shouldTriggerAsyncGraph &&
      !this.disposed &&
      !state.cancelled &&
      state.generation === runGen
    )
      this.scheduleAsyncGraphRebuild(state, db, nextGenerationId, effectiveProjectId, totalUnits);

    if (
      retryableTornFiles.length &&
      !this.disposed &&
      !state.cancelled &&
      state.generation === runGen
    ) {
      const baseRevision = stripTornRetrySuffix(batch.revision);
      const maxAttempt = Math.max(...retryableTornFiles.map((f) => f.attempt));
      const retryScopes: Record<string, EmbeddingRatingScope> = {};
      for (const item of retryableTornFiles) retryScopes[item.relPath] = item.ratingScope;
      this.enqueueEvent(
        {
          projectDir: batch.projectDir,
          projectId: effectiveProjectId,
          scope: 'chapters',
          fileRelPaths: retryableTornFiles.map((f) => f.relPath),
          fileRatingScopes: retryScopes,
          revision: `${baseRevision}:torn-retry-${maxAttempt}`,
          modelSig: effectiveModelSig,
        },
        true,
      );
    }
  }

  private scheduleAsyncGraphRebuild(
    state: ProjectQueueState,
    db: Database.Database,
    generationId: number,
    projectId: string,
    totalUnits: number,
  ): void {
    if (this.disposed || state.cancelled || state.graphRunning !== null || state.graphDegraded)
      return;
    if (state.graphRetryTimer !== null) {
      clearTimeout(state.graphRetryTimer);
      state.graphRetryTimer = null;
    }
    const runGen = state.generation;
    const dirtySnapshot = state.dirtyUnitsSinceGraph;
    const controller = new AbortController();
    state.graphAbort = controller;
    let rebuildError: unknown;
    let rebuildFailed = false;
    const isAlive = () =>
      !controller.signal.aborted &&
      !this.disposed &&
      !state.cancelled &&
      state.generation === runGen;

    state.graphRunning = Promise.resolve()
      .then(async () => {
        controller.signal.throwIfAborted();
        if (!isAlive() || !db.open) return;
        const meta = db
          .prepare('SELECT graph_generation FROM project_meta WHERE singleton = 1')
          .get() as { graph_generation: number } | undefined;
        const nextGraphGeneration = (meta?.graph_generation ?? 0) + 1;
        const ctx: DerivedGraphBuildContext = {
          projectDir: state.projectDir,
          projectId,
          db,
          generationId,
          nextGraphGeneration,
          dirtyUnits: dirtySnapshot,
          totalUnits,
          signal: controller.signal,
        };
        if (this.rebuildGraph) {
          await this.rebuildGraph(ctx);
          if (isAlive() && db.open) {
            db.prepare(
              'UPDATE project_meta SET graph_generation = ?, updated_at_ms = ? WHERE singleton = 1',
            ).run(nextGraphGeneration, Date.now());
            db.prepare(
              'UPDATE derived_index_generations SET graph_generation = ? WHERE generation_id = ?',
            ).run(nextGraphGeneration, generationId);
          }
        } else {
          defaultMaterializeGraph(ctx);
        }
        if (isAlive()) {
          state.graphConsecutiveFailures = 0;
          state.graphDegraded = false;
        }
        if (isAlive() && state.snapshot) {
          state.dirtyUnitsSinceGraph = Math.max(0, state.dirtyUnitsSinceGraph - dirtySnapshot);
          const needsFollowUp =
            computeDirtyRatio(state.dirtyUnitsSinceGraph, state.latestTotalUnits) >=
            this.graphRebuildDirtyRatio;
          const nextSnapshot: DerivedIndexSnapshot = Object.freeze({
            ...state.snapshot,
            graphGeneration: nextGraphGeneration,
            dirtyUnitsSinceGraph: state.dirtyUnitsSinceGraph,
            graphRebuildPending: needsFollowUp,
            updatedAtMs: Date.now(),
          });
          state.snapshot = nextSnapshot;
          this.onSnapshotUpdated?.(nextSnapshot);
        }
      })
      .catch((err) => {
        if (isAlive()) {
          rebuildFailed = true;
          rebuildError = err;
        }
      })
      .finally(() => {
        if (state.graphAbort === controller) state.graphAbort = null;
        state.graphRunning = null;
        if (!isAlive() || !state.latestDb?.open) {
          this.notifyGraphIdle(state);
          return;
        }
        if (rebuildFailed) {
          state.graphConsecutiveFailures += 1;
          const errMsg =
            rebuildError instanceof Error ? rebuildError.message : String(rebuildError);
          if (state.graphConsecutiveFailures >= this.maxGraphRebuildFailures) {
            state.graphDegraded = true;
            if (state.snapshot?.graphRebuildPending) {
              state.snapshot = Object.freeze({
                ...state.snapshot,
                graphRebuildPending: false,
                updatedAtMs: Date.now(),
              });
              this.onSnapshotUpdated?.(state.snapshot);
            }
            try {
              getLogger().warn(
                {
                  projectDir: state.projectDir,
                  failures: state.graphConsecutiveFailures,
                  err: errMsg,
                },
                'derived-index-bus: async graph rebuild entered degraded state after repeated failures',
              );
            } catch {
              /* noop */
            }
            emitRuntimeIncident({
              projectPath: state.projectDir,
              subsystem: 'vector-index',
              category: 'degraded',
              tier: 'C',
              dedupeKey: 'vector-index:graph-degraded',
              title: '图谱与向量索引已降级',
              summary: `后台索引连续失败 ${state.graphConsecutiveFailures} 次已进入降级状态：${errMsg}`,
              errorMessage: errMsg,
            });
            this.notifyGraphIdle(state);
            return;
          }
          const delayMs =
            this.graphRetryBaseDelayMs *
            this.graphRetryMultiplier ** (state.graphConsecutiveFailures - 1);
          try {
            getLogger().warn(
              {
                projectDir: state.projectDir,
                attempt: state.graphConsecutiveFailures,
                delayMs,
                err: errMsg,
              },
              'derived-index-bus: async graph rebuild failed; scheduling backoff retry',
            );
          } catch {
            /* noop */
          }
          state.graphRetryTimer = setTimeout(() => {
            state.graphRetryTimer = null;
            if (isAlive() && !state.graphDegraded && state.latestDb?.open) {
              this.scheduleAsyncGraphRebuild(
                state,
                state.latestDb,
                state.latestGenerationId,
                state.latestProjectId,
                state.latestTotalUnits,
              );
            } else this.notifyGraphIdle(state);
          }, delayMs);
          state.graphRetryTimer.unref?.();
          return;
        }
        if (
          computeDirtyRatio(state.dirtyUnitsSinceGraph, state.latestTotalUnits) >=
          this.graphRebuildDirtyRatio
        ) {
          this.scheduleAsyncGraphRebuild(
            state,
            state.latestDb,
            state.latestGenerationId,
            state.latestProjectId,
            state.latestTotalUnits,
          );
          return;
        }
        this.notifyGraphIdle(state);
      });
  }
}
let singletonBus: DerivedIndexBus | undefined;
let busCloserRegistered = false;
export function getDerivedIndexBus(): DerivedIndexBus {
  if (!busCloserRegistered) {
    busCloserRegistered = true;
    registerManagedDbCloser(() => {
      if (singletonBus && !singletonBus.isDisposed()) void singletonBus.dispose();
    });
  }
  if (!singletonBus || singletonBus.isDisposed())
    singletonBus = new DerivedIndexBus({
      embedTexts: async ({ projectDir, texts, signal }) => {
        const embedder = await resolveProductionThreeWayEmbedder(
          resolveAuthoritativeProjectId(projectDir),
        );
        if (!embedder) throw new Error('derived-index-bus/embedding-unavailable');
        return embedder.embedDocuments(texts, signal);
      },
    });
  return singletonBus;
}
export const cancelAndDrainProject = async (projectDir: string): Promise<void> => {
  if (singletonBus && !singletonBus.isDisposed())
    await singletonBus.cancelAndDrainProject(projectDir);
};
export const disposeDerivedIndexBus = async (): Promise<void> => {
  const bus = singletonBus;
  singletonBus = undefined;
  if (bus) await bus.dispose();
};
