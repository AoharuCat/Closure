import { resolveEnhancedConfigForSessionTrack } from '../../../../ipc/dualTrackShellHelpers';
import { createNativeContentRatingStore } from '@closure/pi-runtime-host/runtime/piDurable/nativeContentRatingStore';
import {
  createNativeEnhancedClassification,
  evaluateNativePreflightSources,
  resolveNativeEnhancedClassificationPolicy,
} from '../../nativeEnhancedClassification';
import type { NativeEnhancedConversationReceipt } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedConversation';
import { nativeEnhancedDecisionOperationId } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedDecisionAdmission';
import {
  type NativeEnhancedGoalState,
  readNativeEnhancedGoalState,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
import {
  classifyNativeEnhancedInputMedia,
  prepareNativeEnhancedMedia,
} from '../../nativeEnhancedMedia';
import type { NativeOperationSnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { nativeSourceHash } from '../../nativeOperationTool';
import type {
  EnhancedPreflightOutcome,
  ProjectHostState,
  TurnOutcome,
} from '../types/internalHostState';
import type {
  NativeDialoguePorts,
  PiNativeEnhancedGoalConsumer,
  PiNativeEnhancedGoalRunInput,
  PiNativeToolExecute,
  PiNativeTurnInput,
} from '@closure/shared-contracts';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { SupportState } from './supportState';
import type { createEnhancedConversationLifecycle } from './enhancedConversationLifecycle';
import type { createRestoreEnhancedDialogue } from './restoreEnhancedDialogue';

export function createEnhancedDialoguePreflight(
  kernel: HostKernel,
  state: SupportState,
  deps: {
    enhancedConversationService: ReturnType<
      typeof createEnhancedConversationLifecycle
    >['enhancedConversationService'];
    collectNativeProjectPreflightContext: ReturnType<
      typeof createEnhancedConversationLifecycle
    >['collectNativeProjectPreflightContext'];
    restoreEnhancedDialogue: ReturnType<typeof createRestoreEnhancedDialogue>;
  },
) {
  const {
    actor,
    enhancedPreflightChecks,
    enhancedPreflightConversations,
    enhancedPreflightOutcomes,
    exactOperationBindingInTx,
    late,
    now,
    options,
    projectPath,
  } = kernel;
  const { enhancedConversationIntakes, enhancedForceEffectiveRefs, enhancedInitialOutcomeRefs } =
    state;
  const {
    enhancedConversationService,
    collectNativeProjectPreflightContext,
    restoreEnhancedDialogue,
  } = deps;
  const prepareEnhancedDialoguePreflight = async (
    host: ProjectHostState,
    conversationId: string,
    ref: PiNativeEnhancedGoalRunInput['ref'],
    capture: NonNullable<NativeOperationSnapshot['enhancedGeneration']>,
    promptPlainText: string,
    signal: AbortSignal,
  ): Promise<{
    shouldEnterEnhanced: () => boolean;
    forceEffective: () => boolean;
    cleanup: () => void;
  }> => {
    const goalKeyHash = nativeSourceHash(ref);
    const service = await enhancedConversationService(host);
    const savedGoal = await host.runtime.adapter.transactionSyncQueued(
      (tx) => readNativeEnhancedGoalState(tx, ref)?.state,
    );
    let triggered = false;
    let effectiveShortCircuit = false;
    const cleanup = (): void => {
      enhancedPreflightChecks.delete(conversationId);
      enhancedPreflightConversations.delete(conversationId);
      enhancedPreflightOutcomes.delete(goalKeyHash);
    };
    const handle = {
      shouldEnterEnhanced: () => triggered,
      forceEffective: () => effectiveShortCircuit,
      cleanup,
    };
    if (savedGoal) {
      triggered = true;
      effectiveShortCircuit = savedGoal.effective;
      enhancedConversationIntakes.set(conversationId, { ref, operation: ref.operation });
      enhancedPreflightConversations.add(conversationId);
      return handle;
    }
    const preflightContext = await collectNativeProjectPreflightContext({
      promptText: promptPlainText,
    });
    const { config: effectiveConfig } = resolveEnhancedConfigForSessionTrack(
      projectPath,
      capture.config,
      {
        sessionId: ref.operation.sessionId,
        writingRulesR18: preflightContext.writingRulesR18 === true,
      },
    );
    const store = createNativeContentRatingStore((fn) =>
      host.runtime.adapter.transactionSyncQueued(fn),
    );
    const preflight = await evaluateNativePreflightSources({
      config: effectiveConfig,
      ...preflightContext,
      store,
    });
    if (effectiveConfig.manualEnabled || preflight.shortCircuitEffective) {
      triggered = true;
      effectiveShortCircuit = true;
      enhancedConversationIntakes.set(conversationId, { ref, operation: ref.operation });
      enhancedPreflightConversations.add(conversationId);
      return handle;
    }
    const automatic =
      (effectiveConfig.sexAuto.enabled || effectiveConfig.violenceAuto.enabled) &&
      Boolean(capture.classifier);
    if (!automatic) return handle;
    enhancedPreflightChecks.set(conversationId, async () => {
      const divertToEnhanced = async (outcome: EnhancedPreflightOutcome): Promise<void> => {
        triggered = true;
        if (outcome.kind === 'verdict' && outcome.verdict.effective && !outcome.verdict.pending) {
          effectiveShortCircuit = true;
        }
        enhancedPreflightOutcomes.set(goalKeyHash, outcome);
        enhancedConversationIntakes.set(conversationId, { ref, operation: ref.operation });
        await host.runtime.adapter.transactionSyncQueued((tx) =>
          service.admitInTx(tx, { ref, operation: ref.operation }),
        );
        enhancedPreflightConversations.add(conversationId);
      };
      try {
        const current = await host.runtime.adapter.transactionSyncQueued((tx) => {
          const root = exactOperationBindingInTx(host, tx, ref.operation, true);
          const verdict = host.runtime.authority.adjudicateInTx(
            tx,
            'conversation',
            root.conversationId,
            { actor, expectedProjectPath: projectPath },
          );
          if (!verdict.ok) throw new Error(`native-enhanced-${verdict.code}`);
          const original = root.revisions['closure.enhanced-original-input'];
          if (!original) throw new Error('native-enhanced-original-input-unavailable');
          return { root, original, cancelGeneration: verdict.binding.cancelGeneration };
        });
        const media = prepareNativeEnhancedMedia({
          projectPath,
          sessionId: ref.operation.sessionId,
          original: current.original,
        });
        const localRuntime = options.resolveLocalDecisionRuntime
          ? options.resolveLocalDecisionRuntime()
          : options.localDecisionRuntime;
        const classificationPolicy =
          options.enhancedClassificationPolicy ??
          resolveNativeEnhancedClassificationPolicy({
            capture,
            accessScopeKey: nativeSourceHash({ projectPath }),
            ...(localRuntime ? { localRuntime } : {}),
          });
        const assertPreflightCurrent = async () => {
          signal.throwIfAborted();
          media.assertCurrent();
        };
        const executePreflightDecision = (
          request: import('@closure/shared-contracts').DecisionRequest,
        ) =>
          late.ports.runNativeEnhancedDecision!({
            operation: ref.operation,
            request,
            abort: signal,
            validateSource: assertPreflightCurrent,
          });
        const tempState = {
          ref,
          effective: false,
          originalMediaRatings: [] as NonNullable<NativeEnhancedGoalState['originalMediaRatings']>,
        } as unknown as NativeEnhancedGoalState;
        const mediaVerdict = await classifyNativeEnhancedInputMedia({
          state: tempState,
          media,
          capture,
          originalSha256: nativeSourceHash(current.original),
          cancelGeneration: current.cancelGeneration,
          policyIdentity: classificationPolicy && nativeSourceHash(classificationPolicy),
          ...(classificationPolicy ? { policy: classificationPolicy } : {}),
          ...(localRuntime ? { localRuntime } : {}),
          assertCurrent: assertPreflightCurrent,
          executeDecision: executePreflightDecision,
        });
        if (mediaVerdict.effective || mediaVerdict.pending) {
          await divertToEnhanced({
            kind: 'verdict',
            verdict: {
              effective: mediaVerdict.effective,
              pending: mediaVerdict.pending,
              references: [...preflight.reusedReferences, ...mediaVerdict.references],
            },
            ...(tempState.originalMediaRatings?.length
              ? { originalMediaRatings: tempState.originalMediaRatings }
              : {}),
          });
          return;
        }
        const classification = createNativeEnhancedClassification({
          capture,
          operation: {
            operationId: nativeEnhancedDecisionOperationId(current.root.rawBlock),
            budgetRef: current.root.rawBlock.budgetRef,
            cancelGeneration: current.cancelGeneration,
            signal,
          },
          store,
          executeDecision: executePreflightDecision,
          materials: preflight.remainingMaterials,
          exemptedSafeSources:
            preflight.exemptedSafeSources + media.images.length + (media.texts?.length ?? 0),
          reusedReferences: preflight.reusedReferences,
          allowReusableSourceCache: true,
          ...(localRuntime ? { localRuntime } : {}),
          policy: classificationPolicy,
          assertCurrent: assertPreflightCurrent,
          proofPayload: async (proof) => {
            await assertPreflightCurrent();
            if (
              !capture.classifier ||
              nativeSourceHash(proof.selection) !== nativeSourceHash(capture.classifier) ||
              !classificationPolicy ||
              nativeSourceHash(proof.policy) !== nativeSourceHash(classificationPolicy)
            ) {
              return false;
            }
            if (proof.kind === 'prompt') return proof.promptText === media.text;
            return false;
          },
        });
        const contentVerdict = await classification(tempState);
        const combined = {
          effective: mediaVerdict.effective || contentVerdict.effective,
          pending: contentVerdict.pending,
          references: [...mediaVerdict.references, ...contentVerdict.references],
        };
        if (combined.effective || combined.pending) {
          await divertToEnhanced({
            kind: 'verdict',
            verdict: combined,
            ...(tempState.originalMediaRatings?.length
              ? { originalMediaRatings: tempState.originalMediaRatings }
              : {}),
          });
        }
      } catch (cause) {
        if (signal.aborted) throw cause;
        await divertToEnhanced({ kind: 'error', error: cause });
      }
    });
    return {
      shouldEnterEnhanced: () => triggered,
      forceEffective: () => effectiveShortCircuit,
      cleanup,
    };
  };
  const releaseEnhancedDialogue = async (
    host: ProjectHostState,
    ref: PiNativeEnhancedGoalRunInput['ref'],
    family: 'chat' | 'research',
    signal: AbortSignal,
    tools: {
      executeTool: PiNativeToolExecute;
      resolveTools: NonNullable<PiNativeTurnInput['resolveTools']>;
      prepareSolverTools?: PiNativeEnhancedGoalConsumer['prepareSolverTools'];
      onEvent?: PiNativeTurnInput['onEvent'];
    },
    outcome?: TurnOutcome,
    optionsForRelease?: { forceEffective?: boolean },
  ) => {
    const descriptor = {
      ref,
      family,
      role: family === 'research' ? 'researcher-agent' : 'dialogue-root',
      fields: [{ name: 'content', type: 'string' as const }],
      materials: [],
    };
    const restored = await restoreEnhancedDialogue(host, descriptor, signal, tools, outcome);
    const goalKeyHash = nativeSourceHash(ref);
    if (optionsForRelease?.forceEffective) enhancedForceEffectiveRefs.add(goalKeyHash);
    if (outcome !== undefined) enhancedInitialOutcomeRefs.add(goalKeyHash);
    let goal: Awaited<ReturnType<NonNullable<NativeDialoguePorts['runNativeEnhancedGoal']>>>;
    try {
      goal = await late.ports.runNativeEnhancedGoal!(
        { ...descriptor, abort: signal, validateSource: restored.validateSource },
        restored.consumer,
      );
    } finally {
      enhancedForceEffectiveRefs.delete(goalKeyHash);
      enhancedInitialOutcomeRefs.delete(goalKeyHash);
    }
    if (!goal.view.completed || goal.view.publication !== 'confirmed' || !goal.receipt)
      throw new Error('native-enhanced-dialogue-goal-pending', { cause: goal });
    const publication = goal.receipt as unknown as NativeEnhancedConversationReceipt;
    const raw = await host.runtime.adapter.get<{ record: string }>(
      'SELECT record FROM entries WHERE id=? AND conversation_id=?',
      publication.entryId,
      Number(publication.conversationId),
    );
    const message = raw ? (JSON.parse(raw.record).model?.[0] as AssistantMessage) : undefined;
    if (!message || message.role !== 'assistant')
      throw new Error('native-enhanced-dialogue-released-answer-unavailable');
    return { answerEntryId: String(publication.entryId), message };
  };
  return { prepareEnhancedDialoguePreflight, releaseEnhancedDialogue };
}
