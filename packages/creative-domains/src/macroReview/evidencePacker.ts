import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  COLD_CRAFT_STREAK_WARNING_THRESHOLD,
  MACRO_RETCON_MIN_FOLLOWING_CHAPTERS,
  stripLeadingFrontmatter,
  type AuthorPulse,
  type ChapterWorkMode,
  type MacroIssueCode,
  type MacroIssueFinding,
  type MacroIssueSeverity,
  type MacroReviewLayer1Summary,
  type MacroReviewScopeLevel,
  type RatingScopeTag,
} from '@closure/shared-contracts';
import { stripRestrictedTextBlocks } from '@closure/shell-core/core/restrictedBlockSanitizer';
import type { CrossUnitBeatCluster } from '@closure/storage-engine';
import {
  detectBeatMonotonyFindings,
  detectCharacterFindings,
  detectStyleAndDepictionFindings,
  detectWorldAndPromiseFindings,
} from './evidencePackerDetectors';

export interface MacroConflictStructure {
  readonly opener?: string;
  readonly obstacle?: string;
  readonly solution?: string;
  readonly landing?: string;
}
export interface MacroChapterStyleMetrics {
  readonly burstinessCv?: number;
  readonly mtld?: number;
  readonly purpleProseRisk?: number;
}
export interface MacroChapterInput {
  readonly chapterId: string;
  readonly order: number;
  readonly title?: string;
  readonly text: string;
  readonly wordCount?: number;
  readonly unitId?: string;
  readonly volumeId?: string;
  readonly volumeIndex?: number;
  readonly workMode?: ChapterWorkMode;
  readonly authorPulse?: AuthorPulse;
  readonly isAdultOnly?: boolean;
  readonly isVolumeClimax?: boolean;
  readonly isVolumeEnd?: boolean;
  readonly conflictPattern?: MacroConflictStructure;
  readonly inStoryDaysElapsed?: number;
  readonly majorEventCount?: number;
  readonly styleMetrics?: MacroChapterStyleMetrics;
}
export interface MacroCharacterSignalInput {
  readonly entityId: string;
  readonly name: string;
  readonly aliases?: readonly string[];
  readonly revealLayer?: number;
  readonly revealStagnantChapters?: number;
  readonly autonomousDecisions?: number;
  readonly expositionLines?: number;
  readonly relationshipChanges?: number;
  readonly stateTransitions?: ReadonlyArray<{
    readonly predicate: string;
    readonly fromValue: string | null;
    readonly toValue: string;
    readonly chapterId: string | null;
  }>;
}
export interface MacroPromiseSignalInput {
  readonly itemId: string;
  readonly title: string;
  readonly kind: 'foreshadow' | 'info_gap' | 'promise';
  readonly status: 'open' | 'resolved' | 'overdue' | 'abandoned';
  readonly plantedOrder: number;
  readonly deadlineOrder?: number | null;
  readonly lastAdvancedOrder?: number;
  readonly readerKnownOrder?: number;
  readonly protagonistLearnedOrder?: number;
  readonly summary?: string;
  readonly ratingScope?: RatingScopeTag;
}
export interface MacroDepictionExposurePoint {
  readonly chapterId: string;
  readonly order: number;
  readonly entityId: string;
  readonly facetId: string;
  readonly facetKind: string;
  readonly excerpt?: string;
}
export interface MacroLedgerSignals {
  readonly db?: Database.Database;
  readonly monotonyVectorConfig?: {
    readonly modelSig: string;
    readonly embeddingDim: number;
    readonly generationId?: number;
    readonly minCosine?: number;
  };
  readonly powerCostAxis?: ReadonlyArray<{
    readonly chapterId: string;
    readonly order: number;
    readonly threatLevel?: number;
    readonly costPaid?: number;
    readonly scarceResourceCount?: number;
    readonly isDepleted?: boolean;
  }>;
  readonly characters?: readonly MacroCharacterSignalInput[];
  readonly worldEvents?: ReadonlyArray<{
    readonly eventId: string;
    readonly title: string;
    readonly chapterId: string;
    readonly order: number;
    readonly aftermathMentions: number;
  }>;
  readonly settingAssets?: ReadonlyArray<{
    readonly assetId: string;
    readonly name: string;
    readonly weight?: number;
    readonly volumeMentions: number;
  }>;
  readonly promises?: readonly MacroPromiseSignalInput[];
  readonly depictionExposures?: readonly MacroDepictionExposurePoint[];
  readonly volumeSettlementSignals?: {
    readonly nextVolumeHookIgnited?: boolean;
    readonly commitmentCount?: number;
    readonly commitmentFulfilledCount?: number;
  };
  readonly authorPlans?: {
    readonly outlineNotes?: readonly string[];
    readonly secretPlans?: readonly string[];
  };
}
export interface PackMacroEvidenceInput {
  readonly projectId: string;
  readonly scopeLevel: MacroReviewScopeLevel;
  readonly targetId: string;
  readonly chapters: readonly MacroChapterInput[];
  readonly allowAdult: boolean;
  readonly adultChapterIds?: readonly string[];
  readonly povKind?: 'author' | 'reader' | 'character';
  readonly horizonMaxOrdinal?: number;
  readonly latestBookChapterOrder?: number;
  readonly signals?: MacroLedgerSignals;
}
export interface CharacterVoiceDialoguePack {
  readonly entityId: string;
  readonly name: string;
  readonly earlyDialogues: string[];
  readonly lateDialogues: string[];
  readonly earlyAvgLen: number;
  readonly lateAvgLen: number;
  readonly lengthVariance: number;
  readonly vocabRichness: number;
}
export interface MacroAiClicheHeatEntry {
  readonly ngram: string;
  readonly totalCount: number;
  readonly chapterIds: string[];
}
export interface MacroVolumeLedgerDigest {
  readonly promiseFulfillment: {
    readonly total: number;
    readonly resolved: number;
    readonly open: number;
    readonly overdue: number;
    readonly abandoned: number;
    readonly fulfillmentRate: number;
  };
  readonly pacingCode: 'volume.retrospective.pacing.empty' | 'volume.retrospective.pacing.summary';
  readonly pacingParams: {
    readonly chapterCount: number;
    readonly avgWordCountPerChapter: number;
    readonly minWordCount: number;
    readonly maxWordCount: number;
    readonly unresolvedThreadCount: number;
  };
  readonly characterArcs: Array<{
    readonly entityId: string;
    readonly name: string;
    readonly predicate: string;
    readonly fromValue: string | null;
    readonly toValue: string;
    readonly chapterId: string | null;
  }>;
  readonly unresolvedForeshadows: MacroPromiseSignalInput[];
  readonly unresolvedInfoGaps: MacroPromiseSignalInput[];
}
export interface MacroEvidencePack {
  readonly visibleChapters: MacroChapterInput[];
  readonly chapterSetSha256: string;
  readonly startChapterOrder: number;
  readonly endChapterOrder: number;
  readonly layer1: MacroReviewLayer1Summary;
  readonly beatClusters: CrossUnitBeatCluster[];
  readonly conflictComparisons: Array<{ chapterId: string; unitId: string; signature: string }>;
  readonly characterVoices: CharacterVoiceDialoguePack[];
  readonly aiClicheHeatmap: MacroAiClicheHeatEntry[];
  readonly volumeLedger: MacroVolumeLedgerDigest;
  readonly authorPlansStripped: boolean;
}

export const sanitizeMacroChapterText = (
  raw: string,
  opts: { readonly allowAdult: boolean; readonly povKind: 'author' | 'reader' | 'character' },
): string =>
  stripRestrictedTextBlocks(raw, {
    stripAuthorOnly: opts.povKind !== 'author',
    stripAdultOnly: !opts.allowAdult,
  });

export function filterVisibleMacroChapters(
  chapters: readonly MacroChapterInput[],
  opts: {
    readonly allowAdult: boolean;
    readonly adultChapterIds?: readonly string[];
    readonly povKind?: 'author' | 'reader' | 'character';
    readonly horizonMaxOrdinal?: number;
  },
): MacroChapterInput[] {
  const adultSet = new Set(opts.adultChapterIds ?? []);
  const povKind = opts.povKind ?? 'author';
  return chapters
    .filter(
      (ch) =>
        (opts.allowAdult || (!ch.isAdultOnly && !adultSet.has(ch.chapterId))) &&
        (typeof opts.horizonMaxOrdinal !== 'number' || ch.order <= opts.horizonMaxOrdinal),
    )
    .sort((a, b) => a.order - b.order || a.chapterId.localeCompare(b.chapterId))
    .map((ch) => ({
      ...ch,
      text: sanitizeMacroChapterText(ch.text, { allowAdult: opts.allowAdult, povKind }),
    }));
}

export function computeChapterSetSha256(chapters: readonly MacroChapterInput[]): string {
  const hash = createHash('sha256');
  for (const ch of chapters)
    hash.update(`${ch.chapterId}:${ch.order}:${ch.text.length}:${ch.text}\0`, 'utf8');
  return hash.digest('hex');
}

/** Layer 1 pure 0-LLM macro evidence packer covering all 8+1 pathologies + absorbed volume ledger. */
export function packMacroReviewEvidence(input: PackMacroEvidenceInput): MacroEvidencePack {
  const povKind = input.povKind ?? 'author';
  const rawLenByChapterId = new Map(input.chapters.map((c) => [c.chapterId, c.text.length]));
  const visibleChapters = filterVisibleMacroChapters(input.chapters, {
    allowAdult: input.allowAdult,
    adultChapterIds: input.adultChapterIds,
    povKind,
    horizonMaxOrdinal: input.horizonMaxOrdinal,
  });
  const chapterSetSha256 = computeChapterSetSha256(visibleChapters);
  const startOrder = visibleChapters[0]?.order ?? 0;
  const endOrder = visibleChapters[visibleChapters.length - 1]?.order ?? 0;
  const latestOrder = Math.max(endOrder, input.latestBookChapterOrder ?? endOrder);
  const orderById = new Map(visibleChapters.map((c) => [c.chapterId, c.order]));
  const tail2Ids = visibleChapters.slice(-2).map((c) => c.chapterId);
  const tail3Ids = visibleChapters.slice(-3).map((c) => c.chapterId);
  const findings: MacroIssueFinding[] = [];
  const pushFinding = (
    issueCode: MacroIssueCode,
    severity: MacroIssueSeverity,
    chapterIds: string[],
    params: Record<string, string | number | boolean>,
    extra?: { entityIds?: string[]; evidenceExcerpts?: string[] },
  ): void => {
    const maxOrd = chapterIds.reduce(
      (m, id) => Math.max(m, orderById.get(id) ?? startOrder),
      startOrder,
    );
    const downstream = Math.max(0, latestOrder - maxOrd);
    findings.push({
      id: `l1_${issueCode}_${findings.length + 1}`,
      issueCode,
      severity,
      chapterIds,
      ...(extra?.entityIds?.length ? { entityIds: extra.entityIds } : {}),
      params: { ...params, downstreamChapters: downstream },
      ...(extra?.evidenceExcerpts?.length
        ? { evidenceExcerpts: extra.evidenceExcerpts.slice(0, 8) }
        : {}),
      retconBridgeRecommended: downstream >= MACRO_RETCON_MIN_FOLLOWING_CHAPTERS,
    });
  };

  const { beatClusters, conflictComparisons } = detectBeatMonotonyFindings(
    input,
    visibleChapters,
    pushFinding,
  );
  const powerAxis = (input.signals?.powerCostAxis ?? []).filter((p) => orderById.has(p.chapterId));
  if (powerAxis.length >= 4) {
    const mid = Math.floor(powerAxis.length / 2);
    const early = powerAxis.slice(0, mid);
    const late = powerAxis.slice(mid);
    const avg = (
      arr: typeof powerAxis,
      pick: (x: (typeof powerAxis)[number]) => number | undefined,
    ): number => {
      const vals = arr.map(pick).filter((v): v is number => typeof v === 'number');
      return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : 0;
    };
    const [eThreat, lThreat, eCost, lCost, eRes, lRes] = [
      avg(early, (x) => x.threatLevel),
      avg(late, (x) => x.threatLevel),
      avg(early, (x) => x.costPaid),
      avg(late, (x) => x.costPaid),
      avg(early, (x) => x.scarceResourceCount),
      avg(late, (x) => x.scarceResourceCount),
    ];
    if (eThreat > 0 && lThreat >= eThreat * 1.5 && eCost > 0 && lCost <= eCost * 0.6)
      pushFinding(
        'power_cost_inflation',
        'warning',
        late.map((x) => x.chapterId),
        {
          earlyThreat: Number(eThreat.toFixed(2)),
          lateThreat: Number(lThreat.toFixed(2)),
          earlyCost: Number(eCost.toFixed(2)),
          lateCost: Number(lCost.toFixed(2)),
        },
      );
    if (eRes > 0 && lRes >= eRes * 2 && !powerAxis.some((x) => x.isDepleted === true))
      pushFinding(
        'resource_scarcity_evaporation',
        'warning',
        late.map((x) => x.chapterId),
        { earlyResourceAvg: Number(eRes.toFixed(2)), lateResourceAvg: Number(lRes.toFixed(2)) },
      );
  }
  const { characterVoices, characterArcs } = detectCharacterFindings(
    input,
    visibleChapters,
    orderById,
    tail3Ids,
    pushFinding,
  );
  const {
    visiblePromises,
    resolved,
    open,
    overdue,
    abandoned,
    unresolvedForeshadows,
    unresolvedInfoGaps,
  } = detectWorldAndPromiseFindings(input, visibleChapters, endOrder, tail2Ids, pushFinding);
  const aiClicheHeatmap = detectStyleAndDepictionFindings(
    input,
    visibleChapters,
    endOrder,
    pushFinding,
  );

  // 9. Absorbed volume ledger + volume settlement & post-volume sag + author flow cold streak
  const countMacroBodyChars = (raw: string): number =>
    stripLeadingFrontmatter(raw).replace(/\s+/g, '').length;
  const wordCounts = visibleChapters.map((c) => {
    const rawLen = rawLenByChapterId.get(c.chapterId) ?? c.text.length;
    return c.wordCount === undefined ||
      (c.text.length > 0 && (c.wordCount === c.text.length || c.wordCount === rawLen))
      ? countMacroBodyChars(c.text)
      : Math.max(0, c.wordCount);
  });
  const totalWordCount = wordCounts.reduce((a, b) => a + b, 0);
  const chapterCount = visibleChapters.length;
  const effectiveTotal = Math.max(0, visiblePromises.length - abandoned);
  const fulfillmentRate = effectiveTotal > 0 ? Number((resolved / effectiveTotal).toFixed(4)) : 1;
  const unresolvedThreadCount = unresolvedForeshadows.length + unresolvedInfoGaps.length;
  const volumeLedger: MacroVolumeLedgerDigest = {
    promiseFulfillment: {
      total: visiblePromises.length,
      resolved,
      open,
      overdue,
      abandoned,
      fulfillmentRate,
    },
    pacingCode:
      chapterCount === 0
        ? 'volume.retrospective.pacing.empty'
        : 'volume.retrospective.pacing.summary',
    pacingParams: {
      chapterCount,
      avgWordCountPerChapter: chapterCount > 0 ? Math.round(totalWordCount / chapterCount) : 0,
      minWordCount: wordCounts.length > 0 ? Math.min(...wordCounts) : 0,
      maxWordCount: wordCounts.length > 0 ? Math.max(...wordCounts) : 0,
      unresolvedThreadCount,
    },
    characterArcs,
    unresolvedForeshadows,
    unresolvedInfoGaps,
  };
  if (input.scopeLevel === 'volume') {
    const settle = input.signals?.volumeSettlementSignals;
    const commitRate =
      settle?.commitmentCount && settle.commitmentCount > 0
        ? (settle.commitmentFulfilledCount ?? 0) / settle.commitmentCount
        : 1;
    if ((effectiveTotal >= 2 && fulfillmentRate < 0.45) || commitRate < 0.5)
      pushFinding('volume_settlement_weak', 'warning', tail3Ids, {
        fulfillmentRate,
        commitmentFulfillmentRate: Number(commitRate.toFixed(2)),
      });
    if (settle?.nextVolumeHookIgnited === false)
      pushFinding('post_volume_sag_risk', 'warning', tail3Ids, { nextVolumeHookIgnited: false });
  }
  const craftCount = visibleChapters.filter((c) => (c.authorPulse ?? 'craft') === 'craft').length;
  const indulgentCount = visibleChapters.filter(
    (c) =>
      c.workMode === 'indulgent_essay' || c.authorPulse === 'fond' || c.authorPulse === 'obsessed',
  ).length;
  let coldCraftStreak = 0;
  for (let i = visibleChapters.length - 1; i >= 0; i -= 1) {
    if ((visibleChapters[i]!.authorPulse ?? 'craft') === 'craft') coldCraftStreak += 1;
    else break;
  }
  if (povKind === 'author' && coldCraftStreak >= COLD_CRAFT_STREAK_WARNING_THRESHOLD)
    pushFinding(
      'author_flow_cold_streak',
      'info',
      visibleChapters.slice(-coldCraftStreak).map((c) => c.chapterId),
      { coldCraftStreak },
    );

  return {
    visibleChapters,
    chapterSetSha256,
    startChapterOrder: startOrder,
    endChapterOrder: endOrder,
    layer1: {
      chapterCount,
      craftRatio: chapterCount ? Number((craftCount / chapterCount).toFixed(3)) : 0,
      indulgentRatio: chapterCount ? Number((indulgentCount / chapterCount).toFixed(3)) : 0,
      coldCraftStreak,
      findings,
      metrics: {
        pacingCode: volumeLedger.pacingCode,
        avgWordCountPerChapter: volumeLedger.pacingParams.avgWordCountPerChapter,
        unresolvedThreadCount,
        fulfillmentRate,
        beatClusterCount: beatClusters.length,
        aiClicheTopCount: aiClicheHeatmap[0]?.totalCount ?? 0,
        characterVoiceSampled: characterVoices.length,
      },
    },
    beatClusters,
    conflictComparisons,
    characterVoices,
    aiClicheHeatmap,
    volumeLedger,
    authorPlansStripped: povKind !== 'author',
  };
}
