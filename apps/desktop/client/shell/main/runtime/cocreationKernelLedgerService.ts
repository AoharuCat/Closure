import { existsSync } from 'node:fs';
import type Database from 'better-sqlite3';
import {
  doesEffectiveRatingTrackAllowAdult,
  type AuditChapterPovIpcInput,
  type AuditChapterPovIpcResult,
  type BuildVolumeRetrospectiveIpcInput,
  type EffectiveRatingTrack,
  type ForeshadowFooterReminderDto,
  type ForeshadowFooterReminderIpcInput,
  type ForeshadowGanttIpcInput,
  type ForeshadowGanttProjectionDto,
  type NextVolumeOpeningContextDto,
  type NextVolumeOpeningContextIpcInput,
  type RatingScope,
  type StyleDiffRecordInput,
  type StyleDiffRecordResult,
  type StyleProfileGetInput,
  type StyleProfileGetResult,
  type StyleSampleReviewInput,
  type StyleSampleReviewResult,
  type StyleSamplesListInput,
  type StyleSamplesListResult,
  type UpsertForeshadowIpcInput,
  type UpsertForeshadowIpcResult,
  type VolumeRetrospectiveRecordDto,
  type ZeroLlmRecallPreviewIpcInput,
  type ZeroLlmRecallPreviewIpcResult,
} from '@closure/shared-contracts';
import {
  assembleFourTierContext,
  createStyleRevisionPair,
  extractStylePreferenceProfile,
  formatStyleFewShotPairs,
  parseStyleRevisionPairs,
  redactSensitiveText,
  reviewStyleRevisionPair,
  selectStyleFewShotPairs,
  upsertStyleRevisionPair,
  type StyleRevisionPair,
  type TacticalRetrievalItem,
} from '@closure/desktop-agent';
import {
  isProjectSqliteDatabaseOpen,
  migrateLegacyProjectIdInProjectDb,
  openProjectSqliteDatabase,
  PROJECT_SQLITE_SCHEMA_VERSION,
  resolveAuthoritativeProjectId,
  resolveProjectIdReadCandidates,
  resolveProjectSqlitePath,
} from '@closure/storage-engine/db/projectDatabase';
import { appendLedgerEvent } from '@closure/storage-engine/db/projectLedgerEvents';
import {
  auditPovOmniscientLeaks,
  formatPovKnowledgeBoundaryContext,
  projectCharacterKnowledgeAtHorizon,
} from '@closure/storage-engine/db/projectLedgerPovAudit';
import {
  projectFooterForeshadowReminder,
  projectForeshadowGanttRows,
  upsertForeshadowItem as upsertForeshadowItemDb,
  type ForeshadowLockableField,
} from '@closure/storage-engine/foreshadow/foreshadowLedgerService';
import {
  buildVolumeRetrospective as buildVolumeRetrospectiveDb,
  loadNextVolumeOpeningContext,
  type VolumeRetrospectivePayload,
} from '../foreshadow/volumeRetrospectiveEngine';
import { executeThreeWayRetrieval } from '@closure/storage-engine/graphRag/threeWayRetrieval';
import { resolveProductionThreeWayEmbedder } from '../graphRag/threeWayProductionBridge';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { stripRestrictedTextBlocks } from '@closure/shell-core/core/restrictedBlockSanitizer';
import { assertNoSecretLeakInDto } from '@closure/shell-core/security/strictSecretVault';
import type { ResolvedSecurityScope } from '@closure/shell-core/security/securityAndScopeMiddleware';

const LEGACY_STYLE_LEDGER_ID = 'style_learning_pairs';
const STYLE_LEDGER_KIND = 'style_learning_pairs';

function styleLedgerIdForScope(ratingScope: RatingScope): string {
  return ratingScope === 'adult_only'
    ? 'style_learning_pairs:adult_only'
    : 'style_learning_pairs:general';
}

function allowedRatingScopesForTrack(scope: ResolvedSecurityScope): readonly RatingScope[] {
  return doesEffectiveRatingTrackAllowAdult(scope.ratingTrack.track)
    ? (['general', 'adult_only'] as const)
    : (['general'] as const);
}

export function resolveCocreationProjectId(projectPath: string, explicitId?: string): string {
  return resolveAuthoritativeProjectId(projectPath, explicitId);
}

/** Resolve which stored `project_id` actually owns rows in a readonly `project.sqlite` (registry ID first, legacy basename fallback). */
function resolveStoredProjectIdInTable(
  db: Database.Database,
  table: string,
  projectPath: string,
  explicitId?: string,
): string {
  const candidates = resolveProjectIdReadCandidates(projectPath, explicitId);
  if (candidates.length <= 1) return candidates[0]!;
  for (const cid of candidates) {
    try {
      const hit = db.prepare(`SELECT 1 FROM "${table}" WHERE project_id = ? LIMIT 1`).get(cid);
      if (hit) return cid;
    } catch {
      // Ignore missing table on legacy v1 DB.
    }
  }
  return candidates[0]!;
}

function isLegacySchemaMissingTableError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /no such table/i.test(msg);
}

function readProjectDbSchemaVersion(db: Database.Database): number {
  try {
    const row = db
      .prepare('SELECT schema_version FROM project_meta WHERE singleton = 1 LIMIT 1')
      .get() as { schema_version?: number } | undefined;
    return typeof row?.schema_version === 'number' && Number.isFinite(row.schema_version)
      ? row.schema_version
      : 0;
  } catch {
    return 0;
  }
}

/**
 * Pure-read helper for `<projectDir>/.closure/project.sqlite`:
 * - Reuses an already-open cached RW handle if present;
 * - Otherwise opens a temporary readonly handle if the file exists and closes it in `finally`;
 * - Returns `null` without creating the DB if absent, or if legacy v1 DB lacks Schema v2 tables
 *   (`requireSchemaV2` defaults to `true`, catching `no such table` gracefully instead of crashing).
 */
export function withExistingProjectDbReadonly<T>(
  projectPath: string,
  fn: (db: Database.Database) => T,
  options: { readonly requireSchemaV2?: boolean } = {},
): T | null {
  const requireV2 = options.requireSchemaV2 !== false;
  const runSafely = (db: Database.Database): T | null => {
    if (requireV2 && readProjectDbSchemaVersion(db) < PROJECT_SQLITE_SCHEMA_VERSION) {
      return null;
    }
    try {
      return fn(db);
    } catch (err) {
      if (isLegacySchemaMissingTableError(err)) {
        return null;
      }
      throw err;
    }
  };

  if (isProjectSqliteDatabaseOpen(projectPath)) {
    return runSafely(openProjectSqliteDatabase(projectPath));
  }
  const dbPath = resolveProjectSqlitePath(projectPath);
  if (!existsSync(dbPath)) {
    return null;
  }
  const roDb = openProjectSqliteDatabase(projectPath, { readonly: true });
  try {
    return runSafely(roDb);
  } finally {
    try {
      roDb.close();
    } catch {
      // Ignore secondary close failure on readonly handle.
    }
  }
}

function readStylePairsByScopeFromDb(
  db: Database.Database,
  ratingScope: RatingScope,
): StyleRevisionPair[] {
  const ids =
    ratingScope === 'general'
      ? [styleLedgerIdForScope('general'), LEGACY_STYLE_LEDGER_ID]
      : [styleLedgerIdForScope('adult_only')];
  const merged = new Map<string, StyleRevisionPair>();
  for (const ledgerId of ids) {
    const row = db
      .prepare(
        'SELECT payload_json, rating_scope FROM project_ledger_entries WHERE ledger_id = ? LIMIT 1',
      )
      .get(ledgerId) as { payload_json?: string; rating_scope?: string } | undefined;
    if (!row?.payload_json) continue;
    // Double-check stored row scope so mislabeled adult rows never leak into general reads.
    if (ratingScope === 'general' && row.rating_scope === 'adult_only') continue;
    for (const pair of parseStyleRevisionPairs(row.payload_json)) {
      if (!merged.has(pair.id)) {
        merged.set(pair.id, pair);
      }
    }
  }
  return [...merged.values()].sort((a, b) => b.capturedAt - a.capturedAt);
}

function readAllowedStylePairsFromDb(
  db: Database.Database,
  allowedScopes: readonly RatingScope[],
): StyleRevisionPair[] {
  const merged = new Map<string, StyleRevisionPair>();
  for (const scope of allowedScopes) {
    for (const pair of readStylePairsByScopeFromDb(db, scope)) {
      if (!merged.has(pair.id)) {
        merged.set(pair.id, pair);
      }
    }
  }
  return [...merged.values()].sort((a, b) => b.capturedAt - a.capturedAt);
}

function writeStylePairsToDb(
  db: Database.Database,
  projectId: string,
  ratingScope: RatingScope,
  pairs: readonly StyleRevisionPair[],
): void {
  const now = Date.now();
  const ledgerId = styleLedgerIdForScope(ratingScope);
  const runWrite = db.transaction(() => {
    db.prepare(
      `INSERT INTO project_ledger_entries (
         ledger_id, project_id, kind, chapter_id, rating_scope, payload_json, updated_at_ms
       ) VALUES (?, ?, ?, NULL, ?, ?, ?)
       ON CONFLICT(ledger_id) DO UPDATE SET
         project_id = excluded.project_id,
         rating_scope = excluded.rating_scope,
         payload_json = excluded.payload_json,
         updated_at_ms = excluded.updated_at_ms`,
    ).run(ledgerId, projectId, STYLE_LEDGER_KIND, ratingScope, JSON.stringify(pairs), now);
    if (ratingScope === 'general') {
      db.prepare(
        `DELETE FROM project_ledger_entries
         WHERE ledger_id = ? AND (rating_scope IS NULL OR rating_scope != 'adult_only')`,
      ).run(LEGACY_STYLE_LEDGER_ID);
    }
  });
  runWrite();
}

// ── #1 Style Learning (craft.*) ──────────────────────────────────────────────

export function listStyleSamplesOp(
  input: StyleSamplesListInput,
  scope: ResolvedSecurityScope,
): StyleSamplesListResult {
  const allowed = allowedRatingScopesForTrack(scope);
  const all =
    withExistingProjectDbReadonly(
      input.projectPath,
      (db) => readAllowedStylePairsFromDb(db, allowed),
      {
        requireSchemaV2: false,
      },
    ) ?? [];
  const filtered = input.status ? all.filter((p) => p.status === input.status) : all;
  return { pairs: filtered, total: filtered.length };
}

export async function recordStyleDiffOp(
  input: StyleDiffRecordInput,
  scope: ResolvedSecurityScope,
): Promise<StyleDiffRecordResult> {
  const allowAdult = doesEffectiveRatingTrackAllowAdult(scope.ratingTrack.track);
  if (input.ratingScope === 'adult_only' && !allowAdult) {
    throw new Error(
      `cocreation-kernel: rating-track-blocked (cannot record adult_only style sample on track "${scope.ratingTrack.track}")`,
    );
  }
  const targetScope: RatingScope =
    allowAdult &&
    (input.ratingScope === 'adult_only' || scope.ratingTrack.ratingScope === 'adult_only')
      ? 'adult_only'
      : 'general';

  return withProjectLock(input.projectPath, () => {
    const pair = createStyleRevisionPair({
      sourceChapterId: input.sourceChapterId,
      chapterTitle: input.chapterTitle,
      beforeText: input.beforeText,
      afterText: input.afterText,
      authorNote: input.authorNote,
      status: input.status,
    });
    const db = openProjectSqliteDatabase(input.projectPath);
    const existing = readStylePairsByScopeFromDb(db, targetScope);
    if (!pair) {
      const total = readAllowedStylePairsFromDb(db, allowedRatingScopesForTrack(scope)).length;
      return { recorded: false, pair: null, total };
    }
    const next = upsertStyleRevisionPair(existing, pair);
    writeStylePairsToDb(db, resolveCocreationProjectId(input.projectPath), targetScope, next);
    const total = readAllowedStylePairsFromDb(db, allowedRatingScopesForTrack(scope)).length;
    return { recorded: true, pair, total };
  });
}

export async function reviewStyleSampleOp(
  input: StyleSampleReviewInput,
  scope: ResolvedSecurityScope,
): Promise<StyleSampleReviewResult> {
  const allowed = allowedRatingScopesForTrack(scope);
  return withProjectLock(input.projectPath, () => {
    const db = openProjectSqliteDatabase(input.projectPath);
    const action =
      input.action === 'approve'
        ? { type: 'approve' as const, id: input.id, authorNote: input.authorNote }
        : input.action === 'reject'
          ? { type: 'reject' as const, id: input.id }
          : input.action === 'delete'
            ? { type: 'delete' as const, id: input.id }
            : { type: 'note' as const, id: input.id, authorNote: input.authorNote ?? '' };

    const projectId = resolveCocreationProjectId(input.projectPath);
    for (const targetScope of allowed) {
      const existing = readStylePairsByScopeFromDb(db, targetScope);
      if (existing.some((p) => p.id === input.id)) {
        const next = reviewStyleRevisionPair(existing, action);
        writeStylePairsToDb(db, projectId, targetScope, next);
      }
    }
    const visible = readAllowedStylePairsFromDb(db, allowed);
    return { ok: true, pairs: visible };
  });
}

/**
 * Pure-read loader for approved `#1` author-revision style pairs scoped strictly by
 * main-process `EffectiveRatingTrack` (consumed by `closureChainIpc.ts` -> `writer-node.ts`).
 */
export function loadApprovedStyleRevisionPairsForTrack(
  projectPath: string,
  targetTrack: EffectiveRatingTrack,
): StyleRevisionPair[] {
  const allowed: readonly RatingScope[] = doesEffectiveRatingTrackAllowAdult(targetTrack)
    ? (['general', 'adult_only'] as const)
    : (['general'] as const);
  const all =
    withExistingProjectDbReadonly(projectPath, (db) => readAllowedStylePairsFromDb(db, allowed), {
      requireSchemaV2: false,
    }) ?? [];
  return all.filter((pair) => pair.status === 'approved');
}

export function getStyleProfileOp(
  input: StyleProfileGetInput,
  scope: ResolvedSecurityScope,
): StyleProfileGetResult {
  const allowed = allowedRatingScopesForTrack(scope);
  const pairs =
    withExistingProjectDbReadonly(
      input.projectPath,
      (db) => readAllowedStylePairsFromDb(db, allowed),
      {
        requireSchemaV2: false,
      },
    ) ?? [];
  const profile = extractStylePreferenceProfile(pairs);
  const selected = selectStyleFewShotPairs(pairs, {
    limit: input.limit,
    includePending: input.includePending,
  });
  const fewShotPrompt = formatStyleFewShotPairs(pairs, {
    limit: input.limit,
    includePending: input.includePending,
  });
  return {
    profile,
    fewShotPrompt,
    selectedPairIds: selected.map((p) => p.id),
  };
}

// ── #2 Zero-LLM Recall Preview (workbench.*) ─────────────────────────────────

export async function previewZeroLlmRecallOp(
  input: ZeroLlmRecallPreviewIpcInput,
  scope: ResolvedSecurityScope,
): Promise<ZeroLlmRecallPreviewIpcResult> {
  const effectiveTrack = scope.ratingTrack.track;
  const allowAdult = doesEffectiveRatingTrackAllowAdult(effectiveTrack);
  const ratingScope: RatingScope = allowAdult ? 'adult_only' : 'general';
  const chapterOrder = input.chapterOrder ?? [];
  const chapterTimeHorizon = input.chapterTimeHorizon ?? Math.max(0, chapterOrder.length - 1);

  const extraCandidates = (input.extraCandidates ?? []).map((item) => ({
    id: item.id,
    entityId: item.entityId ?? null,
    chunkKey: item.chunkKey ?? item.id,
    chapterId: item.chapterId ?? null,
    chapterOrder: item.chapterOrder ?? null,
    text: item.text,
    score: item.score,
    channels: item.channels?.length ? item.channels : (['fts5'] as const),
    ratingScope: item.ratingScope ?? ('general' as RatingScope),
  }));

  let retrievalHits: ZeroLlmRecallPreviewIpcResult['retrievalHits'] = [];
  let retrievalItems: TacticalRetrievalItem[] = [];
  let diagnostics: ZeroLlmRecallPreviewIpcResult['diagnostics'] = {
    ftsCount: 0,
    vecPrimaryCount: 0,
    vecResidualCount: 0,
    graphChunkCount: 0,
    graphFallbackTriggered: false,
    recentWindowExcludedChapters: [],
  };

  const runRetrievalOnDb = async (db: Database.Database) => {
    if (readProjectDbSchemaVersion(db) < PROJECT_SQLITE_SCHEMA_VERSION) return null;
    try {
      const effectiveProjectId = resolveStoredProjectIdInTable(
        db,
        'derived_index_chunks',
        input.projectPath,
        input.projectId,
      );
      const embedder = await resolveProductionThreeWayEmbedder(effectiveProjectId);
      return await executeThreeWayRetrieval({
        db,
        projectDir: input.projectPath,
        projectId: effectiveProjectId,
        query: input.query,
        chapterOrder,
        chapterTimeHorizon,
        targetTrack: effectiveTrack,
        ratingScope,
        recentWindowChapters: input.recentWindowChapters,
        topK: input.topK ?? 16,
        extraCandidates,
        ...(embedder ? { modelSig: embedder.modelSig, embedQuery: embedder.embedQueries } : {}),
      });
    } catch (err) {
      if (isLegacySchemaMissingTableError(err)) return null;
      throw err;
    }
  };

  let threeWayResult = null;
  if (isProjectSqliteDatabaseOpen(input.projectPath)) {
    threeWayResult = await runRetrievalOnDb(openProjectSqliteDatabase(input.projectPath));
  } else if (existsSync(resolveProjectSqlitePath(input.projectPath))) {
    const roDb = openProjectSqliteDatabase(input.projectPath, { readonly: true });
    try {
      threeWayResult = await runRetrievalOnDb(roDb);
    } finally {
      try {
        roDb.close();
      } catch {
        // Ignore close error on readonly handle.
      }
    }
  }

  const sanitizePreviewText = (raw: string): string => {
    const cleaned = stripRestrictedTextBlocks(raw, {
      stripAdultOnly: !allowAdult,
      stripAuthorOnly: true,
    });
    const safe = cleaned === raw.replace(/\n{3,}/g, '\n\n').trim() ? raw : cleaned;
    return redactSensitiveText(safe).text;
  };
  if (threeWayResult) {
    diagnostics = {
      ftsCount: threeWayResult.diagnostics.ftsCount,
      vecPrimaryCount: threeWayResult.diagnostics.vecPrimaryCount,
      vecResidualCount: threeWayResult.diagnostics.vecResidualCount,
      graphChunkCount: threeWayResult.diagnostics.graphChunkCount,
      graphFallbackTriggered: threeWayResult.diagnostics.graphFallbackTriggered,
      recentWindowExcludedChapters: threeWayResult.diagnostics.recentWindowExcludedChapters,
    };
    const sanitizedHits = threeWayResult.hits
      .map((hit) => ({ hit, text: sanitizePreviewText(hit.text) }))
      .filter((entry) => entry.text.trim().length > 0);
    retrievalHits = sanitizedHits.map(({ hit, text }) => ({
      id: hit.id,
      chunkKey: hit.chunkKey,
      chapterId: hit.chapterId,
      chapterOrder: hit.chapterOrder,
      ratingScope: hit.ratingScope,
      rrfScore: hit.rrfScore,
      channels: [...hit.channels],
      snippet: text.slice(0, 220),
    }));
    retrievalItems = sanitizedHits.map(({ hit, text }) => ({
      id: hit.id,
      chunkKey: hit.chunkKey,
      chapterId: hit.chapterId,
      chapterOrder: hit.chapterOrder,
      sourceLabel: hit.chapterId ? `chapter:${hit.chapterId}` : hit.fileRelPath,
      content: text,
      score: hit.rrfScore,
      ratingScope: hit.ratingScope,
    }));
  } else {
    const chapterOrderIndex = new Map<string, number>();
    chapterOrder.forEach((cid, idx) => {
      if (cid && !chapterOrderIndex.has(cid)) chapterOrderIndex.set(cid, idx);
    });
    const filteredExtras = extraCandidates
      .filter((c) => {
        if (!allowAdult && c.ratingScope === 'adult_only') return false;
        const resolvedOrder =
          c.chapterOrder ?? (c.chapterId ? (chapterOrderIndex.get(c.chapterId) ?? null) : null);
        return !(resolvedOrder !== null && resolvedOrder > chapterTimeHorizon);
      })
      .map((c) => ({ c, text: sanitizePreviewText(c.text) }))
      .filter((entry) => entry.text.trim().length > 0);
    retrievalHits = filteredExtras.map(({ c, text }) => ({
      id: c.id,
      chunkKey: c.chunkKey ?? c.id,
      chapterId: c.chapterId ?? null,
      chapterOrder: c.chapterOrder ?? null,
      ratingScope: c.ratingScope,
      rrfScore: c.score,
      channels: [...c.channels],
      snippet: text.slice(0, 220),
    }));
    retrievalItems = filteredExtras.map(({ c, text }) => ({
      id: c.id,
      chunkKey: c.chunkKey ?? c.id,
      chapterId: c.chapterId ?? null,
      chapterOrder: c.chapterOrder ?? null,
      sourceLabel: c.chapterId ? `chapter:${c.chapterId}` : c.id,
      content: text,
      score: c.score,
      ratingScope: c.ratingScope,
    }));
  }

  const sanitizedQuery = redactSensitiveText(input.query).text;
  const assembled = await assembleFourTierContext({
    query: sanitizedQuery,
    chapterTimeHorizon,
    targetTrack: effectiveTrack,
    ratingScope,
    budgets: input.tokenBudget ? { totalTokenBudget: input.tokenBudget } : undefined,
    coreSkeleton: input.coreSkeleton ?? { premise: '' },
    settingCards: input.settingCards,
    povBoundaryText: input.povBoundaryText,
    foreshadowReminderLine: input.foreshadowReminderLine,
    retrievalItems,
    preCoveredChapterIds: input.preCoveredChapterIds,
    preCoveredChunkKeys: input.preCoveredChunkKeys,
    recentChapters: input.recentChapters,
  });

  const result: ZeroLlmRecallPreviewIpcResult = {
    llmCalls: 0,
    query: sanitizedQuery,
    effectiveRatingTrack: effectiveTrack,
    totalEstimatedTokens: assembled.totalEstimatedTokens,
    delimitersBalanced: assembled.delimitersBalanced,
    promptPreview: sanitizePreviewText(assembled.promptText),
    coveredChapterIds: assembled.coveredChapterIds,
    skippedCoveredItemIds: assembled.skippedCoveredItemIds,
    backfilledItemIds: assembled.backfilledItemIds,
    excludedByHorizonOrTrack: assembled.excludedByHorizonOrTrack,
    tiers: {
      L0: {
        estimatedTokens: assembled.tiers.L0.estimatedTokens,
        budgetTokens: assembled.tiers.L0.budgetTokens,
        truncated: assembled.tiers.L0.truncated,
      },
      L1: {
        estimatedTokens: assembled.tiers.L1.estimatedTokens,
        budgetTokens: assembled.tiers.L1.budgetTokens,
        truncated: assembled.tiers.L1.truncated,
      },
      L2: {
        estimatedTokens: assembled.tiers.L2.estimatedTokens,
        budgetTokens: assembled.tiers.L2.budgetTokens,
        truncated: assembled.tiers.L2.truncated,
      },
      L3: {
        estimatedTokens: assembled.tiers.L3.estimatedTokens,
        budgetTokens: assembled.tiers.L3.budgetTokens,
        truncated: assembled.tiers.L3.truncated,
      },
    },
    retrievalHits,
    diagnostics,
    generatedAt: Date.now(),
  };
  assertNoSecretLeakInDto(result);
  return result;
}

// ── #4 Foreshadow Footer/Gantt, Volume Retrospective & POV Audit (world.*) ───

export function getForeshadowFooterReminderOp(
  input: ForeshadowFooterReminderIpcInput,
  scope: ResolvedSecurityScope,
): ForeshadowFooterReminderDto {
  const res = withExistingProjectDbReadonly(input.projectPath, (db) => {
    const projectId = resolveStoredProjectIdInTable(
      db,
      'project_foreshadow_items',
      input.projectPath,
      input.projectId,
    );
    return projectFooterForeshadowReminder(db, {
      projectId,
      currentChapterOrder: input.currentChapterOrder,
      lookaheadChapters: input.lookaheadChapters,
      targetTrack: scope.ratingTrack.track,
    });
  });
  return (
    res ?? {
      line: '',
      overdueCount: 0,
      dueSoonCount: 0,
      activeInfoGapCount: 0,
      topItemId: null,
      topItemTitle: null,
      topItemKind: null,
    }
  );
}

export function getForeshadowGanttOp(
  input: ForeshadowGanttIpcInput,
  scope: ResolvedSecurityScope,
): ForeshadowGanttProjectionDto {
  const res = withExistingProjectDbReadonly(input.projectPath, (db) => {
    const projectId = resolveStoredProjectIdInTable(
      db,
      'project_foreshadow_items',
      input.projectPath,
      input.projectId,
    );
    return projectForeshadowGanttRows(db, {
      projectId,
      currentChapterOrder: input.currentChapterOrder,
      totalChapters: input.totalChapters,
      chapterTimeHorizon: input.chapterTimeHorizon,
      targetTrack: scope.ratingTrack.track,
    });
  });
  return (
    res ?? {
      minChapter: 1,
      maxChapter: Math.max(1, input.totalChapters ?? input.currentChapterOrder),
      currentChapterOrder: input.currentChapterOrder,
      totalTracks: 0,
      rows: [],
    }
  );
}

export async function upsertForeshadowItemOp(
  input: UpsertForeshadowIpcInput,
  scope: ResolvedSecurityScope,
): Promise<UpsertForeshadowIpcResult> {
  const allowAdult = doesEffectiveRatingTrackAllowAdult(scope.ratingTrack.track);
  if (input.ratingScope === 'adult_only' && !allowAdult) {
    throw new Error(
      `cocreation-kernel: rating-track-blocked (cannot write adult_only foreshadow on track "${scope.ratingTrack.track}")`,
    );
  }
  const effectiveScope: RatingScope =
    input.ratingScope === 'adult_only' && allowAdult ? 'adult_only' : 'general';
  const projectId = resolveCocreationProjectId(input.projectPath, input.projectId);

  return withProjectLock(input.projectPath, () => {
    const db = openProjectSqliteDatabase(input.projectPath);
    migrateLegacyProjectIdInProjectDb(db, input.projectPath, projectId);
    const outcome = upsertForeshadowItemDb(db, {
      itemId: input.itemId,
      projectId,
      kind: input.kind,
      title: input.title,
      summary: input.summary,
      plantedChapter: input.plantedChapter,
      plantedChapterOrder: input.plantedChapterOrder,
      resolvedChapter: input.resolvedChapter,
      resolvedChapterOrder: input.resolvedChapterOrder,
      deadlineChapterOrder: input.deadlineChapterOrder,
      holderCharacter: input.holderCharacter,
      secretFromCharacters: input.secretFromCharacters,
      status: input.status,
      importance: input.importance,
      volumeId: input.volumeId,
      lockedFields: input.lockedFields as readonly ForeshadowLockableField[] | undefined,
      ratingScope: effectiveScope,
      actor: input.actor ?? 'author',
    });
    return {
      record: outcome.record as unknown as Record<string, unknown>,
      blockedLockedFields: outcome.blockedLockedFields,
    };
  });
}

export async function buildVolumeRetrospectiveOp(
  input: BuildVolumeRetrospectiveIpcInput,
  scope: ResolvedSecurityScope,
): Promise<VolumeRetrospectiveRecordDto> {
  const projectId = resolveCocreationProjectId(input.projectPath, input.projectId);
  const allowAdult = doesEffectiveRatingTrackAllowAdult(scope.ratingTrack.track);
  if (input.ratingScope === 'adult_only' && !allowAdult) {
    throw new Error(
      `cocreation-kernel: rating-track-blocked (cannot persist adult_only volume retrospective on track "${scope.ratingTrack.track}")`,
    );
  }
  const persistScope: RatingScope = allowAdult
    ? (input.ratingScope ?? scope.ratingTrack.ratingScope ?? 'general')
    : 'general';
  return withProjectLock(input.projectPath, () => {
    const db = openProjectSqliteDatabase(input.projectPath);
    migrateLegacyProjectIdInProjectDb(db, input.projectPath, projectId);
    const record = buildVolumeRetrospectiveDb(db, {
      projectId,
      volumeId: input.volumeId,
      volumeIndex: input.volumeIndex,
      volumeTitle: input.volumeTitle,
      startChapterOrder: input.startChapterOrder,
      endChapterOrder: input.endChapterOrder,
      chapterOrder: input.chapterOrder,
      authorHighlights: input.authorHighlights,
      nextVolumeMandates: input.nextVolumeMandates,
      targetTrack: scope.ratingTrack.track,
      ratingScope: persistScope,
    });
    return {
      ...record,
      payload: record.payload as unknown as Record<string, unknown>,
    };
  });
}

export interface GetVolumeRetrospectiveInput {
  readonly projectPath: string;
  readonly projectId?: string;
  readonly volumeId: string;
  readonly targetChapterId?: string | null;
}

export interface UpdateVolumeRetrospectiveNotesInput {
  readonly projectPath: string;
  readonly projectId?: string;
  readonly volumeId: string;
  readonly authorHighlights?: readonly string[];
  readonly nextVolumeMandates?: readonly string[];
  readonly ratingScope?: RatingScope;
  readonly targetChapterId?: string | null;
}

function parseRetroRowToDto(row: Record<string, unknown>): VolumeRetrospectiveRecordDto | null {
  try {
    const parsed = JSON.parse(String(row.payload_json)) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return {
      retroId: String(row.retro_id),
      projectId: String(row.project_id),
      volumeId: String(row.volume_id),
      volumeIndex: Number(row.volume_index),
      startChapterOrder: Number(row.start_chapter_order),
      endChapterOrder: Number(row.end_chapter_order),
      ratingScope: row.rating_scope === 'adult_only' ? 'adult_only' : 'general',
      payload: parsed,
      handoffPrompt: String(row.handoff_prompt ?? ''),
      createdAtMs: Number(row.created_at_ms),
      updatedAtMs: Number(row.updated_at_ms),
    };
  } catch {
    return null;
  }
}

function spliceRetroPromptSection(prompt: string, tag: string, items: readonly string[]): string {
  const cleaned = items
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 8);
  const blockRe = new RegExp(`(?:\\n)?\\[${tag}\\](?:\\n(?!\\[)[^\\n]*)*`, 'g');
  const base = prompt.replace(blockRe, '').trimEnd();
  if (cleaned.length === 0) return base;
  return `${base}\n[${tag}]\n${cleaned.map((line) => `- ${line}`).join('\n')}`;
}

export function getVolumeRetrospectiveOp(
  input: GetVolumeRetrospectiveInput,
  scope: ResolvedSecurityScope,
): VolumeRetrospectiveRecordDto | null {
  const allowed = allowedRatingScopesForTrack(scope);
  const candidates = resolveProjectIdReadCandidates(input.projectPath, input.projectId);
  return withExistingProjectDbReadonly(input.projectPath, (db) => {
    const placeholders = candidates.map(() => '?').join(',');
    const scopeClause = allowed.length === 1 ? 'AND rating_scope = ?' : '';
    const params: unknown[] = [...candidates, input.volumeId.trim()];
    if (allowed.length === 1) params.push(allowed[0]);
    params.push(candidates[0]!);
    const row = db
      .prepare(
        `SELECT * FROM project_volume_retrospectives
         WHERE project_id IN (${placeholders}) AND volume_id = ? ${scopeClause}
         ORDER BY CASE WHEN project_id = ? THEN 0 ELSE 1 END, updated_at_ms DESC LIMIT 1`,
      )
      .get(...params) as Record<string, unknown> | undefined;
    return row ? parseRetroRowToDto(row) : null;
  });
}

export async function updateVolumeRetrospectiveNotesOp(
  input: UpdateVolumeRetrospectiveNotesInput,
  scope: ResolvedSecurityScope,
): Promise<VolumeRetrospectiveRecordDto | null> {
  const allowAdult = doesEffectiveRatingTrackAllowAdult(scope.ratingTrack.track);
  if (input.ratingScope === 'adult_only' && !allowAdult) {
    throw new Error(
      `cocreation-kernel: rating-track-blocked (cannot update adult_only volume retrospective on track "${scope.ratingTrack.track}")`,
    );
  }
  const projectId = resolveCocreationProjectId(input.projectPath, input.projectId);
  const allowed = allowedRatingScopesForTrack(scope);
  const targetScopes = input.ratingScope ? [input.ratingScope] : allowed;
  return withProjectLock(input.projectPath, () => {
    const db = openProjectSqliteDatabase(input.projectPath);
    migrateLegacyProjectIdInProjectDb(db, input.projectPath, projectId);
    const scopePlaceholders = targetScopes.map(() => '?').join(',');
    const row = db
      .prepare(
        `SELECT * FROM project_volume_retrospectives
         WHERE project_id = ? AND volume_id = ? AND rating_scope IN (${scopePlaceholders})
         ORDER BY updated_at_ms DESC LIMIT 1`,
      )
      .get(projectId, input.volumeId.trim(), ...targetScopes) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    const dto = parseRetroRowToDto(row);
    if (!dto) return null;
    const payload = { ...(dto.payload as unknown as VolumeRetrospectivePayload) };
    const nextHighlights =
      input.authorHighlights !== undefined
        ? input.authorHighlights.map((s) => s.trim()).filter(Boolean)
        : [...(payload.authorHighlights ?? [])];
    const nextMandates =
      input.nextVolumeMandates !== undefined
        ? input.nextVolumeMandates.map((s) => s.trim()).filter(Boolean)
        : [...(payload.nextVolumeMandates ?? [])];
    const nextPayload: VolumeRetrospectivePayload = {
      ...payload,
      authorHighlights: nextHighlights,
      nextVolumeMandates: nextMandates,
    };
    let nextPrompt = spliceRetroPromptSection(
      dto.handoffPrompt,
      'author_highlights',
      nextHighlights,
    );
    nextPrompt = spliceRetroPromptSection(nextPrompt, 'next_volume_mandates', nextMandates);
    const now = Date.now();
    db.transaction(() => {
      db.prepare(
        `UPDATE project_volume_retrospectives
         SET payload_json = ?, handoff_prompt = ?, updated_at_ms = ?
         WHERE retro_id = ?`,
      ).run(JSON.stringify(nextPayload), nextPrompt, now, dto.retroId);
      appendLedgerEvent(db, {
        projectId,
        entityKind: 'volume_retrospective',
        entityId: dto.retroId,
        chapterOrder: dto.endChapterOrder,
        actor: 'author',
        opType: 'volume_retrospective.update_notes',
        ratingScope: dto.ratingScope,
        payload: {
          volumeId: dto.volumeId,
          authorHighlights: nextHighlights,
          nextVolumeMandates: nextMandates,
        },
        createdAtMs: now,
      });
    })();
    return {
      ...dto,
      payload: nextPayload as unknown as Record<string, unknown>,
      handoffPrompt: nextPrompt,
      updatedAtMs: now,
    };
  });
}

export function getNextVolumeOpeningContextOp(
  input: NextVolumeOpeningContextIpcInput,
  scope: ResolvedSecurityScope,
): NextVolumeOpeningContextDto | null {
  const ctx = withExistingProjectDbReadonly(input.projectPath, (db) => {
    const projectId = resolveStoredProjectIdInTable(
      db,
      'project_volume_retrospectives',
      input.projectPath,
      input.projectId,
    );
    return loadNextVolumeOpeningContext(db, {
      projectId,
      nextVolumeIndex: input.nextVolumeIndex,
      targetTrack: scope.ratingTrack.track,
    });
  });
  if (!ctx) return null;
  return {
    ...ctx,
    payload: ctx.payload as unknown as Record<string, unknown>,
  };
}

export function auditChapterPovOp(
  input: AuditChapterPovIpcInput,
  scope: ResolvedSecurityScope,
): AuditChapterPovIpcResult {
  const projected =
    withExistingProjectDbReadonly(input.projectPath, (db) => {
      const projectId = resolveStoredProjectIdInTable(
        db,
        'project_knowledge_events',
        input.projectPath,
        input.projectId,
      );
      return projectCharacterKnowledgeAtHorizon(db, {
        projectId,
        chapterOrder: input.chapterOrder,
        atChapterId: input.atChapterId,
        chapterTimeHorizon: input.chapterTimeHorizon,
        includeHorizonChapter: input.includeHorizonChapter,
        characterId: input.characterId,
        targetTrack: scope.ratingTrack.track,
      });
    }) ?? [];
  const audit = auditPovOmniscientLeaks(input.chapterText, input.claims, projected);
  return {
    ...audit,
    effectiveRatingTrack: scope.ratingTrack.track,
    boundaryContext: formatPovKnowledgeBoundaryContext(projected),
  };
}
