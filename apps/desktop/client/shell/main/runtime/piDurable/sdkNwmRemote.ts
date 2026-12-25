import type { EmbeddingResponse, ModelRef } from '@closure/shared-contracts';
import type { Usage } from '@earendil-works/pi-ai';
import type { NativeRemoteEmbeddingAdmission } from '../../model/remoteEmbeddingProvider';
import type { GatewayModelsHandle, GatewayModelHardLimits } from './modelsGateway';
import type { PiGatewayServices, SdkNwmEmbeddingAdmissionInput } from './gatewayServices';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import { usageConsumedTokens } from './runBudget';

type Original = Omit<
  SdkNwmEmbeddingAdmissionInput,
  'requestId' | 'payloadSha256' | 'inputCount' | 'model' | 'recipeId' | 'inputLimit'
>;
/** Read only the existing trusted hard-limit registration. Catalog estimates,
 * run ceilings and LLM output limits do not become an embedding input bound. */
export function sdkNwmEmbeddingInputLimit(gateway: GatewayModelsHandle, ref: ModelRef) {
  gateway.ensureModel({ keyId: ref.keyId, modelId: ref.modelId });
  const model = gateway.models.getModel(ref.keyId, ref.modelId) as
    | { closureHardLimits?: GatewayModelHardLimits }
    | undefined;
  const bound = model?.closureHardLimits;
  if (
    !bound ||
    bound.version !== 1 ||
    !Number.isSafeInteger(bound.contextWindow) ||
    bound.contextWindow <= 0 ||
    !bound.provenance
  ) {
    throw new Error('sdk-nwm/remote-embedding-input-limit-unavailable');
  }
  return { version: 1 as const, maxInputTokens: bound.contextWindow, provenance: bound.provenance };
}

function embeddingUsage(response: EmbeddingResponse): Usage | undefined {
  const usage = response.usage;
  if (!usage) return undefined;
  for (const value of [usage.promptTokens, usage.totalTokens])
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
      throw new Error('sdk-nwm/remote-embedding-usage-invalid');
    }
  if (
    usage.promptTokens !== undefined &&
    usage.totalTokens !== undefined &&
    usage.totalTokens < usage.promptTokens
  ) {
    throw new Error('sdk-nwm/remote-embedding-usage-invalid');
  }
  const observed = {
    ...(usage.promptTokens === undefined ? {} : { input: usage.promptTokens }),
    ...(usage.totalTokens === undefined ? {} : { totalTokens: usage.totalTokens }),
  } as Usage;
  return usageConsumedTokens(observed) === undefined ? undefined : observed;
}

/** The actual native issuer supplies an immutable original. Each SDK callback
 * performs exactly one HTTP request and one existing-ledger reservation. */
export function createSdkNwmRemoteAdmission(options: {
  services: PiGatewayServices;
  gateway: GatewayModelsHandle;
  original: Original;
  assertCurrent(): void;
  revalidate(): Promise<void>;
}): NativeRemoteEmbeddingAdmission {
  const original = {
    ...options.original,
    expectedAuthority: structuredClone(options.original.expectedAuthority),
    block: structuredClone(options.original.block),
    view: structuredClone(options.original.view),
  };
  return {
    async execute(input, dispatch) {
      await options.revalidate();
      options.assertCurrent();
      input.request.signal?.throwIfAborted();
      if (
        input.model.capability !== 'embedding' ||
        input.descriptor.modelRef.keyId !== input.model.keyId ||
        input.descriptor.modelRef.modelId !== input.model.modelId ||
        input.descriptor.recipeId !== original.view.embeddingRecipeId ||
        input.request.projectId !== original.view.projectId ||
        input.request.indexGeneration !== original.view.generationId
      ) {
        throw new Error('sdk-nwm/remote-embedding-physical-binding-mismatch');
      }
      const inputLimit = sdkNwmEmbeddingInputLimit(options.gateway, input.descriptor.modelRef);
      const admitted = await options.services.beginSdkNwmEmbeddingAttemptQueued({
        ...original,
        requestId: input.request.requestId,
        payloadSha256: input.payloadSha256,
        inputCount: input.inputCount,
        model: { provider: input.model.keyId, modelId: input.model.modelId },
        recipeId: input.descriptor.recipeId,
        inputLimit,
      });
      let dispatched = false,
        settlementStarted = false;
      try {
        await options.services.markAttemptDispatchingQueued(admitted.attemptId);
        options.assertCurrent();
        input.request.signal?.throwIfAborted();
        if (
          nativeSourceHash(
            sdkNwmEmbeddingInputLimit(options.gateway, input.descriptor.modelRef),
          ) !== nativeSourceHash(inputLimit)
        ) {
          throw new Error('sdk-nwm/remote-embedding-input-limit-changed');
        }
        dispatched = true;
        const response = await dispatch();
        // Account the physical response before cancellation/currentness checks can
        // reject its vectors. Missing usage retains the full original hold.
        const usage = embeddingUsage(response);
        settlementStarted = true;
        await options.services.settleModelAttemptQueued(
          admitted.attemptId,
          usage === undefined
            ? { status: 'unknown', reason: 'usage-unknown:sdk-nwm-embedding' }
            : { status: 'settled', usage },
        );
        options.assertCurrent();
        input.request.signal?.throwIfAborted();
        return response;
      } catch (error) {
        if (!settlementStarted) {
          settlementStarted = true;
          try {
            await options.services.settleModelAttemptQueued(admitted.attemptId, {
              status: dispatched ? 'unknown' : 'aborted',
              reason: error instanceof Error ? error.message : String(error),
            });
          } catch (settlement) {
            throw new AggregateError(
              [error, settlement],
              'sdk-nwm/embedding-and-settlement-failed',
              { cause: error },
            );
          }
        }
        throw error;
      }
    },
  };
}
