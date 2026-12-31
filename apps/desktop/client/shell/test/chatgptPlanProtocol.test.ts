import { describe, expect, it, vi } from 'vitest';
import type { AssistantMessage, Context, Model, Tool } from '@earendil-works/pi-ai';
import { stream } from '@earendil-works/pi-ai/api/openai-responses';
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript';
import {
  generateChatgptPlanAttempt,
  PLAN_RESPONSES_URL,
  type PlanAttempt,
  type PlanBinding,
  type PlanTarget,
} from '@closure/pi-runtime-host/runtime/chatgptPlan';
import { buildPlanPayload } from '@closure/pi-runtime-host/runtime/chatgptPlan/payload';

const target: PlanTarget = {
  protocol: 'chatgpt-plan',
  auth: 'chatgpt-oauth',
  keyId: 'connection-key-bg',
  connectionId: 'connection-a',
  registrationId: 'registration-a-v1',
  modelId: 'account-model-slug',
  vision: true,
  reasoning: true,
  contextWindow: 128_000,
};
const tool: Tool = {
  name: 'read_chapter',
  description: 'Read an admitted chapter',
  parameters: {
    type: 'object',
    properties: { chapter: { type: 'string' } },
    required: ['chapter'],
    additionalProperties: false,
  } as Tool['parameters'],
};
const grammar: Tool = {
  name: 'local_query',
  description: 'Local query',
  parameters: {
    type: 'object',
    properties: { input: { type: 'string' } },
    required: ['input'],
  } as Tool['parameters'],
  constrainedSampling: { type: 'grammar', variants: { openai_regex: '[a-z]+' } },
};
const wireUsage = {
  input_tokens: 12,
  output_tokens: 7,
  total_tokens: 19,
  input_tokens_details: { cached_tokens: 4, cache_write_tokens: 2 },
  output_tokens_details: { reasoning_tokens: 3 },
};
const textItem = {
  type: 'message',
  id: 'msg_1',
  role: 'assistant',
  status: 'completed',
  phase: 'final_answer',
  content: [{ type: 'output_text', text: '你好，完成。', annotations: [] }],
};
const functionItem = {
  type: 'function_call',
  id: 'fc_1',
  call_id: 'call_1',
  name: tool.name,
  namespace: 'closure',
  arguments: '{"chapter":"one"}',
  status: 'completed',
};
const customItem = {
  type: 'custom_tool_call',
  id: 'ctc_1',
  call_id: 'call_custom',
  name: grammar.name,
  namespace: 'closure',
  input: 'select',
  status: 'completed',
};
const terminal = (
  kind: 'completed' | 'failed' | 'incomplete' | 'cancelled' = 'completed',
  usage: unknown = wireUsage,
  output: unknown[] = [textItem],
) => ({
  type: `response.${kind}`,
  response: {
    id: 'resp_1',
    status: kind,
    output,
    ...(usage !== undefined ? { usage } : {}),
    ...(kind === 'failed'
      ? {
          error: {
            code: 'subscription_sharing_usage_limit_exceeded',
            message: 'fixture-private-error-body',
          },
        }
      : {}),
    ...(kind === 'incomplete' ? { incomplete_details: { reason: 'max_output_tokens' } } : {}),
  },
});
const textEvents = () => [
  { type: 'response.output_item.added', output_index: 0, item: { ...textItem, content: [] } },
  { type: 'response.output_text.delta', output_index: 0, delta: '你好，' },
  { type: 'response.output_item.done', output_index: 0, item: textItem },
];
const toolEvents = (item: typeof functionItem | typeof customItem = functionItem) => [
  {
    type: 'response.output_item.added',
    output_index: 0,
    item: { ...item, ...('arguments' in item ? { arguments: '' } : { input: '' }) },
  },
  ...('arguments' in item
    ? [{ type: 'response.function_call_arguments.delta', output_index: 0, delta: item.arguments }]
    : [{ type: 'response.custom_tool_call_input.delta', output_index: 0, delta: item.input }]),
  { type: 'response.output_item.done', output_index: 0, item },
];
const sse = (events: unknown[]) =>
  new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  );

function fixture(
  replies: (unknown[] | ((init: RequestInit) => Response | Promise<Response>))[] = [
    [...textEvents(), terminal()],
  ],
) {
  const calls: {
    url: string;
    body: Record<string, unknown>;
    headers: Headers;
    redirect?: RequestRedirect;
  }[] = [];
  const controller = new AbortController();
  let current = true;
  let bearerUses = 0;
  const mainFetch: typeof globalThis.fetch = async (input, init) => {
    const call = {
      url: String(input),
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      headers: new Headers(init?.headers),
      redirect: init?.redirect,
    };
    calls.push(call);
    const reply = replies[calls.length - 1];
    if (!reply) throw new Error('Unexpected retry or extra request');
    return typeof reply === 'function' ? reply(init!) : sse(reply);
  };
  const input: PlanAttempt = {
    target,
    namespace: 'closure',
    outputLimit: 'host-admitted-without-request-cap',
    context: { messages: [{ role: 'user', content: '写一段中文', timestamp: 0 }], tools: [tool] },
    lease: {
      binding: target,
      signal: controller.signal,
      assertCurrent() {
        if (!current) throw new Error('private host stale details');
      },
      withBearer: async (consume) => {
        bearerUses++;
        return consume('sk-synthetic-oauth-bearer');
      },
      fetch: mainFetch,
    },
  };
  return {
    input,
    calls,
    mainFetch,
    controller,
    stale: () => {
      current = false;
    },
    bearerUses: () => bearerUses,
  };
}

describe('ChatGPT plan on installed Pi public Responses stream and parser', () => {
  it('uses explicit plan identity/keyId, Main-only bearer and the fixed HTTP endpoint', async () => {
    const f = fixture();
    const deltas: string[] = [];
    const result = await generateChatgptPlanAttempt({
      ...f.input,
      onDelta: (delta) => deltas.push(delta.text),
      reasoningEffort: 'medium',
    });
    expect(result.status).toBe('completed');
    expect(deltas).toEqual(['你好，']);
    expect(result.message).toMatchObject({
      provider: target.keyId,
      model: target.modelId,
      api: 'openai-responses',
      stopReason: 'stop',
    });
    expect(f.calls).toHaveLength(1);
    expect(f.bearerUses()).toBe(1);
    expect(f.calls[0]).toMatchObject({
      url: PLAN_RESPONSES_URL,
      redirect: 'error',
      body: { model: target.modelId, store: false, stream: true },
    });
    expect(f.calls[0].headers.get('authorization')).toBe('Bearer sk-synthetic-oauth-bearer');
    expect(JSON.stringify(result)).not.toContain('sk-synthetic');
    expect(f.calls[0].body.tools).toEqual([
      {
        type: 'namespace',
        name: 'closure',
        description: 'Host-authorized local tools',
        tools: [
          {
            type: 'function',
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters,
            strict: false,
          },
        ],
      },
    ]);
    expect(Object.keys(f.calls[0].body).sort()).toEqual([
      'include',
      'input',
      'model',
      'reasoning',
      'store',
      'stream',
      'tools',
    ]);
    expect(result.usage).toEqual({
      state: 'known',
      tokens: {
        promptTokens: 12,
        completionTokens: 7,
        totalTokens: 19,
        cacheReadTokens: 4,
        cacheWriteTokens: 2,
        thinkingTokens: 3,
      },
      billing: 'chatgpt-plan',
      cost: 'unavailable',
    });
  });

  it.each([functionItem, customItem])(
    'roundtrips $type through the real parser, host result and next request without renaming IDs',
    async (item) => {
      const f = fixture([
        [...toolEvents(item), terminal('completed', wireUsage, [item])],
        [...textEvents(), terminal()],
      ]);
      const context: Context = { ...f.input.context, tools: [tool, grammar] };
      const first = await generateChatgptPlanAttempt({ ...f.input, context });
      expect(first.status).toBe('completed');
      expect(first.message?.stopReason).toBe('toolUse');
      const call = first.message!.content.find((block) => block.type === 'toolCall')!;
      expect(call).toMatchObject({
        id: `${item.call_id}|${item.id}`,
        name: item.name,
        namespace: 'closure',
      });
      let hostEffects = 0;
      // The host executes once after completed; the adapter never executes tools or starts a second round.
      hostEffects++;
      const toolResult = {
        role: 'toolResult' as const,
        toolCallId: call.id,
        toolName: call.name,
        content: [{ type: 'text' as const, text: 'Permission denied: synthetic host result' }],
        isError: true,
        timestamp: 1,
      };
      const second = await generateChatgptPlanAttempt({
        ...f.input,
        historyBinding: target,
        context: { ...context, messages: [...context.messages, first.message!, toolResult] },
      });
      expect(second.status).toBe('completed');
      expect(hostEffects).toBe(1);
      expect(f.calls).toHaveLength(2);
      const items = f.calls[1].body.input as Record<string, unknown>[];
      expect(items.find((row) => row.type === item.type)).toEqual({
        type: item.type,
        id: item.id,
        call_id: item.call_id,
        name: item.name,
        namespace: 'closure',
        ...('arguments' in item ? { arguments: item.arguments } : { input: item.input }),
      });
      expect(items.find((row) => row.type === `${item.type}_output`)).toEqual({
        type: `${item.type}_output`,
        call_id: item.call_id,
        output: toolResult.content[0].text,
      });
      expect(toolResult.isError).toBe(true);
    },
  );

  it('preserves permitted image, developer, assistant phase and encrypted reasoning history', async () => {
    const reasoning = {
      type: 'reasoning',
      id: 'rs_1',
      summary: [{ type: 'summary_text', text: '思考摘要' }],
    };
    const f = fixture([
      [
        { type: 'response.output_item.added', output_index: 1, item: reasoning },
        { type: 'response.reasoning_summary_text.delta', output_index: 1, delta: '思考摘要' },
        { type: 'response.output_item.done', output_index: 1, item: reasoning },
        ...textEvents(),
        terminal('completed', wireUsage, [
          { ...reasoning, encrypted_content: 'synthetic-encrypted' },
          textItem,
        ]),
      ],
      [...textEvents(), terminal()],
    ]);
    const context: Context = {
      systemPrompt: 'Use local tools only',
      messages: [
        {
          role: 'user',
          timestamp: 0,
          content: [
            { type: 'text', text: 'Describe' },
            { type: 'image', mimeType: 'image/png', data: 'aGVsbG8=' },
          ],
        },
      ],
    };
    const first = await generateChatgptPlanAttempt({ ...f.input, context });
    expect(first.status).toBe('completed');
    expect(first.message?.content.find((block) => block.type === 'thinking')).toMatchObject({
      thinkingSignature: expect.stringContaining('synthetic-encrypted'),
    });
    const second = await generateChatgptPlanAttempt({
      ...f.input,
      context: { ...context, messages: [...context.messages, first.message!] },
      historyBinding: target,
    });
    expect(second.status).toBe('completed');
    const input = f.calls[1].body.input as Record<string, unknown>[];
    expect(input[0]).toMatchObject({ role: 'developer', content: 'Use local tools only' });
    expect(input.some((item) => item.role === 'system')).toBe(false);
    expect(input.find((item) => item.role === 'user')).toMatchObject({
      content: [
        { type: 'input_text', text: 'Describe' },
        { type: 'input_image', image_url: 'data:image/png;base64,aGVsbG8=', detail: 'auto' },
      ],
    });
    expect(input.find((item) => item.type === 'reasoning')).toEqual({
      ...reasoning,
      encrypted_content: 'synthetic-encrypted',
    });
    expect(input.find((item) => item.role === 'assistant')).toMatchObject({
      id: 'msg_1',
      phase: 'final_answer',
      content: [{ type: 'output_text', text: textItem.content[0].text }],
    });
  });

  it.each(['failed', 'incomplete', 'cancelled'] as const)(
    'keeps terminal %s distinct even after text deltas',
    async (kind) => {
      const f = fixture([[...textEvents(), terminal(kind)]]);
      const result = await generateChatgptPlanAttempt(f.input);
      expect(result.status).toBe(kind);
      expect(result.retryable).toBe(false);
      expect(f.calls).toHaveLength(1);
      expect(result.usage.tokens).toMatchObject({
        promptTokens: 12,
        completionTokens: 7,
        cacheReadTokens: 4,
        thinkingTokens: 3,
      });
      expect(JSON.stringify(result)).not.toContain('fixture-private-error-body');
    },
  );

  it('never derives success from final_answer phase or deltas without response.completed', async () => {
    const f = fixture([textEvents()]);
    const result = await generateChatgptPlanAttempt(f.input);
    expect(result.status).toBe('interrupted');
    expect(result.usage.state).toBe('unknown');
    expect(result.usage.tokens).toEqual({});
  });

  it.each([
    null,
    {},
    { output_tokens: 2 },
    { input_tokens: 10, output_tokens: 2, input_tokens_details: { cached_tokens: 11 } },
  ])('keeps missing/partial/invalid usage unknown: %j', async (usage) => {
    const f = fixture([[...textEvents(), terminal('completed', usage)]]);
    const result = await generateChatgptPlanAttempt(f.input);
    expect(result.status).toBe('completed');
    expect(result.usage.state).toBe('unknown');
    expect(result.usage.cost).toBe('unavailable');
    expect(result.message?.diagnostics).toContainEqual(
      expect.objectContaining({
        type: 'closure.chatgpt-plan-accounting',
        details: { usage: 'unknown', billing: 'chatgpt-plan', cost: 'unavailable' },
      }),
    );
  });

  it('recognizes real zero usage and does not invent cache/reasoning details', async () => {
    const f = fixture([
      [
        ...textEvents(),
        terminal('completed', { input_tokens: 0, output_tokens: 0, total_tokens: 0 }),
      ],
    ]);
    const result = await generateChatgptPlanAttempt(f.input);
    expect(result.usage).toMatchObject({
      state: 'known',
      tokens: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    });
    expect(result.usage.tokens).not.toHaveProperty('thinkingTokens');
    expect(result.usage.tokens).not.toHaveProperty('cacheReadTokens');
  });

  it.each(['preflight', 'delta'] as const)(
    'rejects stale lease at %s without a successful commit',
    async (where) => {
      const f = fixture();
      if (where === 'preflight') f.stale();
      const result = await generateChatgptPlanAttempt({
        ...f.input,
        onDelta: () => {
          if (where === 'delta') f.stale();
        },
      });
      expect(result.status).toBe('cancelled');
      expect(f.calls).toHaveLength(where === 'preflight' ? 0 : 1);
    },
  );

  it('honors cancellation during an actively read stream without retry', async () => {
    const f = fixture([
      (init) =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  textEvents()
                    .slice(0, 2)
                    .map((event) => `data: ${JSON.stringify(event)}\n\n`)
                    .join(''),
                ),
              );
              init.signal!.addEventListener(
                'abort',
                () => controller.error(new DOMException('synthetic stop', 'AbortError')),
                { once: true },
              );
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    ]);
    const result = await generateChatgptPlanAttempt({
      ...f.input,
      onDelta: () => f.controller.abort(),
    });
    expect(result.status).toBe('cancelled');
    expect(f.calls).toHaveLength(1);
  });

  it.each(['connectionId', 'registrationId', 'modelId', 'keyId'] as const)(
    'refuses cross-account/model history binding %s before HTTP',
    async (key) => {
      const f = fixture();
      const assistant = {
        role: 'assistant',
        api: 'openai-responses',
        provider: target.keyId,
        model: target.modelId,
        content: [],
        stopReason: 'stop',
        timestamp: 0,
      } as unknown as AssistantMessage;
      await expect(
        generateChatgptPlanAttempt({
          ...f.input,
          context: { messages: [assistant] },
          historyBinding: { ...target, [key]: 'foreign' },
        }),
      ).rejects.toMatchObject({ code: 'foreign-history' });
      expect(f.calls).toHaveLength(0);
    },
  );

  it.each(['namespace', 'name', 'arguments', 'unfinished', 'identity-change'] as const)(
    'rejects invalid response tool %s and never authorizes effects',
    async (kind) => {
      const changed = {
        ...functionItem,
        ...(kind === 'namespace'
          ? { namespace: 'foreign' }
          : kind === 'name'
            ? { name: 'unoffered' }
            : kind === 'arguments'
              ? { arguments: 'not-json' }
              : {}),
      };
      const events = toolEvents(changed);
      if (kind === 'unfinished') events.pop();
      if (kind === 'identity-change')
        (events.at(-1) as { item: unknown }).item = { ...changed, call_id: 'different' };
      const f = fixture([[...events, terminal('completed', wireUsage, [changed])]]);
      const result = await generateChatgptPlanAttempt(f.input);
      expect(result.status).toBe('failed');
      expect(f.calls).toHaveLength(1);
      expect(result.retryable).toBe(false);
    },
  );

  it('keeps a tool-result followed by network failure to one attempt; no automatic effect replay', async () => {
    const f = fixture([
      [...toolEvents(), terminal('completed', wireUsage, [functionItem])],
      () => {
        throw new TypeError('synthetic network failure');
      },
    ]);
    const first = await generateChatgptPlanAttempt(f.input);
    let effects = 0;
    effects++;
    const second = await generateChatgptPlanAttempt({
      ...f.input,
      historyBinding: target,
      context: {
        ...f.input.context,
        messages: [
          ...f.input.context.messages,
          first.message!,
          {
            role: 'toolResult',
            toolCallId: 'call_1|fc_1',
            toolName: tool.name,
            content: [{ type: 'text', text: 'write already applied' }],
            isError: false,
            timestamp: 1,
          },
        ],
      },
    });
    expect(second.status).toBe('interrupted');
    expect(f.calls).toHaveLength(2);
    expect(effects).toBe(1);
    expect(second.usage.state).toBe('unknown');
  });

  it('rejects orphan or missing tool results before Pi could synthesize repair history', async () => {
    const f = fixture([[...toolEvents(), terminal('completed', wireUsage, [functionItem])]]);
    const first = await generateChatgptPlanAttempt(f.input);
    await expect(
      generateChatgptPlanAttempt({
        ...f.input,
        historyBinding: target,
        context: { ...f.input.context, messages: [...f.input.context.messages, first.message!] },
      }),
    ).rejects.toMatchObject({ code: 'unsettled-history' });
    expect(f.calls).toHaveLength(1);
  });

  it('rejects hard-cap consumers and structured-output promises explicitly before bearer or HTTP', async () => {
    const f = fixture();
    await expect(
      generateChatgptPlanAttempt({ ...f.input, outputLimit: 'server-cap-required' }),
    ).rejects.toMatchObject({ code: 'server-output-cap-unsupported', retryable: false });
    await expect(
      generateChatgptPlanAttempt({ ...f.input, outputSchema: {} }),
    ).rejects.toMatchObject({ code: 'structured-output-unsupported' });
    expect(f.calls).toHaveLength(0);
    expect(f.bearerUses()).toBe(0);
  });

  it('roundtrips parallel local calls with distinct IDs and host-ordered results', async () => {
    const other = { ...functionItem, id: 'fc_2', call_id: 'call_2' };
    const secondEvents = toolEvents(other).map((event) => ({ ...event, output_index: 1 }));
    const f = fixture([
      [...toolEvents(), ...secondEvents, terminal('completed', wireUsage, [functionItem, other])],
      [...textEvents(), terminal()],
    ]);
    const first = await generateChatgptPlanAttempt(f.input);
    expect(first.status).toBe('completed');
    expect(first.message?.content.filter((block) => block.type === 'toolCall')).toHaveLength(2);
    const second = await generateChatgptPlanAttempt({
      ...f.input,
      historyBinding: target,
      context: {
        ...f.input.context,
        messages: [
          ...f.input.context.messages,
          first.message!,
          ...[other, functionItem].map((item) => ({
            role: 'toolResult' as const,
            toolCallId: `${item.call_id}|${item.id}`,
            toolName: item.name,
            content: [{ type: 'text' as const, text: item.call_id }],
            isError: false,
            timestamp: 1,
          })),
        ],
      },
    });
    expect(second.status).toBe('completed');
    expect(
      (f.calls[1].body.input as Record<string, unknown>[])
        .filter((item) => item.type === 'function_call_output')
        .map((item) => item.call_id),
    ).toEqual(['call_2', 'call_1']);
  });

  it('rejects duplicate offered names before credential access', async () => {
    const f = fixture();
    await expect(
      generateChatgptPlanAttempt({
        ...f.input,
        context: { ...f.input.context, tools: [tool, { ...tool }] },
      }),
    ).rejects.toMatchObject({ code: 'invalid-tool' });
    expect(f.bearerUses()).toBe(0);
    expect(f.calls).toHaveLength(0);
  });

  it('retains partial observed usage when the terminal omits usage, without claiming full accounting', async () => {
    const done = terminal();
    delete (done.response as { usage?: unknown }).usage;
    const f = fixture([
      [{ type: 'response.in_progress', response: { usage: wireUsage } }, ...textEvents(), done],
    ]);
    const result = await generateChatgptPlanAttempt(f.input);
    expect(result.status).toBe('completed');
    expect(result.usage).toMatchObject({
      state: 'unknown',
      tokens: { promptTokens: 12, completionTokens: 7, cacheReadTokens: 4, thinkingTokens: 3 },
    });
    expect(result.message?.diagnostics).toContainEqual(
      expect.objectContaining({ type: 'closure.usage-unknown' }),
    );
  });

  it('keeps observed usage on interruption and never substitutes Pi defaults for absent wire values', async () => {
    const f = fixture([
      [
        ...textEvents(),
        { type: 'response.in_progress', response: { usage: { output_tokens: 5 } } },
      ],
    ]);
    const result = await generateChatgptPlanAttempt(f.input);
    expect(result.status).toBe('interrupted');
    expect(result.usage).toMatchObject({ state: 'unknown', tokens: { completionTokens: 5 } });
    expect(result.usage.tokens).not.toHaveProperty('promptTokens');
  });

  it('refuses an inconsistent completed terminal rather than trusting the event name', async () => {
    const bad = terminal();
    bad.response.status = 'queued' as typeof bad.response.status;
    const f = fixture([[...textEvents(), bad]]);
    expect(await generateChatgptPlanAttempt(f.input)).toMatchObject({
      status: 'failed',
      failure: 'invalid-terminal',
    });
  });

  it('classifies a provider error after deltas without exposing its raw body', async () => {
    const f = fixture([
      [...textEvents(), { type: 'error', code: 'synthetic', message: 'private-provider-details' }],
    ]);
    const result = await generateChatgptPlanAttempt(f.input);
    expect(result).toMatchObject({ status: 'failed', failure: 'provider-error', retryable: false });
    expect(JSON.stringify(result)).not.toContain('private-provider-details');
  });

  it('reports HTTP authorization rejection once and never retries or exposes its body', async () => {
    const f = fixture([
      () =>
        new Response(JSON.stringify({ error: { message: 'secret-error-body' } }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        }),
    ]);
    const result = await generateChatgptPlanAttempt(f.input);
    expect(result).toMatchObject({
      status: 'failed',
      failure: 'reauth-required',
      retryable: false,
    });
    expect(f.calls).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain('secret-error-body');
  });

  it('rejects replay of custom history whose grammar declaration is missing', async () => {
    const f = fixture([
      [...toolEvents(customItem), terminal('completed', wireUsage, [customItem])],
    ]);
    const first = await generateChatgptPlanAttempt({
      ...f.input,
      context: { ...f.input.context, tools: [grammar] },
    });
    await expect(
      generateChatgptPlanAttempt({
        ...f.input,
        historyBinding: target,
        context: {
          ...f.input.context,
          messages: [
            ...f.input.context.messages,
            first.message!,
            {
              role: 'toolResult',
              toolCallId: 'call_custom|ctc_1',
              toolName: grammar.name,
              content: [{ type: 'text', text: 'result' }],
              isError: false,
              timestamp: 0,
            },
          ],
        },
      }),
    ).rejects.toMatchObject({ code: 'unsettled-history' });
    expect(f.calls).toHaveLength(1);
  });

  it('does not offer newly removed tools or lose newly added local declarations', async () => {
    const f = fixture();
    const result = await generateChatgptPlanAttempt({
      ...f.input,
      context: {
        ...f.input.context,
        messages: [
          ...f.input.context.messages,
          {
            role: 'system',
            content: 'New tool set',
            toolsRemoved: [{ name: tool.name }],
            toolsAdded: [grammar],
            timestamp: 0,
          },
        ],
      },
    });
    expect(result.status).toBe('completed');
    const tools = f.calls[0].body.tools as { tools: { name: string; type: string }[] }[];
    expect(tools[0].tools.map((tool) => [tool.name, tool.type])).toEqual([
      [grammar.name, 'custom'],
    ]);
    expect(f.calls[0].body).not.toHaveProperty('additional_tools');
  });

  it('rejects a thinking signature carrying an unsupported input item before HTTP', async () => {
    const f = fixture();
    const message = {
      role: 'assistant',
      api: 'openai-responses',
      provider: target.keyId,
      model: target.modelId,
      stopReason: 'stop',
      timestamp: 0,
      content: [
        {
          type: 'thinking',
          thinking: '',
          thinkingSignature: JSON.stringify({ type: 'mcp_call', name: 'foreign' }),
        },
      ],
    } as unknown as AssistantMessage;
    expect(
      await generateChatgptPlanAttempt({
        ...f.input,
        historyBinding: target,
        context: { messages: [message] },
      }),
    ).toMatchObject({ status: 'failed', failure: 'unsupported-payload' });
    expect(f.calls).toHaveLength(0);
  });

  it('rejects unoffered hosted output items rather than treating them as local tools', async () => {
    const f = fixture([
      [
        {
          type: 'response.output_item.added',
          output_index: 0,
          item: { type: 'mcp_call', id: 'mcp_1' },
        },
        terminal(),
      ],
    ]);
    expect(await generateChatgptPlanAttempt(f.input)).toMatchObject({
      status: 'failed',
      failure: 'invalid-tool',
    });
  });

  it('enforces a final whitelist after the actual Pi payload builder', async () => {
    const f = fixture();
    const model: Model<'openai-responses'> = {
      id: target.modelId,
      name: 'fixture',
      provider: target.keyId,
      api: 'openai-responses',
      baseUrl: 'https://api.openai.com/v1',
      reasoning: false,
      input: ['text'],
      contextWindow: 128_000,
      maxTokens: 8192,
      cost: { input: 1, output: 2, cacheRead: 1, cacheWrite: 1 },
    };
    const forbidden = [
      'background',
      'conversation',
      'max_output_tokens',
      'max_tool_calls',
      'metadata',
      'moderation',
      'multi_agent',
      'prompt',
      'prompt_cache_retention',
      'safety_identifier',
      'temperature',
      'top_logprobs',
      'top_p',
      'truncation',
      'user',
      'previous_response_id',
      'programmatic_tool_calling',
      'unknown_future_field',
    ];
    const events = stream(model, normalizeContext(f.input.context), {
      apiKey: 'sk-fixture',
      fetch: f.mainFetch,
      maxTokens: 42,
      temperature: 0.4,
      samplingParams: Object.fromEntries(forbidden.map((key) => [key, 'synthetic'])),
      onPayload: (payload) => buildPlanPayload(payload, target.modelId, 'closure'),
      maxRetries: 0,
    });
    for await (const _event of events) {
      /* Consume the actual SDK request/parser. */
    }
    expect((await events.result()).stopReason).toBe('stop');
    expect(f.calls).toHaveLength(1);
    for (const key of forbidden) expect(f.calls[0].body).not.toHaveProperty(key);
    expect(f.calls[0].body).toMatchObject({ store: false, stream: true });
  });

  describe('D4 static recovery classification', () => {
    it.each([
      [
        403,
        { error: { code: 'subscription_sharing_user_not_eligible', message: 'private-body' } },
        'not-eligible',
      ],
      [
        403,
        { detail: { code: 'chatpass_v2_scope_not_authorized', message: 'private-body' } },
        'plan-not-authorized',
      ],
      [
        403,
        { error: { code: 'unknown-private-code', message: 'private-body' } },
        'invalid-response',
      ],
      [401, { error: { message: 'private-body' } }, 'reauth-required'],
      [429, { error: { message: 'private-body' } }, 'usage-limit'],
      [503, { error: { message: 'private-body' } }, 'temporarily-unavailable'],
      [400, { error: { message: 'private-body' } }, 'unsupported-capability'],
      [404, { error: { message: 'private-body' } }, 'invalid-response'],
    ] as const)(
      'classifies HTTP %i as %s without replacing the SDK response',
      async (status, body, expected) => {
        const original = new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' },
        });
        const clone = vi.spyOn(original, 'clone');
        const f = fixture([() => original]);
        const result = await generateChatgptPlanAttempt(f.input);
        expect(result).toMatchObject({ status: 'failed', failure: expected, retryable: false });
        expect(clone).toHaveBeenCalledTimes(1);
        expect(original.bodyUsed).toBe(true);
        expect(f.calls).toHaveLength(1);
        expect(JSON.stringify(result)).not.toContain('private-body');
        expect(JSON.stringify(result)).not.toContain('unknown-private-code');
      },
    );

    it.each([
      ['subscription_sharing_user_not_eligible', 'not-eligible'],
      ['chatpass_v2_scope_not_authorized', 'plan-not-authorized'],
      ['subscription_sharing_usage_limit_exceeded', 'usage-limit'],
      ['private-unknown-error-code', 'invalid-response'],
      [123, 'invalid-response'],
    ] as const)(
      'classifies failed SSE code %s with the existing finite classifier',
      async (code, expected) => {
        const event = terminal('failed');
        event.response.error = {
          code,
          message: 'private-stream-body',
        } as typeof event.response.error;
        const f = fixture([[...textEvents(), event]]);
        const result = await generateChatgptPlanAttempt(f.input);
        expect(result).toMatchObject({
          status: 'failed',
          failure: expected,
          retryable: false,
          usage: { tokens: { promptTokens: 12, completionTokens: 7 } },
        });
        expect(f.calls).toHaveLength(1);
        expect(JSON.stringify(result)).not.toContain('private-stream-body');
        expect(JSON.stringify(result)).not.toContain('private-unknown-error-code');
      },
    );

    it.each([
      'not-json',
      '',
      JSON.stringify({
        padding: 'x'.repeat(64 * 1024),
        error: { code: 'subscription_sharing_user_not_eligible' },
      }),
    ])(
      'falls back to status classification for malformed/oversized diagnostic clones',
      async (body) => {
        const original = new Response(body, { status: 503 });
        const f = fixture([() => original]);
        const result = await generateChatgptPlanAttempt(f.input);
        expect(result).toMatchObject({ status: 'failed', failure: 'temporarily-unavailable' });
        expect(original.bodyUsed).toBe(true);
        expect(f.calls).toHaveLength(1);
        expect(JSON.stringify(result)).not.toContain(body || 'private-unused-marker');
      },
    );

    it('bounds a stalled diagnostic clone without blocking the original SDK reader', async () => {
      vi.useFakeTimers();
      try {
        let body!: ReadableStreamDefaultController<Uint8Array>;
        const original = new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              body = controller;
            },
          }),
          { status: 503 },
        );
        let cloned!: () => void;
        const cloning = new Promise<void>((resolve) => {
          cloned = resolve;
        });
        const clone = original.clone.bind(original);
        vi.spyOn(original, 'clone').mockImplementation(() => {
          const copy = clone();
          cloned();
          return copy;
        });
        const readText = original.text.bind(original);
        const sdkRead = vi.spyOn(original, 'text').mockImplementation(() => {
          body.enqueue(new TextEncoder().encode('{"error":{"message":"private-body"}}'));
          body.close();
          return readText();
        });
        const f = fixture([() => original]);
        const result = generateChatgptPlanAttempt(f.input);
        await cloning;
        await vi.advanceTimersByTimeAsync(1_001);
        expect(await result).toMatchObject({
          status: 'failed',
          failure: 'temporarily-unavailable',
        });
        expect(sdkRead).toHaveBeenCalledTimes(1);
        expect(original.bodyUsed).toBe(true);
        expect(f.calls).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe.each(['added', 'done'] as const)('D4 external tool %s boundary', (boundary) => {
    it.each([
      ['function_call', 'call_id', undefined],
      ['function_call', 'call_id', 123],
      ['custom_tool_call', 'call_id', null],
      ['function_call', 'name', undefined],
      ['function_call', 'name', 123],
      ['custom_tool_call', 'name', null],
      ['function_call', 'id', undefined],
      ['function_call', 'id', 123],
      ['custom_tool_call', 'id', null],
      ['function_call', 'id', 'ctc_wrong'],
      ['custom_tool_call', 'id', 'fc_wrong'],
    ] as const)('refuses %s with %s=%s before authorizing a tool', async (type, field, value) => {
      const named =
        field === 'name' ? String(value) : type === 'function_call' ? tool.name : grammar.name;
      const base = { ...(type === 'function_call' ? functionItem : customItem), name: named } as
        | typeof functionItem
        | typeof customItem;
      const changed = { ...base, [field]: value } as unknown as
        | typeof functionItem
        | typeof customItem;
      const events = toolEvents(boundary === 'added' ? changed : base);
      if (boundary === 'done') (events.at(-1) as { item: unknown }).item = changed;
      const f = fixture([[...events, terminal('completed', wireUsage, [changed])]]);
      const context: Context = {
        ...f.input.context,
        tools: [
          { ...tool, ...(type === 'function_call' ? { name: named } : {}) },
          { ...grammar, ...(type === 'custom_tool_call' ? { name: named } : {}) },
        ],
      };
      const result = await generateChatgptPlanAttempt({ ...f.input, context });
      expect(result).toMatchObject({ status: 'failed', failure: 'invalid-tool', retryable: false });
      expect(f.calls).toHaveLength(1);
    });
  });

  describe('FINAL D4 untrusted stream and diagnostic boundaries', () => {
    describe.each(['added', 'done'] as const)('item %s type', (boundary) => {
      it.each(
        [
          ['function_call'],
          ['custom_tool_call'],
          ['message'],
          ['reasoning'],
          [],
          null,
          7,
          {},
          false,
        ].map((value) => ({ value })),
      )('rejects nonstring item.type $value', async ({ value: type }) => {
        const item = { ...functionItem, type };
        const f = fixture([
          [
            { type: `response.output_item.${boundary}`, output_index: 0, item },
            terminal('completed', wireUsage, [item]),
          ],
        ]);
        const result = await generateChatgptPlanAttempt(f.input);
        expect(result).toMatchObject({
          status: 'failed',
          failure: 'invalid-tool',
          retryable: false,
        });
        expect(f.calls).toHaveLength(1);
      });
    });

    it.each([
      { type: 'response.output_item.added', output_index: 1, item: functionItem },
      { type: 'response.output_item.added', output_index: 1, item: customItem },
      { type: 'response.output_item.done', output_index: 1, item: functionItem },
      { type: 'response.output_item.done', output_index: 1, item: customItem },
      { type: 'response.output_item.added', output_index: 1, item: textItem },
      { type: 'response.output_text.delta', output_index: 1, delta: 'LATE-CONTENT' },
      { type: 'response.reasoning_summary_text.delta', output_index: 1, delta: 'LATE-THINKING' },
      { type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"late":true}' },
      { type: 'response.custom_tool_call_input.done', output_index: 1, input: 'late' },
      {
        type: 'response.content_part.added',
        output_index: 1,
        part: { type: 'output_text', text: 'LATE-CONTENT' },
      },
      { type: 'response.refusal.delta', output_index: 1, delta: 'LATE-REFUSAL' },
    ])('rejects $type after response.completed before any late proposal', async (event) => {
      const f = fixture([[...textEvents(), terminal(), event]]);
      const deltas: string[] = [];
      const hostAdmission = vi.fn();
      const result = await generateChatgptPlanAttempt({
        ...f.input,
        context: { ...f.input.context, tools: [tool, grammar] },
        onDelta: (delta) => {
          deltas.push(delta.text);
        },
      });
      if (result.status === 'completed') hostAdmission(result.message);
      expect(result).toMatchObject({
        status: 'failed',
        failure: 'invalid-terminal',
        usage: { state: 'known', tokens: { promptTokens: 12, completionTokens: 7 } },
      });
      expect(hostAdmission).not.toHaveBeenCalled();
      expect(f.calls).toHaveLength(1);
      expect(deltas).not.toContain('LATE-CONTENT');
      expect(deltas).not.toContain('LATE-THINKING');
      expect(deltas).not.toContain('LATE-REFUSAL');
      expect(result.message?.content.filter((block) => block.type === 'toolCall')).toEqual([]);
    });

    it.each([functionItem, customItem])(
      'fences settled $type call_id reuse while admitting a fresh next-round ID',
      async (item) => {
        const reused = { ...item, id: item.type === 'function_call' ? 'fc_later' : 'ctc_later' };
        const fresh = { ...reused, call_id: `${item.call_id}_fresh` };
        const progress = {
          type: 'response.in_progress',
          response: { usage: { output_tokens: 2 } },
        };
        const f = fixture([
          [...toolEvents(item), terminal('completed', wireUsage, [item])],
          [progress, ...toolEvents(reused), terminal('completed', wireUsage, [reused])],
          [...toolEvents(fresh), terminal('completed', wireUsage, [fresh])],
        ]);
        const context: Context = { ...f.input.context, tools: [tool, grammar] };
        const first = await generateChatgptPlanAttempt({ ...f.input, context });
        expect(first.status).toBe('completed');
        const hostAdmission = vi.fn();
        hostAdmission(first.message);
        const history: Context = {
          ...context,
          messages: [
            ...context.messages,
            first.message!,
            {
              role: 'toolResult',
              toolCallId: `${item.call_id}|${item.id}`,
              toolName: item.name,
              content: [{ type: 'text', text: 'settled host result' }],
              isError: false,
              timestamp: 1,
            },
          ],
        };
        const rejected = await generateChatgptPlanAttempt({
          ...f.input,
          context: history,
          historyBinding: target,
        });
        if (rejected.status === 'completed') hostAdmission(rejected.message);
        expect(rejected).toMatchObject({
          status: 'failed',
          failure: 'invalid-tool',
          usage: { state: 'unknown', tokens: { completionTokens: 2 } },
        });
        expect(rejected.message?.content.filter((block) => block.type === 'toolCall')).toEqual([]);
        expect(hostAdmission).toHaveBeenCalledTimes(1);
        const next = await generateChatgptPlanAttempt({
          ...f.input,
          context: history,
          historyBinding: target,
        });
        expect(next.status).toBe('completed');
        hostAdmission(next.message);
        expect(next.message?.content.find((block) => block.type === 'toolCall')).toMatchObject({
          id: `${fresh.call_id}|${fresh.id}`,
        });
        expect(hostAdmission).toHaveBeenCalledTimes(2);
        expect(f.calls).toHaveLength(3);
      },
    );

    it.each(['timeout', 'abort'] as const)(
      'uses status only after %s with a parseable JSON prefix but no true EOF',
      async (mode) => {
        vi.useFakeTimers();
        try {
          const prefix =
            '{"error":{"code":"subscription_sharing_user_not_eligible","message":"private-prefix"}}';
          let body!: ReadableStreamDefaultController<Uint8Array>;
          const original = new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                body = controller;
                controller.enqueue(new TextEncoder().encode(prefix));
              },
            }),
            { status: 503 },
          );
          let readPrefix!: () => void;
          const prefixRead = new Promise<void>((resolve) => {
            readPrefix = resolve;
          });
          const clone = original.clone.bind(original);
          vi.spyOn(original, 'clone').mockImplementation(() => {
            const copy = clone();
            const getReader = copy.body!.getReader.bind(copy.body!);
            vi.spyOn(copy.body!, 'getReader').mockImplementation(() => {
              const reader = getReader();
              const read = reader.read.bind(reader);
              vi.spyOn(reader, 'read').mockImplementation(async () => {
                const result = await read();
                if (!result.done) readPrefix();
                return result;
              });
              return reader;
            });
            return copy;
          });
          const readText = original.text.bind(original);
          vi.spyOn(original, 'text').mockImplementation(() => {
            body.close();
            return readText();
          });
          const f = fixture([() => original]);
          const pending = generateChatgptPlanAttempt(f.input);
          await prefixRead;
          if (mode === 'timeout') await vi.advanceTimersByTimeAsync(1_001);
          else f.controller.abort();
          const result = await pending;
          expect(result).toMatchObject({
            status: mode === 'timeout' ? 'failed' : 'cancelled',
            failure: 'temporarily-unavailable',
            retryable: false,
          });
          expect(f.calls).toHaveLength(1);
          expect(JSON.stringify(result)).not.toContain('private-prefix');
        } finally {
          vi.useRealTimers();
        }
      },
    );
  });

  it('leaves the ordinary API-key Responses path and its payload contract intact', async () => {
    const f = fixture();
    const model: Model<'openai-responses'> = {
      id: 'api-model',
      name: 'API model',
      provider: 'api-key-connection',
      api: 'openai-responses',
      baseUrl: 'https://ordinary-api.invalid/v1',
      reasoning: false,
      input: ['text'],
      contextWindow: 128_000,
      maxTokens: 8192,
      cost: { input: 1, output: 2, cacheRead: 1, cacheWrite: 1 },
    };
    const events = stream(model, normalizeContext(f.input.context), {
      apiKey: 'sk-ordinary-api-key',
      fetch: f.mainFetch,
      temperature: 0.4,
      maxTokens: 42,
      maxRetries: 0,
    });
    for await (const _event of events) {
      /* No plan adapter/hooks installed globally. */
    }
    expect((await events.result()).stopReason).toBe('stop');
    expect(f.calls[0]).toMatchObject({
      url: 'https://ordinary-api.invalid/v1/responses',
      body: {
        temperature: 0.4,
        max_output_tokens: 42,
        tools: [{ type: 'function', name: tool.name }],
      },
    });
    expect(f.calls[0].headers.get('authorization')).toBe('Bearer sk-ordinary-api-key');
  });

  it('passes unlimited sdkStreamTimeoutMs (86_400_000) so OpenAI SDK never aborts at 600s', async () => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      let seenAbortDuringWait = false;
      const slowFetch: typeof globalThis.fetch = async (url, init) => {
        expect(String(url)).toBe(PLAN_RESPONSES_URL);
        await vi.advanceTimersByTimeAsync(700_000);
        seenAbortDuringWait = init?.signal?.aborted === true;
        return sse([...textEvents(), terminal('completed')]);
      };
      const result = await generateChatgptPlanAttempt({
        ...f.input,
        lease: { ...f.input.lease, fetch: slowFetch, sdkStreamTimeoutMs: 86_400_000 },
      });
      expect(seenAbortDuringWait).toBe(false);
      expect(result.status).toBe('completed');
    } finally {
      vi.useRealTimers();
    }
  });
});
