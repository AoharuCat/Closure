import { describe, expect, it } from 'vitest';
import { streamSimple as openaiStreamSimple } from '@earendil-works/pi-ai/api/openai-completions';
import { streamSimple as anthropicStreamSimple } from '@earendil-works/pi-ai/api/anthropic-messages';
import type { Model, SimpleStreamOptions, TranscriptContext } from '@earendil-works/pi-ai';

// ── MR-3 D1 P-05（D-PORT-05）：pi-ai 真 JSON 非流式 wire 证据 ──
//
// 局部 capture fetch 拦在 SDK 传输层（openai: client.chat.completions.create 的
// options.fetch；anthropic: PiAnthropic 的 fetch）——无端口绑定、无网络、无真实
// 凭据。断言的是实际发出的 request body（"stream": false）与完整 JSON 响应被
// 归一回 normalized 事件流；不是说明性声明或 type-only 检查。E-D03/E-D16 的
// D1 wire 子集（完整 provider 行为矩阵留 D3）。

interface CapturedRequest {
  url: string;
  body: Record<string, unknown>;
}

async function collect(stream: AsyncIterable<object>): Promise<object[]> {
  const events: object[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

function userContext(text: string): TranscriptContext {
  return {
    messages: [{ role: 'user', content: text, timestamp: 1 }],
  } as unknown as TranscriptContext;
}

describe('openai-completions true JSON response mode', () => {
  it('sends stream:false on the wire and consumes the complete JSON completion', async () => {
    const captured: CapturedRequest[] = [];
    const fetchLike = (async (input: RequestInfo | URL, init?: RequestInit) => {
      captured.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      const completion = {
        id: 'chatcmpl-d1',
        object: 'chat.completion',
        model: 'gpt-d1-test',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'nonstream openai answer' },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
      };
      return new Response(JSON.stringify(completion), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const model = {
      id: 'gpt-d1-test',
      provider: 'd1-openai',
      api: 'openai-completions',
      baseUrl: 'http://127.0.0.1:1/v1',
      reasoning: false,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128000,
      maxTokens: 16384,
    } as unknown as Model<'openai-completions'>;

    const options: SimpleStreamOptions & { apiKey?: string; fetch?: typeof fetch } = {
      apiKey: 'd1-test-key',
      fetch: fetchLike,
      responseMode: 'json',
    };
    const events = await collect(openaiStreamSimple(model, userContext('hello'), options));

    // 恰一次物理请求（无隐式重试）。
    expect(captured.length).toBe(1);
    expect(captured[0]?.url).toContain('/chat/completions');
    // wire 事实：body 里 stream === false（真非流，不是 SSE 解析冒充）。
    expect(captured[0]?.body.stream).toBe(false);
    expect(captured[0]?.body.model).toBe('gpt-d1-test');

    const done = events.find((e) => (e as { type?: string }).type === 'done') as
      | {
          type: 'done';
          message?: {
            content?: Array<{ type: string; text?: string }>;
            usage?: { input?: number; output?: number; totalTokens?: number };
          };
        }
      | undefined;
    expect(done).toBeDefined();
    const text = done?.message?.content?.map((b) => b.text ?? '').join('');
    expect(text).toBe('nonstream openai answer');
    expect(done?.message?.usage?.input).toBe(11);
    expect(done?.message?.usage?.output).toBe(7);
    expect(done?.message?.usage?.totalTokens).toBe(18);
  });

  it('default (no responseMode) still streams on the wire (stock default equivalence)', async () => {
    const captured: CapturedRequest[] = [];
    const fetchLike = (async (input: RequestInfo | URL, init?: RequestInit) => {
      captured.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      // SSE 流：首 chunk 带 role/内容，尾 chunk finish_reason。
      const sse = [
        'data: ' +
          JSON.stringify({
            id: 'chatcmpl-d1-s',
            object: 'chat.completion.chunk',
            model: 'gpt-d1-test',
            choices: [
              { index: 0, delta: { role: 'assistant', content: 'streamed' }, finish_reason: null },
            ],
          }) +
          '\n\n',
        'data: ' +
          JSON.stringify({
            id: 'chatcmpl-d1-s',
            object: 'chat.completion.chunk',
            model: 'gpt-d1-test',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          }) +
          '\n\n',
        'data: [DONE]\n\n',
      ].join('');
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }) as unknown as typeof fetch;
    const model = {
      id: 'gpt-d1-test',
      provider: 'd1-openai',
      api: 'openai-completions',
      baseUrl: 'http://127.0.0.1:1/v1',
      reasoning: false,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128000,
      maxTokens: 16384,
    } as unknown as Model<'openai-completions'>;
    const events = await collect(
      openaiStreamSimple(model, userContext('hi'), { apiKey: 'd1-test-key', fetch: fetchLike }),
    );

    expect(captured[0]?.body.stream).toBe(true); // 未配置 responseMode：默认仍是流式
    const done = events.find((e) => (e as { type?: string }).type === 'done') as
      | { message?: { content?: Array<{ type: string; text?: string }> } }
      | undefined;
    expect(done?.message?.content?.map((b) => b.text ?? '').join('')).toBe('streamed');
  });
});

describe('anthropic-messages true JSON response mode', () => {
  it('sends stream:false on the wire and re-emits the complete message as normalized events', async () => {
    const captured: CapturedRequest[] = [];
    const fetchLike = (async (input: RequestInfo | URL, init?: RequestInit) => {
      captured.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      const message = {
        id: 'msg_d1',
        type: 'message',
        role: 'assistant',
        model: 'claude-d1-test',
        content: [{ type: 'text', text: 'nonstream anthropic answer' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 9, output_tokens: 4 },
      };
      return new Response(JSON.stringify(message), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const model = {
      id: 'claude-d1-test',
      provider: 'd1-anthropic',
      api: 'anthropic-messages',
      baseUrl: 'http://127.0.0.1:1',
      reasoning: false,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128000,
      maxTokens: 16384,
    } as unknown as Model<'anthropic-messages'>;

    const events = await collect(
      anthropicStreamSimple(model, userContext('hello'), {
        apiKey: 'd1-test-key',
        fetch: fetchLike,
        responseMode: 'json',
      } as SimpleStreamOptions & { apiKey?: string; fetch?: typeof fetch }),
    );

    expect(captured.length).toBe(1);
    expect(captured[0]?.url).toContain('/messages');
    expect(captured[0]?.body.stream).toBe(false);
    expect(captured[0]?.body.model).toBe('claude-d1-test');

    const done = events.find((e) => (e as { type?: string }).type === 'done') as
      | {
          message?: {
            content?: Array<{ type: string; text?: string }>;
            usage?: { input?: number; output?: number };
          };
        }
      | undefined;
    expect(done).toBeDefined();
    expect(done?.message?.content?.map((b) => b.text ?? '').join('')).toBe(
      'nonstream anthropic answer',
    );
    // Anthropic input_tokens 直读（usage 口径不在此改写）。
    expect(done?.message?.usage?.input).toBe(9);
    expect(done?.message?.usage?.output).toBe(4);
  });
});
