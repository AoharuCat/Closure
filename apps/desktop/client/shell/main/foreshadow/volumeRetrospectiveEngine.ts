import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  stripLeadingFrontmatter,
  type EffectiveRatingTrack,
  type MacroAutoFact,
  type RatingScope,
} from '@closure/shared-contracts';
import { buildSovereignHandoffPacket } from '@closure/creative-domains';
import {
  appendLedgerEvent,
  listChapterArchives,
  resolveAllowedRatingScopes,
} from '@closure/storage-engine/db/projectLedgerEvents';
import { upsertMacroReview } from '@closure/storage-engine/db/macroReviewRepository';
import {
  listForeshadowItems,
  type ForeshadowItemRecord,
} from '@closure/storage-engine/foreshadow/foreshadowLedgerService';
import {
  collectOptionalWave19bVolumeSignals,
  collectVolumeCharacterGrowth,
  normalizeScope,
} from './volumeRetrospectiveLegacy';
export {
  getVolumeRetrospectiveFromMacroDb,
  loadNextVolumeOpeningContext,
  loadNextVolumeRetrospectiveHandoffForProject,
  updateVolumeRetrospectiveNotesInMacroDb,
} from './volumeRetrospectiveHandoff';

export interface CharacterGrowthSummary {
  readonly subjectKey: string;
  readonly subjectName: string;
  readonly predicate: string;
  readonly fromValue: string | null;
  readonly toValue: string;
  readonly chapterId: string | null;
}
export interface VolumePromiseFulfillmentSummary {
  readonly total: number;
  readonly resolved: number;
  readonly open: number;
  readonly overdue: number;
  readonly abandoned: number;
  readonly fulfillmentRate: number;
}
export type VolumePacingCode =
  'volume.retrospective.pacing.empty' | 'volume.retrospective.pacing.summary';
export interface VolumePacingSummary {
  readonly chapterCount: number;
  readonly totalWordCount: number;
  readonly avgWordCountPerChapter: number;
  readonly minWordCount: number;
  readonly maxWordCount: number;
  readonly unresolvedThreadCount: number;
  readonly pacingCode: VolumePacingCode;
  readonly pacingParams: Readonly<{
    chapterCount: number;
    avgWordCountPerChapter: number;
    minWordCount: number;
    maxWordCount: number;
    unresolvedThreadCount: number;
  }>;
  readonly pacingNote: string;
}
export interface VolumeBoxScriptBudgetSummary {
  readonly volumePhilosophyMix?: string;
  readonly dipBeforeRise?: string;
  readonly heavyFocusSceneIds: readonly string[];
  readonly functionalSummaryNotes?: string;
  readonly castCapacityMax?: number;
  readonly completionNote: string;
}
export interface VolumeProseDriftDigest {
  readonly chaptersEvaluated: readonly string[];
  readonly avgBurstinessCv: number;
  readonly avgMtld: number;
  readonly avgPurpleProseRisk: number;
  readonly summaryNote: string;
}
export interface VolumeOrganicElevationItem {
  readonly id: string;
  readonly summary: string;
  readonly reason: string;
  readonly relatedEpisodeId?: string;
}

export interface VolumeRetrospectivePayload {
  readonly volumeId: string;
  readonly volumeIndex: number;
  readonly volumeTitle: string;
  readonly startChapterOrder: number;
  readonly endChapterOrder: number;
  readonly unresolvedForeshadows: readonly ForeshadowItemRecord[];
  readonly unresolvedInfoGaps: readonly ForeshadowItemRecord[];
  readonly characterGrowth: readonly CharacterGrowthSummary[];
  readonly promiseFulfillment: VolumePromiseFulfillmentSummary;
  readonly pacing: VolumePacingSummary;
  readonly authorHighlights: readonly string[];
  readonly nextVolumeMandates: readonly string[];
  readonly boxScriptBudgetSummary?: VolumeBoxScriptBudgetSummary;
  readonly proseDriftDigest?: VolumeProseDriftDigest;
  readonly organicElevations?: readonly VolumeOrganicElevationItem[];
}

export interface VolumeRetrospectiveRecord {
  readonly retroId: string;
  readonly projectId: string;
  readonly volumeId: string;
  readonly volumeIndex: number;
  readonly startChapterOrder: number;
  readonly endChapterOrder: number;
  readonly ratingScope: RatingScope;
  readonly payload: VolumeRetrospectivePayload;
  readonly handoffPrompt: string;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}
export interface BuildVolumeRetrospectiveInput {
  readonly projectId: string;
  readonly volumeId: string;
  readonly volumeIndex: number;
  readonly volumeTitle?: string;
  readonly startChapterOrder: number;
  readonly endChapterOrder: number;
  readonly chapterOrder: readonly string[];
  readonly authorHighlights?: readonly string[];
  readonly nextVolumeMandates?: readonly string[];
  readonly projectPath?: string;
  readonly chapterBodyWordCounts?: Readonly<Record<string, number>>;
  readonly chapterMarkdownById?: Readonly<Record<string, string>>;
  readonly boxScriptBudgetSummary?: VolumeBoxScriptBudgetSummary;
  readonly proseDriftDigest?: VolumeProseDriftDigest;
  readonly organicElevations?: readonly VolumeOrganicElevationItem[];
  readonly targetTrack?: EffectiveRatingTrack;
  readonly ratingScope?: RatingScope;
  readonly nowMs?: number;
}
export interface NextVolumeOpeningContext {
  readonly sourceVolumeId: string;
  readonly sourceVolumeIndex: number;
  readonly targetVolumeIndex: number;
  readonly ratingScope: RatingScope;
  readonly carryOverForeshadowIds: readonly string[];
  readonly carryOverInfoGapIds: readonly string[];
  readonly handoffPrompt: string;
  readonly payload: VolumeRetrospectivePayload;
}

const RAW_VOLUME_ID_RE = /^vol(?:ume)?[-_]\d+$/i;

function resolveCustomVolumeTitle(rawTitle: string | undefined): string {
  const trimmed = rawTitle?.trim();
  return trimmed && !RAW_VOLUME_ID_RE.test(trimmed) ? trimmed : '';
}

export function computeVolumeBodyWordCount(rawMarkdown: string): number {
  return stripLeadingFrontmatter(rawMarkdown).replace(/\s+/g, '').length;
}

function resolveVolumeArchiveBodyWordCount(
  archive: { readonly chapterId: string; readonly wordCount: number },
  input: Pick<BuildVolumeRetrospectiveInput, 'chapterBodyWordCounts' | 'chapterMarkdownById'>,
): number {
  const overrideCount = input.chapterBodyWordCounts?.[archive.chapterId];
  if (typeof overrideCount === 'number' && Number.isFinite(overrideCount) && overrideCount >= 0) {
    return Math.round(overrideCount);
  }
  const markdown = input.chapterMarkdownById?.[archive.chapterId];
  if (typeof markdown === 'string') return computeVolumeBodyWordCount(markdown);
  return Math.max(0, archive.wordCount);
}

/** Builds a volume retrospective delegated to L5 `buildSovereignHandoffPacket` and persisted in `project_macro_reviews`. */
export function buildVolumeRetrospective(
  db: Database.Database,
  input: BuildVolumeRetrospectiveInput,
): VolumeRetrospectiveRecord {
  const now = input.nowMs ?? Date.now();
  const allowedScopes = resolveAllowedRatingScopes(input);
  const persistScope: RatingScope = allowedScopes.includes('adult_only')
    ? normalizeScope(input.ratingScope)
    : 'general';
  const relevant = listForeshadowItems(db, {
    projectId: input.projectId,
    chapterTimeHorizon: input.endChapterOrder,
    targetTrack: input.targetTrack,
    ratingScope: persistScope,
  }).filter(
    (i) =>
      i.volumeId === input.volumeId ||
      (i.plantedChapterOrder >= input.startChapterOrder &&
        i.plantedChapterOrder <= input.endChapterOrder) ||
      (i.status !== 'resolved' && i.status !== 'abandoned'),
  );

  let resolved = 0;
  let open = 0;
  let overdue = 0;
  let abandoned = 0;
  const unresolvedForeshadows: ForeshadowItemRecord[] = [];
  const unresolvedInfoGaps: ForeshadowItemRecord[] = [];
  for (const item of relevant) {
    if (item.status === 'resolved') resolved += 1;
    else if (item.status === 'abandoned') abandoned += 1;
    else {
      open += 1;
      if (
        item.status === 'overdue' ||
        (item.deadlineChapterOrder !== null && item.deadlineChapterOrder <= input.endChapterOrder)
      )
        overdue += 1;
      (item.kind === 'info_gap' ? unresolvedInfoGaps : unresolvedForeshadows).push(item);
    }
  }
  const effectiveTotal = Math.max(0, relevant.length - abandoned);
  const fulfillmentRate = effectiveTotal > 0 ? Number((resolved / effectiveTotal).toFixed(4)) : 1;
  const archives = listChapterArchives(db, {
    projectId: input.projectId,
    chapterTimeHorizon: input.endChapterOrder,
    targetTrack: input.targetTrack,
    ratingScope: persistScope,
  }).filter(
    (a) =>
      a.volumeId === input.volumeId ||
      (a.chapterOrder >= input.startChapterOrder && a.chapterOrder <= input.endChapterOrder),
  );
  const wordCounts = archives.map((a) => resolveVolumeArchiveBodyWordCount(a, input));
  const totalWordCount = wordCounts.reduce((a, b) => a + b, 0);
  const chapterCount = archives.length;
  const avgWordCountPerChapter = chapterCount > 0 ? Math.round(totalWordCount / chapterCount) : 0;
  const minWordCount = wordCounts.length > 0 ? Math.min(...wordCounts) : 0;
  const maxWordCount = wordCounts.length > 0 ? Math.max(...wordCounts) : 0;
  const unresolvedThreadCount = unresolvedForeshadows.length + unresolvedInfoGaps.length;
  const pacingCode: VolumePacingCode =
    chapterCount === 0
      ? 'volume.retrospective.pacing.empty'
      : 'volume.retrospective.pacing.summary';
  const pacingParams = {
    chapterCount,
    avgWordCountPerChapter,
    minWordCount,
    maxWordCount,
    unresolvedThreadCount,
  };
  const characterGrowth = collectVolumeCharacterGrowth(db, {
    projectId: input.projectId,
    chapterOrder: input.chapterOrder,
    startChapterOrder: input.startChapterOrder,
    endChapterOrder: input.endChapterOrder,
    allowedScopes,
  });
  const extra = collectOptionalWave19bVolumeSignals(input);
  const volumeTitle = resolveCustomVolumeTitle(input.volumeTitle);

  const mapStatus = (
    s: ForeshadowItemRecord['status'],
  ): 'open' | 'resolved' | 'overdue' | 'abandoned' =>
    s === 'resolved' || s === 'overdue' || s === 'abandoned' ? s : 'open';
  const { handoff, volumeRetrospectiveHandoffMarkdown: rawHandoffMarkdown } =
    buildSovereignHandoffPacket({
      scopeLevel: 'volume',
      targetId: input.volumeId,
      targetTitle: volumeTitle || undefined,
      volumeIndex: input.volumeIndex,
      startChapterOrder: input.startChapterOrder,
      endChapterOrder: input.endChapterOrder,
      layer1: {
        chapterCount,
        craftRatio: 1,
        indulgentRatio: 0,
        coldCraftStreak: 0,
        findings: [],
        metrics: { pacingCode, avgWordCountPerChapter, unresolvedThreadCount, fulfillmentRate },
      },
      volumeLedger: {
        promiseFulfillment: {
          total: relevant.length,
          resolved,
          open,
          overdue,
          abandoned,
          fulfillmentRate,
        },
        pacingCode,
        pacingParams,
        characterArcs: characterGrowth.map((g) => ({
          entityId: g.subjectKey,
          name: g.subjectName,
          predicate: g.predicate,
          fromValue: g.fromValue,
          toValue: g.toValue,
          chapterId: g.chapterId,
        })),
        unresolvedForeshadows: unresolvedForeshadows.map((f) => ({
          itemId: f.itemId,
          title: f.title,
          kind:
            f.kind === 'info_gap' ? 'info_gap' : f.kind === 'promise' ? 'promise' : 'foreshadow',
          status: mapStatus(f.status),
          plantedOrder: f.plantedChapterOrder,
          deadlineOrder: f.deadlineChapterOrder,
          summary: f.summary,
          ratingScope: f.ratingScope,
        })),
        unresolvedInfoGaps: unresolvedInfoGaps.map((f) => ({
          itemId: f.itemId,
          title: f.title,
          kind: 'info_gap',
          status: mapStatus(f.status),
          plantedOrder: f.plantedChapterOrder,
          deadlineOrder: f.deadlineChapterOrder,
          summary: f.summary,
          ratingScope: f.ratingScope,
        })),
      },
      authorHighlights: input.authorHighlights,
      approvedMandates: input.nextVolumeMandates,
    });
  // Without a custom volume title, keep volume="" so UI uses locale-aware handoffHeaderNoTitle
  // instead of duplicating "第 1 卷「第 1 卷」" or leaking bare IDs / hardcoded Chinese.
  const volumeRetrospectiveHandoffMarkdown = volumeTitle
    ? rawHandoffMarkdown
    : rawHandoffMarkdown.replace(
        /^(\[volume_retrospective_handoff\s+)volume="[^"]*"\s*/i,
        '$1volume="" ',
      );

  const payload: VolumeRetrospectivePayload = {
    volumeId: input.volumeId,
    volumeIndex: input.volumeIndex,
    volumeTitle,
    startChapterOrder: input.startChapterOrder,
    endChapterOrder: input.endChapterOrder,
    unresolvedForeshadows,
    unresolvedInfoGaps,
    characterGrowth,
    promiseFulfillment: {
      total: relevant.length,
      resolved,
      open,
      overdue,
      abandoned,
      fulfillmentRate,
    },
    pacing: {
      chapterCount,
      totalWordCount,
      avgWordCountPerChapter,
      minWordCount,
      maxWordCount,
      unresolvedThreadCount,
      pacingCode,
      pacingParams,
      pacingNote:
        chapterCount === 0
          ? 'chapters=0'
          : `chapters=${chapterCount} avgWords=${avgWordCountPerChapter} range=${minWordCount}-${maxWordCount} unresolvedThreads=${unresolvedThreadCount}`,
    },
    authorHighlights: [...(input.authorHighlights ?? [])],
    nextVolumeMandates: [...(input.nextVolumeMandates ?? [])],
    ...(extra.boxScriptBudgetSummary
      ? { boxScriptBudgetSummary: extra.boxScriptBudgetSummary }
      : {}),
    ...(extra.proseDriftDigest ? { proseDriftDigest: extra.proseDriftDigest } : {}),
    ...(extra.organicElevations?.length ? { organicElevations: extra.organicElevations } : {}),
  };

  const handoffFacts: MacroAutoFact[] = [
    {
      id: 'volume_retrospective_handoff',
      code: 'volume_retrospective_handoff',
      chapterIds: [],
      params: { volumeId: input.volumeId, volumeIndex: input.volumeIndex },
      summary: volumeRetrospectiveHandoffMarkdown,
    },
    ...handoff.autoFacts,
  ];
  const sha = createHash('sha256')
    .update(
      `vol:${input.volumeId}:${input.chapterOrder.join(',')}:${JSON.stringify(payload.promiseFulfillment)}`,
      'utf8',
    )
    .digest('hex');

  const saved = db.transaction(() => {
    const rec = upsertMacroReview(db, {
      projectId: input.projectId,
      scopeLevel: 'volume',
      targetId: input.volumeId,
      milestoneIncluded: false,
      startChapterOrder: input.startChapterOrder,
      endChapterOrder: input.endChapterOrder,
      chapterSetSha256: sha,
      ratingScope: persistScope,
      status: 'layer1_ready',
      stale: false,
      layer1Json: JSON.stringify({
        volumeIndex: input.volumeIndex,
        chapterCount,
        craftRatio: 1,
        indulgentRatio: 0,
        coldCraftStreak: 0,
        findings: [],
        metrics: { pacingCode, avgWordCountPerChapter, unresolvedThreadCount, fulfillmentRate },
        legacyPayload: payload,
        handoffPrompt: volumeRetrospectiveHandoffMarkdown,
      }),
      handoffReadonlyFactsJson: JSON.stringify(handoffFacts),
      handoffPendingMandatesJson: JSON.stringify(handoff.proposedMandates),
      authorHighlightsJson: JSON.stringify(payload.authorHighlights),
      approvedMandatesJson: JSON.stringify(payload.nextVolumeMandates),
      nowMs: now,
    });
    appendLedgerEvent(db, {
      projectId: input.projectId,
      entityKind: 'volume_retrospective',
      entityId: rec.reviewId,
      chapterOrder: input.endChapterOrder,
      actor: 'system',
      opType: 'volume_retrospective.build',
      ratingScope: persistScope,
      payload: {
        volumeId: input.volumeId,
        volumeIndex: input.volumeIndex,
        unresolvedThreadCount,
        fulfillmentRate,
      },
      createdAtMs: now,
    });
    return rec;
  })();

  return {
    retroId: saved.reviewId,
    projectId: saved.projectId,
    volumeId: input.volumeId,
    volumeIndex: input.volumeIndex,
    startChapterOrder: saved.startChapterOrder,
    endChapterOrder: saved.endChapterOrder,
    ratingScope: persistScope,
    payload,
    handoffPrompt: volumeRetrospectiveHandoffMarkdown,
    createdAtMs: saved.createdAtMs,
    updatedAtMs: saved.updatedAtMs,
  };
}
