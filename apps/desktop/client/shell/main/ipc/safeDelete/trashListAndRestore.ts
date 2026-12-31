import path from 'node:path';
import {
  LEGACY_WORKSPACE_DIRECTORY_NAME,
  WORKSPACE_DIRECTORY_NAME,
} from '@closure/shared-contracts';
import {
  assertSafePath,
  assertWithinProject,
  assertWritableSafePath,
} from '@closure/shell-core/core/pathGuard';
import { notifyUI } from '@closure/shell-core/core/toolNotify';
import { getDb } from '@closure/storage-engine/db';
import { reindexAssetCards } from '../../db/assetCardsIndexer';
import { rebuildChapterChunks } from '../../db/chapterChunkIndexer';
import { reindexForeshadowRegistry } from '../../db/foreshadowIndexer';
import { getProject } from '@closure/storage-engine/db/projectRepository';
import {
  atomicWriteFileAsync,
  ensureDirAsync,
  existsAsync,
  readBufferOrNullAsync,
  readTextOrNullAsync,
  removeIfExistsAsync,
} from '@closure/storage-engine/fs/asyncAtomicFs';
import { registerSelfWrite } from '../../fs/projectWatcher';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { invalidateSdkNwmProject } from '@closure/storage-engine/graphRag/generationRepository';
import { restoreStudioMediaAsset, STUDIO_STATE_RELATIVE } from '@closure/media-research/imageStudio/store';
import { getLogger } from '@closure/shell-core/logger';
import { invalidateParsedProjectDocumentCache, loadProject } from '../../sync';
import { resolveAuthorSafeDeleteAllowAdult } from '../dualTrackShellHelpers';
import { createMilestoneCheckpoint } from '../milestoneCheckpointService';
import { restoreBackedUpSqliteRowsInTx } from '../safeDeleteRestoreHelpers';
import {
  computeTrashEntryRestoreRiskMeta,
  extractPreRestoreCheckpointMeta,
  readAllTrashManifestsSorted,
} from '../safeDeleteTrashMetaHelpers';
import {
  isTrashManifestAdultRestrictedAsync,
  isTrashManifestBoundToCurrentProject,
  loadLiveTrashAdultContextAsync,
} from './trashAdultGuard';
import {
  hasSqliteTable,
  listTrashEntriesInputSchema,
  readStudioStateRawAsync,
  restoreTrashEntryInputSchema,
  sanitizeOpIdSegment,
  type ListTrashEntriesInput,
  type RestoreTrashEntryInput,
  type RestoreTrashEntryResult,
  type TrashManifest,
} from './typesAndSchemas';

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
    const ctx = await loadLiveTrashAdultContextAsync(projectPath);
    const filtered: typeof visibleRecords = [];
    for (const rec of visibleRecords) {
      if (
        !(await isTrashManifestAdultRestrictedAsync(
          projectPath,
          rec.manifest,
          rec.manifestFile,
          ctx.doc,
          ctx.atlas,
          ctx.scope,
        ))
      ) {
        filtered.push(rec);
      }
    }
    visibleRecords = filtered;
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
  if (!(await existsAsync(manifestFile))) {
    const legacyFile = path.join(
      projectPath,
      LEGACY_WORKSPACE_DIRECTORY_NAME,
      'trash',
      opId,
      'manifest.json',
    );
    if (await existsAsync(legacyFile)) {
      manifestFile = legacyFile;
      trashOpDir = path.dirname(legacyFile);
    } else {
      return {
        ok: false,
        restored: false,
        opId,
        restoredFiles: [],
        restoredSqliteRows: 0,
        error: `trash-entry-not-found:${opId}`,
      };
    }
  }
  assertWithinProject(projectPath, manifestFile);
  return withProjectLock(projectPath, async () => {
    const rawManifest = await readTextOrNullAsync(manifestFile);
    if (rawManifest === null) {
      return {
        ok: false,
        restored: false,
        opId,
        restoredFiles: [],
        restoredSqliteRows: 0,
        error: `trash-entry-not-found:${opId}`,
      };
    }
    const manifest = JSON.parse(rawManifest) as TrashManifest;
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
    const ctx = !allowAdult ? await loadLiveTrashAdultContextAsync(projectPath) : undefined;
    if (
      ctx &&
      (await isTrashManifestAdultRestrictedAsync(
        projectPath,
        manifest,
        manifestFile,
        ctx.doc,
        ctx.atlas,
        ctx.scope,
      ))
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
    const rawRecords = readAllTrashManifestsSorted(projectPath).filter((rec) =>
      isTrashManifestBoundToCurrentProject(currentProjectId, rec.manifest.projectId),
    );
    const allSortedRecords: typeof rawRecords = [];
    for (const rec of rawRecords) {
      if (
        !ctx ||
        !(await isTrashManifestAdultRestrictedAsync(
          projectPath,
          rec.manifest,
          rec.manifestFile,
          ctx.doc,
          ctx.atlas,
          ctx.scope,
        ))
      ) {
        allSortedRecords.push(rec);
      }
    }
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
        if (await existsAsync(absTarget)) {
          registerSelfWrite(absTarget);
          await removeIfExistsAsync(absTarget);
        }
        continue;
      }
      const absBackup = path.join(trashOpDir, fileEntry.backupFile);
      assertWithinProject(projectPath, absBackup);
      const bytes = await readBufferOrNullAsync(absBackup);
      if (bytes === null) continue;
      await ensureDirAsync(path.dirname(absTarget));
      registerSelfWrite(absTarget);
      await atomicWriteFileAsync(absTarget, bytes);
      restoredFiles.push(fileEntry.relativePath);
    }

    if (
      Array.isArray(manifest.studioTrashAssetIds) &&
      manifest.studioTrashAssetIds.length > 0 &&
      !restoredFiles.includes(STUDIO_STATE_RELATIVE)
    ) {
      const studioLoaded = await readStudioStateRawAsync(projectPath);
      if (studioLoaded.state) {
        let changed = false;
        for (const assetId of manifest.studioTrashAssetIds) {
          if (
            restoreStudioMediaAsset(studioLoaded.state, assetId, manifest.studioDetachedUses)
              .restored
          ) {
            changed = true;
          }
        }
        if (changed) {
          studioLoaded.state.revision += 1;
          const studioAbs = path.join(projectPath, STUDIO_STATE_RELATIVE);
          registerSelfWrite(studioAbs);
          await atomicWriteFileAsync(studioAbs, JSON.stringify(studioLoaded.state));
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
    await atomicWriteFileAsync(manifestFile, JSON.stringify(manifest, null, 2));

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
        const { publishDerivedSourceFileBestEffort } = await import('../projectFileIpc');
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
    for (const chapterId of restoredChapterIds) {
      notifyUI({ type: 'chapter:changed', projectPath, chapterId });
    }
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
