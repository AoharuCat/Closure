import {
  parseDirectorEmotion,
  parseDirectorInfoRelease,
  UNIFIED_RETRIEVAL_TOOL_IDS,
  type ChapterBrief,
  type ChapterChainProjectInput,
  type DirectorEmotionOutput,
  type EmotionCurve,
  type InfoReleaseMap,
  type SceneGraph,
  type SceneGraphAction,
} from '@closure/shared-contracts';
import { logger } from '../../logger';
import { recordStoryDeliveryReceiptBestEffort } from '../../runtime/finalContextInspector';
import {
  compileChapterStoryContext,
  resolveDirectorEffectiveEpisodeIds,
  selectDirectorChapterNodes,
} from '../../runtime/storyContextCompiler';
import { CHAIN_RUN_SENTINEL_NODE_ID, type ToolContext } from '../../types';
import { formatCompactPromptKv } from '../../utils/compactPromptKv';
import {
  formatAuditFindingsFromReview,
  formatCompletenessFeedback,
  formatEmotionVerifyFeedback,
  resolvePrevEpisodeFeedback,
} from './adjudicatorAndPrevFeedback';
import {
  buildDirectorBlueprintAuthorityContext,
  classifyChapterSceneBlueprintTier,
  isForbiddenSyntheticSceneId,
  parseDirectorScenePlanDirectives,
  type DirectorSceneBlueprintTier,
} from './directorBlueprintGate';
import {
  parseDirectorClimaxTwistPlan,
  type DirectorClimaxAndTwistPlan,
} from './directorClimaxPlan';
import {
  buildDirectorAtomicEdits,
  resolveAuthorInfoReleaseDecisions,
  resolveDirectorArcFeedback,
} from './directorDispatchHelpers';
import {
  mergeDirectorEmotionPoints,
  mergeDirectorEntries,
  summarizeSceneForDirector,
  type DirectorAtomicEditResult,
} from './directorEditsAndEnrichment';

export async function dispatchDirectorAndAuthorInfoRelease(
  episodeId: string,
  leaderBrief: ChapterBrief | undefined,
  initialArtifacts: Record<string, unknown>,
  ctx: ToolContext,
  autoApplyFlag: boolean,
  episodeOutlines: ChapterChainProjectInput['episode_outlines'],
  mountedEpisodeIds?: readonly string[],
): Promise<{
  infoReleaseMap: InfoReleaseMap | null;
  emotionCurve: EmotionCurve | null;
  atomicEdits: DirectorAtomicEditResult | null;
  storyDecisionPatch: unknown;
  decisionNote: string | null;
  climaxAndTwistPlan: DirectorClimaxAndTwistPlan | null;
  blueprintTier?: DirectorSceneBlueprintTier;
  scenePlanActions?: SceneGraphAction[];
  antiClicheBlacklist?: string[];
  sceneVoiceAndSensoryLens?: Record<string, unknown> | null;
} | null> {
  const skillExecutor = ctx.skillExecutor;
  if (!skillExecutor?.runAgentWithExplicitSystem) return null;
  ctx.emitChainEvent?.({
    type: 'chain-node-done',
    data: {
      nodeId: CHAIN_RUN_SENTINEL_NODE_ID,
      status: 'running',
      phaseLabel: 'prewrite-director',
    },
  });

  const sceneGraph = initialArtifacts['scene_graph'] as SceneGraph | undefined;
  const effectiveEpisodeIds = resolveDirectorEffectiveEpisodeIds(
    episodeId,
    mountedEpisodeIds,
    initialArtifacts,
  );
  const blueprintClassification = classifyChapterSceneBlueprintTier(
    sceneGraph,
    effectiveEpisodeIds,
    episodeOutlines,
  );
  const chapterNodes =
    blueprintClassification.chapterNodes.length > 0
      ? blueprintClassification.chapterNodes
      : selectDirectorChapterNodes(sceneGraph, effectiveEpisodeIds, episodeOutlines).filter(
          (n) => !isForbiddenSyntheticSceneId(n.id),
        );
  const chapterScenes = chapterNodes.map((n) => ({
    id: n.id,
    summary: summarizeSceneForDirector(n),
  }));
  const chapterSceneIds = new Set(chapterScenes.map((s) => s.id));
  const existingMap = initialArtifacts['info_release_map'] as InfoReleaseMap | undefined;
  const existingCurve = initialArtifacts['emotion_curve'] as EmotionCurve | undefined;
  const briefParamsObj: Record<string, string> = {};
  if (leaderBrief?.pov) briefParamsObj.pov = leaderBrief.pov;
  if (leaderBrief?.tone) briefParamsObj.tone = leaderBrief.tone;

  const prevFeedback = await resolvePrevEpisodeFeedback(
    episodeId,
    episodeOutlines,
    ctx.projectPath,
  );
  const compiledStoryCtx = compileChapterStoryContext({
    projectPath: ctx.projectPath,
    episodeId,
    mountedEpisodeIds: effectiveEpisodeIds,
    episodeOutlines,
    sceneGraph,
    initialArtifacts,
    leaderBrief,
  });
  recordStoryDeliveryReceiptBestEffort({
    sessionId: ctx.sessionId,
    projectPath: ctx.projectPath,
    turnId: `director:${episodeId}`,
    deliveryReceipt: compiledStoryCtx.deliveryReceipt,
  });

  const vars: Record<string, string> = {
    episodeId,
    chapterScenes: formatCompactPromptKv(chapterScenes),
    existingInfoRelease: formatCompactPromptKv(existingMap?.entries ?? []),
    existingEmotionCurve: formatCompactPromptKv(existingCurve?.points ?? []),
    briefGoal: leaderBrief?.goal ?? '',
    briefParams:
      Object.keys(briefParamsObj).length > 0 ? formatCompactPromptKv(briefParamsObj) : '',
    briefDoNotWrite: leaderBrief?.doNotWrite ?? '',
    briefEmotionTarget: leaderBrief?.emotionTarget
      ? formatCompactPromptKv(leaderBrief.emotionTarget)
      : '',
    autoApplyFlag: String(autoApplyFlag),
    emotionVerifyFeedback: formatEmotionVerifyFeedback(prevFeedback?.emotionVerifyFeedback),
    completenessFeedback: formatCompletenessFeedback(prevFeedback?.completenessFeedback),
    auditFindings: formatAuditFindingsFromReview(prevFeedback?.auditFindings),
    arcFeedback: resolveDirectorArcFeedback(prevFeedback, initialArtifacts),
    existingDecisions: formatCompactPromptKv(compiledStoryCtx.activeDecisions),
    spatialAndWorldSimContext: compiledStoryCtx.spatialAndWorldSimContext,
    writingRulesAndContract: compiledStoryCtx.writingRulesAndContractContext,
    climaxDirectiveContext: compiledStoryCtx.climaxDirectiveContext,
    blueprintAuthorityContext: buildDirectorBlueprintAuthorityContext({
      classification: blueprintClassification,
      episodeId,
      episodeOutlines,
      initialArtifacts,
      autoApplyFlag,
    }),
  };

  let directorContent: string;
  try {
    const result = await skillExecutor.runAgentWithExplicitSystem(
      ctx.sessionId,
      'director-agent',
      vars,
      {
        abort: ctx.abort,
        maxRounds: autoApplyFlag ? 6 : 4,
        ...(ctx.spawnDepth !== undefined ? { spawnDepth: ctx.spawnDepth } : {}),
        ...(ctx.emitChildEvent ? { emitChildEvent: ctx.emitChildEvent } : {}),
        allowedTools: autoApplyFlag
          ? [
              ...UNIFIED_RETRIEVAL_TOOL_IDS,
              'query_world_tables',
              'card_schema_read',
              'assess_visual_opportunities',
              'info_release_map_update',
              'emotion_curve_update',
            ]
          : [
              ...UNIFIED_RETRIEVAL_TOOL_IDS,
              'query_world_tables',
              'card_schema_read',
              'assess_visual_opportunities',
            ],
      },
    );
    directorContent = result.content;
  } catch (err) {
    logger.warn(
      { episodeId, err: err instanceof Error ? err.message : String(err) },
      'write_chapter: director dispatch failed → graceful skip info-release/emotion authoring',
    );
    return null;
  }

  const parsed = parseDirectorInfoRelease(directorContent);
  const validParsed = parsed.filter((entry) => chapterSceneIds.has(entry.sceneRef));
  if (validParsed.length < parsed.length) {
    logger.warn(
      {
        episodeId,
        droppedCount: parsed.length - validParsed.length,
        total: parsed.length,
        droppedSceneRefs: parsed
          .filter((e) => !chapterSceneIds.has(e.sceneRef))
          .map((e) => e.sceneRef),
      },
      'write_chapter: dropped Director entries with hallucinated sceneRef (not in chapter scenes)',
    );
  }
  let mergedMap: InfoReleaseMap | null = null;
  if (validParsed.length > 0) {
    mergedMap = mergeDirectorEntries(
      existingMap ?? { entries: [], version: 0, updatedBy: 'agent' },
      validParsed,
      episodeId,
    );
    initialArtifacts['info_release_map'] = mergedMap;
  }

  const emotionOutput: DirectorEmotionOutput = parseDirectorEmotion(directorContent);
  const validEmotionPoints = emotionOutput.emotionPoints.filter((p) =>
    chapterSceneIds.has(p.refId),
  );
  if (validEmotionPoints.length < emotionOutput.emotionPoints.length) {
    logger.warn(
      {
        episodeId,
        droppedEmotionCount: emotionOutput.emotionPoints.length - validEmotionPoints.length,
        total: emotionOutput.emotionPoints.length,
        droppedRefIds: emotionOutput.emotionPoints
          .filter((p) => !chapterSceneIds.has(p.refId))
          .map((p) => p.refId),
      },
      'write_chapter: dropped Director emotionPoints with hallucinated refId (not in chapter scenes)',
    );
  }
  let mergedCurve: EmotionCurve | null = null;
  if (validEmotionPoints.length > 0) {
    mergedCurve = mergeDirectorEmotionPoints(
      existingCurve ?? {
        unit: 'scene',
        points: [],
        emotional_promises: [],
        catharsis_points: [],
      },
      validEmotionPoints,
    );
    initialArtifacts['emotion_curve'] = mergedCurve;
  }
  if (emotionOutput.emotionTarget !== undefined) {
    initialArtifacts['director_emotion_target'] = emotionOutput.emotionTarget;
  }

  const atomicEdits = buildDirectorAtomicEdits({
    directorContent,
    episodeId,
    chapterSceneIds,
    initialArtifacts,
    episodeOutlines,
  });
  const { storyDecisionPatch, decisionNote } = await resolveAuthorInfoReleaseDecisions({
    directorContent,
    initialArtifacts,
    episodeId,
    autoApplyFlag,
    ctx,
  });
  const climaxAndTwistPlan = parseDirectorClimaxTwistPlan(directorContent);
  if (climaxAndTwistPlan !== undefined) {
    initialArtifacts['director_climax_twist_plan'] = climaxAndTwistPlan;
  }
  const blueprintDirectives = parseDirectorScenePlanDirectives(directorContent, {
    classification: blueprintClassification,
    episodeId,
    episodeIndex: episodeOutlines?.find((e) => e.id === episodeId)?.index,
    defaultLineId: sceneGraph?.lines?.[0]?.id,
    existingSceneGraph: sceneGraph,
  });
  if (blueprintDirectives.antiClicheBlacklist.length > 0) {
    initialArtifacts['director_anti_cliche_blacklist'] = blueprintDirectives.antiClicheBlacklist;
  }
  if (blueprintDirectives.sceneVoiceAndSensoryLens) {
    initialArtifacts['director_scene_voice_sensory_lens'] =
      blueprintDirectives.sceneVoiceAndSensoryLens;
  }

  if (
    mergedMap === null &&
    mergedCurve === null &&
    emotionOutput.emotionTarget === undefined &&
    atomicEdits === null &&
    storyDecisionPatch === null &&
    decisionNote === null &&
    climaxAndTwistPlan === undefined &&
    blueprintDirectives.scenePlanActions.length === 0 &&
    blueprintDirectives.antiClicheBlacklist.length === 0 &&
    blueprintDirectives.sceneVoiceAndSensoryLens === null
  ) {
    return null;
  }
  return {
    infoReleaseMap: mergedMap,
    emotionCurve: mergedCurve,
    atomicEdits,
    storyDecisionPatch,
    decisionNote,
    climaxAndTwistPlan: climaxAndTwistPlan ?? null,
    blueprintTier: blueprintClassification.tier,
    scenePlanActions: blueprintDirectives.scenePlanActions,
    antiClicheBlacklist: blueprintDirectives.antiClicheBlacklist,
    sceneVoiceAndSensoryLens: blueprintDirectives.sceneVoiceAndSensoryLens,
  };
}
