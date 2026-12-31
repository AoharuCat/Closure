import { isCliProtocol } from '@closure/shared-contracts';
import type * as SC from '@closure/shared-contracts';
import type { AssistantMessage } from '@earendil-works/pi-ai';

export interface ResolvedSlotOneShotTarget {
  readonly ref: SC.ModelRef;
  readonly resolved: SC.ResolvedModel;
  readonly fallbacks?: readonly SC.GenerateFallbackEntry[];
  readonly thinking?: SC.ThinkingControl;
  readonly matchedSlot?: SC.TaskModelSlot;
}

export interface UnifiedSlotOneShotParams {
  readonly projectPath?: string;
  readonly source: string;
  readonly invocationKey?: string;
  readonly slotPriority?: readonly SC.TaskModelSlot[];
  readonly explicitRef?: SC.ModelRef;
  readonly fallbacks?: readonly SC.GenerateFallbackEntry[];
  readonly fallbackToSlotOnExplicitError?: boolean;
  readonly system?: string;
  readonly systemParts?: readonly string[];
  readonly history?: readonly SC.PiNativeHistoryMessage[];
  readonly user: SC.PiNativeOneShotInput['userContent'];
  readonly temperature?: number;
  readonly maxOutputTokens?: number;
  readonly thinking?: SC.ThinkingControl;
  readonly lane?: SC.GenerationLane;
  readonly taskType?: string;
  readonly sessionKey?: string;
  readonly cacheControl?: boolean;
  readonly targetChapterId?: string;
  readonly roleId?: string;
  readonly sceneContext?: Partial<
    import('@closure/shell-core/core/l3RuntimePorts').L3SceneGateContext
  >;
  readonly tavern?: { readonly bypass?: boolean };
  readonly effectiveRatingTrack?: SC.EffectiveRatingTrack;
  readonly safetyRefusalFallback?: boolean;
  readonly runPlan?: { readonly planId: string };
  readonly onDelta?: (text: string) => void;
  readonly onFallback?: (event: SC.ModelFallbackSwitchEvent) => void;
  readonly abortSignal?: AbortSignal;
}

export const stripUndef = <T extends Record<string, unknown>>(obj: T): T =>
  Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T;

export const isNativeCarrierProtocol = (p: SC.ModelProtocol): boolean =>
  p === 'openai-chatgpt' || isCliProtocol(p);

export const composeUnifiedSystemPrompt = (input: {
  readonly system?: string;
  readonly systemParts?: readonly string[];
}): string | undefined => {
  const parts = [input.system ?? '', ...(input.systemParts ?? [])].filter(Boolean);
  return parts.length > 0 ? parts.join('\n\n') : undefined;
};

export const renderGenerationMessageText = (c: SC.GenerationMessage['content']): string =>
  typeof c === 'string'
    ? c
    : c
        .map((p) => (p.type === 'text' ? p.text : '[image]'))
        .join('\n')
        .trim();

export const buildDirectChatgptRecap = (messages: readonly SC.GenerationMessage[]): string =>
  messages
    .filter((m) => m.role !== 'system')
    .map((m) =>
      m.role === 'user' ? renderGenerationMessageText(m.content) : `[assistant]\n${m.content}`,
    )
    .join('\n\n');

export const buildUnifiedWireMessages = (
  systemPrompt: string | undefined,
  history: readonly SC.PiNativeHistoryMessage[] | undefined,
  user: SC.PiNativeOneShotInput['userContent'],
): SC.GenerationMessage[] => [
  ...(systemPrompt !== undefined ? [{ role: 'system' as const, content: systemPrompt }] : []),
  ...(history ?? []).flatMap((h): SC.GenerationMessage[] =>
    h.role === 'user'
      ? [{ role: 'user', content: h.content as SC.GenerationMessage['content'] }]
      : h.role === 'assistant'
        ? [{ role: 'assistant', content: h.content }]
        : [],
  ),
  { role: 'user', content: user as SC.GenerationMessage['content'] },
];

export const isAbortErrorLike = (err: unknown, signal?: AbortSignal): boolean =>
  Boolean(signal?.aborted || (err instanceof Error && err.name === 'AbortError'));

export function projectChatgptAssistantMessage(
  m: AssistantMessage,
  modelRef: SC.ModelRef,
  usage?: SC.GenerationUsage,
): SC.TextGenerationResponse {
  let text = '';
  let reasoning = '';
  const toolCalls: Array<{ id: string; name: string; arguments: string }> = [];
  for (const b of m.content) {
    if (b.type === 'text') text += b.text;
    else if (b.type === 'thinking') reasoning += b.thinking;
    else if (b.type === 'toolCall')
      toolCalls.push({ id: b.id, name: b.name, arguments: JSON.stringify(b.arguments) });
  }
  return {
    model: m.model,
    modelRef,
    text,
    ...(reasoning ? { reasoning } : {}),
    finishReason: m.stopReason === 'toolUse' ? 'tool_use' : 'stop',
    ...(usage ? { usage } : {}),
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
  };
}

export function resolveTaskSlotWithFallbacks(input: {
  readonly config: SC.ModelConfig;
  readonly taskSlots?: Partial<Record<SC.TaskModelSlot, SC.SlotAssignment>>;
  readonly slotPriority?: readonly SC.TaskModelSlot[];
  readonly explicitRef?: SC.ModelRef;
  readonly extraFallbacks?: readonly SC.GenerateFallbackEntry[];
  readonly fallbackToSlotOnExplicitError?: boolean;
  readonly resolveModelFn: (ref: SC.ModelRef, cfg: SC.ModelConfig) => SC.ResolvedModel;
}): ResolvedSlotOneShotTarget {
  const { config: cfg, resolveModelFn: fn, extraFallbacks: extra = [] } = input;
  const ok = (r: SC.ModelRef) => {
    const k = cfg.keys.find((x) => x.id === r.keyId);
    if (!k) return true;
    const m =
      !k.decision && k.protocol !== 'codex-cli'
        ? k.models.find((x) => x.id === r.modelId)
        : undefined;
    return Boolean(m && m.enabled !== false && (!m.capability || m.capability === 'text'));
  };
  const tryRes = (r: SC.ModelRef): SC.ResolvedModel | undefined => {
    if (!ok(r)) return undefined;
    try {
      const res = fn(r, cfg);
      return res.protocol !== 'codex-cli' && ok(res) ? res : undefined;
    } catch {
      return undefined;
    }
  };
  const toThinking = (e: Pick<SC.SlotFallbackEntry, 'thinking' | 'thinkingCustom'>) =>
    e.thinkingCustom?.trim()
      ? ({ level: 'custom', custom: e.thinkingCustom.trim() } as const)
      : e.thinking !== undefined
        ? ({ level: e.thinking } as const)
        : undefined;
  const pack = (
    resolved: SC.ResolvedModel,
    list: readonly SC.GenerateFallbackEntry[],
    thinking?: SC.ThinkingControl,
    matchedSlot?: SC.TaskModelSlot,
  ): ResolvedSlotOneShotTarget => {
    const ref: SC.ModelRef = { keyId: resolved.keyId, modelId: resolved.modelId };
    const seen = new Set([`${ref.keyId}\u0000${ref.modelId}`]);
    const fallbacks = list.filter((e) => {
      const k = `${e.ref.keyId}\u0000${e.ref.modelId}`;
      return seen.has(k) ? false : Boolean(seen.add(k));
    });
    return stripUndef({
      ref,
      resolved,
      matchedSlot,
      thinking,
      fallbacks: fallbacks.length > 0 ? fallbacks : undefined,
    });
  };
  if (input.explicitRef) {
    try {
      return pack(fn(input.explicitRef, cfg), extra);
    } catch (err) {
      if (!input.fallbackToSlotOnExplicitError) throw err;
    }
  }
  for (const slotName of input.slotPriority ?? []) {
    const slot = input.taskSlots?.[slotName] ?? cfg.taskModels?.[slotName];
    if (!slot?.keyId || !slot?.modelId) continue;
    let primary: { resolved: SC.ResolvedModel; thinking?: SC.ThinkingControl } | undefined;
    const fbs: SC.GenerateFallbackEntry[] = [];
    for (const item of [slot, ...(slot.fallbacks ?? [])]) {
      const res = tryRes(item);
      if (!res) continue;
      const thinking = toThinking(item);
      if (!primary) primary = { resolved: res, thinking };
      else fbs.push(stripUndef({ ref: { keyId: res.keyId, modelId: res.modelId }, thinking }));
    }
    if (primary) return pack(primary.resolved, [...fbs, ...extra], primary.thinking, slotName);
  }
  for (const key of cfg.keys) {
    if (key.decision || key.protocol === 'codex-cli') continue;
    for (const m of key.models) {
      const res =
        m.enabled !== false && (!m.capability || m.capability === 'text')
          ? tryRes({ keyId: key.id, modelId: m.id })
          : undefined;
      if (res) return pack(res, extra);
    }
  }
  return pack(fn({ keyId: 'default', modelId: 'default' }, cfg), extra);
}
