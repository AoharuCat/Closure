import type { ParamAdapterModelCapabilities, TavernParamSource } from './paramAdapter';

export interface ProtocolAdaptContext {
  source: TavernParamSource;
  capabilities: ParamAdapterModelCapabilities;
  modelId: string;
  effort: string | undefined;
  rawPrefill: string | null;
  maxTokens: number | undefined;
  params: Record<string, unknown>;
  thinkingParams: Record<string, unknown>;
  deleteBodyKeys: string[];
  clip: (param: string, originalValue: unknown, reason: string) => void;
}

const EFFORT_BUDGET_MAP: Readonly<Record<string, number>> = {
  minimal: 1_024,
  low: 2_048,
  medium: 8_192,
  high: 16_384,
  xhigh: 32_768,
  max: 32_768,
};

export function isFiniteNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function effortToBudgetTokens(effort: string): number {
  return EFFORT_BUDGET_MAP[effort] ?? 8_192;
}

function isClaude46OrNewer(modelId: string): boolean {
  const m = modelId.toLowerCase();
  return (
    /claude-(?:opus|sonnet|haiku)-4[-.][6-9]\b/.test(m) ||
    /claude-4[-.][6-9]\b/.test(m) ||
    /claude-(?:opus|sonnet|haiku)-5\b/.test(m) ||
    /claude-5\b/.test(m)
  );
}

function isClaudeAdaptiveFamily(modelId: string): boolean {
  const m = modelId.toLowerCase();
  return (
    isClaude46OrNewer(m) ||
    /claude-(?:opus|sonnet|haiku)-4[-.]5\b/.test(m) ||
    /claude-4[-.]5\b/.test(m)
  );
}

function isOpenAiReasoningFamily(modelId: string): boolean {
  const m = modelId.toLowerCase();
  return /(?:^|\/)(?:o1|o3|o4|gpt-5)(?:[-.]|$)/.test(m);
}

function isGemini3Or4Family(modelId: string): boolean {
  return /gemini-(?:3|4)/.test(modelId.toLowerCase());
}

function isGeminiForcedThinking(modelId: string): boolean {
  const m = modelId.toLowerCase();
  return /gemini-2\.5-pro\b/.test(m) || /gemini-3(?:\.\d+)?-pro\b/.test(m) || /gemini-4/.test(m);
}

export function adaptOpenAiParams(ctx: ProtocolAdaptContext): string | null {
  const {
    source,
    capabilities,
    modelId,
    effort,
    rawPrefill,
    maxTokens,
    params,
    thinkingParams,
    clip,
  } = ctx;
  const dropTemp = capabilities.dropTemperatureWhenThinking ?? isOpenAiReasoningFamily(modelId);
  let assistantPrefill: string | null = null;

  if (maxTokens !== undefined) params.max_tokens = maxTokens;
  if (dropTemp) ctx.deleteBodyKeys.push('temperature', 'top_p');

  if (isFiniteNum(source.temperature)) {
    if (dropTemp) {
      clip(
        'temperature',
        source.temperature,
        'OpenAI reasoning models do not accept custom temperature.',
      );
    } else if (source.temperature < 0 || source.temperature > 2) {
      const clamped = Math.min(2, Math.max(0, source.temperature));
      params.temperature = clamped;
      clip(
        'temperature',
        source.temperature,
        `Clamped temperature to OpenAI range [0, 2] (${clamped}).`,
      );
    } else {
      params.temperature = source.temperature;
    }
  }

  if (isFiniteNum(source.top_p)) {
    if (dropTemp) {
      clip('top_p', source.top_p, 'OpenAI reasoning models do not accept custom top_p.');
    } else if (source.top_p > 0 && source.top_p <= 1) {
      params.top_p = source.top_p;
    } else {
      clip('top_p', source.top_p, 'Invalid top_p outside (0, 1].');
    }
  }

  if (isFiniteNum(source.frequency_penalty) && source.frequency_penalty !== 0) {
    if (dropTemp) {
      clip(
        'frequency_penalty',
        source.frequency_penalty,
        'OpenAI reasoning models reject frequency_penalty.',
      );
    } else {
      params.frequency_penalty = Math.min(2, Math.max(-2, source.frequency_penalty));
    }
  }

  if (isFiniteNum(source.presence_penalty) && source.presence_penalty !== 0) {
    if (dropTemp) {
      clip(
        'presence_penalty',
        source.presence_penalty,
        'OpenAI reasoning models reject presence_penalty.',
      );
    } else {
      params.presence_penalty = Math.min(2, Math.max(-2, source.presence_penalty));
    }
  }

  if (isFiniteNum(source.seed) && source.seed >= 0) params.seed = Math.floor(source.seed);

  if (isFiniteNum(source.top_k) && source.top_k > 0) {
    clip('top_k', source.top_k, 'OpenAI protocol does not support top_k.');
  }
  if (isFiniteNum(source.min_p) && source.min_p > 0) {
    clip('min_p', source.min_p, 'OpenAI protocol does not support min_p.');
  }
  if (isFiniteNum(source.top_a) && source.top_a > 0) {
    clip('top_a', source.top_a, 'OpenAI protocol does not support top_a.');
  }
  if (isFiniteNum(source.repetition_penalty) && source.repetition_penalty !== 1) {
    clip(
      'repetition_penalty',
      source.repetition_penalty,
      'OpenAI protocol does not support repetition_penalty.',
    );
  }

  if (effort && effort !== 'auto' && effort !== 'none' && effort !== 'off') {
    const normalized = effort === 'xhigh' || effort === 'max' ? 'high' : effort;
    if (normalized !== effort) {
      clip(
        'reasoning_effort',
        effort,
        `Mapped OpenAI reasoning_effort "${effort}" to "${normalized}".`,
      );
    }
    thinkingParams.reasoning_effort = normalized;
  }

  if (source.show_thoughts === true) {
    clip('show_thoughts', true, 'OpenAI protocol does not accept a show_thoughts wire parameter.');
  }

  if (Array.isArray(source.stop) && source.stop.length > 0) {
    const filteredStop = source.stop.filter((s) => typeof s === 'string' && s.length > 0);
    if (filteredStop.length > 0) params.stop = filteredStop;
  }
  if (rawPrefill) {
    if (capabilities.supportsPrefill === true) {
      assistantPrefill = rawPrefill;
    } else {
      clip(
        'assistant_prefill',
        rawPrefill,
        'Standard OpenAI Chat Completions does not support assistant prefill.',
      );
    }
  }
  return assistantPrefill;
}

export function adaptAnthropicParams(ctx: ProtocolAdaptContext): string | null {
  const {
    source,
    capabilities,
    modelId,
    effort,
    rawPrefill,
    maxTokens,
    params,
    thinkingParams,
    clip,
  } = ctx;
  let assistantPrefill: string | null = null;

  if (maxTokens !== undefined) params.max_tokens = maxTokens;

  if (isFiniteNum(source.frequency_penalty) && source.frequency_penalty !== 0) {
    clip(
      'frequency_penalty',
      source.frequency_penalty,
      'Anthropic Messages API does not support frequency_penalty.',
    );
  }
  if (isFiniteNum(source.presence_penalty) && source.presence_penalty !== 0) {
    clip(
      'presence_penalty',
      source.presence_penalty,
      'Anthropic Messages API does not support presence_penalty.',
    );
  }
  if (isFiniteNum(source.repetition_penalty) && source.repetition_penalty !== 1) {
    clip(
      'repetition_penalty',
      source.repetition_penalty,
      'Anthropic Messages API does not support repetition_penalty.',
    );
  }
  if (isFiniteNum(source.min_p) && source.min_p > 0) {
    clip('min_p', source.min_p, 'Anthropic Messages API does not support min_p.');
  }
  if (isFiniteNum(source.top_a) && source.top_a > 0) {
    clip('top_a', source.top_a, 'Anthropic Messages API does not support top_a.');
  }
  if (isFiniteNum(source.seed) && source.seed >= 0) {
    clip('seed', source.seed, 'Anthropic Messages API does not support seed.');
  }

  const adaptive = isClaudeAdaptiveFamily(modelId);
  let thinkingEnabled = false;

  if (effort && effort !== 'auto') {
    if (effort === 'none' || effort === 'off') {
      thinkingParams.thinking = { type: 'disabled' };
    } else {
      thinkingEnabled = true;
      if (adaptive) {
        const mappedEffort = effort === 'minimal' ? 'low' : effort === 'xhigh' ? 'max' : effort;
        thinkingParams.thinking = {
          type: 'adaptive',
          display: source.show_thoughts === false ? 'omitted' : 'summarized',
        };
        thinkingParams.output_config = { effort: mappedEffort };
      } else {
        const requestedBudget = effortToBudgetTokens(effort);
        const effectiveMax = maxTokens ?? requestedBudget + 8_192;
        const budget = Math.max(1_024, Math.min(requestedBudget, effectiveMax - 1));
        thinkingParams.thinking = { type: 'enabled', budget_tokens: budget };
        if (maxTokens === undefined || maxTokens <= budget) {
          params.max_tokens = Math.max(effectiveMax, budget + 1_024);
        }
      }
    }
  }

  if (thinkingEnabled) {
    ctx.deleteBodyKeys.push('temperature', 'top_p', 'top_k');
  }
  if (Array.isArray(source.stop) && source.stop.length > 0) {
    const filteredStop = source.stop.filter((s) => typeof s === 'string' && s.length > 0);
    if (filteredStop.length > 0) params.stop_sequences = filteredStop;
  }
  if (isFiniteNum(source.temperature)) {
    if (thinkingEnabled) {
      clip(
        'temperature',
        source.temperature,
        'Anthropic extended/adaptive thinking requires default temperature (omitted).',
      );
    } else if (source.temperature > 1) {
      params.temperature = 1;
      clip('temperature', source.temperature, 'Clamped temperature to Anthropic maximum 1.0.');
    } else if (source.temperature >= 0) {
      params.temperature = source.temperature;
    }
  }

  if (isFiniteNum(source.top_p) && source.top_p > 0 && source.top_p <= 1) {
    if (thinkingEnabled) {
      clip('top_p', source.top_p, 'Anthropic extended/adaptive thinking forbids custom top_p.');
    } else if (adaptive && params.temperature !== undefined) {
      clip(
        'top_p',
        source.top_p,
        'Claude 4.5+/4.6+ forbids sending both temperature and top_p simultaneously.',
      );
    } else {
      params.top_p = source.top_p;
    }
  }

  if (isFiniteNum(source.top_k) && source.top_k > 0) {
    if (thinkingEnabled) {
      clip('top_k', source.top_k, 'Anthropic extended/adaptive thinking forbids top_k.');
    } else {
      params.top_k = Math.floor(source.top_k);
    }
  }

  if (rawPrefill) {
    const prefillAllowed =
      capabilities.supportsPrefill !== undefined
        ? capabilities.supportsPrefill
        : !isClaude46OrNewer(modelId);
    if (prefillAllowed) {
      assistantPrefill = rawPrefill;
    } else {
      clip(
        'assistant_prefill',
        rawPrefill,
        'Claude 4.6+ deprecates and forbids assistant prefill.',
      );
    }
  }
  return assistantPrefill;
}

export function adaptGoogleParams(ctx: ProtocolAdaptContext): string | null {
  const {
    source,
    capabilities,
    modelId,
    effort,
    rawPrefill,
    maxTokens,
    params,
    thinkingParams,
    clip,
  } = ctx;
  let assistantPrefill: string | null = null;

  if (maxTokens !== undefined) params.maxOutputTokens = maxTokens;

  const usesLevel = isGemini3Or4Family(modelId);
  const forcedThinking = isGeminiForcedThinking(modelId);
  const dropTempWithThinking =
    capabilities.dropTemperatureWhenThinking ?? /gemini-4[hcn]\b/i.test(modelId);
  const thoughtsOpt =
    source.show_thoughts !== undefined ? { includeThoughts: source.show_thoughts } : {};

  let thinkingActive = false;
  if (effort && effort !== 'auto') {
    if (effort === 'none' || effort === 'off') {
      if (forcedThinking) {
        thinkingActive = true;
        thinkingParams.thinkingConfig = usesLevel
          ? { thinkingLevel: 'LOW', ...thoughtsOpt }
          : { thinkingBudget: 1_024, ...thoughtsOpt };
        clip(
          'reasoning_effort',
          effort,
          'Forced-thinking Gemini model cannot disable thinking; degraded to weakest legal level.',
        );
      } else {
        thinkingParams.thinkingConfig = usesLevel
          ? { thinkingLevel: 'MINIMAL' }
          : { thinkingBudget: 0 };
      }
    } else {
      thinkingActive = true;
      if (usesLevel) {
        const levelMap: Record<string, string> = {
          minimal: 'MINIMAL',
          low: 'LOW',
          medium: 'MEDIUM',
          high: 'HIGH',
          xhigh: 'HIGH',
          max: 'HIGH',
        };
        const mappedLevel = levelMap[effort] ?? 'HIGH';
        if (effort === 'xhigh' || effort === 'max') {
          clip('reasoning_effort', effort, `Mapped Gemini thinkingLevel "${effort}" to "HIGH".`);
        }
        thinkingParams.thinkingConfig = { thinkingLevel: mappedLevel, ...thoughtsOpt };
      } else {
        thinkingParams.thinkingConfig = {
          thinkingBudget: effortToBudgetTokens(effort),
          ...thoughtsOpt,
        };
      }
    }
  } else if (source.show_thoughts !== undefined) {
    thinkingParams.thinkingConfig = { includeThoughts: source.show_thoughts };
  }

  if (thinkingActive && dropTempWithThinking) {
    ctx.deleteBodyKeys.push('temperature', 'topP');
  }
  if (Array.isArray(source.stop) && source.stop.length > 0) {
    const filteredStop = source.stop.filter((s) => typeof s === 'string' && s.length > 0);
    if (filteredStop.length > 0) params.stopSequences = filteredStop;
  }

  if (isFiniteNum(source.temperature)) {
    if (thinkingActive && dropTempWithThinking) {
      clip(
        'temperature',
        source.temperature,
        'Gemini 4 thinking model rejects custom temperature when thinking is set.',
      );
    } else {
      params.temperature = Math.min(2, Math.max(0, source.temperature));
    }
  }

  if (isFiniteNum(source.top_p) && source.top_p > 0 && source.top_p <= 1) {
    if (thinkingActive && dropTempWithThinking) {
      clip(
        'top_p',
        source.top_p,
        'Gemini 4 thinking model rejects custom topP when thinking is set.',
      );
    } else {
      params.topP = source.top_p;
    }
  }

  if (isFiniteNum(source.top_k) && source.top_k > 0) params.topK = Math.floor(source.top_k);
  if (isFiniteNum(source.seed) && source.seed >= 0) params.seed = Math.floor(source.seed);
  if (isFiniteNum(source.min_p) && source.min_p > 0)
    clip('min_p', source.min_p, 'Google Gemini API does not support min_p.');
  if (isFiniteNum(source.top_a) && source.top_a > 0)
    clip('top_a', source.top_a, 'Google Gemini API does not support top_a.');
  if (isFiniteNum(source.repetition_penalty) && source.repetition_penalty !== 1) {
    clip(
      'repetition_penalty',
      source.repetition_penalty,
      'Google Gemini API does not support repetition_penalty.',
    );
  }

  const applyPenalty = (
    key: 'frequency_penalty' | 'presence_penalty',
    targetKey: string,
    val: unknown,
  ) => {
    if (!isFiniteNum(val) || val === 0) return;
    if (thinkingActive && dropTempWithThinking) {
      clip(key, val, `Google Gemini thinking model rejects ${targetKey}.`);
      return;
    }
    const clamped = Math.min(2, Math.max(-2, val));
    if (clamped !== val) clip(key, val, `Clamped Google ${targetKey} to [-2, 2] (${clamped}).`);
    params[targetKey] = clamped;
  };
  applyPenalty('frequency_penalty', 'frequencyPenalty', source.frequency_penalty);
  applyPenalty('presence_penalty', 'presencePenalty', source.presence_penalty);

  if (rawPrefill) {
    if (capabilities.supportsPrefill === true) {
      assistantPrefill = rawPrefill;
    } else {
      clip(
        'assistant_prefill',
        rawPrefill,
        'Google Gemini native API does not support assistant prefill.',
      );
    }
  }
  return assistantPrefill;
}
