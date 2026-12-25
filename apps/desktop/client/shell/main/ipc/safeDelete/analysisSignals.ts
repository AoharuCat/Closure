import path from 'node:path';
import {
  type DeleteImpactReport,
  type DeleteTarget,
  type SafeDeleteProjectInput,
} from '@closure/shared-contracts';
import { analyzeProjectDeleteImpact } from '@closure/shared-contracts/server';
import { assertSafePath, assertWithinProject } from '@closure/shell-core/core/pathGuard';
import {
  isRestrictedAdultRelativePath,
  isRestrictedJsonRecord,
} from '@closure/shell-core/core/restrictedBlockSanitizer';
import { getDb } from '@closure/storage-engine/db';
import {
  findVisualAssetByRelativePath,
  getVisualAsset,
  listBacklinksForAsset,
  listUsesForSubject,
} from '@closure/storage-engine/db/visualRegistryRepository';
import { statOrNullAsync } from '@closure/storage-engine/fs/asyncAtomicFs';
import { summarizeWorkbenchDraftsForRadar } from '../../runtime/piDurable/workbenchDrafts';
import { loadProject } from '../../sync';
import { resolveAuthorSafeDeleteAllowAdult } from '../dualTrackShellHelpers';
import {
  collectSafeDeleteAdultScopeAsync,
  isAdultEpisodeRef,
  isDeleteTargetAdultRestricted,
  isReadingSessionAdult,
  SAFE_DELETE_ADULT_PRUNE,
  type SafeDeleteAdultScope,
} from './adultScopeGuard';
import { sanitizeDocForAllAgesDeleteScan } from './docAdultPartition';
import {
  hasDeepInquirySqliteAsync,
  hasSqliteTable,
  previewDeleteImpactInputSchema,
  readAtlasWorkspaceFromDiskAsync,
  readStudioStateRawAsync,
  resolveProjectIdentity,
  sha256Hex,
  type PreviewDeleteImpactInput,
} from './typesAndSchemas';

export async function collectDeleteAnalysisSignalsAsync(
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
        const st = await statOrNullAsync(abs);
        if (st && st.size > 0) {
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
    if (await hasDeepInquirySqliteAsync(projectPath)) {
      const [inqMod, { listDeepReadingSessions }, { withExistingDeepInquiryStoreReadonly }] =
        await Promise.all([
          import('../../runtime/deepInquiry/inquiryGraphV20'),
          import('../../runtime/deepInquiry/readingEngine'),
          import('@closure/creative-domains/runtime/deepInquiry/sqliteStore'),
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
      for (const session of sessions) {
        deepInquiryRuns.push({
          id: session.sessionId,
          topic: session.title,
          status: session.status,
        });
      }
    }
  } catch {
    /* ignore unreadable inquiry store */
  }

  const visualAssetUsageCount: Record<string, number> = {};
  const visualAssetAliases: string[] = [];
  const { state: studioState } = await readStudioStateRawAsync(projectPath);
  if (studioState) {
    for (const media of studioState.media) {
      if ((media as { deletedAt?: string }).deletedAt) continue;
      if (
        adultScope &&
        (adultScope.isVisualAssetAdult(media.assetId) ||
          adultScope.isVisualAssetAdult(media.relativePath))
      ) {
        continue;
      }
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
        if (!visualAssetAliases.includes(media.relativePath)) {
          visualAssetAliases.push(media.relativePath);
        }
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
          if (!visualAssetAliases.includes(regAsset.assetId)) {
            visualAssetAliases.push(regAsset.assetId);
          }
          if (!visualAssetAliases.includes(regAsset.relativePath)) {
            visualAssetAliases.push(regAsset.relativePath);
          }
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
        const st = await statOrNullAsync(maybeAbs);
        if (st && st.isFile()) {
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

/**
 * SafeDelete 7th Bucket (`visual_assets`):
 * Enriches a DeleteImpactReport with bidirectional SQLite `closure_visual_asset_uses` Backlinks.
 */
export function enrichDeleteReportWithVisualBacklinks(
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

export async function previewDeleteImpact(
  rawInput: PreviewDeleteImpactInput,
): Promise<DeleteImpactReport> {
  const parsed = previewDeleteImpactInputSchema.parse(rawInput);
  const projectPath = path.resolve(parsed.projectPath);
  const allowAdult = resolveAuthorSafeDeleteAllowAdult(projectPath, rawInput.allowAdult);
  assertSafePath(projectPath);

  const doc = (loadProject(projectPath) as Record<string, any> | null) ?? {};
  const { projectId } = resolveProjectIdentity(projectPath, doc);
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
    return analyzeProjectDeleteImpact({}, null, parsed.target, { basisRevision });
  }
  const scanDoc = adultScope ? sanitizeDocForAllAgesDeleteScan(doc, adultScope) : doc;
  const signals = await collectDeleteAnalysisSignalsAsync(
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
