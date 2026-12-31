import path from 'node:path';
import yaml from 'yaml';
import type { AtlasWorkspace } from '@closure/shared-contracts/atlas';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import {
  hasRestrictedFrontmatterDocument,
  isRestrictedAdultRelativePath,
  isRestrictedJsonRecord,
} from '@closure/shell-core/core/restrictedBlockSanitizer';
import { readTextOrNullAsync } from '@closure/storage-engine/fs/asyncAtomicFs';
import { isCanonShardFilePath } from '@closure/storage-engine/sync/projectCanonShards';
import { STUDIO_STATE_RELATIVE, type StudioState } from '@closure/media-research/imageStudio/store';
import { loadProject } from '../../sync';
import {
  collectSafeDeleteAdultScopeAsync,
  isAdultEpisodeRef,
  isDeleteTargetAdultRestricted,
  normRelPathLower,
  SAFE_DELETE_ADULT_PRUNE,
  type SafeDeleteAdultScope,
} from './adultScopeGuard';
import {
  isPlainRecord,
  readAtlasWorkspaceFromDiskAsync,
  readStudioStateRawAsync,
  resolveProjectIdentity,
  type TrashManifest,
} from './typesAndSchemas';

export function isTrashManifestBoundToCurrentProject(
  currentProjectId: string | undefined,
  manifestProjectId: unknown,
): boolean {
  const expected = typeof currentProjectId === 'string' ? currentProjectId.trim() : '';
  const actual = typeof manifestProjectId === 'string' ? manifestProjectId.trim() : '';
  return expected ? actual === expected : actual.length === 0;
}

export async function isTrashManifestAdultRestrictedAsync(
  projectPath: string,
  manifest: TrashManifest,
  manifestFile: string | undefined,
  liveDoc: Record<string, any>,
  liveAtlas: AtlasWorkspace | null,
  liveScope: SafeDeleteAdultScope,
): Promise<boolean> {
  if (
    manifest.ratingScope === 'adult_only' ||
    isRestrictedJsonRecord(manifest as unknown as Record<string, unknown>, SAFE_DELETE_ADULT_PRUNE)
  ) {
    return true;
  }
  if (isDeleteTargetAdultRestricted(manifest.target, liveDoc, liveAtlas, liveScope)) return true;
  if (manifest.studioTrashAssetIds?.some((id) => liveScope.isVisualAssetAdult(id))) return true;
  if (
    manifest.studioDetachedUses?.some(
      (u) =>
        liveScope.isVisualAssetAdult(u.assetId) ||
        liveScope.adultSubjectIds.has(u.target.subjectId),
    )
  ) {
    return true;
  }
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
    ) {
      return true;
    }
  }
  for (const grp of manifest.backedUpSqliteRows ?? []) {
    for (const row of grp.rows ?? []) {
      if (!isPlainRecord(row)) continue;
      if (isRestrictedJsonRecord(row, SAFE_DELETE_ADULT_PRUNE) || row.rail === 'adult_only') {
        return true;
      }
      for (const k of ['relative_path', 'source_path', 'content_file', 'file_path'] as const) {
        if (checkPath(row[k])) return true;
      }
      for (const k of ['chapter_id', 'episode_id'] as const) {
        if (typeof row[k] === 'string' && isAdultEpisodeRef(row[k] as string, liveScope)) {
          return true;
        }
      }
      for (const k of ['subject_id', 'entry_id', 'asset_id', 'material_id'] as const) {
        const v = typeof row[k] === 'string' ? (row[k] as string) : '';
        if (
          v &&
          (liveScope.adultSubjectIds.has(v) ||
            liveScope.isVisualAssetAdult(v) ||
            liveScope.adultMaterialIds.has(v))
        ) {
          return true;
        }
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
      const normRel = normRelPathLower(fe.relativePath);
      if (normRel.endsWith('.md')) {
        const mdText = await readTextOrNullAsync(absBackup);
        if (mdText !== null && hasRestrictedFrontmatterDocument(mdText, SAFE_DELETE_ADULT_PRUNE)) {
          return true;
        }
      } else if (normRel === 'project.yaml' || isCanonShardFilePath(normRel)) {
        const snapRaw = await readTextOrNullAsync(absBackup);
        if (snapRaw !== null) {
          const snapDoc = yaml.parse(snapRaw.replace(/^\uFEFF/, '')) as Record<string, any> | null;
          if (
            snapDoc &&
            isDeleteTargetAdultRestricted(
              manifest.target,
              snapDoc,
              liveAtlas,
              await collectSafeDeleteAdultScopeAsync(
                projectPath,
                manifest.projectId,
                snapDoc,
                null,
              ),
            )
          ) {
            return true;
          }
        }
      } else if (normRel === STUDIO_STATE_RELATIVE.toLowerCase()) {
        const studioRaw = await readTextOrNullAsync(absBackup);
        if (studioRaw !== null) {
          const snapStudio = JSON.parse(studioRaw) as StudioState;
          if (snapStudio && Array.isArray(snapStudio.media)) {
            const snapScope = await collectSafeDeleteAdultScopeAsync(
              projectPath,
              manifest.projectId,
              liveDoc,
              snapStudio,
            );
            if (
              (manifest.target.kind === 'visual_asset' &&
                snapScope.isVisualAssetAdult(manifest.target.id)) ||
              manifest.studioTrashAssetIds?.some((id) => snapScope.isVisualAssetAdult(id))
            ) {
              return true;
            }
          }
        }
      }
    } catch {
      /* ignore unreadable backup */
    }
  }
  return false;
}

export async function loadLiveTrashAdultContextAsync(projectPath: string) {
  const doc = (loadProject(projectPath) as Record<string, any> | null) ?? {};
  const { projectId } = resolveProjectIdentity(projectPath, doc);
  const { workspace: atlas } = await readAtlasWorkspaceFromDiskAsync(projectPath, projectId);
  return {
    doc,
    atlas,
    scope: await collectSafeDeleteAdultScopeAsync(
      projectPath,
      projectId,
      doc,
      (await readStudioStateRawAsync(projectPath)).state,
    ),
  };
}
