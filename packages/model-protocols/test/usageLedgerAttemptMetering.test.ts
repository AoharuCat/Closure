import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  GenerationMessage,
  GenerationUsage,
  ResolvedModel,
  TextGenerationRequest,
} from '@closure/shared-contracts';
import { ProtocolHttpError, ProtocolNotImplementedError } from '../src/errors';
import {
  generateEmbeddings,
  generateImage,
  generateAntigravityCliText,
  generateAntigravityCliTextStream,
  rerank,
  setAntigravityCliGenerateForTest,
  setGenerationUsageSink,
} from '../src';
import type { GenerationCallRecord } from '../src';

// ── C3.1 W2：三入口计量 wrapper（embed/rerank/image）+ CLI 入口 attempt 收集器记账 ──

const ORIGINAL_FETCH = globalThis.fetch;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function embedModel(): ResolvedModel {
  return {
    keyId: 'k1',
    modelId: 'text-embedding-test',
    protocol: 'openai-compatible',
    baseUrl: 'https://gw.example.com',
    apiKey: 'sk-test',
    capability: 'text',
  };
}

function rerankModel(): ResolvedModel {
  return {
    keyId: 'k1',
    modelId: 'bge-reranker-test',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.jina.ai',
    apiKey: 'sk-test',
    capability: 'rerank',
  };
}

function imageModel(): ResolvedModel {
  return {
    keyId: 'k1',
    modelId: 'image-test',
    protocol: 'openai-compatible',
    baseUrl: 'https://gw.example.com',
    apiKey: 'sk-test',
    capability: 'text',
  };
}

function cliModel(): ResolvedModel {
  return {
    keyId: 'agy-key',
    modelId: 'gemini-3.8-pro-high',
    protocol: 'antigravity-cli',
    baseUrl: '',
    apiKey: '',
    capability: 'text',
    cliExecutable: 'C:\\agy\\bin\\agy.exe',
  };
}

function textRequest(overrides: Partial<TextGenerationRequest> = {}): TextGenerationRequest {
  return {
    model: 'gemini-3.8-pro-high',
    messages: [{ role: 'user', content: 'x' } as GenerationMessage],
    ...overrides,
  };
}

describe('C3.1 W2：embed 入口计量 wrapper', () => {
  const records: GenerationCallRecord[] = [];

  beforeEach(() => {
    records.length = 0;
    setGenerationUsageSink((r) => records.push(r));
  });
  afterEach(() => {
    setGenerationUsageSink(undefined);
    globalThis.fetch = ORIGINAL_FETCH;
  });

  it('成功 + usage 有：prompt/total 记、output ABSENT、taskType 走 ctx、stream=false', async () => {
    globalThis.fetch = vi.fn(async () =>
      jsonResponse({
        data: [{ embedding: [0.1, 0.2] }],
        model: 'text-embedding-test',
        usage: { prompt_tokens: 100, total_tokens: 100 },
      }),
    );
    const res = await generateEmbeddings(
      embedModel(),
      { input: ['a', 'b'] },
      { taskType: 'kb-query-embed', callId: 'call-embed-1' },
    );
    expect(res.embeddings).toEqual([[0.1, 0.2]]); // 调用结果零变化
    expect(records).toHaveLength(1);
    const rec = records[0]!;
    expect(rec.success).toBe(true);
    expect(rec.stream).toBe(false);
    expect(rec.protocol).toBe('openai-compatible');
    expect(rec.keyId).toBe('k1');
    expect(rec.modelId).toBe('text-embedding-test');
    expect(rec.taskType).toBe('kb-query-embed'); // ctx 通道（非 request.taskType）
    expect(rec.callId).toBe('call-embed-1'); // ctx.callId 透传
    expect(rec.inputTokens).toBe(100);
    expect(rec.totalTokens).toBe(100);
    expect(rec.outputTokens).toBeUndefined(); // 端点不报——ABSENT ≠0
    expect(rec.thinkingTokens).toBeUndefined();
    expect(rec.firstDeltaMs).toBeUndefined();
    expect(rec.imageCount).toBeUndefined();
    expect(typeof rec.latencyMs).toBe('number');
  });

  it('成功 + usage 无（端点不报）：token 全 ABSENT', async () => {
    globalThis.fetch = vi.fn(async () =>
      jsonResponse({ data: [{ embedding: [1] }], model: 'text-embedding-test' }),
    );
    await generateEmbeddings(embedModel(), { input: ['a'] });
    expect(records).toHaveLength(1);
    const rec = records[0]!;
    expect(rec.success).toBe(true);
    expect(rec.inputTokens).toBeUndefined();
    expect(rec.totalTokens).toBeUndefined();
  });

  it('批量输入（AC2/CR-9 钉死）：多 input batch 请求 → 恰单行、token = 端点合并 usage 直传', async () => {
    const captured: Array<{ url: string; body: string | undefined }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      captured.push({
        url: String(input),
        body: typeof init?.body === 'string' ? init.body : undefined,
      });
      return jsonResponse({
        data: [
          { embedding: [0.1] },
          { embedding: [0.2] },
          { embedding: [0.3] },
          { embedding: [0.4] },
        ],
        model: 'text-embedding-test',
        // 端点对整批返回合并 usage（8.3 批量重嵌形态：token 总量与批量输入规模一致）。
        usage: { prompt_tokens: 3456, total_tokens: 3456 },
      });
    });
    const res = await generateEmbeddings(
      embedModel(),
      { input: ['章一全文……', '章二全文……', '章三全文……', '章四全文……'] },
      { taskType: 'kb-index-embed', callId: 'call-batch-1' },
    );
    expect(res.embeddings).toHaveLength(4); // 调用结果零变化
    expect(captured).toHaveLength(1); // 批量 = 恰一次 HTTP 出站
    const sentBody = JSON.parse(captured[0]!.body!) as { input: string[] };
    expect(sentBody.input).toHaveLength(4); // 全 batch 输入单发出站（不拆行）
    // 「token 与批量输入规模一致」的构造语义：批量调用恰一行、端点合并 usage 原样直传
    //（CR-18：不合成、不按 chunk 拆分——拆分/合成是索引层的事，ledger 只记调用）。
    expect(records).toHaveLength(1);
    expect(records[0]!.inputTokens).toBe(3456);
    expect(records[0]!.totalTokens).toBe(3456);
    expect(records[0]!.outputTokens).toBeUndefined(); // 端点不报 → ABSENT
  });

  it('失败（401）：分类落 auth + 原样重抛 + token ABSENT', async () => {
    globalThis.fetch = vi.fn(async () => jsonResponse({ error: { message: 'bad key' } }, 401));
    const err = await generateEmbeddings(
      embedModel(),
      { input: ['a'] },
      { taskType: 'kb-index-embed' },
    ).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ProtocolHttpError);
    expect(records).toHaveLength(1);
    const rec = records[0]!;
    expect(rec.success).toBe(false);
    expect(rec.errorKind).toBe('auth');
    expect(rec.taskType).toBe('kb-index-embed');
    expect(rec.inputTokens).toBeUndefined();
    expect(rec.totalTokens).toBeUndefined();
  });
});

describe('C3.1 W2：image 入口计量 wrapper（D1：记行 + 张数列）', () => {
  const records: GenerationCallRecord[] = [];

  beforeEach(() => {
    records.length = 0;
    setGenerationUsageSink((r) => records.push(r));
  });
  afterEach(() => {
    setGenerationUsageSink(undefined);
    globalThis.fetch = ORIGINAL_FETCH;
  });

  it('成功 n 缺省：image_count=1、token 全 ABSENT、taskType 走 ctx', async () => {
    globalThis.fetch = vi.fn(async () => jsonResponse({ data: [{ url: 'https://x/img.png' }] }));
    const res = await generateImage(
      imageModel(),
      { model: 'image-test', prompt: 'a cat' },
      { taskType: 'image-gen' },
    );
    expect(res.images).toHaveLength(1); // 调用结果零变化
    expect(records).toHaveLength(1);
    const rec = records[0]!;
    expect(rec.success).toBe(true);
    expect(rec.imageCount).toBe(1);
    expect(rec.taskType).toBe('image-gen');
    expect(rec.inputTokens).toBeUndefined();
    expect(rec.outputTokens).toBeUndefined();
    expect(rec.totalTokens).toBeUndefined();
    expect(rec.stream).toBe(false);
  });

  it('成功 n=3：image_count=3', async () => {
    globalThis.fetch = vi.fn(async () =>
      jsonResponse({
        data: [{ url: 'https://x/1.png' }, { url: 'https://x/2.png' }, { url: 'https://x/3.png' }],
      }),
    );
    await generateImage(
      imageModel(),
      { model: 'image-test', prompt: 'a cat', n: 3 },
      { taskType: 'image-gen' },
    );
    expect(records[0]!.imageCount).toBe(3);
  });

  it('失败（400）：error_kind 可读 + 原样重抛', async () => {
    globalThis.fetch = vi.fn(async () => jsonResponse({ error: { message: 'bad request' } }, 400));
    const err = await generateImage(imageModel(), { model: 'image-test', prompt: 'a cat' }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ProtocolHttpError);
    expect(records).toHaveLength(1);
    expect(records[0]!.success).toBe(false);
    expect(records[0]!.errorKind).toBe('other'); // 4xx 非 401/402/408/429 → other
    expect(typeof records[0]!.errorMessage).toBe('string');
    // 失败行张数不缺席（design §1 无成败限定——n 是请求侧已知事实，CR-18 v2「已知则记」）。
    expect(records[0]!.imageCount).toBe(1);
  });
});

describe('C3.1 W2：rerank 入口计量 wrapper', () => {
  const records: GenerationCallRecord[] = [];

  beforeEach(() => {
    records.length = 0;
    setGenerationUsageSink((r) => records.push(r));
  });
  afterEach(() => {
    setGenerationUsageSink(undefined);
    globalThis.fetch = ORIGINAL_FETCH;
  });

  it('成功 + usage 有：prompt/total 记、output ABSENT、taskType 走 ctx 透传', async () => {
    globalThis.fetch = vi.fn(async () =>
      jsonResponse({
        results: [{ index: 0, relevance_score: 0.9 }],
        usage: { prompt_tokens: 15, total_tokens: 15 },
      }),
    );
    const res = await rerank(
      rerankModel(),
      { query: 'q', documents: ['doc0'] },
      { taskType: 'kb-rerank', callId: 'call-rerank-1' },
    );
    expect(res.scores).toEqual([0.9]); // 调用结果零变化
    expect(records).toHaveLength(1);
    const rec = records[0]!;
    expect(rec.success).toBe(true);
    expect(rec.taskType).toBe('kb-rerank');
    expect(rec.callId).toBe('call-rerank-1');
    expect(rec.inputTokens).toBe(15);
    expect(rec.totalTokens).toBe(15);
    expect(rec.outputTokens).toBeUndefined();
  });

  it('失败（401）：分类落 auth + 原样重抛', async () => {
    globalThis.fetch = vi.fn(async () => jsonResponse({ error: { message: 'bad key' } }, 401));
    const err = await rerank(
      rerankModel(),
      { query: 'q', documents: ['doc0'] },
      { taskType: 'craft-rerank' },
    ).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ProtocolHttpError);
    expect(records).toHaveLength(1);
    expect(records[0]!.success).toBe(false);
    expect(records[0]!.errorKind).toBe('auth');
    expect(records[0]!.taskType).toBe('craft-rerank');
  });
});

describe('C3.1 W2：sink 抛错零影响 + callId 自生成 + sessionId 归一', () => {
  beforeEach(() => {
    setGenerationUsageSink(() => {
      throw new Error('sink boom');
    });
  });
  afterEach(() => {
    setGenerationUsageSink(undefined);
    globalThis.fetch = ORIGINAL_FETCH;
  });

  it('sink 抛错：embed/image/rerank 三入口调用结果零变化（best-effort 回归锚）', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/embeddings'))
        return jsonResponse({ data: [{ embedding: [1] }], model: 'e' });
      if (url.endsWith('/rerank'))
        return jsonResponse({ results: [{ index: 0, relevance_score: 1 }] });
      return jsonResponse({ data: [{ url: 'https://x/i.png' }] });
    });
    const embed = await generateEmbeddings(embedModel(), { input: ['a'] });
    expect(embed.embeddings).toEqual([[1]]);
    const image = await generateImage(imageModel(), { model: 'image-test', prompt: 'a cat' });
    expect(image.images).toHaveLength(1);
    const rk = await rerank(rerankModel(), { query: 'q', documents: ['d'] });
    expect(rk.scores).toEqual([1]);
  });

  it('无 ctx.callId：wrapper 自生成且两次调用不同（行自成一组）', async () => {
    setGenerationUsageSink(undefined);
    const records: GenerationCallRecord[] = [];
    setGenerationUsageSink((r) => records.push(r));
    globalThis.fetch = vi.fn(async () => jsonResponse({ data: [{ embedding: [1] }], model: 'e' }));
    await generateEmbeddings(embedModel(), { input: ['a'] });
    await generateEmbeddings(embedModel(), { input: ['a'] });
    expect(records).toHaveLength(2);
    expect(records[0]!.callId).toBeTruthy();
    expect(records[1]!.callId).toBeTruthy();
    expect(records[0]!.callId).not.toBe(records[1]!.callId);
  });
});

describe('C3.1 W2：CLI 入口计量收集器（generateAntigravityCliText / Stream + attempt 级记账）', () => {
  const records: GenerationCallRecord[] = [];

  beforeEach(() => {
    records.length = 0;
    setGenerationUsageSink((r) => records.push(r));
  });
  afterEach(() => {
    setGenerationUsageSink(undefined);
    setAntigravityCliGenerateForTest(undefined);
    globalThis.fetch = ORIGINAL_FETCH;
  });

  it('未注入测试覆写时抛 ProtocolNotImplementedError（无模块级空转会话池）', async () => {
    await expect(generateAntigravityCliText(cliModel(), textRequest())).rejects.toBeInstanceOf(
      ProtocolNotImplementedError,
    );
  });

  it('非流式入口：收集 onMeteringAttempt 失败行 + 最终成功行，共享同一 callId', async () => {
    setAntigravityCliGenerateForTest(async (model, _req, ctx) => {
      ctx?.onMeteringAttempt?.({
        success: false,
        errorKind: 'cli-empty-success',
        errorMessage:
          'antigravity-cli turn ended with status SUCCESS but produced no response text',
        usage: { promptTokens: 42, completionTokens: 7 },
        latencyMs: 12,
      });
      return {
        model: model.modelId,
        text: '重试后的正文',
        finishReason: 'stop',
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      };
    });
    const req = textRequest({ sessionKey: 's1', taskType: 'writer-draft' });
    const r = await generateAntigravityCliText(cliModel(), req, { callId: 'call-c31-retry' });
    expect(r.text).toBe('重试后的正文');
    expect(records).toHaveLength(2);
    const attempt1 = records[0]!;
    expect(attempt1).toMatchObject({
      callId: 'call-c31-retry',
      sessionKey: 's1',
      taskType: 'writer-draft',
      stream: false,
      success: false,
      errorKind: 'cli-empty-success',
      inputTokens: 42,
      outputTokens: 7,
    });
    expect(attempt1.totalTokens).toBeUndefined();
    const finalRow = records[1]!;
    expect(finalRow).toMatchObject({
      callId: 'call-c31-retry',
      stream: false,
      success: true,
      inputTokens: 1,
      outputTokens: 1,
      totalTokens: 2,
    });
  });

  it('终局仍败：attempt 收集行与最终失败行（读 cliAttemptUsage 旁挂）共享同一 callId', async () => {
    setAntigravityCliGenerateForTest(async (_model, _req, ctx) => {
      ctx?.onMeteringAttempt?.({
        success: false,
        errorKind: 'cli-empty-success',
        errorMessage: 'empty 1',
        usage: { promptTokens: 42, completionTokens: 7 },
        latencyMs: 8,
      });
      const err = new ProtocolHttpError('empty 2', 502) as ProtocolHttpError & {
        cliAttemptUsage?: GenerationUsage;
      };
      err.cliAttemptUsage = { promptTokens: 13, completionTokens: 2 };
      throw err;
    });
    await expect(
      generateAntigravityCliText(cliModel(), textRequest({ sessionKey: 's1' }), {
        callId: 'call-c31-retry-fail',
      }),
    ).rejects.toMatchObject({ name: 'ProtocolHttpError', status: 502 });
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({
      callId: 'call-c31-retry-fail',
      success: false,
      errorKind: 'cli-empty-success',
      inputTokens: 42,
      outputTokens: 7,
    });
    expect(records[1]).toMatchObject({
      callId: 'call-c31-retry-fail',
      success: false,
      errorKind: 'server',
      inputTokens: 13,
      outputTokens: 2,
    });
  });

  it('流式入口（CR-1）：attempt 行与最终行均保持 stream=true 并透传增量', async () => {
    setAntigravityCliGenerateForTest(async (model, _req, ctx, onDelta) => {
      ctx?.onMeteringAttempt?.({
        success: false,
        errorKind: 'cli-empty-success',
        errorMessage: 'empty 1',
        usage: { promptTokens: 42, completionTokens: 7 },
        latencyMs: 5,
      });
      onDelta?.({ type: 'text', delta: '重试后的正文' });
      return {
        model: model.modelId,
        text: '重试后的正文',
        finishReason: 'stop',
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      };
    });
    const deltas: string[] = [];
    const r = await generateAntigravityCliTextStream(
      cliModel(),
      textRequest({ sessionKey: 's1' }),
      { callId: 'call-c31-stream' },
      (d) => {
        if (d.type === 'text') deltas.push(d.delta);
      },
    );
    expect(r.text).toBe('重试后的正文');
    expect(deltas).toEqual(['重试后的正文']);
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ callId: 'call-c31-stream', stream: true, success: false });
    expect(records[1]).toMatchObject({ callId: 'call-c31-stream', stream: true, success: true });
  });
});
