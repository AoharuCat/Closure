/** Responses wire totals include cache input and reasoning output; never add either twice. */
export interface PlanTokens {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  thinkingTokens?: number;
}

export interface PlanUsage {
  state: 'known' | 'unknown';
  tokens: PlanTokens;
  billing: 'chatgpt-plan';
  cost: 'unavailable';
}

export function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function projectPlanUsage(value: unknown): PlanUsage {
  const wire = record(value);
  const tokens: PlanTokens = {};
  let valid = true;
  const take = (key: keyof PlanTokens, count: unknown) => {
    if (count === undefined) return;
    if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) tokens[key] = count;
    else valid = false;
  };
  take('promptTokens', wire?.input_tokens);
  take('completionTokens', wire?.output_tokens);
  take('totalTokens', wire?.total_tokens);
  take('cacheReadTokens', record(wire?.input_tokens_details)?.cached_tokens);
  take('cacheWriteTokens', record(wire?.input_tokens_details)?.cache_write_tokens);
  take('thinkingTokens', record(wire?.output_tokens_details)?.reasoning_tokens);
  const complete = tokens.promptTokens !== undefined && tokens.completionTokens !== undefined;
  if (complete) {
    const total = tokens.promptTokens! + tokens.completionTokens!;
    if (tokens.totalTokens === undefined && Number.isSafeInteger(total)) tokens.totalTokens = total;
    if (
      tokens.totalTokens !== total ||
      (tokens.cacheReadTokens ?? 0) + (tokens.cacheWriteTokens ?? 0) > tokens.promptTokens! ||
      (tokens.thinkingTokens ?? 0) > tokens.completionTokens!
    )
      valid = false;
  }
  return {
    state: complete && valid ? 'known' : 'unknown',
    tokens,
    billing: 'chatgpt-plan',
    cost: 'unavailable',
  };
}
