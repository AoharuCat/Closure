import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import {
  currentRunPhaseObserver,
  runWithoutRunPhaseObserver,
} from '@closure/shell-core/model/runPhaseContext';
import { withAcpTurnPriorityHint } from '@closure/pi-runtime-host/runtime/cliBridge/acpPriorityContext';
import * as localOnlyAdapters from '@closure/pi-runtime-host/runtime/modelGateway/localOnlyAdapters';
import { nativeVisionIntake, VISION_ROLE_REVISION } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import {
  type NativeLiveToolProducer,
  type NativeOriginalRequestWitness,
  parseNativeLiveToolOccurrence,
  qualifyNativeLiveToolSnapshot,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import {
  extractOneShotRoutingHints,
  runWithOneShotRoutingHints,
} from '@closure/pi-runtime-host/runtime/piDurable/oneShotRoutingContext';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import { nativeId } from '../types/ownerGuards';
import {
  type Json,
  type PiNativeGenerationControls,
  type PiNativeOneShotInput,
  type PiNativeTurnEvent,
  piNativeUserContentSchema,
  textGenerationRequestSchema,
} from '@closure/shared-contracts';
import { type ConversationId, LiveDoc } from '@earendil-works/pi-durable';
import type { DomainPortsDeps } from './domainPortsDeps';

export async function executeNativeOneShotRun(
  deps: DomainPortsDeps,
  initialInput: PiNativeOneShotInput,
) {
  let input = initialInput;
  const {
    actor,
    assertProject,
    ensureHost,
    exactOperationBindingInTx,
    operationCalls,
    projectPath,
    readMappedConversationId,
    readNativeAuthorityChainInTx,
    readOneShotOriginInTx,
    recordMapping,
    resolveConversation,
  } = deps.kernel;
  const { nativeUserContent } = deps.tools;
  const { executeTurn } = deps.turnEngine;
  input = localOnlyAdapters.nativeInputForProject(input, 'native-oneshot');
  assertProject(input.projectPath);
  const operation = operationCalls.get(input);
  if (
    input.jsonCompletionAllowance !== undefined &&
    (operation?.jsonCompletionAllowance === undefined ||
      canonicalJsonHash(input.jsonCompletionAllowance as unknown as Json) !==
        canonicalJsonHash(operation.jsonCompletionAllowance as unknown as Json))
  )
    throw new Error('native-json-completion-intake-unqualified');
  if (
    (input.markdownOutputAllocation !== undefined ||
      operation?.markdownOutputAllocation !== undefined) &&
    (operation?.markdownOutputAllocation === undefined ||
      canonicalJsonHash((input.markdownOutputAllocation ?? null) as unknown as Json) !==
        canonicalJsonHash(operation.markdownOutputAllocation as unknown as Json))
  )
    throw new Error('native-markdown-output-allocation-intake-unqualified');
  const vision = operation === undefined ? nativeVisionIntake(input) : undefined;
  if (input.origin?.toolOccurrence !== undefined) {
    // Capture the live request before preparation yields to caller-controlled work.
    input = {
      ...input,
      origin: Object.freeze({
        ...input.origin,
        toolOccurrence: parseNativeLiveToolOccurrence(input.origin.toolOccurrence),
      }),
      modelRef: input.modelRef === undefined ? undefined : Object.freeze({ ...input.modelRef }),
      fallbacks: input.fallbacks === undefined ? undefined : structuredClone(input.fallbacks),
      generation: input.generation === undefined ? undefined : structuredClone(input.generation),
      runPlan: input.runPlan === undefined ? undefined : Object.freeze({ ...input.runPlan }),
      history: input.history === undefined ? undefined : structuredClone(input.history),
      userContent: structuredClone(input.userContent),
    };
  }
  if (
    input.generation !== undefined &&
    (input.generation === null ||
      typeof input.generation !== 'object' ||
      Array.isArray(input.generation) ||
      Object.keys(input.generation).some(
        (key) =>
          !['responseMode', 'outputSchema', 'thinking', 'temperature', 'cacheControl'].includes(
            key,
          ),
      ))
  ) {
    throw new Error('pi one-shot: generation-controls-invalid');
  }
  const parsedUserContent = piNativeUserContentSchema.safeParse(input.userContent);
  const parsed = textGenerationRequestSchema.safeParse({
    ...input.generation,
    model: input.modelRef?.modelId ?? '',
    messages: [{ role: 'user', content: '' }],
  });
  if (
    !parsedUserContent.success ||
    !parsed.success ||
    (input.generation?.outputSchema !== undefined &&
      !isPlainObject(input.generation.outputSchema)) ||
    (input.generation?.responseMode !== undefined &&
      input.generation.responseMode !== 'json' &&
      input.generation.responseMode !== 'stream')
  ) {
    throw new Error('pi one-shot: generation-controls-invalid');
  }
  if (
    input.history !== undefined &&
    (!Array.isArray(input.history) ||
      input.history.some(
        (message) =>
          message === null ||
          typeof message !== 'object' ||
          !['user', 'assistant', 'tool'].includes(message.role) ||
          (message.role === 'user' &&
            !piNativeUserContentSchema.safeParse(message.content).success),
      ))
  ) {
    throw new Error('pi one-shot: history-content-invalid');
  }
  const generation: PiNativeGenerationControls | undefined =
    input.generation !== undefined
      ? {
          ...(input.generation.responseMode !== undefined
            ? { responseMode: input.generation.responseMode }
            : {}),
          ...(input.generation.outputSchema !== undefined
            ? { outputSchema: structuredClone(input.generation.outputSchema) }
            : {}),
          ...(parsed.data.thinking !== undefined ? { thinking: parsed.data.thinking } : {}),
          ...(parsed.data.temperature !== undefined
            ? { temperature: parsed.data.temperature }
            : {}),
          ...(parsed.data.cacheControl !== undefined
            ? { cacheControl: parsed.data.cacheControl }
            : {}),
        }
      : undefined;
  const host = await ensureHost();
  if (input.modelRef === undefined) {
    throw new Error('pi one-shot: model-unconfigured');
  }
  const businessId = `oneshot:${input.source}:${input.invocationKey}`;
  const attempt = Number.isInteger(input.attempt) && input.attempt >= 1 ? input.attempt : 1;
  const requestId = `oneshot:${input.source}:${input.invocationKey}#${attempt}`;
  const toolOccurrence =
    input.origin?.toolOccurrence === undefined
      ? undefined
      : parseNativeLiveToolOccurrence(input.origin.toolOccurrence);
  if (toolOccurrence !== undefined && input.origin?.originalRequestId === undefined)
    throw new Error('native-one-shot-original-reference-invalid');
  if (toolOccurrence !== undefined && input.history?.length)
    throw new Error('native-one-shot-original-live-history-unsupported');
  if (
    toolOccurrence !== undefined &&
    typeof parsedUserContent.data !== 'string' &&
    parsedUserContent.data.some((part) => part.type === 'image-reference')
  )
    throw new Error('native-one-shot-original-live-image-reference-unsupported');
  let exactOriginal:
    | (NativeOriginalRequestWitness & {
        conversationId: string;
        liveProducer?: NativeLiveToolProducer;
      })
    | undefined;
  if (input.origin?.originalRequestId !== undefined) {
    if (
      typeof input.origin.originalRequestId !== 'string' ||
      !input.origin.originalRequestId.trim() ||
      typeof input.origin.sessionId !== 'string' ||
      !input.origin.sessionId.trim()
    )
      throw new Error('native-one-shot-original-reference-invalid');
    if (toolOccurrence === undefined && typeof input.userContent !== 'string')
      throw new Error('native-one-shot-original-media-unsupported');
    exactOriginal = await host.runtime.adapter.transactionSyncQueued((tx) =>
      readOneShotOriginInTx(host, tx, {
        sessionId: input.origin!.sessionId!,
        originalRequestId: input.origin!.originalRequestId!,
        modelRef: input.modelRef!,
        fallbacks: input.fallbacks,
        thinkingLevel: input.thinkingLevel,
        generation,
        maxOutputTokens: input.maxOutputTokens,
        planId: input.runPlan?.planId,
        toolOccurrence,
      }),
    );
    if (toolOccurrence !== undefined) {
      if (exactOriginal.liveProducer === undefined)
        throw new Error('native-one-shot-original-live-producer-unavailable');
      const live = await host.runtime.harness.snapshot(
        LiveDoc,
        nativeId(exactOriginal.conversationId) as ConversationId,
        host.context,
      );
      qualifyNativeLiveToolSnapshot(live, exactOriginal.liveProducer, toolOccurrence);
    }
  }
  const conversation = await resolveConversation(host, 'oneshot', businessId);
  if (exactOriginal?.conversationId === String(conversation.id))
    throw new Error('native-one-shot-original-self-reference-unsupported');
  // G2：origin 指向真实 native run/session 时桥接既有父权威/取消（mirror
  // runNativeChild 的两种 kind 查映射；都未映射 = standalone，不伪造阻断）。
  let originSessionId = input.origin?.sessionId;
  if (operation?.parentConversationId !== undefined) {
    const mappings = await host.runtime.adapter.all<{ business_id: string }>(
      "SELECT business_id FROM closure_pi_session_map WHERE project_path=? AND conversation_id=? AND map_kind IN ('session','child','oneshot','card')",
      projectPath,
      operation.parentConversationId,
    );
    if (mappings.length !== 1) throw new Error('native-operation-parent-map-unsupported');
    originSessionId = mappings[0].business_id;
  }
  if (originSessionId !== undefined) {
    recordMapping(host, 'oneshot', businessId, conversation.id, originSessionId);
  }
  const parentConversationId =
    operation?.parentConversationId ??
    exactOriginal?.conversationId ??
    (originSessionId !== undefined
      ? ((await readMappedConversationId(host, 'session', originSessionId)) ??
        (await readMappedConversationId(host, 'child', originSessionId)) ??
        (await readMappedConversationId(host, 'oneshot', originSessionId)))
      : undefined);
  if (input.origin?.requireNativeParent === true && parentConversationId === undefined)
    throw new Error('pi one-shot: parent-unassociated');
  const parentAuthority =
    parentConversationId !== undefined
      ? host.runtime.authority.adjudicateMirror('conversation', parentConversationId, {
          actor,
          expectedProjectPath: projectPath,
        })
      : undefined;
  if (parentAuthority !== undefined && !parentAuthority.ok)
    throw new Error(`pi one-shot: turn-parent-${parentAuthority.code}`);
  const parentCancelGeneration = parentAuthority?.ok
    ? parentAuthority.binding.cancelGeneration
    : undefined;
  if (
    parentCancelGeneration !== undefined &&
    (!Number.isSafeInteger(parentCancelGeneration) || parentCancelGeneration < 0)
  )
    throw new Error('pi one-shot: parent-authority-unsupported');
  const events: PiNativeTurnEvent[] = [];
  const projectedDeltas = { text: '', reasoning: '' };
  const isDialogueOneShot = input.origin?.lane === 'dialogue';
  const oneShotPhaseObserver = isDialogueOneShot ? currentRunPhaseObserver() : undefined;
  const resolvedPriority = input.priorityHint ?? (isDialogueOneShot ? 'P1' : 'P2');
  const runOneShotTurn = () =>
    executeTurn(host, {
      conversation,
      lane: isDialogueOneShot ? 'dialogue' : 'background',
      modelRef: input.modelRef!,
      systemPrompt: input.systemPrompt,
      thinkingLevel: input.thinkingLevel,
      ...(input.thinkingOverride === undefined ? {} : { thinkingOverride: input.thinkingOverride }),
      tools: [],
      permissionMode:
        operation?.snapshot?.authorPermissionMode ??
        (exactOriginal === undefined && operation?.origin === undefined ? 'suggest' : 'readonly'),
      role: operation?.role,
      media: undefined,
      requestId,
      content: nativeUserContent(parsedUserContent.data, businessId),
      externalSessionId: businessId,
      history: input.history !== undefined && input.history.length > 0 ? input.history : undefined,
      sourceRevisions:
        operation !== undefined
          ? operation.sourceRevisions
          : input.origin !== undefined
            ? {
                ...(input.origin.sessionId !== undefined
                  ? { 'origin-session': input.origin.sessionId }
                  : {}),
                ...(input.origin.lane !== undefined ? { 'origin-lane': input.origin.lane } : {}),
                ...(input.origin.requireNativeParent === true
                  ? { 'origin-parent-required': 'true' }
                  : {}),
                ...(parentCancelGeneration !== undefined
                  ? { 'origin-parent-cancel-generation': String(parentCancelGeneration) }
                  : {}),
                ...(exactOriginal !== undefined
                  ? {
                      'origin-original-request': input.origin!.originalRequestId!,
                      'origin-parent-conversation': exactOriginal.conversationId,
                    }
                  : {}),
                ...(toolOccurrence !== undefined
                  ? { 'origin-tool-occurrence': JSON.stringify(toolOccurrence) }
                  : {}),
                ...(vision === undefined ? {} : { [VISION_ROLE_REVISION]: JSON.stringify(vision) }),
              }
            : vision === undefined
              ? undefined
              : { [VISION_ROLE_REVISION]: JSON.stringify(vision) },
      fallbacks: input.fallbacks,
      stopMarkers: undefined,
      maxRounds: 1,
      cliImplicitOneShotRounds: true,
      ...(input.maxOutputTokens !== undefined ? { maxOutputTokens: input.maxOutputTokens } : {}),
      ...(generation !== undefined ? { generation } : {}),
      parentConversationId,
      ...(operation === undefined
        ? {}
        : {
            operationBudget: operation.block,
            ...(operation.jsonCompletionAllowance === undefined
              ? {}
              : { jsonCompletionAllowance: operation.jsonCompletionAllowance }),
            ...(operation.markdownOutputAllocation === undefined
              ? {}
              : { markdownOutputAllocation: operation.markdownOutputAllocation }),
            ...(operation.apiOnlyOutputCap ? { apiOnlyOutputCap: operation.apiOnlyOutputCap } : {}),
            ...(operation.apiOnlyGenerationKeys?.length
              ? { apiOnlyGenerationKeys: operation.apiOnlyGenerationKeys }
              : {}),
            ...(operation.cliVisibleRoundsCap === undefined
              ? {}
              : { cliVisibleRoundsCap: operation.cliVisibleRoundsCap }),
            ...(operation.origin === undefined ? {} : { configuredOrigin: operation.origin }),
            ...(operation.onOperationBound === undefined || operation.snapshot === undefined
              ? {}
              : {
                  onOperationBound: async () => {
                    const ref = {
                      projectPath,
                      sessionId: operation.snapshot!.sessionId,
                      originalRequestId: operation.snapshot!.originalRequestId,
                    };
                    await host.runtime.adapter.transactionSyncQueued((tx) => {
                      exactOperationBindingInTx(host, tx, ref, true);
                      readNativeAuthorityChainInTx(host, tx, String(conversation.id), ['readonly']);
                    });
                    await operation.onOperationBound!(ref);
                  },
                }),
            ...(operation.validateSource === undefined
              ? {}
              : { validateSource: operation.validateSource }),
          }),
      ...(exactOriginal !== undefined
        ? {
            exactOneShotOrigin: {
              sessionId: originSessionId!,
              originalRequestId: input.origin!.originalRequestId!,
              conversationId: exactOriginal.conversationId,
              toolOccurrence,
            },
          }
        : {}),
      ...(input.runPlan !== undefined ? { runPlan: input.runPlan } : {}),
      abort: input.abort ?? new AbortController().signal,
      onEvent: (event) => {
        events.push(event);
        if (event.kind === 'assistant' && input.generation?.responseMode !== 'json') {
          // Native partial commits are throttled. A fast final response still delivers its unseen suffix.
          for (const field of ['reasoning', 'text'] as const) {
            const complete = field === 'text' ? event.text : (event.reasoning ?? '');
            if (complete.startsWith(projectedDeltas[field])) {
              const delta = complete.slice(projectedDeltas[field].length);
              if (delta.length > 0) {
                if (field === 'text') input.onDelta?.(delta);
                input.onGenerationDelta?.({ type: field, delta });
              }
            }
            projectedDeltas[field] = complete;
          }
        }
        if (event.kind === 'delta' && event.field === 'text' && input.onDelta !== undefined) {
          input.onDelta(event.text);
        }
        if (event.kind === 'delta') {
          projectedDeltas[event.field] += event.text;
          input.onGenerationDelta?.({ type: event.field, delta: event.text });
        }
        if (event.kind === 'model_selected') input.onModelSelected?.({ ...event.modelRef });
        if (event.kind === 'model_fallback') {
          input.onFallback?.({
            from: event.from,
            to: event.to,
            reason: event.reason,
            attempt: event.attempt,
          });
          input.onModelSelected?.({ ...event.to });
        }
        if (event.kind === 'run_phase' && oneShotPhaseObserver) {
          try {
            oneShotPhaseObserver.onRunPhase(event.phase);
          } catch {}
        }
      },
      executeTool: async () => {
        throw new Error(
          'pi one-shot: tool execution is structurally unavailable (tools is always [])',
        );
      },
    });
  const outcome = await withAcpTurnPriorityHint(
    { projectPath, requestId, priority: resolvedPriority },
    () =>
      runWithOneShotRoutingHints(extractOneShotRoutingHints(input, operation), () =>
        isDialogueOneShot ? runOneShotTurn() : runWithoutRunPhaseObserver(runOneShotTurn),
      ),
  );
  if (outcome.status === 'aborted') {
    throw new Error('pi one-shot: aborted');
  }
  if (outcome.status === 'error') {
    throw new Error(`pi one-shot: ${outcome.error ?? 'unknown'}`);
  }
  return {
    host,
    conversation,
    input,
    operation,
    exactOriginal,
    requestId,
    events,
    outcome,
    replayedCandidate: true as const,
  };
}

export type ExecutedNativeOneShot = Awaited<ReturnType<typeof executeNativeOneShotRun>>;
