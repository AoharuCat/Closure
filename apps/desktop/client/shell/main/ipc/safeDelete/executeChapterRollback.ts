import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { WORKSPACE_DIRECTORY_NAME, type SafeDeleteProjectInput } from '@closure/shared-contracts';
import { applyProjectDeleteCascade } from '@closure/shared-contracts/server';
import { driftLedgerPath, removeChapterFromDriftLedger } from '@closure/desktop-agent';
import {
  assertSafePath,
  assertWithinProject,
  assertWritableSafePath,
} from '@closure/shell-core/core/pathGuard';
import { notifyUI } from '@closure/shell-core/core/toolNotify';
import { getDb } from '@closure/storage-engine/db';
import { reindexAssetCards } from '../../db/assetCardsIndexer';
import { reindexForeshadowRegistry } from '../../db/foreshadowIndexer';
import {
  ensureDirAsync,
  existsAsync,
  removeIfExistsAsync,
} from '@closure/storage-engine/fs/asyncAtomicFs';
import {
  deleteSwipesForChapter,
  getExistingChapterSwipesRelativePath,
} from '@closure/storage-engine/fs/chapterSwipesStore';
import { ensureOrisonGitIgnore } from '@closure/storage-engine/fs/localHistory';
import { registerSelfWrite } from '../../fs/projectWatcher';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { invalidateSdkNwmProject } from '@closure/storage-engine/graphRag/generationRepository';
import { getLogger } from '@closure/shell-core/logger';
import { invalidateParsedProjectDocumentCache, loadProject, saveProject } from '../../sync';
import { resolveAuthorSafeDeleteAllowAdult } from '../dualTrackShellHelpers';
import { createMilestoneCheckpoint } from '../milestoneCheckpointService';
import {
  collectChapterLintArtifactRelPaths,
  snapshotChapterDerivedSqliteRows,
  writeTrashManifestAtomic,
} from '../safeDeleteRestoreHelpers';
import { cleanChapterDerivedStateInProjectSqlite } from '../safeDeleteSqliteCleanup';
import {
  capturePostDeleteFileHashes,
  snapshotChapterAmendmentWorldRows,
} from '../safeDeleteTrashMetaHelpers';
import {
  collectSafeDeleteAdultScopeAsync,
  filterAdultSafeDeleteRefs,
  isAdultEpisodeRef,
} from './adultScopeGuard';
import { collectDeleteAnalysisSignalsAsync } from './analysisSignals';
import {
  backupFileIntoTrashAsync,
  removeBackedUpRelFilesAsync,
  rollbackAtlasStoryChangesOnDiskAsync,
} from './atlasAndFrontmatterOps';
import { rollbackChapterStorySyncMutationsInDoc } from './chapterStorySyncRollback';
import {
  mergePreservedAdultEntriesIntoDoc,
  partitionDocForAllAgesDeleteScan,
} from './docAdultPartition';
import { cleanChapterDerivedStateInSqlite } from './sqliteDerivedCleanup';
import {
  executeChapterRollbackInputSchema,
  hasSqliteTable,
  readAtlasWorkspaceFromDiskAsync,
  resolveProjectIdentity,
  sanitizeOpIdSegment,
  type AtlasSelectiveRollbackSummary,
  type ExecuteChapterRollbackInput,
  type ExecuteChapterRollbackResult,
  type TrashBackedUpFile,
  type TrashBackedUpSqliteTableRows,
  type TrashManifest,
} from './typesAndSchemas';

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
      ? await collectSafeDeleteAdultScopeAsync(projectPath, projectId, doc, null)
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
    if (Number(targetChapter.sort_order ?? 0) !== maxSortOrder) {
      return fail('chapter-rollback-requires-latest-chapter', targetChapterId);
    }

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

    const { workspace: atlas } = await readAtlasWorkspaceFromDiskAsync(projectPath, projectId);
    const partitioned = adultScope ? partitionDocForAllAgesDeleteScan(doc, adultScope) : undefined;
    const scanDoc = partitioned ? partitioned.scanDoc : doc;
    const signals = await collectDeleteAnalysisSignalsAsync(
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
    if (partitioned) {
      mergePreservedAdultEntriesIntoDoc(nextDoc, partitioned.hidden, {
        kind: 'chapter',
        id: targetChapterId,
      });
    }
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
    await ensureDirAsync(trashOpDir);
    const backedUpFiles: TrashBackedUpFile[] = [];
    const backedUpSqliteRows: TrashBackedUpSqliteTableRows[] = [];

    // ── Phase A: Backup all files & pre-snapshot SQLite rows ──
    await backupFileIntoTrashAsync(projectPath, trashOpDir, 'project.yaml', backedUpFiles);
    if (await existsAsync(path.join(projectPath, 'maps', 'atlas.json'))) {
      await backupFileIntoTrashAsync(projectPath, trashOpDir, 'maps/atlas.json', backedUpFiles);
    }
    const sectionRels: string[] =
      Array.isArray(targetChapter.sections) && targetChapter.sections.length > 0
        ? targetChapter.sections.map((s: any) =>
            String(s.content_file ?? s.contentFile ?? `chapters/${targetChapterId}.md`),
          )
        : [`chapters/${targetChapterId}.md`];
    if (!sectionRels.includes(`chapters/${targetChapterId}.md`)) {
      sectionRels.push(`chapters/${targetChapterId}.md`);
    }
    for (const rel of sectionRels) {
      await backupFileIntoTrashAsync(projectPath, trashOpDir, rel, backedUpFiles);
    }
    const lintRels = collectChapterLintArtifactRelPaths(projectPath, targetChapterId);
    for (const rel of lintRels) {
      await backupFileIntoTrashAsync(projectPath, trashOpDir, rel, backedUpFiles);
    }
    const driftRel = `${WORKSPACE_DIRECTORY_NAME}/lint/drift-ledger.json`;
    if (await existsAsync(driftLedgerPath(projectPath))) {
      await backupFileIntoTrashAsync(projectPath, trashOpDir, driftRel, backedUpFiles);
    }
    const swipesRel = getExistingChapterSwipesRelativePath(projectPath, targetChapterId);
    if (swipesRel) {
      await backupFileIntoTrashAsync(projectPath, trashOpDir, swipesRel, backedUpFiles);
    }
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
        await collectSafeDeleteAdultScopeAsync(projectPath, projectId, doc, null),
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
      await removeIfExistsAsync(absFile);
    }
    await removeBackedUpRelFilesAsync(projectPath, lintRels);
    try {
      if (await existsAsync(driftLedgerPath(projectPath))) {
        registerSelfWrite(driftLedgerPath(projectPath));
      }
      removeChapterFromDriftLedger(projectPath, targetChapterId);
      deleteSwipesForChapter(projectPath, targetChapterId);
    } catch {
      /* Best-effort drift-ledger & swipes cleanup */
    }

    let atlasRollbackSummary: AtlasSelectiveRollbackSummary | undefined;
    if (projectId && atlas) {
      atlasRollbackSummary = await rollbackAtlasStoryChangesOnDiskAsync({
        projectPath,
        projectId,
        opId,
        targetIds: new Set<string>([targetChapterId, ...linkedEpisodeSet]),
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
      void import('../../graphRag/applicationProduction')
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
