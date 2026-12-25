import {
  resolveChapterAuthorialGovernance,
  resolveEffectiveAuthorTaboos,
  type AuthorObsessionItem,
  type AuthorTasteProfile,
  type ChapterAuthorialGovernance,
  type EmotionCurve,
  type EpisodeOutline,
  type ModelRef,
  type OutlinePhase,
  type ResolvedAuthorTaboo,
  type SceneGraph,
} from '@closure/shared-contracts';
import type { RunSnapshot } from '../contracts/run';
import { logger } from '../logger';
import { resolveEmotionPointsForTimeline } from '../tool/emotionTimelineResolver';
import { AUTHORIAL_GOVERNANCE_ARTIFACT_KEY } from './briefAuthorialInjector';
import type { ReviewArtifact } from './chapter-nodes';
import { getDepictionExposurePort, type DepictionExposureEntry } from './depictionExposurePort';
import { readAssetCardsForReview, readReviewReadContext } from './multiReviewAuditHelpers';
import { buildCrossChapterReviewerMemoryWindow } from './reviewerAcpBudget';
import type { ScreenwritingProseAuditResult } from './screenwritingProseAuditor';
import {
  applyAdjudicatorHardProofOverrides,
  buildBlindReviewAuthorialContextBlock,
  evaluateAntiTasteFindings,
  evaluateIndulgenceConcentrationNotice,
  evaluateInkAllocationInversion,
  isFreshnessOrIndulgenceFinding,
  partitionBlindFreshnessFindings,
  resolveAuthorPulseEmotionExemptions,
  type AdjudicatorHardProofOverrideDecision,
  type AntiTasteEvaluationResult,
  type AuthorialAdjudicatorCandidate,
  type BlindFreshnessPartitionResult,
} from './authorialReviewSignals';

export {
  applyAdjudicatorHardProofOverrides,
  buildBlindReviewAuthorialContextBlock,
  evaluateAntiTasteFindings,
  evaluateIndulgenceConcentrationNotice,
  evaluateInkAllocationInversion,
  isFreshnessOrIndulgenceFinding,
  partitionBlindFreshnessFindings,
  resolveAuthorPulseEmotionExemptions,
  type AdjudicatorHardProofOverrideDecision,
  type AntiTasteEvaluationResult,
  type AuthorialAdjudicatorCandidate,
  type BlindFreshnessPartitionResult,
};

export const AUTHORIAL_REVIEW_CONTEXT_ARTIFACT_KEY = 'authorial_review_context_block' as const;
export const REVIEWER_MEMORY_WINDOW_ARTIFACT_KEY = 'reviewer_memory_window_markdown' as const;
export const AUTHORIAL_ADJUDICATOR_CANDIDATES_KEY = 'authorial_adjudicator_candidates' as const;
export const ANTI_TASTE_BLOCK_COUNTS_KEY = 'anti_taste_block_counts' as const;
export const EMOTION_UNLANDED_EXEMPT_REFS_KEY = 'emotion_unlanded_exempt_ref_ids' as const;

const asRec = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

function collectChapterScopeRefs(run: RunSnapshot): {
  episodeId?: string;
  chapterId?: string;
  ep?: EpisodeOutline;
  episodes: EpisodeOutline[];
  sceneGraph?: SceneGraph;
  epSceneIds: Set<string>;
  scopeRefs: Set<string>;
} {
  const briefInput = asRec(run.artifacts['chapter_brief_input']);
  const episodeId =
    typeof briefInput?.episodeId === 'string' && briefInput.episodeId.trim()
      ? briefInput.episodeId.trim()
      : undefined;
  const chapterId =
    typeof briefInput?.chapterId === 'string' && briefInput.chapterId.trim()
      ? briefInput.chapterId.trim()
      : undefined;
  const episodes = Array.isArray(run.artifacts['episode_outlines'])
    ? (run.artifacts['episode_outlines'] as EpisodeOutline[])
    : [];
  const ep = episodeId ? episodes.find((e) => e.id === episodeId) : undefined;
  const sceneGraph = run.artifacts['scene_graph'] as SceneGraph | undefined;
  const epSceneIds = new Set(
    (sceneGraph?.nodes ?? [])
      .filter((n) => episodeId !== undefined && n.episodeId === episodeId)
      .map((n) => n.id),
  );
  const scopeRefs = new Set<string>([
    ...(episodeId ? [episodeId] : []),
    ...(chapterId ? [chapterId] : []),
    ...epSceneIds,
  ]);
  return { episodeId, chapterId, ep, episodes, sceneGraph, epSceneIds, scopeRefs };
}

/** Resolve active chapter governance for review nodes (bridge / indulgent / dual_climax). */
export function resolveChapterGovernanceForReview(run: RunSnapshot): ChapterAuthorialGovernance {
  const existing = run.artifacts[AUTHORIAL_GOVERNANCE_ARTIFACT_KEY] as
    | ChapterAuthorialGovernance
    | undefined;
  if (existing && typeof existing.workMode === 'string') return existing;
  const { episodeId, chapterId, ep, episodes, sceneGraph, epSceneIds } =
    collectChapterScopeRefs(run);
  const creativeBrief = asRec(run.artifacts['creative_brief']);
  const curve = run.artifacts['emotion_curve'] as EmotionCurve | undefined;
  let matchedPoint = curve?.points?.find(
    (p) =>
      (episodeId !== undefined && p.refId === episodeId) ||
      (chapterId !== undefined && p.refId === chapterId) ||
      epSceneIds.has(p.refId),
  );
  if (!matchedPoint && curve) {
    const phases = Array.isArray(run.artifacts['outline_phases'])
      ? (run.artifacts['outline_phases'] as Array<Pick<OutlinePhase, 'id'>>)
      : undefined;
    const resolved = resolveEmotionPointsForTimeline(curve, sceneGraph?.nodes, episodes, phases);
    if (ep && Number.isInteger(ep.index)) matchedPoint = resolved.byChapter.get(ep.index);
    if (!matchedPoint) {
      for (const sId of epSceneIds) {
        const hit = resolved.byNode.get(sId);
        if (hit) {
          matchedPoint = hit;
          break;
        }
      }
    }
  }
  return resolveChapterAuthorialGovernance({
    dramaticBudget: (
      ep as { dramaticBudget?: 'heavy_dramatize' | 'standard' | 'functional_summary' } | undefined
    )?.dramaticBudget,
    emotionPoint: matchedPoint,
    authorTasteProfile: asRec(creativeBrief?.author_taste_profile) as
      | AuthorTasteProfile
      | undefined,
    structureStrictness: creativeBrief?.structure_strictness as
      | 'commercial_tight'
      | 'balanced_organic'
      | 'literary_freeform'
      | undefined,
    freeformOverride:
      (ep as { freeform_override?: boolean } | undefined)?.freeform_override === true,
  });
}

function readTasteAndTaboos(
  run: RunSnapshot,
  allowAdult: boolean,
): { obsessions: AuthorObsessionItem[]; taboos: ResolvedAuthorTaboo[] } {
  const basis = asRec(asRec(run.artifacts['native_chapter_source_basis'])?.project);
  const creativeBrief = asRec(run.artifacts['creative_brief']) ?? asRec(basis?.creative_brief);
  const worldSetting = asRec(run.artifacts['world_setting']) ?? asRec(basis?.world_setting);
  const taste = asRec(creativeBrief?.author_taste_profile) as
    | Partial<AuthorTasteProfile>
    | undefined;
  return {
    obsessions: (Array.isArray(taste?.obsessions) ? taste.obsessions : []).filter(
      (o) => allowAdult || o.ratingScope !== 'adult_only',
    ),
    taboos: resolveEffectiveAuthorTaboos({
      creativeBrief: creativeBrief as Parameters<
        typeof resolveEffectiveAuthorTaboos
      >[0]['creativeBrief'],
      worldSetting: worldSetting as Parameters<
        typeof resolveEffectiveAuthorTaboos
      >[0]['worldSetting'],
      allowAdult,
    }),
  };
}

/** Read-only preparation of reviewer memory window + exposure query + blind authorial context. */
export async function prepareAuthorialReviewArtifacts(input: {
  run: RunSnapshot;
  draftText: string;
  allowAdult: boolean;
  modelRef?: Pick<ModelRef, 'keyId' | 'modelId'> & { protocol?: string };
  signal?: AbortSignal;
}) {
  const { run, draftText, allowAdult, modelRef, signal } = input;
  const briefInput = asRec(run.artifacts['chapter_brief_input']);
  const chapterId =
    (typeof briefInput?.chapterId === 'string' && briefInput.chapterId) ||
    String(asRec(run.artifacts['draft.initial'])?.chapterId ?? run.runId);
  const episodeId = typeof briefInput?.episodeId === 'string' ? briefInput.episodeId : undefined;
  const governance = resolveChapterGovernanceForReview(run);
  const { taboos } = readTasteAndTaboos(run, allowAdult);
  const { scopeRefs, ep } = collectChapterScopeRefs(run);
  const exemptRefs = Array.isArray(run.artifacts[EMOTION_UNLANDED_EXEMPT_REFS_KEY])
    ? (run.artifacts[EMOTION_UNLANDED_EXEMPT_REFS_KEY] as string[])
    : resolveAuthorPulseEmotionExemptions(
        run.artifacts['emotion_curve'] as EmotionCurve | undefined,
        scopeRefs,
      ).exemptRefIds;
  const readContext = readReviewReadContext(run.artifacts);
  const povKind: 'author' | 'reader' | 'character' =
    readContext?.pov.kind === 'character' || readContext?.pov.kind === 'reader'
      ? readContext.pov.kind
      : 'author';
  const toOneBased = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v + 1 : undefined;
  const horizonMaxOrdinal =
    readContext?.h.kind === 'chapter-bounded' ? toOneBased(readContext.h.targetOrdinal) : undefined;
  const targetChapterOrdinal =
    toOneBased(readContext?.target?.targetOrdinal) ?? toOneBased(ep?.index);
  const onStageEntityIds = readAssetCardsForReview(run.artifacts)
    .filter((c) => c.type === 'character' || c.type === 'prop')
    .map((c) => c.id)
    .slice(0, 24);
  const ratingScope = allowAdult ? 'adult_only' : 'general';
  const [mem, exp] = await Promise.all([
    buildCrossChapterReviewerMemoryWindow({
      run,
      projectPath: run.projectPath,
      chapterId,
      episodeId,
      draftText,
      onStageEntityIds,
      ratingScope,
      artifacts: run.artifacts,
      modelRef,
      readContext,
      signal,
    }),
    (async () => {
      const port = getDepictionExposurePort();
      if (!port || !run.projectPath) return null;
      try {
        return await port.queryChapterExposureContext({
          projectDir: run.projectPath,
          chapterId,
          onStageEntityIds,
          ratingScope,
          povKind,
          ...(horizonMaxOrdinal !== undefined ? { horizonMaxOrdinal } : {}),
          ...(targetChapterOrdinal !== undefined ? { targetChapterOrdinal } : {}),
        });
      } catch (err) {
        logger.warn(
          { err: err instanceof Error ? err.message : String(err) },
          'authorialReviewAdjudication: queryChapterExposureContext failed',
        );
        return null;
      }
    })(),
  ]);
  run.artifacts[REVIEWER_MEMORY_WINDOW_ARTIFACT_KEY] = mem.budget.memoryWindowMarkdown;
  run.artifacts[AUTHORIAL_REVIEW_CONTEXT_ARTIFACT_KEY] = buildBlindReviewAuthorialContextBlock({
    governance,
    taboos,
    exemptEmotionRefIds: exemptRefs,
  });
  return {
    governance,
    exposureEntries: exp?.entries ?? [],
    indulgenceRecentHits: exp?.indulgenceRecentHits ?? {},
    ...(typeof exp?.referenceOrdinal === 'number'
      ? { referenceOrdinal: exp.referenceOrdinal }
      : {}),
  };
}

/** Post-process merged dual review: bridge N/A, fading filter, adjudicator queue, anti-taste, concentration. */
export function postProcessReviewWithAuthorialAdjudication(input: {
  run: RunSnapshot;
  review: ReviewArtifact;
  auditorResult: ScreenwritingProseAuditResult | null;
  allowAdult: boolean;
  governance: ChapterAuthorialGovernance;
  exposureEntries: readonly DepictionExposureEntry[];
  indulgenceRecentHits: Record<string, number[]>;
  referenceOrdinal?: number;
  draftText?: string;
}): ReviewArtifact {
  const {
    run,
    review,
    auditorResult,
    allowAdult,
    governance,
    exposureEntries,
    indulgenceRecentHits,
  } = input;
  const { obsessions, taboos } = readTasteAndTaboos(run, allowAdult);
  const { scopeRefs, ep } = collectChapterScopeRefs(run);
  const chapterId =
    (typeof asRec(run.artifacts['chapter_brief_input'])?.chapterId === 'string' &&
      String(asRec(run.artifacts['chapter_brief_input'])!.chapterId)) ||
    run.runId;
  if (governance.workMode === 'compressed_bridge' && auditorResult?.verdict) {
    auditorResult.verdict.fiveSignals.goalAndObstacleHonor = 'na';
    auditorResult.verdict.fiveSignals.polarityTurnDelivered = 'na';
  }
  const exemptRefs = new Set<string>(
    Array.isArray(run.artifacts[EMOTION_UNLANDED_EXEMPT_REFS_KEY])
      ? (run.artifacts[EMOTION_UNLANDED_EXEMPT_REFS_KEY] as string[])
      : resolveAuthorPulseEmotionExemptions(
          run.artifacts['emotion_curve'] as EmotionCurve | undefined,
          scopeRefs,
        ).exemptRefIds,
  );
  if (exemptRefs.size > 0 || governance.workMode === 'compressed_bridge') {
    for (const dim of review.dimensions) {
      for (const f of dim.findings) {
        if (f.subClass?.trim() !== 'Emotion.unlanded' || f.severity === 'info') continue;
        if (
          governance.workMode === 'compressed_bridge' ||
          [...exemptRefs].some((r) => f.location.includes(r) || f.explanation.includes(r))
        ) {
          f.severity = 'info';
          f.explanation = `[authorPulse/过门豁免] ${f.explanation}`;
        }
      }
    }
  }
  const partition = partitionBlindFreshnessFindings({
    review,
    obsessions,
    exposureEntries,
    allowAdult,
  });
  if (partition.adjudicatorOverrideCandidates.length > 0)
    run.artifacts[AUTHORIAL_ADJUDICATOR_CANDIDATES_KEY] = partition.adjudicatorOverrideCandidates;
  else delete run.artifacts[AUTHORIAL_ADJUDICATOR_CANDIDATES_KEY];
  const draftText =
    typeof input.draftText === 'string'
      ? input.draftText
      : String(
          asRec(run.artifacts['draft.initial'])?.text ??
            asRec(run.artifacts['draft.final'])?.text ??
            asRec(run.artifacts['draft.revised'])?.text ??
            '',
        );
  if (governance.checkInkAllocationInverted && draftText.trim().length > 0) {
    const focusKeywords = [
      ...new Set(
        obsessions
          .filter(
            (o) =>
              o.confidence === 'author_confirmed' && (allowAdult || o.ratingScope !== 'adult_only'),
          )
          .flatMap((o) => [o.title, ...(o.anchorKeywords ?? [])])
          .map((k) => k.trim())
          .filter((k) => k.length >= 2),
      ),
    ];
    const inkCheck = evaluateInkAllocationInversion({ governance, draftText, focusKeywords });
    if (inkCheck.inverted && inkCheck.reason) {
      const sampleQuote =
        draftText
          .split(/\n+/)
          .map((p) => p.trim())
          .find((p) => p.length >= 20)
          ?.slice(0, 60) ?? draftText.trim().slice(0, 60);
      let proseDim = review.dimensions.find((d) => /prose|craft/i.test(d.name));
      if (!proseDim) {
        proseDim = { name: 'prose-craft', findings: [] };
        review.dimensions.push(proseDim);
      }
      proseDim.findings.push({
        subClass: 'ProseCraft.ink_allocation_inverted',
        severity: 'warn',
        quote: sampleQuote,
        location: '全文笔墨分布',
        explanation: inkCheck.reason,
      });
      review.reasons.push(`[笔墨倒挂提醒] ${inkCheck.reason}`);
    }
  }
  const antiTaste = evaluateAntiTasteFindings({
    review,
    chapterId,
    taboos,
    priorCounts: asRec(run.artifacts[ANTI_TASTE_BLOCK_COUNTS_KEY]) as
      | Record<string, number>
      | undefined,
  });
  run.artifacts[ANTI_TASTE_BLOCK_COUNTS_KEY] = antiTaste.updatedCounts;
  const readContext = readReviewReadContext(run.artifacts);
  const toOneBased = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v + 1 : undefined;
  const currentChapterOrdinal =
    typeof input.referenceOrdinal === 'number' &&
    Number.isInteger(input.referenceOrdinal) &&
    input.referenceOrdinal >= 1
      ? input.referenceOrdinal
      : (toOneBased(readContext?.target?.targetOrdinal) ??
        (readContext?.h.kind === 'chapter-bounded'
          ? toOneBased(readContext.h.targetOrdinal)
          : undefined) ??
        toOneBased(ep?.index));
  for (const notice of evaluateIndulgenceConcentrationNotice({
    obsessions,
    indulgenceRecentHits,
    allowAdult,
    currentChapterOrdinal,
  })) {
    review.reasons.push(`[偏爱浓度温和提示] ${notice}`);
  }
  return review;
}
