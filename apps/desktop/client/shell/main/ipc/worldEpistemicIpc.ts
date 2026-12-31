import path from 'node:path';
import {
  EPISTEMIC_ACQUISITION_TIERS,
  EPISTEMIC_TIER_RANK,
  getEpistemicSummaryInputSchema,
  shouldExcludeChapterFromTrack,
  type EpistemicAcquisitionTier,
  type GetEpistemicSummaryInput,
  type WorldEpistemicConflictRumorDto,
  type WorldEpistemicEntryDto,
  type WorldEpistemicOutdatedAwarenessDto,
  type WorldEpistemicSummaryResult,
} from '@closure/shared-contracts';
import {
  computeTemporalCognitionLag,
  containsEpistemicAdultSignal,
  getCognitionAtTime,
  normalizeEpistemicFactKey,
  projectBeliefStatus,
  type CognitionSnapshot,
} from '@closure/shared-contracts/agent-tools';
import { resolveAuthoritativeProjectId } from '@closure/storage-engine/db/projectDatabase';
import { readProjectDocumentRecordReadonlyCached } from '@closure/storage-engine/sync/projectShardedReader';
import { buildProjectChapterTrackMap } from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  loadReadonlyTemporalFactsForWorldSim,
  loadReadonlyWorldPatchesForChainArtifact,
  type TemporalLagDocLike,
} from '../db/projectLedgerTemporalLag';
import { collectAdultProjectEpisodeIds } from '../db/worldStateRepository';
import { createDomainActionRegistrar, type DomainActionContext } from '../security/domainAction';
import { collectAdultAssetCardIds } from './worldIpc';
import { resolveShowcaseEpistemicSummary } from './showcaseAuthorialSeed';

function formatValuePreview(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value === null || value === undefined) return '';
  if (typeof value === 'object' && !Array.isArray(value)) {
    const rec = value as Record<string, unknown>;
    for (const key of ['summary', 'objective', 'value', 'status']) {
      if (typeof rec[key] === 'string' && rec[key].trim()) return rec[key].trim();
    }
  }
  try {
    const raw = JSON.stringify(value);
    return raw.length > 160 ? `${raw.slice(0, 159)}…` : raw;
  } catch {
    return String(value);
  }
}

function emptyTierBuckets<T>(): Record<EpistemicAcquisitionTier, T[]> {
  return {
    ACTOR: [],
    WITNESS: [],
    INFERRED: [],
    HEARSAY: [],
    RUMOR_FALSE: [],
  };
}

function emptyTierCounts(): Record<EpistemicAcquisitionTier, number> {
  return {
    ACTOR: 0,
    WITNESS: 0,
    INFERRED: 0,
    HEARSAY: 0,
    RUMOR_FALSE: 0,
  };
}

function matchesAdultId(id: string | undefined, adultIds: ReadonlySet<string>): boolean {
  if (!id || adultIds.size === 0) return false;
  if (adultIds.has(id)) return true;
  const colon = id.indexOf(':');
  return colon > 0 && adultIds.has(id.slice(colon + 1));
}

function normalizeChapterKey(chapterId: string): string {
  return chapterId.trim().replace(/\.md$/i, '');
}

function collectAdultChapterIds(projectPath: string): Set<string> {
  const out = new Set<string>();
  const add = (id: string) => {
    const trimmed = id.trim();
    if (!trimmed) return;
    out.add(trimmed);
    out.add(normalizeChapterKey(trimmed));
  };
  try {
    for (const id of collectAdultProjectEpisodeIds(projectPath)) add(id);
  } catch {
    /* degrade safely */
  }
  try {
    for (const [id, meta] of buildProjectChapterTrackMap(projectPath).entries()) {
      if (shouldExcludeChapterFromTrack(meta, 'all_ages')) add(id);
    }
  } catch {
    /* degrade safely */
  }
  return out;
}

function matchesAdultChapterId(
  chapterId: string | undefined,
  adultChapterIds: ReadonlySet<string>,
): boolean {
  if (!chapterId || adultChapterIds.size === 0) return false;
  const trimmed = chapterId.trim();
  if (!trimmed) return false;
  return adultChapterIds.has(trimmed) || adultChapterIds.has(normalizeChapterKey(trimmed));
}

export function executeGetEpistemicSummary(
  ctx: Pick<DomainActionContext, 'projectId' | 'projectPath' | 'allowAdult' | 'isShowcaseSandbox'>,
  input: GetEpistemicSummaryInput,
): WorldEpistemicSummaryResult {
  const projectPath = path.resolve(ctx.projectPath ?? input.projectPath);
  const allowAdult = ctx.allowAdult === true && !ctx.isShowcaseSandbox;
  const projectId = ctx.projectId || resolveAuthoritativeProjectId(projectPath);

  if (ctx.isShowcaseSandbox) {
    return (
      resolveShowcaseEpistemicSummary(projectPath, input) ?? {
        projectId,
        allowAdult: false,
        asOfStoryTime: input.asOfStoryTime ?? null,
        tierCounts: emptyTierCounts(),
        entriesByTier: emptyTierBuckets<WorldEpistemicEntryDto>(),
        entries: [],
        conflictRumors: [],
        outdatedNpcAwareness: [],
      }
    );
  }

  const doc = readProjectDocumentRecordReadonlyCached(projectPath) as
    | (TemporalLagDocLike & {
        asset_cards?: Array<{ id?: string; name?: string; type?: string }>;
      })
    | null;
  const adultAssetIds = allowAdult ? new Set<string>() : collectAdultAssetCardIds(projectPath);
  const adultChapterIds = allowAdult ? new Set<string>() : collectAdultChapterIds(projectPath);

  const characterNameById = new Map<string, string>();
  const targetCharacters: Array<{ id: string; name: string }> = [];
  for (const card of doc?.asset_cards ?? []) {
    const id = typeof card?.id === 'string' ? card.id.trim() : '';
    if (!id) continue;
    if (!allowAdult && matchesAdultId(id, adultAssetIds)) continue;
    const name = typeof card?.name === 'string' && card.name.trim() ? card.name.trim() : id;
    if (!allowAdult && containsEpistemicAdultSignal(name)) continue;
    characterNameById.set(id, name);
    if (card?.type === 'character') {
      targetCharacters.push({ id, name });
    }
  }

  const temporalScope = loadReadonlyTemporalFactsForWorldSim({
    projectPath,
    projectId,
    doc,
    allowAdult,
    ...(!allowAdult ? { adultChapterIds } : {}),
    ...(input.targetChapterId ? { targetChapterId: input.targetChapterId } : {}),
    ...(input.targetEpisodeId ? { targetEpisodeId: input.targetEpisodeId } : {}),
  });

  const rawPatches = loadReadonlyWorldPatchesForChainArtifact({
    projectPath,
    projectId,
    allowAdult,
    isSandbox: ctx.isShowcaseSandbox,
    ...(temporalScope.targetChapterId ? { targetChapterId: temporalScope.targetChapterId } : {}),
    ...(temporalScope.targetOrdinal !== undefined
      ? { targetOrdinal: temporalScope.targetOrdinal }
      : {}),
    ...(temporalScope.orderedChapterIds.length > 0
      ? { orderedChapterIds: temporalScope.orderedChapterIds }
      : {}),
  });

  const safePatches = rawPatches.filter((patch) => {
    if (allowAdult) return true;
    if (patch.ratingScope === 'adult_only') return false;
    if (matchesAdultChapterId(patch.chapterId, adultChapterIds)) return false;
    if (matchesAdultChapterId(patch.episodeId, adultChapterIds)) return false;
    if (matchesAdultId(patch.subjectId, adultAssetIds)) return false;
    if (matchesAdultId(patch.epistemicMeta?.sourceSubjectId, adultAssetIds)) return false;
    return !containsEpistemicAdultSignal([
      patch.subjectId,
      patch.subjectLabel,
      patch.path,
      patch.value,
      patch.summary,
    ]);
  });

  const subjectIds = new Set<string>(targetCharacters.map((c) => c.id));
  for (const patch of safePatches) {
    if (patch.axis === 'cognitive') {
      subjectIds.add(patch.subjectId);
      if (!characterNameById.has(patch.subjectId)) {
        characterNameById.set(patch.subjectId, patch.subjectLabel || patch.subjectId);
      }
    }
  }

  const filteredSubjectIds = input.characterId
    ? [...subjectIds].filter((id) => id === input.characterId)
    : [...subjectIds];

  const entriesByTier = emptyTierBuckets<WorldEpistemicEntryDto>();
  const tierCounts = emptyTierCounts();
  const entries: WorldEpistemicEntryDto[] = [];
  const conflictRumors: WorldEpistemicConflictRumorDto[] = [];
  const seenRumorKeys = new Set<string>();
  const snapshotViews: CognitionSnapshot['characters'] = [];

  for (const characterId of filteredSubjectIds) {
    if (!allowAdult && matchesAdultId(characterId, adultAssetIds)) continue;
    const characterName = characterNameById.get(characterId) ?? characterId;
    const reduced = getCognitionAtTime(safePatches, characterId, input.asOfStoryTime);
    const view = projectBeliefStatus(reduced, characterId);
    if (view.facts.length > 0) snapshotViews.push(view);

    for (const fact of view.facts) {
      if (!allowAdult && containsEpistemicAdultSignal([fact.path, fact.value])) continue;
      const explicitTier = fact.acquisitionTier;
      const tier: EpistemicAcquisitionTier = explicitTier ?? 'HEARSAY';
      const safeRumors = (fact.conflictRumors ?? []).filter((r) => {
        if (allowAdult) return true;
        if (matchesAdultId(r.sourceSubjectId, adultAssetIds)) return false;
        return !containsEpistemicAdultSignal([r.factPath, r.claimedValue, r.summary]);
      });

      const valuePreview = formatValuePreview(fact.value);
      const entry: WorldEpistemicEntryDto = {
        characterId,
        characterName,
        factPath: fact.path,
        factKey: normalizeEpistemicFactKey(fact.path),
        valuePreview,
        beliefStatus: fact.status,
        acquisitionTier: tier,
        ...(explicitTier ? {} : { isDefaultTier: true }),
        conflictRumorCount: safeRumors.length,
      };
      entries.push(entry);
      entriesByTier[tier].push(entry);
      tierCounts[tier] += 1;

      for (const rumor of safeRumors) {
        const dedupKey = `${characterId}\0${rumor.rumorId}`;
        if (seenRumorKeys.has(dedupKey)) continue;
        seenRumorKeys.add(dedupKey);
        const srcId = rumor.sourceSubjectId;
        const srcName = srcId ? (characterNameById.get(srcId) ?? srcId) : undefined;
        conflictRumors.push({
          rumorId: rumor.rumorId,
          characterId,
          characterName,
          factPath: rumor.factPath || fact.path,
          knownTruthSummary: valuePreview || normalizeEpistemicFactKey(fact.path),
          rumorClaimSummary: rumor.summary?.trim() || formatValuePreview(rumor.claimedValue),
          claimedTier: rumor.claimedTier,
          ...(srcId ? { sourceSubjectId: srcId } : {}),
          ...(srcName ? { sourceSubjectName: srcName } : {}),
          ...(rumor.evidenceSceneId ? { evidenceSceneId: rumor.evidenceSceneId } : {}),
          storyTime: rumor.storyTime,
        });
      }
    }
  }

  const lagCharacters = filteredSubjectIds.map((id) => ({
    id,
    name: characterNameById.get(id) ?? id,
  }));
  const rawLag = computeTemporalCognitionLag({
    characters: lagCharacters,
    cognitionSnapshot: { characters: snapshotViews },
    temporalFacts: temporalScope.temporalFacts,
    worldPatches: safePatches,
    allowAdult,
    ...(temporalScope.targetOrdinal !== undefined
      ? { targetOrdinal: temporalScope.targetOrdinal }
      : {}),
  });
  const factChapterById = new Map<string, string>();
  for (const tf of temporalScope.temporalFacts) {
    if (tf.validFromChapterId) factChapterById.set(tf.factId, tf.validFromChapterId);
  }
  const patchChapterById = new Map<string, string>();
  for (const patch of safePatches) {
    const ch = patch.chapterId ?? patch.episodeId;
    if (ch) patchChapterById.set(patch.id, ch);
  }
  const outdatedNpcAwareness: WorldEpistemicOutdatedAwarenessDto[] = rawLag
    .filter((item) => {
      if (allowAdult) return true;
      if (matchesAdultId(item.characterId, adultAssetIds)) return false;
      if (matchesAdultId(item.subjectKey, adultAssetIds)) return false;
      if (matchesAdultChapterId(item.supersededAtChapterId, adultChapterIds)) return false;
      if (matchesAdultChapterId(factChapterById.get(item.currentFactId), adultChapterIds))
        return false;
      if (matchesAdultChapterId(factChapterById.get(item.staleFactId), adultChapterIds))
        return false;
      if (matchesAdultChapterId(patchChapterById.get(item.currentFactId), adultChapterIds))
        return false;
      if (matchesAdultChapterId(patchChapterById.get(item.staleFactId), adultChapterIds))
        return false;
      return !containsEpistemicAdultSignal([
        item.characterName,
        item.subjectKey,
        item.predicate,
        item.staleBeliefValue,
        item.currentWorldValue,
      ]);
    })
    .map((item) => ({ ...item }));

  entries.sort(
    (a, b) =>
      EPISTEMIC_TIER_RANK[b.acquisitionTier] - EPISTEMIC_TIER_RANK[a.acquisitionTier] ||
      a.characterName.localeCompare(b.characterName) ||
      a.factPath.localeCompare(b.factPath),
  );
  for (const tier of EPISTEMIC_ACQUISITION_TIERS) {
    entriesByTier[tier].sort(
      (a, b) =>
        a.characterName.localeCompare(b.characterName) || a.factPath.localeCompare(b.factPath),
    );
  }
  conflictRumors.sort((a, b) => b.storyTime - a.storyTime || a.rumorId.localeCompare(b.rumorId));

  return {
    projectId,
    allowAdult,
    asOfStoryTime: input.asOfStoryTime ?? null,
    tierCounts,
    entriesByTier,
    entries,
    conflictRumors,
    outdatedNpcAwareness,
  };
}

export function registerWorldEpistemicIpc(): void {
  const reg = createDomainActionRegistrar({
    frame: 'main',
    auth: 'project-bound',
    syncPrecheck: true,
  });

  reg.action<[GetEpistemicSummaryInput], WorldEpistemicSummaryResult>({
    channel: 'world:get-epistemic-summary',
    schema: getEpistemicSummaryInputSchema,
    pathScope: 'read',
    dualTrack: 'resolve',
    handler: (ctx, input) => executeGetEpistemicSummary(ctx, input),
  });
}
