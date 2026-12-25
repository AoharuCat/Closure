import { showOpenDialogForEvent } from '../platform/macosDialog';
import { existsSync, mkdirSync, copyFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { detectConservativeRatingScope } from '@closure/shared-contracts';
import {
  assetUpsertSchema,
  assetUpdateSchema,
  assetDeleteSchema,
} from '@closure/shared-contracts/server';
import {
  listAssets,
  upsertAsset,
  updateAsset,
  deleteAsset,
} from '@closure/storage-engine/db/assetRepository';
import {
  SHOWCASE_SANDBOX_PROJECT_ID,
  getEphemeralShowcaseProject,
  getProjectById,
} from '@closure/storage-engine/db/projectRepository';
import { reindexAsset, reindexAssetDelete } from '../db/closureIndexer';
import { isAuthoritativeAdultCapableProject } from '@closure/media-research/imageStudio/visualDualTrackGuard';
import {
  loadProjectVisualPathAuthorityMap,
  type VisualAssetPathAuthorityState,
} from '@closure/media-research/imageStudio/visualDiskScanAuthority';
import { defineGuardedIpcDomain } from '../security/guardedIpc';
import {
  assertNotDangerousExecutableFile,
  assertNotInternalProjectMetadataPath,
  assertWithinProject,
  assertWritableSafePath,
} from '@closure/shell-core/core/pathGuard';
import { expandLinuxCaseInsensitiveFilters } from '@closure/shell-core/ipc/linuxDialogFilters';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import {
  assertSenderBoundToProject,
  resolveProjectEffectiveRatingTrack,
  type SenderActiveProjectScope,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  assertNotShowcaseSandboxWrite,
  getShowcaseBundledAssetRecords,
} from './showcaseSandboxIpc';
import {
  hasAdultRestrictedTextContent,
  isRestrictedAdultRelativePath,
} from '@closure/shell-core/core/restrictedBlockSanitizer';
import { notifyUI } from '@closure/shell-core/core/toolNotify';
import { getLogger } from '@closure/shell-core/logger';

// Align with orisonFileProtocol.ts image allowlist (exclude svg to prevent 403 broken images & XSS).
export const ASSET_IMAGE_EXTS = ['png', 'jpg', 'jpeg', 'webp', 'gif'];
const ASSETS_IMAGES_DIR = 'assets/images';

/** Pick a non-colliding filename in `dir` for `name` (foo.png → foo-1.png …). */
function uniqueFileName(dir: string, name: string): string {
  if (!existsSync(path.join(dir, name))) return name;
  const ext = path.extname(name);
  const base = path.basename(name, ext);
  for (let i = 1; i < 1000; i++) {
    const candidate = `${base}-${i}${ext}`;
    if (!existsSync(path.join(dir, candidate))) return candidate;
  }
  return `${base}-${Date.now()}${ext}`;
}

function normalizeAssetRelKey(raw: string | undefined | null): string {
  return (raw ?? '').trim().replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
}

function resolveAssetIpcAllowAdult(
  projectId: string,
  activeScope: SenderActiveProjectScope | undefined,
  opts?: {
    readonly chapterId?: string;
    readonly episodeId?: string;
    readonly requestedRail?: string;
  },
): boolean {
  if (projectId === SHOWCASE_SANDBOX_PROJECT_ID || activeScope?.isShowcase) return false;
  try {
    const proj = getProjectById(projectId);
    const checkDir = (dir: string): boolean => {
      if (opts?.chapterId || opts?.episodeId) {
        return resolveProjectEffectiveRatingTrack(dir, {
          targetChapterId: opts.chapterId,
          targetEpisodeId: opts.episodeId,
        }).allowAdult;
      }
      if (opts?.requestedRail === 'adult_only') return isAuthoritativeAdultCapableProject(dir);
      return resolveProjectEffectiveRatingTrack(dir).allowAdult;
    };
    const targetAllowAdult = proj?.path ? checkDir(proj.path) : false;
    const senderAllowAdult = activeScope ? checkDir(activeScope.watchedDir) : true;
    return targetAllowAdult && senderAllowAdult;
  } catch {
    return false;
  }
}

function isAssetFieldsMarkedAdult(fields: {
  relativePath?: string;
  assetName?: string;
  assetGroup?: string;
  summary?: string;
}): boolean {
  if (fields.relativePath && isRestrictedAdultRelativePath(fields.relativePath)) return true;
  for (const text of [fields.assetName, fields.assetGroup, fields.summary]) {
    if (typeof text === 'string' && text.length > 0 && hasAdultRestrictedTextContent(text)) {
      return true;
    }
  }
  return (
    detectConservativeRatingScope({
      name: fields.assetName,
      tags: fields.assetGroup ? [fields.assetGroup] : undefined,
      text: fields.summary,
    }) === 'adult_only'
  );
}

function isAssetAdultRestrictedForAllAges(
  projectId: string,
  assetId: string,
  authority: {
    byRelPath: Map<string, VisualAssetPathAuthorityState>;
    byAssetId: Map<string, VisualAssetPathAuthorityState>;
  },
  incoming?: {
    relativePath?: string;
    assetName?: string;
    assetGroup?: string;
    summary?: string;
  },
): boolean {
  const authByAsset = authority.byAssetId.get(assetId);
  if (authByAsset?.rail === 'adult_only') return true;
  const incomingRelKey = normalizeAssetRelKey(incoming?.relativePath);
  if (incomingRelKey && authority.byRelPath.get(incomingRelKey)?.rail === 'adult_only') {
    return true;
  }
  if (incoming && isAssetFieldsMarkedAdult(incoming)) return true;
  const existing = listAssets(projectId).find((row) => row.assetId === assetId);
  if (existing) {
    const existingRelKey = normalizeAssetRelKey(existing.relativePath);
    if (existingRelKey && authority.byRelPath.get(existingRelKey)?.rail === 'adult_only') {
      return true;
    }
    if (isAssetFieldsMarkedAdult(existing)) return true;
  }
  return false;
}

export function registerAssetIpc() {
  const domain = defineGuardedIpcDomain({ domain: 'tasks-assets', idempotent: false });

  domain.handle(
    'asset:list',
    async (
      event,
      projectId: string,
      scopeOpts?: { chapterId?: string; episodeId?: string; requestedRail?: string },
    ) => {
      const activeScope = assertSenderBoundToProject(event, { projectId, channel: 'asset:list' });
      const rows = listAssets(projectId);
      if (
        rows.length === 0 &&
        projectId === SHOWCASE_SANDBOX_PROJECT_ID &&
        getEphemeralShowcaseProject()
      ) {
        return getShowcaseBundledAssetRecords();
      }
      const { byRelPath, byAssetId } = loadProjectVisualPathAuthorityMap(projectId);
      const allowAdult = resolveAssetIpcAllowAdult(projectId, activeScope, scopeOpts);
      if (allowAdult && byRelPath.size === 0 && byAssetId.size === 0) return rows;
      return rows.filter((row) => {
        const relKey = normalizeAssetRelKey(row.relativePath);
        const authByAsset = byAssetId.get(row.assetId);
        const authByRel = relKey ? byRelPath.get(relKey) : undefined;
        if (authByAsset && relKey && normalizeAssetRelKey(authByAsset.relativePath) !== relKey) {
          return false;
        }
        if (
          (authByAsset && authByAsset.deletedAt !== null) ||
          (authByRel && authByRel.deletedAt !== null)
        ) {
          return false;
        }
        if (
          !allowAdult &&
          ((authByAsset && authByAsset.rail === 'adult_only') ||
            (authByRel && authByRel.rail === 'adult_only') ||
            isAssetFieldsMarkedAdult(row))
        ) {
          return false;
        }
        return true;
      });
    },
  );

  domain.handle('asset:upsert', async (event, input: unknown) => {
    const parsed = assetUpsertSchema.parse(input);
    assertNotShowcaseSandboxWrite({ projectId: parsed.projectId, event });
    const activeScope = assertSenderBoundToProject(event, {
      projectId: parsed.projectId,
      channel: 'asset:upsert',
    });
    const authority = loadProjectVisualPathAuthorityMap(parsed.projectId);
    const relKey = normalizeAssetRelKey(parsed.relativePath);
    const authByAsset = authority.byAssetId.get(parsed.assetId);
    const authByRel = relKey ? authority.byRelPath.get(relKey) : undefined;
    // P0-5: Refuse resurrecting soft-deleted visual assets via legacy asset:upsert rescan.
    if (
      (authByAsset && authByAsset.deletedAt !== null) ||
      (authByRel && authByRel.deletedAt !== null)
    ) {
      return;
    }
    if (!resolveAssetIpcAllowAdult(parsed.projectId, activeScope)) {
      if (isAssetAdultRestrictedForAllAges(parsed.projectId, parsed.assetId, authority, parsed)) {
        return; // Zero existence oracle: refuse mutating/reindexing/writing adult_only assets under !allowAdult
      }
    }
    upsertAsset(parsed);
    // Reindex the derived closure_* retrieval index (ADR-3 / VS1 R3). Awaited
    // so the asset is queryable (FTS + vec) the moment the handler returns —
    // deterministic for tests/e2e. assetRepository stays a pure sync writer.
    // CR-07: the source-of-truth write (project_assets) already committed before
    // the reindex, so a reindex failure must NOT fail the IPC — log + continue
    // (the derived index may lag until the next save / reindexAll). Mirrors the
    // import-files handler's symmetry.
    try {
      await reindexAsset(parsed.projectId, parsed.assetId);
    } catch (err) {
      getLogger().warn(
        { err: err instanceof Error ? err.message : String(err), assetId: parsed.assetId },
        'asset upsert: closure reindex failed (source row committed; derived index may lag)',
      );
    }
  });

  domain.handle(
    'asset:update',
    async (event, projectId: string, assetId: string, fields: unknown) => {
      // Validate inputs (was previously trusted blindly, unlike asset:upsert).
      const parsed = assetUpdateSchema.parse({ projectId, assetId, fields });
      assertNotShowcaseSandboxWrite({ projectId: parsed.projectId, event });
      const activeScope = assertSenderBoundToProject(event, {
        projectId: parsed.projectId,
        channel: 'asset:update',
      });
      if (!resolveAssetIpcAllowAdult(parsed.projectId, activeScope)) {
        const authority = loadProjectVisualPathAuthorityMap(parsed.projectId);
        if (
          isAssetAdultRestrictedForAllAges(
            parsed.projectId,
            parsed.assetId,
            authority,
            parsed.fields,
          )
        ) {
          return; // Zero existence oracle: indistinguishable from updating a non-existent assetId
        }
      }
      updateAsset(parsed.projectId, parsed.assetId, parsed.fields);
      try {
        await reindexAsset(parsed.projectId, parsed.assetId);
      } catch (err) {
        getLogger().warn(
          { err: err instanceof Error ? err.message : String(err), assetId: parsed.assetId },
          'asset update: closure reindex failed (source row committed; derived index may lag)',
        );
      }
    },
  );

  domain.handle('asset:delete', async (event, projectId: string, assetId: string) => {
    const parsed = assetDeleteSchema.parse({ projectId, assetId });
    assertNotShowcaseSandboxWrite({ projectId: parsed.projectId, event });
    const activeScope = assertSenderBoundToProject(event, {
      projectId: parsed.projectId,
      channel: 'asset:delete',
    });
    if (!resolveAssetIpcAllowAdult(parsed.projectId, activeScope)) {
      const authority = loadProjectVisualPathAuthorityMap(parsed.projectId);
      if (isAssetAdultRestrictedForAllAges(parsed.projectId, parsed.assetId, authority)) {
        return; // Zero existence oracle: indistinguishable from deleting a non-existent assetId
      }
    }
    deleteAsset(parsed.projectId, parsed.assetId);
    try {
      await reindexAssetDelete(parsed.projectId, parsed.assetId);
    } catch (err) {
      getLogger().warn(
        { err: err instanceof Error ? err.message : String(err), assetId: parsed.assetId },
        'asset delete: closure reindex failed (source row deleted; derived index may lag)',
      );
    }
  });

  // Import external image files into the project's assets/images directory via a
  // native file picker, then register each as an asset. Returns the relative
  // paths actually imported.
  domain.handle<[string, string]>('asset:import-files', {
    extractSandboxTarget: (projectDir, projectId) => ({ projectDir, projectId }),
    handler: async (event, projectDir: string, projectId: string) => {
      assertNotShowcaseSandboxWrite({ projectId, projectDir, event });
      assertSenderBoundToProject(event, {
        projectId: projectId || undefined,
        projectDir,
        channel: 'asset:import-files',
      });
      assertWritableSafePath(projectDir);
      const result = await showOpenDialogForEvent(event, {
        properties: ['openFile', 'multiSelections'],
        filters: expandLinuxCaseInsensitiveFilters([
          { name: 'Images', extensions: ASSET_IMAGE_EXTS },
        ]),
      });
      if (result.canceled || result.filePaths.length === 0) return [];

      const importedEntries: Array<{ assetId?: string; relativePath: string }> =
        await withProjectLock(projectDir, () => {
          assertNotShowcaseSandboxWrite({ projectId, projectDir, event });
          assertWritableSafePath(projectDir);
          const destDir = path.join(projectDir, ASSETS_IMAGES_DIR);
          assertWithinProject(projectDir, destDir);
          assertWritableSafePath(destDir);
          assertNotInternalProjectMetadataPath(destDir, projectDir);
          if (!existsSync(destDir)) mkdirSync(destDir, { recursive: true });

          const committed: Array<{ assetId?: string; relativePath: string }> = [];
          for (const src of result.filePaths) {
            const ext = path.extname(src).slice(1).toLowerCase();
            if (!ASSET_IMAGE_EXTS.includes(ext)) continue;
            try {
              assertNotDangerousExecutableFile(src);
              const fileName = uniqueFileName(destDir, path.basename(src));
              const dest = path.join(destDir, fileName);
              assertWithinProject(projectDir, dest);
              assertWritableSafePath(dest);
              assertNotInternalProjectMetadataPath(dest, projectDir);
              assertNotDangerousExecutableFile(dest);
              copyFileSync(src, dest);
              const relativePath = `${ASSETS_IMAGES_DIR}/${fileName}`;
              let assetId: string | undefined;
              if (projectId) {
                assetId = randomUUID();
                upsertAsset({
                  assetId,
                  projectId,
                  assetType: 'image',
                  assetName: path.basename(fileName, path.extname(fileName)),
                  assetGroup: '',
                  relativePath,
                });
              }
              committed.push({ assetId, relativePath });
            } catch (err) {
              getLogger().warn(
                { err: err instanceof Error ? err.message : String(err), src },
                'asset import failed',
              );
            }
          }
          return committed;
        });

      const imported: string[] = [];
      for (const entry of importedEntries) {
        if (projectId && entry.assetId) {
          // Keep the derived index complete; images have no summary so body is
          // name-only (cheap to index). Wrap per-asset so one index failure
          // never aborts the whole import.
          try {
            await reindexAsset(projectId, entry.assetId);
          } catch (err) {
            getLogger().warn(
              { err: err instanceof Error ? err.message : String(err), assetId: entry.assetId },
              'asset import: closure reindex failed',
            );
          }
        }
        imported.push(entry.relativePath);
      }

      if (imported.length > 0) {
        notifyUI({ type: 'image:created', projectPath: projectDir, paths: imported });
      }
      return imported;
    },
  });
}
