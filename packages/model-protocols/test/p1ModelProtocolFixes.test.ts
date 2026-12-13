import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveModelInfo, type ResolvedModel } from '@closure/shared-contracts';
import {
  applyThinkingControls,
  generateEmbeddings,
  generateImage,
  listModels,
  mergeHeadersCaseInsensitive,
  rerank,
  truncateForLedger,
} from '../src';

const ORIGINAL_FETCH = globalThis.fetch;

describe('P1 Batch 1 — model-registry, textControls, headers, and ledger scrubbing', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    globalThis.fetch = ORIGINAL_FETCH;
  });

  it('#2: Claude 3.7 and 4.5 models expose 64K maxOutputTokens and applyThinkingControls clamps claude-budget safely below cap', () => {
    for (const id of [
      'claude-opus-4-5-20251101',
      'claude-sonnet-4-5',
      'claude-haiku-4-5',
      'claude-3-7-sonnet',
    ]) {
      const info = resolveModelInfo(id);
      expect(info.thinking).toBe('claude-budget');
      expect(info.limits).toEqual({ contextWindow: 200_000, maxOutputTokens: 64_000 });
    }

    // max level (32768) under non-streaming default cap (32768) clamps budget strictly below cap
    const body32k: Record<string, unknown> = { max_tokens: 32_768 };
    const injected32k = applyThinkingControls(
      body32k,
      { level: 'max' },
      'claude-budget',
      'anthropic-compatible',
      { limits: { contextWindow: 200_000, maxOutputTokens: 64_000 }, maxTokensCeiling: 32_768 },
    );
    expect(injected32k).toBe(true);
    expect(body32k.max_tokens).toBe(32_768);
    expect((body32k.thinking as { budget_tokens: number }).budget_tokens).toBeGreaterThanOrEqual(
      1024,
    );
    expect((body32k.thinking as { budget_tokens: number }).budget_tokens).toBeLessThan(32_768);

    // custom 60000 under 64000 ceiling keeps 60000 and clamps max_tokens at 64000 (not 68192)
    const body64k: Record<string, unknown> = { max_tokens: 64_000 };
    applyThinkingControls(
      body64k,
      { level: 'custom', custom: '60000' },
      'claude-budget',
      'anthropic-compatible',
      { limits: { contextWindow: 200_000, maxOutputTokens: 64_000 }, maxTokensCeiling: 64_000 },
    );
    expect(body64k.thinking).toEqual({ type: 'enabled', budget_tokens: 60_000 });
    expect(body64k.max_tokens).toBe(64_000);

    // short caller cap 4096 with high (16384) clamps budget below 4096 without exceeding cap
    const body4k: Record<string, unknown> = { max_tokens: 4096 };
    applyThinkingControls(body4k, { level: 'high' }, 'claude-budget', 'anthropic-compatible', {
      limits: { contextWindow: 200_000, maxOutputTokens: 64_000 },
      maxTokensCeiling: 4096,
    });
    expect(body4k.max_tokens).toBe(4096);
    expect((body4k.thinking as { budget_tokens: number }).budget_tokens).toBeGreaterThanOrEqual(
      1024,
    );
    expect((body4k.thinking as { budget_tokens: number }).budget_tokens).toBeLessThan(4096);

    // tiny ceiling <= 1024 skips injection cleanly
    const bodyTiny: Record<string, unknown> = { max_tokens: 512 };
    const injectedTiny = applyThinkingControls(
      bodyTiny,
      { level: 'low' },
      'claude-budget',
      'anthropic-compatible',
      { limits: { contextWindow: 200_000, maxOutputTokens: 64_000 }, maxTokensCeiling: 512 },
    );
    expect(injectedTiny).toBe(false);
    expect(bodyTiny.thinking).toBeUndefined();
    expect(bodyTiny.max_tokens).toBe(512);
  });

  it('#11: mergeHeadersCaseInsensitive prevents duplicate auth headers across listModels, image, embeddings, and rerank', async () => {
    expect(
      mergeHeadersCaseInsensitive(
        { authorization: 'Bearer old', 'x-api-key': 'old-ant' },
        { Authorization: 'Bearer override', 'X-API-Key': 'override-ant' },
      ),
    ).toEqual({ Authorization: 'Bearer override', 'X-API-Key': 'override-ant' });

    const seenHeaders: Array<Record<string, string>> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      seenHeaders.push({ ...(init?.headers as Record<string, string>) });
      const url = String(input);
      if (url.endsWith('/anthropic/v1/models')) {
        return new Response(JSON.stringify({ error: 'not found' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'gpt-4o' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/images/generations')) {
        return new Response(JSON.stringify({ data: [{ b64_json: 'AA==' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/embeddings')) {
        return new Response(JSON.stringify({ data: [{ embedding: [0.1] }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ results: [{ index: 0, relevance_score: 0.9 }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    // listModels primary + DeepSeek fallback with mixed-case override headers
    await listModels({
      protocol: 'anthropic-compatible',
      baseUrl: 'https://api.deepseek.com/anthropic',
      apiKey: 'sk-default',
      headers: { 'X-API-Key': 'sk-custom-ant', Authorization: 'Bearer custom-auth' },
    });
    expect(seenHeaders[0]).toMatchObject({
      'X-API-Key': 'sk-custom-ant',
      Authorization: 'Bearer custom-auth',
    });
    expect('x-api-key' in seenHeaders[0]!).toBe(false);
    expect(seenHeaders[1]).toMatchObject({ Authorization: 'Bearer custom-auth' });
    expect('authorization' in seenHeaders[1]!).toBe(false);

    const baseModel: ResolvedModel = {
      keyId: 'k1',
      modelId: 'm1',
      protocol: 'openai-compatible',
      baseUrl: 'https://relay.example.com',
      apiKey: 'sk-default',
      capability: 'image',
      customHeaders: { Authorization: 'Bearer override-token' },
    };

    await generateImage(baseModel, { model: 'm1', prompt: 'cat' });
    await generateEmbeddings({ ...baseModel, capability: 'embedding' }, { input: ['hi'] });
    await rerank({ ...baseModel, capability: 'rerank' }, { query: 'q', documents: ['d1'] });

    for (const h of seenHeaders.slice(2)) {
      const authKeys = Object.keys(h).filter((k) => k.toLowerCase() === 'authorization');
      expect(authKeys).toEqual(['Authorization']);
      expect(h.Authorization).toBe('Bearer override-token');
    }
  });

  it('#7: truncateForLedger scrubs Bearer tokens, common API key prefixes, csv1 ciphertexts, and query keys', () => {
    const raw =
      'HTTP 401: invalid Authorization Bearer eyJhbGciOiJIUzI1NiJ9.secretpayload and sk-proj-1234567890abcdef and AIzaSyA1234567890abcdef and https://x.test?key=my-secret-param';
    const scrubbed = truncateForLedger(raw);
    expect(scrubbed).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(scrubbed).not.toContain('sk-proj-1234567890abcdef');
    expect(scrubbed).not.toContain('AIzaSyA1234567890abcdef');
    expect(scrubbed).not.toContain('my-secret-param');
    expect(scrubbed).toContain('Bearer [redacted]');
    expect(scrubbed).toContain('[redacted]');
  });
});
