import path from 'node:path';
import yaml from 'yaml';
import {
  isAdultOnlyAssetCard,
  shouldExcludeChapterFromTrack,
  type DeleteTarget,
} from '@closure/shared-contracts';
import type { AtlasWorkspace } from '@closure/shared-contracts/atlas';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import {
  hasRestrictedFrontmatterDocument,
  isRestrictedAdultRelativePath,
  isRestrictedJsonRecord,
} from '@closure/shell-core/core/restrictedBlockSanitizer';
import { buildProjectChapterTrackMap } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { getDb } from '@closure/storage-engine/db';
import { readCardSchemaOptionalSync } from '@closure/storage-engine/db/cardSchemaReader';
import {
  findVisualAssetByRelativePath,
  getVisualAsset,
} from '@closure/storage-engine/db/visualRegistryRepository';
import { collectAdultProjectEpisodeIds } from '../../db/worldStateRepository';
import { readTextOrNullAsync } from '@closure/storage-engine/fs/asyncAtomicFs';
import type { StudioState } from '@closure/media-research/imageStudio/store';
import { hasDeepInquirySqliteAsync, hasSqliteTable } from './typesAndSchemas';

export const SAFE_DELETE_ADULT_PRUNE = { stripAuthorOnly: false, stripAdultOnly: true } as const;

export interface SafeDeleteAdultScope {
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

export const normRelPathLower = (raw: string): string =>
  raw.trim().replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();

export const extractChapterTrackMeta = (rec: Record<string, unknown>) => ({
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

export function isAdultEpisodeRef(ref: string, scope: SafeDeleteAdultScope): boolean {
  const clean = ref.trim();
  if (!clean) return false;
  if (
    scope.adultEpisodeIds.has(clean) ||
    scope.adultChapterIds.has(clean) ||
    isRestrictedAdultRelativePath(clean)
  ) {
    return true;
  }
  const stem = clean
    .replace(/\\/g, '/')
    .replace(/^chapters\//i, '')
    .replace(/\.md$/i, '');
  return Boolean(stem && (scope.adultEpisodeIds.has(stem) || scope.adultChapterIds.has(stem)));
}

export async function collectSafeDeleteAdultScopeAsync(
  projectPath: string,
  projectId: string,
  doc: Record<string, any>,
  studioState: StudioState | null,
): Promise<SafeDeleteAdultScope> {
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
    ) {
      adultEpisodeIds.add(ep.id);
    }
  }
  const chapters: Array<Record<string, any>> = Array.isArray(doc.novel?.chapters)
    ? doc.novel.chapters
    : [];
  const claimedEps = new Set<string>();
  for (const ch of chapters) {
    if (Array.isArray(ch?.episodeRefs)) {
      for (const r of ch.episodeRefs) if (typeof r === 'string' && r.trim()) claimedEps.add(r);
    }
  }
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
    let hasAdultFile = false;
    for (const rel of relFiles) {
      if (isRestrictedAdultRelativePath(rel)) {
        hasAdultFile = true;
        break;
      }
      try {
        const abs = path.join(projectPath, rel);
        assertWithinProject(projectPath, abs);
        const text = await readTextOrNullAsync(abs);
        if (text !== null && hasRestrictedFrontmatterDocument(text, SAFE_DELETE_ADULT_PRUNE)) {
          hasAdultFile = true;
          break;
        }
      } catch {
        // Ignore invalid or inaccessible chapter path.
      }
    }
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
  const rawYamlDoc = await (async () => {
    try {
      const yamlText = await readTextOrNullAsync(path.join(projectPath, 'project.yaml'));
      return yamlText !== null
        ? (yaml.parse(yamlText.replace(/^\uFEFF/, '')) as Record<string, any> | null)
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
      for (const card of list) {
        if (
          card &&
          typeof card.id === 'string' &&
          (isAdultOnlyAssetCard(card, cardSchema) ||
            isRestrictedJsonRecord(card, SAFE_DELETE_ADULT_PRUNE))
        ) {
          adultCardIds.add(card.id);
        }
      }
    }
  }
  const adultSceneIds = new Set<string>();
  for (const src of [doc, rawYamlDoc]) {
    if (!src) continue;
    for (const list of [src.scene_graph?.nodes, src.script?.scenes]) {
      if (!Array.isArray(list)) continue;
      for (const sc of list) {
        if (
          sc &&
          typeof sc.id === 'string' &&
          (isAdultOnlyAssetCard(sc, cardSchema) ||
            isRestrictedJsonRecord(sc, SAFE_DELETE_ADULT_PRUNE) ||
            (typeof sc.episodeId === 'string' && adultEpisodeIds.has(sc.episodeId)))
        ) {
          adultSceneIds.add(sc.id);
        }
      }
    }
  }
  const adultVisualIds = new Set<string>();
  const adultVisualRelPaths = new Set<string>();
  const adultMaterialIds = new Set<string>();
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
          ) {
            adultMaterialIds.add(r.material_id);
          }
        }
      }
    } catch {
      /* degrade to disk/path guards */
    }
  }
  if (studioState) {
    for (const m of studioState.media) {
      const rec = m as unknown as Record<string, unknown>;
      const ret = m.provenance?.context?.returnTarget;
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
    ) {
      return true;
    }
    if (norm.startsWith('assets/') && adultVisualRelPaths.has(`maps/${norm}`)) return true;
    if (projectId) {
      try {
        const reg =
          getVisualAsset(projectId, clean) ?? findVisualAssetByRelativePath(projectId, clean);
        if (reg && (reg.rail === 'adult_only' || isRestrictedAdultRelativePath(reg.relativePath))) {
          return true;
        }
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

export function isDeleteTargetAdultRestricted(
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

export function filterAdultSafeDeleteRefs(
  refs: readonly string[],
  scope: SafeDeleteAdultScope,
): string[] {
  return refs.filter((ref) => {
    if (
      isRestrictedAdultRelativePath(ref) ||
      scope.isVisualAssetAdult(ref) ||
      isAdultEpisodeRef(ref, scope)
    ) {
      return false;
    }
    const parts = ref.split('.');
    return !(
      parts.length >= 2 &&
      (scope.adultSubjectIds.has(parts[1]!) ||
        scope.adultVisualIds.has(parts[1]!) ||
        scope.adultMaterialIds.has(parts[1]!))
    );
  });
}

export function isReadingSessionAdult(store: any, sess: any, inqMod: any, inqScope: any): boolean {
  if (
    inqMod.payloadHasAdultOnlyContent(sess) ||
    sess.docIds.some((id: string) => inqMod.matchesAdultMaterialRef(id, inqScope.adultMaterialKeys))
  ) {
    return true;
  }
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

export async function isDeepInquiryTargetAdultRestricted(
  projectPath: string,
  targetId: string,
): Promise<boolean> {
  try {
    if (!(await hasDeepInquirySqliteAsync(projectPath))) return false;
    const [inqMod, { withExistingDeepInquiryStoreReadonly }] = await Promise.all([
      import('../../runtime/deepInquiry/inquiryGraphV20'),
      import('@closure/creative-domains/runtime/deepInquiry/sqliteStore'),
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
