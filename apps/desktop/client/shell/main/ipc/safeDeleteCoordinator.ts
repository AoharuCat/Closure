import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { shell } from 'electron';
import { emitRuntimeIncident } from '../observability/incidentSink';
import yaml from 'yaml';
import { z } from 'zod';
import { defineGuardedIpcDomain } from '../security/guardedIpc';
import {
  applyCustomTableMutation,
  customTableOpSchema,
  customWorldTableDefSchema,
  extractFormulaDependencies,
  isAdultOnlyAssetCard,
  LEGACY_WORKSPACE_DIRECTORY_NAME,
  shouldExcludeChapterFromTrack,
  WORKSPACE_DIRECTORY_NAME,
  type ChapterRollbackPolicy,
  type CustomColumnDef,
  type CustomTableOp,
  type CustomTableRow,
  type CustomWorldTableDef,
  type DeleteCascadeOptions,
  type DeleteImpactReport,
  type DeleteTarget,
  type ExternalCleanupHint,
  type SafeDeleteProjectInput,
  type TableMutationViolation,
} from '@closure/shared-contracts';
import {
  analyzeProjectDeleteImpact,
  applyProjectDeleteCascade,
  chapterRollbackPolicySchema,
  deleteImpactRefSchema,
  deleteTargetSchema,
  extractAtlasHistoryEpisodeIds,
  findActiveAtlasStoryChangeEntriesForTargets,
  planAtlasCascadeDeleteDeltas,
} from '@closure/shared-contracts/server';
import {
  applyAtlasCommand,
  makeAtlasCommand,
  readAtlasDocument,
  serializeAtlasDocument,
  undoAtlasCommand,
  type AtlasDelta,
  type AtlasWorkspace,
} from '@closure/shared-contracts/atlas';
import type { StudioMediaUse } from '@closure/shared-contracts/contracts/image-studio';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { driftLedgerPath, removeChapterFromDriftLedger } from '@closure/desktop-agent';
import {
  deleteSwipesForChapter,
  getExistingChapterSwipesRelativePath,
} from '../fs/chapterSwipesStore';
import { invalidateParsedProjectDocumentCache, loadProject, saveProject } from '../sync';
import { getDb } from '../db';
import { reindexAssetCards } from '../db/assetCardsIndexer';
import { rebuildChapterChunks } from '../db/chapterChunkIndexer';
import { reindexForeshadowRegistry } from '../db/foreshadowIndexer';
import { getProject, getProjectById } from '../db/projectRepository';
import { collectAdultProjectEpisodeIds } from '../db/worldStateRepository';
import {
  cleanChapterDerivedStateInProjectSqlite,
  cleanSettingCardDerivedStateInSqlite,
} from './safeDeleteSqliteCleanup';
import { updateFrontmatterOrderIfPresent } from './chapterFrontmatterOrderSync';
import {
  collectChapterLintArtifactRelPaths,
  collectRenumberFrontmatterRelPaths,
  restoreBackedUpSqliteRowsInTx,
  snapshotChapterDerivedSqliteRows,
  snapshotSettingCardDerivedSqliteRows,
  snapshotVisualAssetUsesRows,
  writeTrashManifestAtomic,
} from './safeDeleteRestoreHelpers';
import {
  capturePostDeleteFileHashes,
  computeTrashEntryRestoreRiskMeta,
  extractPreRestoreCheckpointMeta,
  readAllTrashManifestsSorted,
  snapshotChapterAmendmentWorldRows,
} from './safeDeleteTrashMetaHelpers';
import {
  findVisualAssetByRelativePath,
  getVisualAsset,
  listBacklinksForAsset,
  listUsesForSubject,
  softDeleteVisualAsset,
  unbindVisualAssetUsesByAsset,
  unbindVisualAssetUsesBySubject,
} from '../db/visualRegistryRepository';
import { invalidateSdkNwmProject } from '../graphRag/generationRepository';
import { registerSelfWrite } from '../fs/projectWatcher';
import { ensureOrisonGitIgnore, snapshotToLocalHistory } from '../fs/localHistory';
import { withProjectLock } from '../fs/projectWriteLock';
import {
  getAtlasSyncConflictInboxPath,
  readAtlasSyncConflictInbox,
  resolveAtlasSyncConflict,
} from '../atlas/syncConflictInbox';
import {
  restoreStudioMediaAsset,
  STUDIO_STATE_RELATIVE,
  trashStudioMediaAsset,
  type StudioState,
} from '../imageStudio/store';
import { getLogger } from '../logger';
import {
  deleteWorkbenchDraft,
  summarizeWorkbenchDraftsForRadar,
} from '../runtime/piDurable/workbenchDrafts';
import { rollbackCustomWorldTableDeltaInTx } from './gitRestoreCoordinator';
import { createMilestoneCheckpoint } from './milestoneCheckpointService';
import { resolveAuthorSafeDeleteAllowAdult } from './dualTrackShellHelpers';
import {
  assertSafePath,
  assertWithinProject,
  assertWritableSafePath,
  getProjectsRoot,
  getReadableStaticRoots,
  getRevealableRoots,
  getWritableProjectRoots,
  isSafePath,
  normalizeProjectKey,
} from './pathGuard';
import {
  assertNotShowcaseSandboxWrite,
  assertSenderBoundToProject,
  buildProjectChapterTrackMap,
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from './showcaseExecutionPolicy';
import { readCardSchemaOptionalSync } from './toolHandlers/cardSchemaAndGraphHandlers';
import {
  hasRestrictedFrontmatterFileSync,
  isRestrictedAdultRelativePath,
  isRestrictedJsonRecord,
} from './toolHandlers/restrictedBlockSanitizer';
import { notifyUI } from './toolNotify';

export const SAFE_DELETE_IPC_CHANNELS = {
  previewImpact: 'delete:preview-impact',
  executeSafe: 'delete:execute-safe',
  rollbackChapter: 'delete:rollback-chapter',
  listTrash: 'delete:list-trash',
  restoreTrash: 'delete:restore-trash',
} as const;

export const extendedChapterDeletePolicySchema = z.union([
  chapterRollbackPolicySchema,
  z.enum(['renumber_shift', 'preserve_gap_freeze']),
]);
export type ExtendedChapterDeletePolicy = z.infer<typeof extendedChapterDeletePolicySchema>;

export const deleteReassignmentsSchema = z
  .object({
    fallbackPhaseId: z.string().min(1).optional(),
    fallbackLocationId: z.string().min(1).optional(),
    fallbackLineId: z.string().min(1).optional(),
    fallbackChapterId: z.string().min(1).optional(),
  })
  .strict();

export const previewDeleteImpactInputSchema = z.object({
  projectPath: z.string().min(1),
  target: deleteTargetSchema,
  confirmUnlockLocked: z.boolean().optional(),
  allowNonLatestChapterRemove: z.boolean().optional(),
});
export type PreviewDeleteImpactInput = z.infer<typeof previewDeleteImpactInputSchema> & {
  allowAdult?: boolean;
};

export type TrashProjectDirPort = (projectPath: string) => Promise<void>;

export const executeSafeDeleteInputSchema = z.object({
  projectPath: z.string().min(1),
  target: deleteTargetSchema,
  operationId: z.string().min(1).optional(),
  chapterPolicy: extendedChapterDeletePolicySchema.optional(),
  confirmUnlockLocked: z.boolean().optional(),
  forceHardConflicts: z.boolean().optional(),
  dryRun: z.boolean().optional(),
  /**
   * 显式二次确认物理永久删除契约（仅当用户明确要求绕过系统回收站永久删除时为 true）。
   * 回收站失败时绝不静默降级为物理 rm -rf（M-P0-01）。
   */
  permanentDeleteConfirmed: z.boolean().optional(),
  reassignments: deleteReassignmentsSchema.optional(),
});
export type ExecuteSafeDeleteInput = z.infer<typeof executeSafeDeleteInputSchema> & {
  trashProjectDir?: TrashProjectDirPort;
  allowAdult?: boolean;
};

export const executeChapterRollbackInputSchema = z.object({
  projectPath: z.string().min(1),
  chapterId: z.string().min(1).optional(),
  policy: z.enum(['rollback_latest_keep_episode', 'rollback_latest_with_episode']).optional(),
  operationId: z.string().min(1).optional(),
  dryRun: z.boolean().optional(),
});
export type ExecuteChapterRollbackInput = z.infer<typeof executeChapterRollbackInputSchema> & {
  allowAdult?: boolean;
};

export const listTrashEntriesInputSchema = z.object({
  projectPath: z.string().min(1),
  limit: z.number().int().positive().max(200).optional(),
});
export type ListTrashEntriesInput = z.infer<typeof listTrashEntriesInputSchema> & {
  allowAdult?: boolean;
};

export const restoreTrashEntryInputSchema = z.object({
  projectPath: z.string().min(1),
  opId: z.string().min(1),
});
export type RestoreTrashEntryInput = z.infer<typeof restoreTrashEntryInputSchema> & {
  allowAdult?: boolean;
};

export interface TrashBackedUpFile {
  relativePath: string;
  backupFile: string;
  existed: boolean;
  sha256?: string;
}

export interface TrashBackedUpSqliteTableRows {
  table: string;
  rows: Array<Record<string, unknown>>;
}

export interface TrashManifest {
  version: 1;
  opId: string;
  createdAt: string;
  restoredAt?: string;
  restorable?: boolean;
  operationKind: 'safe_delete' | 'chapter_rollback';
  projectId: string;
  workId?: string;
  ratingScope?: 'general' | 'adult_only';
  target: DeleteTarget;
  chapterPolicy?: ExtendedChapterDeletePolicy;
  summaryZh: string;
  preDeleteGitCommitOid?: string;
  backedUpFiles: TrashBackedUpFile[];
  backedUpSqliteRows: TrashBackedUpSqliteTableRows[];
  studioTrashAssetIds?: string[];
  studioDetachedUses?: StudioMediaUse[];
  removedRefs: string[];
  updatedRefs: string[];
  postDeleteFileHashes?: Record<string, string>;
  isNonLatest?: boolean;
  newerEntriesCount?: number;
  willOverwriteWholeFiles?: string[];
  modifiedAfterArchiveFiles?: string[];
}

export interface ExecuteSafeDeleteResult {
  ok: boolean;
  applied: boolean;
  dryRun: boolean;
  opId: string;
  report: DeleteImpactReport;
  removedRefs: string[];
  updatedRefs: string[];
  externalCleanupHints: ExternalCleanupHint[];
  trashManifestPath?: string;
  preDeleteGitCommitOid?: string;
  sqliteCleanedRows: number;
  error?: string;
}

export interface AtlasSelectiveRollbackSummary {
  undoneOperationIds: string[];
  skippedConflictOperationIds: string[];
  removedCandidateObjectIds: string[];
}

export interface ExecuteChapterRollbackResult {
  ok: boolean;
  rolledBack: boolean;
  dryRun: boolean;
  opId: string;
  chapterId: string;
  episodeIds: string[];
  policy: 'rollback_latest_keep_episode' | 'rollback_latest_with_episode';
  trashManifestPath?: string;
  preRollbackGitCommitOid?: string;
  removedRefs: string[];
  updatedRefs: string[];
  atlasRollbackSummary?: AtlasSelectiveRollbackSummary;
  sqliteSummary: {
    removedChunkAndSummaryEntries: number;
    removedChapterSummaries: number;
    removedWorldPatches: number;
    removedWorldSlices: number;
    removedWorldGenerations: number;
    rolledBackCustomDeltas: number;
    removedMentions: number;
    removedFeedbackRows: number;
  };
  error?: string;
}

export interface RestoreTrashEntryResult {
  ok: boolean;
  restored: boolean;
  opId: string;
  restoredFiles: string[];
  restoredSqliteRows: number;
  isNonLatest?: boolean;
  newerEntriesCount?: number;
  willOverwriteWholeFiles?: string[];
  modifiedAfterArchiveFiles?: string[];
  preRestoreGitCommitOid?: string;
  preRestoreGitCheckpointWarning?: string;
  error?: string;
}

function hasSqliteTable(db: ReturnType<typeof getDb>, tableName: string): boolean {
  return Boolean(
    db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ? LIMIT 1")
      .get(tableName),
  );
}

function sha256Hex(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function sanitizeOpIdSegment(rawOpId: string): string {
  const cleaned = rawOpId
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .slice(0, 96);
  return cleaned || randomUUID();
}

function resolveProjectIdentity(
  projectPath: string,
  doc: Record<string, any> | null,
): {
  projectId: string;
  workId: string;
} {
  const reg =
    getProject(projectPath) ??
    (typeof doc?.meta?.project_id === 'string' ? getProjectById(doc.meta.project_id) : undefined);
  const projectId =
    reg?.projectId ?? (typeof doc?.meta?.project_id === 'string' ? doc.meta.project_id : '');
  const workId = typeof doc?.meta?.id === 'string' ? doc.meta.id : '';
  return { projectId, workId };
}

function readAtlasWorkspaceFromDisk(
  projectPath: string,
  projectId: string,
): {
  workspace: AtlasWorkspace | null;
  raw: string | null;
} {
  const atlasPath = path.join(projectPath, 'maps', 'atlas.json');
  if (!fs.existsSync(atlasPath)) return { workspace: null, raw: null };
  try {
    const raw = fs.readFileSync(atlasPath, 'utf8');
    if (!projectId) return { workspace: null, raw };
    const parsed = readAtlasDocument(raw, projectId);
    return { workspace: parsed.status === 'ok' ? parsed.workspace : null, raw };
  } catch {
    return { workspace: null, raw: null };
  }
}

function readStudioStateRaw(projectPath: string): {
  state: StudioState | null;
  raw: string | null;
} {
  const studioPath = path.join(projectPath, STUDIO_STATE_RELATIVE);
  if (!fs.existsSync(studioPath)) return { state: null, raw: null };
  try {
    const raw = fs.readFileSync(studioPath, 'utf8');
    const parsed = JSON.parse(raw) as StudioState;
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.media)) {
      return { state: null, raw };
    }
    return { state: parsed, raw };
  } catch {
    return { state: null, raw: null };
  }
}

const SAFE_DELETE_ADULT_PRUNE = { stripAuthorOnly: false, stripAdultOnly: true } as const;
interface SafeDeleteAdultScope {
  cardSchema: ReturnType<typeof readCardSchemaOptionalSync> | null;
  adultChapterIds: Set<string>;
  adultEpisodeIds: Set<string>;
  adultCardIds: Set<string>;
  adultSceneIds: Set<string>;
  adultVisualIds: Set<string>;
  adultVisualRelPaths: Set<string>;
  adultMaterialIds: Set<string>;
  adultSubjectIds: Set<string>;
  isVisualAssetAdult: (candidateIdOrPath: string) => boolean;
}
const normRelPathLower = (raw: string): string =>
  raw.trim().replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
const extractChapterTrackMeta = (rec: Record<string, unknown>) => ({
  distributionMode:
    typeof rec.distributionMode === 'string'
      ? rec.distributionMode
      : typeof rec.distribution_mode === 'string'
        ? rec.distribution_mode
        : undefined,
  canonMemoryPolicy:
    typeof rec.canonMemoryPolicy === 'string'
      ? rec.canonMemoryPolicy
      : typeof rec.canon_memory_policy === 'string'
        ? rec.canon_memory_policy
        : undefined,
  explicitAdult:
    rec.explicitAdult === true ||
    rec.explicit_adult === true ||
    rec.adultOnly === true ||
    rec.adult_only === true ||
    rec.r18 === true,
  ratingScope:
    typeof rec.ratingScope === 'string'
      ? rec.ratingScope
      : typeof rec.rating_scope === 'string'
        ? rec.rating_scope
        : undefined,
});
function isAdultEpisodeRef(ref: string, scope: SafeDeleteAdultScope): boolean {
  const clean = ref.trim();
  if (!clean) return false;
  if (
    scope.adultEpisodeIds.has(clean) ||
    scope.adultChapterIds.has(clean) ||
    isRestrictedAdultRelativePath(clean)
  )
    return true;
  const stem = clean
    .replace(/\\/g, '/')
    .replace(/^chapters\//i, '')
    .replace(/\.md$/i, '');
  return Boolean(stem && (scope.adultEpisodeIds.has(stem) || scope.adultChapterIds.has(stem)));
}
function collectSafeDeleteAdultScope(
  projectPath: string,
  projectId: string,
  doc: Record<string, any>,
  studioState: StudioState | null,
): SafeDeleteAdultScope {
  const cardSchema = (() => {
    try {
      return readCardSchemaOptionalSync(projectPath);
    } catch {
      return null;
    }
  })();
  const chapterTrackMap = buildProjectChapterTrackMap(projectPath);
  const adultEpisodeIds = new Set<string>(collectAdultProjectEpisodeIds(projectPath));
  const adultChapterIds = new Set<string>();
  for (const [chId, meta] of chapterTrackMap.entries()) {
    if (shouldExcludeChapterFromTrack(meta, 'dual_track_public')) {
      adultChapterIds.add(chId);
      adultEpisodeIds.add(chId);
    }
  }
  const episodes: Array<Record<string, any>> = Array.isArray(doc.episode_outlines)
    ? doc.episode_outlines
    : [];
  const epByIndex = new Map<number, string>();
  for (const ep of episodes) {
    if (!ep || typeof ep.id !== 'string') continue;
    if (typeof ep.index === 'number') epByIndex.set(ep.index, ep.id);
    if (
      adultEpisodeIds.has(ep.id) ||
      isAdultOnlyAssetCard(ep, cardSchema) ||
      isRestrictedJsonRecord(ep, SAFE_DELETE_ADULT_PRUNE) ||
      shouldExcludeChapterFromTrack(extractChapterTrackMeta(ep), 'dual_track_public')
    )
      adultEpisodeIds.add(ep.id);
  }
  const chapters: Array<Record<string, any>> = Array.isArray(doc.novel?.chapters)
    ? doc.novel.chapters
    : [];
  const claimedEps = new Set<string>();
  for (const ch of chapters)
    if (Array.isArray(ch?.episodeRefs))
      for (const r of ch.episodeRefs) if (typeof r === 'string' && r.trim()) claimedEps.add(r);
  for (const ch of chapters) {
    if (!ch || typeof ch.id !== 'string') continue;
    const chId = ch.id.trim();
    const sections = Array.isArray(ch.sections) ? ch.sections : [];
    const relFiles: string[] =
      sections.length > 0
        ? sections.map((s: any) =>
            String(s?.content_file ?? s?.contentFile ?? `chapters/${chId}.md`),
          )
        : [`chapters/${chId}.md`];
    const hasAdultFile = relFiles.some((rel) => {
      if (isRestrictedAdultRelativePath(rel)) return true;
      try {
        const abs = path.join(projectPath, rel);
        assertWithinProject(projectPath, abs);
        return fs.existsSync(abs) && hasRestrictedFrontmatterFileSync(abs, SAFE_DELETE_ADULT_PRUNE);
      } catch {
        return false;
      }
    });
    const isAdultCh =
      adultChapterIds.has(chId) ||
      adultEpisodeIds.has(chId) ||
      shouldExcludeChapterFromTrack(chapterTrackMap.get(chId), 'dual_track_public') ||
      shouldExcludeChapterFromTrack(extractChapterTrackMeta(ch), 'dual_track_public') ||
      isAdultOnlyAssetCard(ch, cardSchema) ||
      isRestrictedJsonRecord(ch, SAFE_DELETE_ADULT_PRUNE) ||
      (Array.isArray(ch.episodeRefs) &&
        ch.episodeRefs.some((r: unknown) => typeof r === 'string' && adultEpisodeIds.has(r))) ||
      hasAdultFile;
    if (isAdultCh) {
      adultChapterIds.add(chId);
      adultEpisodeIds.add(chId);
      const explicitRefs = Array.isArray(ch.episodeRefs)
        ? ch.episodeRefs.filter(
            (r: unknown): r is string => typeof r === 'string' && r.trim().length > 0,
          )
        : [];
      if (explicitRefs.length > 0) {
        for (const r of explicitRefs) adultEpisodeIds.add(r);
      } else if (typeof ch.sort_order === 'number') {
        const mappedEp = epByIndex.get(ch.sort_order);
        if (mappedEp && !claimedEps.has(mappedEp)) adultEpisodeIds.add(mappedEp);
      }
    }
  }
  const rawYamlDoc = (() => {
    try {
      const yamlPath = path.join(projectPath, 'project.yaml');
      return fs.existsSync(yamlPath)
        ? (yaml.parse(fs.readFileSync(yamlPath, 'utf8').replace(/^\uFEFF/, '')) as Record<
            string,
            any
          > | null)
        : null;
    } catch {
      return null;
    }
  })();
  const adultCardIds = new Set<string>();
  for (const src of [doc, rawYamlDoc]) {
    if (!src) continue;
    for (const list of [
      src.asset_cards,
      src.assets?.characters,
      src.assets?.locations,
      src.assets?.props,
    ]) {
      if (!Array.isArray(list)) continue;
      for (const card of list)
        if (
          card &&
          typeof card.id === 'string' &&
          (isAdultOnlyAssetCard(card, cardSchema) ||
            isRestrictedJsonRecord(card, SAFE_DELETE_ADULT_PRUNE))
        )
          adultCardIds.add(card.id);
    }
  }
  const adultSceneIds = new Set<string>();
  for (const src of [doc, rawYamlDoc]) {
    if (!src) continue;
    for (const list of [src.scene_graph?.nodes, src.script?.scenes]) {
      if (!Array.isArray(list)) continue;
      for (const sc of list)
        if (
          sc &&
          typeof sc.id === 'string' &&
          (isAdultOnlyAssetCard(sc, cardSchema) ||
            isRestrictedJsonRecord(sc, SAFE_DELETE_ADULT_PRUNE) ||
            (typeof sc.episodeId === 'string' && adultEpisodeIds.has(sc.episodeId)))
        )
          adultSceneIds.add(sc.id);
    }
  }
  const adultVisualIds = new Set<string>(),
    adultVisualRelPaths = new Set<string>(),
    adultMaterialIds = new Set<string>();
  if (projectId) {
    try {
      const db = getDb();
      if (hasSqliteTable(db, 'closure_visual_assets')) {
        for (const r of db
          .prepare(
            "SELECT asset_id, relative_path FROM closure_visual_assets WHERE project_id = ? AND rating_scope = 'adult_only'",
          )
          .all(projectId) as Array<{ asset_id?: string; relative_path?: string }>) {
          if (r.asset_id) adultVisualIds.add(r.asset_id);
          if (r.relative_path) adultVisualRelPaths.add(normRelPathLower(r.relative_path));
        }
      }
      if (hasSqliteTable(db, 'closure_material')) {
        const hasScope = (
          db.prepare('PRAGMA table_info(closure_material)').all() as Array<{ name: string }>
        ).some((c) => c.name === 'rating_scope');
        for (const r of db
          .prepare(
            `SELECT material_id, source_path${hasScope ? ', rating_scope' : ''} FROM closure_material WHERE project_id = ?`,
          )
          .all(projectId) as Array<{
          material_id: string;
          source_path?: string;
          rating_scope?: string;
        }>) {
          if (
            r.rating_scope === 'adult_only' ||
            (r.source_path && isRestrictedAdultRelativePath(r.source_path))
          )
            adultMaterialIds.add(r.material_id);
        }
      }
    } catch {
      /* degrade to disk/path guards */
    }
  }
  if (studioState) {
    for (const m of studioState.media) {
      const rec = m as unknown as Record<string, unknown>,
        ret = m.provenance?.context?.returnTarget;
      if (
        adultVisualIds.has(m.assetId) ||
        adultVisualRelPaths.has(normRelPathLower(m.relativePath)) ||
        isRestrictedAdultRelativePath(m.relativePath) ||
        rec.ratingScope === 'adult_only' ||
        rec.rating_scope === 'adult_only' ||
        rec.rail === 'adult_only' ||
        rec.adultOnly === true ||
        rec.adult_only === true ||
        isRestrictedJsonRecord(rec, SAFE_DELETE_ADULT_PRUNE) ||
        (ret?.kind === 'asset-card' && adultCardIds.has(ret.cardId)) ||
        (ret?.kind === 'scene' && adultSceneIds.has(ret.sceneId))
      ) {
        adultVisualIds.add(m.assetId);
        adultVisualRelPaths.add(normRelPathLower(m.relativePath));
      }
    }
  }
  const adultSubjectIds = new Set<string>([
    ...adultCardIds,
    ...adultChapterIds,
    ...adultEpisodeIds,
    ...adultSceneIds,
  ]);
  const isVisualAssetAdult = (candidateIdOrPath: string): boolean => {
    const clean = candidateIdOrPath.trim();
    if (!clean) return false;
    const norm = normRelPathLower(clean);
    if (
      adultVisualIds.has(clean) ||
      adultVisualRelPaths.has(norm) ||
      isRestrictedAdultRelativePath(clean)
    )
      return true;
    if (norm.startsWith('assets/') && adultVisualRelPaths.has(`maps/${norm}`)) return true;
    if (projectId) {
      try {
        const reg =
          getVisualAsset(projectId, clean) ?? findVisualAssetByRelativePath(projectId, clean);
        if (reg && (reg.rail === 'adult_only' || isRestrictedAdultRelativePath(reg.relativePath)))
          return true;
      } catch {
        /* ignore */
      }
    }
    return false;
  };
  return {
    cardSchema,
    adultChapterIds,
    adultEpisodeIds,
    adultCardIds,
    adultSceneIds,
    adultVisualIds,
    adultVisualRelPaths,
    adultMaterialIds,
    adultSubjectIds,
    isVisualAssetAdult,
  };
}
function isDeleteTargetAdultRestricted(
  target: DeleteTarget,
  doc: Record<string, any>,
  atlas: AtlasWorkspace | null,
  scope: SafeDeleteAdultScope,
): boolean {
  switch (target.kind) {
    case 'chapter':
      return (
        isAdultEpisodeRef(target.id, scope) ||
        isRestrictedAdultRelativePath(`chapters/${target.id}.md`)
      );
    case 'episode':
      return isAdultEpisodeRef(target.id, scope);
    case 'setting_card':
    case 'growth_curve':
      return scope.adultCardIds.has(target.id);
    case 'scene':
      return scope.adultSceneIds.has(target.id);
    case 'arc':
      return target.id.startsWith('growth:') && scope.adultCardIds.has(target.id.slice(7));
    case 'visual_asset':
      return (
        scope.isVisualAssetAdult(target.id) ||
        Boolean(
          atlas?.assets?.[target.id]?.relativePath &&
            scope.isVisualAssetAdult(atlas.assets[target.id].relativePath),
        )
      );
    case 'material':
      return scope.adultMaterialIds.has(target.id) || isRestrictedAdultRelativePath(target.id);
    case 'promise': {
      const pr = (doc.promise_registry?.promises ?? []).find((p: any) => p?.id === target.id);
      return Boolean(
        pr &&
          (isAdultOnlyAssetCard(pr, scope.cardSchema) ||
            isRestrictedJsonRecord(pr, SAFE_DELETE_ADULT_PRUNE) ||
            (typeof pr.plantedChapter === 'string' &&
              isAdultEpisodeRef(pr.plantedChapter, scope)) ||
            (typeof pr.resolvedChapter === 'string' &&
              isAdultEpisodeRef(pr.resolvedChapter, scope)) ||
            (typeof pr.deadlineEpisodeId === 'string' &&
              isAdultEpisodeRef(pr.deadlineEpisodeId, scope))),
      );
    }
    default:
      return false;
  }
}
interface HiddenArrayItem<T = any> {
  index: number;
  item: T;
}
type PreservedAdultDocSlices = {
  coverImage?: string;
} & Record<
  | 'novelChapters'
  | 'storyDecisions'
  | 'assetCards'
  | 'assetChars'
  | 'assetLocs'
  | 'assetProps'
  | 'episodes'
  | 'relNodes'
  | 'relEdges'
  | 'sceneNodes'
  | 'sceneEdges'
  | 'sceneLines'
  | 'promises'
  | 'promiseBeats'
  | 'promiseArrs'
  | 'promiseOccs'
  | 'infoEntries'
  | 'emotionPoints'
  | 'arcBeats'
  | 'growthCurves'
  | 'scriptScenes'
  | 'storyboardShots',
  HiddenArrayItem[]
>;
function splitArrayByKeep<T>(
  items: readonly T[] | undefined,
  keep: (item: T) => boolean,
): { kept: T[] | undefined; hidden: HiddenArrayItem<T>[] } {
  if (!Array.isArray(items)) return { kept: items as T[] | undefined, hidden: [] };
  const kept: T[] = [],
    hidden: HiddenArrayItem<T>[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    if (keep(item)) kept.push(item);
    else hidden.push({ index: i, item: structuredClone(item) });
  }
  return { kept, hidden };
}
function mergeHiddenItems<T>(
  nextItems: readonly T[] | undefined,
  hidden: readonly HiddenArrayItem<T>[],
  getKey?: (item: T) => string | undefined,
  mapHidden?: (item: T) => T,
): T[] {
  const base = Array.isArray(nextItems) ? [...nextItems] : [];
  if (hidden.length === 0) return base;
  const seen = new Set<string>();
  if (getKey)
    for (const it of base) {
      const k = getKey(it);
      if (k) seen.add(k);
    }
  for (const { index, item } of hidden) {
    const k = getKey?.(item);
    if (k && seen.has(k)) continue;
    base.splice(
      Math.min(Math.max(0, index), base.length),
      0,
      mapHidden ? mapHidden(structuredClone(item)) : structuredClone(item),
    );
    if (k) seen.add(k);
  }
  return base;
}
function partitionDocForAllAgesDeleteScan(
  doc: Record<string, any>,
  scope: SafeDeleteAdultScope,
): { scanDoc: Record<string, any>; hidden: PreservedAdultDocSlices } {
  const next: Record<string, any> = { ...doc };
  let coverImage: string | undefined;
  if (
    doc.meta &&
    typeof doc.meta === 'object' &&
    typeof doc.meta.cover_image === 'string' &&
    scope.isVisualAssetAdult(doc.meta.cover_image)
  ) {
    coverImage = doc.meta.cover_image;
    next.meta = { ...doc.meta, cover_image: undefined };
  }
  const chSplit = splitArrayByKeep(
    doc.novel?.chapters,
    (c: any) => !c || !scope.adultChapterIds.has(String(c.id)),
  );
  const decSplit = splitArrayByKeep(
    doc.novel?.story_decisions,
    (d: any) =>
      Boolean(d) &&
      !isRestrictedJsonRecord(d, SAFE_DELETE_ADULT_PRUNE) &&
      !(typeof d.scopeRef === 'string' && scope.adultSubjectIds.has(d.scopeRef)),
  );
  if (doc.novel && typeof doc.novel === 'object')
    next.novel = {
      ...doc.novel,
      ...(chSplit.kept ? { chapters: chSplit.kept } : {}),
      ...(decSplit.kept ? { story_decisions: decSplit.kept } : {}),
    };
  const cardSplit = splitArrayByKeep(
    doc.asset_cards,
    (c: any) => !c || !scope.adultCardIds.has(String(c.id)),
  );
  if (cardSplit.kept) next.asset_cards = cardSplit.kept;
  const charSplit = splitArrayByKeep(
    doc.assets?.characters,
    (c: any) => !scope.adultCardIds.has(String(c?.id)),
  );
  const locSplit = splitArrayByKeep(
    doc.assets?.locations,
    (c: any) => !scope.adultCardIds.has(String(c?.id)),
  );
  const propSplit = splitArrayByKeep(
    doc.assets?.props,
    (c: any) => !scope.adultCardIds.has(String(c?.id)),
  );
  if (doc.assets && typeof doc.assets === 'object')
    next.assets = {
      ...doc.assets,
      ...(charSplit.kept ? { characters: charSplit.kept } : {}),
      ...(locSplit.kept ? { locations: locSplit.kept } : {}),
      ...(propSplit.kept ? { props: propSplit.kept } : {}),
    };
  const epSplit = splitArrayByKeep(
    doc.episode_outlines,
    (ep: any) => !ep || !scope.adultEpisodeIds.has(String(ep.id)),
  );
  if (epSplit.kept) next.episode_outlines = epSplit.kept;
  const removedRelNodes = new Set<string>();
  const relNodeSplit = splitArrayByKeep(doc.relationship_graph?.nodes, (n: any) => {
    const drop =
      !n ||
      scope.adultCardIds.has(String(n.assetCardId ?? '')) ||
      scope.adultCardIds.has(String(n.id ?? '')) ||
      isAdultOnlyAssetCard(n, scope.cardSchema) ||
      isRestrictedJsonRecord(n, SAFE_DELETE_ADULT_PRUNE);
    if (drop && typeof n?.id === 'string') removedRelNodes.add(n.id);
    return !drop;
  });
  const relEdgeSplit = splitArrayByKeep(
    doc.relationship_graph?.edges,
    (e: any) =>
      Boolean(e) &&
      !removedRelNodes.has(String(e.from ?? '')) &&
      !removedRelNodes.has(String(e.to ?? '')) &&
      !scope.adultCardIds.has(String(e.from ?? '')) &&
      !scope.adultCardIds.has(String(e.to ?? '')) &&
      !scope.adultCardIds.has(String(e.perspectiveCardId ?? '')) &&
      !isAdultOnlyAssetCard(e, scope.cardSchema) &&
      !isRestrictedJsonRecord(e, SAFE_DELETE_ADULT_PRUNE),
  );
  if (doc.relationship_graph && typeof doc.relationship_graph === 'object')
    next.relationship_graph = {
      ...doc.relationship_graph,
      ...(relNodeSplit.kept ? { nodes: relNodeSplit.kept } : {}),
      ...(relEdgeSplit.kept ? { edges: relEdgeSplit.kept } : {}),
    };
  const scNodeSplit = splitArrayByKeep(
    doc.scene_graph?.nodes,
    (s: any) => !scope.adultSceneIds.has(String(s?.id)),
  );
  const scEdgeSplit = splitArrayByKeep(
    doc.scene_graph?.edges,
    (e: any) =>
      !scope.adultSceneIds.has(String(e?.from)) && !scope.adultSceneIds.has(String(e?.to)),
  );
  const scLineSplit = splitArrayByKeep(
    doc.scene_graph?.lines,
    (l: any) =>
      !isAdultOnlyAssetCard(l, scope.cardSchema) &&
      !isRestrictedJsonRecord(l, SAFE_DELETE_ADULT_PRUNE),
  );
  if (doc.scene_graph && typeof doc.scene_graph === 'object')
    next.scene_graph = {
      ...doc.scene_graph,
      ...(scNodeSplit.kept ? { nodes: scNodeSplit.kept } : {}),
      ...(scEdgeSplit.kept ? { edges: scEdgeSplit.kept } : {}),
      ...(scLineSplit.kept ? { lines: scLineSplit.kept } : {}),
    };
  const keptPromiseIds = new Set<string>(),
    droppedPromiseIds = new Set<string>();
  const prSplit = splitArrayByKeep(doc.promise_registry?.promises, (pr: any) => {
    const drop =
      !pr ||
      isAdultOnlyAssetCard(pr, scope.cardSchema) ||
      isRestrictedJsonRecord(pr, SAFE_DELETE_ADULT_PRUNE) ||
      (typeof pr.plantedChapter === 'string' && isAdultEpisodeRef(pr.plantedChapter, scope)) ||
      (typeof pr.resolvedChapter === 'string' && isAdultEpisodeRef(pr.resolvedChapter, scope)) ||
      (typeof pr.deadlineEpisodeId === 'string' && isAdultEpisodeRef(pr.deadlineEpisodeId, scope));
    if (typeof pr?.id === 'string') (drop ? droppedPromiseIds : keptPromiseIds).add(pr.id);
    return !drop;
  });
  const keepPrSub = (item: any) =>
    Boolean(item) &&
    !isRestrictedJsonRecord(item, SAFE_DELETE_ADULT_PRUNE) &&
    !(item.promiseId && droppedPromiseIds.has(String(item.promiseId))) &&
    (keptPromiseIds.size === 0 || !item.promiseId || keptPromiseIds.has(String(item.promiseId))) &&
    !(typeof item.episodeId === 'string' && isAdultEpisodeRef(item.episodeId, scope)) &&
    !(
      typeof item.sceneRef === 'string' &&
      (scope.adultSceneIds.has(item.sceneRef) || isAdultEpisodeRef(item.sceneRef, scope))
    );
  const prBeatSplit = splitArrayByKeep(doc.promise_registry?.beats, keepPrSub);
  const prArrSplit = splitArrayByKeep(doc.promise_registry?.arrangements, keepPrSub);
  const prOccSplit = splitArrayByKeep(doc.promise_registry?.occurrences, keepPrSub);
  if (doc.promise_registry && typeof doc.promise_registry === 'object')
    next.promise_registry = {
      ...doc.promise_registry,
      ...(prSplit.kept ? { promises: prSplit.kept } : {}),
      ...(prBeatSplit.kept ? { beats: prBeatSplit.kept } : {}),
      ...(prArrSplit.kept ? { arrangements: prArrSplit.kept } : {}),
      ...(prOccSplit.kept ? { occurrences: prOccSplit.kept } : {}),
    };
  const infoSplit = splitArrayByKeep(
    doc.info_release_map?.entries,
    (e: any) =>
      Boolean(e) &&
      !isRestrictedJsonRecord(e, SAFE_DELETE_ADULT_PRUNE) &&
      !(typeof e.episodeId === 'string' && isAdultEpisodeRef(e.episodeId, scope)) &&
      !(typeof e.sceneRef === 'string' && scope.adultSceneIds.has(e.sceneRef)),
  );
  if (infoSplit.kept) next.info_release_map = { ...doc.info_release_map, entries: infoSplit.kept };
  const emoSplit = splitArrayByKeep(
    doc.emotion_curve?.points,
    (p: any) =>
      Boolean(p) &&
      !(
        typeof p.refId === 'string' &&
        (scope.adultSceneIds.has(p.refId) || isAdultEpisodeRef(p.refId, scope))
      ),
  );
  if (emoSplit.kept) next.emotion_curve = { ...doc.emotion_curve, points: emoSplit.kept };
  const arcBeatSplit = splitArrayByKeep(
    doc.arc_registry?.beats,
    (b: any) =>
      Boolean(b) &&
      !(typeof b.episodeId === 'string' && isAdultEpisodeRef(b.episodeId, scope)) &&
      !(
        typeof b.arcRef === 'string' &&
        b.arcRef.startsWith('growth:') &&
        scope.adultCardIds.has(b.arcRef.slice(7))
      ),
  );
  if (arcBeatSplit.kept) next.arc_registry = { ...doc.arc_registry, beats: arcBeatSplit.kept };
  const growthSplit = splitArrayByKeep(
    doc.growth_curve,
    (g: any) => !scope.adultCardIds.has(String(g?.character_id ?? '')),
  );
  if (growthSplit.kept) next.growth_curve = growthSplit.kept;
  const scriptSplit = splitArrayByKeep(
    doc.script?.scenes,
    (s: any) => !scope.adultSceneIds.has(String(s?.id)),
  );
  if (scriptSplit.kept) next.script = { ...doc.script, scenes: scriptSplit.kept };
  const sbSplit = splitArrayByKeep(
    doc.storyboard?.shots,
    (s: any) =>
      Boolean(s) &&
      !isRestrictedJsonRecord(s, SAFE_DELETE_ADULT_PRUNE) &&
      !(typeof s.image_url === 'string' && scope.isVisualAssetAdult(s.image_url)) &&
      !(
        typeof s.source_ref?.entity_id === 'string' &&
        scope.adultSubjectIds.has(s.source_ref.entity_id)
      ),
  );
  if (sbSplit.kept) next.storyboard = { ...doc.storyboard, shots: sbSplit.kept };
  return {
    scanDoc: next,
    hidden: {
      coverImage,
      novelChapters: chSplit.hidden,
      storyDecisions: decSplit.hidden,
      assetCards: cardSplit.hidden,
      assetChars: charSplit.hidden,
      assetLocs: locSplit.hidden,
      assetProps: propSplit.hidden,
      episodes: epSplit.hidden,
      relNodes: relNodeSplit.hidden,
      relEdges: relEdgeSplit.hidden,
      sceneNodes: scNodeSplit.hidden,
      sceneEdges: scEdgeSplit.hidden,
      sceneLines: scLineSplit.hidden,
      promises: prSplit.hidden,
      promiseBeats: prBeatSplit.hidden,
      promiseArrs: prArrSplit.hidden,
      promiseOccs: prOccSplit.hidden,
      infoEntries: infoSplit.hidden,
      emotionPoints: emoSplit.hidden,
      arcBeats: arcBeatSplit.hidden,
      growthCurves: growthSplit.hidden,
      scriptScenes: scriptSplit.hidden,
      storyboardShots: sbSplit.hidden,
    },
  };
}
const sanitizeDocForAllAgesDeleteScan = (
  doc: Record<string, any>,
  scope: SafeDeleteAdultScope,
): Record<string, any> => partitionDocForAllAgesDeleteScan(doc, scope).scanDoc;
function mergePreservedAdultEntriesIntoDoc(
  nextDoc: Record<string, any>,
  h: PreservedAdultDocSlices,
  target: DeleteTarget,
  reassignments?: DeleteCascadeOptions['reassignments'],
): void {
  const byId = (it: any): string | undefined =>
    typeof it?.id === 'string' && it.id ? it.id : undefined;
  const detachVol =
    <T extends Record<string, any>>(key: 'phase_ref' | 'volume_id') =>
    (item: T): T => {
      if (target.kind === 'volume' && item?.[key] === target.id) {
        if (reassignments?.fallbackPhaseId) (item as any)[key] = reassignments.fallbackPhaseId;
        else delete (item as any)[key];
      }
      return item;
    };
  const mergeNested = (
    parentKey: string,
    entries: Array<
      [string, HiddenArrayItem[], ((it: any) => string | undefined)?, ((it: any) => any)?]
    >,
  ) => {
    if (!entries.some(([, arr]) => arr.length > 0)) return;
    const obj: Record<string, any> = { ...(nextDoc[parentKey] ?? {}) };
    for (const [k, arr, gk, mf] of entries)
      if (arr.length > 0) obj[k] = mergeHiddenItems(obj[k], arr, gk, mf);
    nextDoc[parentKey] = obj;
  };
  if (h.coverImage && !nextDoc.meta?.cover_image)
    nextDoc.meta = { ...(nextDoc.meta ?? {}), cover_image: h.coverImage };
  mergeNested('novel', [
    ['chapters', h.novelChapters, byId, detachVol('volume_id')],
    ['story_decisions', h.storyDecisions, byId],
  ]);
  if (h.assetCards.length > 0)
    nextDoc.asset_cards = mergeHiddenItems(nextDoc.asset_cards, h.assetCards, byId);
  mergeNested('assets', [
    ['characters', h.assetChars, byId],
    ['locations', h.assetLocs, byId],
    ['props', h.assetProps, byId],
  ]);
  if (h.episodes.length > 0)
    nextDoc.episode_outlines = mergeHiddenItems(
      nextDoc.episode_outlines,
      h.episodes,
      byId,
      detachVol('phase_ref'),
    );
  mergeNested('relationship_graph', [
    ['nodes', h.relNodes, byId],
    ['edges', h.relEdges, byId],
  ]);
  mergeNested('scene_graph', [
    ['nodes', h.sceneNodes, byId],
    ['edges', h.sceneEdges, byId],
    ['lines', h.sceneLines, byId, detachVol('phase_ref')],
  ]);
  mergeNested('promise_registry', [
    ['promises', h.promises, byId],
    ['beats', h.promiseBeats, byId],
    ['arrangements', h.promiseArrs, byId],
    ['occurrences', h.promiseOccs, byId],
  ]);
  mergeNested('info_release_map', [['entries', h.infoEntries, byId]]);
  mergeNested('emotion_curve', [['points', h.emotionPoints]]);
  mergeNested('arc_registry', [['beats', h.arcBeats, byId]]);
  if (h.growthCurves.length > 0)
    nextDoc.growth_curve = mergeHiddenItems(nextDoc.growth_curve, h.growthCurves, (g: any) =>
      typeof g?.character_id === 'string' ? g.character_id : undefined,
    );
  mergeNested('script', [['scenes', h.scriptScenes, byId]]);
  mergeNested('storyboard', [['shots', h.storyboardShots, byId]]);
}

async function collectDeleteAnalysisSignals(
  projectPath: string,
  projectId: string,
  doc: Record<string, any>,
  target: DeleteTarget,
  options?: {
    confirmUnlockLocked?: boolean;
    allowNonLatestChapterRemove?: boolean;
    adultScope?: SafeDeleteAdultScope;
  },
) {
  const adultScope = options?.adultScope;
  const chapterHasProse: Record<string, boolean> = {};
  for (const ch of doc.novel?.chapters ?? []) {
    const sections = Array.isArray(ch.sections) ? ch.sections : [];
    const defaultRel = `chapters/${ch.id}.md`;
    const candidateFiles =
      sections.length > 0
        ? sections.map((s: any) => String(s.content_file ?? s.contentFile ?? defaultRel))
        : [defaultRel];
    let hasLanded = typeof ch.word_count === 'number' && ch.word_count > 0;
    for (const rel of candidateFiles) {
      try {
        const abs = path.join(projectPath, rel);
        assertWithinProject(projectPath, abs);
        if (fs.existsSync(abs) && fs.statSync(abs).size > 0) {
          hasLanded = true;
          break;
        }
      } catch {
        /* ignore invalid section path */
      }
    }
    chapterHasProse[ch.id] = hasLanded;
  }

  let workbenchDrafts: Array<{
    id: string;
    entityId?: string;
    targetEpisodeId?: string;
    status?: string;
  }> = [];
  try {
    workbenchDrafts = summarizeWorkbenchDraftsForRadar(projectPath, {
      limit: 500,
      includeExcluded: true,
    })
      .filter(
        (d) =>
          !adultScope ||
          !isRestrictedJsonRecord(d as unknown as Record<string, unknown>, SAFE_DELETE_ADULT_PRUNE),
      )
      .map((d) => ({ id: d.draftId, status: d.status }));
  } catch {
    /* ignore missing pi-durable store */
  }

  const deepInquiryRuns: Array<{ id: string; topic?: string; status?: string }> = [];
  try {
    const inquiryDb = path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'inquiry', 'inquiry.sqlite');
    const legacyInquiryDb = path.join(
      projectPath,
      LEGACY_WORKSPACE_DIRECTORY_NAME,
      'inquiry',
      'inquiry.sqlite',
    );
    if (fs.existsSync(inquiryDb) || fs.existsSync(legacyInquiryDb)) {
      const [inqMod, { listDeepReadingSessions }, { withExistingDeepInquiryStoreReadonly }] =
        await Promise.all([
          import('../runtime/deepInquiry/inquiryGraphV20'),
          import('../runtime/deepInquiry/readingEngine'),
          import('../runtime/deepInquiry/sqliteStore'),
        ]);
      let runs = inqMod.listInquiryRuns({ projectPath }).runs ?? [];
      let sessions = listDeepReadingSessions({ projectPath }).sessions ?? [];
      if (adultScope) {
        const inqScope = inqMod.collectDeepInquiryAdultScope(projectPath);
        const filtered = withExistingDeepInquiryStoreReadonly(
          projectPath,
          (store) => ({
            runs: runs.filter(
              (run) => !inqMod.isDeepInquiryRunAdultRestricted(store, run, inqScope),
            ),
            sessions: sessions.filter((s) => !isReadingSessionAdult(store, s, inqMod, inqScope)),
          }),
          { runs: [], sessions: [] },
        );
        runs = filtered.runs;
        sessions = filtered.sessions;
      }
      for (const run of runs) {
        const anyRun = run as unknown as Record<string, unknown>;
        deepInquiryRuns.push({
          id: run.runId,
          topic:
            typeof anyRun.title === 'string'
              ? anyRun.title
              : typeof anyRun.topic === 'string'
                ? anyRun.topic
                : undefined,
          status: run.status,
        });
      }
      for (const session of sessions)
        deepInquiryRuns.push({
          id: session.sessionId,
          topic: session.title,
          status: session.status,
        });
    }
  } catch {
    /* ignore unreadable inquiry store */
  }

  const visualAssetUsageCount: Record<string, number> = {};
  const visualAssetAliases: string[] = [];
  const { state: studioState } = readStudioStateRaw(projectPath);
  if (studioState) {
    for (const media of studioState.media) {
      if ((media as { deletedAt?: string }).deletedAt) continue;
      if (
        adultScope &&
        (adultScope.isVisualAssetAdult(media.assetId) ||
          adultScope.isVisualAssetAdult(media.relativePath))
      )
        continue;
      const uses = (studioState.uses ?? []).filter(
        (u) =>
          u.assetId === media.assetId &&
          (!adultScope || !adultScope.adultSubjectIds.has(u.target.subjectId)),
      ).length;
      visualAssetUsageCount[media.assetId] = Math.max(1, uses);
      visualAssetUsageCount[media.relativePath] = Math.max(1, uses);
      if (
        target.kind === 'visual_asset' &&
        (media.assetId === target.id || media.relativePath === target.id)
      ) {
        if (!visualAssetAliases.includes(media.assetId)) visualAssetAliases.push(media.assetId);
        if (!visualAssetAliases.includes(media.relativePath))
          visualAssetAliases.push(media.relativePath);
      }
    }
  }
  if (projectId) {
    try {
      if (
        target.kind === 'visual_asset' &&
        !(adultScope && adultScope.isVisualAssetAdult(target.id))
      ) {
        const regAsset =
          getVisualAsset(projectId, target.id) ??
          findVisualAssetByRelativePath(projectId, target.id);
        if (
          regAsset &&
          !(
            adultScope &&
            (regAsset.rail === 'adult_only' || isRestrictedAdultRelativePath(regAsset.relativePath))
          )
        ) {
          if (!visualAssetAliases.includes(regAsset.assetId))
            visualAssetAliases.push(regAsset.assetId);
          if (!visualAssetAliases.includes(regAsset.relativePath))
            visualAssetAliases.push(regAsset.relativePath);
          const backlinks = listBacklinksForAsset(projectId, regAsset.assetId).filter(
            (u) => !adultScope || !adultScope.adultSubjectIds.has(u.subjectId),
          );
          const count = Math.max(1, backlinks.length);
          visualAssetUsageCount[target.id] = Math.max(visualAssetUsageCount[target.id] ?? 0, count);
          visualAssetUsageCount[regAsset.assetId] = Math.max(
            visualAssetUsageCount[regAsset.assetId] ?? 0,
            count,
          );
          visualAssetUsageCount[regAsset.relativePath] = Math.max(
            visualAssetUsageCount[regAsset.relativePath] ?? 0,
            count,
          );
        } else if (!regAsset) {
          const directBacklinks = listBacklinksForAsset(projectId, target.id).filter(
            (u) => !adultScope || !adultScope.adultSubjectIds.has(u.subjectId),
          );
          if (directBacklinks.length > 0) {
            visualAssetUsageCount[target.id] = Math.max(
              visualAssetUsageCount[target.id] ?? 0,
              directBacklinks.length,
            );
          }
        }
      }
    } catch {
      /* ignore unreadable visual registry during impact scan */
    }
  }

  if (
    target.kind === 'visual_asset' &&
    !visualAssetUsageCount[target.id] &&
    !(adultScope && adultScope.isVisualAssetAdult(target.id))
  ) {
    const candidateRelPaths = [target.id];
    const normTarget = target.id.replace(/\\/g, '/').replace(/^\/+/, '');
    if (normTarget.startsWith('assets/')) candidateRelPaths.push(`maps/${normTarget}`);
    for (const relCandidate of candidateRelPaths) {
      try {
        if (adultScope && adultScope.isVisualAssetAdult(relCandidate)) continue;
        const maybeAbs = path.join(projectPath, relCandidate);
        assertWithinProject(projectPath, maybeAbs);
        if (fs.existsSync(maybeAbs) && fs.statSync(maybeAbs).isFile()) {
          visualAssetUsageCount[target.id] = 1;
          break;
        }
      } catch {
        /* ignore non-path visual asset id */
      }
    }
  }

  const materials: Array<{ id: string; title?: string; linkedIds?: string[] }> = [];
  const proseMentions: Array<{
    chapterId: string;
    chapterSortOrder?: number;
    mentionCount: number;
    excerpt?: string;
  }> = [];

  if (projectId) {
    try {
      const db = getDb();
      if (hasSqliteTable(db, 'closure_material')) {
        const cols = (
          db.prepare('PRAGMA table_info(closure_material)').all() as Array<{ name: string }>
        ).map((c) => c.name);
        const hasScope = cols.includes('rating_scope');
        const rows = db
          .prepare(
            `SELECT material_id, name, source_path${hasScope ? ', rating_scope' : ''} FROM closure_material WHERE project_id = ?${adultScope && hasScope ? " AND rating_scope = 'general'" : ''}`,
          )
          .all(projectId) as Array<{
          material_id: string;
          name?: string;
          source_path?: string;
          rating_scope?: string;
        }>;
        for (const r of rows) {
          if (
            adultScope &&
            (adultScope.adultMaterialIds.has(r.material_id) ||
              r.rating_scope === 'adult_only' ||
              (r.source_path && isRestrictedAdultRelativePath(r.source_path)))
          ) {
            continue;
          }
          materials.push({ id: r.material_id, title: r.name });
        }
      }
      if (target.kind === 'setting_card' && hasSqliteTable(db, 'closure_mention')) {
        const mentionRows = db
          .prepare(
            `SELECT episode_id, SUM(CASE WHEN coarse_count > 0 THEN coarse_count ELSE 1 END) AS cnt
           FROM closure_mention WHERE project_id = ? AND (entry_id = ? OR entry_id = ?) GROUP BY episode_id`,
          )
          .all(projectId, target.id, `${projectId}:${target.id}`) as Array<{
          episode_id: string;
          cnt: number;
        }>;
        for (const m of mentionRows) {
          if (m.cnt > 0 && (!adultScope || !isAdultEpisodeRef(m.episode_id, adultScope))) {
            proseMentions.push({ chapterId: m.episode_id, mentionCount: m.cnt });
          }
        }
      }
    } catch {
      /* ignore db read errors during impact scan */
    }
  }

  const basisRevision =
    typeof doc.meta?.version === 'number'
      ? `v${doc.meta.version}`
      : sha256Hex(JSON.stringify(doc.meta ?? {})).slice(0, 12);

  return {
    basisRevision,
    chapterHasProse,
    workbenchDrafts,
    deepInquiryRuns,
    visualAssetUsageCount,
    ...(visualAssetAliases.length > 0 ? { visualAssetAliases } : {}),
    materials,
    proseMentions,
    confirmUnlockLocked: options?.confirmUnlockLocked,
    allowNonLatestChapterRemove: options?.allowNonLatestChapterRemove,
  };
}

function bindExplicitEpisodeRefsBeforeShift(doc: Record<string, any>): void {
  const chapters = Array.isArray(doc.novel?.chapters) ? doc.novel.chapters : [];
  const outlines = Array.isArray(doc.episode_outlines) ? doc.episode_outlines : [];
  if (chapters.length === 0 || outlines.length === 0) return;
  for (const ch of chapters) {
    if (Array.isArray(ch.episodeRefs) && ch.episodeRefs.length > 0) continue;
    const matched = outlines.find((ep: any) => ep && ep.index === ch.sort_order);
    if (matched && typeof matched.id === 'string') {
      ch.episodeRefs = [matched.id];
    }
  }
}

function updateChapterFrontmatterOrderIfPresent(
  projectPath: string,
  chapter: Record<string, any>,
  trashOpDir?: string,
  backedUpFiles?: TrashBackedUpFile[],
): void {
  const sections = Array.isArray(chapter.sections) ? chapter.sections : [];
  const relFiles =
    sections.length > 0
      ? sections.map((s: any) =>
          String(s.content_file ?? s.contentFile ?? `chapters/${chapter.id}.md`),
        )
      : [`chapters/${chapter.id}.md`];
  for (const rel of relFiles) {
    try {
      const abs = path.join(projectPath, rel);
      assertWithinProject(projectPath, abs);
      if (!fs.existsSync(abs)) continue;
      const content = fs.readFileSync(abs, 'utf8');
      if (typeof chapter.sort_order !== 'number' || !Number.isInteger(chapter.sort_order)) continue;
      const nextContent = updateFrontmatterOrderIfPresent(content, chapter.sort_order);
      if (nextContent !== content) {
        if (trashOpDir && backedUpFiles) {
          backupFileIntoTrash(projectPath, trashOpDir, rel, backedUpFiles);
        }
        registerSelfWrite(abs);
        atomicWriteFileSync(abs, nextContent);
      }
    } catch {
      // ignore optional frontmatter sync failures
    }
  }
}

function backupFileIntoTrash(
  projectPath: string,
  trashOpDir: string,
  relativePath: string,
  backedUpFiles: TrashBackedUpFile[],
): void {
  const normalizedRel = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalizedRel || backedUpFiles.some((f) => f.relativePath === normalizedRel)) return;
  const absTarget = path.join(projectPath, normalizedRel);
  assertWithinProject(projectPath, absTarget);
  const backupRel = `files/${normalizedRel}`;
  const absBackup = path.join(trashOpDir, backupRel);
  if (!fs.existsSync(absTarget) || !fs.statSync(absTarget).isFile()) {
    backedUpFiles.push({
      relativePath: normalizedRel,
      backupFile: backupRel,
      existed: false,
    });
    return;
  }
  const bytes = fs.readFileSync(absTarget);
  fs.mkdirSync(path.dirname(absBackup), { recursive: true });
  atomicWriteFileSync(absBackup, bytes);
  backedUpFiles.push({
    relativePath: normalizedRel,
    backupFile: backupRel,
    existed: true,
    sha256: sha256Hex(bytes),
  });
}

function applyAtlasDeltasOnDisk(
  projectPath: string,
  projectId: string,
  opId: string,
  deltas: AtlasDelta[],
): boolean {
  if (!projectId || deltas.length === 0) return false;
  const { workspace } = readAtlasWorkspaceFromDisk(projectPath, projectId);
  if (!workspace) return false;
  const command = makeAtlasCommand(
    workspace,
    {
      operationId: `del_${opId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48)}`,
      projectId,
      actor: { kind: 'author', id: 'author-safe-delete' },
    },
    deltas,
    'design_revision',
  );
  const applied = applyAtlasCommand(workspace, command);
  if (applied.receipt.status !== 'applied') return false;
  const atlasPath = path.join(projectPath, 'maps', 'atlas.json');
  assertWithinProject(projectPath, atlasPath);
  fs.mkdirSync(path.dirname(atlasPath), { recursive: true });
  snapshotToLocalHistory(projectPath, atlasPath, undefined, { force: true });
  registerSelfWrite(atlasPath);
  atomicWriteFileSync(atlasPath, serializeAtlasDocument(applied.workspace));
  notifyUI({
    type: 'file:changed',
    projectPath,
    path: 'maps/atlas.json',
    paths: ['maps/atlas.json'],
  });
  return true;
}

/**
 * Wave 8B: Selective history rollback of `intent === 'story_change'` entries in `maps/atlas.json`
 * whose `eventRef.payload.episodeId` (or `chapterId`) matches the rolled-back/deleted set,
 * using pure `undoAtlasCommand` so subsequent chapters and author hand-drawn edits are NEVER clobbered.
 */
function rollbackAtlasStoryChangesOnDisk(input: {
  projectPath: string;
  projectId: string;
  opId: string;
  targetIds: ReadonlySet<string>;
  chapterId?: string;
  removedRefs: string[];
  updatedRefs: string[];
}): AtlasSelectiveRollbackSummary {
  const empty: AtlasSelectiveRollbackSummary = {
    undoneOperationIds: [],
    skippedConflictOperationIds: [],
    removedCandidateObjectIds: [],
  };
  if (!input.projectId || input.targetIds.size === 0) return empty;
  const { workspace: initialWorkspace } = readAtlasWorkspaceFromDisk(
    input.projectPath,
    input.projectId,
  );
  if (!initialWorkspace) return empty;

  let currentWorkspace = initialWorkspace;
  const safeOpId = input.opId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40);
  const undoneOperationIds: string[] = [];
  const skippedConflictOperationIds: string[] = [];
  const removedCandidateObjectIds: string[] = [];

  // Pass 1: Selective reverse-chronological undo of active `story_change` history entries.
  const matchedEntries = findActiveAtlasStoryChangeEntriesForTargets(
    currentWorkspace,
    input.targetIds,
  );
  for (let idx = 0; idx < matchedEntries.length; idx += 1) {
    const entry = matchedEntries[idx]!;
    const undoRes = undoAtlasCommand(
      currentWorkspace,
      entry.operationId,
      {
        operationId: `rb_undo_${safeOpId}_${idx}`,
        projectId: input.projectId,
        baseRevision: currentWorkspace.revision,
        actor: { kind: 'author', id: 'author-safe-delete' },
      },
      { check: () => [] },
    );
    if (undoRes.receipt.status === 'applied') {
      currentWorkspace = undoRes.workspace;
      undoneOperationIds.push(entry.operationId);
      input.updatedRefs.push(`atlas.history.undo:${entry.operationId}`);
    } else {
      skippedConflictOperationIds.push(entry.operationId);
      getLogger().warn(
        {
          projectPath: input.projectPath,
          opId: input.opId,
          targetOperationId: entry.operationId,
          status: undoRes.receipt.status,
          diagnostics: undoRes.receipt.diagnostics,
        },
        'safeDelete: selective undoAtlasCommand skipped to preserve subsequent chapter or hand-drawn edits',
      );
    }
  }

  // Pass 2: Clean remaining candidate objects tied directly to the rolled-back chapter/episode
  // via bottom-up FK-safe cascade (skipping author-locked or layer-locked items).
  let candidateIdx = 0;
  for (const objId of Object.keys(currentWorkspace.objects)) {
    const obj = currentWorkspace.objects[objId];
    if (!obj) continue;
    if (obj.adoption !== 'candidate') continue;
    const anyObj = obj as unknown as Record<string, unknown>;
    const matchesLegacySource =
      (input.chapterId !== undefined && anyObj.sourceChapterId === input.chapterId) ||
      (typeof anyObj.sourceEpisodeId === 'string' && input.targetIds.has(anyObj.sourceEpisodeId));
    const matchesCandidateEvent =
      obj.eventRef !== undefined &&
      extractAtlasHistoryEpisodeIds({
        historyId: obj.objectId,
        operationId: obj.objectId,
        revision: 0,
        actor: { id: 'author', kind: 'author' },
        intent: 'candidate',
        deltas: [],
        eventRef: obj.eventRef,
      }).some((id) => input.targetIds.has(id));
    if (!matchesLegacySource && !matchesCandidateEvent) continue;

    const plan = planAtlasCascadeDeleteDeltas(currentWorkspace, {
      kind: 'atlas_entity',
      collection: 'objects',
      id: objId,
    });
    if (plan.blockedByLocks.length > 0 || plan.deltas.length === 0) continue;
    const cmd = makeAtlasCommand(
      currentWorkspace,
      {
        operationId: `rb_cand_${safeOpId}_${candidateIdx++}`,
        projectId: input.projectId,
        actor: { kind: 'author', id: 'author-safe-delete' },
      },
      plan.deltas,
      'design_revision',
    );
    const applied = applyAtlasCommand(currentWorkspace, cmd);
    if (applied.receipt.status === 'applied') {
      currentWorkspace = applied.workspace;
      removedCandidateObjectIds.push(objId);
      input.removedRefs.push(`atlas.objects.${objId}`);
    }
  }

  if (currentWorkspace.revision !== initialWorkspace.revision) {
    const atlasPath = path.join(input.projectPath, 'maps', 'atlas.json');
    assertWithinProject(input.projectPath, atlasPath);
    fs.mkdirSync(path.dirname(atlasPath), { recursive: true });
    snapshotToLocalHistory(input.projectPath, atlasPath, undefined, { force: true });
    registerSelfWrite(atlasPath);
    atomicWriteFileSync(atlasPath, serializeAtlasDocument(currentWorkspace));
    notifyUI({
      type: 'file:changed',
      projectPath: input.projectPath,
      path: 'maps/atlas.json',
      paths: ['maps/atlas.json'],
    });
  }

  return {
    undoneOperationIds,
    skippedConflictOperationIds,
    removedCandidateObjectIds,
  };
}

interface CustomDeltaRowWithRowid extends Record<string, unknown> {
  _rowid: number;
  id: string;
  project_id: string;
  table_id: string;
  row_id: string;
  story_time: number;
  chapter_id: string | null;
  episode_id: string | null;
  op_json: string | null;
  before_json: string | null;
  after_json: string | null;
  source: string;
  created_at: string;
}

interface StoredDeltaOpEnvelope {
  ops?: unknown;
  schemaVersion?: unknown;
  changes?: unknown;
  generation?: unknown;
  beforeDef?: unknown;
  afterDef?: unknown;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseCustomSnapshotRows(raw: string | null | undefined): CustomTableRow[] | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'null') return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!Array.isArray(parsed)) return null;
    const rows: CustomTableRow[] = [];
    for (const item of parsed) {
      if (
        !isPlainRecord(item) ||
        typeof item.rowKey !== 'string' ||
        item.rowKey.trim().length === 0 ||
        !isPlainRecord(item.values)
      ) {
        return null;
      }
      rows.push({
        rowKey: item.rowKey,
        values: structuredClone(item.values),
      });
    }
    return rows;
  } catch {
    return null;
  }
}

function parseDeltaEnvelope(raw: string | null | undefined): StoredDeltaOpEnvelope | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) return { ops: parsed };
    if (isPlainRecord(parsed)) return parsed as StoredDeltaOpEnvelope;
    return null;
  } catch {
    return null;
  }
}

function persistCustomTableRowsInTx(
  db: ReturnType<typeof getDb>,
  projectId: string,
  tableId: string,
  rows: readonly CustomTableRow[],
  nowIso: string,
): void {
  const existingOrderRows = db
    .prepare(
      `SELECT row_id, sort_order
       FROM closure_world_custom_row
       WHERE project_id = ? AND table_id = ?`,
    )
    .all(projectId, tableId) as Array<{ row_id: string; sort_order: number }>;

  const orderMap = new Map<string, number>();
  let nextSortOrder = 0;
  for (const existing of existingOrderRows) {
    orderMap.set(existing.row_id, existing.sort_order);
    if (existing.sort_order >= nextSortOrder) {
      nextSortOrder = existing.sort_order + 1;
    }
  }

  const upsertRowStmt = db.prepare(
    `INSERT INTO closure_world_custom_row (project_id, table_id, row_id, data_json, sort_order, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(project_id, table_id, row_id) DO UPDATE SET
       data_json = excluded.data_json,
       sort_order = excluded.sort_order,
       updated_at = excluded.updated_at`,
  );
  const delRowStmt = db.prepare(
    'DELETE FROM closure_world_custom_row WHERE project_id = ? AND table_id = ? AND row_id = ?',
  );

  const keepKeys = new Set<string>();
  for (const row of rows) {
    keepKeys.add(row.rowKey);
    const sortOrder = orderMap.get(row.rowKey) ?? nextSortOrder++;
    upsertRowStmt.run(
      projectId,
      tableId,
      row.rowKey,
      JSON.stringify(row.values),
      sortOrder,
      nowIso,
    );
  }
  for (const existing of existingOrderRows) {
    if (!keepKeys.has(existing.row_id)) {
      delRowStmt.run(projectId, tableId, existing.row_id);
    }
  }
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((k) => record[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(',')}}`;
}

function parseCustomTableDefFromUnknown(raw: unknown): CustomWorldTableDef | null {
  if (!isPlainRecord(raw)) return null;
  const parsed = customWorldTableDefSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function normalizeCustomTableDefSignature(def: CustomWorldTableDef): string {
  const { updatedAt: _ignoredUpdatedAt, ...rest } = def;
  return canonicalJson(rest);
}

function normalizeCustomRowsSignature(rows: readonly CustomTableRow[]): string {
  const sorted = [...rows].sort((a, b) => (a.rowKey < b.rowKey ? -1 : a.rowKey > b.rowKey ? 1 : 0));
  return canonicalJson(sorted.map((r) => ({ rowKey: r.rowKey, values: r.values })));
}

function defaultCustomColumnValue(col: CustomColumnDef): unknown {
  if (col.defaultValue !== undefined) return structuredClone(col.defaultValue);
  switch (col.type) {
    case 'number':
      if (col.min !== undefined) return col.min;
      if (col.max !== undefined && col.max < 0) return col.max;
      return 0;
    case 'currency':
      return col.min ?? 0;
    case 'cooldown_timer':
      return Math.max(0, col.min ?? 0);
    case 'bounded_meter':
      return col.max ?? col.min ?? 0;
    case 'level_progress':
      return col.levelColRef
        ? 0
        : {
            level: 1,
            exp: 0,
            ...(col.levelThresholds?.[0] ? { nextLevelExp: col.levelThresholds[0] } : {}),
          };
    case 'enum':
      return col.enumValues?.[0] ?? '';
    case 'text':
      return '';
    case 'tag_list':
      return [];
    case 'computed_formula':
      return 0;
  }
}

function buildRestoredRowForLiveSchema(
  rawValues: Readonly<Record<string, unknown>>,
  liveDef: CustomWorldTableDef | null,
): Record<string, unknown> {
  if (!liveDef) return structuredClone(rawValues) as Record<string, unknown>;
  const conformed: Record<string, unknown> = {};
  for (const col of liveDef.columns) {
    if (Object.hasOwn(rawValues, col.key) && rawValues[col.key] !== undefined) {
      conformed[col.key] = structuredClone(rawValues[col.key]);
    } else if (col.type !== 'computed_formula') {
      conformed[col.key] = defaultCustomColumnValue(col);
    }
  }
  return conformed;
}

function collectFormulaReferencedLiveColumns(
  def: CustomWorldTableDef,
  liveColMap: ReadonlyMap<string, CustomColumnDef>,
): CustomColumnDef[] {
  const seen = new Set<string>();
  const referenced: CustomColumnDef[] = [];
  for (const col of def.columns) {
    if (col.type !== 'computed_formula' || !col.formula || !col.formula.trim()) continue;
    try {
      for (const dep of extractFormulaDependencies(col.formula)) {
        if (seen.has(dep)) continue;
        const depCol = liveColMap.get(dep);
        if (depCol && depCol.type !== 'computed_formula') {
          seen.add(dep);
          referenced.push(depCol);
        }
      }
    } catch {
      // Invalid formula syntax will be reported by applyCustomTableMutation.
    }
  }
  return referenced;
}

function hasFormulaEvaluationViolation(violations: readonly TableMutationViolation[]): boolean {
  return violations.some(
    (v) =>
      v.code === 'FORMULA_EVAL_ERROR' ||
      v.code === 'MISSING_FORMULA' ||
      v.code === 'INVALID_FORMULA' ||
      v.code === 'CIRCULAR_FORMULA',
  );
}

function tryReplayLaterCustomTableDeltas(input: {
  hasTableCatalog: boolean;
  currentTableDef: CustomWorldTableDef | null;
  currentDbRows: readonly CustomTableRow[] | null;
  priorDeltasAsc: readonly CustomDeltaRowWithRowid[];
  windowDeltasAsc: readonly CustomDeltaRowWithRowid[];
  targetDeltasAsc: readonly CustomDeltaRowWithRowid[];
  laterSurvivingDeltasAsc: readonly CustomDeltaRowWithRowid[];
}): {
  finalDef: CustomWorldTableDef;
  finalRows: CustomTableRow[];
  updatedLaterDeltas: Array<{
    id: string;
    opJson: string;
    beforeJson: string;
    afterJson: string;
  }>;
} | null {
  const firstTarget = input.targetDeltasAsc[0];
  if (!firstTarget) return null;
  if (
    input.windowDeltasAsc.length === 0 ||
    String(input.windowDeltasAsc[0]!.id) !== String(firstTarget.id)
  ) {
    return null;
  }
  if (input.currentDbRows === null) return null;
  if (input.hasTableCatalog && !input.currentTableDef) return null;

  const baseRows = parseCustomSnapshotRows(firstTarget.before_json);
  if (baseRows === null) return null;

  let baseDef: CustomWorldTableDef | null = null;
  const firstTargetEnv = parseDeltaEnvelope(firstTarget.op_json);
  if (firstTargetEnv && firstTargetEnv.beforeDef !== undefined) {
    baseDef = parseCustomTableDefFromUnknown(firstTargetEnv.beforeDef);
    if (!baseDef) return null;
  }
  if (!baseDef && input.priorDeltasAsc.length > 0) {
    const lastPrior = input.priorDeltasAsc[input.priorDeltasAsc.length - 1]!;
    const lastPriorEnv = parseDeltaEnvelope(lastPrior.op_json);
    if (lastPriorEnv && lastPriorEnv.afterDef !== undefined) {
      baseDef = parseCustomTableDefFromUnknown(lastPriorEnv.afterDef);
      if (!baseDef) return null;
    }
  }
  if (!baseDef && input.currentTableDef) {
    const hasSchemaUpgrade = input.windowDeltasAsc.some((d) => {
      const env = parseDeltaEnvelope(d.op_json);
      if (!env || !Array.isArray(env.ops)) return false;
      return env.ops.some((op) => isPlainRecord(op) && op.op === 'upgrade_schema');
    });
    if (!hasSchemaUpgrade) {
      baseDef = input.currentTableDef;
    }
  }
  if (!baseDef) return null;

  // Strict delta-chain continuity verification before Tier 1 replay:
  // `upsertCustomWorldTable` (Table Designer / `world_table_define`) writes directly to
  // `closure_world_custom_table` / `closure_world_custom_row` without appending a delta.
  // Any discontinuity between adjacent window deltas or between the last delta and live DB
  // state MUST abort Tier 1 and fall back to Tier 2 so out-of-band columns/rows/inlineRender
  // are never overwritten.
  let prevAfterRows: CustomTableRow[] | null = null;
  let prevEffectiveAfterDef: CustomWorldTableDef = baseDef;

  for (let i = 0; i < input.windowDeltasAsc.length; i++) {
    const delta = input.windowDeltasAsc[i]!;
    const beforeRows = parseCustomSnapshotRows(delta.before_json);
    const afterRows = parseCustomSnapshotRows(delta.after_json);
    if (beforeRows === null || afterRows === null) return null;

    const env = parseDeltaEnvelope(delta.op_json);
    const hasExplicitBeforeDef = Boolean(env && env.beforeDef !== undefined);
    const hasExplicitAfterDef = Boolean(env && env.afterDef !== undefined);
    const beforeDef = hasExplicitBeforeDef ? parseCustomTableDefFromUnknown(env!.beforeDef) : null;
    const afterDef = hasExplicitAfterDef ? parseCustomTableDefFromUnknown(env!.afterDef) : null;
    if ((hasExplicitBeforeDef && !beforeDef) || (hasExplicitAfterDef && !afterDef)) {
      return null;
    }

    const hasSchemaUpgrade = Boolean(
      env &&
        Array.isArray(env.ops) &&
        env.ops.some((op) => isPlainRecord(op) && op.op === 'upgrade_schema'),
    );

    if (i > 0) {
      if (
        normalizeCustomRowsSignature(prevAfterRows!) !== normalizeCustomRowsSignature(beforeRows)
      ) {
        return null;
      }
      if (
        beforeDef &&
        normalizeCustomTableDefSignature(prevEffectiveAfterDef) !==
          normalizeCustomTableDefSignature(beforeDef)
      ) {
        return null;
      }
    }

    const effectiveBeforeDef = beforeDef ?? prevEffectiveAfterDef;
    let effectiveAfterDef: CustomWorldTableDef;
    if (afterDef) {
      if (
        !hasSchemaUpgrade &&
        normalizeCustomTableDefSignature(effectiveBeforeDef) !==
          normalizeCustomTableDefSignature(afterDef)
      ) {
        return null;
      }
      effectiveAfterDef = afterDef;
    } else {
      if (hasSchemaUpgrade) {
        return null;
      }
      effectiveAfterDef = effectiveBeforeDef;
    }

    prevAfterRows = afterRows;
    prevEffectiveAfterDef = effectiveAfterDef;
  }

  if (
    !prevAfterRows ||
    normalizeCustomRowsSignature(prevAfterRows) !==
      normalizeCustomRowsSignature(input.currentDbRows)
  ) {
    return null;
  }
  if (
    input.currentTableDef &&
    normalizeCustomTableDefSignature(prevEffectiveAfterDef) !==
      normalizeCustomTableDefSignature(input.currentTableDef)
  ) {
    return null;
  }

  let workingDef: CustomWorldTableDef = structuredClone(baseDef);
  let workingRows: CustomTableRow[] = structuredClone(baseRows);
  const updatedLaterDeltas: Array<{
    id: string;
    opJson: string;
    beforeJson: string;
    afterJson: string;
  }> = [];

  for (const later of input.laterSurvivingDeltasAsc) {
    const env = parseDeltaEnvelope(later.op_json);
    if (!env || !Array.isArray(env.ops) || env.ops.length === 0) return null;
    const parsedOps: CustomTableOp[] = [];
    for (const rawOp of env.ops) {
      const validOp = customTableOpSchema.safeParse(rawOp);
      if (!validOp.success) return null;
      parsedOps.push(validOp.data);
    }

    const replayRes = applyCustomTableMutation(workingDef, workingRows, parsedOps, {
      dryRun: true,
      allowDebt: false,
      storyTime: Number(later.story_time),
      ...(typeof later.episode_id === 'string' && later.episode_id
        ? { episodeId: later.episode_id }
        : {}),
      ...(typeof env.generation === 'number' ? { generation: env.generation } : {}),
      deltaId: String(later.id),
      ...(typeof later.created_at === 'string' && later.created_at
        ? { createdAt: later.created_at }
        : {}),
    });
    if (!replayRes.ok) return null;

    const nextDef: CustomWorldTableDef = {
      ...replayRes.def,
      ...(typeof later.created_at === 'string' && later.created_at
        ? { updatedAt: later.created_at }
        : {}),
    };
    const nextEnvelope = {
      ops: parsedOps,
      schemaVersion: nextDef.schemaVersion,
      changes: replayRes.changes,
      ...(typeof env.generation === 'number' ? { generation: env.generation } : {}),
      beforeDef: workingDef,
      afterDef: nextDef,
    };
    updatedLaterDeltas.push({
      id: String(later.id),
      opJson: JSON.stringify(nextEnvelope),
      beforeJson: JSON.stringify(replayRes.previousRows),
      afterJson: JSON.stringify(replayRes.rows),
    });
    workingDef = nextDef;
    workingRows = replayRes.rows;
  }

  return {
    finalDef: workingDef,
    finalRows: workingRows,
    updatedLaterDeltas,
  };
}

function collectTouchedRowsAndColumns(deltas: readonly CustomDeltaRowWithRowid[]): {
  touchAllTable: boolean;
  touchedAllRows: Set<string>;
  touchedColsByRow: Map<string, Set<string>>;
} {
  let touchAllTable = false;
  const touchedAllRows = new Set<string>();
  const touchedColsByRow = new Map<string, Set<string>>();

  const markCell = (rowKey: string, column: string) => {
    if (!rowKey) return;
    if (column === '*') {
      touchedAllRows.add(rowKey);
      return;
    }
    let cols = touchedColsByRow.get(rowKey);
    if (!cols) {
      cols = new Set<string>();
      touchedColsByRow.set(rowKey, cols);
    }
    cols.add(column);
  };

  for (const delta of deltas) {
    let recordedAny = false;
    const env = parseDeltaEnvelope(delta.op_json);
    if (env && Array.isArray(env.changes)) {
      for (const ch of env.changes) {
        if (isPlainRecord(ch) && typeof ch.rowKey === 'string' && typeof ch.column === 'string') {
          markCell(ch.rowKey, ch.column);
          recordedAny = true;
        }
      }
    }
    if (env && Array.isArray(env.ops)) {
      for (const op of env.ops) {
        if (!isPlainRecord(op)) continue;
        if (op.op === 'upgrade_schema') {
          recordedAny = true;
          continue;
        }
        const rk = typeof op.rowKey === 'string' ? op.rowKey : undefined;
        if ((op.op === 'upsert_row' || op.op === 'remove_row') && rk) {
          touchedAllRows.add(rk);
          recordedAny = true;
        } else if (rk && typeof op.column === 'string') {
          markCell(rk, op.column);
          recordedAny = true;
        }
      }
    }

    const beforeSnap = parseCustomSnapshotRows(delta.before_json);
    const afterSnap = parseCustomSnapshotRows(delta.after_json);
    if (beforeSnap !== null && afterSnap !== null) {
      const beforeMap = new Map(beforeSnap.map((r) => [r.rowKey, r.values]));
      const afterMap = new Map(afterSnap.map((r) => [r.rowKey, r.values]));
      for (const [rk, afterVals] of afterMap) {
        const beforeVals = beforeMap.get(rk);
        if (!beforeVals) {
          touchedAllRows.add(rk);
          recordedAny = true;
          continue;
        }
        const colKeys = new Set([...Object.keys(beforeVals), ...Object.keys(afterVals)]);
        for (const col of colKeys) {
          if (JSON.stringify(beforeVals[col]) !== JSON.stringify(afterVals[col])) {
            markCell(rk, col);
            recordedAny = true;
          }
        }
      }
      for (const rk of beforeMap.keys()) {
        if (!afterMap.has(rk)) {
          touchedAllRows.add(rk);
          recordedAny = true;
        }
      }
    }

    if (!recordedAny) {
      const rowId = String(delta.row_id ?? '');
      if (rowId === '*') {
        touchAllTable = true;
      } else if (rowId) {
        touchedAllRows.add(rowId);
      }
    }
  }

  return { touchAllTable, touchedAllRows, touchedColsByRow };
}

/** Safe intermediate-chapter custom-table rollback via causal delta replay or selective undo. */
function rollbackIntermediateCustomWorldTableDeltasInTx(
  db: ReturnType<typeof getDb>,
  projectId: string,
  tableId: string,
  priorDeltasAsc: readonly CustomDeltaRowWithRowid[],
  windowDeltasAsc: readonly CustomDeltaRowWithRowid[],
  targetDeltasAsc: readonly CustomDeltaRowWithRowid[],
  laterSurvivingDeltasAsc: readonly CustomDeltaRowWithRowid[],
  nowIso: string,
): number {
  const delDeltaStmt = db.prepare(
    'DELETE FROM closure_world_custom_delta WHERE project_id = ? AND id = ?',
  );
  const deleteTargetDeltas = (): number => {
    let removed = 0;
    for (const td of targetDeltasAsc) {
      removed += delDeltaStmt.run(projectId, String(td.id)).changes;
    }
    return removed;
  };

  const hasTableCatalog = hasSqliteTable(db, 'closure_world_custom_table');
  let currentTableDef: CustomWorldTableDef | null = null;
  if (hasTableCatalog) {
    const tableRow = db
      .prepare(
        `SELECT schema_json FROM closure_world_custom_table
         WHERE project_id = ? AND table_id = ?`,
      )
      .get(projectId, tableId) as { schema_json: string } | undefined;
    if (!tableRow) {
      return deleteTargetDeltas();
    }
    try {
      const parsed = customWorldTableDefSchema.safeParse(JSON.parse(tableRow.schema_json));
      if (parsed.success) currentTableDef = parsed.data;
    } catch {
      // Proceed to selective fallback if schema_json cannot be parsed.
    }
  }

  const rawCurrentDbRows = db
    .prepare(
      `SELECT row_id, data_json, sort_order
       FROM closure_world_custom_row
       WHERE project_id = ? AND table_id = ?
       ORDER BY sort_order ASC, row_id ASC`,
    )
    .all(projectId, tableId) as Array<{ row_id: string; data_json: string; sort_order: number }>;

  let currentDbRowsValid = true;
  const currentDbRows: CustomTableRow[] = [];
  const currentRowsMap = new Map<string, Record<string, unknown>>();
  for (const row of rawCurrentDbRows) {
    try {
      const parsed = JSON.parse(row.data_json) as unknown;
      if (isPlainRecord(parsed)) {
        currentRowsMap.set(row.row_id, structuredClone(parsed));
        currentDbRows.push({ rowKey: row.row_id, values: structuredClone(parsed) });
      } else {
        currentDbRowsValid = false;
      }
    } catch {
      currentDbRowsValid = false;
      // Leave malformed rows untouched.
    }
  }

  // Tier 1: Exact causal replay of surviving later deltas on pre-target baseline
  // (only when the entire window delta chain is strictly continuous with current DB state).
  const replayed = tryReplayLaterCustomTableDeltas({
    hasTableCatalog,
    currentTableDef,
    currentDbRows: currentDbRowsValid ? currentDbRows : null,
    priorDeltasAsc,
    windowDeltasAsc,
    targetDeltasAsc,
    laterSurvivingDeltasAsc,
  });
  if (replayed) {
    if (hasTableCatalog) {
      db.prepare(
        `UPDATE closure_world_custom_table
         SET schema_json = ?, updated_at = ?
         WHERE project_id = ? AND table_id = ?`,
      ).run(JSON.stringify(replayed.finalDef), nowIso, projectId, tableId);
    }
    persistCustomTableRowsInTx(db, projectId, tableId, replayed.finalRows, nowIso);
    const updateDeltaStmt = db.prepare(
      `UPDATE closure_world_custom_delta
       SET op_json = ?, before_json = ?, after_json = ?
       WHERE project_id = ? AND id = ?`,
    );
    for (const updated of replayed.updatedLaterDeltas) {
      updateDeltaStmt.run(
        updated.opJson,
        updated.beforeJson,
        updated.afterJson,
        projectId,
        updated.id,
      );
    }
    return deleteTargetDeltas();
  }

  // Tier 2: Safe row/column-scoped selective undo preserving all later-chapter mutations,
  // live schema columns, and computed_formula integrity.
  const liveColumns = currentTableDef?.columns ?? null;
  const liveColKeys = liveColumns ? new Set(liveColumns.map((c) => c.key)) : null;
  const liveColMap = liveColumns ? new Map(liveColumns.map((c) => [c.key, c])) : null;

  const laterTouched = collectTouchedRowsAndColumns(laterSurvivingDeltasAsc);
  const isRowTouchedLater = (rowKey: string): boolean =>
    laterTouched.touchAllTable ||
    laterTouched.touchedAllRows.has(rowKey) ||
    (laterTouched.touchedColsByRow.get(rowKey)?.size ?? 0) > 0;
  const isCellTouchedLater = (rowKey: string, col: string): boolean =>
    laterTouched.touchAllTable ||
    laterTouched.touchedAllRows.has(rowKey) ||
    Boolean(laterTouched.touchedColsByRow.get(rowKey)?.has(col));

  for (let i = targetDeltasAsc.length - 1; i >= 0; i--) {
    const td = targetDeltasAsc[i]!;
    const beforeSnap = parseCustomSnapshotRows(td.before_json);
    const afterSnap = parseCustomSnapshotRows(td.after_json);
    if (beforeSnap !== null && afterSnap !== null) {
      const beforeMap = new Map(beforeSnap.map((r) => [r.rowKey, r.values]));
      const afterMap = new Map(afterSnap.map((r) => [r.rowKey, r.values]));

      for (const [rk, afterVals] of afterMap) {
        const beforeVals = beforeMap.get(rk);
        if (!beforeVals) {
          // Row inserted by deleted chapter: remove only if later chapters never touched it.
          if (!isRowTouchedLater(rk)) {
            currentRowsMap.delete(rk);
          }
          continue;
        }
        const curVals = currentRowsMap.get(rk);
        if (!curVals) continue;
        const cols = new Set([...Object.keys(beforeVals), ...Object.keys(afterVals)]);
        for (const col of cols) {
          if (JSON.stringify(beforeVals[col]) !== JSON.stringify(afterVals[col])) {
            if (!isCellTouchedLater(rk, col)) {
              if (Object.hasOwn(beforeVals, col) && beforeVals[col] !== undefined) {
                if (!liveColKeys || liveColKeys.has(col)) {
                  curVals[col] = structuredClone(beforeVals[col]);
                }
              } else if (!liveColKeys || !liveColKeys.has(col)) {
                delete curVals[col];
              }
            }
          }
        }
      }

      for (const [rk, beforeVals] of beforeMap) {
        if (!afterMap.has(rk) && !isRowTouchedLater(rk) && !currentRowsMap.has(rk)) {
          currentRowsMap.set(rk, buildRestoredRowForLiveSchema(beforeVals, currentTableDef));
        }
      }
      continue;
    }

    // Legacy single-row delta fallback (skip table-wide '*' to protect subsequent chapters).
    const legacyRowId = String(td.row_id ?? '');
    if (legacyRowId && legacyRowId !== '*' && !isRowTouchedLater(legacyRowId)) {
      const rawBefore = typeof td.before_json === 'string' ? td.before_json.trim() : '';
      if (!rawBefore || rawBefore === 'null') {
        currentRowsMap.delete(legacyRowId);
      } else {
        try {
          const parsedBefore = JSON.parse(rawBefore) as unknown;
          if (isPlainRecord(parsedBefore)) {
            const keys = Object.keys(parsedBefore);
            const isEnvelope =
              typeof parsedBefore.rowKey === 'string' &&
              isPlainRecord(parsedBefore.values) &&
              keys.every((k) => k === 'rowKey' || k === 'values');
            const targetKey = isEnvelope ? (parsedBefore.rowKey as string) : legacyRowId;
            const targetValues = isEnvelope
              ? (parsedBefore.values as Record<string, unknown>)
              : parsedBefore;
            if (!isRowTouchedLater(targetKey)) {
              currentRowsMap.set(
                targetKey,
                buildRestoredRowForLiveSchema(targetValues, currentTableDef),
              );
            }
          }
        } catch {
          // Ignore unparseable legacy before_json.
        }
      }
    }
  }

  let finalRows: CustomTableRow[] = [...currentRowsMap.entries()].map(([rowKey, values]) => ({
    rowKey,
    values,
  }));
  if (currentTableDef && currentTableDef.columns.some((c) => c.type === 'computed_formula')) {
    const formulaReferencedCols = collectFormulaReferencedLiveColumns(currentTableDef, liveColMap!);
    for (const row of finalRows) {
      for (const col of formulaReferencedCols) {
        if (!Object.hasOwn(row.values, col.key) || row.values[col.key] === undefined) {
          row.values[col.key] = defaultCustomColumnValue(col);
        }
      }
    }

    const recomputed = applyCustomTableMutation(currentTableDef, finalRows, [], {
      dryRun: true,
      allowDebt: true,
    });
    if (recomputed.ok) {
      finalRows = recomputed.rows;
    } else if (!hasFormulaEvaluationViolation(recomputed.violations)) {
      const formulaOnlyDef: CustomWorldTableDef = {
        ...currentTableDef,
        invariants: [],
        columns: currentTableDef.columns.map((c) => ({
          ...c,
          min: undefined,
          max: undefined,
          maxColRef: undefined,
          enumValues: undefined,
        })),
      };
      const formulaOnlyRecomputed = applyCustomTableMutation(formulaOnlyDef, finalRows, [], {
        dryRun: true,
        allowDebt: true,
      });
      if (formulaOnlyRecomputed.ok) {
        finalRows = formulaOnlyRecomputed.rows;
      }
    }
  }

  persistCustomTableRowsInTx(db, projectId, tableId, finalRows, nowIso);
  return deleteTargetDeltas();
}

function cleanChapterDerivedStateInSqlite(input: {
  projectId: string;
  chapterId: string;
  episodeIds: readonly string[];
  backedUpSqliteRows: TrashBackedUpSqliteTableRows[];
  dryRun?: boolean;
}): ExecuteChapterRollbackResult['sqliteSummary'] {
  const summary: ExecuteChapterRollbackResult['sqliteSummary'] = {
    removedChunkAndSummaryEntries: 0,
    removedChapterSummaries: 0,
    removedWorldPatches: 0,
    removedWorldSlices: 0,
    removedWorldGenerations: 0,
    rolledBackCustomDeltas: 0,
    removedMentions: 0,
    removedFeedbackRows: 0,
  };
  if (!input.projectId || input.dryRun) return summary;

  const db = getDb();
  const epSet = new Set<string>([input.chapterId, ...input.episodeIds]);
  const epJson = JSON.stringify([...epSet]);
  const recordBackup = (table: string, rows: Array<Record<string, unknown>>) => {
    if (rows.length > 0) {
      input.backedUpSqliteRows.push({ table, rows });
    }
  };

  db.transaction(() => {
    if (hasSqliteTable(db, 'closure_sdk_nwm_generation')) {
      invalidateSdkNwmProject(db, input.projectId, Date.now());
    }

    if (hasSqliteTable(db, 'closure_entry')) {
      const summaryEntryIds = [...epSet].map((epId) => `${input.projectId}:${epId}#summary`);
      const summaryJson = JSON.stringify(summaryEntryIds);
      const chunkPrefix = `${input.projectId}:${input.chapterId}#c%`;

      const targetEntries = db
        .prepare(
          `SELECT * FROM closure_entry
           WHERE project_id = ?
             AND (
               chapter_id = ?
               OR entry_id LIKE ?
               OR entry_id IN (SELECT value FROM json_each(?))
             )`,
        )
        .all(input.projectId, input.chapterId, chunkPrefix, summaryJson) as Array<
        Record<string, unknown>
      >;

      if (targetEntries.length > 0) {
        recordBackup('closure_entry', targetEntries);
        const entryIdJson = JSON.stringify(targetEntries.map((r) => String(r.entry_id)));
        if (hasSqliteTable(db, 'closure_vector_payload')) {
          const vecRows = db
            .prepare(
              'SELECT * FROM closure_vector_payload WHERE entry_id IN (SELECT value FROM json_each(?))',
            )
            .all(entryIdJson) as Array<Record<string, unknown>>;
          recordBackup('closure_vector_payload', vecRows);
          db.prepare(
            'DELETE FROM closure_vector_payload WHERE entry_id IN (SELECT value FROM json_each(?))',
          ).run(entryIdJson);
        }
        if (hasSqliteTable(db, 'entry_vec')) {
          try {
            db.prepare(
              'DELETE FROM entry_vec WHERE vector_id IN (SELECT value FROM json_each(?))',
            ).run(entryIdJson);
          } catch {
            /* sqlite-vec virtual table may not be loaded in pure unit tests */
          }
        }
        summary.removedChunkAndSummaryEntries += db
          .prepare('DELETE FROM closure_entry WHERE entry_id IN (SELECT value FROM json_each(?))')
          .run(entryIdJson).changes;
      }
    }

    if (hasSqliteTable(db, 'closure_chapter_summary')) {
      recordBackup(
        'closure_chapter_summary',
        db
          .prepare(
            'SELECT * FROM closure_chapter_summary WHERE project_id = ? AND episode_id IN (SELECT value FROM json_each(?))',
          )
          .all(input.projectId, epJson) as Array<Record<string, unknown>>,
      );
      summary.removedChapterSummaries += db
        .prepare(
          'DELETE FROM closure_chapter_summary WHERE project_id = ? AND episode_id IN (SELECT value FROM json_each(?))',
        )
        .run(input.projectId, epJson).changes;
    }

    if (hasSqliteTable(db, 'closure_world_slice') && hasSqliteTable(db, 'closure_world_patch')) {
      const sliceMatchCond = `(episode_id IN (SELECT value FROM json_each(?)) OR (episode_id IS NULL AND (id IN (SELECT value FROM json_each(?)) OR (instr(id, ':') > 1 AND substr(id, 1, instr(id, ':') - 1) IN (SELECT value FROM json_each(?))))))`;
      const patchRows = db
        .prepare(
          `SELECT * FROM closure_world_patch WHERE project_id = ? AND source IN ('derived', 'amendment') AND slice_id IN (SELECT id FROM closure_world_slice WHERE project_id = ? AND ${sliceMatchCond})`,
        )
        .all(input.projectId, input.projectId, epJson, epJson, epJson) as Array<
        Record<string, unknown>
      >;
      summary.removedWorldPatches += db
        .prepare(
          `DELETE FROM closure_world_patch WHERE project_id = ? AND source IN ('derived', 'amendment') AND slice_id IN (SELECT id FROM closure_world_slice WHERE project_id = ? AND ${sliceMatchCond})`,
        )
        .run(input.projectId, input.projectId, epJson, epJson, epJson).changes;

      const sliceRows = db
        .prepare(`SELECT * FROM closure_world_slice WHERE project_id = ? AND ${sliceMatchCond}`)
        .all(input.projectId, epJson, epJson, epJson) as Array<Record<string, unknown>>;
      summary.removedWorldSlices += db
        .prepare(`DELETE FROM closure_world_slice WHERE project_id = ? AND ${sliceMatchCond}`)
        .run(input.projectId, epJson, epJson, epJson).changes;

      // Record parent `closure_world_slice` before child `closure_world_patch` (derived + amendment) so FK-safe restore works atomically.
      recordBackup('closure_world_slice', sliceRows);
      recordBackup('closure_world_patch', patchRows);

      if (
        (summary.removedWorldPatches > 0 || summary.removedWorldSlices > 0) &&
        hasSqliteTable(db, 'closure_world_checkpoint')
      ) {
        recordBackup(
          'closure_world_checkpoint',
          db
            .prepare('SELECT * FROM closure_world_checkpoint WHERE project_id = ?')
            .all(input.projectId) as Array<Record<string, unknown>>,
        );
        db.prepare('DELETE FROM closure_world_checkpoint WHERE project_id = ?').run(
          input.projectId,
        );
      }
    }

    if (hasSqliteTable(db, 'closure_world_generation')) {
      recordBackup(
        'closure_world_generation',
        db
          .prepare(
            'SELECT * FROM closure_world_generation WHERE project_id = ? AND episode_id IN (SELECT value FROM json_each(?))',
          )
          .all(input.projectId, epJson) as Array<Record<string, unknown>>,
      );
      summary.removedWorldGenerations += db
        .prepare(
          'DELETE FROM closure_world_generation WHERE project_id = ? AND episode_id IN (SELECT value FROM json_each(?))',
        )
        .run(input.projectId, epJson).changes;
    }

    if (
      hasSqliteTable(db, 'closure_world_custom_delta') &&
      hasSqliteTable(db, 'closure_world_custom_row')
    ) {
      const targetDeltas = db
        .prepare(
          `SELECT rowid AS _rowid, * FROM closure_world_custom_delta
           WHERE project_id = ?
             AND (chapter_id = ? OR episode_id IN (SELECT value FROM json_each(?)))
           ORDER BY story_time DESC, rowid DESC`,
        )
        .all(input.projectId, input.chapterId, epJson) as CustomDeltaRowWithRowid[];
      if (targetDeltas.length > 0) {
        const touchedTableIdList = [...new Set(targetDeltas.map((d) => String(d.table_id)))];
        const touchedTableIds = JSON.stringify(touchedTableIdList);
        if (hasSqliteTable(db, 'closure_world_custom_table')) {
          const currentTables = db
            .prepare(
              `SELECT * FROM closure_world_custom_table
               WHERE project_id = ? AND table_id IN (SELECT value FROM json_each(?))`,
            )
            .all(input.projectId, touchedTableIds) as Array<Record<string, unknown>>;
          recordBackup('closure_world_custom_table', currentTables);
        }
        const currentRows = db
          .prepare(
            `SELECT * FROM closure_world_custom_row
             WHERE project_id = ? AND table_id IN (SELECT value FROM json_each(?))`,
          )
          .all(input.projectId, touchedTableIds) as Array<Record<string, unknown>>;
        recordBackup('closure_world_custom_row', currentRows);

        const targetDeltaIdSet = new Set(targetDeltas.map((d) => String(d.id)));
        const deltaBackupRows: Array<Record<string, unknown>> = [];
        const nowIso = new Date().toISOString();

        for (const tableId of touchedTableIdList) {
          const allTableDeltas = db
            .prepare(
              `SELECT rowid AS _rowid, * FROM closure_world_custom_delta
               WHERE project_id = ? AND table_id = ?
               ORDER BY story_time ASC, rowid ASC`,
            )
            .all(input.projectId, tableId) as CustomDeltaRowWithRowid[];

          const firstTargetIdx = allTableDeltas.findIndex((d) =>
            targetDeltaIdSet.has(String(d.id)),
          );
          if (firstTargetIdx < 0) continue;

          const windowDeltas = allTableDeltas.slice(firstTargetIdx);
          const tableTargetDeltasAsc = windowDeltas.filter((d) =>
            targetDeltaIdSet.has(String(d.id)),
          );
          const laterSurvivingDeltasAsc = windowDeltas.filter(
            (d) => !targetDeltaIdSet.has(String(d.id)),
          );

          // Backup affected window in chronological ASC order (without internal `_rowid`) so
          // `restoreTrashEntry` restores both deleted target deltas and any replayed later deltas
          // while strictly preserving relative `rowid` order.
          for (const d of windowDeltas) {
            const { _rowid: _ignored, ...plainRow } = d;
            deltaBackupRows.push(plainRow);
          }

          if (laterSurvivingDeltasAsc.length === 0) {
            // Tail rollback (latest chapter rollback or no later deltas on this table):
            // Full-table snapshot rollback in strict reverse order (story_time DESC, rowid DESC).
            for (let i = tableTargetDeltasAsc.length - 1; i >= 0; i--) {
              const delta = tableTargetDeltasAsc[i]!;
              summary.rolledBackCustomDeltas += rollbackCustomWorldTableDeltaInTx(
                db,
                input.projectId,
                {
                  id: String(delta.id),
                  table_id: tableId,
                  row_id: String(delta.row_id),
                  op_json: typeof delta.op_json === 'string' ? delta.op_json : null,
                  before_json: typeof delta.before_json === 'string' ? delta.before_json : null,
                },
                nowIso,
              );
            }
          } else {
            summary.rolledBackCustomDeltas += rollbackIntermediateCustomWorldTableDeltasInTx(
              db,
              input.projectId,
              tableId,
              allTableDeltas.slice(0, firstTargetIdx),
              windowDeltas,
              tableTargetDeltasAsc,
              laterSurvivingDeltasAsc,
              nowIso,
            );
          }
        }

        recordBackup('closure_world_custom_delta', deltaBackupRows);
      }
    }

    if (hasSqliteTable(db, 'closure_mention_signals')) {
      recordBackup(
        'closure_mention_signals',
        db
          .prepare(
            'SELECT * FROM closure_mention_signals WHERE project_id = ? AND episode_id IN (SELECT value FROM json_each(?))',
          )
          .all(input.projectId, epJson) as Array<Record<string, unknown>>,
      );
      db.prepare(
        'DELETE FROM closure_mention_signals WHERE project_id = ? AND episode_id IN (SELECT value FROM json_each(?))',
      ).run(input.projectId, epJson);
    }

    if (hasSqliteTable(db, 'closure_mention')) {
      recordBackup(
        'closure_mention',
        db
          .prepare(
            'SELECT * FROM closure_mention WHERE project_id = ? AND episode_id IN (SELECT value FROM json_each(?))',
          )
          .all(input.projectId, epJson) as Array<Record<string, unknown>>,
      );
      summary.removedMentions += db
        .prepare(
          'DELETE FROM closure_mention WHERE project_id = ? AND episode_id IN (SELECT value FROM json_each(?))',
        )
        .run(input.projectId, epJson).changes;
    }

    if (hasSqliteTable(db, 'closure_feedback_ledger')) {
      recordBackup(
        'closure_feedback_ledger',
        db
          .prepare(
            'SELECT * FROM closure_feedback_ledger WHERE project_id = ? AND episode_id IN (SELECT value FROM json_each(?))',
          )
          .all(input.projectId, epJson) as Array<Record<string, unknown>>,
      );
      summary.removedFeedbackRows += db
        .prepare(
          'DELETE FROM closure_feedback_ledger WHERE project_id = ? AND episode_id IN (SELECT value FROM json_each(?))',
        )
        .run(input.projectId, epJson).changes;
    }
  })();

  return summary;
}

function rollbackChapterStorySyncMutationsInDoc(
  doc: Record<string, any>,
  originalDoc: Record<string, any>,
  chapterId: string,
  episodeIds: ReadonlySet<string>,
  keepEpisodeOutline: boolean,
  removedRefs: string[],
  updatedRefs: string[],
): void {
  const matchSource = (ref: unknown): boolean => {
    if (typeof ref !== 'string' || !ref) return false;
    return (
      ref === chapterId ||
      episodeIds.has(ref) ||
      ref === `chapters/${chapterId}.md` ||
      ref.startsWith(`${chapterId}:`)
    );
  };

  const readLegacyField = (item: any, ...keys: string[]): unknown => {
    for (const k of keys) {
      if (item && item[k] !== undefined) return item[k];
    }
    if (Array.isArray(item?.legacyFields)) {
      for (const lf of item.legacyFields) {
        if (lf && typeof lf.path === 'string') {
          const stripped = lf.path.replace(/^\/+/, '');
          if (keys.includes(stripped)) return lf.value;
        }
      }
    }
    return undefined;
  };

  if (Array.isArray(doc.asset_cards)) {
    const beforeLen = doc.asset_cards.length;
    doc.asset_cards = doc.asset_cards.filter((card: any) => {
      const createdBy = readLegacyField(
        card,
        'created_by_chapter',
        'createdByChapter',
        'sourceChapterId',
        'createdInEpisodeId',
      );
      const cardSource = readLegacyField(card, 'source');
      const onlyFromRolledBackChapter =
        Array.isArray(card?.sourceRefs) &&
        card.sourceRefs.length > 0 &&
        card.sourceRefs.every((r: unknown) => matchSource(r));
      const isSyncDraft =
        card?.status === 'draft' || cardSource === 'story-sync' || cardSource === 'ai';
      if (isSyncDraft && (matchSource(createdBy) || onlyFromRolledBackChapter)) {
        removedRefs.push(`asset_cards.${card.id}`);
        return false;
      }
      return true;
    });
    for (const card of doc.asset_cards) {
      if (Array.isArray(card.evolutionStages)) {
        const prevEvoLen = card.evolutionStages.length;
        card.evolutionStages = card.evolutionStages.filter((stage: any) => {
          const fromCh = readLegacyField(
            stage,
            'effectiveFromChapterId',
            'fromChapterId',
            'chapterId',
            'episodeId',
            'fromEpisodeId',
          );
          if (matchSource(fromCh)) return false;
          if (matchSource(stage?.effectiveToChapterId)) {
            delete stage.effectiveToChapterId;
            updatedRefs.push(`asset_cards.${card.id}.evolutionStages.${stage.stageId ?? stage.id}`);
          }
          return true;
        });
        if (card.evolutionStages.length !== prevEvoLen) {
          updatedRefs.push(`asset_cards.${card.id}.evolutionStages`);
        }
      }
      if (Array.isArray(card.stages)) {
        const prevStageLen = card.stages.length;
        card.stages = card.stages.filter((stage: any) => {
          const fromCh = readLegacyField(
            stage,
            'effectiveFromChapterId',
            'fromChapterId',
            'chapterId',
            'episodeId',
            'fromEpisodeId',
          );
          return !matchSource(fromCh);
        });
        if (card.stages.length !== prevStageLen) {
          updatedRefs.push(`asset_cards.${card.id}.stages`);
        }
      }
    }
    if (doc.asset_cards.length !== beforeLen && doc.relationship_graph) {
      const validCardIds = new Set(doc.asset_cards.map((c: any) => c.id));
      const removedNodeIds = new Set<string>();
      if (Array.isArray(doc.relationship_graph.nodes)) {
        doc.relationship_graph.nodes = doc.relationship_graph.nodes.filter((n: any) => {
          if (n.assetCardId && !validCardIds.has(n.assetCardId)) {
            removedNodeIds.add(n.id);
            return false;
          }
          return true;
        });
      }
      if (removedNodeIds.size > 0 && Array.isArray(doc.relationship_graph.edges)) {
        doc.relationship_graph.edges = doc.relationship_graph.edges.filter(
          (e: any) => !removedNodeIds.has(e.from) && !removedNodeIds.has(e.to),
        );
      }
    }
  }

  if (doc.promise_registry) {
    const origPromisesById = new Map<string, any>(
      Array.isArray(originalDoc?.promise_registry?.promises)
        ? originalDoc.promise_registry.promises.map((p: any) => [String(p.id), p])
        : [],
    );
    const origBeats = Array.isArray(originalDoc?.promise_registry?.beats)
      ? originalDoc.promise_registry.beats
      : [];

    if (Array.isArray(doc.promise_registry.promises)) {
      const beforeP = doc.promise_registry.promises.length;
      doc.promise_registry.promises = doc.promise_registry.promises.filter((pr: any) => {
        const origPr = origPromisesById.get(String(pr.id));
        const plantedIn =
          readLegacyField(
            pr,
            'plantedChapter',
            'createdInChapter',
            'sourceChapterId',
            'plant_ref',
            'plantedEpisodeId',
          ) ??
          readLegacyField(
            origPr,
            'plantedChapter',
            'createdInChapter',
            'sourceChapterId',
            'plant_ref',
            'plantedEpisodeId',
          );
        const onlyPlantedInThisChapterViaBeat =
          pr?.source_type === 'emergent' &&
          origBeats.some(
            (b: any) =>
              b?.promiseId === pr.id &&
              b?.kind === 'plant' &&
              (matchSource(b?.sceneRef) || matchSource(b?.episodeId)),
          );
        const onlyFromRolledBackRefs =
          Array.isArray(pr?.sourceRefs) &&
          pr.sourceRefs.length > 0 &&
          pr.sourceRefs.every((r: any) =>
            typeof r === 'string' ? matchSource(r) : matchSource(r?.sourceId),
          );
        if (matchSource(plantedIn) || onlyPlantedInThisChapterViaBeat || onlyFromRolledBackRefs) {
          removedRefs.push(`promise_registry.promises.${pr.id}`);
          return false;
        }
        const resolvedIn =
          readLegacyField(pr, 'resolvedChapter', 'resolve_ref', 'resolvedEpisodeId') ??
          readLegacyField(origPr, 'resolvedChapter', 'resolve_ref', 'resolvedEpisodeId');
        if (matchSource(resolvedIn)) {
          delete pr.resolvedChapter;
          delete pr.resolve_ref;
          delete pr.resolvedEpisodeId;
          if (Array.isArray(pr.legacyFields)) {
            pr.legacyFields = pr.legacyFields.filter(
              (lf: any) =>
                lf?.path !== '/resolvedChapter' &&
                lf?.path !== '/resolve_ref' &&
                lf?.path !== '/resolvedEpisodeId',
            );
          }
          if (pr.status === 'resolved' || pr.status === 'fulfilled') {
            pr.status = 'open';
          }
          if (!updatedRefs.includes(`promise_registry.promises.${pr.id}.resolvedChapter`)) {
            updatedRefs.push(`promise_registry.promises.${pr.id}.resolvedChapter`);
          }
        }
        return true;
      });
      const activeIds = new Set(doc.promise_registry.promises.map((p: any) => p.id));
      for (const key of ['beats', 'arrangements', 'occurrences'] as const) {
        if (Array.isArray(doc.promise_registry[key])) {
          doc.promise_registry[key] = doc.promise_registry[key].filter(
            (item: any) =>
              activeIds.has(item.promiseId) &&
              !matchSource(item.sceneRef) &&
              !matchSource(item.episodeId),
          );
        }
      }
      void beforeP;
    }
  }

  if (keepEpisodeOutline && Array.isArray(doc.episode_outlines)) {
    for (const ep of doc.episode_outlines) {
      if (episodeIds.has(ep.id)) {
        if ('status' in ep && ep.status !== 'planned') {
          ep.status = 'planned';
          updatedRefs.push(`episode_outlines.${ep.id}.status`);
        }
        if ('writtenChapterId' in ep) {
          delete ep.writtenChapterId;
          updatedRefs.push(`episode_outlines.${ep.id}.writtenChapterId`);
        }
      }
    }
  }
}

function removeBackedUpRelFiles(projectPath: string, relPaths: readonly string[]): void {
  for (const rel of relPaths) {
    try {
      const absFile = path.join(projectPath, rel);
      assertWithinProject(projectPath, absFile);
      if (fs.existsSync(absFile)) {
        fs.rmSync(absFile, { force: true });
      }
    } catch {
      // ignore optional file cleanup errors
    }
  }
}

/**
 * Wave 9B · SafeDelete 7th Bucket (`visual_assets`):
 * Enriches a DeleteImpactReport with bidirectional SQLite `closure_visual_asset_uses` Backlinks:
 * - Deleting a `visual_asset`: blocks hard deletion if referenced by cover / character / card / scene / chapter / Atlas,
 *   unless `forceHardConflicts` is explicitly set.
 * - Deleting a story entity (`setting_card`, `scene`, `chapter`, `episode`, `volume`, `atlas_entity`):
 *   surfaces bound `closure_visual_asset_uses` rows as auto-cleanable unbind references.
 */
function enrichDeleteReportWithVisualBacklinks(
  report: DeleteImpactReport,
  projectId: string,
  target: DeleteTarget,
  visualAssetAliases: readonly string[] = [],
  options?: { forceHardConflicts?: boolean; adultScope?: SafeDeleteAdultScope },
): DeleteImpactReport {
  if (!projectId) return report;
  const adultScope = options?.adultScope;
  try {
    if (target.kind === 'visual_asset') {
      if (adultScope && adultScope.isVisualAssetAdult(target.id)) return report;
      const seenUseIds = new Set<string>();
      const backlinks = [];
      for (const candidate of [target.id, ...visualAssetAliases]) {
        if (adultScope && adultScope.isVisualAssetAdult(candidate)) continue;
        for (const use of listBacklinksForAsset(projectId, candidate)) {
          if (adultScope && adultScope.adultSubjectIds.has(use.subjectId)) continue;
          if (!seenUseIds.has(use.useId)) {
            seenUseIds.add(use.useId);
            backlinks.push(use);
          }
        }
      }
      const regAsset =
        getVisualAsset(projectId, target.id) ?? findVisualAssetByRelativePath(projectId, target.id);
      if (
        regAsset &&
        !(
          adultScope &&
          (regAsset.rail === 'adult_only' || isRestrictedAdultRelativePath(regAsset.relativePath))
        ) &&
        !report.exists
      ) {
        report.exists = true;
      }
      if (backlinks.length > 0) {
        report.exists = true;
        for (const use of backlinks) {
          const refPath = `closure_visual_asset_uses.${use.targetKind}.${use.subjectId}.${use.slot}`;
          if (!report.hardNarrativeConflicts.some((c) => c.path === refPath)) {
            report.hardNarrativeConflicts.push({
              scope: 'visual_assets',
              path: refPath,
              entityId: use.subjectId,
              summary: `视觉资产正被引用：${use.targetKind}（对象 ${use.subjectId}，槽位 ${use.slot}）`,
              detail: `useId=${use.useId}`,
            });
          }
        }
        if (!options?.forceHardConflicts && !report.blockedReason) {
          report.blockedReason = `该视觉资产存在 ${backlinks.length} 处有效引用（封面/设定卡/场景/图册），已阻止硬删；请先解绑或显式确认强制解绑删除。`;
        }
      }
    } else if (
      target.kind === 'setting_card' ||
      target.kind === 'scene' ||
      target.kind === 'chapter' ||
      target.kind === 'episode' ||
      target.kind === 'volume' ||
      target.kind === 'atlas_entity'
    ) {
      const boundUses = listUsesForSubject(projectId, target.id);
      for (const use of boundUses) {
        if (adultScope && adultScope.isVisualAssetAdult(use.assetId)) continue;
        const refPath = `closure_visual_asset_uses.${use.targetKind}.${use.subjectId}.${use.slot}`;
        if (!report.autoCleanableRefs.some((r) => r.path === refPath)) {
          report.autoCleanableRefs.push({
            scope: 'visual_assets',
            path: refPath,
            entityId: use.assetId,
            summary: `将同步解绑视觉资产关联（资产 ${use.assetId}，槽位 ${use.slot}）`,
            detail: `useId=${use.useId}`,
          });
        }
      }
    }
  } catch {
    /* Best-effort enrichment when DB is unavailable */
  }
  return report;
}

function filterAdultSafeDeleteRefs(refs: readonly string[], scope: SafeDeleteAdultScope): string[] {
  return refs.filter((ref) => {
    if (
      isRestrictedAdultRelativePath(ref) ||
      scope.isVisualAssetAdult(ref) ||
      isAdultEpisodeRef(ref, scope)
    )
      return false;
    const parts = ref.split('.');
    return !(
      parts.length >= 2 &&
      (scope.adultSubjectIds.has(parts[1]!) ||
        scope.adultVisualIds.has(parts[1]!) ||
        scope.adultMaterialIds.has(parts[1]!))
    );
  });
}
function isReadingSessionAdult(store: any, sess: any, inqMod: any, inqScope: any): boolean {
  if (
    inqMod.payloadHasAdultOnlyContent(sess) ||
    sess.docIds.some((id: string) => inqMod.matchesAdultMaterialRef(id, inqScope.adultMaterialKeys))
  )
    return true;
  const fp = store.getReadingFocusPrompt(sess.sessionId);
  if (fp && inqMod.payloadHasAdultOnlyContent(fp)) return true;
  const turns = store.listReadingTurns(sess.sessionId);
  return (
    inqMod.payloadHasAdultOnlyContent(turns) ||
    turns.some(
      (t: any) =>
        t.citations.some(
          (c: any) =>
            inqMod.matchesAdultMaterialRef(c.docId, inqScope.adultMaterialKeys) ||
            inqMod.matchesAdultMaterialRef(c.docTitle, inqScope.adultMaterialKeys),
        ) ||
        Boolean(
          t.promotedRunId &&
            (() => {
              const pr = store.getRunSummary(t.promotedRunId);
              return pr && inqMod.isDeepInquiryRunAdultRestricted(store, pr, inqScope);
            })(),
        ),
    )
  );
}
async function isDeepInquiryTargetAdultRestricted(
  projectPath: string,
  targetId: string,
): Promise<boolean> {
  try {
    if (
      !fs.existsSync(
        path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'inquiry', 'inquiry.sqlite'),
      ) &&
      !fs.existsSync(
        path.join(projectPath, LEGACY_WORKSPACE_DIRECTORY_NAME, 'inquiry', 'inquiry.sqlite'),
      )
    )
      return false;
    const [inqMod, { withExistingDeepInquiryStoreReadonly }] = await Promise.all([
      import('../runtime/deepInquiry/inquiryGraphV20'),
      import('../runtime/deepInquiry/sqliteStore'),
    ]);
    const inqScope = inqMod.collectDeepInquiryAdultScope(projectPath);
    return withExistingDeepInquiryStoreReadonly(
      projectPath,
      (store) => {
        const run = store.getRunSummary(targetId);
        if (run) return inqMod.isDeepInquiryRunAdultRestricted(store, run, inqScope);
        const sess = store.getReadingSession(targetId);
        return Boolean(sess && isReadingSessionAdult(store, sess, inqMod, inqScope));
      },
      false,
    );
  } catch {
    return false;
  }
}

export async function previewDeleteImpact(
  rawInput: PreviewDeleteImpactInput,
): Promise<DeleteImpactReport> {
  const parsed = previewDeleteImpactInputSchema.parse(rawInput);
  const projectPath = path.resolve(parsed.projectPath);
  const allowAdult = resolveAuthorSafeDeleteAllowAdult(projectPath, rawInput.allowAdult);
  assertSafePath(projectPath);

  const doc = (loadProject(projectPath) as Record<string, any> | null) ?? {};
  const { projectId } = resolveProjectIdentity(projectPath, doc);
  const { workspace: atlas } = readAtlasWorkspaceFromDisk(projectPath, projectId);
  const adultScope = !allowAdult
    ? collectSafeDeleteAdultScope(
        projectPath,
        projectId,
        doc,
        readStudioStateRaw(projectPath).state,
      )
    : undefined;
  if (adultScope && isDeleteTargetAdultRestricted(parsed.target, doc, atlas, adultScope)) {
    const basisRevision =
      typeof doc.meta?.version === 'number'
        ? `v${doc.meta.version}`
        : sha256Hex(JSON.stringify(doc.meta ?? {})).slice(0, 12);
    return analyzeProjectDeleteImpact({}, null, parsed.target, { basisRevision });
  }
  const scanDoc = adultScope ? sanitizeDocForAllAgesDeleteScan(doc, adultScope) : doc;
  const signals = await collectDeleteAnalysisSignals(
    projectPath,
    projectId,
    scanDoc,
    parsed.target,
    {
      confirmUnlockLocked: parsed.confirmUnlockLocked,
      allowNonLatestChapterRemove: parsed.allowNonLatestChapterRemove,
      adultScope,
    },
  );

  const baseReport = analyzeProjectDeleteImpact(
    scanDoc as SafeDeleteProjectInput,
    atlas,
    parsed.target,
    signals,
  );
  return enrichDeleteReportWithVisualBacklinks(
    baseReport,
    projectId,
    parsed.target,
    signals.visualAssetAliases,
    { adultScope },
  );
}

async function resolveElectronTrashItemPort(): Promise<TrashProjectDirPort | null> {
  // 严格只包裹模块探测，绝不包裹 shell.trashItem(dir) 的真实执行（根治 M-P0-01）。
  if (typeof shell?.trashItem === 'function') {
    return (dir: string) => shell.trashItem(dir);
  }
  try {
    const electronMod = await import('electron');
    if (typeof electronMod?.shell?.trashItem === 'function') {
      return (dir: string) => electronMod.shell.trashItem(dir);
    }
  } catch {
    // Non-Electron test runner without mocked shell.trashItem
  }
  return null;
}

/** Guard for explicitly confirmed (`permanentDeleteConfirmed: true`) permanent project deletion. */
function assertSafePermanentProjectDeleteDir(
  dir: string,
  expectedProjectPath: string,
  projectId?: string,
): string {
  const resolvedDir = path.resolve(dir);
  const expectedResolved = path.resolve(expectedProjectPath);
  if (normalizeProjectKey(resolvedDir) !== normalizeProjectKey(expectedResolved)) {
    throw new Error(`Refused permanent deletion of unexpected path: ${resolvedDir}`);
  }
  assertWritableSafePath(resolvedDir);
  assertNotShowcaseSandboxWrite({ projectPath: resolvedDir, projectId });

  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(resolvedDir);
  } catch (err) {
    throw new Error(`Refused permanent deletion of inaccessible path: ${resolvedDir}`, {
      cause: err,
    });
  }
  if (lst.isSymbolicLink() || !lst.isDirectory()) {
    throw new Error(`Refused permanent deletion of non-directory or symlink path: ${resolvedDir}`);
  }

  const normTarget = normalizeProjectKey(resolvedDir);
  const normFsRoot = normalizeProjectKey(path.parse(resolvedDir).root);
  const projectsRoot = path.resolve(getProjectsRoot());
  const homeDir = path.resolve(os.homedir());
  if (
    normTarget === normFsRoot ||
    isSafePath(resolvedDir, projectsRoot) ||
    isSafePath(resolvedDir, homeDir)
  ) {
    throw new Error(`Refused permanent deletion of protected root path: ${resolvedDir}`);
  }

  const writableKeys = new Set(getWritableProjectRoots().map((root) => normalizeProjectKey(root)));
  for (const staticRoot of getReadableStaticRoots()) {
    const normStatic = normalizeProjectKey(staticRoot);
    if (normStatic === normTarget && !writableKeys.has(normTarget)) {
      throw new Error(`Refused permanent deletion of protected root path: ${resolvedDir}`);
    }
  }

  const allRoots = new Set([
    ...getWritableProjectRoots(),
    ...getReadableStaticRoots(),
    ...getRevealableRoots(),
  ]);
  for (const root of allRoots) {
    const normRoot = normalizeProjectKey(root);
    if (normRoot === normTarget) continue; // Confirmed target project's own root registration.
    if (isSafePath(resolvedDir, root)) {
      throw new Error(`Refused permanent deletion of protected root path: ${resolvedDir}`);
    }
  }

  return resolvedDir;
}

export async function executeSafeDelete(
  rawInput: ExecuteSafeDeleteInput,
): Promise<ExecuteSafeDeleteResult> {
  const parsed = executeSafeDeleteInputSchema.parse(rawInput);
  const projectPath = path.resolve(parsed.projectPath);
  const allowAdult = resolveAuthorSafeDeleteAllowAdult(projectPath, rawInput.allowAdult);
  if (parsed.dryRun) {
    assertSafePath(projectPath);
  } else {
    assertWritableSafePath(projectPath);
  }
  const opId = sanitizeOpIdSegment(
    parsed.operationId ?? `del_${Date.now()}_${randomUUID().slice(0, 8)}`,
  );

  if (parsed.target.kind === 'project') {
    const doc = (loadProject(projectPath) as Record<string, any> | null) ?? {};
    const { projectId } = resolveProjectIdentity(projectPath, doc);
    const { workspace: atlas } = readAtlasWorkspaceFromDisk(projectPath, projectId);
    const adultScope = !allowAdult
      ? collectSafeDeleteAdultScope(
          projectPath,
          projectId,
          doc,
          readStudioStateRaw(projectPath).state,
        )
      : undefined;
    const scanDoc = adultScope ? sanitizeDocForAllAgesDeleteScan(doc, adultScope) : doc;
    const signals = await collectDeleteAnalysisSignals(
      projectPath,
      projectId,
      scanDoc,
      parsed.target,
      {
        confirmUnlockLocked: parsed.confirmUnlockLocked,
        adultScope,
      },
    );
    const report = analyzeProjectDeleteImpact(
      scanDoc as SafeDeleteProjectInput,
      atlas,
      parsed.target,
      signals,
    );
    if (parsed.dryRun) {
      return {
        ok: true,
        applied: false,
        dryRun: true,
        opId,
        report,
        removedRefs: [],
        updatedRefs: [],
        externalCleanupHints: [],
        sqliteCleanedRows: 0,
      };
    }
    if (!parsed.forceHardConflicts && report.blockedReason) {
      return {
        ok: false,
        applied: false,
        dryRun: false,
        opId,
        report,
        removedRefs: [],
        updatedRefs: [],
        externalCleanupHints: [],
        sqliteCleanedRows: 0,
        error: report.blockedReason,
      };
    }

    // M-P0-01 根治：彻底拆除 catch {} 静默降级 rm -rf。
    // 1. 优先使用显式注入的 trashProjectDir 端口（宿主注入 shell.trashItem，单测注入测试替身）；
    // 2. 未注入且显式传入 permanentDeleteConfirmed: true 时，才允许走显式二次确认物理删除；
    // 3. 否则必须解析真实的 Electron shell.trashItem；若不可用或回收站执行抛错，直接将真实错误抛给调用方，绝不静默物理销毁！
    let deleteDirPort: TrashProjectDirPort;
    if (typeof rawInput.trashProjectDir === 'function') {
      deleteDirPort = rawInput.trashProjectDir;
    } else if (parsed.permanentDeleteConfirmed === true) {
      deleteDirPort = async (dir: string) => {
        const resolvedDir = assertSafePermanentProjectDeleteDir(dir, projectPath, projectId);
        await fsPromises.rm(resolvedDir, { recursive: true, force: true });
      };
    } else {
      const electronTrashPort = await resolveElectronTrashItemPort();
      if (!electronTrashPort) {
        throw new Error(
          'safe-delete:trash-unavailable: 系统回收站不可用且未注入 trashProjectDir 端口，已中止删除以保护作品数据；如确需永久删除须显式二次确认 (permanentDeleteConfirmed: true)',
        );
      }
      deleteDirPort = electronTrashPort;
    }

    let deletePortFailure: unknown;
    const observedDeletePort: TrashProjectDirPort = async (dir: string) => {
      try {
        await deleteDirPort(dir);
      } catch (err) {
        deletePortFailure = err;
        throw err;
      }
    };

    const { deleteProject } = await import('./projectLifecycle');
    const lifecycleRes = await deleteProject(projectPath, observedDeletePort);
    if (!lifecycleRes.ok && deletePortFailure !== undefined) {
      const reason =
        deletePortFailure instanceof Error ? deletePortFailure.message : String(deletePortFailure);
      emitRuntimeIncident({
        projectPath,
        subsystem: 'safe-delete',
        category: 'storage',
        tier: 'B',
        recoverable: false,
        errorCode: 'safe-delete:trash-failed',
        title: '移入系统回收站失败',
        summary: `安全删除已中止以保护作品数据：${reason}`,
        errorMessage: reason,
      });
      throw new Error(
        `safe-delete:trash-failed: 移入系统回收站失败，已中止删除以保护作品数据：${reason}`,
        { cause: deletePortFailure },
      );
    }
    return {
      ok: lifecycleRes.ok,
      applied: lifecycleRes.ok,
      dryRun: false,
      opId,
      report,
      removedRefs: lifecycleRes.ok ? [`project.${parsed.target.id}`] : [],
      updatedRefs: [],
      externalCleanupHints: [],
      sqliteCleanedRows: 0,
      ...(lifecycleRes.ok ? {} : { error: lifecycleRes.error }),
    };
  }

  return withProjectLock(projectPath, async () => {
    invalidateParsedProjectDocumentCache(projectPath);
    const loadedDoc = loadProject(projectPath);
    if (!loadedDoc) {
      const emptyReport = analyzeProjectDeleteImpact({}, null, parsed.target);
      return {
        ok: false,
        applied: false,
        dryRun: Boolean(parsed.dryRun),
        opId,
        report: emptyReport,
        removedRefs: [],
        updatedRefs: [],
        externalCleanupHints: [],
        sqliteCleanedRows: 0,
        error: 'project-not-found',
      };
    }

    const doc = structuredClone(loadedDoc) as Record<string, any>;
    const { projectId, workId } = resolveProjectIdentity(projectPath, doc);
    const { workspace: atlas } = readAtlasWorkspaceFromDisk(projectPath, projectId);
    const adultScope = !allowAdult
      ? collectSafeDeleteAdultScope(
          projectPath,
          projectId,
          doc,
          readStudioStateRaw(projectPath).state,
        )
      : undefined;
    if (adultScope && isDeleteTargetAdultRestricted(parsed.target, doc, atlas, adultScope)) {
      const basisRevision =
        typeof doc.meta?.version === 'number'
          ? `v${doc.meta.version}`
          : sha256Hex(JSON.stringify(doc.meta ?? {})).slice(0, 12);
      const report = analyzeProjectDeleteImpact({}, null, parsed.target, { basisRevision });
      return {
        ok: Boolean(parsed.dryRun),
        applied: false,
        dryRun: Boolean(parsed.dryRun),
        opId,
        report,
        removedRefs: [],
        updatedRefs: [],
        externalCleanupHints: [],
        sqliteCleanedRows: 0,
      };
    }
    const partitioned = adultScope ? partitionDocForAllAgesDeleteScan(doc, adultScope) : undefined;
    const scanDoc = partitioned ? partitioned.scanDoc : doc;
    const signals = await collectDeleteAnalysisSignals(
      projectPath,
      projectId,
      scanDoc,
      parsed.target,
      {
        confirmUnlockLocked: parsed.confirmUnlockLocked,
        allowNonLatestChapterRemove: Boolean(parsed.chapterPolicy),
        adultScope,
      },
    );

    const isPreserveGapFreezeRemove = parsed.chapterPolicy === 'preserve_gap_freeze';
    const normalizedCascadePolicy: ChapterRollbackPolicy | undefined =
      parsed.chapterPolicy === 'renumber_shift' || parsed.chapterPolicy === 'preserve_gap_freeze'
        ? 'intermediate_remove_shift_numbering'
        : parsed.chapterPolicy;
    if (parsed.target.kind === 'chapter') bindExplicitEpisodeRefsBeforeShift(scanDoc);
    const savedSortOrdersById = new Map<string, { sort_order: number; display_number?: string }>();
    if (isPreserveGapFreezeRemove && Array.isArray(doc.novel?.chapters)) {
      for (const ch of doc.novel.chapters)
        savedSortOrdersById.set(String(ch.id), {
          sort_order: ch.sort_order,
          display_number: ch.display_number,
        });
    }
    const cascade = applyProjectDeleteCascade(
      scanDoc as SafeDeleteProjectInput,
      parsed.target,
      {
        chapterPolicy: normalizedCascadePolicy,
        confirmUnlockLocked: parsed.confirmUnlockLocked,
        forceHardConflicts: parsed.forceHardConflicts,
        dryRun: parsed.dryRun,
        reassignments: parsed.reassignments,
      },
      atlas,
      signals,
    );
    enrichDeleteReportWithVisualBacklinks(
      cascade.report,
      projectId,
      parsed.target,
      signals.visualAssetAliases,
      { forceHardConflicts: parsed.forceHardConflicts, adultScope },
    );
    const visibleReport = cascade.report;
    // Wave 9B 7th bucket hard-delete guard: block deleting a visual_asset with active Backlinks unless `forceHardConflicts: true`.
    if (
      parsed.target.kind === 'visual_asset' &&
      !parsed.forceHardConflicts &&
      visibleReport.blockedReason
    ) {
      return {
        ok: Boolean(parsed.dryRun),
        applied: false,
        dryRun: Boolean(parsed.dryRun),
        opId,
        report: visibleReport,
        removedRefs: [],
        updatedRefs: [],
        externalCleanupHints: cascade.externalCleanupHints,
        sqliteCleanedRows: 0,
        error: visibleReport.blockedReason,
      };
    }
    if (
      parsed.dryRun ||
      (!cascade.applied &&
        !(
          parsed.target.kind === 'visual_asset' &&
          visibleReport.exists &&
          !visibleReport.blockedReason
        ))
    ) {
      const removedRefs = adultScope
        ? filterAdultSafeDeleteRefs(cascade.removedRefs, adultScope)
        : cascade.removedRefs;
      const updatedRefs = adultScope
        ? filterAdultSafeDeleteRefs(cascade.updatedRefs, adultScope)
        : cascade.updatedRefs;
      return {
        ok: Boolean(parsed.dryRun),
        applied: false,
        dryRun: Boolean(parsed.dryRun),
        opId,
        report: visibleReport,
        removedRefs,
        updatedRefs,
        externalCleanupHints: cascade.externalCleanupHints,
        sqliteCleanedRows: 0,
        ...(visibleReport.blockedReason ? { error: visibleReport.blockedReason } : {}),
      };
    }
    const nextDoc = cascade.nextProject as Record<string, any>;
    if (partitioned)
      mergePreservedAdultEntriesIntoDoc(
        nextDoc,
        partitioned.hidden,
        parsed.target,
        parsed.reassignments,
      );
    if (isPreserveGapFreezeRemove && Array.isArray(nextDoc.novel?.chapters)) {
      for (const ch of nextDoc.novel.chapters) {
        const frozen = savedSortOrdersById.get(String(ch.id));
        if (!frozen) continue;
        ch.sort_order = frozen.sort_order;
        if (frozen.display_number !== undefined) ch.display_number = frozen.display_number;
        else delete ch.display_number;
      }
    }
    const preAnchor = await createMilestoneCheckpoint({
      projectPath,
      category: 'safety-anchor',
      label: `安全删除前锚点 (${parsed.target.kind}:${parsed.target.id})`,
      runId: opId,
    });
    const preDeleteGitCommitOid = preAnchor.oid ?? preAnchor.headOid ?? undefined;

    ensureOrisonGitIgnore(projectPath);
    const trashOpDir = path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'trash', opId);
    assertWithinProject(projectPath, trashOpDir);
    fs.mkdirSync(trashOpDir, { recursive: true });

    const backedUpFiles: TrashBackedUpFile[] = [];
    const backedUpSqliteRows: TrashBackedUpSqliteTableRows[] = [];
    const studioTrashAssetIds: string[] = [];
    const studioDetachedUses: StudioMediaUse[] = [];
    let sqliteCleanedRows = 0;

    // ── Phase A: Backup all affected files & pre-snapshot all affected SQLite rows ──
    backupFileIntoTrash(projectPath, trashOpDir, 'project.yaml', backedUpFiles);
    if (fs.existsSync(path.join(projectPath, 'maps', 'atlas.json'))) {
      backupFileIntoTrash(projectPath, trashOpDir, 'maps/atlas.json', backedUpFiles);
    }

    let chapterSectionRels: string[] = [];
    let chapterEpIds: string[] = [];
    let chapterLintRels: string[] = [];
    if (parsed.target.kind === 'chapter') {
      const originalChapter = (doc.novel?.chapters ?? []).find(
        (c: any) => c.id === parsed.target.id,
      );
      chapterSectionRels =
        Array.isArray(originalChapter?.sections) && originalChapter.sections.length > 0
          ? originalChapter.sections.map((s: any) =>
              String(s.content_file ?? s.contentFile ?? `chapters/${parsed.target.id}.md`),
            )
          : [`chapters/${parsed.target.id}.md`];
      chapterEpIds =
        Array.isArray(originalChapter?.episodeRefs) && originalChapter.episodeRefs.length > 0
          ? originalChapter.episodeRefs
          : [];
      for (const rel of chapterSectionRels)
        backupFileIntoTrash(projectPath, trashOpDir, rel, backedUpFiles);
      chapterLintRels = collectChapterLintArtifactRelPaths(projectPath, parsed.target.id);
      for (const rel of chapterLintRels)
        backupFileIntoTrash(projectPath, trashOpDir, rel, backedUpFiles);
      const driftRel = `${WORKSPACE_DIRECTORY_NAME}/lint/drift-ledger.json`;
      if (fs.existsSync(driftLedgerPath(projectPath)))
        backupFileIntoTrash(projectPath, trashOpDir, driftRel, backedUpFiles);
      const swipesRel = getExistingChapterSwipesRelativePath(projectPath, parsed.target.id);
      if (swipesRel) backupFileIntoTrash(projectPath, trashOpDir, swipesRel, backedUpFiles);
      if (
        (parsed.chapterPolicy === 'renumber_shift' ||
          parsed.chapterPolicy === 'intermediate_remove_shift_numbering') &&
        Array.isArray(nextDoc.novel?.chapters)
      ) {
        const renumberChapters = adultScope
          ? nextDoc.novel.chapters.filter(
              (ch: any) => !adultScope.adultChapterIds.has(String(ch?.id)),
            )
          : nextDoc.novel.chapters;
        for (const rel of collectRenumberFrontmatterRelPaths(projectPath, renumberChapters)) {
          backupFileIntoTrash(projectPath, trashOpDir, rel, backedUpFiles);
        }
      }
      if (projectId) {
        snapshotChapterDerivedSqliteRows(
          getDb(),
          projectId,
          parsed.target.id,
          chapterEpIds,
          backedUpSqliteRows,
        );
        snapshotChapterAmendmentWorldRows(
          getDb(),
          projectId,
          parsed.target.id,
          chapterEpIds,
          backedUpSqliteRows,
        );
      }
    }

    let matchingLocationConflicts: ReturnType<typeof readAtlasSyncConflictInbox>['items'] = [];
    if (parsed.target.kind === 'setting_card' && projectId) {
      snapshotSettingCardDerivedSqliteRows(
        getDb(),
        projectId,
        parsed.target.id,
        backedUpSqliteRows,
      );
      try {
        const openConflicts = readAtlasSyncConflictInbox(projectPath, { status: 'open' }).items;
        matchingLocationConflicts = openConflicts.filter(
          (item) => item.source.locationId === parsed.target.id,
        );
        if (matchingLocationConflicts.length > 0) {
          const inboxRel = path
            .relative(projectPath, getAtlasSyncConflictInboxPath(projectPath))
            .split(path.sep)
            .join('/');
          backupFileIntoTrash(projectPath, trashOpDir, inboxRel, backedUpFiles);
        }
      } catch {
        // Best-effort inbox pre-backup.
      }
    }

    let arcRowsToDelete: Array<Record<string, unknown>> = [];
    if (parsed.target.kind === 'arc' && projectId) {
      const db = getDb();
      if (hasSqliteTable(db, 'closure_arc_summary')) {
        arcRowsToDelete = db
          .prepare('SELECT * FROM closure_arc_summary WHERE project_id = ? AND arc_ref = ?')
          .all(projectId, parsed.target.id) as Array<Record<string, unknown>>;
        if (arcRowsToDelete.length > 0) {
          backedUpSqliteRows.push({ table: 'closure_arc_summary', rows: arcRowsToDelete });
        }
      }
    }

    let materialRowsToDelete: Array<Record<string, unknown>> = [];
    if (parsed.target.kind === 'material' && projectId) {
      const db = getDb();
      if (hasSqliteTable(db, 'closure_material')) {
        materialRowsToDelete = db
          .prepare('SELECT * FROM closure_material WHERE project_id = ? AND material_id = ?')
          .all(projectId, parsed.target.id) as Array<Record<string, unknown>>;
        if (materialRowsToDelete.length > 0) {
          backedUpSqliteRows.push({ table: 'closure_material', rows: materialRowsToDelete });
          if (hasSqliteTable(db, 'closure_craft_distill')) {
            const distillRows = db
              .prepare('SELECT * FROM closure_craft_distill WHERE material_id = ?')
              .all(parsed.target.id) as Array<Record<string, unknown>>;
            if (distillRows.length > 0) {
              backedUpSqliteRows.push({ table: 'closure_craft_distill', rows: distillRows });
            }
          }
        }
      }
    }

    const subjectIdsToUnbind = new Set<string>();
    if (
      projectId &&
      (parsed.target.kind === 'setting_card' ||
        parsed.target.kind === 'scene' ||
        parsed.target.kind === 'chapter' ||
        parsed.target.kind === 'episode' ||
        parsed.target.kind === 'volume' ||
        parsed.target.kind === 'atlas_entity')
    ) {
      subjectIdsToUnbind.add(parsed.target.id);
      if (parsed.target.kind === 'chapter') {
        for (const epRef of chapterEpIds) {
          if (typeof epRef === 'string' && epRef) subjectIdsToUnbind.add(epRef);
        }
      }
      snapshotVisualAssetUsesRows(
        getDb(),
        projectId,
        { bySubjectIds: [...subjectIdsToUnbind] },
        backedUpSqliteRows,
      );
    }

    let visualAssetTargetId = parsed.target.id;
    let visualAssetRowsToDelete: Array<Record<string, unknown>> = [];
    let visualAssetUnbindIds: string[] = [];
    let studioLoaded: ReturnType<typeof readStudioStateRaw> | undefined;
    const mapAssetRelPaths = new Set<string>();
    if (parsed.target.kind === 'visual_asset') {
      if (projectId) {
        const db = getDb();
        const regAsset =
          getVisualAsset(projectId, parsed.target.id) ??
          findVisualAssetByRelativePath(projectId, parsed.target.id);
        visualAssetTargetId = regAsset?.assetId ?? parsed.target.id;
        visualAssetUnbindIds = [
          ...new Set(
            [visualAssetTargetId, parsed.target.id, ...(signals.visualAssetAliases ?? [])].filter(
              Boolean,
            ),
          ),
        ];
        if (hasSqliteTable(db, 'closure_visual_assets')) {
          visualAssetRowsToDelete = db
            .prepare('SELECT * FROM closure_visual_assets WHERE project_id = ? AND asset_id = ?')
            .all(projectId, visualAssetTargetId) as Array<Record<string, unknown>>;
          if (visualAssetRowsToDelete.length > 0) {
            backedUpSqliteRows.push({
              table: 'closure_visual_assets',
              rows: visualAssetRowsToDelete,
            });
          }
        }
        snapshotVisualAssetUsesRows(
          getDb(),
          projectId,
          { byAssetIds: visualAssetUnbindIds },
          backedUpSqliteRows,
        );
      }

      studioLoaded = readStudioStateRaw(projectPath);
      if (studioLoaded.state) {
        backupFileIntoTrash(projectPath, trashOpDir, STUDIO_STATE_RELATIVE, backedUpFiles);
        const matchAsset = studioLoaded.state.media.find(
          (m) => m.assetId === parsed.target.id || m.relativePath === parsed.target.id,
        );
        if (matchAsset) {
          backupFileIntoTrash(projectPath, trashOpDir, matchAsset.relativePath, backedUpFiles);
        }
      }

      const registerMapAssetRel = (rawRel: string | undefined) => {
        if (!rawRel) return;
        const norm = rawRel.trim().replace(/\\/g, '/').replace(/^\/+/, '');
        if (norm.startsWith('maps/assets/')) {
          mapAssetRelPaths.add(norm);
        } else if (norm.startsWith('assets/')) {
          const prefixed = `maps/${norm}`;
          try {
            const absPrefixed = path.join(projectPath, prefixed);
            assertWithinProject(projectPath, absPrefixed);
            if (fs.existsSync(absPrefixed) && fs.statSync(absPrefixed).isFile()) {
              mapAssetRelPaths.add(prefixed);
            }
          } catch {
            // ignore non-path asset ids
          }
        }
      };
      if (atlas && cascade.report.atlasCascadePlan) {
        for (const removed of cascade.report.atlasCascadePlan.removedIds) {
          if (removed.collection !== 'assets') continue;
          const assetRec = atlas.assets[removed.id];
          if (assetRec?.relativePath) {
            const normRel = assetRec.relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
            registerMapAssetRel(normRel.startsWith('maps/') ? normRel : `maps/${normRel}`);
          }
        }
      }
      registerMapAssetRel(parsed.target.id);
      for (const relPath of mapAssetRelPaths) {
        try {
          const absFile = path.join(projectPath, relPath);
          assertWithinProject(projectPath, absFile);
          if (fs.existsSync(absFile) && fs.statSync(absFile).isFile()) {
            backupFileIntoTrash(projectPath, trashOpDir, relPath, backedUpFiles);
          }
        } catch {
          // ignore unsafe path
        }
      }
    }

    // Write initial manifest atomically BEFORE any destructive rmSync / SQLite DELETE / disk overwrite.
    const isNonRestorable =
      parsed.target.kind === 'workbench_draft' || parsed.target.kind === 'deep_inquiry_run';
    const stampScope = allowAdult
      ? collectSafeDeleteAdultScope(
          projectPath,
          projectId,
          doc,
          studioLoaded?.state ?? readStudioStateRaw(projectPath).state,
        )
      : undefined;
    const isAdultTarget =
      Boolean(stampScope && isDeleteTargetAdultRestricted(parsed.target, doc, atlas, stampScope)) ||
      (allowAdult &&
        parsed.target.kind === 'deep_inquiry_run' &&
        (await isDeepInquiryTargetAdultRestricted(projectPath, parsed.target.id)));
    const createdAt = new Date().toISOString();
    const buildManifest = (): TrashManifest => ({
      version: 1,
      opId,
      createdAt,
      restorable: !isNonRestorable,
      operationKind: 'safe_delete',
      projectId,
      ...(workId ? { workId } : {}),
      ...(isAdultTarget ? { ratingScope: 'adult_only' as const } : {}),
      target: parsed.target,
      ...(parsed.chapterPolicy ? { chapterPolicy: parsed.chapterPolicy } : {}),
      summaryZh: visibleReport.summaryZh,
      ...(preDeleteGitCommitOid ? { preDeleteGitCommitOid } : {}),
      backedUpFiles,
      backedUpSqliteRows,
      ...(studioTrashAssetIds.length > 0 ? { studioTrashAssetIds } : {}),
      ...(studioDetachedUses.length > 0 ? { studioDetachedUses } : {}),
      removedRefs: cascade.removedRefs,
      updatedRefs: cascade.updatedRefs,
    });
    const manifestPath = writeTrashManifestAtomic(trashOpDir, buildManifest());

    // ── Phase B: Destructive mutations (all backed up + initial manifest persisted) ──
    if (parsed.target.kind === 'chapter') {
      for (const rel of chapterSectionRels) {
        const absFile = path.join(projectPath, rel);
        assertWithinProject(projectPath, absFile);
        if (fs.existsSync(absFile)) {
          fs.rmSync(absFile, { force: true });
        }
      }
      removeBackedUpRelFiles(projectPath, chapterLintRels);
      try {
        if (fs.existsSync(driftLedgerPath(projectPath)))
          registerSelfWrite(driftLedgerPath(projectPath));
        removeChapterFromDriftLedger(projectPath, parsed.target.id);
        deleteSwipesForChapter(projectPath, parsed.target.id);
      } catch {
        /* Best-effort drift-ledger & swipes cleanup */
      }
      const chSql = cleanChapterDerivedStateInSqlite({
        projectId,
        chapterId: parsed.target.id,
        episodeIds: chapterEpIds,
        backedUpSqliteRows: [],
      });
      sqliteCleanedRows +=
        chSql.removedChunkAndSummaryEntries +
        chSql.removedChapterSummaries +
        chSql.removedWorldPatches +
        chSql.removedWorldSlices +
        chSql.removedWorldGenerations +
        chSql.rolledBackCustomDeltas +
        chSql.removedMentions +
        chSql.removedFeedbackRows +
        cleanChapterDerivedStateInProjectSqlite(projectPath, parsed.target.id, chapterSectionRels);

      if (
        (parsed.chapterPolicy === 'renumber_shift' ||
          parsed.chapterPolicy === 'intermediate_remove_shift_numbering') &&
        Array.isArray(nextDoc.novel?.chapters)
      ) {
        for (const ch of nextDoc.novel.chapters) {
          if (adultScope && adultScope.adultChapterIds.has(String(ch?.id))) continue;
          updateChapterFrontmatterOrderIfPresent(projectPath, ch, trashOpDir, backedUpFiles);
        }
      }

      if (projectId && atlas) {
        const chapterRollbackTargets = new Set<string>([parsed.target.id, ...chapterEpIds]);
        rollbackAtlasStoryChangesOnDisk({
          projectPath,
          projectId,
          opId,
          targetIds: chapterRollbackTargets,
          chapterId: parsed.target.id,
          removedRefs: cascade.removedRefs,
          updatedRefs: cascade.updatedRefs,
        });
      }
    }

    if (parsed.target.kind === 'episode' && projectId && atlas) {
      rollbackAtlasStoryChangesOnDisk({
        projectPath,
        projectId,
        opId,
        targetIds: new Set<string>([parsed.target.id]),
        removedRefs: cascade.removedRefs,
        updatedRefs: cascade.updatedRefs,
      });
    }

    if (parsed.target.kind === 'setting_card' && projectId) {
      sqliteCleanedRows += cleanSettingCardDerivedStateInSqlite(
        getDb(),
        projectId,
        parsed.target.id,
        [],
      );
      if (matchingLocationConflicts.length > 0) {
        try {
          for (const item of matchingLocationConflicts) {
            await resolveAtlasSyncConflict(projectPath, {
              conflictId: item.id,
              resolution: 'dismissed',
              note: `location-card-deleted:${parsed.target.id}`,
            });
            cascade.updatedRefs.push(`atlas_sync_conflicts.${item.id}`);
          }
        } catch {
          // Best-effort inbox cleanup.
        }
      }
    }

    if (parsed.target.kind === 'arc' && projectId && arcRowsToDelete.length > 0) {
      sqliteCleanedRows += getDb()
        .prepare('DELETE FROM closure_arc_summary WHERE project_id = ? AND arc_ref = ?')
        .run(projectId, parsed.target.id).changes;
    }

    if (parsed.target.kind === 'material' && projectId && materialRowsToDelete.length > 0) {
      const db = getDb();
      db.transaction(() => {
        if (hasSqliteTable(db, 'closure_craft_distill')) {
          sqliteCleanedRows += db
            .prepare('DELETE FROM closure_craft_distill WHERE material_id = ?')
            .run(parsed.target.id).changes;
        }
        sqliteCleanedRows += db
          .prepare('DELETE FROM closure_material WHERE project_id = ? AND material_id = ?')
          .run(projectId, parsed.target.id).changes;
      })();
    }

    if (parsed.target.kind === 'workbench_draft') {
      const draftRes = await deleteWorkbenchDraft(projectPath, parsed.target.id);
      if (draftRes.deleted) {
        sqliteCleanedRows += draftRes.removedVersions;
      }
    }

    if (parsed.target.kind === 'deep_inquiry_run') {
      const { deleteDeepInquiryRun, deleteDeepReadingSession } = await import('./deepInquiryIpc');
      const runDel = await deleteDeepInquiryRun(projectPath, parsed.target.id);
      if (!runDel.deleted) {
        const readingDel = await deleteDeepReadingSession(projectPath, parsed.target.id);
        sqliteCleanedRows += readingDel.removedDbRows;
      } else {
        sqliteCleanedRows += runDel.removedDbRows;
      }
    }

    if (projectId && subjectIdsToUnbind.size > 0) {
      for (const sid of subjectIdsToUnbind) {
        const removed = unbindVisualAssetUsesBySubject(projectId, sid);
        sqliteCleanedRows += removed.length;
        for (const r of removed) {
          cascade.removedRefs.push(
            `closure_visual_asset_uses.${String(r.target_kind)}.${String(r.subject_id)}.${String(r.slot)}`,
          );
        }
      }
    }

    if (parsed.target.kind === 'visual_asset') {
      if (projectId) {
        if (
          visualAssetRowsToDelete.length > 0 &&
          softDeleteVisualAsset(projectId, visualAssetTargetId)
        ) {
          sqliteCleanedRows += 1;
          cascade.removedRefs.push(`closure_visual_assets.${visualAssetTargetId}`);
        }
        const seenUnboundUseIds = new Set<string>();
        for (const candidateAssetId of visualAssetUnbindIds) {
          for (const r of unbindVisualAssetUsesByAsset(projectId, candidateAssetId)) {
            const uid = typeof r.use_id === 'string' ? r.use_id : JSON.stringify(r);
            if (seenUnboundUseIds.has(uid)) continue;
            seenUnboundUseIds.add(uid);
            sqliteCleanedRows += 1;
            cascade.removedRefs.push(
              `closure_visual_asset_uses.${String(r.target_kind)}.${String(r.subject_id)}.${String(r.slot)}`,
            );
          }
        }
      }

      if (studioLoaded?.state) {
        const matchAsset = studioLoaded.state.media.find(
          (m) => m.assetId === parsed.target.id || m.relativePath === parsed.target.id,
        );
        if (matchAsset) {
          const trashed = trashStudioMediaAsset(studioLoaded.state, matchAsset.assetId, {
            trashOpId: opId,
            detachUses: true,
          });
          if (trashed.trashed) {
            studioTrashAssetIds.push(matchAsset.assetId);
            studioDetachedUses.push(...trashed.detachedUses);
            studioLoaded.state.revision += 1;
            const studioAbs = path.join(projectPath, STUDIO_STATE_RELATIVE);
            registerSelfWrite(studioAbs);
            atomicWriteFileSync(studioAbs, JSON.stringify(studioLoaded.state));
          }
        }
      }

      for (const relPath of mapAssetRelPaths) {
        try {
          const absFile = path.join(projectPath, relPath);
          assertWithinProject(projectPath, absFile);
          if (fs.existsSync(absFile) && fs.statSync(absFile).isFile()) {
            registerSelfWrite(absFile);
            fs.rmSync(absFile, { force: true });
            if (!cascade.removedRefs.includes(relPath)) {
              cascade.removedRefs.push(relPath);
            }
          }
        } catch {
          // ignore unsafe path
        }
      }
    }

    if (cascade.report.atlasCascadePlan && cascade.report.atlasCascadePlan.deltas.length > 0) {
      applyAtlasDeltasOnDisk(projectPath, projectId, opId, cascade.report.atlasCascadePlan.deltas);
    }

    const docChanged = JSON.stringify(nextDoc) !== JSON.stringify(doc);
    if (docChanged) {
      nextDoc.meta = {
        ...(nextDoc.meta ?? {}),
        updated_at: new Date().toISOString(),
        version: (typeof nextDoc.meta?.version === 'number' ? nextDoc.meta.version : 0) + 1,
      };
      registerSelfWrite(path.join(projectPath, 'project.yaml'));
      saveProject(projectPath, nextDoc as any);
      invalidateParsedProjectDocumentCache(projectPath);
      notifyUI({
        type: 'file:changed',
        projectPath,
        path: 'project.yaml',
        paths: ['project.yaml'],
      });
      notifyUI({ type: 'outline:changed', projectPath });
      const deletedChapterIds = new Set<string>(
        parsed.target.kind === 'chapter' ? [parsed.target.id] : [],
      );
      for (const ref of cascade.removedRefs) {
        const m = /^chapters\/(.+)\.md$/i.exec(ref.replace(/\\/g, '/'));
        if (m?.[1]) deletedChapterIds.add(m[1]);
      }
      for (const chapterId of deletedChapterIds)
        notifyUI({ type: 'chapter:changed', projectPath, chapterId });
    }

    writeTrashManifestAtomic(trashOpDir, {
      ...buildManifest(),
      postDeleteFileHashes: capturePostDeleteFileHashes(projectPath, backedUpFiles),
    });

    if (
      projectId &&
      (docChanged || cascade.removedRefs.length > 0 || cascade.updatedRefs.length > 0)
    ) {
      try {
        const db = getDb();
        if (hasSqliteTable(db, 'closure_sdk_nwm_generation')) {
          invalidateSdkNwmProject(db, projectId, Date.now());
        }
        if (docChanged) {
          reindexForeshadowRegistry(nextDoc.promise_registry, projectId, {
            projectDir: projectPath,
            projectDoc: nextDoc as Record<string, unknown>,
          });
          await reindexAssetCards(projectPath, { resolveModel: () => null });
        }
      } catch (err) {
        getLogger().warn(
          { err, projectPath, targetKind: parsed.target.kind },
          'safeDelete: post-delete index/NWM sync skipped',
        );
      }
      void import('../graphRag/applicationProduction')
        .then((m) =>
          m.scheduleBestEffortSdkNwmPostWriteRefresh({
            projectPath,
            reason: `safe_delete:${parsed.target.kind}`,
          }),
        )
        .catch(() => undefined);
    }

    return {
      ok: true,
      applied: true,
      dryRun: false,
      opId,
      report: visibleReport,
      removedRefs: adultScope
        ? filterAdultSafeDeleteRefs(cascade.removedRefs, adultScope)
        : cascade.removedRefs,
      updatedRefs: adultScope
        ? filterAdultSafeDeleteRefs(cascade.updatedRefs, adultScope)
        : cascade.updatedRefs,
      externalCleanupHints: cascade.externalCleanupHints,
      trashManifestPath: path.relative(projectPath, manifestPath).split(path.sep).join('/'),
      ...(preDeleteGitCommitOid ? { preDeleteGitCommitOid } : {}),
      sqliteCleanedRows,
    };
  });
}

export async function executeChapterRollback(
  rawInput: ExecuteChapterRollbackInput,
): Promise<ExecuteChapterRollbackResult> {
  const parsed = executeChapterRollbackInputSchema.parse(rawInput);
  const projectPath = path.resolve(parsed.projectPath);
  const allowAdult = resolveAuthorSafeDeleteAllowAdult(projectPath, rawInput.allowAdult);
  if (parsed.dryRun) {
    assertSafePath(projectPath);
  } else {
    assertWritableSafePath(projectPath);
  }
  const policy = parsed.policy ?? 'rollback_latest_keep_episode';
  const opId = sanitizeOpIdSegment(
    parsed.operationId ?? `rb_${Date.now()}_${randomUUID().slice(0, 8)}`,
  );

  return withProjectLock(projectPath, async () => {
    invalidateParsedProjectDocumentCache(projectPath);
    const loadedDoc = loadProject(projectPath);
    const emptySqlite = {
      removedChunkAndSummaryEntries: 0,
      removedChapterSummaries: 0,
      removedWorldPatches: 0,
      removedWorldSlices: 0,
      removedWorldGenerations: 0,
      rolledBackCustomDeltas: 0,
      removedMentions: 0,
      removedFeedbackRows: 0,
    };
    const fail = (
      error: string,
      chapterId = parsed.chapterId ?? '',
    ): ExecuteChapterRollbackResult => ({
      ok: false,
      rolledBack: false,
      dryRun: Boolean(parsed.dryRun),
      opId,
      chapterId,
      episodeIds: [],
      policy,
      removedRefs: [],
      updatedRefs: [],
      sqliteSummary: emptySqlite,
      error,
    });
    if (!loadedDoc) return fail('project-not-found');

    const doc = structuredClone(loadedDoc) as Record<string, any>;
    const { projectId, workId } = resolveProjectIdentity(projectPath, doc);
    const adultScope = !allowAdult
      ? collectSafeDeleteAdultScope(projectPath, projectId, doc, null)
      : undefined;
    const allChapters: Array<Record<string, any>> = Array.isArray(doc.novel?.chapters)
      ? doc.novel.chapters
      : [];
    const chapters = adultScope
      ? allChapters.filter((c) => !adultScope.adultChapterIds.has(String(c.id)))
      : allChapters;
    if (chapters.length === 0) return fail('no-chapters-to-rollback');

    const maxSortOrder = Math.max(...chapters.map((c) => Number(c.sort_order ?? 0)));
    const latestChapter = [...chapters].sort(
      (a, b) => Number(b.sort_order ?? 0) - Number(a.sort_order ?? 0),
    )[0]!;
    const targetChapterId = parsed.chapterId ?? String(latestChapter.id);
    const targetChapter = chapters.find((c) => c.id === targetChapterId);
    if (!targetChapter) return fail(`chapter-not-found:${targetChapterId}`, targetChapterId);
    if (Number(targetChapter.sort_order ?? 0) !== maxSortOrder)
      return fail('chapter-rollback-requires-latest-chapter', targetChapterId);

    const linkedEpisodeSet = new Set<string>(
      (Array.isArray(targetChapter.episodeRefs) ? targetChapter.episodeRefs : []).filter(
        (epId: unknown): epId is string =>
          typeof epId === 'string' && (!adultScope || !isAdultEpisodeRef(epId, adultScope)),
      ),
    );
    if (linkedEpisodeSet.size === 0 && Array.isArray(doc.episode_outlines)) {
      const matchedEp = doc.episode_outlines.find(
        (ep: any) =>
          ep &&
          ep.index === targetChapter.sort_order &&
          (!adultScope || !isAdultEpisodeRef(String(ep.id ?? ''), adultScope)),
      );
      if (matchedEp && typeof matchedEp.id === 'string') linkedEpisodeSet.add(matchedEp.id);
    }
    const episodeIds = [...linkedEpisodeSet];

    const { workspace: atlas } = readAtlasWorkspaceFromDisk(projectPath, projectId);
    const partitioned = adultScope ? partitionDocForAllAgesDeleteScan(doc, adultScope) : undefined;
    const scanDoc = partitioned ? partitioned.scanDoc : doc;
    const signals = await collectDeleteAnalysisSignals(
      projectPath,
      projectId,
      scanDoc,
      { kind: 'chapter', id: targetChapterId },
      { adultScope },
    );
    const cascade = applyProjectDeleteCascade(
      scanDoc as SafeDeleteProjectInput,
      { kind: 'chapter', id: targetChapterId },
      { chapterPolicy: policy, forceHardConflicts: true, dryRun: parsed.dryRun },
      atlas,
      signals,
    );

    if (parsed.dryRun) {
      return {
        ok: true,
        rolledBack: false,
        dryRun: true,
        opId,
        chapterId: targetChapterId,
        episodeIds,
        policy,
        removedRefs: cascade.removedRefs,
        updatedRefs: cascade.updatedRefs,
        sqliteSummary: emptySqlite,
      };
    }

    const nextDoc = cascade.nextProject as Record<string, any>;
    const removedRefs = [...cascade.removedRefs];
    const updatedRefs = [...cascade.updatedRefs];

    rollbackChapterStorySyncMutationsInDoc(
      nextDoc,
      scanDoc,
      targetChapterId,
      linkedEpisodeSet,
      policy === 'rollback_latest_keep_episode',
      removedRefs,
      updatedRefs,
    );
    if (partitioned)
      mergePreservedAdultEntriesIntoDoc(nextDoc, partitioned.hidden, {
        kind: 'chapter',
        id: targetChapterId,
      });
    const preAnchor = await createMilestoneCheckpoint({
      projectPath,
      category: 'safety-anchor',
      label: `末章回滚前安全锚点 (${parsed.chapterId ?? 'latest'})`,
      chapterId: targetChapterId,
      runId: opId,
    });
    const preRollbackGitCommitOid = preAnchor.oid ?? preAnchor.headOid ?? undefined;
    ensureOrisonGitIgnore(projectPath);
    const trashOpDir = path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'trash', opId);
    assertWithinProject(projectPath, trashOpDir);
    fs.mkdirSync(trashOpDir, { recursive: true });
    const backedUpFiles: TrashBackedUpFile[] = [];
    const backedUpSqliteRows: TrashBackedUpSqliteTableRows[] = [];
    // ── Phase A: Backup all files & pre-snapshot SQLite rows, then persist initial manifest ──
    backupFileIntoTrash(projectPath, trashOpDir, 'project.yaml', backedUpFiles);
    if (fs.existsSync(path.join(projectPath, 'maps', 'atlas.json')))
      backupFileIntoTrash(projectPath, trashOpDir, 'maps/atlas.json', backedUpFiles);
    const sectionRels: string[] =
      Array.isArray(targetChapter.sections) && targetChapter.sections.length > 0
        ? targetChapter.sections.map((s: any) =>
            String(s.content_file ?? s.contentFile ?? `chapters/${targetChapterId}.md`),
          )
        : [`chapters/${targetChapterId}.md`];
    if (!sectionRels.includes(`chapters/${targetChapterId}.md`))
      sectionRels.push(`chapters/${targetChapterId}.md`);
    for (const rel of sectionRels) backupFileIntoTrash(projectPath, trashOpDir, rel, backedUpFiles);
    const lintRels = collectChapterLintArtifactRelPaths(projectPath, targetChapterId);
    for (const rel of lintRels) backupFileIntoTrash(projectPath, trashOpDir, rel, backedUpFiles);
    const driftRel = `${WORKSPACE_DIRECTORY_NAME}/lint/drift-ledger.json`;
    if (fs.existsSync(driftLedgerPath(projectPath)))
      backupFileIntoTrash(projectPath, trashOpDir, driftRel, backedUpFiles);
    const swipesRel = getExistingChapterSwipesRelativePath(projectPath, targetChapterId);
    if (swipesRel) backupFileIntoTrash(projectPath, trashOpDir, swipesRel, backedUpFiles);
    if (projectId) {
      snapshotChapterDerivedSqliteRows(
        getDb(),
        projectId,
        targetChapterId,
        episodeIds,
        backedUpSqliteRows,
      );
      snapshotChapterAmendmentWorldRows(
        getDb(),
        projectId,
        targetChapterId,
        episodeIds,
        backedUpSqliteRows,
      );
    }
    const isAdultRollbackTarget =
      allowAdult &&
      isAdultEpisodeRef(
        targetChapterId,
        collectSafeDeleteAdultScope(projectPath, projectId, doc, null),
      );
    const createdAt = new Date().toISOString();
    const buildRollbackManifest = (): TrashManifest => ({
      version: 1,
      opId,
      createdAt,
      operationKind: 'chapter_rollback',
      projectId,
      ...(workId ? { workId } : {}),
      ...(isAdultRollbackTarget ? { ratingScope: 'adult_only' as const } : {}),
      target: { kind: 'chapter', id: targetChapterId, label: targetChapter.title },
      chapterPolicy: policy,
      summaryZh: `已回滚末章 "${targetChapter.title ?? targetChapterId}"（策略：${policy}）`,
      ...(preRollbackGitCommitOid ? { preDeleteGitCommitOid: preRollbackGitCommitOid } : {}),
      backedUpFiles,
      backedUpSqliteRows,
      removedRefs,
      updatedRefs,
    });
    const manifestPath = writeTrashManifestAtomic(trashOpDir, buildRollbackManifest());

    // ── Phase B: Destructive mutations ──
    for (const rel of sectionRels) {
      const absFile = path.join(projectPath, rel);
      assertWithinProject(projectPath, absFile);
      if (fs.existsSync(absFile)) {
        fs.rmSync(absFile, { force: true });
      }
    }
    removeBackedUpRelFiles(projectPath, lintRels);
    try {
      if (fs.existsSync(driftLedgerPath(projectPath)))
        registerSelfWrite(driftLedgerPath(projectPath));
      removeChapterFromDriftLedger(projectPath, targetChapterId);
      deleteSwipesForChapter(projectPath, targetChapterId);
    } catch {
      /* Best-effort drift-ledger & swipes cleanup */
    }

    // Selective Atlas `story_change` history undo (pure `undoAtlasCommand`) + candidate cleanup.
    let atlasRollbackSummary: AtlasSelectiveRollbackSummary | undefined;
    if (projectId && atlas) {
      const rollbackAtlasTargets = new Set<string>([targetChapterId, ...linkedEpisodeSet]);
      atlasRollbackSummary = rollbackAtlasStoryChangesOnDisk({
        projectPath,
        projectId,
        opId,
        targetIds: rollbackAtlasTargets,
        chapterId: targetChapterId,
        removedRefs,
        updatedRefs,
      });
    }

    const sqliteSummary = cleanChapterDerivedStateInSqlite({
      projectId,
      chapterId: targetChapterId,
      episodeIds,
      backedUpSqliteRows: [],
    });
    cleanChapterDerivedStateInProjectSqlite(projectPath, targetChapterId, sectionRels);

    nextDoc.meta = {
      ...(nextDoc.meta ?? {}),
      updated_at: new Date().toISOString(),
      version: (typeof nextDoc.meta?.version === 'number' ? nextDoc.meta.version : 0) + 1,
    };
    registerSelfWrite(path.join(projectPath, 'project.yaml'));
    saveProject(projectPath, nextDoc as any);
    invalidateParsedProjectDocumentCache(projectPath);

    writeTrashManifestAtomic(trashOpDir, {
      ...buildRollbackManifest(),
      postDeleteFileHashes: capturePostDeleteFileHashes(projectPath, backedUpFiles),
    });

    if (projectId) {
      try {
        const db = getDb();
        if (hasSqliteTable(db, 'closure_sdk_nwm_generation')) {
          invalidateSdkNwmProject(db, projectId, Date.now());
        }
        reindexForeshadowRegistry(nextDoc.promise_registry, projectId, {
          projectDir: projectPath,
          projectDoc: nextDoc as Record<string, unknown>,
        });
        await reindexAssetCards(projectPath, { resolveModel: () => null });
      } catch (err) {
        getLogger().warn(
          { err, projectPath, chapterId: targetChapterId },
          'executeChapterRollback: post-rollback index/NWM sync skipped',
        );
      }
      void import('../graphRag/applicationProduction')
        .then((m) =>
          m.scheduleBestEffortSdkNwmPostWriteRefresh({
            projectPath,
            reason: `chapter_rollback:${targetChapterId}`,
          }),
        )
        .catch(() => undefined);
    }

    notifyUI({
      type: 'file:changed',
      projectPath,
      path: 'project.yaml',
      paths: ['project.yaml', ...sectionRels],
    });
    notifyUI({ type: 'outline:changed', projectPath });
    notifyUI({ type: 'chapter:changed', projectPath, chapterId: targetChapterId });

    return {
      ok: true,
      rolledBack: true,
      dryRun: false,
      opId,
      chapterId: targetChapterId,
      episodeIds,
      policy,
      trashManifestPath: path.relative(projectPath, manifestPath).split(path.sep).join('/'),
      ...(preRollbackGitCommitOid ? { preRollbackGitCommitOid } : {}),
      removedRefs: adultScope ? filterAdultSafeDeleteRefs(removedRefs, adultScope) : removedRefs,
      updatedRefs: adultScope ? filterAdultSafeDeleteRefs(updatedRefs, adultScope) : updatedRefs,
      ...(atlasRollbackSummary ? { atlasRollbackSummary } : {}),
      sqliteSummary,
    };
  });
}

function isTrashManifestBoundToCurrentProject(
  currentProjectId: string | undefined,
  manifestProjectId: unknown,
): boolean {
  const expected = typeof currentProjectId === 'string' ? currentProjectId.trim() : '';
  const actual = typeof manifestProjectId === 'string' ? manifestProjectId.trim() : '';
  return expected ? actual === expected : actual.length === 0;
}
function isTrashManifestAdultRestricted(
  projectPath: string,
  manifest: TrashManifest,
  manifestFile: string | undefined,
  liveDoc: Record<string, any>,
  liveAtlas: AtlasWorkspace | null,
  liveScope: SafeDeleteAdultScope,
): boolean {
  if (
    manifest.ratingScope === 'adult_only' ||
    isRestrictedJsonRecord(manifest as unknown as Record<string, unknown>, SAFE_DELETE_ADULT_PRUNE)
  )
    return true;
  if (isDeleteTargetAdultRestricted(manifest.target, liveDoc, liveAtlas, liveScope)) return true;
  if (manifest.studioTrashAssetIds?.some((id) => liveScope.isVisualAssetAdult(id))) return true;
  if (
    manifest.studioDetachedUses?.some(
      (u) =>
        liveScope.isVisualAssetAdult(u.assetId) ||
        liveScope.adultSubjectIds.has(u.target.subjectId),
    )
  )
    return true;
  const checkPath = (p: unknown): boolean =>
    typeof p === 'string' && (isRestrictedAdultRelativePath(p) || liveScope.isVisualAssetAdult(p));
  for (const ref of [...(manifest.removedRefs ?? []), ...(manifest.updatedRefs ?? [])]) {
    if (checkPath(ref) || isAdultEpisodeRef(ref, liveScope)) return true;
    const p1 = ref.split('.')[1];
    if (
      p1 &&
      (liveScope.adultSubjectIds.has(p1) ||
        liveScope.adultVisualIds.has(p1) ||
        liveScope.adultMaterialIds.has(p1))
    )
      return true;
  }
  for (const grp of manifest.backedUpSqliteRows ?? []) {
    for (const row of grp.rows ?? []) {
      if (!isPlainRecord(row)) continue;
      if (isRestrictedJsonRecord(row, SAFE_DELETE_ADULT_PRUNE) || row.rail === 'adult_only')
        return true;
      for (const k of ['relative_path', 'source_path', 'content_file', 'file_path'] as const)
        if (checkPath(row[k])) return true;
      for (const k of ['chapter_id', 'episode_id'] as const)
        if (typeof row[k] === 'string' && isAdultEpisodeRef(row[k] as string, liveScope))
          return true;
      for (const k of ['subject_id', 'entry_id', 'asset_id', 'material_id'] as const) {
        const v = typeof row[k] === 'string' ? (row[k] as string) : '';
        if (
          v &&
          (liveScope.adultSubjectIds.has(v) ||
            liveScope.isVisualAssetAdult(v) ||
            liveScope.adultMaterialIds.has(v))
        )
          return true;
      }
    }
  }
  const trashOpDir = manifestFile ? path.dirname(manifestFile) : undefined;
  for (const fe of manifest.backedUpFiles ?? []) {
    if (checkPath(fe.relativePath)) return true;
    if (!trashOpDir || !fe.existed) continue;
    try {
      const absBackup = path.join(trashOpDir, fe.backupFile);
      assertWithinProject(projectPath, absBackup);
      if (!fs.existsSync(absBackup)) continue;
      const normRel = normRelPathLower(fe.relativePath);
      if (
        normRel.endsWith('.md') &&
        hasRestrictedFrontmatterFileSync(absBackup, SAFE_DELETE_ADULT_PRUNE)
      )
        return true;
      if (normRel === 'project.yaml') {
        const snapDoc = yaml.parse(
          fs.readFileSync(absBackup, 'utf8').replace(/^\uFEFF/, ''),
        ) as Record<string, any> | null;
        if (
          snapDoc &&
          isDeleteTargetAdultRestricted(
            manifest.target,
            snapDoc,
            liveAtlas,
            collectSafeDeleteAdultScope(projectPath, manifest.projectId, snapDoc, null),
          )
        )
          return true;
      } else if (normRel === STUDIO_STATE_RELATIVE.toLowerCase()) {
        const snapStudio = JSON.parse(fs.readFileSync(absBackup, 'utf8')) as StudioState;
        if (snapStudio && Array.isArray(snapStudio.media)) {
          const snapScope = collectSafeDeleteAdultScope(
            projectPath,
            manifest.projectId,
            liveDoc,
            snapStudio,
          );
          if (
            (manifest.target.kind === 'visual_asset' &&
              snapScope.isVisualAssetAdult(manifest.target.id)) ||
            manifest.studioTrashAssetIds?.some((id) => snapScope.isVisualAssetAdult(id))
          )
            return true;
        }
      }
    } catch {
      /* ignore unreadable backup */
    }
  }
  return false;
}
function loadLiveTrashAdultContext(projectPath: string) {
  const doc = (loadProject(projectPath) as Record<string, any> | null) ?? {};
  const { projectId } = resolveProjectIdentity(projectPath, doc);
  const { workspace: atlas } = readAtlasWorkspaceFromDisk(projectPath, projectId);
  return {
    doc,
    atlas,
    scope: collectSafeDeleteAdultScope(
      projectPath,
      projectId,
      doc,
      readStudioStateRaw(projectPath).state,
    ),
  };
}
export async function listTrashEntries(
  rawInput: ListTrashEntriesInput,
): Promise<{ entries: TrashManifest[] }> {
  const parsed = listTrashEntriesInputSchema.parse(rawInput);
  const projectPath = path.resolve(parsed.projectPath);
  assertSafePath(projectPath);
  const allowAdult = resolveAuthorSafeDeleteAllowAdult(projectPath, rawInput.allowAdult);
  const currentProjectId = getProject(projectPath)?.projectId;
  let visibleRecords = readAllTrashManifestsSorted(projectPath).filter(({ manifest }) =>
    isTrashManifestBoundToCurrentProject(currentProjectId, manifest.projectId),
  );
  if (!allowAdult && visibleRecords.length > 0) {
    const ctx = loadLiveTrashAdultContext(projectPath);
    visibleRecords = visibleRecords.filter(
      ({ manifest, manifestFile }) =>
        !isTrashManifestAdultRestricted(
          projectPath,
          manifest,
          manifestFile,
          ctx.doc,
          ctx.atlas,
          ctx.scope,
        ),
    );
  }
  const entries = visibleRecords.slice(0, parsed.limit ?? 50).map(({ manifest, manifestFile }) => ({
    ...manifest,
    ...computeTrashEntryRestoreRiskMeta({
      projectPath,
      manifest,
      manifestFile,
      allSortedRecords: visibleRecords,
    }),
  }));
  return { entries };
}
export async function restoreTrashEntry(
  rawInput: RestoreTrashEntryInput,
): Promise<RestoreTrashEntryResult> {
  const parsed = restoreTrashEntryInputSchema.parse(rawInput);
  const projectPath = path.resolve(parsed.projectPath);
  assertWritableSafePath(projectPath);
  const allowAdult = resolveAuthorSafeDeleteAllowAdult(projectPath, rawInput.allowAdult);
  const opId = sanitizeOpIdSegment(parsed.opId);
  let manifestFile = path.join(
    projectPath,
    WORKSPACE_DIRECTORY_NAME,
    'trash',
    opId,
    'manifest.json',
  );
  let trashOpDir = path.dirname(manifestFile);
  if (!fs.existsSync(manifestFile)) {
    const legacyFile = path.join(
      projectPath,
      LEGACY_WORKSPACE_DIRECTORY_NAME,
      'trash',
      opId,
      'manifest.json',
    );
    if (fs.existsSync(legacyFile)) {
      manifestFile = legacyFile;
      trashOpDir = path.dirname(legacyFile);
    } else
      return {
        ok: false,
        restored: false,
        opId,
        restoredFiles: [],
        restoredSqliteRows: 0,
        error: `trash-entry-not-found:${opId}`,
      };
  }
  assertWithinProject(projectPath, manifestFile);
  return withProjectLock(projectPath, async () => {
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as TrashManifest;
    const currentProjectId = getProject(projectPath)?.projectId;
    if (!isTrashManifestBoundToCurrentProject(currentProjectId, manifest.projectId)) {
      return {
        ok: false,
        restored: false,
        opId,
        restoredFiles: [],
        restoredSqliteRows: 0,
        error: 'trash-entry-project-mismatch',
      };
    }
    const ctx = !allowAdult ? loadLiveTrashAdultContext(projectPath) : undefined;
    if (
      ctx &&
      isTrashManifestAdultRestricted(
        projectPath,
        manifest,
        manifestFile,
        ctx.doc,
        ctx.atlas,
        ctx.scope,
      )
    ) {
      return {
        ok: false,
        restored: false,
        opId,
        restoredFiles: [],
        restoredSqliteRows: 0,
        error: `trash-entry-not-found:${opId}`,
      };
    }
    if (manifest.restorable === false) {
      return {
        ok: false,
        restored: false,
        opId,
        restoredFiles: [],
        restoredSqliteRows: 0,
        error: `trash-entry-not-restorable:${opId}`,
      };
    }
    const allSortedRecords = readAllTrashManifestsSorted(projectPath).filter(
      (rec) =>
        isTrashManifestBoundToCurrentProject(currentProjectId, rec.manifest.projectId) &&
        (!ctx ||
          !isTrashManifestAdultRestricted(
            projectPath,
            rec.manifest,
            rec.manifestFile,
            ctx.doc,
            ctx.atlas,
            ctx.scope,
          )),
    );
    const riskMeta = computeTrashEntryRestoreRiskMeta({
      projectPath,
      manifest,
      manifestFile,
      allSortedRecords,
    });
    const preAnchor = await createMilestoneCheckpoint({
      projectPath,
      category: 'safety-anchor',
      label: `回收站恢复前锚点 (${opId})`,
      runId: opId,
    });
    const preRestoreAnchorMeta = extractPreRestoreCheckpointMeta(preAnchor);

    const restoredFiles: string[] = [];
    let restoredSqliteRows = 0;

    for (const fileEntry of manifest.backedUpFiles ?? []) {
      const absTarget = path.join(projectPath, fileEntry.relativePath);
      assertWithinProject(projectPath, absTarget);
      if (!fileEntry.existed) {
        if (fs.existsSync(absTarget)) {
          registerSelfWrite(absTarget);
          fs.rmSync(absTarget, { force: true });
        }
        continue;
      }
      const absBackup = path.join(trashOpDir, fileEntry.backupFile);
      assertWithinProject(projectPath, absBackup);
      if (!fs.existsSync(absBackup)) continue;
      const bytes = fs.readFileSync(absBackup);
      fs.mkdirSync(path.dirname(absTarget), { recursive: true });
      registerSelfWrite(absTarget);
      atomicWriteFileSync(absTarget, bytes);
      restoredFiles.push(fileEntry.relativePath);
    }

    if (
      Array.isArray(manifest.studioTrashAssetIds) &&
      manifest.studioTrashAssetIds.length > 0 &&
      !restoredFiles.includes(STUDIO_STATE_RELATIVE)
    ) {
      const studioLoaded = readStudioStateRaw(projectPath);
      if (studioLoaded.state) {
        let changed = false;
        for (const assetId of manifest.studioTrashAssetIds) {
          const res = restoreStudioMediaAsset(
            studioLoaded.state,
            assetId,
            manifest.studioDetachedUses,
          );
          if (res.restored) changed = true;
        }
        if (changed) {
          studioLoaded.state.revision += 1;
          const studioAbs = path.join(projectPath, STUDIO_STATE_RELATIVE);
          registerSelfWrite(studioAbs);
          atomicWriteFileSync(studioAbs, JSON.stringify(studioLoaded.state));
          restoredFiles.push(STUDIO_STATE_RELATIVE);
        }
      }
    }

    if (Array.isArray(manifest.backedUpSqliteRows) && manifest.backedUpSqliteRows.length > 0) {
      const db = getDb();
      db.transaction(() => {
        restoredSqliteRows += restoreBackedUpSqliteRowsInTx(
          db,
          currentProjectId,
          manifest.backedUpSqliteRows,
        );
      })();
    }

    invalidateParsedProjectDocumentCache(projectPath);

    manifest.restoredAt = new Date().toISOString();
    atomicWriteFileSync(manifestFile, JSON.stringify(manifest, null, 2));

    if (currentProjectId) {
      try {
        const db = getDb();
        if (hasSqliteTable(db, 'closure_sdk_nwm_generation')) {
          invalidateSdkNwmProject(db, currentProjectId, Date.now());
        }
        const restoredDoc = loadProject(projectPath);
        reindexForeshadowRegistry(restoredDoc?.promise_registry, currentProjectId, {
          projectDir: projectPath,
          projectDoc: (restoredDoc ?? undefined) as Record<string, unknown> | undefined,
        });
        await reindexAssetCards(projectPath, { resolveModel: () => null });
        await rebuildChapterChunks(currentProjectId, projectPath, { resolveModel: () => null });
      } catch (err) {
        getLogger().warn({ err, projectPath, opId }, 'restoreTrashEntry: reindex skipped');
      }
    }

    const derivedRestoredRelPaths = restoredFiles.filter((rel) =>
      /^(?:chapters|settings)\/.+\.md$/i.test(rel.replace(/\\/g, '/')),
    );
    if (derivedRestoredRelPaths.length > 0) {
      try {
        const { publishDerivedSourceFileBestEffort } = await import('./projectFileIpc');
        for (const rel of derivedRestoredRelPaths) {
          await publishDerivedSourceFileBestEffort(projectPath, path.join(projectPath, rel));
        }
      } catch {
        /* Best-effort derived bus publication */
      }
    }

    notifyUI({
      type: 'file:changed',
      projectPath,
      path: 'project.yaml',
      paths: restoredFiles.length > 0 ? restoredFiles : ['project.yaml'],
    });
    notifyUI({ type: 'outline:changed', projectPath });
    const restoredChapterIds = new Set<string>(
      manifest.target.kind === 'chapter' ? [manifest.target.id] : [],
    );
    for (const rel of restoredFiles) {
      const m = /^chapters\/(.+)\.md$/i.exec(rel.replace(/\\/g, '/'));
      if (m?.[1]) restoredChapterIds.add(m[1]);
    }
    for (const chapterId of restoredChapterIds)
      notifyUI({ type: 'chapter:changed', projectPath, chapterId });
    if (restoredFiles.includes('maps/atlas.json')) {
      notifyUI({
        type: 'file:changed',
        projectPath,
        path: 'maps/atlas.json',
        paths: ['maps/atlas.json'],
      });
    }

    return {
      ok: true,
      restored: true,
      opId,
      restoredFiles,
      restoredSqliteRows,
      ...riskMeta,
      ...preRestoreAnchorMeta,
    };
  });
}

function resolveSafeDeleteIpcAllowAdult(
  projectPath: string,
  event: Electron.IpcMainInvokeEvent,
  raw: unknown,
): boolean {
  if (isShowcaseSandboxTarget({ projectDir: projectPath, event })) return false;
  const rec = isPlainRecord(raw) ? raw : undefined;
  const targetChapterId =
    typeof rec?.targetChapterId === 'string' && rec.targetChapterId.trim()
      ? rec.targetChapterId.trim()
      : undefined;
  const targetEpisodeId =
    typeof rec?.targetEpisodeId === 'string' && rec.targetEpisodeId.trim()
      ? rec.targetEpisodeId.trim()
      : undefined;
  return resolveProjectEffectiveRatingTrack(projectPath, {
    ...(targetChapterId ? { targetChapterId } : {}),
    ...(targetEpisodeId ? { targetEpisodeId } : {}),
    ...(rec?.readContext !== undefined ? { readContext: rec.readContext } : {}),
  }).allowAdult;
}
export function registerSafeDeleteIpc(deps?: { trashProjectDir?: TrashProjectDirPort }): void {
  const hostTrashProjectDir: TrashProjectDirPort | undefined =
    deps?.trashProjectDir ??
    (typeof shell?.trashItem === 'function' ? (dir: string) => shell.trashItem(dir) : undefined);
  const domain = defineGuardedIpcDomain({ domain: 'safe-delete', idempotent: false });
  domain.handle(SAFE_DELETE_IPC_CHANNELS.previewImpact, async (event, raw: unknown) => {
    const parsed = previewDeleteImpactInputSchema.parse(raw);
    assertSenderBoundToProject(event, {
      projectDir: parsed.projectPath,
      channel: SAFE_DELETE_IPC_CHANNELS.previewImpact,
    });
    return previewDeleteImpact({
      ...parsed,
      allowAdult: resolveSafeDeleteIpcAllowAdult(parsed.projectPath, event, raw),
    });
  });
  domain.handle(SAFE_DELETE_IPC_CHANNELS.executeSafe, async (event, raw: unknown) => {
    const parsed = executeSafeDeleteInputSchema.parse(raw);
    assertSenderBoundToProject(event, {
      projectDir: parsed.projectPath,
      channel: SAFE_DELETE_IPC_CHANNELS.executeSafe,
    });
    return executeSafeDelete({
      ...parsed,
      allowAdult: resolveSafeDeleteIpcAllowAdult(parsed.projectPath, event, raw),
      ...(parsed.permanentDeleteConfirmed === true
        ? {}
        : hostTrashProjectDir
          ? { trashProjectDir: hostTrashProjectDir }
          : {}),
    });
  });
  domain.handle(SAFE_DELETE_IPC_CHANNELS.rollbackChapter, async (event, raw: unknown) => {
    const parsed = executeChapterRollbackInputSchema.parse(raw);
    assertSenderBoundToProject(event, {
      projectDir: parsed.projectPath,
      channel: SAFE_DELETE_IPC_CHANNELS.rollbackChapter,
    });
    return executeChapterRollback({
      ...parsed,
      allowAdult: resolveSafeDeleteIpcAllowAdult(parsed.projectPath, event, raw),
    });
  });
  domain.handle(SAFE_DELETE_IPC_CHANNELS.listTrash, async (event, raw: unknown) => {
    const parsed = listTrashEntriesInputSchema.parse(raw);
    assertSenderBoundToProject(event, {
      projectDir: parsed.projectPath,
      channel: SAFE_DELETE_IPC_CHANNELS.listTrash,
    });
    return listTrashEntries({
      ...parsed,
      allowAdult: resolveSafeDeleteIpcAllowAdult(parsed.projectPath, event, raw),
    });
  });
  domain.handle(SAFE_DELETE_IPC_CHANNELS.restoreTrash, async (event, raw: unknown) => {
    const parsed = restoreTrashEntryInputSchema.parse(raw);
    assertSenderBoundToProject(event, {
      projectDir: parsed.projectPath,
      channel: SAFE_DELETE_IPC_CHANNELS.restoreTrash,
    });
    return restoreTrashEntry({
      ...parsed,
      allowAdult: resolveSafeDeleteIpcAllowAdult(parsed.projectPath, event, raw),
    });
  });
}

export { deleteImpactRefSchema };
