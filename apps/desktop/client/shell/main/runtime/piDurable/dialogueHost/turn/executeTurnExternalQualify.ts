import { assertCliInvocationCapabilities } from '@closure/pi-runtime-host/runtime/cliBridge/nativeExternalTurn';
import { nativeReleaseConsent } from '@closure/pi-runtime-host/runtime/cliBridge/nativeReleaseGuard';
import {
  assertCliExecutionSelection,
  getCliProviderAdapter,
  qualifyCliExecution,
} from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import { resolveModel } from '@closure/pi-runtime-host/runtime/modelGateway/modelResolution';
import type { GatewayModelHardLimits } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { resolveEffectiveTurnThinking } from '@closure/pi-runtime-host/runtime/piDurable/dialogueHost/turnThinkingControl';
import {
  type NativeTurnControls,
  type ProjectHostState,
  TURN_CONTROLS_REVISION,
} from '../types/internalHostState';
import { isPiTextCarrierProtocol } from '@closure/desktop-agent';
import { ProtocolCapabilityError } from '@closure/model-protocols';
import {
  cliExecutionSourceSchema,
  cliObservedBudgetSchema,
  isCliProtocol,
  type ModelRef,
  type ResolvedModel,
} from '@closure/shared-contracts';
import { randomUUID } from 'node:crypto';
import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { ExecuteTurnInput } from './turnHelpersAndFollowUp';
import type { TurnPreflightReady } from './executeTurnPreflight';

export function createExecuteTurnExternalQualify(kernel: HostKernel) {
  const {
    chapterParentSourceGuards,
    checkDefaultExternalTurn,
    options,
    projectPath,
    qualifyExternalTurn,
    sourceValidators,
  } = kernel;

  return async function qualifyExternalTurnSetup(params: {
    host: ProjectHostState;
    input: ExecuteTurnInput;
    preflight: TurnPreflightReady;
    providerId: string;
    thinkingLevelForAgent: ReturnType<typeof resolveEffectiveTurnThinking>['thinkingLevelForAgent'];
    effectiveGeneration: ReturnType<typeof resolveEffectiveTurnThinking>['effectiveGeneration'];
    mixedHttpPrimary: boolean;
    preparedTurns: Set<import('@closure/shared-contracts').CliPreparedTurn>;
  }) {
    const {
      host,
      input,
      preflight,
      providerId,
      thinkingLevelForAgent,
      effectiveGeneration,
      mixedHttpPrimary,
      preparedTurns,
    } = params;
    const {
      conversationId,
      configuredModel,
      turnStartedAtMs,
      chapterAuthorDeadlineMs,
      qualifiedVisionRole,
      turnRunBudget,
      saved,
      frozenAuthority,
    } = preflight;
    let cliExecutionSource: import('@closure/shared-contracts').CliExecutionSource | undefined;
    if (input.externalMode !== undefined)
      await qualifyExternalTurn(input.modelRef, input.externalMode);
    // This exact, already-validated frozen role only qualifies local metadata.
    // It cannot replace an affirmative nonvision declaration or qualify a transport.
    const qualificationModel = (model: ResolvedModel): ResolvedModel =>
      model.vision === undefined &&
      qualifiedVisionRole !== undefined &&
      qualifiedVisionRole.keyId === model.keyId &&
      qualifiedVisionRole.modelId === model.modelId
        ? { ...model, vision: true }
        : model;
    let resolved = qualificationModel(configuredModel);
    const cliPrimary = isCliProtocol(resolved.protocol);
    if (mixedHttpPrimary && !isPiTextCarrierProtocol(resolved.protocol))
      return { status: 'error' as const, error: 'native-http-primary-protocol-unavailable' };
    const adapter = isCliProtocol(resolved.protocol)
      ? getCliProviderAdapter(resolved.protocol)
      : undefined;
    if (cliPrimary && !adapter)
      return { status: 'error' as const, error: 'cli-native-provider-unavailable' };
    const frozenControls =
      frozenAuthority?.revisions && typeof frozenAuthority.revisions === 'object'
        ? (JSON.parse(
            String(
              (frozenAuthority.revisions as Record<string, unknown>)[TURN_CONTROLS_REVISION] ??
                '{}',
            ),
          ) as NativeTurnControls)
        : undefined;
    const frozenSource =
      frozenControls?.cliExecutionSource === undefined
        ? undefined
        : cliExecutionSourceSchema.parse(frozenControls.cliExecutionSource);
    if (adapter?.resolveExecutable && saved !== undefined)
      return { status: 'error' as const, error: 'cli-native-configuration-witness-unavailable' };
    const frozenCli =
      frozenControls?.cliBudget === undefined
        ? undefined
        : cliObservedBudgetSchema.parse(frozenControls.cliBudget);
    const fallbackDeadline =
      input.configuredOrigin?.kind === 'operation'
        ? input.configuredOrigin.readonlyFallback?.facts.deadlineMs
        : undefined;
    const originalDeadlineMs = Math.min(
      chapterAuthorDeadlineMs ?? Infinity,
      fallbackDeadline ?? Infinity,
    );
    const invocationDeadlineMs = Math.min(
      frozenCli?.deadlineMs ?? turnStartedAtMs + 5 * 60 * 60_000,
      originalDeadlineMs,
    );
    const qualificationSignal = input.abort;
    const firstPhysicalSessionId = `closure-physical-${randomUUID()}`;
    const execution = adapter
      ? await qualifyCliExecution(adapter, resolved, qualificationSignal, frozenSource, {
          scope: {
            projectPath,
            sessionId: firstPhysicalSessionId,
            requestId: input.requestId,
            conversationId,
          },
        })
      : undefined;
    if (execution?.prepared) preparedTurns.add(execution.prepared);
    const capabilities = execution?.capabilities;
    if (execution) {
      resolved = execution.resolved;
      cliExecutionSource = execution.source;
    }
    const qualifySelection = (
      ref: ModelRef,
      mode: 'text-only' | 'closure-tools',
      source: import('@closure/shared-contracts').CliExecutionSource | undefined,
      vision: boolean | undefined,
    ) => {
      const assertVision = () => {
        if (
          qualificationModel((options.resolveExternalModel ?? resolveModel)(ref)).vision !== vision
        )
          throw new Error('cli-native-model-vision-declaration-changed');
      };
      const manualSource =
        input.compaction !== undefined &&
        input.sourceRevisions?.['closure.maintenance-kind'] === 'manual-compaction'
          ? input.validateSource
          : undefined;
      const nativeSource =
        input.compaction === undefined && input.validateSource !== undefined
          ? input.validateSource
          : undefined;
      if (
        options.qualifyExternalTurn === undefined &&
        options.resolveExternalModel === undefined &&
        ((input.validateSource === undefined && !sourceValidators.has(conversationId)) ||
          manualSource !== undefined ||
          nativeSource !== undefined)
      ) {
        return nativeReleaseConsent(() => {
          if (manualSource !== undefined) {
            const installed = sourceValidators.get(conversationId);
            if (installed !== undefined && installed !== manualSource)
              throw new Error('cli-native-release-source-validator-changed');
            // Manual maintenance already requires a synchronous source
            // validator at Native admission. Recheck it after lease I/O too;
            // an async/injected validator cannot grant composed release.
            if (manualSource() instanceof Promise)
              throw new Error('native-compaction-source-validator-async-unsupported');
          } else if (host.admittedFacts.has(conversationId)) {
            const expectsValidator =
              nativeSource !== undefined || chapterParentSourceGuards.has(conversationId);
            if (expectsValidator !== sourceValidators.has(conversationId))
              throw new Error('cli-native-release-source-validator-changed');
          } else if (sourceValidators.has(conversationId))
            throw new Error('cli-native-release-source-validator-changed');
          assertVision();
          if (source) assertCliExecutionSelection(source, resolveModel(ref));
          checkDefaultExternalTurn(ref, mode);
        });
      }
      return async () => {
        assertVision();
        if (source)
          assertCliExecutionSelection(source, (options.resolveExternalModel ?? resolveModel)(ref));
        await qualifyExternalTurn(ref, mode);
        assertVision();
      };
    };
    const qualifyPrimary = qualifySelection(
      input.modelRef,
      input.externalMode!,
      cliExecutionSource,
      resolved.vision,
    );
    if (cliPrimary) {
      await qualifyPrimary();
      if (input.compaction === undefined) await input.validateSource?.();
    }
    const externalThinking =
      effectiveGeneration?.thinking ??
      (input.thinkingLevel === undefined ? undefined : { level: input.thinkingLevel });
    try {
      if (capabilities)
        assertCliInvocationCapabilities(capabilities, {
          mode: input.externalMode!,
          generation: effectiveGeneration,
          maxOutputTokens: input.maxOutputTokens,
          thinking: externalThinking,
        });
    } catch (error) {
      return {
        status: 'error' as const,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    // A per-model catalog bound cannot bound an opaque multi-request CLI invocation.
    const tokenLimits = [turnRunBudget?.ceilingTokens].filter(
      (limit): limit is number => limit !== undefined,
    );
    let implicitVisibleRounds =
      input.jsonCompletionAllowance !== undefined && input.cliImplicitOneShotRounds
        ? 2
        : (input.maxRounds ?? 1);
    if (
      input.cliImplicitOneShotRounds &&
      (capabilities?.inputMediaMinimumRounds ?? 1) > implicitVisibleRounds
    ) {
      const hasImages = (content: unknown) =>
        Array.isArray(content) &&
        content.some(
          (part) =>
            part !== null &&
            typeof part === 'object' &&
            (part.type === 'image' || part.type === 'image-reference'),
        );
      let containsImages =
        hasImages(input.content) ||
        input.history?.some((message) => 'content' in message && hasImages(message.content));
      if (!containsImages)
        containsImages = (await input.conversation.context(host.context)).messages.some((message) =>
          hasImages(message.content),
        );
      if (containsImages) implicitVisibleRounds = capabilities!.inputMediaMinimumRounds!;
    }
    if (input.cliImplicitOneShotRounds) {
      implicitVisibleRounds += input.fallbacks?.length ?? 0;
      implicitVisibleRounds = Math.min(
        implicitVisibleRounds,
        input.cliVisibleRoundsCap ?? Number.MAX_SAFE_INTEGER,
      );
      if (input.jsonCompletionAllowance !== undefined && implicitVisibleRounds < 2)
        return { status: 'error' as const, error: 'native-json-completion-bound-too-small' };
    }
    const cliBudget: import('@closure/shared-contracts').CliObservedBudget | undefined =
      frozenCli ?? {
        mode: 'cli-observed',
        deadlineMs: invocationDeadlineMs,
        maxVisibleRounds: Math.min(
          input.cliImplicitOneShotRounds ? implicitVisibleRounds : (input.maxRounds ?? 50),
          1000,
        ),
        ...(tokenLimits.filter((limit) => limit > 0).length === 0
          ? {}
          : { softTokenLimit: Math.min(...tokenLimits.filter((limit) => limit > 0)) }),
        reservationTokens: turnRunBudget
          ? Math.min(65_536, Math.max(1, Math.floor(turnRunBudget.ceilingTokens / 8)))
          : 65_536,
      };
    if (
      !host.gateway.bindExternalTurn ||
      !input.externalSessionId ||
      !Number.isSafeInteger(input.maxRounds) ||
      input.maxRounds! < 1
    ) {
      return { status: 'error' as const, error: 'cli-native-carrier-unavailable' };
    }
    const primaryBound = (
      host.gateway.models.getModel(providerId, input.modelRef.modelId) as
        | { closureHardLimits?: GatewayModelHardLimits }
        | undefined
    )?.closureHardLimits;
    if (
      !cliPrimary &&
      (!primaryBound ||
        (input.maxOutputTokens !== undefined &&
          input.maxOutputTokens > primaryBound.maxOutputTokens))
    )
      return {
        status: 'error' as const,
        error: 'native-http-primary-current-bound-unsupported',
      };
    if (!cliPrimary && input.generation?.outputSchema !== undefined)
      return { status: 'error' as const, error: 'native-output-schema-unsupported' };
    const initialHttp = cliPrimary
      ? undefined
      : {
          kind: 'http' as const,
          resolved,
          ref: input.modelRef,
          hardLimits: primaryBound!,
          qualifyConsent: () => {
            const actual = (options.resolveExternalModel ?? resolveModel)(input.modelRef);
            const current = (
              host.gateway.models.getModel(providerId, input.modelRef.modelId) as
                | { closureHardLimits?: GatewayModelHardLimits }
                | undefined
            )?.closureHardLimits;
            if (
              actual.protocol !== resolved.protocol ||
              JSON.stringify(current) !== JSON.stringify(primaryBound)
            )
              throw new ProtocolCapabilityError('native-http-primary-current-bound-changed');
          },
          dispatch: (
            messages: readonly import('@earendil-works/pi-ai').Message[],
            streamOptions: import('@earendil-works/pi-ai').SimpleStreamOptions | undefined,
            onDelta: (delta: import('@closure/model-protocols').GenerationDelta) => void,
            onUsage: (usage: import('@closure/shared-contracts').GenerationUsage) => void,
          ) =>
            host.gateway.generateHttpFallback(
              {
                ref: input.modelRef,
                background: input.lane === 'background',
                maxOutputTokens: input.maxOutputTokens ?? primaryBound!.maxOutputTokens,
                generation: effectiveGeneration,
              },
              messages,
              streamOptions,
              onDelta,
              onUsage,
            ),
        };
    return {
      kind: 'qualified' as const,
      qualificationModel,
      resolved,
      cliPrimary,
      adapter,
      frozenControls,
      frozenSource,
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
      tokenLimits,
      implicitVisibleRounds,
      primaryBound,
      initialHttp,
      cliBudget,
      cliExecutionSource,
    };
  };
}
