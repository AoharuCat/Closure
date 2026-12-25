import { access } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import {
  isShowcaseSandboxPath,
  registerDepictionExposurePort,
  type DepictionExposurePort,
  type DepictionExposureQueryInput,
  type DepictionExposureQueryResult,
  type PostWriteSimilarityScanInput,
  type PostWriteSimilarityScanResult,
  type RecordChapterExposuresInput,
} from '@closure/desktop-agent';
import {
  DEFAULT_DEPICTION_COOLDOWN_CHAPTERS,
  DEFAULT_DEPICTION_FADING_MINOR_CHAPTERS,
  DEFAULT_DEPICTION_FADING_REGULAR_CHAPTERS,
  shouldExcludeChapterFromTrack,
} from '@closure/shared-contracts';
import {
  queryChapterDepictionExposureContext,
  scanDraftDepictionEchoes,
} from '@closure/storage-engine';
import {
  isProjectSqliteDatabaseOpen,
  openProjectSqliteDatabase,
  resolveAuthoritativeProjectId,
  resolveProjectSqlitePath,
} from '@closure/storage-engine/db/projectDatabase';
import { getSharedEmbeddingCache } from '@closure/storage-engine/db/sharedEmbeddingCache';
import { isProjectLocalOnly } from '@closure/storage-engine/sync/projectLocalOnlyPolicy';
import {
  buildProjectChapterTrackMap,
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  buildNarrativeOrderMapFromProject,
  hasSqliteTableSafe,
  loadProjectEntitiesAndIndulgencesForExposure,
  refreshSingleChapterExposureInDb,
  withProjectExposureQueue,
} from '../db/derivedIndexExposureHelper';
import { isLocalFreeEmbeddingOwner } from '../graphRag/applicationProduction';
import { publishedVectorIntegrationOwner } from '../db/vectorIntegration';

async function pathExistsAsync(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function loadExposureScope(
  projectDir: string,
  chapterId: string,
  requestedScope: 'general' | 'adult_only',
  options?: { readonly openReadonlyDb?: boolean },
) {
  let allowAdult = false;
  if (requestedScope === 'adult_only') {
    try {
      allowAdult = resolveProjectEffectiveRatingTrack(projectDir, {
        targetChapterId: chapterId,
      }).allowAdult;
    } catch {
      allowAdult = false;
    }
  }
  const narrativeOrderMap = buildNarrativeOrderMapFromProject(projectDir);
  const adultChapterIds: string[] = [];
  if (!allowAdult) {
    try {
      for (const [id, meta] of buildProjectChapterTrackMap(projectDir).entries()) {
        if (shouldExcludeChapterFromTrack(meta, 'all_ages')) adultChapterIds.push(id);
      }
    } catch {
      /* ignore */
    }
  }
  let db: ReturnType<typeof openProjectSqliteDatabase> | null = null;
  let ownedReadonlyDb = false;
  if (options?.openReadonlyDb !== false) {
    if (isProjectSqliteDatabaseOpen(projectDir)) {
      try {
        db = openProjectSqliteDatabase(projectDir);
      } catch {
        db = null;
      }
    } else {
      const dbPath = resolveProjectSqlitePath(projectDir);
      if (await pathExistsAsync(dbPath)) {
        try {
          db = openProjectSqliteDatabase(projectDir, { readonly: true });
          ownedReadonlyDb = true;
        } catch {
          db = null;
        }
      }
    }
  }
  const dispose = () => {
    if (ownedReadonlyDb && db && db.open) {
      try {
        db.close();
      } catch {
        /* ignore */
      }
    }
  };
  return {
    allowAdult,
    ratingScope: (allowAdult ? 'adult_only' : 'general') as 'general' | 'adult_only',
    narrativeOrderMap,
    adultChapterIds,
    db,
    dispose,
  };
}

async function resolveLocalFreeEmbedTexts(
  projectDir: string,
  projectId: string,
  ratingScope: 'general' | 'adult_only',
) {
  // Fail-closed: ONLY inject embedTexts for local free owner AND non-localModelOnly, non-sandbox project.
  if (
    isShowcaseSandboxPath(projectDir) ||
    isShowcaseSandboxTarget({ projectId, projectDir }) ||
    isProjectLocalOnly(projectDir)
  )
    return undefined;
  let owner: ReturnType<typeof publishedVectorIntegrationOwner>;
  try {
    owner = publishedVectorIntegrationOwner();
    owner?.assertCurrent();
  } catch {
    return undefined;
  }
  if (!owner || !isLocalFreeEmbeddingOwner(owner)) return undefined;
  if (!(await pathExistsAsync(resolveProjectSqlitePath(projectDir)))) return undefined;
  let db: ReturnType<typeof openProjectSqliteDatabase>;
  try {
    db = openProjectSqliteDatabase(projectDir);
  } catch {
    return undefined;
  }
  const modelSig = `local:${owner.provider.descriptor.recipeId}`;
  const cache = getSharedEmbeddingCache();
  return {
    modelSig,
    embedTexts: async (texts: readonly string[], signal?: AbortSignal) => {
      if (texts.length === 0) return [];
      const res = await cache.embedBatch({
        projectDir,
        db,
        modelSig,
        ratingScope,
        texts,
        signal,
        computeBatch: async (missingTexts, batchSignal) => {
          const requestId = randomUUID();
          const out = await owner.provider.embed(
            {
              projectId,
              requestId,
              logicalQueryId: requestId,
              indexGeneration: 'depiction-echo',
              selectionRevision: owner.selectionRevision,
              priority: 'background',
              signal: batchSignal ?? signal,
            },
            missingTexts.map((text) => ({ kind: 'query', title: '', text })),
          );
          if (!Array.isArray(out.vectors) || out.vectors.length !== missingTexts.length) {
            throw new Error('depiction-echo/vector-count-mismatch');
          }
          return out.vectors;
        },
      });
      return res.vectors;
    },
  };
}

export function createDepictionExposurePortImpl(): DepictionExposurePort {
  return {
    async queryChapterExposureContext(
      input: DepictionExposureQueryInput,
    ): Promise<DepictionExposureQueryResult> {
      const s = await loadExposureScope(input.projectDir, input.chapterId, input.ratingScope);
      try {
        const visibleTotal = Object.keys(s.narrativeOrderMap).filter(
          (id) => id !== input.chapterId && (s.allowAdult || !s.adultChapterIds.includes(id)),
        ).length;
        const isPosInt = (v: unknown): v is number =>
          typeof v === 'number' && Number.isInteger(v) && v >= 1;
        const mappedOrd = s.narrativeOrderMap[input.chapterId];
        const maxKnownOrd = Object.values(s.narrativeOrderMap).reduce(
          (m, ord) => (Number.isFinite(ord) && ord > m ? ord : m),
          0,
        );
        const fallbackRefOrd = isPosInt(mappedOrd)
          ? mappedOrd
          : isPosInt(input.targetChapterOrdinal)
            ? input.targetChapterOrdinal
            : isPosInt(input.horizonMaxOrdinal)
              ? input.horizonMaxOrdinal + 1
              : maxKnownOrd + 1;
        if (!s.db || !hasSqliteTableSafe(s.db, 'project_depiction_exposure')) {
          return {
            backfillProgress: { done: 0, total: visibleTotal },
            entries: [],
            indulgenceRecentHits: {},
            referenceOrdinal: fallbackRefOrd,
          };
        }
        const projectId = resolveAuthoritativeProjectId(input.projectDir);
        const loaded = loadProjectEntitiesAndIndulgencesForExposure(input.projectDir, s.allowAdult);
        const res = queryChapterDepictionExposureContext(s.db, {
          projectId,
          chapterId: input.chapterId,
          onStageEntityIds: input.onStageEntityIds,
          narrativeOrderMap: s.narrativeOrderMap,
          allowAdult: s.allowAdult,
          adultChapterIds: s.adultChapterIds,
          povKind: input.povKind,
          horizonMaxOrdinal: input.horizonMaxOrdinal,
          targetChapterOrdinal: input.targetChapterOrdinal,
          expectedFacetsByEntity: loaded.expectedFacetsByEntity,
          minorEntityIds: loaded.minorEntityIds,
          cooldownChapters: DEFAULT_DEPICTION_COOLDOWN_CHAPTERS,
          regularFadingChapters: DEFAULT_DEPICTION_FADING_REGULAR_CHAPTERS,
          minorFadingChapters: DEFAULT_DEPICTION_FADING_MINOR_CHAPTERS,
        });
        return {
          backfillProgress: res.backfillProgress,
          indulgenceRecentHits: res.indulgenceRecentHits,
          referenceOrdinal: res.referenceOrdinal,
          entries: res.entries.map((e) => ({
            entityId: e.entityId,
            facetId: e.facetId,
            facetKind: e.facetKind,
            state: e.state,
            narrativeDistance: e.narrativeDistance,
            ...(e.lastChapterId ? { lastChapterId: e.lastChapterId } : {}),
            ...(e.lastExcerpt ? { lastExcerpt: e.lastExcerpt } : {}),
            ...(e.povTrack ? { povTrack: e.povTrack } : {}),
            ...(e.inStoryTimeAnchor ? { inStoryTimeAnchor: e.inStoryTimeAnchor } : {}),
          })),
        };
      } finally {
        s.dispose();
      }
    },

    async scanPostWriteSimilarity(
      input: PostWriteSimilarityScanInput,
    ): Promise<PostWriteSimilarityScanResult> {
      const s = await loadExposureScope(input.projectDir, input.chapterId, input.ratingScope);
      try {
        if (!s.db || !hasSqliteTableSafe(s.db, 'project_depiction_exposure')) {
          return { semanticChannelDegraded: false, topPairs: [] };
        }
        const projectId = resolveAuthoritativeProjectId(input.projectDir);
        const loaded = loadProjectEntitiesAndIndulgencesForExposure(input.projectDir, s.allowAdult);
        const ctx = queryChapterDepictionExposureContext(s.db, {
          projectId,
          chapterId: input.chapterId,
          onStageEntityIds: input.onStageEntityIds,
          narrativeOrderMap: s.narrativeOrderMap,
          allowAdult: s.allowAdult,
          adultChapterIds: s.adultChapterIds,
          povKind: 'author',
        });
        const priorExposures = ctx.entries
          .filter((e) => e.lastChapterId && e.lastExcerpt && e.narrativeDistance <= 30)
          .map((e) => ({
            chapterId: e.lastChapterId!,
            entityId: e.entityId,
            facetId: e.facetId,
            excerpt: e.lastExcerpt!,
          }));
        const entityAnchors = input.onStageEntityIds.flatMap((entityId) => {
          const desc = loaded.entities.find((item) => item.entityId === entityId);
          if (!desc?.slots) return [];
          return Object.entries(desc.slots).flatMap(([slot, val]) => {
            const text = typeof val === 'string' ? val : Array.isArray(val) ? val.join('；') : '';
            return text.trim() ? [{ entityId, facetId: slot, text }] : [];
          });
        });
        const localEmbed = await resolveLocalFreeEmbedTexts(
          input.projectDir,
          projectId,
          s.ratingScope,
        );
        const scan = await scanDraftDepictionEchoes({
          draftText: input.draftText,
          priorExposures,
          entityAnchors,
          ratingScope: s.ratingScope,
          allowSemanticScan: Boolean(localEmbed),
          ...(localEmbed
            ? { modelSig: localEmbed.modelSig, embedTexts: localEmbed.embedTexts }
            : {}),
        });
        return {
          semanticChannelDegraded: scan.semanticChannelDegraded,
          topPairs: scan.topPairs.map((p) => ({
            priorChapterId: p.priorChapterId,
            score: p.score,
            priorExcerpt: p.priorExcerpt,
            draftExcerpt: p.draftExcerpt,
            ...(p.entityId ? { entityId: p.entityId } : {}),
          })),
        };
      } finally {
        s.dispose();
      }
    },

    async recordChapterExposures(input: RecordChapterExposuresInput): Promise<void> {
      if (
        isShowcaseSandboxPath(input.projectDir) ||
        isShowcaseSandboxTarget({
          projectId: resolveAuthoritativeProjectId(input.projectDir),
          projectDir: input.projectDir,
        })
      )
        return;
      const s = await loadExposureScope(input.projectDir, input.chapterId, input.ratingScope, {
        openReadonlyDb: false,
      });
      await withProjectExposureQueue(input.projectDir, () => {
        const db = openProjectSqliteDatabase(input.projectDir);
        if (!db.open || db.readonly) return;
        refreshSingleChapterExposureInDb({
          db,
          projectDir: input.projectDir,
          projectId: resolveAuthoritativeProjectId(input.projectDir),
          chapterId: input.chapterId,
          content: input.content,
          ratingScope: s.ratingScope,
          isFlashback: input.isFlashback,
          povTrack: input.povTrack,
          inStoryTimeAnchor: input.inStoryTimeAnchor,
        });
      });
    },
  };
}

let depictionExposurePortInstalled = false;

export function installDepictionExposurePort(): void {
  if (depictionExposurePortInstalled) return;
  depictionExposurePortInstalled = true;
  registerDepictionExposurePort(createDepictionExposurePortImpl());
}
