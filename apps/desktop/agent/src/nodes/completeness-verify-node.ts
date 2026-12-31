import {
  COMPLETENESS_VERIFY_CONTRACT,
  COMPLETENESS_VERIFY_RESULT_KEY,
  buildAppearanceGapStats,
  chapterReviewContext,
  collectAllStoryUnits,
  completenessVerifyResultSchema,
  computeCompletenessCandidates,
  pacingCurveSchema,
  resolveEpisodeUnitRef,
  type EmotionVerifyResult,
  type EpisodeOutlineForCompleteness,
  type GoldenOpeningCharacterCardInput,
  type PlotRulerBand,
  type SceneGraph,
  type StoryDecision,
  type StoryUnitForCompleteness,
  type StoryUnitTelemetryForMonotony,
  type StructureStrictness,
} from '@closure/shared-contracts';
import type { AgentNode, NodeResult } from '../contracts/run';
import { logger } from '../logger';
import {
  deriveWrittenEpisodeIds,
  filterPromiseRegistryForCompleteness,
  isValidPromiseRegistry,
  readCompletenessReadContext,
  readCreativeBrief,
  readEmotionCurve,
  readProjectTheme,
  resolveQualifiedWrittenEpisodes,
  trimText,
} from './completenessVerifyChecks';
import { isAbortError, type LlmNodeDeps } from './llm-node';
import {
  fetchAppearanceGapStatsViaTools,
  fetchEpisodeStoryTimeWindowsViaTool,
  fetchMentionLedgerRowsViaTool,
} from './mention-query';
import { artifactAsRecord, resolveEpisodeId, scalarOf } from './nodeArtifactHelpers';
import { resolveAnchorStoryTime } from './research-verifier';
import { runShortHorizonCausalGuard } from './shortHorizonCausalGuard';

/** Kept exported for downstream compatibility; 0-LLM pulse sensor invokes zero tools. */
export const COMPLETENESS_VERIFY_ALLOWED_TOOLS: readonly string[] = [];

/** Preserves node factory contract signature for existing chain assembly callers. */
export type CompletenessVerifyNodeDeps = Partial<LlmNodeDeps>;

/**
 * 0-LLM L1 light pulse sensor preserving `completeness-verify-node` contract, node ID,
 * and `completenessVerifyResultSchema` output while delegating cross-arc analysis to L2/L3.
 */
export function createCompletenessVerifyNode(_deps?: CompletenessVerifyNodeDeps): AgentNode {
  const nodeId = 'completeness-verify-node';
  return {
    contract: COMPLETENESS_VERIFY_CONTRACT,
    async run(input): Promise<NodeResult> {
      const { run } = input;
      const draft = artifactAsRecord(run, 'draft.initial');
      const draftText = scalarOf(draft?.text);
      const sceneGraph = run.artifacts['scene_graph'] as SceneGraph | undefined;
      const currentEpisodeId = resolveEpisodeId(run.artifacts['chapter_brief_input']);
      const emotionCurve = readEmotionCurve(run.artifacts['emotion_curve']);
      const rawEmoVerify = run.artifacts['emotion_verify_result'];
      const emotionVerifyResult =
        rawEmoVerify &&
        typeof rawEmoVerify === 'object' &&
        !Array.isArray(rawEmoVerify) &&
        Array.isArray((rawEmoVerify as { flags?: unknown }).flags)
          ? (rawEmoVerify as EmotionVerifyResult)
          : undefined;
      const promiseRegistry = isValidPromiseRegistry(run.artifacts['promise_registry'])
        ? run.artifacts['promise_registry']
        : undefined;
      const inputContext = chapterReviewContext(run.artifacts);
      const creativeBrief = readCreativeBrief(run.artifacts);
      const projectTheme = readProjectTheme(run.artifacts['project_theme']);
      const episodeOutlines = run.artifacts['episode_outlines'];
      const writtenEpisodes = deriveWrittenEpisodeIds(episodeOutlines, currentEpisodeId);
      const readContext = readCompletenessReadContext(run.artifacts);
      const { writtenEpisodeIds, horizonEpisodeIds, writtenChapterCoverage } =
        resolveQualifiedWrittenEpisodes({
          artifacts: run.artifacts,
          episodeOutlines,
          writtenEpisodes,
          readContext,
        });
      const filteredPromiseRegistry = filterPromiseRegistryForCompleteness({
        promiseRegistry,
        sceneGraph,
        currentEpisodeId,
        writtenEpisodeIds,
        horizonEpisodeIds,
        readContext,
      });

      const allowedVisible = new Set<string>(horizonEpisodeIds);
      if (currentEpisodeId) allowedVisible.add(currentEpisodeId);
      const visibleEpisodes: EpisodeOutlineForCompleteness[] | undefined =
        readContext?.h.kind === 'unavailable' || !Array.isArray(episodeOutlines)
          ? undefined
          : (episodeOutlines as Array<Record<string, unknown>>)
              .filter(
                (e) =>
                  typeof e?.id === 'string' &&
                  typeof e?.index === 'number' &&
                  allowedVisible.has(e.id),
              )
              .map((e) => ({
                id: e.id as string,
                index: e.index as number,
                ...(typeof e.title === 'string' ? { title: e.title } : {}),
                ...(resolveEpisodeUnitRef(e) ? { unit_ref: resolveEpisodeUnitRef(e) } : {}),
                ...(typeof e.freeform_override === 'boolean'
                  ? { freeform_override: e.freeform_override }
                  : {}),
                ...(typeof e.intentional_variance_reason === 'string'
                  ? { intentional_variance_reason: e.intentional_variance_reason }
                  : {}),
              }));

      const rawStrict = creativeBrief?.structure_strictness;
      const structureStrictness: StructureStrictness | undefined =
        rawStrict === 'commercial_tight' ||
        rawStrict === 'balanced_organic' ||
        rawStrict === 'literary_freeform'
          ? rawStrict
          : undefined;
      const currentEp = currentEpisodeId
        ? visibleEpisodes?.find((e) => e.id === currentEpisodeId)
        : undefined;
      const outlineV2 = run.artifacts['outline_v2'] as
        | { phases?: Array<Record<string, unknown>>; story_units?: Array<Record<string, unknown>> }
        | undefined;
      const allUnits = collectAllStoryUnits({
        phases: (Array.isArray(run.artifacts['outline_phases'])
          ? run.artifacts['outline_phases']
          : (outlineV2?.phases ?? [])) as ReadonlyArray<{
          id?: string;
          story_units?: ReadonlyArray<Record<string, unknown>>;
        }>,
        story_units: (Array.isArray(run.artifacts['story_units'])
          ? run.artifacts['story_units']
          : (outlineV2?.story_units ?? [])) as ReadonlyArray<Record<string, unknown>>,
      });
      const currentUnit = currentEp?.unit_ref
        ? allUnits.find((u) => u.id === currentEp.unit_ref)
        : undefined;
      const effectiveFreeform = Boolean(
        currentEp?.freeform_override || currentUnit?.freeform_override,
      );
      const effectiveVarianceReason =
        trimText(currentEp?.intentional_variance_reason) ??
        trimText(currentUnit?.intentional_variance_reason);

      let candidatesDegraded = false;
      let candidatesDegradationNote: string | undefined;
      let candidatesReport: Record<string, unknown> = {};
      try {
        const computed = computeCompletenessCandidates({
          growthCurveRaw: run.artifacts['growth_curve'],
          sceneGraph,
          emotionCurve,
          emotionVerifyResult,
          promiseRegistry: filteredPromiseRegistry,
          projectTheme,
          currentEpisodeId,
          writtenEpisodeIds,
          indexByEpisodeId: writtenEpisodes.indexById,
          ...(visibleEpisodes?.length ? { episodes: visibleEpisodes } : {}),
          ...(allUnits.length
            ? { storyUnits: allUnits as unknown as StoryUnitForCompleteness[] }
            : {}),
          ...(Array.isArray(run.artifacts['asset_cards'])
            ? { assetCards: run.artifacts['asset_cards'] as GoldenOpeningCharacterCardInput[] }
            : {}),
          ...(structureStrictness ? { structureStrictness } : {}),
          ...(effectiveFreeform ? { freeformOverride: true } : {}),
          ...(effectiveVarianceReason
            ? { intentionalVarianceReason: effectiveVarianceReason }
            : {}),
          ...(Array.isArray(run.artifacts['unit_telemetry'])
            ? { unitTelemetry: run.artifacts['unit_telemetry'] as StoryUnitTelemetryForMonotony[] }
            : {}),
        });
        candidatesDegraded = Boolean(computed.degraded);
        candidatesDegradationNote = computed.degradationNote;
        candidatesReport = { ...computed };
      } catch (err) {
        candidatesDegraded = true;
        candidatesDegradationNote = `L1 候选汇编异常：${err instanceof Error ? err.message : String(err)}`;
        logger.warn(
          { nodeId, err: candidatesDegradationNote },
          'completeness-verify-node.run: L1 compute threw -> degraded pulse',
        );
      }

      // Optional 0-LLM appearance gap telemetry (graceful, never blocks or calls LLM).
      const anchorStoryTime = resolveAnchorStoryTime(sceneGraph, currentEpisodeId);
      if (anchorStoryTime !== undefined) {
        try {
          const gapFace = await fetchAppearanceGapStatsViaTools(run.projectPath, anchorStoryTime);
          if (gapFace.stats.length > 0) candidatesReport.appearanceGaps = gapFace.stats;
          else if (gapFace.degradedReasons.length > 0) {
            candidatesReport.appearanceGapNote = `出场间隔统计不可用：${gapFace.degradedReasons.join('；')}`;
          }
        } catch (err) {
          if (isAbortError(err)) throw err;
          try {
            const mentions = await fetchMentionLedgerRowsViaTool(run.projectPath);
            const epIds = mentions ? [...new Set(mentions.map((r) => r.episodeId))] : [];
            const windows = await fetchEpisodeStoryTimeWindowsViaTool(run.projectPath, epIds);
            const stats = buildAppearanceGapStats(mentions ?? [], [], windows, anchorStoryTime);
            if (stats.length > 0) candidatesReport.appearanceGaps = stats;
          } catch (fbErr) {
            if (isAbortError(fbErr)) throw fbErr;
          }
        }
      }

      const pacingParsed = pacingCurveSchema.safeParse(run.artifacts['pacing_curve']);
      const guardResult = runShortHorizonCausalGuard({
        draftText,
        currentEpisodeId,
        episodes: visibleEpisodes,
        storyDecisions: Array.isArray(run.artifacts['story_decisions'])
          ? (run.artifacts['story_decisions'] as StoryDecision[])
          : undefined,
        promiseRegistry: filteredPromiseRegistry,
        sceneGraph,
        pacingPoints: pacingParsed.success ? pacingParsed.data.points : undefined,
        emotionCurve,
        emotionVerifyResult,
        readContext,
        structureStrictness,
        freeformOverride: effectiveFreeform,
        intentionalVarianceReason: effectiveVarianceReason,
      });

      const notes = [candidatesDegradationNote, ...inputContext.gaps].filter(Boolean);
      const artifact = completenessVerifyResultSchema.parse({
        findings: guardResult.findings,
        summary: guardResult.summary,
        degraded: candidatesDegraded || inputContext.gaps.length > 0,
        ...(notes.length > 0 ? { degradationNote: notes.join('; ') } : {}),
      });

      run.artifacts['completeness_pulse_telemetry'] = {
        mode: 'zero_llm_short_horizon_pulse',
        writtenEpisodeIds,
        writtenChapterCoverage,
        candidates: candidatesReport,
        shortHorizonGuard: {
          windowEpisodeIds: guardResult.windowEpisodeIds,
          decisionUnlandedCount: guardResult.decisionUnlandedCount,
          pacingMonotonyDetected: guardResult.pacingMonotonyDetected,
          skippedMonotonyByAuthorialExempt: guardResult.skippedMonotonyByAuthorialExempt,
        },
        plotRulerBandSample: undefined as PlotRulerBand | undefined,
      };

      return { stateKey: COMPLETENESS_VERIFY_RESULT_KEY, artifact };
    },
  };
}
