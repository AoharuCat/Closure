import type * as SC from '@closure/shared-contracts';
import type { AssistantMessage, Context } from '@earendil-works/pi-ai';
import { ProtocolNotImplementedError } from '@closure/model-protocols';
import { projectChatgptAssistantMessage } from './slotOneShotSupport';

export interface ChatgptPlanBindingRef {
  readonly keyId: string;
  readonly connectionId: string;
  readonly registrationId: string;
  readonly modelId: string;
}

/** Direct ChatGPT Plan attempt via Main's OAuth lease (projectless one-shot and tool turns). */
export async function dispatchDirectChatgptPlanAttempt(input: {
  readonly ref: SC.ModelRef;
  readonly buildContext: (b: ChatgptPlanBindingRef) => {
    readonly context: Context;
    readonly historyBinding?: ChatgptPlanBindingRef;
  };
  readonly onDelta?: (text: string) => void;
  readonly onAssistantMessage?: (b: ChatgptPlanBindingRef, msg: AssistantMessage) => void;
  readonly abortSignal?: AbortSignal;
}): Promise<SC.TextGenerationResponse> {
  const signal = input.abortSignal ?? new AbortController().signal;
  signal.throwIfAborted();
  const [prodMod, planMod] = await Promise.all([
    import('../chatgptPlan/production'),
    import('../chatgptPlan'),
  ]);
  const reg = await prodMod.prepareProductionChatgptPlan(input.ref, signal);
  if (!reg) throw new ProtocolNotImplementedError('chatgpt-plan: unavailable');
  const { context, historyBinding } = input.buildContext(reg.binding);
  const res = await reg.withLease(signal, (lease) =>
    planMod.generateChatgptPlanAttempt({
      target: {
        ...reg.binding,
        protocol: 'chatgpt-plan',
        auth: 'chatgpt-oauth',
        vision: reg.vision,
        reasoning: reg.reasoning,
        contextWindow: 200_000,
      },
      lease,
      context,
      ...(historyBinding ? { historyBinding } : {}),
      namespace: 'closure',
      outputLimit: 'host-admitted-without-request-cap',
      onDelta: input.onDelta ? (d) => d.type === 'text' && input.onDelta?.(d.text) : undefined,
    }),
  );
  if (res.status !== 'completed' || !res.message)
    throw new Error(`chatgpt-plan-turn-failed: ${res.failure ?? res.status}`);
  input.onAssistantMessage?.(reg.binding, res.message);
  return projectChatgptAssistantMessage(res.message, reg.binding, res.usage.tokens);
}
