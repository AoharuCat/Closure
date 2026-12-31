import { logger } from '../../logger';
import {
  type NativeChapterOperation,
  runWithNativeChapterEnhancedAttempt,
} from '../../nodes/native-chapter-operation';
import {
  extractChapterRuleOverrides,
  loadProjectWritingRulesSync,
} from '../../writing-rules/projectRulesLoader';
import { resolveAdultModelRoutingHint } from '../../writing-rules/welfareAndIntimacyCompiler';
import type { PiNativeOperationRef, SlotAssignment } from '@closure/shared-contracts';
import { assignmentModelRef, resolveTaskModel } from '../taskModelRouting';
import { createStandardChapterChainNodes } from '../../nodes/chapter-chain';
import { resolveEpisodeId } from '../../nodes/chapter-nodes';
import {
  CHAIN_RUN_SENTINEL_NODE_ID,
  type ChainNodeDonePauseKind,
  type SessionState,
} from '../../types';
import { isAbortError } from './eventsAndGuards';
import type { NativeDialogueBridge } from './nativeDialogueBridge';
import {
  resolveRuntimePostWriteConfig,
  wrapChapterChainPostWriteNode,
  type PreChainDirectState,
} from './chapterChainPostWriteRuntime';
import type { ChapterEnhancedAndRestorers } from './chapterEnhancedAndRestorers';
import type { ChapterCheckpointsAndOperations } from './chapterCheckpointsAndOperations';
import type { WorkflowRuntimeContext } from './types/runtimeOptionsAndLeaderTypes';
import type { WorkflowRuntime } from './types/workflowRuntimeContract';

type RunChapterChainOptions = Parameters<WorkflowRuntime['runChapterChain']>[2];

export async function prepareChapterChainPrecheckAndNodes(input: {
  ctx: WorkflowRuntimeContext;
  bridge: Pick<NativeDialogueBridge, 'makeChainNativeLoopFactory'>;
  chapterOps: Pick<
    ChapterCheckpointsAndOperations,
    'persistChainSnapshot' | 'persistDurableChainCheckpoint'
  >;
  chapterEnhanced: Pick<ChapterEnhancedAndRestorers, 'isChapterSafetyRefusalCause'>;
  parentSessionId: string;
  childSession: SessionState;
  operation: NativeChapterOperation;
  operationArtifacts: Record<string, unknown>;
  options: RunChapterChainOptions;
  requirement: string;
  signal: AbortSignal;
  wantResume: boolean;
  emitters: {
    onNodeDelta: Parameters<typeof createStandardChapterChainNodes>[4];
    onNodeDone?: (
      nodeId: string,
      status: string,
      pauseKind?: ChainNodeDonePauseKind,
      meta?: { error?: string; phaseLabel?: string },
    ) => void;
    onChainModelFallback: Parameters<typeof createStandardChapterChainNodes>[5];
    onNodeArtifact: Parameters<typeof createStandardChapterChainNodes>[6];
    onChainToolCall: Parameters<typeof createStandardChapterChainNodes>[7];
  };
}) {
  const {
    ctx,
    bridge,
    chapterOps,
    chapterEnhanced,
    parentSessionId,
    childSession,
    operation,
    operationArtifacts,
    options,
    requirement,
    signal,
    wantResume,
    emitters,
  } = input;
  const { nativeDialogue } = ctx;

  let preChainDirect: PreChainDirectState | undefined;
  let preChainDirectExecuted = false;
  if (
    !wantResume &&
    !options?.enhancedCandidateOnly &&
    nativeDialogue?.prepareNativeEnhancedChapter
  ) {
    const preOp: PiNativeOperationRef | undefined = options?.nativeOperation?.manual
      ? { ...options.nativeOperation.manual.operation }
      : options?.nativeOperation?.original?.sessionId
        ? {
            projectPath: childSession.projectPath,
            sessionId: options.nativeOperation.original.sessionId,
            originalRequestId: options.nativeOperation.original.originalRequestId,
          }
        : undefined;
    const preTarget = operationArtifacts.native_enhanced_chapter_target as
      | { chapterId?: string; title?: string }
      | undefined;
    const preEpisodeId = resolveEpisodeId(operationArtifacts.chapter_brief_input);
    const preWritingRules = loadProjectWritingRulesSync(
      childSession.projectPath,
      operationArtifacts,
    );
    const preChapterOverrides = extractChapterRuleOverrides(operationArtifacts, {
      projectPath: childSession.projectPath,
      chapterId: preTarget?.chapterId,
      episodeId: preEpisodeId,
    });
    const preRoutingHint = preWritingRules
      ? resolveAdultModelRoutingHint(
          preWritingRules,
          preChapterOverrides?.distributionPolicy,
          assignmentModelRef(resolveTaskModel('writer-draft'))?.modelId,
        )
      : undefined;
    if (preRoutingHint?.warningTag) {
      logger.warn(
        {
          sessionId: parentSessionId,
          chapterId: preTarget?.chapterId,
          warningTag: preRoutingHint.warningTag,
        },
        'chapter chain precheck: high-refusal commercial model detected for adult-unlocked chapter',
      );
    }
    const prePromptText = [
      requirement,
      typeof operationArtifacts.settings_context === 'string'
        ? operationArtifacts.settings_context
        : '',
      operationArtifacts.chapter_brief_input
        ? JSON.stringify(operationArtifacts.chapter_brief_input)
        : '',
      preRoutingHint?.requiresLowRefusalModel ? '[r18] adult_native_r18 internal_unlocked' : '',
    ]
      .filter(Boolean)
      .join('\n');
    if (preOp) {
      try {
        const probe = await nativeDialogue.prepareNativeEnhancedChapter({
          operation: preOp,
          goalKey: `chapter:${JSON.stringify({ sessionId: parentSessionId, runId: 'precheck' })}`,
          family: operationArtifacts.revision_intent ? 'revise' : 'write',
          chapterId: preTarget?.chapterId ?? preEpisodeId ?? '',
          runId: 'precheck',
          preChainDirectCheck: {
            promptText: prePromptText,
            ...(preEpisodeId ? { episodeId: preEpisodeId } : {}),
          },
        });
        if (probe?.directTrigger) {
          preChainDirect = {
            directTrigger: true,
            ...(probe.directModelRef ? { directModelRef: probe.directModelRef } : {}),
            ...(probe.directAttempt ? { directAttempt: probe.directAttempt } : {}),
          };
        }
      } catch (err) {
        if (isAbortError(err) || signal.aborted) throw err;
        // Ignore pre-check when test/stub ports do not support preChainDirectCheck.
      }
    }
  }

  const effectiveTaskModelResolver = (
    slot: Parameters<typeof resolveTaskModel>[0],
  ): SlotAssignment | undefined => {
    if (slot === 'writer-draft' && preChainDirect?.directTrigger && preChainDirect.directModelRef) {
      return {
        keyId: preChainDirect.directModelRef.keyId,
        modelId: preChainDirect.directModelRef.modelId,
      };
    }
    return resolveTaskModel(slot);
  };

  const { projectPostWriteDepth, postWriteMode, postWriteBudgetPolicy } =
    await resolveRuntimePostWriteConfig({
      operationArtifacts,
      optionsPostWriteMode: options?.postWriteMode,
      optionsProjectPostWriteDepth: options?.projectPostWriteDepth,
      optionsPostWriteBudgetPolicy: options?.postWriteBudgetPolicy,
      wantResume,
      projectPath: childSession.projectPath,
    });

  const standardChain = createStandardChapterChainNodes(
    operation.generate,
    effectiveTaskModelResolver,
    childSession,
    signal,
    emitters.onNodeDelta,
    emitters.onChainModelFallback,
    emitters.onNodeArtifact,
    emitters.onChainToolCall,
    bridge.makeChainNativeLoopFactory(childSession, operation),
    {
      postWriteMode,
      ...(projectPostWriteDepth ? { projectPostWriteDepth } : {}),
      ...(postWriteBudgetPolicy ? { postWriteBudgetPolicy } : {}),
      ...(emitters.onNodeDone
        ? {
            onChainPhase: (phaseLabel) => {
              emitters.onNodeDone!(CHAIN_RUN_SENTINEL_NODE_ID, 'running', undefined, {
                phaseLabel,
              });
            },
          }
        : {}),
    },
  );
  const { loops: chainLoops, roles: chainRoles } = standardChain;
  const chainNodes = standardChain.chain.map((def) => {
    if (
      def.id === chainRoles.draftWriter &&
      preChainDirect?.directTrigger &&
      !options?.enhancedCandidateOnly
    ) {
      return {
        ...def,
        node: {
          ...def.node,
          async run(runInput: Parameters<typeof def.node.run>[0]) {
            let attempt = preChainDirect?.directAttempt;
            if (nativeDialogue?.prepareNativeEnhancedChapter) {
              const boundOp = await operation.checkpointOperation();
              if (boundOp) {
                const preTarget = runInput.run.artifacts.native_enhanced_chapter_target as
                  | { chapterId?: string }
                  | undefined;
                const preEpisodeId = resolveEpisodeId(runInput.run.artifacts.chapter_brief_input);
                const prePromptText = [
                  requirement,
                  typeof runInput.run.artifacts.settings_context === 'string'
                    ? runInput.run.artifacts.settings_context
                    : '',
                  runInput.run.artifacts.chapter_brief_input
                    ? JSON.stringify(runInput.run.artifacts.chapter_brief_input)
                    : '',
                ]
                  .filter(Boolean)
                  .join('\n');
                try {
                  const boundProbe = await nativeDialogue.prepareNativeEnhancedChapter({
                    operation: boundOp,
                    goalKey: `chapter:${JSON.stringify({ sessionId: parentSessionId, runId: runInput.run.runId })}`,
                    family: runInput.run.artifacts.revision_intent ? 'revise' : 'write',
                    chapterId: preTarget?.chapterId ?? preEpisodeId ?? '',
                    runId: runInput.run.runId,
                    preChainDirectCheck: {
                      promptText: prePromptText,
                      ...(preEpisodeId ? { episodeId: preEpisodeId } : {}),
                    },
                  });
                  if (boundProbe?.directAttempt) attempt = boundProbe.directAttempt;
                } catch (err) {
                  if (isAbortError(err) || signal.aborted) throw err;
                  // Keep pre-chain attempt when isolated test stub omits bound precheck.
                }
              }
            }
            preChainDirectExecuted = true;
            return attempt
              ? runWithNativeChapterEnhancedAttempt('writer-draft', attempt, () =>
                  def.node.run(runInput),
                )
              : def.node.run(runInput);
          },
        },
      };
    }
    return wrapChapterChainPostWriteNode(def, {
      parentSessionId,
      childSessionId: childSession.id,
      projectPath: childSession.projectPath,
      signal,
      worldMergeNodeId: chainRoles.worldMerge,
      postWriteBudgetPolicy,
      preChainDirect,
      nativeDialogue,
      operation,
      effectiveTaskModelResolver,
      onNodeDelta: emitters.onNodeDelta,
      isChapterSafetyRefusalCause: chapterEnhanced.isChapterSafetyRefusalCause,
      persistChainSnapshot: chapterOps.persistChainSnapshot,
      persistDurableChainCheckpoint: chapterOps.persistDurableChainCheckpoint,
    });
  });

  return {
    chainNodes,
    chainLoops,
    chainRoles,
    preChainDirect,
    wasPreChainDirectExecuted: () => preChainDirectExecuted,
  };
}
