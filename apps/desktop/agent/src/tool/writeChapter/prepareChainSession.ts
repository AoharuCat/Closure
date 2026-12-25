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
import {
  buildStaticOverviewAnchorsSection,
  type StaticOverviewAnchorsInput,
} from '../../nodes/world-sim-precheck';
import {
  attachPreWriteAdvisoryWarnings,
  buildProjectTheme,
  loadOptionalStyleContext,
} from '../../runtime/storyContextCompiler';
import { loadProjectWritingRulesSync } from '../../writing-rules';
import { applyStyleExemplarArtifactsToSession } from '../../writing-rules/styleExemplarCompiler';
import { compileFiveStageStyleSlot } from '../../writing-rules/styleSuites';
import { assessChapterImportance } from '../batch-signals';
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
  const rawOutlinePhases = Array.isArray(project.outlinePhases) ? project.outlinePhases : undefined;
  if (rawOutlinePhases) initialArtifacts['outline_phases'] = rawOutlinePhases;
  if (project.outlineV2) {
    initialArtifacts['outline_v2'] = project.outlineV2;
    if (Array.isArray(project.outlineV2.story_units))
      initialArtifacts['story_units'] = project.outlineV2.story_units;
  }
  if (Array.isArray(project.asset_cards)) initialArtifacts['asset_cards'] = project.asset_cards;
  if (project.fieldMetadata !== undefined)
    initialArtifacts['field_metadata'] = project.fieldMetadata;
  if (project.creative_brief !== undefined)
    initialArtifacts['creative_brief'] = project.creative_brief;
  if (project.growth_curve !== undefined) initialArtifacts['growth_curve'] = project.growth_curve;
  if (project.pacingCurve !== undefined) initialArtifacts['pacing_curve'] = project.pacingCurve;
  if (project.metaOverview !== undefined) initialArtifacts['meta_overview'] = project.metaOverview;
  if (project.creativePreferences !== undefined)
    initialArtifacts['creative_preferences'] = project.creativePreferences;
  if (project.outlineMirror !== undefined)
    initialArtifacts['outline_mirror'] = project.outlineMirror;
  if (project.storyMemoryRaw !== undefined)
    initialArtifacts['story_memory_raw'] = project.storyMemoryRaw;

  applyDualTrackCanonIsolationToArtifacts({
    projectPath: input.projectPath,
    episodeId: input.episodeId,
    chapterId: resolvedLandingTarget,
    initialArtifacts,
  });
  if (!effectiveContinuation) {
    applyStyleExemplarArtifactsToSession({
      projectPath: input.projectPath,
      allowAdult: resolveSessionChapterAllowAdult(
        initialArtifacts,
        input.projectPath,
        gateEpisode?.id ?? input.episodeId,
        resolvedLandingTarget,
        { novelChapters: project.novelChapters },
      ),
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
            sceneCount: applyResult.sceneGraphRefreshed.nodes.length,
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

  const sceneGraphLines =
    project.scene_graph &&
    typeof project.scene_graph === 'object' &&
    Array.isArray((project.scene_graph as { lines?: unknown }).lines)
      ? (project.scene_graph as { lines: StaticOverviewAnchorsInput['sceneGraphLines'] }).lines
      : null;
  const staticAnchorsSection = buildStaticOverviewAnchorsSection({
    meta: project.metaOverview ?? null,
    creativeBrief: project.creative_brief ?? null,
    creativePreferences:
      (project.creativePreferences as StaticOverviewAnchorsInput['creativePreferences']) ?? null,
    outlineMirror: project.outlineMirror ?? null,
    outlineV2: project.outlineV2 ?? null,
    sceneGraphLines,
    arcLedger: base.scopedArcRegistry ?? null,
  });
  if (staticAnchorsSection.length > 0) {
    const prevSettings =
      typeof initialArtifacts['settings_context'] === 'string'
        ? initialArtifacts['settings_context']
        : '';
    initialArtifacts['settings_context'] = prevSettings
      ? `${prevSettings}\n\n${staticAnchorsSection}`
      : staticAnchorsSection;
    const existingReport = Array.isArray(initialArtifacts['settings_context_report'])
      ? [
          ...(initialArtifacts['settings_context_report'] as Array<{
            name: string;
            token_estimate: number;
          }>),
        ]
      : [];
    existingReport.push({
      name: 'settings:全书总览锚点与禁忌',
      token_estimate: estimateTextTokens(staticAnchorsSection),
    });
    initialArtifacts['settings_context_report'] = existingReport;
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
  const beforeDagStart =
    !effectiveContinuation && chapterImportance.autoTriggered && toolCtx
      ? async ({ artifacts }: { artifacts: Record<string, unknown> }) => {
          if (artifacts[PREWRITE_DIRECTOR_RESOLUTION_ARTIFACT_KEY] !== undefined) return;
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
          const goldenOpeningCue = (() => {
            if (!isGoldenOpening) return '';
            const epIdx = episodeOutline?.index ?? 0;
            const rulesCfg = loadProjectWritingRulesSync(input.projectPath, initialArtifacts);
            const slot1 = rulesCfg
              ? compileFiveStageStyleSlot(rulesCfg.fiveStageStyle, 'opening', {
                  allowAdult: rulesCfg.bookDistributionProfile === 'adult_native_r18',
                  chapterOrdinal: epIdx,
                })
              : '';
            const oa = (
              project.outlineV2 as
                | { opening_anchor?: Record<string, string | undefined> }
                | undefined
            )?.opening_anchor;
            const anchorLine = oa
              ? [
                  oa.premise_snapshot ? `处境=${oa.premise_snapshot}` : '',
                  oa.inciting_conflict ? `起始困局=${oa.inciting_conflict}` : '',
                  oa.protagonist_start_state ? `主角初态=${oa.protagonist_start_state}` : '',
                  oa.opening_hook ? `核心钩子=${oa.opening_hook}` : '',
                ]
                  .filter(Boolean)
                  .join(' | ')
              : '';
            const stepFocus =
              epIdx === 0
                ? '黄金第1章重点：前500字直入异常困局、行动立住主角核心特质、严禁世界观说明书、章末留钩'
                : epIdx === 1
                  ? '黄金第2章重点：首次小反击亮出独特筹码/金手指、冲突加码引出更强阻力'
                  : '黄金第3章重点：完成开局小高潮结算、兑现核心卖点钩子并抛出首卷长程期待锚点';
            return [
              `[黄金三章开局共商锚点] ${stepFocus}`,
              anchorLine ? `[opening_anchor 四格] ${anchorLine}` : '',
              slot1 ? `[开局风格槽] ${slot1.replace(/\s+/g, ' ').trim()}` : '',
            ]
              .filter(Boolean)
              .join('\n');
          })();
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
          const runConsult = () =>
            runPreWriteImportanceConsultation({
              assessment: chapterImportance,
              episodeId: input.episodeId,
              chapterTitle: episodeOutline?.title,
              episodeIndex: enrichment.episodeIndex,
              coreSellingPoint: enrichment.coreSellingPoint,
              namedCharacterAuditSummary: enrichment.namedCharacterAuditSummary,
              goal: input.chapterBrief?.goal ?? episodeOutline?.core_event,
              sceneSummary:
                [chapterSceneSummary, goldenOpeningCue].filter(Boolean).join('\n') || undefined,
              ctx: consultCtxToUse,
            });
          const preWriteResolution = activeConsult
            ? await runConsult()
            : await withChainConsultationContext(consultCtxToUse, runConsult);
          if (preWriteResolution) {
            artifacts[PREWRITE_DIRECTOR_RESOLUTION_ARTIFACT_KEY] = preWriteResolution;
            initialArtifacts[PREWRITE_DIRECTOR_RESOLUTION_ARTIFACT_KEY] = preWriteResolution;
            for (const container of [artifacts, initialArtifacts]) {
              const briefInputRec = container['chapter_brief_input'];
              if (
                briefInputRec &&
                typeof briefInputRec === 'object' &&
                !Array.isArray(briefInputRec)
              ) {
                (briefInputRec as Record<string, unknown>).directorPrewriteResolution =
                  preWriteResolution;
              }
              const briefRec = container['chapter_brief'];
              if (briefRec && typeof briefRec === 'object' && !Array.isArray(briefRec)) {
                (briefRec as Record<string, unknown>).directorPrewriteResolution =
                  preWriteResolution;
              }
            }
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
