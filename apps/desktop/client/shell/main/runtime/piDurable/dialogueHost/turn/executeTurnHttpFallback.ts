import { NativeExternalFallbackConfigurationError } from '@closure/pi-runtime-host/runtime/cliBridge/nativeExternalTurn';
import { resolveModel } from '@closure/pi-runtime-host/runtime/modelGateway/modelResolution';
import { type GatewayModelHardLimits, resolveAssignmentProviderId } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import type { ProjectHostState } from '../types/internalHostState';
import { isPiTextCarrierProtocol } from '@closure/desktop-agent';
import { type GenerationDelta, ProtocolCapabilityError } from '@closure/model-protocols';
import type {
  GenerateFallbackEntry,
  GenerationUsage,
  PiNativeGenerationControls,
  ResolvedModel,
} from '@closure/shared-contracts';
import type { Message, SimpleStreamOptions } from '@earendil-works/pi-ai';
import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { ExecuteTurnInput } from './turnHelpersAndFollowUp';

export function buildHttpFallbackCandidate(params: {
  options: HostKernel['options'];
  host: ProjectHostState;
  input: ExecuteTurnInput;
  entry: GenerateFallbackEntry;
  selected: ResolvedModel;
  httpGeneration: PiNativeGenerationControls;
}) {
  const { options, host, input, entry, selected, httpGeneration } = params;
  if (!isPiTextCarrierProtocol(selected.protocol))
    throw new NativeExternalFallbackConfigurationError('HTTP fallback protocol unavailable');
  if (httpGeneration.outputSchema !== undefined)
    throw new ProtocolCapabilityError('native-output-schema-unsupported');
  const fallbackProviderId = resolveAssignmentProviderId(
    entry.ref.keyId,
    input.lane === 'background',
    undefined,
  );
  host.gateway.ensureModel({
    ...entry.ref,
    background: input.lane === 'background',
  });
  const hardLimits = (
    host.gateway.models.getModel(fallbackProviderId, entry.ref.modelId) as
      | { closureHardLimits?: GatewayModelHardLimits }
      | undefined
  )?.closureHardLimits;
  if (
    !hardLimits ||
    (input.maxOutputTokens !== undefined && input.maxOutputTokens > hardLimits.maxOutputTokens)
  )
    throw new ProtocolCapabilityError('native-http-fallback-current-bound-unsupported');
  return {
    kind: 'http' as const,
    resolved: selected,
    ref: entry.ref,
    hardLimits,
    qualifyConsent: () => {
      const actual = (options.resolveExternalModel ?? resolveModel)(entry.ref);
      const current = (
        host.gateway.models.getModel(fallbackProviderId, entry.ref.modelId) as
          | { closureHardLimits?: GatewayModelHardLimits }
          | undefined
      )?.closureHardLimits;
      if (
        actual.protocol !== selected.protocol ||
        JSON.stringify(current) !== JSON.stringify(hardLimits)
      )
        throw new ProtocolCapabilityError('native-http-fallback-current-bound-changed');
    },
    dispatch: (
      messages: readonly Message[],
      streamOptions: SimpleStreamOptions | undefined,
      onDelta: (delta: GenerationDelta) => void,
      onUsage: (usage: GenerationUsage) => void,
    ) =>
      host.gateway.generateHttpFallback(
        {
          ref: entry.ref,
          background: input.lane === 'background',
          maxOutputTokens: input.maxOutputTokens ?? hardLimits.maxOutputTokens,
          generation: httpGeneration,
        },
        messages,
        streamOptions,
        onDelta,
        onUsage,
      ),
  };
}
