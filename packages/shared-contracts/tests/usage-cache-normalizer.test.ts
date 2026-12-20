import { describe, expect, it } from 'vitest';
import { normalizeProviderCacheUsage } from '../src/contracts/usage-cache-normalizer';

describe('normalizeProviderCacheUsage', () => {
  it('handles Anthropic exclusive accounting (input excludes cache read and write)', () => {
    const res = normalizeProviderCacheUsage({
      provider: 'anthropic',
      inputTokens: 1200,
      cacheReadInputTokens: 800,
      cacheCreationInputTokens: 400,
    });
    expect(res).toEqual({
      status: 'reported',
      mode: 'anthropic_exclusive',
      inputTokens: 1200,
      inclusiveInputTokens: 2400,
      cacheReadTokens: 800,
      cacheWriteTokens: 400,
    });
  });

  it('handles OpenAI/Google/SDK inclusive accounting (promptTokens includes cached tokens)', () => {
    const openai = normalizeProviderCacheUsage({
      provider: 'openai',
      promptTokens: 2000,
      cachedTokens: 1500,
    });
    expect(openai).toEqual({
      status: 'reported',
      mode: 'inclusive',
      inputTokens: 500,
      inclusiveInputTokens: 2000,
      cacheReadTokens: 1500,
      cacheWriteTokens: null,
    });

    const google = normalizeProviderCacheUsage({
      provider: 'google',
      promptTokens: 1000,
      cachedContentTokenCount: 250,
    });
    expect(google).toEqual({
      status: 'reported',
      mode: 'inclusive',
      inputTokens: 750,
      inclusiveInputTokens: 1000,
      cacheReadTokens: 250,
      cacheWriteTokens: null,
    });
  });

  it('marks absent cache counters as unavailable instead of fabricating zero (CR-18)', () => {
    expect(normalizeProviderCacheUsage({})).toEqual({
      status: 'unavailable',
      mode: 'unknown',
      inputTokens: null,
      inclusiveInputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
    });

    expect(
      normalizeProviderCacheUsage({
        provider: 'openai',
        promptTokens: 900,
      }),
    ).toEqual({
      status: 'unavailable',
      mode: 'inclusive',
      inputTokens: 900,
      inclusiveInputTokens: 900,
      cacheReadTokens: null,
      cacheWriteTokens: null,
    });
  });

  it('preserves explicit zero cache counters as reported', () => {
    const res = normalizeProviderCacheUsage({
      provider: 'openai',
      promptTokens: 500,
      cachedTokens: 0,
    });
    expect(res.status).toBe('reported');
    expect(res.cacheReadTokens).toBe(0);
    expect(res.inputTokens).toBe(500);
  });

  it('rejects negative, fractional, unsafe, overflowing, and conflicting counters as invalid', () => {
    expect(
      normalizeProviderCacheUsage({ provider: 'openai', promptTokens: 100, cachedTokens: -1 }),
    ).toMatchObject({ status: 'invalid', conflictReason: 'invalid_counter:cachedTokens' });

    expect(
      normalizeProviderCacheUsage({ provider: 'openai', promptTokens: 100, cachedTokens: 12.5 }),
    ).toMatchObject({ status: 'invalid', conflictReason: 'invalid_counter:cachedTokens' });

    expect(
      normalizeProviderCacheUsage({ provider: 'openai', promptTokens: 100, cachedTokens: 150 }),
    ).toMatchObject({ status: 'invalid', conflictReason: 'cache_exceeds_inclusive_input' });

    expect(
      normalizeProviderCacheUsage({
        provider: 'openai',
        promptTokens: 500,
        cachedTokens: 100,
        cacheReadTokens: 200,
      }),
    ).toMatchObject({ status: 'invalid' });

    expect(
      normalizeProviderCacheUsage({
        provider: 'anthropic',
        inputTokens: 100,
        cacheWriteTokens: 10,
        cacheCreationInputTokens: 20,
      }),
    ).toMatchObject({ status: 'invalid' });

    expect(
      normalizeProviderCacheUsage({
        provider: 'anthropic',
        inputTokens: Number.MAX_SAFE_INTEGER,
        cacheReadInputTokens: 10,
      }),
    ).toMatchObject({ status: 'invalid', conflictReason: 'inclusive_input_overflow' });
  });
});
