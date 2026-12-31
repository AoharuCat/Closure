import {
  resolveRequestTimeoutBudget,
  type ModelRef,
  type ResolvedModel,
} from '@closure/shared-contracts';
import { runWithAuthProxyIdleTimeout } from '../../auth/authProxyFetch';
import { getDesktopChatGPTService, type ChatGPTService } from '../../auth/chatgpt/service';
import { ChatGPTFault, publicError } from '../../auth/chatgpt/errors';
import { resolveModel } from '../modelGateway/modelResolution';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import type { NativeChatgptPlanRegistration } from '../piDurable/chatgptPlanNative';

/** Main-only adapter. Config selects a reference; the actual service owns all authority. */
export async function prepareChatgptPlanRegistration(
  service: ChatGPTService,
  model: ResolvedModel,
  signal: AbortSignal,
): Promise<NativeChatgptPlanRegistration> {
  if (model.protocol !== 'openai-chatgpt' || model.capability !== 'text')
    throw new ChatGPTFault('unsupported-capability');
  const ref = { keyId: model.keyId, modelId: model.modelId };
  const selected = await service.readSelectedModel(ref, signal);
  const binding = {
    ...ref,
    connectionId: selected.connectionId,
    registrationId: selected.registrationId,
  };
  return {
    binding,
    catalog: selected.catalog,
    // Reuse existing model metadata; neither these flags nor config limits grant a native bound.
    vision: model.vision === true,
    reasoning: model.thinkingKind !== undefined,
    withLease: (parentSignal, consume) =>
      service.withRequestLease(selected.authRef, parentSignal, async (lease) => {
        const assertCurrent = () => {
          lease.assertCurrent();
          if (
            lease.connectionId !== binding.connectionId ||
            lease.registrationId !== binding.registrationId
          ) {
            throw new ChatGPTFault('stale-request');
          }
        };
        assertCurrent();
        const timeoutBudget = resolveRequestTimeoutBudget({
          policy: model.requestTimeoutPolicy,
          timeoutSeconds: model.timeoutSeconds,
        });
        const scopedFetch: typeof fetch = (input, init) =>
          runWithAuthProxyIdleTimeout(timeoutBudget.chatgptIdleMs, () => lease.fetch(input, init));
        return consume({
          binding,
          signal: lease.signal,
          assertCurrent,
          fetch: scopedFetch,
          sdkStreamTimeoutMs: timeoutBudget.sdkStreamTimeoutMs,
          async withBearer(use) {
            assertCurrent();
            return use(lease.accessToken);
          },
        });
      }),
  };
}

/** Installed only on the ordinary Main gateway. Other protocols retain their existing path. */
export function prepareProductionChatgptPlan(
  ref: ModelRef,
  signal: AbortSignal,
): Promise<NativeChatgptPlanRegistration> | undefined {
  const config = readModelConfigFromDisk();
  if (config.keys.find((key) => key.id === ref.keyId)?.protocol !== 'openai-chatgpt')
    return undefined;
  try {
    const model = resolveModel(ref, config);
    if (model.keyId !== ref.keyId || model.modelId !== ref.modelId)
      throw new ChatGPTFault('invalid-input');
    return prepareChatgptPlanRegistration(getDesktopChatGPTService(), model, signal).catch(
      (error) => {
        throw error instanceof ChatGPTFault ? error : new ChatGPTFault(publicError(error));
      },
    );
  } catch (error) {
    // Native result/public errors must not carry an OAuth or provider exception body.
    throw error instanceof ChatGPTFault ? error : new ChatGPTFault(publicError(error));
  }
}
