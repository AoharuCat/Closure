import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyAnthropicStablePrefixesToWireBody,
  countAnthropicWireCacheBreakpoints,
  generateTextPayloadSchema,
  type ResolvedModel,
} from '@closure/shared-contracts';
import {
  generateImage,
  generateEmbeddings,
  ProtocolHttpError,
  setAntigravityCliGenerateForTest,
} from '../src';
import { serializeUnifiedProviderPayloadForProtocol } from '../src/unifiedSseDriver';

const ORIGINAL_FETCH = globalThis.fetch;

type CapturedCall = { url: string; init?: RequestInit };

function buildMock(captured: CapturedCall[], body: unknown, status = 200) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    captured.push({ url: String(input), init });
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  });
}

function model(overrides: Partial<ResolvedModel> = {}): ResolvedModel {
  return {
    keyId: 'k1',
    modelId: 'gpt-4o',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.openai.com',
    apiKey: 'sk-test',
    capability: 'text',
    ...overrides,
  };
}

describe('unified protocol', () => {
  let captured: CapturedCall[];

  beforeEach(() => {
    captured = [];
  });
  afterEach(() => {
    globalThis.fetch = ORIGINAL_FETCH;
  });

  describe('generateImage', () => {
    it('posts to /images/generations for prompt-only requests', async () => {
      globalThis.fetch = buildMock(captured, {
        data: [{ b64_json: 'AAAA' }],
      });

      const result = await generateImage(model({ modelId: 'dall-e-3', capability: 'image' }), {
        model: 'dall-e-3',
        prompt: 'a cat',
      });

      expect(captured[0].url).toBe('https://api.openai.com/v1/images/generations');
      expect(result.images[0].b64Json).toBe('AAAA');
    });

    it('posts to /images/edits when image is provided', async () => {
      globalThis.fetch = buildMock(captured, {
        data: [{ b64_json: 'BBBB' }],
      });

      await generateImage(model({ modelId: 'gpt-image-1', capability: 'image' }), {
        model: 'gpt-image-1',
        prompt: 'edit',
        image: { b64Json: 'YWJj', mimeType: 'image/png' },
      });

      expect(captured[0].url).toBe('https://api.openai.com/v1/images/edits');
    });
  });

  describe('generateEmbeddings', () => {
    it('posts to /embeddings with Bearer auth and maps data[] in input order', async () => {
      globalThis.fetch = buildMock(captured, {
        model: 'text-embedding-3-small',
        data: [{ embedding: [0.1, 0.2, 0.3] }, { embedding: [0.4, 0.5, 0.6] }],
        usage: { prompt_tokens: 7, total_tokens: 7 },
      });

      const result = await generateEmbeddings(model({ modelId: 'text-embedding-3-small' }), {
        input: ['first text', 'second text'],
      });

      expect(captured[0].url).toBe('https://api.openai.com/v1/embeddings');
      const headers = captured[0].init?.headers as Record<string, string>;
      expect(headers.authorization).toBe('Bearer sk-test');
      const body = JSON.parse((captured[0].init?.body as string) ?? '{}');
      expect(body).toEqual({
        model: 'text-embedding-3-small',
        input: ['first text', 'second text'],
      });
      expect(result.model).toBe('text-embedding-3-small');
      expect(result.embeddings).toEqual([
        [0.1, 0.2, 0.3],
        [0.4, 0.5, 0.6],
      ]);
      expect(result.usage).toEqual({ promptTokens: 7, totalTokens: 7 });
    });

    it('throws ProtocolHttpError on non-2xx', async () => {
      globalThis.fetch = buildMock(captured, { error: { message: 'bad key' } }, 401);
      await expect(generateEmbeddings(model(), { input: ['x'] })).rejects.toBeInstanceOf(
        ProtocolHttpError,
      );
    });
  });

  describe('Wave 18C P0-1: Anthropic-only stablePrefixes protocol layering & <= 4 hard cap', () => {
    const samplePrefixes = [
      { id: 'world', content: 'W'.repeat(1200), category: 'world_protocol' as const },
      { id: 'method', content: 'M'.repeat(1100), category: 'methodology' as const },
      { id: 'skill-a', content: 'A'.repeat(1000), category: 'skill' as const },
      { id: 'skill-b', content: 'B'.repeat(900), category: 'skill' as const },
      { id: 'pinned', content: 'P'.repeat(800), category: 'pinned_context' as const },
    ];

    it('passes generateTextPayloadSchema with string system content and emits cache_control ONLY on anthropic-compatible (<= 4 total across system+tools+messages)', () => {
      const wireRequest = {
        ref: { keyId: 'k1', modelId: 'claude-sonnet-4' },
        request: {
          model: 'claude-sonnet-4',
          messages: [
            { role: 'system', content: 'Core system instructions '.repeat(40) },
            { role: 'user', content: 'Continue chapter 4' },
          ],
          cacheControl: true,
          stablePrefixes: samplePrefixes,
        },
      };
      const parsed = generateTextPayloadSchema.parse(wireRequest);
      expect(typeof parsed.request.messages[0]?.content).toBe('string');
      expect(parsed.request.stablePrefixes).toHaveLength(5);

      const anthropicModel = model({
        protocol: 'anthropic-compatible',
        modelId: 'claude-sonnet-4',
      });
      const anthropicBody = serializeUnifiedProviderPayloadForProtocol(
        'anthropic-compatible',
        anthropicModel,
        parsed.request.messages,
        [{ name: 'recall_story', description: 'Recall story', parameters: { type: 'object' } }],
        {
          model: anthropicModel,
          messages: parsed.request.messages,
          cacheControl: true,
          stablePrefixes: parsed.request.stablePrefixes,
        },
      );
      expect(Array.isArray(anthropicBody.system)).toBe(true);
      expect(countAnthropicWireCacheBreakpoints(anthropicBody)).toBe(4);

      // Even when downstream Pi SDK / caller already placed cache_control on tools & tail message, total stays <= 4!
      const withDownstreamBreakpoints: Record<string, unknown> = {
        model: 'claude-sonnet-4',
        system: [
          { type: 'text', text: 'Core system '.repeat(60), cache_control: { type: 'ephemeral' } },
        ],
        tools: [{ name: 'recall_story', input_schema: {}, cache_control: { type: 'ephemeral' } }],
        messages: [
          {
            role: 'user',
            content: [{ type: 'text', text: 'Continue', cache_control: { type: 'ephemeral' } }],
          },
        ],
      };
      const applied = applyAnthropicStablePrefixesToWireBody(withDownstreamBreakpoints, {
        stablePrefixes: samplePrefixes,
        cacheControl: true,
      });
      expect(applied.totalBreakpoints).toBe(4);
      expect(countAnthropicWireCacheBreakpoints(applied.body)).toBe(4);
      // 2 slots occupied by tools + messages -> exactly 2 slots allocated in system
      expect(applied.breakpointIds).toEqual(['__system_prompt__', 'world']);

      // OpenAI-compatible: zero cache_control contamination, system stays pure string
      const openAiModel = model({ protocol: 'openai-compatible', modelId: 'gpt-4o' });
      const openAiBody = serializeUnifiedProviderPayloadForProtocol(
        'openai-compatible',
        openAiModel,
        parsed.request.messages,
        [],
        {
          model: openAiModel,
          messages: parsed.request.messages,
          cacheControl: true,
          stablePrefixes: parsed.request.stablePrefixes,
        },
      );
      const openAiMsgs = openAiBody.messages as Array<{ role: string; content: unknown }>;
      expect(typeof openAiMsgs[0]?.content).toBe('string');
      expect(JSON.stringify(openAiBody)).not.toContain('cache_control');

      // Google Gemini: systemInstruction text intact, zero cache_control contamination
      const googleModel = model({ protocol: 'google-generative-ai', modelId: 'gemini-2.5-pro' });
      const googleBody = serializeUnifiedProviderPayloadForProtocol(
        'google-generative-ai',
        googleModel,
        parsed.request.messages,
        [],
        {
          model: googleModel,
          messages: parsed.request.messages,
          cacheControl: true,
          stablePrefixes: parsed.request.stablePrefixes,
        },
      );
      const sysInst = googleBody.systemInstruction as { parts: Array<{ text: string }> };
      expect(sysInst.parts[0]?.text).toContain('Core system instructions');
      expect(JSON.stringify(googleBody)).not.toContain('cache_control');
    });
  });
});

// ── Story 3.6 vision seam: user-message parts → dual-protocol wire shapes ──

// ─────────────────────────────────────────────────────────────────────────────
// 09-12 system stabilization C 批（W_c1）：Anthropic prompt caching 显式断点。
// cacheControl 缺省/显式 false → wire body 与现行形态逐字节一致（system 保持
// join 字符串、消息 string 内容保持 string——零回归门）；置位 → ① system 数组
// 块形 + 尾块 cache_control ② 对话尾（最后一条消息的最后内容块）cache_control
// ——共 2 断点 ≤ 官方 4 上限。OpenAI 路径读 flag 零动作（隐式前缀缓存无协议
// 字段，AC7）。
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// 09-12 agy provider W3：CLI 形态分派（generateText/generateTextStream 顶部早退）
// + 流式韧性层旁路（复核 H2：CLI 502 后驱动器恰被调一次——不被快速重试/非流式回退
// 重发 = 静默冷重启全量重发）+ HTTP 双形态零变化回归（既有 fetch-mock 用例即回归门，
// 此处另钉「CLI 形态绝不出 HTTP 请求」）。
// ─────────────────────────────────────────────────────────────────────────────
