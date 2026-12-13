import type { TavernSamplingOverridePolicy } from '@closure/shared-contracts';
import {
  adaptAnthropicParams,
  adaptGoogleParams,
  adaptOpenAiParams,
  isFiniteNum,
  type ProtocolAdaptContext,
} from './paramAdapterProtocols';

export type TavernTargetProtocol = 'openai' | 'openai-chatgpt' | 'google' | 'anthropic' | 'cli';

export const TAVERN_DECODING_SAMPLING_KEYS = [
  'temperature',
  'top_p',
  'top_k',
  'min_p',
  'top_a',
  'frequency_penalty',
  'presence_penalty',
  'repetition_penalty',
  'seed',
] as const;

export interface TavernParamSource {
  temperature?: number;
  top_p?: number;
  top_k?: number;
  min_p?: number;
  top_a?: number;
  frequency_penalty?: number;
  presence_penalty?: number;
  repetition_penalty?: number;
  openai_max_tokens?: number;
  seed?: number;
  reasoning_effort?: string;
  show_thoughts?: boolean;
  assistant_prefill?: string;
  stop?: string[];
}

export interface ParamAdapterModelCapabilities {
  protocol: TavernTargetProtocol;
  modelId?: string;
  /** Optional hard output token ceiling for the target model. */
  maxOutputTokens?: number;
  /** Override prefill capability explicitly when known (e.g. relay vs native). */
  supportsPrefill?: boolean;
  /** Override whether thinking drops temperature/top_p on this model. */
  dropTemperatureWhenThinking?: boolean;
  /** 3-tier conflict resolution policy (defaults to `'preset_wins'` on low-level calls). */
  policy?: TavernSamplingOverridePolicy;
}

export interface ClippedParamDiagnostic {
  param: string;
  originalValue: unknown;
  reason: string;
  protocol: TavernTargetProtocol;
  modelId?: string;
}

export interface AdaptedModelParams {
  protocol: TavernTargetProtocol;
  modelId?: string;
  /** Safe provider-ready sampling/generation payload. */
  params: Record<string, unknown>;
  /** Safe provider-ready thinking / reasoning payload. */
  thinkingParams: Record<string, unknown>;
  /** Assistant prefill string when legally supported by protocol + model, else null. */
  assistantPrefill: string | null;
  /** Diagnostics for every parameter that was dropped, clamped, or degraded. */
  clippedParams: ClippedParamDiagnostic[];
  /** Existing body keys that must be deleted when applying overlay (e.g. temperature under Anthropic thinking). */
  deleteBodyKeys?: string[];
}

const VALID_REASONING_EFFORTS = new Set([
  'auto',
  'none',
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

function normalizeEffort(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const lower = raw.trim().toLowerCase();
  return VALID_REASONING_EFFORTS.has(lower) ? lower : undefined;
}

function isRuntimeParamActive(source: TavernParamSource, key: keyof TavernParamSource): boolean {
  const val = source[key];
  if (val === undefined) return false;
  if (key === 'frequency_penalty' || key === 'presence_penalty')
    return isFiniteNum(val) && val !== 0;
  if (key === 'repetition_penalty') return isFiniteNum(val) && val !== 1;
  if (key === 'top_k' || key === 'min_p' || key === 'top_a' || key === 'openai_max_tokens') {
    return isFiniteNum(val) && val > 0;
  }
  if (key === 'seed') return isFiniteNum(val) && val >= 0;
  if (key === 'temperature' || key === 'top_p') return isFiniteNum(val);
  if (key === 'reasoning_effort') return typeof val === 'string' && val.trim().length > 0;
  if (key === 'show_thoughts') return typeof val === 'boolean';
  if (key === 'assistant_prefill') return typeof val === 'string' && val.length > 0;
  if (key === 'stop') return Array.isArray(val) && val.some((s) => typeof s === 'string' && s);
  return false;
}

const ALL_RUNTIME_PARAM_KEYS: readonly (keyof TavernParamSource)[] = [
  ...TAVERN_DECODING_SAMPLING_KEYS,
  'openai_max_tokens',
  'reasoning_effort',
  'show_thoughts',
  'assistant_prefill',
  'stop',
];

/** Returns all runtime sampling/thinking/prefill/maxTokens keys carrying an active value. */
export function collectPresetRuntimeParamKeys(source: TavernParamSource): string[] {
  return ALL_RUNTIME_PARAM_KEYS.filter((k) => isRuntimeParamActive(source, k));
}

/** Retains ONLY decoding/sampling keys, strictly omitting thinking, maxTokens, prefill, and stop. */
export function filterSamplingOnlySource(source: TavernParamSource): TavernParamSource {
  const filtered: TavernParamSource = {};
  for (const key of TAVERN_DECODING_SAMPLING_KEYS) {
    if (source[key] !== undefined) filtered[key] = source[key];
  }
  return filtered;
}

function adaptChatgptPlanParams(
  ctx: ProtocolAdaptContext,
  policy: TavernSamplingOverridePolicy,
): string | null {
  const { source, effort, thinkingParams, clip } = ctx;
  const samplingReason = 'ChatGPT Plan OAuth endpoint does not accept raw sampling overrides.';
  for (const key of TAVERN_DECODING_SAMPLING_KEYS) {
    if (isRuntimeParamActive(source, key)) clip(key, source[key], samplingReason);
  }
  if (policy === 'sampling_only') return null;

  if (isRuntimeParamActive(source, 'openai_max_tokens')) {
    clip(
      'openai_max_tokens',
      source.openai_max_tokens,
      'ChatGPT Plan OAuth endpoint does not accept custom max_tokens overrides.',
    );
  }
  if (isRuntimeParamActive(source, 'assistant_prefill')) {
    clip(
      'assistant_prefill',
      source.assistant_prefill,
      'ChatGPT Plan OAuth endpoint does not support assistant prefill.',
    );
  }
  if (source.show_thoughts !== undefined) {
    clip(
      'show_thoughts',
      source.show_thoughts,
      'ChatGPT Plan OAuth endpoint does not accept a show_thoughts wire parameter.',
    );
  }
  if (isRuntimeParamActive(source, 'stop')) {
    clip('stop', source.stop, 'ChatGPT Plan OAuth endpoint does not accept stop overrides.');
  }
  if (effort && effort !== 'auto') {
    const normalized = effort === 'off' ? 'none' : effort;
    if (normalized !== effort) {
      clip(
        'reasoning_effort',
        effort,
        `Mapped ChatGPT Plan reasoning_effort "${effort}" to "${normalized}".`,
      );
    }
    thinkingParams.reasoning_effort = normalized;
  }
  return null;
}

function adaptCliSkippedParams(ctx: ProtocolAdaptContext): string | null {
  const reason =
    'ACP/CLI protocol manages model sampling and thinking natively; preset overrides skipped.';
  for (const key of ALL_RUNTIME_PARAM_KEYS) {
    if (isRuntimeParamActive(ctx.source, key)) ctx.clip(key, ctx.source[key], reason);
  }
  return null;
}

/**
 * Safely map SillyTavern sampling, thinking, and prefill parameters onto
 * OpenAI, ChatGPT Plan OAuth, Google (Gemini), Anthropic, or CLI protocols while
 * honoring `samplingOverridePolicy` and emitting structured `clippedParams[]`.
 */
export function adaptTavernParams(
  source: TavernParamSource,
  capabilities: ParamAdapterModelCapabilities,
): AdaptedModelParams {
  const { protocol, modelId = '' } = capabilities;
  const policy: TavernSamplingOverridePolicy = capabilities.policy ?? 'preset_wins';
  const params: Record<string, unknown> = {};
  const thinkingParams: Record<string, unknown> = {};
  const clippedParams: ClippedParamDiagnostic[] = [];

  if (policy === 'closure_wins') {
    return {
      protocol,
      ...(modelId ? { modelId } : {}),
      params,
      thinkingParams,
      assistantPrefill: null,
      clippedParams,
    };
  }

  const effectiveSource = policy === 'sampling_only' ? filterSamplingOnlySource(source) : source;
  const clip = (param: string, originalValue: unknown, reason: string) => {
    clippedParams.push({
      param,
      originalValue,
      reason,
      protocol,
      ...(modelId ? { modelId } : {}),
    });
  };

  let maxTokens: number | undefined;
  if (
    protocol !== 'openai-chatgpt' &&
    protocol !== 'cli' &&
    isFiniteNum(effectiveSource.openai_max_tokens) &&
    effectiveSource.openai_max_tokens > 0
  ) {
    const requested = Math.floor(effectiveSource.openai_max_tokens);
    if (
      isFiniteNum(capabilities.maxOutputTokens) &&
      capabilities.maxOutputTokens > 0 &&
      requested > capabilities.maxOutputTokens
    ) {
      clip(
        'openai_max_tokens',
        requested,
        `Clamped max tokens from ${requested} to model ceiling ${capabilities.maxOutputTokens}.`,
      );
      maxTokens = Math.floor(capabilities.maxOutputTokens);
    } else {
      maxTokens = requested;
    }
  }

  const deleteBodyKeys: string[] = [];
  const ctx: ProtocolAdaptContext = {
    source: effectiveSource,
    capabilities,
    modelId,
    effort: normalizeEffort(effectiveSource.reasoning_effort),
    rawPrefill:
      typeof effectiveSource.assistant_prefill === 'string' &&
      effectiveSource.assistant_prefill.length > 0
        ? effectiveSource.assistant_prefill
        : null,
    maxTokens,
    params,
    thinkingParams,
    deleteBodyKeys,
    clip,
  };

  const assistantPrefill =
    protocol === 'openai-chatgpt'
      ? adaptChatgptPlanParams(ctx, policy)
      : protocol === 'cli'
        ? adaptCliSkippedParams(ctx)
        : protocol === 'openai'
          ? adaptOpenAiParams(ctx)
          : protocol === 'anthropic'
            ? adaptAnthropicParams(ctx)
            : adaptGoogleParams(ctx);

  return {
    protocol,
    ...(modelId ? { modelId } : {}),
    params,
    thinkingParams,
    assistantPrefill,
    clippedParams,
    ...(deleteBodyKeys.length > 0 ? { deleteBodyKeys } : {}),
  };
}
