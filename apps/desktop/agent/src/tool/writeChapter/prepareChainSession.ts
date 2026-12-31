import {
  estimateTextTokens,
  isSceneInEpisode,
  type InfoReleaseMap,
  type PiNativeChapterSourceBasis,
  type PromiseRegistry,
  type SceneGraph,
} from '@closure/shared-contracts';
import { getSession } from '../../agent/session';
import { logger } from '../../logger';
import { nativeChapterSourceRevision } from '../../nodes/researchArchiveReuseHelper';
import {
  buildStaticOverviewAnchorsSection,
  type StaticOverviewAnchorsInput,
} from '../../nodes/world-sim-precheck';
import {
  attachPreWriteAdvisoryWarnings,
  buildProjectTheme,
  loadOptionalStyleContext,
} from '../../runtime/storyContextCompiler';
import { applyStyleExemplarArtifactsToSession } from '../../writing-rules/styleExemplarCompiler';
import { assessChapterImportance } from '../batch-signals';
import {
  attachPrewriteDirectorResolution,
  buildPrewriteFallbackSummary,
  setCachedPrewriteDirectorResolution,
  tryReuseCachedPrewriteDirectorResolution,
} from '../chainConsultationGuards';
import {
  buildGoldenOpeningPrewriteCue,
  computePrewriteScopeFingerprint,
} from '../prewriteScopeHelper';
import {
  CHAIN_CONSULTATION_BUDGET_ARTIFACT_KEY,
  PREWRITE_DIRECTOR_RESOLUTION_ARTIFACT_KEY,
  buildChildAgentRunnerFromToolContext,
  createChainConsultationBudget,
  currentChainConsultationContext,
  readChapterConsultationMode,
  runPreWriteImportanceConsultation,
  snapshotChainConsultationBudget,
  withChainConsultationContext,
} from '../chain-consultation-tools';
import { applySessionTavernSovereigntyArtifacts } from '../writeChapterPostWriteSupport';
import { applyDirectorSceneBlueprintGate } from './directorBlueprintGate';
import { dispatchDirectorAndAuthorInfoRelease } from './directorDispatch';
import {
  applyDirectorAtomicEdits,
  buildPreWriteConsultationEnrichment,
  buildRevisionCommitMessage,
  buildStructuralEditIntent,
  commitRevisionNode,
  summarizeSceneForDirector,
} from './directorEditsAndEnrichment';
import { applyDualTrackCanonIsolationToArtifacts } from './dualTrackAndProjectLock';
import { isAuthorizedDirectWriteMode } from './paramsAndProjectInput';
import { resolveSessionChapterAllowAdult } from './preWriteValveInput';
import {
  buildPreparedChapterChainBase,
  type PrepareChapterChainSessionInput,
  type PrepareChapterChainSessionResult,
} from './prepareSessionContext';

export async function prepareChapterChainSession(
  input: PrepareChapterChainSessionInput,
): Promise<PrepareChapterChainSessionResult | null> {
  const assembled = await buildPreparedChapterChainBase(input);
  if (!assembled) return null;
  const { base, briefInputTarget } = assembled;
  const {
    project,
    initialArtifacts,
    mountedEpisodeIds,
    baseSceneGraph,
    effectiveLeaderBrief,
    gateEpisode,
  } = base;
  let { sceneGraph, degradedWithoutSceneGraph, degradationNotice } = base;

  let effectiveContinuation = input.continuation === true;
  let resolvedLandingTarget = input.landingTarget ?? base.preLandingChapterId ?? input.chapterId;

  if (input.beforeDirector) {
    const gateOutcome = await input.beforeDirector(base);
    if (gateOutcome?.continuation !== undefined) effectiveContinuation = gateOutcome.continuation;
    if (gateOutcome?.landingTarget !== undefined) resolvedLandingTarget = gateOutcome.landingTarget;
    if (gateOutcome?.stop) {
      const directorPermissionMode =
        input.permissionMode ?? getSession(input.sessionId)?.permissionMode ?? 'suggest';
      return {
        ...base,
        stoppedByBeforeDirector: true,
        directorPermissionMode,
        directorAutoApplyFlag: isAuthorizedDirectWriteMode(directorPermissionMode),
        directorResult: null,
        pendingSceneGraphPatch: null,
        pendingPromisePatch: null,
      };
    }
  }

  let styleSource: PiNativeChapterSourceBasis['style'] | undefined;
  if (
    !effectiveContinuation &&
    input.includeStyleContext !== false &&
    initialArtifacts['style_context'] === undefined
  ) {
    const loadedStyle = await loadOptionalStyleContext(input.projectPath);
    styleSource = loadedStyle.styleSource;
    if (loadedStyle.styleContext) initialArtifacts['style_context'] = loadedStyle.styleContext;
    if (loadedStyle.warning)
      attachPreWriteAdvisoryWarnings(initialArtifacts, [loadedStyle.warning]);
  }
  const optionalProjectArtifacts: ReadonlyArray<readonly [string, unknown]> = [
    ['outline_phases', Array.isArray(project.outlinePhases) ? project.outlinePhases : undefined],
    ['outline_v2', project.outlineV2],
    [
      'story_units',
      Array.isArray(project.outlineV2?.story_units) ? project.outlineV2.story_units : undefined,
    ],
    ['asset_cards', Array.isArray(project.asset_cards) ? project.asset_cards : undefined],
    ['field_metadata', project.fieldMetadata],
    ['creative_brief', project.creative_brief],
    ['growth_curve', project.growth_curve],
    ['pacing_curve', project.pacingCurve],
    ['meta_overview', project.metaOverview],
    ['creative_preferences', project.creativePreferences],
    ['outline_mirror', project.outlineMirror],
    ['story_memory_raw', project.storyMemoryRaw],
  ];
  for (const [k, v] of optionalProjectArtifacts) if (v !== undefined) initialArtifacts[k] = v;

  applyDualTrackCanonIsolationToArtifacts({
    projectPath: input.projectPath,
    episodeId: input.episodeId,
    chapterId: resolvedLandingTarget,
    initialArtifacts,
  });
  const sessionAllowAdult = resolveSessionChapterAllowAdult(
    initialArtifacts,
    input.projectPath,
    gateEpisode?.id ?? input.episodeId,
    resolvedLandingTarget,
    { novelChapters: project.novelChapters },
  );
  if (!effectiveContinuation) {
    applyStyleExemplarArtifactsToSession({
      projectPath: input.projectPath,
      allowAdult: sessionAllowAdult,
      initialArtifacts,
      episodeOutline: gateEpisode,
      sceneGraph,
      chapterBrief: effectiveLeaderBrief,
    });
  }

  const directorPermissionMode =
    input.permissionMode ?? getSession(input.sessionId)?.permissionMode ?? 'suggest';
  const directorAutoApplyFlag = isAuthorizedDirectWriteMode(directorPermissionMode);
  const shouldRunDirector =
    !effectiveContinuation &&
    input.runDirector !== false &&
    Boolean(input.ctx?.skillExecutor?.runAgentWithExplicitSystem);

  const directorResult =
    shouldRunDirector && input.ctx
      ? await dispatchDirectorAndAuthorInfoRelease(
          input.episodeId,
          input.chapterBrief,
          initialArtifacts,
          input.ctx,
          directorAutoApplyFlag,
          project.episode_outlines,
          mountedEpisodeIds,
        )
      : null;

  if (
    directorResult?.scenePlanActions &&
    directorResult.scenePlanActions.length > 0 &&
    directorResult.blueprintTier &&
    input.ctx
  ) {
    const bpGate = await applyDirectorSceneBlueprintGate({
      baseSceneGraph,
      actions: directorResult.scenePlanActions,
      tier: directorResult.blueprintTier,
      episodeId: input.episodeId,
      autoApply: directorAutoApplyFlag,
      ctx: input.ctx,
    });
    if (bpGate.persisted && bpGate.sceneGraphRefreshed) {
      initialArtifacts['scene_graph'] = bpGate.sceneGraphRefreshed;
      sceneGraph = bpGate.sceneGraphRefreshed;
      if (
        degradedWithoutSceneGraph &&
        directorResult.blueprintTier === 'tier2_autonomous_breakdown'
      ) {
        degradedWithoutSceneGraph = false;
        degradationNotice = undefined;
        delete initialArtifacts['scene_graph_degraded_notice'];
        if (briefInputTarget) {
          delete briefInputTarget.degradedWithoutSceneGraph;
          delete briefInputTarget.degradationNotice;
        }
      }
      logger.info(
        {
          episodeId: input.episodeId,
          tier: directorResult.blueprintTier,
          actionCount: directorResult.scenePlanActions.length,
        },
        'prepareChapterChainSession: Director Tier 1/2 scenePlanActions 原子落盘并刷新 scene_graph',
      );
    } else if (bpGate.proposal) {
      initialArtifacts['director_scene_blueprint_proposal'] = bpGate.proposal;
    }
  }

  let pendingSceneGraphPatch: unknown = null;
  let pendingPromisePatch: unknown = null;
  const directorAtomicEdits = directorResult?.atomicEdits ?? null;
  if (directorAtomicEdits && input.ctx) {
    if (directorAtomicEdits.validation.valid) {
      const applyResult = await applyDirectorAtomicEdits(
        directorAtomicEdits,
        directorAutoApplyFlag,
        input.ctx,
      );
      if (applyResult.sceneGraphRefreshed) {
        initialArtifacts['scene_graph'] = applyResult.sceneGraphRefreshed;
        sceneGraph = applyResult.sceneGraphRefreshed;
        initialArtifacts['revision_intent'] = buildStructuralEditIntent();
        logger.info(
          {
            episodeId: input.episodeId,
            sceneCount: sceneGraph.nodes.length,
            proposalCount: directorAtomicEdits.proposals.length,
          },
          'prepareChapterChainSession: Director atomicEdit 落盘 + scene_graph 刷新 + structuralEdit revision_intent 注入',
        );
        await commitRevisionNode(
          buildRevisionCommitMessage('结构编辑', 'Director-atomic-edit'),
          input.ctx,
        );
      } else {
        logger.info(
          {
            episodeId: input.episodeId,
            proposalCount: directorAtomicEdits.proposals.length,
            autoMode: directorAutoApplyFlag,
          },
          directorAutoApplyFlag
            ? 'prepareChapterChainSession: Director atomicEditProposals 落盘调用未返 applied → graceful skip'
            : 'prepareChapterChainSession: Director atomicEditProposals non-auto mode → field_patch 待 PatchReview 人审',
        );
      }
      pendingSceneGraphPatch = applyResult.sceneGraphPatch;
      pendingPromisePatch = applyResult.promisePatch;
    } else {
      logger.warn(
        {
          episodeId: input.episodeId,
          blockingCount: directorAtomicEdits.validation.blockingIssues.length,
          codes: directorAtomicEdits.validation.blockingIssues.map((i) => i.code),
        },
        'prepareChapterChainSession: Director atomicEditProposals 含 blocking 违规 → 不落盘',
      );
    }
  }

  const rawLines = (project.scene_graph as { lines?: unknown } | undefined)?.lines;
  const staticAnchorsSection = buildStaticOverviewAnchorsSection({
    meta: project.metaOverview ?? null,
    creativeBrief: project.creative_brief ?? null,
    creativePreferences:
      (project.creativePreferences as StaticOverviewAnchorsInput['creativePreferences']) ?? null,
    outlineMirror: project.outlineMirror ?? null,
    outlineV2: project.outlineV2 ?? null,
    sceneGraphLines: Array.isArray(rawLines)
      ? (rawLines as StaticOverviewAnchorsInput['sceneGraphLines'])
      : null,
    arcLedger: base.scopedArcRegistry ?? null,
  });
  if (staticAnchorsSection.length > 0) {
    const prev = initialArtifacts['settings_context'];
    initialArtifacts['settings_context'] =
      typeof prev === 'string' && prev
        ? `${prev}\n\n${staticAnchorsSection}`
        : staticAnchorsSection;
    const prevReport = initialArtifacts['settings_context_report'];
    initialArtifacts['settings_context_report'] = [
      ...(Array.isArray(prevReport) ? prevReport : []),
      {
        name: 'settings:全书总览锚点与禁忌',
        token_estimate: estimateTextTokens(staticAnchorsSection),
      },
    ];
  }

  const projectTheme = buildProjectTheme(project);
  if (projectTheme) initialArtifacts['project_theme'] = projectTheme;
  applySessionTavernSovereigntyArtifacts(initialArtifacts, input.tavernSovereignty);

  const consultationMode = await readChapterConsultationMode(
    input.projectPath,
    resolvedLandingTarget ?? input.chapterId,
    input.episodeId,
  );
  const chapterImportance = assessChapterImportance({
    episodeId: input.episodeId,
    chapterId: resolvedLandingTarget ?? input.chapterId,
    episodeOutlines: project.episode_outlines,
    outlineV2: project.outlineV2 ?? undefined,
    sceneGraph: initialArtifacts['scene_graph'] as SceneGraph | undefined,
    promiseRegistry: initialArtifacts['promise_registry'] as PromiseRegistry | undefined,
    infoReleaseMap: initialArtifacts['info_release_map'] as InfoReleaseMap | undefined,
    consultationMode,
  });
  initialArtifacts['chapter_importance'] = chapterImportance;

  const chapterSceneSummary = (
    (initialArtifacts['scene_graph'] as SceneGraph | undefined)?.nodes ?? []
  )
    .filter((n) => mountedEpisodeIds.some((epId) => isSceneInEpisode(n, epId)))
    .map((n) => `- ${n.id}: ${summarizeSceneForDirector(n)}`)
    .join('\n');

  const toolCtx = input.ctx;
  const scopeOf = (src: Record<string, unknown>) =>
    computePrewriteScopeFingerprint({
      projectPath: input.projectPath,
      episodeId: input.episodeId,
      chapterId: resolvedLandingTarget ?? input.chapterId,
      artifacts: src,
      allowAdult: sessionAllowAdult,
      readContext: input.readContext,
      outlineV2: project.outlineV2,
    });
  const reusePrewrite = (
    targets: readonly Record<string, unknown>[],
    src: Record<string, unknown>,
    sourceRevision = nativeChapterSourceRevision(src, input.episodeId),
    scopeFingerprint = scopeOf(src),
  ) =>
    tryReuseCachedPrewriteDirectorResolution({
      sessionId: input.sessionId,
      projectPath: input.projectPath,
      episodeId: input.episodeId,
      sourceRevision,
      scopeFingerprint,
      targets,
      artifactKey: PREWRITE_DIRECTOR_RESOLUTION_ARTIFACT_KEY,
    });
  if (
    !effectiveContinuation &&
    chapterImportance.autoTriggered &&
    initialArtifacts[PREWRITE_DIRECTOR_RESOLUTION_ARTIFACT_KEY] === undefined &&
    reusePrewrite([initialArtifacts], initialArtifacts)
  ) {
    logger.info(
      { sessionId: input.sessionId, episodeId: input.episodeId },
      'prepareChapterChainSession: reused cached director_prewrite_resolution for unchanged canon/cards',
    );
  }
  const beforeDagStart: PrepareChapterChainSessionResult['beforeDagStart'] =
    !effectiveContinuation &&
    chapterImportance.autoTriggered &&
    toolCtx &&
    initialArtifacts[PREWRITE_DIRECTOR_RESOLUTION_ARTIFACT_KEY] === undefined
      ? async ({ artifacts, emitPhase }) => {
          if (artifacts[PREWRITE_DIRECTOR_RESOLUTION_ARTIFACT_KEY] !== undefined) return;
          const sourceRevision = nativeChapterSourceRevision(artifacts, input.episodeId);
          const scopeFingerprint = scopeOf(artifacts);
          if (
            reusePrewrite(
              [artifacts, initialArtifacts],
              artifacts,
              sourceRevision,
              scopeFingerprint,
            )
          )
            return;
          const activeConsult = currentChainConsultationContext();
          if (
            !activeConsult &&
            typeof toolCtx.skillExecutor?.runAgentWithExplicitSystem !== 'function'
          )
            return;
          const consultCtxToUse =
            activeConsult ??
            (() => {
              const preWriteBudget = createChainConsultationBudget(
                artifacts[CHAIN_CONSULTATION_BUDGET_ARTIFACT_KEY] ??
                  initialArtifacts[CHAIN_CONSULTATION_BUDGET_ARTIFACT_KEY],
              );
              const syncPreWriteBudget = () => {
                const snapBudget = snapshotChainConsultationBudget(preWriteBudget);
                artifacts[CHAIN_CONSULTATION_BUDGET_ARTIFACT_KEY] = snapBudget;
                initialArtifacts[CHAIN_CONSULTATION_BUDGET_ARTIFACT_KEY] = snapBudget;
              };
              syncPreWriteBudget();
              return {
                projectPath: input.projectPath,
                leaderSessionId: input.sessionId,
                episodeId: input.episodeId,
                chapterId: resolvedLandingTarget ?? input.chapterId,
                abort: toolCtx.abort,
                consultDepth: 0,
                budget: preWriteBudget,
                syncBudgetArtifact: syncPreWriteBudget,
                runChildAgent: buildChildAgentRunnerFromToolContext(toolCtx, input.sessionId),
              };
            })();
          const episodeOutline = project.episode_outlines?.find((e) => e.id === input.episodeId);
          const isGoldenOpening = chapterImportance.reasons.some((r) =>
            r.startsWith('golden-opening-first-3'),
          );
          const goldenOpeningCue = buildGoldenOpeningPrewriteCue({
            isGoldenOpening,
            episodeIndex: episodeOutline?.index ?? 0,
            projectPath: input.projectPath,
            initialArtifacts,
            outlineV2: project.outlineV2,
          });
          const enrichment = buildPreWriteConsultationEnrichment({
            episodeId: input.episodeId,
            episodeOutlines: project.episode_outlines,
            creativeBrief: (artifacts['creative_brief'] ?? project.creative_brief) as
              | Record<string, unknown>
              | undefined,
            sceneGraph: (artifacts['scene_graph'] ?? initialArtifacts['scene_graph']) as
              | SceneGraph
              | undefined,
            assetCards: (artifacts['asset_cards'] ?? project.asset_cards) as
              | readonly unknown[]
              | undefined,
            chapterBrief: input.chapterBrief,
            isGoldenOpening,
          });
          const runConsult = () => {
            const fallbackContextSummary = buildPrewriteFallbackSummary(
              episodeOutline?.summary,
              artifacts['settings_context'],
            );
            return runPreWriteImportanceConsultation({
              assessment: chapterImportance,
              episodeId: input.episodeId,
              chapterTitle: episodeOutline?.title,
              episodeIndex: enrichment.episodeIndex,
              coreSellingPoint: enrichment.coreSellingPoint,
              namedCharacterAuditSummary: enrichment.namedCharacterAuditSummary,
              goal: input.chapterBrief?.goal ?? episodeOutline?.core_event,
              sceneSummary:
                [chapterSceneSummary, goldenOpeningCue].filter(Boolean).join('\n') || undefined,
              ...(fallbackContextSummary ? { fallbackContextSummary } : {}),
              ...(emitPhase ? { onPhase: emitPhase } : {}),
              ctx: consultCtxToUse,
            });
          };
          const preWriteResolution = activeConsult
            ? await runConsult()
            : await withChainConsultationContext(consultCtxToUse, runConsult);
          if (preWriteResolution) {
            setCachedPrewriteDirectorResolution({
              sessionId: input.sessionId,
              projectPath: input.projectPath,
              episodeId: input.episodeId,
              sourceRevision,
              scopeFingerprint,
              resolution: preWriteResolution,
            });
            attachPrewriteDirectorResolution(
              [artifacts, initialArtifacts],
              preWriteResolution,
              PREWRITE_DIRECTOR_RESOLUTION_ARTIFACT_KEY,
              scopeFingerprint,
            );
          }
        }
      : undefined;

  return {
    ...base,
    sceneGraph,
    degradedWithoutSceneGraph,
    ...(degradationNotice ? { degradationNotice } : {}),
    directorPermissionMode,
    directorAutoApplyFlag,
    directorResult,
    pendingSceneGraphPatch,
    pendingPromisePatch,
    chapterImportance,
    ...(beforeDagStart ? { beforeDagStart } : {}),
    ...(styleSource ? { styleSource } : {}),
  };
}
