import path from 'node:path';
import type { DeleteTarget } from '@closure/shared-contracts';
import type { AtlasWorkspace } from '@closure/shared-contracts/atlas';
import type { StudioMediaUse } from '@closure/shared-contracts/contracts/image-studio';
import {
  getAtlasSyncConflictInboxPath,
  readAtlasSyncConflictInbox,
  resolveAtlasSyncConflict,
} from '@closure/creative-domains/atlas/syncConflictInbox';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { getDb } from '@closure/storage-engine/db';
import {
  findVisualAssetByRelativePath,
  getVisualAsset,
  softDeleteVisualAsset,
  unbindVisualAssetUsesByAsset,
  unbindVisualAssetUsesBySubject,
} from '@closure/storage-engine/db/visualRegistryRepository';
import {
  atomicWriteFileAsync,
  removeIfExistsAsync,
  statOrNullAsync,
} from '@closure/storage-engine/fs/asyncAtomicFs';
import { registerSelfWrite } from '../../fs/projectWatcher';
import { STUDIO_STATE_RELATIVE, trashStudioMediaAsset } from '@closure/media-research/imageStudio/store';
import { deleteWorkbenchDraft } from '../../runtime/piDurable/workbenchDrafts';
import {
  snapshotSettingCardDerivedSqliteRows,
  snapshotVisualAssetUsesRows,
} from '../safeDeleteRestoreHelpers';
import { cleanSettingCardDerivedStateInSqlite } from '../safeDeleteSqliteCleanup';
import {
  backupFileIntoTrashAsync,
  rollbackAtlasStoryChangesOnDiskAsync,
} from './atlasAndFrontmatterOps';
import {
  hasSqliteTable,
  readStudioStateRawAsync,
  type TrashBackedUpFile,
  type TrashBackedUpSqliteTableRows,
} from './typesAndSchemas';

export interface NonChapterBackupContext {
  matchingLocationConflicts: ReturnType<typeof readAtlasSyncConflictInbox>['items'];
  arcRowsToDelete: Array<Record<string, unknown>>;
  materialRowsToDelete: Array<Record<string, unknown>>;
  subjectIdsToUnbind: Set<string>;
  visualAssetTargetId: string;
  visualAssetRowsToDelete: Array<Record<string, unknown>>;
  visualAssetUnbindIds: string[];
  studioLoaded: Awaited<ReturnType<typeof readStudioStateRawAsync>> | undefined;
  mapAssetRelPaths: Set<string>;
}

export async function backupNonChapterTargetAsync(input: {
  projectPath: string;
  projectId: string;
  target: DeleteTarget;
  chapterEpIds: string[];
  atlas: AtlasWorkspace | null;
  atlasRemovedIds?: ReadonlyArray<{ collection: string; id: string }>;
  visualAssetAliases?: readonly string[];
  trashOpDir: string;
  backedUpFiles: TrashBackedUpFile[];
  backedUpSqliteRows: TrashBackedUpSqliteTableRows[];
}): Promise<NonChapterBackupContext> {
  const { projectPath, projectId, target, trashOpDir, backedUpFiles, backedUpSqliteRows } = input;
  let matchingLocationConflicts: ReturnType<typeof readAtlasSyncConflictInbox>['items'] = [];
  if (target.kind === 'setting_card' && projectId) {
    snapshotSettingCardDerivedSqliteRows(getDb(), projectId, target.id, backedUpSqliteRows);
    try {
      matchingLocationConflicts = readAtlasSyncConflictInbox(projectPath, {
        status: 'open',
      }).items.filter((item) => item.source.locationId === target.id);
      if (matchingLocationConflicts.length > 0) {
        const inboxRel = path
          .relative(projectPath, getAtlasSyncConflictInboxPath(projectPath))
          .split(path.sep)
          .join('/');
        await backupFileIntoTrashAsync(projectPath, trashOpDir, inboxRel, backedUpFiles);
      }
    } catch {
      // Best-effort inbox pre-backup.
    }
  }

  let arcRowsToDelete: Array<Record<string, unknown>> = [];
  if (target.kind === 'arc' && projectId && hasSqliteTable(getDb(), 'closure_arc_summary')) {
    arcRowsToDelete = getDb()
      .prepare('SELECT * FROM closure_arc_summary WHERE project_id = ? AND arc_ref = ?')
      .all(projectId, target.id) as Array<Record<string, unknown>>;
    if (arcRowsToDelete.length > 0) {
      backedUpSqliteRows.push({ table: 'closure_arc_summary', rows: arcRowsToDelete });
    }
  }

  let materialRowsToDelete: Array<Record<string, unknown>> = [];
  if (target.kind === 'material' && projectId) {
    const db = getDb();
    if (hasSqliteTable(db, 'closure_material')) {
      materialRowsToDelete = db
        .prepare('SELECT * FROM closure_material WHERE project_id = ? AND material_id = ?')
        .all(projectId, target.id) as Array<Record<string, unknown>>;
      if (materialRowsToDelete.length > 0) {
        backedUpSqliteRows.push({ table: 'closure_material', rows: materialRowsToDelete });
        if (hasSqliteTable(db, 'closure_craft_distill')) {
          const distillRows = db
            .prepare('SELECT * FROM closure_craft_distill WHERE material_id = ?')
            .all(target.id) as Array<Record<string, unknown>>;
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
    ['setting_card', 'scene', 'chapter', 'episode', 'volume', 'atlas_entity'].includes(target.kind)
  ) {
    subjectIdsToUnbind.add(target.id);
    for (const epRef of input.chapterEpIds) {
      if (typeof epRef === 'string' && epRef) subjectIdsToUnbind.add(epRef);
    }
    snapshotVisualAssetUsesRows(
      getDb(),
      projectId,
      { bySubjectIds: [...subjectIdsToUnbind] },
      backedUpSqliteRows,
    );
  }

  let visualAssetTargetId = target.id;
  let visualAssetRowsToDelete: Array<Record<string, unknown>> = [];
  let visualAssetUnbindIds: string[] = [];
  let studioLoaded: Awaited<ReturnType<typeof readStudioStateRawAsync>> | undefined;
  const mapAssetRelPaths = new Set<string>();
  if (target.kind === 'visual_asset') {
    if (projectId) {
      const db = getDb();
      const regAsset =
        getVisualAsset(projectId, target.id) ?? findVisualAssetByRelativePath(projectId, target.id);
      visualAssetTargetId = regAsset?.assetId ?? target.id;
      visualAssetUnbindIds = [
        ...new Set(
          [visualAssetTargetId, target.id, ...(input.visualAssetAliases ?? [])].filter(Boolean),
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
    studioLoaded = await readStudioStateRawAsync(projectPath);
    if (studioLoaded.state) {
      await backupFileIntoTrashAsync(projectPath, trashOpDir, STUDIO_STATE_RELATIVE, backedUpFiles);
      const matchAsset = studioLoaded.state.media.find(
        (m) => m.assetId === target.id || m.relativePath === target.id,
      );
      if (matchAsset) {
        await backupFileIntoTrashAsync(
          projectPath,
          trashOpDir,
          matchAsset.relativePath,
          backedUpFiles,
        );
      }
    }
    const registerMapAssetRel = async (rawRel: string | undefined) => {
      if (!rawRel) return;
      const norm = rawRel.trim().replace(/\\/g, '/').replace(/^\/+/, '');
      if (norm.startsWith('maps/assets/')) {
        mapAssetRelPaths.add(norm);
      } else if (norm.startsWith('assets/')) {
        const prefixed = `maps/${norm}`;
        try {
          const absPrefixed = path.join(projectPath, prefixed);
          assertWithinProject(projectPath, absPrefixed);
          const st = await statOrNullAsync(absPrefixed);
          if (st && st.isFile()) mapAssetRelPaths.add(prefixed);
        } catch {
          // ignore non-path asset ids
        }
      }
    };
    if (input.atlas && input.atlasRemovedIds) {
      for (const removed of input.atlasRemovedIds) {
        if (removed.collection !== 'assets') continue;
        const rel = input.atlas.assets[removed.id]?.relativePath
          ?.replace(/\\/g, '/')
          .replace(/^\/+/, '');
        if (rel) await registerMapAssetRel(rel.startsWith('maps/') ? rel : `maps/${rel}`);
      }
    }
    await registerMapAssetRel(target.id);
    for (const relPath of mapAssetRelPaths) {
      try {
        const absFile = path.join(projectPath, relPath);
        assertWithinProject(projectPath, absFile);
        const st = await statOrNullAsync(absFile);
        if (st && st.isFile()) {
          await backupFileIntoTrashAsync(projectPath, trashOpDir, relPath, backedUpFiles);
        }
      } catch {
        // ignore unsafe path
      }
    }
  }

  return {
    matchingLocationConflicts,
    arcRowsToDelete,
    materialRowsToDelete,
    subjectIdsToUnbind,
    visualAssetTargetId,
    visualAssetRowsToDelete,
    visualAssetUnbindIds,
    studioLoaded,
    mapAssetRelPaths,
  };
}

export async function executeNonChapterDeleteMutationsAsync(input: {
  projectPath: string;
  projectId: string;
  opId: string;
  target: DeleteTarget;
  atlas: AtlasWorkspace | null;
  ctx: NonChapterBackupContext;
  studioTrashAssetIds: string[];
  studioDetachedUses: StudioMediaUse[];
  removedRefs: string[];
  updatedRefs: string[];
}): Promise<number> {
  const { projectPath, projectId, opId, target, ctx, removedRefs, updatedRefs } = input;
  let sqliteCleanedRows = 0;

  if (target.kind === 'episode' && projectId && input.atlas) {
    await rollbackAtlasStoryChangesOnDiskAsync({
      projectPath,
      projectId,
      opId,
      targetIds: new Set<string>([target.id]),
      removedRefs,
      updatedRefs,
    });
  } else if (target.kind === 'setting_card' && projectId) {
    sqliteCleanedRows += cleanSettingCardDerivedStateInSqlite(getDb(), projectId, target.id, []);
    for (const item of ctx.matchingLocationConflicts) {
      try {
        await resolveAtlasSyncConflict(projectPath, {
          conflictId: item.id,
          resolution: 'dismissed',
          note: `location-card-deleted:${target.id}`,
        });
        updatedRefs.push(`atlas_sync_conflicts.${item.id}`);
      } catch {
        // Best-effort inbox cleanup.
      }
    }
  } else if (target.kind === 'arc' && projectId && ctx.arcRowsToDelete.length > 0) {
    sqliteCleanedRows += getDb()
      .prepare('DELETE FROM closure_arc_summary WHERE project_id = ? AND arc_ref = ?')
      .run(projectId, target.id).changes;
  } else if (target.kind === 'material' && projectId && ctx.materialRowsToDelete.length > 0) {
    const db = getDb();
    db.transaction(() => {
      if (hasSqliteTable(db, 'closure_craft_distill')) {
        sqliteCleanedRows += db
          .prepare('DELETE FROM closure_craft_distill WHERE material_id = ?')
          .run(target.id).changes;
      }
      sqliteCleanedRows += db
        .prepare('DELETE FROM closure_material WHERE project_id = ? AND material_id = ?')
        .run(projectId, target.id).changes;
    })();
  } else if (target.kind === 'workbench_draft') {
    const draftRes = await deleteWorkbenchDraft(projectPath, target.id);
    if (draftRes.deleted) sqliteCleanedRows += draftRes.removedVersions;
  } else if (target.kind === 'deep_inquiry_run') {
    const { deleteDeepInquiryRun, deleteDeepReadingSession } = await import('../deepInquiryIpc');
    const runDel = await deleteDeepInquiryRun(projectPath, target.id);
    sqliteCleanedRows += runDel.deleted
      ? runDel.removedDbRows
      : (await deleteDeepReadingSession(projectPath, target.id)).removedDbRows;
  }

  if (projectId && ctx.subjectIdsToUnbind.size > 0) {
    for (const sid of ctx.subjectIdsToUnbind) {
      const removed = unbindVisualAssetUsesBySubject(projectId, sid);
      sqliteCleanedRows += removed.length;
      for (const r of removed) {
        removedRefs.push(
          `closure_visual_asset_uses.${String(r.target_kind)}.${String(r.subject_id)}.${String(r.slot)}`,
        );
      }
    }
  }

  if (target.kind === 'visual_asset') {
    if (projectId) {
      if (
        ctx.visualAssetRowsToDelete.length > 0 &&
        softDeleteVisualAsset(projectId, ctx.visualAssetTargetId)
      ) {
        sqliteCleanedRows += 1;
        removedRefs.push(`closure_visual_assets.${ctx.visualAssetTargetId}`);
      }
      const seenUnboundUseIds = new Set<string>();
      for (const candidateAssetId of ctx.visualAssetUnbindIds) {
        for (const r of unbindVisualAssetUsesByAsset(projectId, candidateAssetId)) {
          const uid = typeof r.use_id === 'string' ? r.use_id : JSON.stringify(r);
          if (seenUnboundUseIds.has(uid)) continue;
          seenUnboundUseIds.add(uid);
          sqliteCleanedRows += 1;
          removedRefs.push(
            `closure_visual_asset_uses.${String(r.target_kind)}.${String(r.subject_id)}.${String(r.slot)}`,
          );
        }
      }
    }
    if (ctx.studioLoaded?.state) {
      const matchAsset = ctx.studioLoaded.state.media.find(
        (m) => m.assetId === target.id || m.relativePath === target.id,
      );
      if (matchAsset) {
        const trashed = trashStudioMediaAsset(ctx.studioLoaded.state, matchAsset.assetId, {
          trashOpId: opId,
          detachUses: true,
        });
        if (trashed.trashed) {
          input.studioTrashAssetIds.push(matchAsset.assetId);
          input.studioDetachedUses.push(...trashed.detachedUses);
          ctx.studioLoaded.state.revision += 1;
          const studioAbs = path.join(projectPath, STUDIO_STATE_RELATIVE);
          registerSelfWrite(studioAbs);
          await atomicWriteFileAsync(studioAbs, JSON.stringify(ctx.studioLoaded.state));
        }
      }
    }
    for (const relPath of ctx.mapAssetRelPaths) {
      try {
        const absFile = path.join(projectPath, relPath);
        assertWithinProject(projectPath, absFile);
        const st = await statOrNullAsync(absFile);
        if (st && st.isFile()) {
          registerSelfWrite(absFile);
          await removeIfExistsAsync(absFile);
          if (!removedRefs.includes(relPath)) removedRefs.push(relPath);
        }
      } catch {
        // ignore unsafe path
      }
    }
  }

  return sqliteCleanedRows;
}
