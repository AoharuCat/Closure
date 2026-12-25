import path from 'node:path';
import {
  WORKSPACE_DIRECTORY_NAME,
  type ChapterRollbackPolicy,
  type SafeDeleteProjectInput,
} from '@closure/shared-contracts';
import {
  analyzeProjectDeleteImpact,
  applyProjectDeleteCascade,
} from '@closure/shared-contracts/server';
import type { StudioMediaUse } from '@closure/shared-contracts/contracts/image-studio';
import {
  assertSafePath,
  assertWithinProject,
  assertWritableSafePath,
} from '@closure/shell-core/core/pathGuard';
import { notifyUI } from '@closure/shell-core/core/toolNotify';
import { getDb } from '@closure/storage-engine/db';
import { reindexAssetCards } from '../../db/assetCardsIndexer';
import { reindexForeshadowRegistry } from '../../db/foreshadowIndexer';
import { ensureDirAsync, existsAsync } from '@closure/storage-engine/fs/asyncAtomicFs';
import { ensureOrisonGitIgnore } from '@closure/storage-engine/fs/localHistory';
import { registerSelfWrite } from '../../fs/projectWatcher';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { invalidateSdkNwmProject } from '@closure/storage-engine/graphRag/generationRepository';
import { getLogger } from '@closure/shell-core/logger';
import { invalidateParsedProjectDocumentCache, loadProject, saveProject } from '../../sync';
import { resolveAuthorSafeDeleteAllowAdult } from '../dualTrackShellHelpers';
import { createMilestoneCheckpoint } from '../milestoneCheckpointService';
import { writeTrashManifestAtomic } from '../safeDeleteRestoreHelpers';
import { capturePostDeleteFileHashes } from '../safeDeleteTrashMetaHelpers';
import {
  collectSafeDeleteAdultScopeAsync,
  filterAdultSafeDeleteRefs,
  isDeepInquiryTargetAdultRestricted,
  isDeleteTargetAdultRestricted,
} from './adultScopeGuard';
import {
  collectDeleteAnalysisSignalsAsync,
  enrichDeleteReportWithVisualBacklinks,
} from './analysisSignals';
import {
  applyAtlasDeltasOnDiskAsync,
  backupFileIntoTrashAsync,
  bindExplicitEpisodeRefsBeforeShift,
} from './atlasAndFrontmatterOps';
import {
  mergePreservedAdultEntriesIntoDoc,
  partitionDocForAllAgesDeleteScan,
} from './docAdultPartition';
import {
  backupNonChapterTargetAsync,
  executeNonChapterDeleteMutationsAsync,
} from './executeEntityAndAssetBackupAndMutate';
import {
  backupChapterForDeleteAsync,
  executeChapterDeleteMutationsAsync,
  executeProjectDelete,
} from './executeProjectAndChapterDelete';
import {
  executeSafeDeleteInputSchema,
  hasSqliteTable,
  readAtlasWorkspaceFromDiskAsync,
  readStudioStateRawAsync,
  resolveProjectIdentity,
  sanitizeOpIdSegment,
  sha256Hex,
  type ExecuteSafeDeleteInput,
  type ExecuteSafeDeleteResult,
  type TrashBackedUpFile,
  type TrashBackedUpSqliteTableRows,
  type TrashManifest,
} from './typesAndSchemas';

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
    parsed.operationId ?? `del_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`,
  );

  if (parsed.target.kind === 'project') {
    return executeProjectDelete({
      projectPath,
      opId,
      allowAdult,
      target: parsed.target,
      confirmUnlockLocked: parsed.confirmUnlockLocked,
      forceHardConflicts: parsed.forceHardConflicts,
      dryRun: parsed.dryRun,
      permanentDeleteConfirmed: parsed.permanentDeleteConfirmed,
      trashProjectDir: rawInput.trashProjectDir,
    });
  }

  return withProjectLock(projectPath, async () => {
    invalidateParsedProjectDocumentCache(projectPath);
    const loadedDoc = loadProject(projectPath);
    if (!loadedDoc) {
      return {
        ok: false,
        applied: false,
        dryRun: Boolean(parsed.dryRun),
        opId,
        report: analyzeProjectDeleteImpact({}, null, parsed.target),
        removedRefs: [],
        updatedRefs: [],
        externalCleanupHints: [],
        sqliteCleanedRows: 0,
        error: 'project-not-found',
      };
    }

    const doc = structuredClone(loadedDoc) as Record<string, any>;
    const { projectId, workId } = resolveProjectIdentity(projectPath, doc);
    const { workspace: atlas } = await readAtlasWorkspaceFromDiskAsync(projectPath, projectId);
    const adultScope = !allowAdult
      ? await collectSafeDeleteAdultScopeAsync(
          projectPath,
          projectId,
          doc,
          (await readStudioStateRawAsync(projectPath)).state,
        )
      : undefined;
    if (adultScope && isDeleteTargetAdultRestricted(parsed.target, doc, atlas, adultScope)) {
      const basisRevision =
        typeof doc.meta?.version === 'number'
          ? `v${doc.meta.version}`
          : sha256Hex(JSON.stringify(doc.meta ?? {})).slice(0, 12);
      return {
        ok: Boolean(parsed.dryRun),
        applied: false,
        dryRun: Boolean(parsed.dryRun),
        opId,
        report: analyzeProjectDeleteImpact({}, null, parsed.target, { basisRevision }),
        removedRefs: [],
        updatedRefs: [],
        externalCleanupHints: [],
        sqliteCleanedRows: 0,
      };
    }

    const partitioned = adultScope ? partitionDocForAllAgesDeleteScan(doc, adultScope) : undefined;
    const scanDoc = partitioned ? partitioned.scanDoc : doc;
    const signals = await collectDeleteAnalysisSignalsAsync(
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
      for (const ch of doc.novel.chapters) {
        savedSortOrdersById.set(String(ch.id), {
          sort_order: ch.sort_order,
          display_number: ch.display_number,
        });
      }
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
      return {
        ok: Boolean(parsed.dryRun),
        applied: false,
        dryRun: Boolean(parsed.dryRun),
        opId,
        report: visibleReport,
        removedRefs: adultScope
          ? filterAdultSafeDeleteRefs(cascade.removedRefs, adultScope)
          : cascade.removedRefs,
        updatedRefs: adultScope
          ? filterAdultSafeDeleteRefs(cascade.updatedRefs, adultScope)
          : cascade.updatedRefs,
        externalCleanupHints: cascade.externalCleanupHints,
        sqliteCleanedRows: 0,
        ...(visibleReport.blockedReason ? { error: visibleReport.blockedReason } : {}),
      };
    }

    const nextDoc = cascade.nextProject as Record<string, any>;
    if (partitioned) {
      mergePreservedAdultEntriesIntoDoc(
        nextDoc,
        partitioned.hidden,
        parsed.target,
        parsed.reassignments,
      );
    }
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
    await ensureDirAsync(trashOpDir);

    const backedUpFiles: TrashBackedUpFile[] = [];
    const backedUpSqliteRows: TrashBackedUpSqliteTableRows[] = [];
    const studioTrashAssetIds: string[] = [];
    const studioDetachedUses: StudioMediaUse[] = [];
    let sqliteCleanedRows = 0;

    await backupFileIntoTrashAsync(projectPath, trashOpDir, 'project.yaml', backedUpFiles);
    if (await existsAsync(path.join(projectPath, 'maps', 'atlas.json'))) {
      await backupFileIntoTrashAsync(projectPath, trashOpDir, 'maps/atlas.json', backedUpFiles);
    }

    const chapterBackupCtx =
      parsed.target.kind === 'chapter'
        ? await backupChapterForDeleteAsync({
            projectPath,
            projectId,
            doc,
            nextDoc,
            chapterId: parsed.target.id,
            chapterPolicy: parsed.chapterPolicy,
            adultScope,
            trashOpDir,
            backedUpFiles,
            backedUpSqliteRows,
          })
        : undefined;

    const nonChapterCtx = await backupNonChapterTargetAsync({
      projectPath,
      projectId,
      target: parsed.target,
      chapterEpIds: chapterBackupCtx?.chapterEpIds ?? [],
      atlas,
      atlasRemovedIds: cascade.report.atlasCascadePlan?.removedIds,
      visualAssetAliases: signals.visualAssetAliases,
      trashOpDir,
      backedUpFiles,
      backedUpSqliteRows,
    });

    const isNonRestorable =
      parsed.target.kind === 'workbench_draft' || parsed.target.kind === 'deep_inquiry_run';
    const stampScope = allowAdult
      ? await collectSafeDeleteAdultScopeAsync(
          projectPath,
          projectId,
          doc,
          nonChapterCtx.studioLoaded?.state ?? (await readStudioStateRawAsync(projectPath)).state,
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

    if (parsed.target.kind === 'chapter' && chapterBackupCtx) {
      sqliteCleanedRows += await executeChapterDeleteMutationsAsync({
        projectPath,
        projectId,
        opId,
        chapterId: parsed.target.id,
        chapterPolicy: parsed.chapterPolicy,
        nextDoc,
        atlas,
        adultScope,
        trashOpDir,
        backedUpFiles,
        backupCtx: chapterBackupCtx,
        removedRefs: cascade.removedRefs,
        updatedRefs: cascade.updatedRefs,
      });
    }
    sqliteCleanedRows += await executeNonChapterDeleteMutationsAsync({
      projectPath,
      projectId,
      opId,
      target: parsed.target,
      atlas,
      ctx: nonChapterCtx,
      studioTrashAssetIds,
      studioDetachedUses,
      removedRefs: cascade.removedRefs,
      updatedRefs: cascade.updatedRefs,
    });

    if (cascade.report.atlasCascadePlan && cascade.report.atlasCascadePlan.deltas.length > 0) {
      await applyAtlasDeltasOnDiskAsync(
        projectPath,
        projectId,
        opId,
        cascade.report.atlasCascadePlan.deltas,
      );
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
      for (const chapterId of deletedChapterIds) {
        notifyUI({ type: 'chapter:changed', projectPath, chapterId });
      }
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
      void import('../../graphRag/applicationProduction')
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
