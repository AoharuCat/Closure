import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import { resolveCliTurnMode } from '@closure/pi-runtime-host/runtime/cliBridge/consent';
import {
  assertCliInvocationCapabilities,
  NativeExternalFallbackConfigurationError,
  NativeExternalTurn,
} from '@closure/pi-runtime-host/runtime/cliBridge/nativeExternalTurn';
import {
  assertCliExecutionSelection,
  getCliProviderAdapter,
  qualifyCliExecution,
  registerActiveCliTurn,
} from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import { resolveModel } from '@closure/pi-runtime-host/runtime/modelGateway/modelResolution';
import { externalTargetMatchesSelection } from '@closure/pi-runtime-host/runtime/piDurable/externalInvocationFacts';
import { type GatewayModelHardLimits, resolveAssignmentProviderId } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { RUN_BUDGET_TASK_HOLD_SCAN_LIMIT } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import { resolveEffectiveTurnThinking } from '@closure/pi-runtime-host/runtime/piDurable/dialogueHost/turnThinkingControl';
import type { ProjectHostState, TurnOutcome } from '../types/internalHostState';
import { isPiTextCarrierProtocol } from '@closure/desktop-agent';
import { ProtocolCapabilityError } from '@closure/model-protocols';
import {
  cliExecutionSourceSchema,
  isCliProtocol,
  type Json,
  type PiNativeBridgeTurnInput,
  type ResolvedModel,
} from '@closure/shared-contracts';
import { randomUUID } from 'node:crypto';
import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { ExecuteTurnInput } from './turnHelpersAndFollowUp';
import type { TurnPreflightReady } from './executeTurnPreflight';
import type { createExecuteTurnExternalQualify } from './executeTurnExternalQualify';
import { buildHttpFallbackCandidate } from './executeTurnHttpFallback';
import type { createExecuteTurnOwnerValidation } from './executeTurnOwnerValidation';

export function createExecuteTurnExternalBind(
  kernel: HostKernel,
  deps: {
    qualifyExternalTurnSetup: ReturnType<typeof createExecuteTurnExternalQualify>;
    buildExternalOwnerValidation: ReturnType<typeof createExecuteTurnOwnerValidation>;
  },
) {
  const {
    actor,
    externalTurns,
    late,
    log,
    now,
    options,
    projectPath,
    qualifyExternalTurn,
    toolSelections,
  } = kernel;
  const { qualifyExternalTurnSetup, buildExternalOwnerValidation } = deps;

  return async function setupAndBindExternalTurn(params: {
    host: ProjectHostState;
    input: ExecuteTurnInput;
    preflight: TurnPreflightReady;
    turnToken: ProjectHostState['activeTurns'] extends Map<string, infer V> ? V : never;
    providerId: string;
    thinkingLevelForAgent: ReturnType<typeof resolveEffectiveTurnThinking>['thinkingLevelForAgent'];
    effectiveGeneration: ReturnType<typeof resolveEffectiveTurnThinking>['effectiveGeneration'];
    mixedHttpPrimary: boolean;
    preparedTurns: Set<import('@closure/shared-contracts').CliPreparedTurn>;
  }): Promise<
    | TurnOutcome
    | {
        kind: 'bound';
        releaseExternal: (() => void) | undefined;
        releaseActiveExternal: (() => void) | undefined;
        cliBudget: import('@closure/shared-contracts').CliObservedBudget | undefined;
        cliExecutionSource: import('@closure/shared-contracts').CliExecutionSource | undefined;
      }
  > {
    const { host, input, preflight, turnToken, providerId, effectiveGeneration, preparedTurns } =
      params;
    const { conversationId, frozenAuthority, saved, turnRunBudget } = preflight;
    const q = await qualifyExternalTurnSetup(params);
    if (q.kind !== 'qualified') return q;
    const {
      qualificationModel,
      resolved,
      cliPrimary,
      adapter,
      frozenControls,
      frozenCli,
      fallbackDeadline,
      originalDeadlineMs,
      invocationDeadlineMs,
      qualificationSignal,
      firstPhysicalSessionId,
      execution,
      capabilities,
      qualifySelection,
      qualifyPrimary,
      externalThinking,
      implicitVisibleRounds,
      initialHttp,
      cliBudget,
      cliExecutionSource,
    } = q;
    const ownerValidation = buildExternalOwnerValidation({
      host,
      input,
      conversationId,
      turnToken,
    });
    let releaseExternal: (() => void) | undefined;
    let releaseActiveExternal: (() => void) | undefined;
    const freezeClone = <T>(v: T) => Object.freeze(structuredClone(v));
    const external = new NativeExternalTurn(
      adapter,
      {
        protocol:
          resolved.protocol as import('@closure/pi-runtime-host/runtime/piDurable/externalInvocationFacts').ExternalInvocationTarget['protocol'],
        executable: resolved.cliExecutable ?? '',
        ...(resolved.cliConfigRef ? { configRef: resolved.cliConfigRef } : {}),
        keyId: input.modelRef.keyId,
        modelId: input.modelRef.modelId,
        projectPath,
        sessionId: firstPhysicalSessionId,
        requestId: input.requestId,
        mode: input.externalMode ?? (input.tools.length ? 'closure-tools' : 'text-only'),
        budget: cliBudget!,
        ...(cliExecutionSource !== undefined ? { executionSource: cliExecutionSource } : {}),
        system: input.systemPrompt ?? '',
        messages: [],
        tools: input.tools,
        ...(externalThinking !== undefined ? { thinking: externalThinking } : {}),
        ...(effectiveGeneration !== undefined ? { generation: effectiveGeneration } : {}),
        ...(input.jsonCompletionAllowance !== undefined
          ? { jsonCompletionAllowance: freezeClone(input.jsonCompletionAllowance) }
          : {}),
        ...(input.markdownOutputAllocation !== undefined
          ? { markdownOutputAllocation: freezeClone(input.markdownOutputAllocation) }
          : {}),
        ...(input.maxOutputTokens !== undefined ? { maxOutputTokens: input.maxOutputTokens } : {}),
        maxRounds: cliBudget!.maxVisibleRounds,
        signal: input.abort,
      },
      initialHttp?.qualifyConsent ?? qualifyPrimary,
      async (reason, partial) => {
        await host.runtime.authority.cancelAuthorityQueued('conversation', conversationId);
        await input.conversation.abort(host.context);
        if (!partial) return;
        const tid = partial.taskId.trim() ? Number(partial.taskId) : 0;
        const existing =
          Number.isSafeInteger(tid) && tid > 0
            ? await host.runtime.adapter.all<{ id: number }>(
                "SELECT id FROM entries WHERE conversation_id = ? AND json_extract(record, '$.kind') = 'pi.assistant' AND json_extract(record, '$.byTaskId') = ? LIMIT 1",
                Number(conversationId),
                tid,
              )
            : [];
        if (existing.length > 0) {
          log(`pi host: skip duplicate partial ${conversationId} task=${partial.taskId}`);
          return;
        }
        const errorMessage = (typeof reason === 'string' ? reason.trim() : '') || 'turn-aborted';
        const partialTurn: PiNativeBridgeTurnInput & { readonly errorMessage?: string } = {
          projectPath,
          sessionId: input.externalSessionId!,
          role: 'assistant',
          content: partial.text,
          reasoning: partial.reasoning,
          modelRef: partial.modelRef,
          usage: partial.usage,
          isError: true,
          stopReason: partial.stopReason,
          errorMessage,
          requestId: `cli-partial:${partial.attemptId}:${partial.taskId}`,
          metadata: {
            kind: 'native-cli-partial',
            originalRequestId: input.requestId,
            generationTaskId: partial.taskId,
            invocationAttemptId: partial.attemptId,
            conversationId,
            ...(partial.modelIdentity ? { modelIdentity: partial.modelIdentity } : {}),
          },
        };
        await late.ports.recordExternalTurn(partialTurn);
      },
      capabilities,
      {
        ...resolved,
        ...input.modelRef,
        vision:
          resolved.vision ??
          (capabilities?.nativeImageInput === 'unsupported' ? false : capabilities?.vision),
      },
      {
        entries: input.fallbacks ?? [],
        qualify: async (entry, fallbackIndex, physicalSessionId) => {
          let selected: ResolvedModel;
          try {
            selected = (options.resolveExternalModel ?? resolveModel)(entry.ref);
          } catch (error) {
            throw new NativeExternalFallbackConfigurationError(
              error instanceof Error ? error.message : String(error),
            );
          }
          const { thinking: _httpPrimaryThinking, ...httpBaseGeneration } =
            effectiveGeneration ?? {};
          const httpGeneration = {
            ...httpBaseGeneration,
            ...(entry.thinking ? { thinking: entry.thinking } : {}),
          };
          if (!isCliProtocol(selected.protocol)) {
            return buildHttpFallbackCandidate({
              options,
              host,
              input,
              entry,
              selected,
              httpGeneration,
            });
          }
          input.abort.throwIfAborted();
          const mode = options.resolveExternalTurnMode
            ? await options.resolveExternalTurnMode(
                entry.ref,
                input.tools.length > 0,
                input.externalMode,
              )
            : resolveCliTurnMode(selected.protocol, input.tools.length > 0, input.externalMode);
          if (mode === undefined)
            throw new NativeExternalFallbackConfigurationError(
              'CLI fallback turn mode unavailable',
            );
          const selectedAdapter = getCliProviderAdapter(selected.protocol);
          if (!selectedAdapter)
            throw new NativeExternalFallbackConfigurationError('CLI fallback provider unavailable');
          await qualifyExternalTurn(entry.ref, mode);
          // Exact original invocation facts, not the most recent installation or attempt.
          let priorSource: import('@closure/shared-contracts').CliExecutionSource | undefined;
          if (saved !== undefined) {
            const rows = await host.runtime.adapter.all<{ outcome_json: string }>(
              `SELECT outcome_json FROM closure_pi_attempts WHERE conversation_id=? LIMIT ${RUN_BUDGET_TASK_HOLD_SCAN_LIMIT + 1}`,
              conversationId,
            );
            if (rows.length > RUN_BUDGET_TASK_HOLD_SCAN_LIMIT)
              throw new Error('cli-native-original-source-window-exhausted');
            for (const row of rows) {
              const invocation = JSON.parse(row.outcome_json ?? 'null')?.cliInvocation;
              if (
                invocation?.originalRequestId !== input.requestId ||
                invocation.target?.fallbackIndex !== fallbackIndex
              )
                continue;
              if (!externalTargetMatchesSelection(invocation.target, frozenControls))
                throw new Error('cli-native-original-execution-source-unqualified');
              const source = cliExecutionSourceSchema.parse(invocation.target.executionSource);
              if (priorSource && JSON.stringify(priorSource) !== JSON.stringify(source))
                throw new Error('cli-native-original-execution-source-ambiguous');
              priorSource = source;
            }
          }
          input.abort.throwIfAborted();
          const successorSignal = input.abort;
          if (selectedAdapter.resolveExecutable && saved !== undefined)
            throw new Error('cli-native-configuration-witness-unavailable');
          const selectedExecution = await qualifyCliExecution(
            selectedAdapter,
            selected,
            successorSignal,
            priorSource,
            {
              scope: {
                projectPath,
                sessionId: physicalSessionId,
                requestId: input.requestId,
                conversationId,
              },
            },
          );
          if (selectedExecution.prepared) preparedTurns.add(selectedExecution.prepared);
          selected = selectedExecution.resolved;
          const selectedCapabilities = selectedExecution.capabilities;
          const { thinking: _primaryThinking, ...baseGeneration } = effectiveGeneration ?? {};
          for (const key of input.apiOnlyGenerationKeys ?? []) delete baseGeneration[key];
          const generation =
            effectiveGeneration === undefined && entry.thinking === undefined
              ? undefined
              : {
                  ...baseGeneration,
                  ...(entry.thinking === undefined ? {} : { thinking: entry.thinking }),
                };
          const cliCap = input.apiOnlyOutputCap
            ? selected.configuredMaxOutputTokens
            : (input.maxOutputTokens ?? selected.configuredMaxOutputTokens);
          assertCliInvocationCapabilities(selectedCapabilities, {
            mode,
            generation,
            thinking: entry.thinking,
            maxOutputTokens: cliCap,
          });
          return {
            adapter: selectedAdapter,
            resolved: selected,
            ref: entry.ref,
            mode,
            tools: mode === 'text-only' ? [] : input.tools,
            executionSource: selectedExecution.source,
            prepared: selectedExecution.prepared,
            capabilities: selectedCapabilities,
            thinking: entry.thinking,
            generation,
            maxOutputTokens: cliCap,
            qualifyConsent: qualifySelection(
              entry.ref,
              mode,
              selectedExecution.source,
              selectedExecution.resolved.vision,
            ),
          };
        },
        onSelected: (candidate) => {
          input.onEvent({ kind: 'model_selected', modelRef: { ...candidate.ref } });
          releaseActiveExternal?.();
          if ('kind' in candidate) {
            releaseActiveExternal = undefined;
            return;
          }
          releaseActiveExternal = registerActiveCliTurn(candidate.adapter.protocol, async () => {
            await host.runtime.authority.cancelAuthorityQueued('conversation', conversationId);
            await input.conversation.abort(host.context);
            await external.close();
          });
        },
      },
      initialHttp,
      execution?.prepared,
      async (carrier, signal, anchor, selection) => {
        if (
          carrier.conversationId !== conversationId ||
          carrier.model.modelId !== input.modelRef.modelId ||
          carrier.model.provider !== providerId
        )
          throw new Error('cli-native-physical-target-mismatch');
        const bounded = AbortSignal.any([qualificationSignal, signal]);
        await anchor.assertCurrent(bounded);
        const source = selection?.input.executionSource ?? execution?.source;
        const selectedAdapter = selection?.adapter ?? adapter;
        const selectedRef = selection
          ? { keyId: selection.input.keyId, modelId: selection.input.modelId }
          : input.modelRef;
        if (!source || !selectedAdapter)
          throw new Error('cli-native-physical-source-anchor-unavailable');
        const currentSelectedModel = (options.resolveExternalModel ?? resolveModel)(selectedRef);
        assertCliExecutionSelection(source, currentSelectedModel);
        const sessionId = `closure-physical-${randomUUID()}`;
        const fresh = await qualifyCliExecution(
          selectedAdapter,
          qualificationModel(currentSelectedModel),
          bounded,
          undefined,
          {
            scope: { projectPath, sessionId, requestId: input.requestId, conversationId },
          },
        );
        if (fresh.prepared) preparedTurns.add(fresh.prepared);
        try {
          if (
            !fresh.prepared ||
            canonicalJsonHash(fresh.source as unknown as Json) !==
              canonicalJsonHash(source as unknown as Json) ||
            (selection &&
              canonicalJsonHash(fresh.capabilities as unknown as Json) !==
                canonicalJsonHash(selection.capabilities as unknown as Json))
          )
            throw new Error('cli-native-physical-source-changed');
          await anchor.assertCurrent(bounded);
          await fresh.prepared.assertCurrent(bounded);
          return {
            sessionId,
            prepared: fresh.prepared,
            assertSource: async (current) => {
              assertCliExecutionSelection(
                source,
                (options.resolveExternalModel ?? resolveModel)(selectedRef),
              );
              // The invocation checks its current selected lease. After an
              // eligible fallback this original fresh lease is retired.
              await anchor.assertCurrent(current);
            },
          };
        } catch (error) {
          try {
            await fresh.prepared?.close();
          } catch {
            if (error instanceof Error) Object.assign(error, { configurationCleanupFailed: true });
          }
          throw error;
        }
      },
      input.compaction === undefined ? undefined : input.maxOutputTokens,
      ownerValidation,
      undefined,
    );
    try {
      if (!host.gateway.bindExternalTurn) throw new Error('cli-native-carrier-unavailable');
      releaseExternal = host.gateway.bindExternalTurn(conversationId, external);
    } catch (error) {
      // The occupied gateway owner is unrelated. This exact new owner owns
      // its constructor listener/timers and initial (possibly unused) lease.
      try {
        await external.close();
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          error instanceof Error ? error.message : 'native-external-bind-failed',
          { cause: error },
        );
      }
      throw error;
    }
    externalTurns.set(conversationId, external);
    if (cliPrimary)
      releaseActiveExternal = registerActiveCliTurn(adapter!.protocol, async () => {
        await host.runtime.authority.cancelAuthorityQueued('conversation', conversationId);
        await input.conversation.abort(host.context);
        await external.close();
      });
    return {
      kind: 'bound' as const,
      releaseExternal,
      releaseActiveExternal,
      cliBudget,
      cliExecutionSource,
    };
  };
}
