/**
 * Pure TypeScript normalizer for provider prompt-cache token accounting.
 * Zero Zod / zero Node dependencies so both browser and main bundles can reuse it.
 *
 * Preserves CR-18 semantics:
 * - Absent cache counters stay `null` with `status: 'unavailable'` (never fabricated as 0).
 * - Negative, non-integer, unsafe, overflowing, or contradictory counters report `status: 'invalid'`.
 * - Valid reported cache counters report `status: 'reported'`, distinguishing Anthropic exclusive
 *   (`input_tokens` excludes cache) from OpenAI/Google/SDK inclusive (`prompt_tokens` includes cache).
 */

export type UsageCacheStatus = 'reported' | 'unavailable' | 'invalid';

export type ProviderCacheAccountingMode = 'anthropic_exclusive' | 'inclusive' | 'auto';

export interface RawProviderCacheUsageInput {
  readonly provider?: string;
  readonly mode?: ProviderCacheAccountingMode;
  readonly inputTokens?: number | null;
  readonly promptTokens?: number | null;
  readonly cacheReadTokens?: number | null;
  readonly cacheReadInputTokens?: number | null;
  readonly cachedTokens?: number | null;
  readonly cachedContentTokenCount?: number | null;
  readonly cacheWriteTokens?: number | null;
  readonly cacheCreationInputTokens?: number | null;
}

export interface NormalizedCacheUsageResult {
  readonly status: UsageCacheStatus;
  readonly mode: 'anthropic_exclusive' | 'inclusive' | 'unknown';
  readonly inputTokens: number | null;
  readonly inclusiveInputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
  readonly conflictReason?: string;
}

function isNonNegativeSafeInt(value: number): boolean {
  return (
    Number.isFinite(value) && Number.isInteger(value) && value >= 0 && Number.isSafeInteger(value)
  );
}

function resolveUniqueCounter(
  entries: ReadonlyArray<readonly [field: string, value: number | null | undefined]>,
  conflictReason: string,
): { ok: true; value: number | null } | { ok: false; reason: string } {
  let resolved: number | null = null;
  let resolvedField = '';
  for (const [field, value] of entries) {
    if (value === undefined || value === null) continue;
    if (typeof value !== 'number' || !isNonNegativeSafeInt(value)) {
      return { ok: false, reason: `invalid_counter:${field}` };
    }
    if (resolved !== null && resolved !== value) {
      return { ok: false, reason: `${conflictReason}:${resolvedField}!=${field}` };
    }
    resolved = value;
    resolvedField = field;
  }
  return { ok: true, value: resolved };
}

function resolveAccountingMode(
  input: RawProviderCacheUsageInput,
): 'anthropic_exclusive' | 'inclusive' | 'unknown' {
  if (input.mode === 'anthropic_exclusive' || input.mode === 'inclusive') {
    return input.mode;
  }
  const provider = (input.provider ?? '').toLowerCase();
  if (
    provider.includes('anthropic') ||
    provider.includes('claude') ||
    input.cacheReadInputTokens != null ||
    input.cacheCreationInputTokens != null
  ) {
    return 'anthropic_exclusive';
  }
  if (
    provider.includes('openai') ||
    provider.includes('google') ||
    provider.includes('gemini') ||
    provider.includes('sdk') ||
    input.promptTokens != null ||
    input.cachedTokens != null ||
    input.cachedContentTokenCount != null
  ) {
    return 'inclusive';
  }
  return 'unknown';
}

function invalidResult(
  mode: NormalizedCacheUsageResult['mode'],
  conflictReason: string,
  partial?: {
    inputTokens?: number | null;
    inclusiveInputTokens?: number | null;
    cacheReadTokens?: number | null;
    cacheWriteTokens?: number | null;
  },
): NormalizedCacheUsageResult {
  return {
    status: 'invalid',
    mode,
    inputTokens: partial?.inputTokens ?? null,
    inclusiveInputTokens: partial?.inclusiveInputTokens ?? null,
    cacheReadTokens: partial?.cacheReadTokens ?? null,
    cacheWriteTokens: partial?.cacheWriteTokens ?? null,
    conflictReason,
  };
}

export function normalizeProviderCacheUsage(
  input: RawProviderCacheUsageInput,
): NormalizedCacheUsageResult {
  const mode = resolveAccountingMode(input);

  const readRes = resolveUniqueCounter(
    [
      ['cacheReadTokens', input.cacheReadTokens],
      ['cacheReadInputTokens', input.cacheReadInputTokens],
      ['cachedTokens', input.cachedTokens],
      ['cachedContentTokenCount', input.cachedContentTokenCount],
    ],
    'conflicting_cache_read_aliases',
  );
  if (!readRes.ok) {
    return invalidResult(mode, readRes.reason);
  }

  const writeRes = resolveUniqueCounter(
    [
      ['cacheWriteTokens', input.cacheWriteTokens],
      ['cacheCreationInputTokens', input.cacheCreationInputTokens],
    ],
    'conflicting_cache_write_aliases',
  );
  if (!writeRes.ok) {
    return invalidResult(mode, writeRes.reason, { cacheReadTokens: readRes.value });
  }

  if (
    input.inputTokens != null &&
    (typeof input.inputTokens !== 'number' || !isNonNegativeSafeInt(input.inputTokens))
  ) {
    return invalidResult(mode, 'invalid_counter:inputTokens', {
      cacheReadTokens: readRes.value,
      cacheWriteTokens: writeRes.value,
    });
  }
  if (
    input.promptTokens != null &&
    (typeof input.promptTokens !== 'number' || !isNonNegativeSafeInt(input.promptTokens))
  ) {
    return invalidResult(mode, 'invalid_counter:promptTokens', {
      cacheReadTokens: readRes.value,
      cacheWriteTokens: writeRes.value,
    });
  }

  const cacheReadTokens = readRes.value;
  const cacheWriteTokens = writeRes.value;
  const rawInputTokens = input.inputTokens ?? null;
  const rawPromptTokens = input.promptTokens ?? null;

  if (
    rawInputTokens !== null &&
    rawPromptTokens !== null &&
    mode !== 'anthropic_exclusive' &&
    rawInputTokens !== rawPromptTokens
  ) {
    return invalidResult(mode, 'conflicting_input_aliases:inputTokens!=promptTokens', {
      cacheReadTokens,
      cacheWriteTokens,
    });
  }

  // CR-18: absent cache counters remain unavailable rather than fabricated as 0.
  if (cacheReadTokens === null && cacheWriteTokens === null) {
    const knownInput =
      mode === 'anthropic_exclusive' ? rawInputTokens : (rawPromptTokens ?? rawInputTokens);
    return {
      status: 'unavailable',
      mode,
      inputTokens: knownInput,
      inclusiveInputTokens: knownInput,
      cacheReadTokens: null,
      cacheWriteTokens: null,
    };
  }

  if (mode === 'anthropic_exclusive') {
    const baseInput = rawInputTokens;
    const inclusive =
      baseInput !== null ? baseInput + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0) : null;
    if (inclusive !== null && !Number.isSafeInteger(inclusive)) {
      return invalidResult(mode, 'inclusive_input_overflow', {
        inputTokens: baseInput,
        cacheReadTokens,
        cacheWriteTokens,
      });
    }
    return {
      status: 'reported',
      mode,
      inputTokens: baseInput,
      inclusiveInputTokens: inclusive,
      cacheReadTokens,
      cacheWriteTokens,
    };
  }

  const inclusiveInput = rawPromptTokens ?? rawInputTokens;
  if (inclusiveInput !== null) {
    const totalCache = (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0);
    if (!Number.isSafeInteger(totalCache) || totalCache > inclusiveInput) {
      return invalidResult(mode, 'cache_exceeds_inclusive_input', {
        inclusiveInputTokens: inclusiveInput,
        cacheReadTokens,
        cacheWriteTokens,
      });
    }
    return {
      status: 'reported',
      mode: mode === 'unknown' ? 'inclusive' : mode,
      inputTokens: inclusiveInput - totalCache,
      inclusiveInputTokens: inclusiveInput,
      cacheReadTokens,
      cacheWriteTokens,
    };
  }

  return {
    status: 'reported',
    mode,
    inputTokens: null,
    inclusiveInputTokens: null,
    cacheReadTokens,
    cacheWriteTokens,
  };
}
