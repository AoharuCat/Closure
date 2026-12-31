import {
  resolveChapterIdForEpisode,
  sameSourceIdentity,
  sourceLifecycleRefSchema,
  type SourceQualification,
  type SourceRef,
} from '@closure/shared-contracts';
import { getDb } from '@closure/storage-engine/db';
import {
  evaluateWorldGenerationProjectBinding,
  extractWorldGenBasisChapterIds,
  isForwardProjectDocumentRevision,
  qualifyWorldGenProjectDocAnchor,
  upgradeWorldGenProjectDocQualification,
  type ResolvedProjectDocResult,
  type WorldGenerationProjectBindingCheck,
} from '../fs/worldGenerationBindingWitness';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Resolves the mapped `chapterId` for `episodeId` from an already-parsed project document
 * without re-reading `project.yaml` from disk.
 */
export function resolveEpisodeChapterIdFromProjectDoc(
  doc: Record<string, unknown>,
  episodeId: string,
): string | undefined {
  const rawEpisodes = doc.episode_outlines;
  const rawChapters = (doc.novel as { chapters?: unknown } | undefined)?.chapters;
  if (!Array.isArray(rawEpisodes) || !Array.isArray(rawChapters)) return undefined;
  const episodes: Array<{ id: string; index: number }> = [];
  for (const ep of rawEpisodes) {
    if (
      !isPlainObject(ep) ||
      typeof ep.id !== 'string' ||
      ep.id.length === 0 ||
      typeof ep.index !== 'number' ||
      !Number.isSafeInteger(ep.index) ||
      ep.index < 0
    ) {
      continue;
    }
    episodes.push({ id: ep.id, index: ep.index });
  }
  const chapters: Array<{ id: string; sort_order?: number; episodeRefs?: string[] }> = [];
  for (const ch of rawChapters) {
    if (!isPlainObject(ch) || typeof ch.id !== 'string' || ch.id.length === 0) continue;
    const episodeRefs = Array.isArray(ch.episodeRefs)
      ? ch.episodeRefs.filter((v): v is string => typeof v === 'string' && v.length > 0)
      : undefined;
    chapters.push({
      id: ch.id,
      ...(typeof ch.sort_order === 'number' && Number.isFinite(ch.sort_order)
        ? { sort_order: ch.sort_order }
        : {}),
      ...(episodeRefs !== undefined ? { episodeRefs } : {}),
    });
  }
  return resolveChapterIdForEpisode(episodes, chapters, episodeId);
}

/**
 * Extracts chapter-file proof IDs for a `chapter-summary` basis closure.
 * Prefers direct `chapter-file` refs in the summary's own `basis_json`; falls back to
 * reading the target episode's referenced `world-generation` basis so pre-existing
 * summaries carrying `world-generation` refs also benefit from chapter-scoped binding.
 */
export function extractChapterSummaryBasisChapterIds(
  rawRefs: readonly unknown[],
  work: SourceRef['work'],
  projectId: string,
  episodeId: string,
): string[] {
  const direct = extractWorldGenBasisChapterIds(rawRefs, work);
  if (direct.length > 0) return direct;

  for (const raw of rawRefs) {
    const parsed = sourceLifecycleRefSchema.safeParse(raw);
    if (!parsed.success) continue;
    const ref = parsed.data;
    if (
      ref.domain !== 'world-generation' ||
      ref.sourceId !== episodeId ||
      !sameSourceIdentity(
        { work, domain: 'world-generation', sourceId: episodeId },
        { work: ref.work, domain: 'world-generation', sourceId: ref.sourceId },
      )
    ) {
      continue;
    }
    const genMatch = /^(\d+):published$/.exec(ref.revision ?? '');
    if (!genMatch) continue;
    const generation = Number(genMatch[1]);
    if (!Number.isSafeInteger(generation) || generation < 1) continue;
    try {
      const row = getDb()
        .prepare(
          'SELECT basis_json FROM closure_world_generation WHERE project_id = ? AND episode_id = ? AND generation = ? AND status = ?',
        )
        .get(projectId, episodeId, generation, 'published') as
        | { basis_json: string | null }
        | undefined;
      if (!row?.basis_json) continue;
      const wgParsed = JSON.parse(row.basis_json) as { sourceRefs?: unknown };
      if (!Array.isArray(wgParsed.sourceRefs)) continue;
      const ids = extractWorldGenBasisChapterIds(wgParsed.sourceRefs, work);
      if (ids.length > 0) return ids;
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * Returns true when a `chapter-summary` basis already carries a valid `world-generation`
 * ref for the target `episodeId` (so whole-project `world-projection` from legacy rows
 * does not falsely invalidate prior chapters whenever later chapters are written).
 */
export function hasTargetWorldGenerationRef(
  rawRefs: readonly unknown[],
  work: SourceRef['work'],
  episodeId: string,
): boolean {
  for (const raw of rawRefs) {
    const parsed = sourceLifecycleRefSchema.safeParse(raw);
    if (!parsed.success) continue;
    const ref = parsed.data;
    if (
      ref.domain === 'world-generation' &&
      ref.sourceId === episodeId &&
      sameSourceIdentity(
        { work, domain: 'world-generation', sourceId: episodeId },
        { work: ref.work, domain: 'world-generation', sourceId: ref.sourceId },
      )
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Chapter-scoped fail-closed check for a `chapter-summary`'s `project-document` anchor.
 * Delegates to `evaluateWorldGenerationProjectBinding` and additionally verifies the
 * stored `episode_index` (when present) has not drifted due to episode reordering.
 */
export function evaluateChapterSummaryProjectBinding(input: {
  resolved: ResolvedProjectDocResult;
  projectDocRef: SourceRef;
  episodeId: string;
  basisChapterIds: readonly string[];
  projectId: string;
}): WorldGenerationProjectBindingCheck {
  const base = evaluateWorldGenerationProjectBinding({
    resolved: input.resolved,
    projectDocRef: input.projectDocRef,
    episodeId: input.episodeId,
    basisChapterIds: input.basisChapterIds,
  });
  if (!base.ok || !input.resolved.ok) return base;

  try {
    const stored = getDb()
      .prepare(
        'SELECT episode_index FROM closure_chapter_summary WHERE project_id = ? AND episode_id = ?',
      )
      .get(input.projectId, input.episodeId) as { episode_index: number | null } | undefined;
    if (stored && stored.episode_index !== null) {
      const rawEpisodes = input.resolved.doc.episode_outlines;
      const match = Array.isArray(rawEpisodes)
        ? rawEpisodes.find(
            (ep) => isPlainObject(ep) && ep.id === input.episodeId && typeof ep.index === 'number',
          )
        : undefined;
      const liveIndex = isPlainObject(match) ? (match.index as number) : undefined;
      if (liveIndex !== stored.episode_index) {
        return {
          ok: false,
          episodeId: input.episodeId,
          detail: `episode ${input.episodeId} index changed (${stored.episode_index} -> ${liveIndex ?? 'missing'}) in current project.yaml`,
        };
      }
    }
  } catch {
    return {
      ok: false,
      episodeId: input.episodeId,
      detail: `unable to verify episode ${input.episodeId} index against closure_chapter_summary`,
    };
  }
  return base;
}

export function upgradeChapterSummaryProjectDocQualification(input: {
  qualification: SourceQualification;
  ref: SourceRef;
  resolved: ResolvedProjectDocResult;
  projectId: string;
  episodeId: string;
  basisChapterIds: readonly string[];
}): SourceQualification {
  if (
    input.qualification.status !== 'stale' ||
    input.qualification.reason !== 'source-changed' ||
    !isForwardProjectDocumentRevision(input.ref, input.qualification.observed)
  ) {
    return input.qualification;
  }
  const binding = evaluateChapterSummaryProjectBinding({
    resolved: input.resolved,
    projectDocRef: input.ref,
    projectId: input.projectId,
    episodeId: input.episodeId,
    basisChapterIds: input.basisChapterIds,
  });
  return binding.ok
    ? {
        status: 'current',
        expected: input.ref,
        observed: input.qualification.observed,
        checkedAtMs: input.qualification.checkedAtMs,
        detail: binding.detail,
      }
    : input.qualification;
}

export function prepareReplayBasisContext(
  productRef: SourceRef,
  basisRefs: readonly unknown[],
): {
  worldGenBasisChapterIds: string[];
  summaryBasisChapterIds: string[];
  summaryHasTargetWorldGen: boolean;
} {
  return {
    worldGenBasisChapterIds:
      productRef.domain === 'world-generation'
        ? extractWorldGenBasisChapterIds(basisRefs, productRef.work)
        : [],
    summaryBasisChapterIds:
      productRef.domain === 'chapter-summary' && productRef.work.namespace === 'project'
        ? extractChapterSummaryBasisChapterIds(
            basisRefs,
            productRef.work,
            productRef.work.registryId,
            productRef.sourceId,
          )
        : [],
    summaryHasTargetWorldGen:
      productRef.domain === 'chapter-summary' &&
      hasTargetWorldGenerationRef(basisRefs, productRef.work, productRef.sourceId),
  };
}

export function resolveReplayProjectDocMemoAndUpgrade(input: {
  productRef: SourceRef;
  ref: SourceRef;
  dedupeKey: string;
  ctx: ReturnType<typeof prepareReplayBasisContext>;
}): { memoKey: string; kind: 'world-gen' | 'chapter-summary' | 'none' } {
  if (
    input.productRef.domain === 'world-generation' &&
    input.ref.domain === 'project-document' &&
    input.ctx.worldGenBasisChapterIds.length > 0
  ) {
    return {
      memoKey: `world-gen:${input.productRef.sourceId}:${input.dedupeKey}`,
      kind: 'world-gen',
    };
  }
  if (
    input.productRef.domain === 'chapter-summary' &&
    input.productRef.work.namespace === 'project' &&
    input.ref.domain === 'project-document' &&
    input.ctx.summaryBasisChapterIds.length > 0
  ) {
    return {
      memoKey: `chapter-summary:${input.productRef.sourceId}:${input.dedupeKey}`,
      kind: 'chapter-summary',
    };
  }
  return { memoKey: input.dedupeKey, kind: 'none' };
}

export function applyReplayProjectDocQualificationUpgrade(input: {
  kind: 'world-gen' | 'chapter-summary' | 'none';
  qualification: SourceQualification;
  productRef: SourceRef;
  ref: SourceRef;
  resolveProjectDoc: () => ResolvedProjectDocResult;
  ctx: ReturnType<typeof prepareReplayBasisContext>;
}): SourceQualification {
  if (input.kind === 'world-gen') {
    return upgradeWorldGenProjectDocQualification({
      qualification: input.qualification,
      ref: input.ref,
      resolved: input.resolveProjectDoc(),
      episodeId: input.productRef.sourceId,
      basisChapterIds: input.ctx.worldGenBasisChapterIds,
    });
  }
  if (input.kind === 'chapter-summary' && input.productRef.work.namespace === 'project') {
    return upgradeChapterSummaryProjectDocQualification({
      qualification: input.qualification,
      ref: input.ref,
      resolved: input.resolveProjectDoc(),
      projectId: input.productRef.work.registryId,
      episodeId: input.productRef.sourceId,
      basisChapterIds: input.ctx.summaryBasisChapterIds,
    });
  }
  return input.qualification;
}

export function prepareReadBasisAnchoring(
  rawRefs: readonly unknown[],
  work: SourceRef['work'],
  projectId: string,
  worldGenEpisodeId?: string,
  summaryEpisodeId?: string,
): {
  wgChIds: string[];
  sumChIds: string[];
  sumHasWg: boolean;
} {
  return {
    wgChIds: worldGenEpisodeId ? extractWorldGenBasisChapterIds(rawRefs, work) : [],
    sumChIds: summaryEpisodeId
      ? extractChapterSummaryBasisChapterIds(rawRefs, work, projectId, summaryEpisodeId)
      : [],
    sumHasWg: Boolean(
      summaryEpisodeId && hasTargetWorldGenerationRef(rawRefs, work, summaryEpisodeId),
    ),
  };
}

export function classifyReadBasisProjectDoc(input: {
  ref: SourceRef;
  key: string;
  worldGenEpisodeId?: string;
  summaryEpisodeId?: string;
  anchoring: ReturnType<typeof prepareReadBasisAnchoring>;
}):
  | { readonly kind: 'none'; readonly memoKey: string }
  | {
      readonly kind: 'world-gen' | 'chapter-summary';
      readonly memoKey: string;
      readonly episodeId: string;
      readonly basisChapterIds: readonly string[];
      readonly assertKey: string;
    } {
  if (
    input.worldGenEpisodeId &&
    input.ref.domain === 'project-document' &&
    input.anchoring.wgChIds.length > 0
  ) {
    return {
      kind: 'world-gen',
      memoKey: `world-gen:${input.worldGenEpisodeId}:${input.key}`,
      episodeId: input.worldGenEpisodeId,
      basisChapterIds: input.anchoring.wgChIds,
      assertKey: `world-gen-project-binding:${input.worldGenEpisodeId}`,
    };
  }
  if (
    input.summaryEpisodeId &&
    input.ref.domain === 'project-document' &&
    input.anchoring.sumChIds.length > 0
  ) {
    return {
      kind: 'chapter-summary',
      memoKey: `chapter-summary:${input.summaryEpisodeId}:${input.key}`,
      episodeId: input.summaryEpisodeId,
      basisChapterIds: input.anchoring.sumChIds,
      assertKey: `chapter-summary-project-binding:${input.summaryEpisodeId}`,
    };
  }
  return { kind: 'none', memoKey: input.key };
}

export async function qualifyReadProjectDocAnchor(input: {
  projectPath: string;
  projectId: string;
  ref: SourceRef;
  classified: Exclude<ReturnType<typeof classifyReadBasisProjectDoc>, { kind: 'none' }>;
  signal: AbortSignal;
  qualifySource: Parameters<typeof qualifyWorldGenProjectDocAnchor>[0]['qualifySource'];
  verifyWorldGenBinding: Parameters<typeof qualifyWorldGenProjectDocAnchor>[0]['verifyBinding'];
  verifySummaryBinding: (arg: {
    projectPath: string;
    projectId: string;
    projectDocRef: SourceRef;
    episodeId: string;
    basisChapterIds: readonly string[];
  }) => WorldGenerationProjectBindingCheck;
}): ReturnType<typeof qualifyWorldGenProjectDocAnchor> {
  return qualifyWorldGenProjectDocAnchor({
    projectPath: input.projectPath,
    ref: input.ref,
    episodeId: input.classified.episodeId,
    basisChapterIds: input.classified.basisChapterIds,
    signal: input.signal,
    qualifySource: input.qualifySource,
    verifyBinding:
      input.classified.kind === 'world-gen'
        ? input.verifyWorldGenBinding
        : (arg) => input.verifySummaryBinding({ ...arg, projectId: input.projectId }),
  });
}

export function parseSummaryBasisJson(
  basisJson: string | null | undefined,
): { sourceRefs?: unknown } | undefined {
  if (!basisJson || basisJson.length > 4 * 1024 * 1024) return undefined;
  try {
    return JSON.parse(basisJson) as { sourceRefs?: unknown };
  } catch {
    return undefined;
  }
}

export async function anchorReadProjectDocWithScope(input: {
  abort: AbortSignal;
  withScope: <T>(abort: AbortSignal, fn: (signal: AbortSignal) => Promise<T>) => Promise<T>;
  projectPath: string;
  projectId: string;
  ref: SourceRef;
  classified: Exclude<ReturnType<typeof classifyReadBasisProjectDoc>, { kind: 'none' }>;
  qualifySource: Parameters<typeof qualifyWorldGenProjectDocAnchor>[0]['qualifySource'];
  verifyWorldGenBinding: Parameters<typeof qualifyWorldGenProjectDocAnchor>[0]['verifyBinding'];
  verifySummaryBinding: (arg: {
    projectPath: string;
    projectId: string;
    projectDocRef: SourceRef;
    episodeId: string;
    basisChapterIds: readonly string[];
  }) => WorldGenerationProjectBindingCheck;
  referenceAssertions: Map<string, (signal?: AbortSignal) => void>;
}): Promise<{ ok: true } | { ok: false; excludeReason: string }> {
  const anchored = await input.withScope(input.abort, (signal) =>
    qualifyReadProjectDocAnchor({
      projectPath: input.projectPath,
      projectId: input.projectId,
      ref: input.ref,
      classified: input.classified,
      signal,
      qualifySource: input.qualifySource,
      verifyWorldGenBinding: input.verifyWorldGenBinding,
      verifySummaryBinding: input.verifySummaryBinding,
    }),
  );
  if (!anchored.ok) return { ok: false, excludeReason: anchored.excludeReason };
  input.referenceAssertions.set(input.classified.assertKey, (signal) => {
    signal?.throwIfAborted();
    anchored.assertCurrent();
  });
  return { ok: true };
}

export { qualifyWorldGenProjectDocAnchor };
