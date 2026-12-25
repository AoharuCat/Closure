import {
  extractProjectPostWriteDepth,
  type ModelRef,
  type PiNativeEnhancedAttempt,
  type PostWriteDepthAxis,
  type SlotAssignment,
  type WorldPatchAxis,
} from '@closure/shared-contracts';
import type { CheckpointStage, RunSnapshot } from '../../contracts/run';
import { getSession } from '../../agent/session';
import { logger } from '../../logger';
import {
  resolveChapterChainPostWriteMode,
  type ChapterChainPostWriteMode,
  type createStandardChapterChainNodes,
} from '../../nodes/chapter-chain';
import { resolveEpisodeId } from '../../nodes/chapter-nodes';
import type { PostWriteBudgetPolicy } from '../../nodes/compactChapterChain';
import { FEEDBACK_LEDGER_NODE_ID } from '../../nodes/feedback-ledger-node';
import {
  runWithNativeChapterEnhancedAttempt,
  type createNativeChapterOperation,
} from '../../nodes/native-chapter-operation';
import { buildCompactPostWriteNodes } from '../../nodes/postWriteCompactPipeline';
import {
  createWorldExtractorNode,
  type WorldStateEventsArtifact,
} from '../../nodes/world-extractor-node';
import type { ToolResult } from '../../types';
import {
  assignmentFallbackChain,
  assignmentModelRef,
  assignmentThinkingControl,
  type resolveTaskModel,
} from '../taskModelRouting';
import { isAbortError } from './eventsAndGuards';
import { readProjectYamlOnce } from './leaderContextLoaders';
import type { WorkflowRuntime } from './types/workflowRuntimeContract';
import type { WorkflowRuntimeContext } from './types/runtimeOptionsAndLeaderTypes';

export interface PreChainDirectState {
  directTrigger: boolean;
  directModelRef?: ModelRef;
  directAttempt?: PiNativeEnhancedAttempt;
}

export async function resolveRuntimePostWriteConfig(params: {
  operationArtifacts: Record<string, unknown>;
  optionsPostWriteMode?: ChapterChainPostWriteMode;
  optionsProjectPostWriteDepth?: PostWriteDepthAxis;
  optionsPostWriteBudgetPolicy?: PostWriteBudgetPolicy;
  wantResume: boolean;
  projectPath?: string;
}): Promise<{
  projectPostWriteDepth?: PostWriteDepthAxis;
  postWriteMode: ChapterChainPostWriteMode;
  postWriteBudgetPolicy?: PostWriteBudgetPolicy;
}> {
  const { operationArtifacts, wantResume, projectPath } = params;
  const artifactProjectPostWriteDepth = extractProjectPostWriteDepth(
    operationArtifacts.creative_preferences,
  );
  let diskYamlPostWriteDepth: PostWriteDepthAxis | undefined;
  if (projectPath && (wantResume || params.optionsProjectPostWriteDepth === undefined)) {
    const latestProjectYaml = await readProjectYamlOnce(projectPath);
    if (latestProjectYaml.kind === 'ok') {
      diskYamlPostWriteDepth = extractProjectPostWriteDepth(
        latestProjectYaml.doc.creative_preferences,
      );
    }
  }
  const projectPostWriteDepth = wantResume
    ? (diskYamlPostWriteDepth ??
      params.optionsProjectPostWriteDepth ??
      artifactProjectPostWriteDepth)
    : (params.optionsProjectPostWriteDepth ??
      artifactProjectPostWriteDepth ??
      diskYamlPostWriteDepth);
  if (projectPostWriteDepth && projectPostWriteDepth !== artifactProjectPostWriteDepth) {
    const prevPrefs =
      operationArtifacts.creative_preferences &&
      typeof operationArtifacts.creative_preferences === 'object' &&
      !Array.isArray(operationArtifacts.creative_preferences)
        ? (operationArtifacts.creative_preferences as Record<string, unknown>)
        : {};
    operationArtifacts.creative_preferences = {
      ...prevPrefs,
      post_write_depth: projectPostWriteDepth,
    };
  }
  const artifactPostWriteMode: ChapterChainPostWriteMode | undefined =
    operationArtifacts.post_write_mode === 'full_5axis' ||
    operationArtifacts.post_write_mode === 'compact_budgeted'
      ? operationArtifacts.post_write_mode
      : undefined;
  const diskDepthChangedOnResume =
    wantResume &&
    diskYamlPostWriteDepth !== undefined &&
    diskYamlPostWriteDepth !== artifactProjectPostWriteDepth;
  const effectivePostWriteModeHint =
    params.optionsPostWriteMode ?? (diskDepthChangedOnResume ? undefined : artifactPostWriteMode);
  const postWriteMode = resolveChapterChainPostWriteMode({
    postWriteMode: effectivePostWriteModeHint,
    ...(projectPostWriteDepth ? { projectPostWriteDepth } : {}),
  });
  if (
    !artifactPostWriteMode ||
    params.optionsPostWriteMode ||
    artifactPostWriteMode !== postWriteMode
  ) {
    operationArtifacts.post_write_mode = postWriteMode;
  }
  const rawBp = operationArtifacts.post_write_budget_policy as { mode?: unknown } | undefined;
  const artifactBudgetPolicy =
    rawBp && typeof rawBp === 'object' && !Array.isArray(rawBp) && typeof rawBp.mode === 'string'
      ? (rawBp as PostWriteBudgetPolicy)
      : undefined;
  const postWriteBudgetPolicy = params.optionsPostWriteBudgetPolicy ?? artifactBudgetPolicy;
  if (postWriteBudgetPolicy && (!artifactBudgetPolicy || params.optionsPostWriteBudgetPolicy)) {
    operationArtifacts.post_write_budget_policy = postWriteBudgetPolicy;
  }
  return { projectPostWriteDepth, postWriteMode, postWriteBudgetPolicy };
}

type ChapterNativeOperation = ReturnType<typeof createNativeChapterOperation>;
type StandardNodeDeltaHandler = Parameters<typeof createStandardChapterChainNodes>[4];
type ChapterChainNodeDef = ReturnType<typeof createStandardChapterChainNodes>['chain'][number];

interface PostWriteNodeWrapContext {
  parentSessionId: string;
  childSessionId: string;
  projectPath: string;
  signal: AbortSignal;
  worldMergeNodeId: string;
  postWriteBudgetPolicy?: PostWriteBudgetPolicy;
  preChainDirect?: PreChainDirectState;
  nativeDialogue?: WorkflowRuntimeContext['nativeDialogue'];
  operation: ChapterNativeOperation;
  effectiveTaskModelResolver: (
    slot: Parameters<typeof resolveTaskModel>[0],
  ) => SlotAssignment | undefined;
  onNodeDelta?: StandardNodeDeltaHandler;
  isChapterSafetyRefusalCause: (cause: unknown) => boolean;
  persistChainSnapshot: (parentSessionId: string, stage: CheckpointStage, run: RunSnapshot) => void;
  persistDurableChainCheckpoint: (
    parentSessionId: string,
    stage: CheckpointStage,
    run: RunSnapshot,
    childSessionId: string,
  ) => Promise<void>;
}

async function probePostWriteSafetyFallback(
  ctx: PostWriteNodeWrapContext,
  run: RunSnapshot,
  promptTag: string,
): Promise<{ fallbackAttempt?: PiNativeEnhancedAttempt; fallbackModelRef?: ModelRef }> {
  let fallbackAttempt = ctx.preChainDirect?.directAttempt;
  let fallbackModelRef = ctx.preChainDirect?.directModelRef;
  if (ctx.nativeDialogue?.prepareNativeEnhancedChapter) {
    const boundOp = await ctx.operation.checkpointOperation();
    if (boundOp) {
      const target = run.artifacts.native_enhanced_chapter_target as
        | { chapterId?: string }
        | undefined;
      const epId = resolveEpisodeId(run.artifacts.chapter_brief_input);
      const draftText =
        typeof (run.artifacts['draft.initial'] as { text?: unknown } | undefined)?.text === 'string'
          ? (run.artifacts['draft.initial'] as { text: string }).text
          : '';
      try {
        const probe = await ctx.nativeDialogue.prepareNativeEnhancedChapter({
          operation: boundOp,
          goalKey: `chapter:${JSON.stringify({ sessionId: ctx.parentSessionId, runId: run.runId })}`,
          family: run.artifacts.revision_intent ? 'revise' : 'write',
          chapterId: target?.chapterId ?? epId ?? '',
          runId: run.runId,
          preChainDirectCheck: {
            promptText: `[r18] ${promptTag} safety-refusal-fallback\n${draftText.slice(0, 1200)}`,
            ...(epId ? { episodeId: epId } : {}),
          },
        });
        if (probe?.directAttempt) fallbackAttempt = probe.directAttempt;
        if (probe?.directModelRef) fallbackModelRef = probe.directModelRef;
      } catch (err) {
        if (isAbortError(err) || ctx.signal.aborted) throw err;
      }
    }
  }
  return { fallbackAttempt, fallbackModelRef };
}

function recordSafetyFallbackAudit(
  run: RunSnapshot,
  key: string,
  fallbackModelRef: ModelRef | undefined,
  recovered: boolean,
): void {
  const prevAudit =
    (run.artifacts['world_extractor_safety_fallback'] as Record<string, unknown> | undefined) ?? {};
  run.artifacts['world_extractor_safety_fallback'] = {
    ...prevAudit,
    [key]: {
      triggered: true,
      ...(fallbackModelRef ? { modelRef: fallbackModelRef } : {}),
      recovered,
    },
  };
}

export function wrapChapterChainPostWriteNode(
  def: ChapterChainNodeDef,
  ctx: PostWriteNodeWrapContext,
): ChapterChainNodeDef {
  if (def.id.startsWith('world-extractor-')) {
    const axis = def.id.slice('world-extractor-'.length) as WorldPatchAxis;
    return {
      ...def,
      node: {
        ...def.node,
        async run(input) {
          const firstResult = await def.node.run(input);
          const firstOutcome = (firstResult.artifact as { outcome?: unknown } | undefined)?.outcome;
          if (
            firstOutcome !== 'extraction-failed' ||
            !ctx.isChapterSafetyRefusalCause(ctx.operation.peekNativeFailure())
          ) {
            return firstResult;
          }
          ctx.operation.clearNativeFailure();
          const { fallbackAttempt, fallbackModelRef } = await probePostWriteSafetyFallback(
            ctx,
            input.run,
            `world-extractor-${axis}`,
          );
          if (!fallbackAttempt && !fallbackModelRef) return firstResult;
          logger.warn(
            { sessionId: ctx.parentSessionId, nodeId: def.id, axis, fallbackModelRef },
            'world-extractor E1 hit safety refusal; retrying via low-refusal direct model fallback',
          );
          const extractionSlot = ctx.effectiveTaskModelResolver('extraction');
          const fallbackNode = createWorldExtractorNode(axis, {
            generate: ctx.operation.generate,
            modelRef: fallbackModelRef ?? assignmentModelRef(extractionSlot),
            thinking: assignmentThinkingControl(extractionSlot),
            fallbacks: assignmentFallbackChain(extractionSlot),
            taskType: 'extraction',
            signal: ctx.signal,
            ...(ctx.onNodeDelta
              ? {
                  onDelta: (d) =>
                    ctx.onNodeDelta!({
                      nodeId: def.id,
                      role: `event-extractor-${axis}`,
                      messageId: d.messageId,
                      channel: d.channel,
                      delta: d.delta,
                    }),
                }
              : {}),
          });
          const retried = fallbackAttempt
            ? await runWithNativeChapterEnhancedAttempt('extraction', fallbackAttempt, () =>
                fallbackNode.run(input),
              )
            : await fallbackNode.run(input);
          recordSafetyFallbackAudit(
            input.run,
            axis,
            fallbackModelRef,
            (retried.artifact as { outcome?: unknown } | undefined)?.outcome === 'succeeded',
          );
          return retried;
        },
      },
    };
  }
  if (def.id === 'post-write-extract') {
    return {
      ...def,
      node: {
        ...def.node,
        async run(input) {
          const firstResult = await def.node.run(input);
          const firstArt = firstResult.artifact as
            | {
                ok?: unknown;
                primaryError?: unknown;
                entityChannelDegraded?: unknown;
                entityChannelError?: unknown;
              }
            | undefined;
          const channelFailed = firstArt?.ok === false || firstArt?.entityChannelDegraded === true;
          const refusalCandidates = [
            ctx.operation.peekNativeFailure(),
            typeof firstArt?.primaryError === 'string' ? firstArt.primaryError : undefined,
            typeof firstArt?.entityChannelError === 'string'
              ? firstArt.entityChannelError
              : undefined,
          ];
          const hitSafetyRefusal = refusalCandidates.some(
            (cause) => cause !== undefined && ctx.isChapterSafetyRefusalCause(cause),
          );
          if (!channelFailed || !hitSafetyRefusal) {
            return firstResult;
          }
          ctx.operation.clearNativeFailure();
          const { fallbackAttempt, fallbackModelRef } = await probePostWriteSafetyFallback(
            ctx,
            input.run,
            'post-write-extract',
          );
          if (!fallbackAttempt && !fallbackModelRef) return firstResult;
          logger.warn(
            { sessionId: ctx.parentSessionId, nodeId: def.id, fallbackModelRef },
            'post-write-extract hit safety refusal; retrying via low-refusal direct model fallback',
          );
          const extractionSlot = ctx.effectiveTaskModelResolver('extraction');
          const [fallbackExtractDef] = buildCompactPostWriteNodes({
            llmDeps: {
              generate: ctx.operation.generate,
              modelRef: fallbackModelRef ?? assignmentModelRef(extractionSlot),
              fallbacks: assignmentFallbackChain(extractionSlot),
              signal: ctx.signal,
            },
            projectPath: ctx.projectPath,
            sessionId: ctx.childSessionId,
            ...(ctx.postWriteBudgetPolicy ? { budgetPolicy: ctx.postWriteBudgetPolicy } : {}),
            ...(ctx.onNodeDelta ? { onNodeDelta: ctx.onNodeDelta } : {}),
          });
          const retried = fallbackAttempt
            ? await runWithNativeChapterEnhancedAttempt('extraction', fallbackAttempt, () =>
                fallbackExtractDef!.node.run(input),
              )
            : await fallbackExtractDef!.node.run(input);
          const retriedArt = retried.artifact as
            | { ok?: unknown; entityChannelDegraded?: unknown }
            | undefined;
          recordSafetyFallbackAudit(
            input.run,
            'post-write-extract',
            fallbackModelRef,
            retriedArt?.ok === true && retriedArt?.entityChannelDegraded !== true,
          );
          return retried;
        },
      },
    };
  }
  let wrappedDef = def;
  if (
    (def.id === FEEDBACK_LEDGER_NODE_ID || def.id === 'post-write-settle') &&
    ctx.nativeDialogue?.persistNativeChapterCheckpoint
  ) {
    const innerNode = wrappedDef.node;
    wrappedDef = {
      ...wrappedDef,
      node: {
        ...innerNode,
        async run(input) {
          ctx.persistChainSnapshot(ctx.parentSessionId, 'final', input.run);
          await ctx.persistDurableChainCheckpoint(
            ctx.parentSessionId,
            'final',
            input.run,
            ctx.childSessionId,
          );
          return innerNode.run(input);
        },
      },
    };
  }
  if (def.id !== ctx.worldMergeNodeId) return wrappedDef;
  const innerMergeNode = wrappedDef.node;
  return {
    ...wrappedDef,
    node: {
      ...innerMergeNode,
      async run(input) {
        const result = await innerMergeNode.run(input);
        const world = (
          result.stateKey === 'world_state.events'
            ? result.artifact
            : input.run.artifacts['world_state.events']
        ) as WorldStateEventsArtifact | undefined;
        if (world && (world.writeErrors?.length || world.generation?.published === false)) {
          input.run.artifacts[result.stateKey] = result.artifact;
          return {
            stateKey: def.id,
            artifact: {
              error: true,
              nodeId: def.id,
              message:
                (world.writeErrors ?? []).map((error) => error.error).join('; ') ||
                world.generation?.detail ||
                'world-generation-not-published',
            },
          };
        }
        return result;
      },
    },
  };
}

export async function resumeManualDerivedChapterChain(params: {
  runtime: Pick<WorkflowRuntime, 'runChapterChain'>;
  sessionId: string;
  nativeOperation: NonNullable<
    NonNullable<Parameters<WorkflowRuntime['runChapterChain']>[2]>['nativeOperation']
  >;
  landingResult: ToolResult;
  abort: AbortSignal;
  emitChainEvent?: NonNullable<Parameters<WorkflowRuntime['runChapterChain']>[2]>['emitChainEvent'];
}): Promise<ToolResult> {
  const sessionProjectPath = getSession(params.sessionId)?.projectPath;
  let diskProjectPostWriteDepth: PostWriteDepthAxis | undefined;
  if (sessionProjectPath) {
    const latestProjectYaml = await readProjectYamlOnce(sessionProjectPath);
    if (latestProjectYaml.kind === 'ok') {
      diskProjectPostWriteDepth = extractProjectPostWriteDepth(
        latestProjectYaml.doc.creative_preferences,
      );
    }
  }
  const projectPostWriteDepth =
    diskProjectPostWriteDepth ??
    extractProjectPostWriteDepth(
      (params.nativeOperation.basis?.project as Record<string, unknown> | undefined)
        ?.creative_preferences,
    );
  const summary = await params.runtime.runChapterChain(
    params.sessionId,
    {},
    {
      resume: { fromSnapshot: true },
      retryDerived: true,
      abort: params.abort,
      nativeOperation: params.nativeOperation,
      ...(projectPostWriteDepth ? { projectPostWriteDepth } : {}),
      ...(params.emitChainEvent ? { emitChainEvent: params.emitChainEvent } : {}),
    },
  );
  return {
    ...params.landingResult,
    metadata: {
      ...params.landingResult.metadata,
      derivedStatus: summary.status,
      ...(summary.status === 'completed'
        ? {}
        : { type: 'workbench-chapter-recovery', reason: summary.errors.join('; ') }),
    },
  };
}
