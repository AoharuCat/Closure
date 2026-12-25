import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { resolveModel } from '@closure/pi-runtime-host/runtime/modelGateway/modelResolution';
import { createNativeChapterSourceValidator } from '../../../nativeChapterSourceReceipt';
import { bindNativeEnhancedBudget } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedBudget';
import { captureNativeModelBilling } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedModelBilling';
import {
  type NativeConfiguredRole,
  type NativeOperationSnapshot,
  OPERATION_CALL_KEY_REVISION,
  OPERATION_REVISION,
  parseNativeConfiguredRole,
  readNativeOperationCapture,
  serializeNativeOperationSnapshotWithBlobs,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { captureNativeToolManifest as captureToolManifest } from '../../nativeOperationTool';
import { readNativeOrdinarySource } from '../../nativeOrdinarySource';
import { qualifyNativeOriginalAnswer } from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import { stagePendingPiBlobs } from '@closure/pi-runtime-host/runtime/piDurable/piBlobStore';
import {
  readWorkbenchChildRound,
  WORKBENCH_CHILD_ROUND_ACTION_REVISION,
  WORKBENCH_CHILD_ROUND_REVISION,
} from '@closure/pi-runtime-host/runtime/piDurable/workbenchChildRounds';
import { stripSessionStateTrailer } from '@closure/pi-runtime-host/runtime/piDurable/dialogueHost/hostTurnHelpers';
import { TURN_CONTROLS_REVISION } from '../types/internalHostState';
import { sessionRefusal } from '../types/ownerGuards';
import type {
  PiNativeOperationRef,
  PiNativeTurnInput,
  PiNativeTurnResult,
  PiRunBudgetBindingBlock,
} from '@closure/shared-contracts';
import type { Conversation } from '@earendil-works/pi-durable';
import type { DomainPortsDeps } from './domainPortsDeps';
import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { ProjectHostState } from '../types/internalHostState';

export async function prepareNativeTurnAuthorCapture(params: {
  deps: DomainPortsDeps;
  host: ProjectHostState;
  conversation: Conversation;
  input: PiNativeTurnInput;
  authorCapture: ReturnType<typeof readNativeOperationCapture> | undefined;
  branchParent: string | undefined;
  branchBudget: PiRunBudgetBindingBlock | undefined;
  childRound: ReturnType<typeof readWorkbenchChildRound> | undefined;
  sourcePorts: {
    readOriginalSourceRevisions: (arg: {
      operation: PiNativeOperationRef;
    }) => Promise<Record<string, string>>;
    readReceipts: (arg: {
      operation: PiNativeOperationRef;
      expectedSourceRevisions: Readonly<Record<string, string>>;
    }) => Promise<ReturnType<HostKernel['readOperationSourceReceiptsInTx']>>;
  };
  operationBudget: PiRunBudgetBindingBlock | undefined;
  cap: number | undefined;
  ordinarySource: Awaited<ReturnType<typeof createNativeChapterSourceValidator>> | undefined;
}): Promise<
  | PiNativeTurnResult
  | {
      kind: 'ok';
      input: PiNativeTurnInput;
      operationBudget: PiRunBudgetBindingBlock | undefined;
      cap: number | undefined;
      ordinarySource: Awaited<ReturnType<typeof createNativeChapterSourceValidator>> | undefined;
    }
> {
  const {
    deps,
    host,
    conversation,
    authorCapture,
    branchParent,
    branchBudget,
    childRound,
    sourcePorts,
  } = params;
  let { input, operationBudget, cap, ordinarySource } = params;
  const { exactOperationBindingInTx, options, projectPath } = deps.kernel;
  const { configuredRoleCap } = deps.enhanced;
  const { nativeUserContent } = deps.tools;
  const { mapThinkingLevel, resolveTurnRunBudget } = deps.turnEngine;
  if (authorCapture !== undefined) {
    try {
      const ref = {
        projectPath,
        sessionId: input.sessionId,
        originalRequestId: input.followUpOfRequestId ?? input.requestId,
      };
      const saved = await host.runtime.adapter.get<{ binding_json: string }>(
        'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
        String(conversation.id),
        ref.originalRequestId,
      );
      let snapshot: NativeOperationSnapshot;
      let revisions: Record<string, string>;
      if (
        saved !== undefined &&
        childRound !== undefined &&
        input.followUpOfRequestId === undefined
      ) {
        const replay = await host.runtime.adapter.transactionSyncQueued((tx) => {
          const binding = JSON.parse(saved.binding_json);
          if (
            binding.authority?.revisions?.[WORKBENCH_CHILD_ROUND_ACTION_REVISION] !==
              input.childRoundActionId ||
            nativeSourceHash(
              JSON.parse(binding.authority.revisions[WORKBENCH_CHILD_ROUND_REVISION] ?? 'null'),
            ) !== nativeSourceHash(input.childRoundTarget)
          )
            return sessionRefusal('workbench-child-round-action-conflict');
          const row = tx.getSync<{ record: string }>(
            'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
            Number(conversation.id),
            input.requestId,
          );
          const submission = JSON.parse(row?.record ?? 'null');
          if (submission?.status !== 'done')
            return sessionRefusal('workbench-child-round-action-recovery-required');
          const entry = JSON.parse(
            tx.getSync<{ record: string }>(
              'SELECT record FROM entries WHERE conversation_id=? AND id=?',
              Number(conversation.id),
              submission.entry,
            )?.record ?? 'null',
          );
          if (
            nativeSourceHash(stripSessionStateTrailer(entry?.model?.[0]?.content ?? null)) !==
            nativeSourceHash(
              stripSessionStateTrailer(nativeUserContent(input.userContent, input.sessionId)),
            )
          )
            return sessionRefusal('workbench-child-round-action-content-conflict');
          const answer = JSON.parse(
            tx.getSync<{ record: string }>(
              'SELECT record FROM entries WHERE conversation_id=? AND id=?',
              Number(conversation.id),
              submission.answer,
            )?.record ?? 'null',
          );
          const task = JSON.parse(
            tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id=?', answer?.byTaskId)
              ?.record ?? 'null',
          );
          qualifyNativeOriginalAnswer({
            conversationId: String(conversation.id),
            originalRequestId: input.requestId,
            submission,
            answer,
            task,
          });
          return String(submission.answer);
        });
        return { status: 'completed' as const, answerEntryId: replay };
      }
      if (saved !== undefined) {
        const original = await host.runtime.adapter.transactionSyncQueued((tx) =>
          exactOperationBindingInTx(host, tx, ref, true),
        );
        if (
          input.followUpOfRequestId !== undefined &&
          Object.entries(input.sourceRevisions ?? {}).some(
            ([key, value]) => original.revisions[key] !== value,
          )
        )
          return { status: 'error' as const, error: 'native-follow-up-original-revision-mismatch' };
        snapshot = original.snapshot;
        operationBudget = original.rawBlock;
        revisions = { ...original.revisions };
        delete revisions['closure.assignment'];
        delete revisions[TURN_CONTROLS_REVISION];
      } else {
        if (input.followUpOfRequestId !== undefined)
          return { status: 'error' as const, error: 'native-follow-up-original-unavailable' };
        const basis = readNativeOrdinarySource(input.operationCapture!, projectPath);
        if (basis !== undefined)
          ordinarySource = await createNativeChapterSourceValidator({
            projectPath,
            basis,
            ...sourcePorts,
          });
        else if (input.sourceRevisions?.native_chapter_source_basis !== undefined)
          return { status: 'error' as const, error: 'native-ordinary-source-intake-unavailable' };
        if (childRound !== undefined) operationBudget = childRound.block;
        else if (branchParent === undefined)
          operationBudget = {
            version: 1,
            unit: 'total-tokens',
            budgetRef: `run-budget:${String(conversation.id)}:${input.requestId}`,
            ceilingTokens: authorCapture.ceilingTokens,
            source: 'ordinary-run-plan',
            sourceRef: authorCapture.planId,
            boundPolicy: { source: 'validated-hard-model-limits', version: 1 },
          };
        else {
          const inherited =
            branchBudget === undefined
              ? await resolveTurnRunBudget(
                  host,
                  String(conversation.id),
                  input.requestId,
                  branchParent,
                  undefined,
                  undefined,
                )
              : { block: branchBudget, error: undefined };
          if (inherited.error !== undefined || inherited.block === undefined)
            return {
              status: 'error' as const,
              error: inherited.error ?? 'native-operation-author-parent-domain-unavailable',
            };
          operationBudget = inherited.block;
        }
        if (
          branchParent === undefined &&
          childRound === undefined &&
          authorCapture.multiUnitLimits !== undefined
        ) {
          const multiUnit = await host.runtime.adapter.transactionSyncQueued((tx) => {
            const authority = tx.getSync<{ cancel_generation: number; cancelled: number }>(
              "SELECT cancel_generation,cancelled FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
              String(conversation.id),
            );
            if (authority?.cancelled) throw new Error('native-budget-original-cancelled');
            return bindNativeEnhancedBudget(authorCapture.multiUnitLimits, {
              rootOperationId: operationBudget!.budgetRef,
              operationId: operationBudget!.budgetRef,
              cancelGeneration: authority?.cancel_generation ?? 0,
            });
          });
          if (multiUnit && operationBudget) operationBudget = { ...operationBudget, multiUnit };
        }
        if (
          !operationBudget ||
          operationBudget.outputCapTokens !== undefined ||
          operationBudget.source !== 'ordinary-run-plan'
        )
          return { status: 'error' as const, error: 'native-operation-author-domain-unsupported' };
        if (input.modelRef === undefined)
          return { status: 'error' as const, error: 'model-unconfigured' };
        const rootSelection: NativeConfiguredRole = {
          modelRef: input.modelRef,
          thinkingLevel: mapThinkingLevel(input.thinkingLevel) ?? 'off',
          fallbacks: input.fallbacks ?? [],
          generation: {},
          toolCandidates: captureToolManifest(input.toolCandidates ?? input.tools),
          permissionMode: input.permissionMode,
          maxRounds: input.maxRounds,
        };
        snapshot = {
          version: 1,
          ...authorCapture,
          planId: operationBudget.sourceRef!,
          ceilingTokens: operationBudget.ceilingTokens,
          roles: { ...authorCapture.roles, 'dialogue-root': rootSelection },
          modelBilling: [
            ...(authorCapture.modelBilling ?? []),
            ...captureNativeModelBilling(
              readModelConfigFromDisk(),
              [rootSelection.modelRef, ...rootSelection.fallbacks.map((entry) => entry.ref)],
              options.resolveExternalModel ?? resolveModel,
            ),
          ],
          sessionId: input.sessionId,
          originalRequestId: input.requestId,
          rootRole: 'dialogue-root',
          rootCallKey: input.requestId,
          rootSource: 'dialogue',
          rootInvocationKey: input.sessionId,
          rootAttempt: 1,
          rootKind: 'session',
        };
        const serializedSnapshot = serializeNativeOperationSnapshotWithBlobs(snapshot);
        if (serializedSnapshot.blobs.length > 0)
          stagePendingPiBlobs(host.runtime.adapter, serializedSnapshot.blobs);
        revisions = {
          ...input.sourceRevisions,
          ...ordinarySource?.sourceRevisions,
          ...(ordinarySource === undefined
            ? {}
            : { 'closure.operation-source-validation': 'required' }),
          ...(snapshot.enhancedGeneration
            ? {
                'closure.enhanced-original-input': JSON.stringify({
                  systemPrompt: input.systemPrompt ?? '',
                  content: input.userContent,
                  history: input.history ?? [],
                }),
              }
            : {}),
          [OPERATION_REVISION]: serializedSnapshot.json,
          [OPERATION_CALL_KEY_REVISION]: input.requestId,
        };
        if (snapshot.enhancedGeneration) {
          const view = await conversation.context(host.context);
          revisions['closure.enhanced-normal-history'] = JSON.stringify({
            conversationId: String(conversation.id),
            tail: view.entries.at(-1)?.id ?? null,
          });
        }
      }
      if (ordinarySource === undefined && revisions.native_chapter_source_basis !== undefined) {
        ordinarySource = await createNativeChapterSourceValidator({
          projectPath,
          operation: ref,
          ...sourcePorts,
        });
      }
      await ordinarySource?.validateSource();
      const selection = parseNativeConfiguredRole(snapshot.roles[snapshot.rootRole]);
      const planPreparation = host.gateway.prepareChatgptPlan?.(selection.modelRef, input.abort);
      if (planPreparation) {
        try {
          await planPreparation;
        } catch (error) {
          if (input.abort.aborted) return { status: 'aborted' };
          throw error;
        }
        if (input.abort.aborted) return { status: 'aborted' };
      }
      cap = configuredRoleCap(host, selection);
      input = { ...input, sourceRevisions: revisions };
    } catch (error) {
      return {
        status: 'error' as const,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
  return { kind: 'ok', input, operationBudget, cap, ordinarySource };
}
