import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { z } from 'zod';
import {
  planAutoCreateChapter,
  readChapterPromiseProgress,
  resolveChapterIdForEpisode,
  type ChapterActualInputs,
  type ChapterBrief,
  type NativeReadContext,
  type PiNativeChapterSourceBasis,
  type PreflightStaleWarning,
} from '@closure/shared-contracts';
import {
  assertBriefReady,
  BriefNotReadyError,
  computeReadiness,
  evaluatePreWriteReadinessValve,
} from '@closure/shared-contracts/agent-tools';
import { getSession } from '../../agent/session';
import { executeChainToolCall } from '../../gateway';
import { NATIVE_CHAPTER_SOURCE_BASIS } from '../../nodes/native-chapter-operation';
import {
  buildPreChapterAntiSpoilerHorizon,
  fetchCognitionSnapshotViaTool,
  fetchPresenceSignalViaTool,
  fetchWorldStateSnapshotViaTool,
} from '../../nodes/world-state-query';
import { isWriterOutputIncomplete, WRITER_OUTPUT_KEY } from '../../nodes/writer-node';
import {
  readLeaderPersonaConfig,
  sanitizePersonaQuirksFromPayload,
} from '../../prompt/leaderPersona';
import {
  attachPreWriteAdvisoryWarnings,
  loadOptionalStyleContext,
  type PreWriteAdvisoryWarning,
} from '../../runtime/storyContextCompiler';
import type { ToolContext, ToolResult } from '../../types';
import { applyStyleExemplarArtifactsToSession } from '../../writing-rules/styleExemplarCompiler';
import { resolveAiReadinessSkipGate } from '../readinessSkipChallenge';
import { registry } from '../registry';
import { formatChapterCoverageGaps } from './directorEditsAndEnrichment';
import type { writeChapterParams } from './paramsAndProjectInput';
import {
  collectAgentPreWriteValveInput,
  countRealAuthorUserTurns,
  resolveSessionChapterAllowAdult,
  shouldEnforceExtendedPreWriteValve,
} from './preWriteValveInput';
import {
  buildPreWriteValveRemediationPlan,
  formatPreWriteValveFailureOutput,
} from './preWriteValveRemediation';
import type { PreparedChapterChainBase } from './prepareSessionContext';
import { runPreFreezeWorldPreflight } from './worldPreflight';

export interface WorkflowGateState {
  earlyBlockedResult?: ToolResult;
  continuation?: { runId: string; replan: boolean };
  landingPlan?: ReturnType<typeof planAutoCreateChapter>;
  landingTarget?: string;
  executionLanding: boolean;
  advisoryWarnings: PreWriteAdvisoryWarning[];
}

export function createWorkflowControlBuilder(args: {
  ctx: ToolContext;
  readContextQualified: NativeReadContext;
}) {
  return (basis?: PiNativeChapterSourceBasis) =>
    args.ctx.manualChapter
      ? {
          manual: args.ctx.manualChapter.author,
          basis: basis ?? args.ctx.manualChapter.basis,
          validateSource: args.ctx.manualChapter.validateSource,
          readContext: args.readContextQualified,
          abort: args.ctx.abort,
        }
      : {
          original: args.ctx.nativeTurnReference,
          readContext: args.readContextQualified,
          abort: args.ctx.abort,
          ...(basis ? { basis } : {}),
        };
}

export async function runPreFlightBeforeDirector(args: {
  base: PreparedChapterChainBase;
  params: z.infer<typeof writeChapterParams>;
  ctx: ToolContext;
  author: NonNullable<ToolContext['manualChapter']>['author'] | ToolContext['nativeTurnReference'];
  readContextQualified: NativeReadContext;
  readContextCeiling: number | undefined;
  readContextNote: string | undefined;
  gateState: WorkflowGateState;
  control: (basis?: PiNativeChapterSourceBasis) => Record<string, unknown>;
}): Promise<{ stop?: boolean; continuation?: boolean; landingTarget?: string }> {
  const {
    base,
    params,
    ctx,
    author,
    readContextQualified,
    readContextCeiling,
    readContextNote,
    gateState,
    control,
  } = args;
  const {
    project,
    initialArtifacts,
    sceneGraph,
    effectiveLeaderBrief,
    gateEpisode,
    allowGoalGracefulDerivation,
    settingsPresent,
  } = base;
  const readiness = computeReadiness(
    effectiveLeaderBrief,
    sceneGraph,
    params.episodeId,
    settingsPresent,
  );
  const rawProjectSnapshot = (project as unknown as Record<string, unknown>)[
    'native_chapter_project_snapshot'
  ] as Record<string, unknown> | undefined;

  const evalValve = async (skipOverride?: boolean, sceneGraphArg = sceneGraph) =>
    evaluatePreWriteReadinessValve(
      await collectAgentPreWriteValveInput({
        projectPath: ctx.projectPath,
        targetEpisodeId: params.episodeId,
        rawProjectDoc: rawProjectSnapshot,
        chapterBrief: effectiveLeaderBrief,
        ...(sceneGraphArg ? { sceneGraphOverride: sceneGraphArg } : {}),
        allowEpisodeOutlineGracefulDerivation: allowGoalGracefulDerivation,
        outlineDepth: params.outlineDepth,
        ...(skipOverride !== undefined ? { skipReadinessValve: skipOverride } : {}),
        usesSystemPanel: params.usesSystemPanel,
        protagonistCardId: params.protagonistCardId,
        povCharacterIds: params.povCharacterIds,
        explicitSkippedChapters: params.explicitSkippedChapters,
        settingsPresent,
        ctx,
      }),
    );

  try {
    const manualPause = ctx.manualChapter
      ? ctx.skillExecutor?.getChainSnapshot?.(ctx.sessionId)
      : undefined;
    gateState.continuation = ctx.manualChapter
      ? manualPause?.status === 'paused' &&
        isWriterOutputIncomplete(manualPause.artifacts[WRITER_OUTPUT_KEY])
        ? { runId: manualPause.runId, replan: false }
        : undefined
      : await ctx.skillExecutor?.prepareChapterContinuation?.(
          ctx.sessionId,
          params,
          ctx.nativeTurnReference,
          (value) => {
            const brief = value as ChapterBrief;
            assertBriefReady({
              ...brief,
              readiness: computeReadiness(brief, sceneGraph, params.episodeId, settingsPresent),
            });
          },
        );
    if (!gateState.continuation && params.skipReadinessValve === true) {
      const enforceIfNotSkipped = shouldEnforceExtendedPreWriteValve(
        rawProjectSnapshot,
        { ...params, skipReadinessValve: false },
        ctx.projectPath,
      );
      const missingSceneGate = base.degradedWithoutSceneGraph && params.outlineDepth !== 'skeleton';
      const valveWithoutSkip =
        enforceIfNotSkipped || missingSceneGate
          ? await evalValve(false, base.baseSceneGraph)
          : undefined;
      const skipDecision = resolveAiReadinessSkipGate({
        toolTitle: `write_chapter: ${params.episodeId}`,
        sessionId: ctx.sessionId,
        projectPath: ctx.projectPath,
        episodeId: params.episodeId,
        chapterNumber: typeof gateEpisode?.index === 'number' ? gateEpisode.index + 1 : 1,
        isManualAuthorOrigin: Boolean(ctx.manualChapter),
        currentUserTurnCount: countRealAuthorUserTurns(ctx.sessionId),
        skipReadinessValve: params.skipReadinessValve,
        skipReadinessConfirmToken: params.skipReadinessConfirmToken,
        skipReadinessConfirmReason: params.skipReadinessConfirmReason,
        valveResult: enforceIfNotSkipped ? valveWithoutSkip : undefined,
        missingSceneGate,
      });
      if (
        skipDecision.action === 'hard-block' ||
        (skipDecision.action === 'challenge' && params.enforceReadinessValve !== false)
      ) {
        gateState.earlyBlockedResult = skipDecision.toolResult;
        return { stop: true };
      }
      if (skipDecision.action === 'allow')
        initialArtifacts['readiness_skip_confirmation'] = skipDecision.audit;
    }
    if (!gateState.continuation) assertBriefReady({ ...effectiveLeaderBrief, readiness });
  } catch (err) {
    if (err instanceof BriefNotReadyError) {
      const coverageNote =
        err.readiness === 'needs_world_anchor'
          ? formatChapterCoverageGaps(
              sceneGraph,
              project.asset_cards,
              params.episodeId,
              gateEpisode,
            )
          : '';
      const missingSceneGuidance =
        err.readiness === 'needs_plot'
          ? '\n建议先调用 scene_graph_update 为本集保存真实分场后再写章；若作者明确要求跳过分场按骨架直接开写，请显式传入 outlineDepth="skeleton" 或 skipReadinessValve=true。'
          : '';
      const valveResult = await evalValve(params.skipReadinessValve);
      const remediationPlan = buildPreWriteValveRemediationPlan(valveResult);
      const enforceExtended = shouldEnforceExtendedPreWriteValve(
        rawProjectSnapshot,
        params,
        ctx.projectPath,
      );
      const legacyOutput = `Brief 未就绪，无法开始写章（${err.readiness}）：${err.missing}${coverageNote}${missingSceneGuidance}`;
      gateState.earlyBlockedResult = {
        title: `write_chapter: ${params.episodeId}`,
        output: enforceExtended
          ? `${legacyOutput}\n\n${formatPreWriteValveFailureOutput(`开写前还有 ${valveResult.failedChecks.length} 项未就绪`, valveResult, remediationPlan)}`
          : legacyOutput,
        metadata: {
          type: 'prewrite-readiness-blocked',
          readiness: err.readiness,
          nextAction: valveResult.nextAction,
          readinessValve: { ...valveResult, ...remediationPlan },
        },
      };
      return { stop: true };
    }
    throw err;
  }

  if (
    !gateState.continuation &&
    params.enforceReadinessValve !== false &&
    shouldEnforceExtendedPreWriteValve(rawProjectSnapshot, params, ctx.projectPath)
  ) {
    const valveResult = await evalValve(params.skipReadinessValve);
    if (!valveResult.passed) {
      const remediationPlan = buildPreWriteValveRemediationPlan(valveResult);
      gateState.earlyBlockedResult = {
        title: `write_chapter: ${params.episodeId}`,
        output: formatPreWriteValveFailureOutput(
          `write_chapter(${params.episodeId}) 开写前还有 ${valveResult.failedChecks.length} 项未就绪`,
          valveResult,
          remediationPlan,
        ),
        metadata: {
          type: 'prewrite-readiness-blocked',
          nextAction: valveResult.nextAction,
          readinessValve: { ...valveResult, ...remediationPlan },
        },
      };
      return { stop: true };
    }
    initialArtifacts['prewrite_readiness_valve'] = valveResult;
  }

  gateState.landingPlan = planAutoCreateChapter({
    episodeId: params.episodeId,
    episodeOutlines: project.episode_outlines,
    novelChapters: project.novelChapters,
    ...(params.chapterId ? { directChapterId: params.chapterId } : {}),
  });
  gateState.landingTarget =
    resolveChapterIdForEpisode(
      project.episode_outlines,
      project.novelChapters,
      params.episodeId,
      params.chapterId,
    ) ?? gateState.landingPlan?.stem;
  try {
    if (gateState.landingTarget) {
      gateState.executionLanding =
        (await ctx.skillExecutor?.qualifyChapterLanding?.(
          ctx.sessionId,
          author,
          gateState.landingTarget,
          !!gateState.landingPlan,
        )) ?? false;
    }
  } catch (error) {
    gateState.earlyBlockedResult = {
      title: `write_chapter: ${params.episodeId}`,
      output: `章节执行范围不覆盖完整保存效果：${error instanceof Error ? error.message : String(error)}`,
      metadata: { type: 'workbench-chapter-refused', reason: 'exact-landing-scope-required' },
    };
    return { stop: true };
  }

  if (!gateState.continuation) {
    if (initialArtifacts['chapter_brief_input']) {
      try {
        const activePersona = await readLeaderPersonaConfig({
          projectPath: ctx.projectPath,
          sessionId: ctx.sessionId,
        });
        initialArtifacts['chapter_brief_input'] = sanitizePersonaQuirksFromPayload(
          initialArtifacts['chapter_brief_input'],
          activePersona,
        ).value;
      } catch {
        initialArtifacts['chapter_brief_input'] = sanitizePersonaQuirksFromPayload(
          initialArtifacts['chapter_brief_input'],
        ).value;
      }
    }
    const loadedStyle = await loadOptionalStyleContext(ctx.projectPath);
    const styleSource = loadedStyle.styleSource;
    if (loadedStyle.styleContext) initialArtifacts['style_context'] = loadedStyle.styleContext;
    if (loadedStyle.warning) {
      gateState.advisoryWarnings.push(loadedStyle.warning);
      attachPreWriteAdvisoryWarnings(initialArtifacts, [loadedStyle.warning]);
    }
    applyStyleExemplarArtifactsToSession({
      projectPath: ctx.projectPath,
      allowAdult: resolveSessionChapterAllowAdult(
        initialArtifacts,
        ctx.projectPath,
        gateEpisode?.id ?? params.episodeId,
        gateState.landingTarget,
        {
          creativeBrief: rawProjectSnapshot?.creative_brief,
          novelChapters: project.novelChapters,
        },
      ),
      initialArtifacts,
      episodeOutline: gateEpisode,
      sceneGraph,
      chapterBrief: effectiveLeaderBrief,
    });

    const worldQueryHorizon = buildPreChapterAntiSpoilerHorizon({
      episodeId: params.episodeId,
      episodeOutlines: project.episode_outlines,
      sceneGraph,
      readContext: readContextQualified,
    });
    const worldQuerySession = {
      sessionId: ctx.sessionId,
      abort: ctx.abort,
      readContext: readContextQualified,
      nativeTurnReference: ctx.nativeTurnReference ?? ctx.manualChapter?.author.operation,
      ...worldQueryHorizon,
    };
    const preflightPermission = getSession(ctx.sessionId)?.permissionMode ?? 'suggest';
    let preflightWorldStateEnabled = false;
    const preflightResult = await runPreFreezeWorldPreflight({
      projectPath: ctx.projectPath,
      sessionId: ctx.sessionId,
      abort: ctx.abort,
      readContext: readContextQualified,
      worldQuerySession,
      novelChapters: project.novelChapters,
      episodeOutlines: project.episode_outlines,
      writablePreflight: Boolean(
        gateState.executionLanding &&
          !gateState.continuation &&
          preflightPermission !== 'readonly' &&
          (Boolean(ctx.manualChapter) || preflightPermission !== 'discussion'),
      ),
      onWorldStateKnown: (enabled) => {
        preflightWorldStateEnabled = enabled;
      },
      runBackfill: ctx.skillExecutor?.runBackfill,
    });
    const preflightStaleWarnings: PreflightStaleWarning[] = [...preflightResult.warnings];
    if (preflightWorldStateEnabled) initialArtifacts['world_state_enabled'] = true;
    if (preflightResult.staleFields.length > 0)
      initialArtifacts['preflight_stale_fields'] = preflightResult.staleFields;

    if (!author || !ctx.skillExecutor?.observeNativeChapterWorldSource) {
      throw new Error('native-chapter-operation:world-observation-unavailable');
    }
    let worldSource = await ctx.skillExecutor.observeNativeChapterWorldSource(
      ctx.sessionId,
      author,
      ctx.abort,
    );
    initialArtifacts['read_context'] = {
      status: 'qualified',
      context: readContextQualified,
      delivery: 'prepared',
      ...(readContextNote
        ? { note: readContextNote, worldProjections: 'omitted-time-unknown' }
        : {}),
    };
    const actualInputs: ChapterActualInputs = {
      version: 1,
      contextSha256: readContextQualified.contextSha256,
      promise: { status: 'unavailable', reason: 'query-promise-producer-unavailable' },
    };
    const promiseTool = registry.get('query_promise');
    if (promiseTool) {
      try {
        const response = await executeChainToolCall({
          tool: promiseTool,
          toolId: 'query_promise',
          params: {
            projection: 'actual-progress',
            ...(readContextQualified.t.kind === 'actual-ordinal-bound'
              ? {}
              : { episodeId: params.episodeId }),
          },
          ctx: { ...worldQuerySession, projectPath: ctx.projectPath },
        });
        ctx.abort.throwIfAborted();
        actualInputs.promise =
          response.metadata?.ok !== true
            ? {
                status: 'unavailable',
                reason: String(response.metadata?.reason ?? 'query-promise-unavailable'),
              }
            : readChapterPromiseProgress(JSON.parse(response.output), readContextQualified);
      } catch (error) {
        ctx.abort.throwIfAborted();
        actualInputs.promise = {
          status: 'unavailable',
          reason: error instanceof Error ? error.message : String(error),
        };
      }
    }
    initialArtifacts.chapter_actual_inputs = actualInputs;

    if (
      readContextCeiling !== undefined ||
      readContextQualified.t.kind === 'actual-ordinal-bound'
    ) {
      const snapshotAt =
        readContextQualified.t.kind === 'actual-ordinal-bound' ? undefined : readContextCeiling;
      const loadWorldProjectionsOnce = async (expectedSource: typeof worldSource) => {
        const opts = {
          observeNativeSource: (source: PiNativeChapterSourceBasis['world']) => {
            if (JSON.stringify(source) !== JSON.stringify(expectedSource)) {
              throw new Error('native-chapter-operation:world-source-changed');
            }
          },
          session: worldQuerySession,
          allowPartial: true,
          onDegraded: (w: PreflightStaleWarning) => {
            preflightStaleWarnings.push(w);
          },
        };
        const snapshot = await fetchWorldStateSnapshotViaTool(ctx.projectPath, snapshotAt, opts);
        const cognition = await fetchCognitionSnapshotViaTool(ctx.projectPath, snapshotAt, opts);
        const presence =
          readContextQualified.t.kind !== 'actual-ordinal-bound'
            ? await fetchPresenceSignalViaTool(ctx.projectPath, snapshotAt, opts)
            : undefined;
        return { snapshot, cognition, presence };
      };
      let worldProjections:
        | { snapshot?: unknown; cognition?: unknown; presence?: unknown }
        | undefined;
      try {
        worldProjections = await loadWorldProjectionsOnce(worldSource);
      } catch (err) {
        if (
          ctx.abort.aborted ||
          !(err instanceof Error) ||
          err.message !== 'native-chapter-operation:world-source-changed'
        )
          throw err;
        worldSource = await ctx.skillExecutor.observeNativeChapterWorldSource(
          ctx.sessionId,
          author,
          ctx.abort,
        );
        try {
          worldProjections = await loadWorldProjectionsOnce(worldSource);
          const refreshedWarning: PreWriteAdvisoryWarning = {
            code: 'world-source-refreshed',
            severity: 'advisory',
            message: '写前世界状态源在装配期发生更新，已自动单次刷新最新快照后继续写作。',
          };
          gateState.advisoryWarnings.push(refreshedWarning);
          attachPreWriteAdvisoryWarnings(initialArtifacts, [refreshedWarning]);
        } catch (retryErr) {
          if (ctx.abort.aborted) throw retryErr;
          const degradedWarning: PreWriteAdvisoryWarning = {
            code: 'world-source-degraded',
            severity: 'advisory',
            message: '世界状态快照连续变更，已跳过非关键写前世界投影并按最新基线继续写作。',
            details: { reason: retryErr instanceof Error ? retryErr.message : String(retryErr) },
          };
          gateState.advisoryWarnings.push(degradedWarning);
          attachPreWriteAdvisoryWarnings(initialArtifacts, [degradedWarning]);
          preflightStaleWarnings.push({
            code: 'world-source-changed-degraded',
            message: degradedWarning.message,
            source: 'degraded-query',
          });
        }
      }
      if (worldProjections?.snapshot)
        initialArtifacts['world_state_snapshot'] = worldProjections.snapshot;
      if (worldProjections?.cognition)
        initialArtifacts['cognition_snapshot'] = worldProjections.cognition;
      if (worldProjections?.presence)
        initialArtifacts['presence_signal'] = worldProjections.presence;
    }
    if (preflightStaleWarnings.length > 0)
      initialArtifacts['world_preflight_warnings'] = preflightStaleWarnings;
    ctx.abort.throwIfAborted();

    const originalProject = (project as unknown as Record<string, unknown>)[
      'native_chapter_project_snapshot'
    ];
    if (!originalProject || typeof originalProject !== 'object' || Array.isArray(originalProject)) {
      throw new Error('native-chapter-operation:source-project-unavailable');
    }
    const priorChapters: Array<PiNativeChapterSourceBasis['priorChapters'][number]> = [];
    const registered = (
      (
        originalProject as {
          novel?: { chapters?: Array<{ id: string; sections?: Array<{ content_file?: string }> }> };
        }
      ).novel?.chapters ?? []
    ).find((chapter) => chapter.id === gateState.landingTarget);
    const relativePath = registered?.sections?.[0]?.content_file;
    if (registered && Array.isArray(registered.sections) && registered.sections.length > 0) {
      if (!relativePath) throw new Error('native-chapter-operation:target-file-unavailable');
      const target = path.resolve(ctx.projectPath, relativePath);
      const relative = path.relative(path.resolve(ctx.projectPath), target);
      if (path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) {
        throw new Error('native-chapter-operation:target-file-outside-project');
      }
      const bytes = await readFile(target);
      priorChapters.push({
        chapterId: registered.id,
        relativePath: relative.replace(/\\/g, '/'),
        sha256: createHash('sha256').update(bytes).digest('hex'),
      });
    }
    const sourceBasis: PiNativeChapterSourceBasis = ctx.manualChapter?.basis ?? {
      version: 1,
      project: originalProject as Record<string, unknown>,
      style: styleSource,
      world: worldSource,
      priorChapters,
    };
    initialArtifacts[NATIVE_CHAPTER_SOURCE_BASIS] = sourceBasis;
    if (!ctx.skillExecutor?.prepareChapterOperation)
      throw new Error('native-chapter-operation:prepare-unavailable');
    await ctx.skillExecutor.prepareChapterOperation(
      ctx.sessionId,
      initialArtifacts,
      control(sourceBasis) as never,
    );
  }
  return { continuation: Boolean(gateState.continuation), landingTarget: gateState.landingTarget };
}
