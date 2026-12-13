import { z } from 'zod';
import {
  modelRefSchema,
  modelProtocolSchema,
  pricingSchema,
  type ModelConfig,
  type ModelRef,
  type ResolvedModel,
} from '@closure/shared-contracts';
import { nativeDecisionIdentity } from './nativeDecisionIdentity';
import type { NativeModelBillingSnapshot } from './nativeModelBudget';

export const nativeModelBillingSnapshotSchema = z.strictObject({
  modelRef: modelRefSchema,
  protocol: modelProtocolSchema,
  connectionIdentity: z.string().min(1),
  pricing: pricingSchema.optional(),
  snapshotId: z.string().min(1),
});

/** Freeze only non-secret connection identity and configured prices. */
export function captureNativeModelBilling(
  config: Pick<ModelConfig, 'keys'> | undefined,
  refs: readonly ModelRef[],
  resolveExternal?: (ref: ModelRef) => ResolvedModel,
): NativeModelBillingSnapshot[] {
  const keys = Array.isArray(config?.keys) ? config.keys : [];
  return refs
    .filter(
      (ref, index) =>
        refs.findIndex((other) => other.keyId === ref.keyId && other.modelId === ref.modelId) ===
        index,
    )
    .map((ref) => {
      const key = keys.find((key) => key.id === ref.keyId);
      const model = key?.models.find((model) => model.id === ref.modelId && model.enabled);
      if (!key || !model) {
        if (!key && resolveExternal) {
          let external: ResolvedModel | undefined;
          try {
            external = resolveExternal(ref);
          } catch {
            external = undefined;
          }
          if (external && external.capability !== 'decision') {
            const connectionIdentity = nativeDecisionIdentity({
              keyId: ref.keyId,
              protocol: external.protocol,
              baseUrl: external.baseUrl,
              cliExecutable: external.cliExecutable,
              cliConfigRef: external.cliConfigRef,
            });
            const selection = {
              modelRef: { keyId: ref.keyId, modelId: ref.modelId },
              protocol: external.protocol,
              connectionIdentity,
            };
            return {
              ...selection,
              snapshotId: `native-model-pricing:${nativeDecisionIdentity(selection)}`,
            };
          }
        }
        throw new Error('native-model-billing-selection-unavailable');
      }
      if (key.decision || model.capability === 'decision')
        throw new Error('native-model-billing-selection-unavailable');
      const connectionIdentity = nativeDecisionIdentity({
        keyId: key.id,
        protocol: key.protocol,
        baseUrl: key.baseUrl,
        google: key.google,
        cliExecutable: key.cliExecutable,
        cliConfigRef: key.cliConfigRef,
      });
      const selection = {
        modelRef: { keyId: key.id, modelId: model.id },
        protocol: key.protocol,
        connectionIdentity,
        ...(model.pricing === undefined ? {} : { pricing: structuredClone(model.pricing) }),
      };
      return {
        ...selection,
        snapshotId: `native-model-pricing:${nativeDecisionIdentity(selection)}`,
      };
    });
}

export function assertNativeModelBillingCurrent(
  snapshot: NativeModelBillingSnapshot,
  config: Pick<ModelConfig, 'keys'> | undefined,
  resolveExternal?: (ref: ModelRef) => ResolvedModel,
): void {
  const current = captureNativeModelBilling(config, [snapshot.modelRef], resolveExternal)[0];
  if (nativeDecisionIdentity(current) !== nativeDecisionIdentity(snapshot))
    throw new Error('native-model-billing-selection-changed');
}
