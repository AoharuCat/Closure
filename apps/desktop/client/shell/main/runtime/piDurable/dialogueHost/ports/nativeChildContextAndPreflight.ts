import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import { AtlasReadWork } from '../../atlasHostProxy';
import { withdrawStaleQueuedCompactions } from '@closure/pi-runtime-host/runtime/piDurable/compactionInboxHygiene';
import { ARC_RECIPE_REVISION, captureNativeArcRecipe } from '../../nativeArcCompletion';
import {
  ATLAS_SYNC_RECIPE_REVISION,
  captureAtlasSyncProducerInTx,
  captureNativeAtlasSyncRecipe,
} from '../../nativeAtlasSyncReview';
import { readNativeForkPoint } from '@closure/pi-runtime-host/runtime/piDurable/nativeBranchOrigin';
import { filterNativeEnhancedConversationContext } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedConversation';
import {
  OPERATION_ORIGIN_REVISION,
  OPERATION_REVISION,
  parseNativeOperationSnapshot,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { withNativeReadonlySnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import { isPlainObject, sameRunBudgetBindingBlock } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import { readWorkbenchChildRound } from '@closure/pi-runtime-host/runtime/piDurable/workbenchChildRounds';
import {
  type NativeTurnControls,
  originalThinkingControl,
  TURN_CONTROLS_REVISION,
  type TurnOutcome,
} from '../types/internalHostState';
import { type ConfiguredOrigin, nativeId, sessionRefusal } from '../types/ownerGuards';
import type {
  PiNativeHistoryMessage,
  PiNativeOperationRef,
  PiNativeTurnEvent,
  PiNativeUserContent,
} from '@closure/shared-contracts';
import type { ConversationId, EntryId } from '@earendil-works/pi-durable';
import type { DomainPortsDeps } from './domainPortsDeps';
import type { AdmittedNativeChild } from './nativeChildAdmission';

export async function prepareNativeChildContextAndPreflight(
  deps: DomainPortsDeps,
  admitted: AdmittedNativeChild,
) {
  const {
    host,
    discussionValidateSource,
    exact,
    solverDescendant,
    solverValidateSource,
    cap,
    local,
    localRef,
    replayRoot,
  } = admitted;
  let { input, configured } = admitted;
  const {
    actor,
    exactOperationBindingInTx,
    now,
    projectPath,
    readMappedConversationId,
    readOneShotOriginInTx,
    recordMapping,
    resolveConversation,
  } = deps.kernel;
  const {
    enhancedConversationIntakes,
    enhancedConversationService,
    prepareEnhancedDialoguePreflight,
    readConfiguredOriginInTx,
    safetyRefusalFallbackConversations,
  } = deps.enhanced;
  const { nativeUserContent, partitionNativeMcpTools } = deps.tools;
  const { atlasSyncLive, atlasSyncSource, discussionPlans, forkNativeSession } = deps.workflow;
  if (input.modelRef === undefined) {
    return { status: 'error' as const, error: 'model-unconfigured' };
  }
  if (input.contextContinuation !== undefined) {
    try {
      const point = await host.runtime.adapter.transactionSyncQueued((tx) => {
        const previous = input.contextContinuation!;
        if (configured?.origin.kind === 'discussion') {
          const original = discussionPlans.qualify(tx, configured.origin);
          const target = original.continuation;
          if (
            !target ||
            target.sessionId !== previous.sessionId ||
            target.requestId !== previous.requestId
          )
            return sessionRefusal('workbench-child-round-plan-target-mismatch');
          const prior = readWorkbenchChildRound(tx, projectPath, actor, {
            parentSessionId: configured.origin.operation.sessionId,
            sessionId: previous.sessionId,
            requestId: previous.requestId,
            target,
          });
          if (!sameRunBudgetBindingBlock(prior.block, configured.block))
            return sessionRefusal('workbench-child-round-budget-changed');
          return {
            conversationId: prior.target.conversationId,
            entryId: prior.target.answerEntryId,
          };
        }

        if (
          !input.operation ||
          !configured ||
          !isPlainObject(previous) ||
          Object.keys(previous).some((key) => !['sessionId', 'requestId'].includes(key)) ||
          typeof previous.sessionId !== 'string' ||
          typeof previous.requestId !== 'string' ||
          !previous.sessionId ||
          !previous.requestId ||
          previous.sessionId.length > 4096 ||
          previous.requestId.length > 4096 ||
          previous.sessionId === input.childSessionId
        )
          return sessionRefusal('native-child-continuation-reference-invalid');
        const maps = tx.allSync<{ conversation_id: string; parent_business_id: string | null }>(
          "SELECT conversation_id,parent_business_id FROM closure_pi_session_map WHERE project_path=? AND map_kind='child' AND business_id=?",
          projectPath,
          previous.sessionId,
        );
        if (maps.length !== 1)
          return sessionRefusal('native-child-continuation-source-unavailable');
        const conversationId = maps[0].conversation_id;
        const row = tx.getSync<{ binding_json: string }>(
          'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
          conversationId,
          previous.requestId,
        );
        const binding = JSON.parse(row?.binding_json ?? '') as {
          authority?: { revisions?: Record<string, string>; role?: string };
        };
        const revisions = binding.authority?.revisions;
        if (!revisions || binding.authority?.role !== input.role)
          return sessionRefusal('native-child-continuation-role-mismatch');
        const controls = JSON.parse(revisions[TURN_CONTROLS_REVISION]) as NativeTurnControls;
        const witness = readOneShotOriginInTx(host, tx, {
          sessionId: previous.sessionId,
          originalRequestId: previous.requestId,
          modelRef: controls.modelRef,
          fallbacks: controls.fallbacks,
          thinkingLevel: originalThinkingControl(controls),
          generation: controls.generation ?? undefined,
          maxOutputTokens: controls.outputCapTokens,
        });
        const submission = JSON.parse(
          tx.getSync<{ record: string }>(
            "SELECT record FROM submissions WHERE conversation_id=? AND request_id=? AND status='done'",
            Number(conversationId),
            previous.requestId,
          )?.record ?? '',
        ) as { answer?: number };
        if (
          !Number.isSafeInteger(submission.answer) ||
          submission.answer! < 1 ||
          !sameRunBudgetBindingBlock(witness.block, configured.block)
        )
          return sessionRefusal('native-child-continuation-budget-mismatch');
        let lineage: readonly PiNativeOperationRef[];
        if (revisions[OPERATION_REVISION] !== undefined) {
          const snapshot = parseNativeOperationSnapshot(revisions[OPERATION_REVISION]);
          lineage = exactOperationBindingInTx(host, tx, {
            projectPath,
            sessionId: snapshot.sessionId,
            originalRequestId: snapshot.originalRequestId,
          }).lineage;
        } else if (revisions[OPERATION_ORIGIN_REVISION] !== undefined) {
          lineage =
            readConfiguredOriginInTx(
              host,
              tx,
              JSON.parse(revisions[OPERATION_ORIGIN_REVISION]) as ConfiguredOrigin,
            ).lineage ?? [];
        } else return sessionRefusal('native-child-continuation-operation-unavailable');
        if (
          !lineage.some(
            (ref) => nativeSourceHash(ref) === nativeSourceHash(input.operation!.ref),
          ) ||
          !lineage.some((ref) => ref.sessionId === maps[0].parent_business_id)
        )
          return sessionRefusal('native-child-continuation-operation-mismatch');
        return { conversationId, entryId: String(submission.answer) };
      });
      const existing = await readMappedConversationId(host, 'child', input.childSessionId);
      if (existing === undefined) {
        const forked = await forkNativeSession(
          {
            projectPath,
            sourceSessionId: input.contextContinuation.sessionId,
            targetSessionId: input.childSessionId,
            entryId: point.entryId,
            abort: input.abort,
          },
          'child',
        );
        if (forked.status !== 'ok')
          return forked.status === 'aborted'
            ? { status: 'aborted' as const }
            : { status: 'error' as const, error: forked.error };
      } else {
        const edge = await host.runtime.adapter.transactionSyncQueued((tx) =>
          readNativeForkPoint(tx, existing),
        );
        if (!edge || edge.conversationId !== point.conversationId || edge.entryId !== point.entryId)
          return { status: 'error' as const, error: 'native-child-continuation-cutoff-conflict' };
      }
    } catch (error) {
      return {
        status: 'error' as const,
        error:
          error instanceof Error && /^(native-|admission-authority)/.test(error.message)
            ? error.message
            : 'native-child-continuation-invalid',
      };
    }
  }
  const atlasRecipe =
    input.atlasSyncReview === undefined
      ? undefined
      : await (async () => {
          const work = new AtlasReadWork(input.abort),
            operation = input.operation!,
            live = await atlasSyncLive(
              {
                operation: operation.ref,
                toolOccurrence:
                  operation.toolOccurrence ??
                  sessionRefusal('native-atlas-sync-live-occurrence-required'),
                signal: input.abort,
              },
              'atlas_sync_review',
              work,
            );
          const prepared = await atlasSyncSource(
            {
              proposal: input.atlasSyncReview!.proposal,
              signal: input.abort,
              parentOccurrence: operation.toolOccurrence,
              parentOriginal: live.original,
            },
            work,
          );
          const producer = withNativeReadonlySnapshot(projectPath, (tx) =>
            captureAtlasSyncProducerInTx(
              tx,
              live.original,
              {
                proposal: {
                  operation: prepared.resolved.locator.native.operation,
                  occurrence: prepared.resolved.locator.native.occurrence,
                  commandSha256: prepared.resolved.locator.commandSha256,
                  basisSha256: prepared.resolved.locator.basisSha256,
                },
              },
              prepared.work,
            ),
          );
          const recipe = captureNativeAtlasSyncRecipe({
            operation: operation.ref,
            producer,
            proposal: prepared.resolved.locator,
            source: prepared.source,
            systemPrompt: input.systemPrompt,
            taskPrompt: input.taskPrompt,
          });
          live.assertHeld();
          prepared.source.assertSourcesCurrent();
          return recipe;
        })();
  if (atlasRecipe)
    input = {
      ...input,
      sourceRevisions: {
        ...input.sourceRevisions,
        [ATLAS_SYNC_RECIPE_REVISION]: JSON.stringify(atlasRecipe),
      },
    };
  const arcRecipe =
    input.arcAudit === undefined
      ? undefined
      : captureNativeArcRecipe({
          projectPath,
          operation:
            input.operation?.ref ?? sessionRefusal('native-arc-original-operation-required'),
          role: input.operation?.role ?? '',
          request: input.arcAudit,
          systemPrompt: input.systemPrompt,
          taskPrompt: input.taskPrompt,
        });
  if (arcRecipe)
    input = {
      ...input,
      sourceRevisions: {
        ...input.sourceRevisions,
        [ARC_RECIPE_REVISION]: JSON.stringify(arcRecipe),
      },
    };
  const conversation = await resolveConversation(host, 'child', input.childSessionId);
  if (
    local?.enhancedGeneration &&
    local.rootSource === 'research-dispatch' &&
    replayRoot === undefined
  ) {
    const view = await conversation.context(host.context);
    input = {
      ...input,
      sourceRevisions: {
        ...input.sourceRevisions,
        'closure.enhanced-normal-history': JSON.stringify({
          conversationId: String(conversation.id),
          tail: view.entries.at(-1)?.id ?? null,
        }),
      },
    };
  }
  let enhancedNormalContent: ReturnType<typeof nativeUserContent> | undefined;
  let enhancedNormalHistory: readonly PiNativeHistoryMessage[] | undefined;
  if (input.operation?.source === 'enhanced-dialogue-normal') {
    if (
      configured?.origin.kind !== 'operation' ||
      !configured.origin.enhanced ||
      !['normal', 'direct', 'tagged'].includes(configured.origin.enhanced.phase)
    )
      throw new Error('native-enhanced-normal-origin-required');
    const frozen = JSON.parse(configured.revisions['closure.enhanced-original-input'] ?? 'null');
    const history = JSON.parse(configured.revisions['closure.enhanced-normal-history'] ?? 'null');
    if (
      !isPlainObject(frozen) ||
      typeof frozen.systemPrompt !== 'string' ||
      !Array.isArray(frozen.history) ||
      (typeof frozen.content !== 'string' && !Array.isArray(frozen.content)) ||
      !isPlainObject(history) ||
      history.conversationId !== configured.conversationId ||
      (history.tail !== null && (!Number.isSafeInteger(history.tail) || Number(history.tail) < 1))
    )
      throw new Error('native-enhanced-normal-original-unavailable');
    enhancedNormalContent = nativeUserContent(
      frozen.content as PiNativeUserContent,
      input.childSessionId,
    );
    enhancedNormalHistory = frozen.history as readonly PiNativeHistoryMessage[];
    input = { ...input, systemPrompt: frozen.systemPrompt };
    if (history.tail !== null) {
      const parent = await host.runtime.harness.conversation(
        nativeId(configured.conversationId) as ConversationId,
        host.context,
      );
      if (!parent) throw new Error('native-enhanced-normal-history-unavailable');
      let view = await parent.context(host.context, {
        at: nativeId(String(history.tail)) as EntryId,
      });
      const service = await enhancedConversationService(host);
      for (const id of new Set([
        configured.conversationId,
        ...view.entries.map((entry) => String(entry.conversationId)),
      ]))
        view = filterNativeEnhancedConversationContext(
          view,
          await service.readConversationVisibility(id),
        );
      await withdrawStaleQueuedCompactions(host.runtime, conversation.id, host.context, now());
      for (const [index, originalMessage] of view.messages.entries()) {
        if (originalMessage.role === 'system') continue;
        const message =
          originalMessage.role === 'assistant'
            ? {
                ...originalMessage,
                content: originalMessage.content.filter((part) => part.type !== 'thinking'),
              }
            : originalMessage;
        const seeded = await conversation.submit(
          {
            type: 'write',
            requestId: `enhanced-normal-history:${input.requestId}:${index}`,
            entry: { kind: 'closure.enhanced-normal-history', model: [message] },
          },
          host.context,
        );
        await seeded.wait(host.context);
      }
    }
  }
  recordMapping(host, 'child', input.childSessionId, conversation.id, input.parentSessionId);
  const parentConversationId =
    configured?.conversationId ??
    exact?.conversationId ??
    (await readMappedConversationId(host, 'session', input.parentSessionId)) ??
    (await readMappedConversationId(host, 'child', input.parentSessionId));
  const events: PiNativeTurnEvent[] = [];
  const researchCapture = local?.enhancedGeneration;
  const researchHasUnbridgedLocalTools =
    partitionNativeMcpTools(host, input.toolCandidates ?? input.tools).local.length > 0 &&
    !input.prepareSolverTools;
  const researchRef =
    researchCapture &&
    local?.rootSource === 'research-dispatch' &&
    localRef &&
    !(researchHasUnbridgedLocalTools && researchCapture.config.executionMode === 'tvd')
      ? { operation: localRef, goalKey: `research:${localRef.originalRequestId}` }
      : undefined;
  const reportRef =
    localRef &&
    local?.rootSource === 'research-report-member' &&
    configured?.origin.kind === 'operation'
      ? configured.origin.enhanced?.ref
      : undefined;
  const childConvKey = String(conversation.id);
  let researchPreflightHook:
    | Awaited<ReturnType<typeof prepareEnhancedDialoguePreflight>>
    | undefined;
  if (researchRef && researchCapture) {
    researchPreflightHook = await prepareEnhancedDialoguePreflight(
      host,
      childConvKey,
      researchRef,
      researchCapture,
      input.taskPrompt,
      input.abort,
    );
  } else if (reportRef) {
    await enhancedConversationService(host);
    enhancedConversationIntakes.set(childConvKey, { ref: reportRef, operation: localRef! });
  }
  if (
    researchRef &&
    researchCapture?.config.safetyRefusalFallback &&
    !(researchPreflightHook?.shouldEnterEnhanced() ?? false)
  ) {
    safetyRefusalFallbackConversations.add(childConvKey);
  }
  let childFinalStatus: TurnOutcome['status'] = 'error';
  return {
    kind: 'ready' as const,
    host,
    input,
    configured,
    discussionValidateSource,
    exact,
    solverDescendant,
    solverValidateSource,
    cap,
    local,
    localRef,
    replayRoot,
    parentConversationId,
    conversation,
    atlasRecipe,
    arcRecipe,
    enhancedNormalContent,
    enhancedNormalHistory,
    events,
    researchRef,
    researchCapture,
    reportRef,
    childConvKey,
    researchPreflightHook,
  };
}

export type PreparedNativeChild = Extract<
  Awaited<ReturnType<typeof prepareNativeChildContextAndPreflight>>,
  { kind: 'ready' }
>;
