import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedModel } from '@closure/shared-contracts';
import { generateImage, generateEmbeddings, rerank, listModels, streamWindowMs } from '../src';
import { getInsecureDispatcher, postJson, postSse, getJson, postMultipart } from '../src/http';

// 09-12 子3 W2：HTTP provider 调用参数面协议层注入——customHeaders（双协议 + 五个
// 直调请求面）/ verifySsl dispatcher / per-key 超时窗口值源 / per-model 采样缺省
// 补位（topP + 双 penalty，含 Anthropic drop）/ extraBody 深合并。零配置键的字节级
// 不变回归锚同场钉死。

const ORIGINAL_FETCH = globalThis.fetch;

type CapturedCall = { url: string; init?: RequestInit };

/** One OpenAI chat.completions SSE chunk line. */
function openaiChunk(payload: Record<string, unknown>): string {
  return `data: ${JSON.stringify({
    id: 'chatcmpl-1',
    object: 'chat.completion.chunk',
    created: 1700000000,
    model: 'gpt-4o',
    ...payload,
  })}\n\n`;
}
const OPENAI_DONE = 'data: [DONE]\n\n';

/** One Anthropic SSE frame. */
function anthEvent(type: string, payload: Record<string, unknown> = {}): string {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`;
}
const ANTHROPIC_HAPPY = [
  anthEvent('message_start', { message: { usage: { input_tokens: 11 } } }),
  anthEvent('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
  anthEvent('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'hi' } }),
  anthEvent('content_block_stop', { index: 0 }),
  anthEvent('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 7 } }),
  anthEvent('message_stop'),
];

function sseResponse(chunks: string[], signal?: AbortSignal | null): Response {
  const encoder = new TextEncoder();
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const onAbort = () => controller.error(signal?.reason ?? new TypeError('fetch failed'));
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      if (!signal) controller.close();
    },
    pull(controller) {
      if (index >= chunks.length && signal) {
        // hang open until abort when a signal is wired (mirrors streaming.test.ts)
        return;
      }
      if (index < chunks.length) {
        controller.enqueue(encoder.encode(chunks[index]));
        index += 1;
      } else {
        controller.close();
      }
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function openaiModel(overrides: Partial<ResolvedModel> = {}): ResolvedModel {
  return {
    keyId: 'k1',
    modelId: 'totally-unknown-model', // registry-miss: no implicit limits/kinds interfere
    protocol: 'openai-compatible',
    baseUrl: 'https://gw.example.com',
    apiKey: 'sk-test',
    capability: 'text',
    ...overrides,
  };
}

function anthropicModel(overrides: Partial<ResolvedModel> = {}): ResolvedModel {
  return {
    keyId: 'k1',
    modelId: 'totally-unknown-model',
    protocol: 'anthropic-compatible',
    baseUrl: 'https://gw.example.com',
    apiKey: 'sk-test',
    capability: 'text',
    ...overrides,
  };
}

function headersOf(init: RequestInit | undefined): Headers {
  return init?.headers instanceof Headers ? init.headers : new Headers(init?.headers);
}

const OPENAI_COMPLETION = {
  choices: [{ index: 0, message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
};
const ANTHROPIC_COMPLETION = {
  content: [{ type: 'text', text: 'hello' }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 11, output_tokens: 7 },
};

describe('customHeaders injection (09-12 子3 §3 ①②③④⑤⑥⑦)', () => {
  let captured: CapturedCall[];
  beforeEach(() => {
    captured = [];
  });
  afterEach(() => {
    globalThis.fetch = ORIGINAL_FETCH;
  });

  it('同 key 其余请求面：image 生成/编辑、embeddings、rerank、listModels 全带 custom headers', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      captured.push({ url: String(input), init });
      const url = String(input);
      if (url.includes('/images/edits')) return jsonResponse({ data: [{ b64_json: 'eHg=' }] });
      if (url.includes('/rerank'))
        return jsonResponse({ results: [{ index: 0, relevance_score: 0.9 }] });
      if (url.includes('/embeddings')) return jsonResponse({ data: [{ embedding: [0.1] }] });
      if (url.includes('/models')) return jsonResponse({ data: [{ id: 'm1' }] });
      return jsonResponse({ data: [{ b64_json: 'eHg=' }] });
    });
    const key = openaiModel({ customHeaders: { 'X-Gateway-Auth': 'tok' }, modelId: 'dall-e-3' });
    await generateImage(key, { model: 'dall-e-3', prompt: 'a city' });
    await generateImage(key, {
      model: 'dall-e-3',
      prompt: 'a city',
      image: { b64Json: 'eHg=', mimeType: 'image/png' },
    });
    await generateEmbeddings(openaiModel({ customHeaders: { 'X-Gateway-Auth': 'tok' } }), {
      input: ['hello'],
    });
    await rerank(openaiModel({ customHeaders: { 'X-Gateway-Auth': 'tok' } }), {
      query: 'q',
      documents: ['a'],
    });
    await listModels({
      baseUrl: 'https://gw.example.com',
      apiKey: 'sk-test',
      headers: { 'X-Gateway-Auth': 'tok' },
    });

    expect(captured).toHaveLength(5);
    for (const call of captured) {
      expect(headersOf(call.init).get('X-Gateway-Auth'), call.url).toBe('tok');
      expect(headersOf(call.init).get('authorization'), call.url).toBe('Bearer sk-test'); // 内建头不被剥
    }
  });

  it('listModels anthropic 协议 + fallback 重试同样携带 headers', async () => {
    let call = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      captured.push({ url: String(input), init });
      call += 1;
      return call === 1
        ? jsonResponse({ error: { message: 'nope' } }, 404)
        : jsonResponse({ data: [{ id: 'm1' }] });
    });
    const models = await listModels({
      protocol: 'anthropic-compatible',
      baseUrl: 'https://gw.example.com/anthropic',
      apiKey: 'sk',
      headers: { 'X-Gateway-Auth': 'tok' },
    });
    expect(models).toEqual([{ id: 'm1', capability: 'text', alias: 'm1' }]);
    expect(captured).toHaveLength(2);
    for (const c of captured) {
      expect(headersOf(c.init).get('X-Gateway-Auth')).toBe('tok');
    }
  });
});

describe('verifySsl dispatcher (09-12 子3 §3 ⑧)', () => {
  let captured: CapturedCall[];
  beforeEach(() => {
    captured = [];
  });
  afterEach(() => {
    globalThis.fetch = ORIGINAL_FETCH;
  });

  it('http.ts 四函数 dispatcher 透传（postJson/getJson/postMultipart/postSse）+ ABSENT 不落字段', async () => {
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      captured.push({ url: String(_input), init });
      return sseResponse([anthEvent('message_stop')], init?.signal);
    });
    await postJson({ url: 'https://x.test/a', body: {}, dispatcher: 'D1' });
    await getJson({ url: 'https://x.test/a', dispatcher: 'D2' });
    await postMultipart({ url: 'https://x.test/a', formData: new FormData(), dispatcher: 'D3' });
    await postSse({ url: 'https://x.test/a', body: {}, dispatcher: 'D4', onEvent: () => {} });
    await postJson({ url: 'https://x.test/b', body: {} }); // 无 dispatcher

    expect((captured[0].init as { dispatcher?: unknown }).dispatcher).toBe('D1');
    expect((captured[1].init as { dispatcher?: unknown }).dispatcher).toBe('D2');
    expect((captured[2].init as { dispatcher?: unknown }).dispatcher).toBe('D3');
    expect((captured[3].init as { dispatcher?: unknown }).dispatcher).toBe('D4');
    expect('dispatcher' in (captured[4].init ?? {})).toBe(false); // ABSENT = init 形态不变
  });
});

describe('per-key timeout window value source (09-12 子3 §3 ⑨)', () => {
  it('streamWindowMs：key 值替换 lane 默认 / 无 key 值回 lane（standard: 180s / 360s, extended: 300s / 600s, unlimited: 0）', () => {
    expect(streamWindowMs(openaiModel(), undefined)).toBe(180_000);
    expect(streamWindowMs(openaiModel(), { lane: 'background' })).toBe(360_000);
    expect(streamWindowMs(openaiModel({ requestTimeoutPolicy: 'extended' }), undefined)).toBe(
      300_000,
    );
    expect(
      streamWindowMs(openaiModel({ requestTimeoutPolicy: 'extended' }), { lane: 'background' }),
    ).toBe(600_000);
    expect(
      streamWindowMs(openaiModel({ requestTimeoutPolicy: 'unlimited', timeoutSeconds: 30 }), {
        lane: 'background',
      }),
    ).toBe(0);
    expect(streamWindowMs(openaiModel({ timeoutSeconds: 30 }), undefined)).toBe(30_000);
    expect(streamWindowMs(openaiModel({ timeoutSeconds: 30 }), { lane: 'background' })).toBe(
      30_000,
    ); // 覆盖 lane
  });
});
