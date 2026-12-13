import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedModel } from '@closure/shared-contracts';
import {
  NON_IDEMPOTENT_MEDIA_MAX_ATTEMPTS,
  ProtocolHttpError,
  generateEmbeddings,
  generateImage,
  setGenerationUsageSink,
  type GenerationCallRecord,
} from '../src';
import { withRetry } from '../src/retry';

const ORIGINAL_FETCH = globalThis.fetch;

function makeModel(overrides: Partial<ResolvedModel> = {}): ResolvedModel {
  return {
    keyId: 'k-img',
    modelId: 'img-model',
    protocol: 'openai-compatible',
    baseUrl: 'https://gw.example.invalid',
    apiKey: 'synthetic-key',
    capability: 'image',
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('Wave A1 · Non-idempotent paid image single-dispatch & cancel-aware withRetry', () => {
  let records: GenerationCallRecord[];

  beforeEach(() => {
    records = [];
    setGenerationUsageSink((record) => records.push(record));
  });

  afterEach(() => {
    globalThis.fetch = ORIGINAL_FETCH;
    setGenerationUsageSink(undefined);
    vi.restoreAllMocks();
  });

  it('enforces NON_IDEMPOTENT_MEDIA_MAX_ATTEMPTS = 1 for image generation and edits even without imageAttemptPolicy', async () => {
    expect(NON_IDEMPOTENT_MEDIA_MAX_ATTEMPTS).toBe(1);

    const genFetch = vi.fn(async () => jsonResponse({ error: { message: 'bad gateway' } }, 502));
    globalThis.fetch = genFetch as typeof fetch;

    await expect(
      generateImage(makeModel(), { model: 'img-model', prompt: 'sunset cover', n: 1 }),
    ).rejects.toBeInstanceOf(ProtocolHttpError);
    expect(genFetch).toHaveBeenCalledTimes(1);

    const editFetch = vi.fn(async () => jsonResponse({ error: { message: 'rate limited' } }, 429));
    globalThis.fetch = editFetch as typeof fetch;

    await expect(
      generateImage(makeModel(), {
        model: 'img-model',
        prompt: 'adjust lighting',
        image: { b64Json: 'aGVsbG8=', mimeType: 'image/png' },
        n: 1,
      }),
    ).rejects.toBeInstanceOf(ProtocolHttpError);
    expect(editFetch).toHaveBeenCalledTimes(1);
    expect(records).toHaveLength(2);
    expect(records.map((r) => r.errorKind)).toEqual(['server', 'quota']);
  });

  it('does not dispatch image generation at all if AbortSignal is already aborted', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ data: [{ b64_json: 'aGVsbG8=' }] }));
    globalThis.fetch = fetchMock as typeof fetch;
    const ac = new AbortController();
    ac.abort(new DOMException('user cancelled', 'AbortError'));

    await expect(
      generateImage(
        makeModel(),
        { model: 'img-model', prompt: 'never sent' },
        { signal: ac.signal },
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('withRetry stops immediately when AbortSignal fires during backoff sleep and never sends a retry request', async () => {
    const ac = new AbortController();
    let calls = 0;
    const promise = withRetry(
      async () => {
        calls += 1;
        throw new ProtocolHttpError('temporary 503', 503);
      },
      { maxAttempts: 3, baseDelayMs: 500, signal: ac.signal },
    );

    // Abort during the 500ms backoff window after attempt 1
    await new Promise((resolve) => setTimeout(resolve, 25));
    ac.abort(new DOMException('stopped by user', 'AbortError'));

    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    expect(calls).toBe(1);
  });

  it('withRetry removes abort listeners after normal backoff completion (no listener leak)', async () => {
    const ac = new AbortController();
    const removeSpy = vi.spyOn(ac.signal, 'removeEventListener');
    let calls = 0;

    const result = await withRetry(
      async () => {
        calls += 1;
        if (calls === 1) throw new ProtocolHttpError('transient 502', 502);
        return 'ok';
      },
      { maxAttempts: 2, baseDelayMs: 5, signal: ac.signal },
    );

    expect(result).toBe('ok');
    expect(calls).toBe(2);
    expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));
  });

  it('embeddings keep working and recording real usage with zero monthly budget blocking', async () => {
    globalThis.fetch = vi.fn(async () =>
      jsonResponse({
        data: [{ embedding: [0.5, 0.25] }],
        usage: { prompt_tokens: 9, total_tokens: 9 },
      }),
    ) as typeof fetch;

    const res = await generateEmbeddings(
      makeModel({ capability: 'embedding' }),
      { input: ['hello'] },
      { taskType: 'kb-query-embed' },
    );
    expect(res.embeddings).toEqual([[0.5, 0.25]]);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      success: true,
      taskType: 'kb-query-embed',
      inputTokens: 9,
      totalTokens: 9,
    });
  });
});
