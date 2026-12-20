import { describe, expect, it, vi } from 'vitest';
import type { GenerateFallbackEntry, ThinkingControl } from '@closure/shared-contracts';
import type { RunSnapshot } from '../src/contracts/run';
import { createLlmNode } from '../src/nodes/llm-node';
import {
  buildSmartRetryDirective,
  classifyLlmNodeParseFailure,
  extractSchemaViolationFieldHints,
} from '../src/nodes/llmNodeRetryDiagnostics';
import { detectTruncatedJsonEnvelope } from '../src/nodes/safeJsonRepair';
import type { SessionMessage } from '../src/types';

function makeRun(): RunSnapshot {
  return {
    runId: 'run-smart-retry',
    projectPath: 'C:/tmp/fake-project',
    status: 'running',
    nodeStatuses: {},
    artifacts: {},
    revisionCount: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  } as unknown as RunSnapshot;
}

describe('detectTruncatedJsonEnvelope (read-only)', () => {
  it('detects balanced envelopes as not truncated', () => {
    expect(detectTruncatedJsonEnvelope('{"ok":true,"items":["a\\"b","c"]}')).toEqual({
      truncated: false,
      unclosedDelimiters: [],
      inUnclosedString: false,
    });
    expect(detectTruncatedJsonEnvelope('[{"nested":{"x":1}}]')).toEqual({
      truncated: false,
      unclosedDelimiters: [],
      inUnclosedString: false,
    });
    expect(detectTruncatedJsonEnvelope('抱歉我无法输出 JSON')).toEqual({
      truncated: false,
      unclosedDelimiters: [],
      inUnclosedString: false,
    });
  });

  it('reports unclosed delimiters and unclosed strings without mutating text', () => {
    expect(detectTruncatedJsonEnvelope('{"items":[{"name":"林')).toEqual({
      truncated: true,
      unclosedDelimiters: ['{', '[', '{'],
      inUnclosedString: true,
    });
    expect(detectTruncatedJsonEnvelope('[{"ok":true}')).toEqual({
      truncated: true,
      unclosedDelimiters: ['['],
      inUnclosedString: false,
    });
    expect(detectTruncatedJsonEnvelope('{"text":"escaped \\"quote\\"')).toEqual({
      truncated: true,
      unclosedDelimiters: ['{'],
      inUnclosedString: true,
    });
  });
});

describe('llmNodeRetryDiagnostics classification & directives', () => {
  it('extracts Zod issues, SafeJsonIssue fields, and respects maxHints', () => {
    const zodLike = {
      issues: [
        { path: ['verdict'], message: 'Invalid enum value' },
        { path: ['findings', 0, 'quote'], message: 'Required' },
        { path: ['summary'], message: 'Too short' },
      ],
    };
    expect(extractSchemaViolationFieldHints(zodLike, 2)).toEqual([
      '$.verdict (Invalid enum value)',
      '$.findings[0].quote (Required)',
    ]);

    const safeJsonIssue = {
      code: 'structured-output-missing-field',
      path: '$.verdict',
      message: '结构化输出缺少字段 verdict。',
    };
    expect(extractSchemaViolationFieldHints(safeJsonIssue)).toEqual([
      '$.verdict (structured-output-missing-field: 结构化输出缺少字段 verdict。)',
    ]);

    expect(extractSchemaViolationFieldHints(new Error('缺少必填字段 $.chapterId'))).toEqual([
      '$.chapterId',
    ]);
  });

  it('classifies empty_response and emits resend_inplace with zero appended repair message', () => {
    const evidence = classifyLlmNodeParseFailure({
      content: '   \n\t ',
      finishReason: 'stop',
      error: new Error('empty'),
    });
    expect(evidence.category).toBe('empty_response');
    expect(evidence.hadReasoning).toBe(false);

    const directive = buildSmartRetryDirective({ evidence, rawContent: '' });
    expect(directive.mode).toBe('resend_inplace');
    expect(directive.retryUserMessage).toBeUndefined();
    expect(directive.degradeThinkingTo).toBe('low');
  });

  it('classifies thinking_budget_exhausted when reasoning consumes budget before JSON', () => {
    const evidence = classifyLlmNodeParseFailure({
      content: '',
      finishReason: 'max_tokens',
      reasoning: '先分析结构...',
      thinkingTokens: 4096,
      error: new SyntaxError('Unexpected end of JSON input'),
    });
    expect(evidence.category).toBe('thinking_budget_exhausted');
    expect(evidence.hadReasoning).toBe(true);
    expect(evidence.thinkingTokens).toBe(4096);

    const directive = buildSmartRetryDirective({ evidence, rawContent: '' });
    expect(directive.mode).toBe('append_targeted_repair');
    expect(directive.degradeThinkingTo).toBe('off');
    expect(directive.retryUserMessage).toContain('思考预算');
  });

  it('classifies output_truncated and bounds masked excerpt/total message length', () => {
    const huge = `<think>${'内部思考'.repeat(300)}</think>{"head":"START_${'x'.repeat(5_000)}_END`;
    const evidence = classifyLlmNodeParseFailure({
      content: huge,
      finishReason: 'length',
      error: new SyntaxError('Unterminated string'),
    });
    expect(evidence.category).toBe('output_truncated');
    expect(evidence.truncatedDelimiters).toEqual(['{', '"']);

    const directive = buildSmartRetryDirective({ evidence, rawContent: huge });
    expect(directive.mode).toBe('append_targeted_repair');
    expect(directive.retryUserMessage).toBeDefined();
    expect(directive.retryUserMessage!.length).toBeLessThanOrEqual(3_600);
    expect(directive.retryUserMessage).not.toContain('内部思考');
    expect(directive.retryUserMessage).toContain('START_');
    expect(directive.retryUserMessage).toContain('_END');
  });

  it('classifies schema_or_json_violation with exact field hints', () => {
    const raw = '{"verdict":"maybe","summary":"ok"}';
    const evidence = classifyLlmNodeParseFailure({
      content: raw,
      finishReason: 'stop',
      error: { issues: [{ path: ['verdict'], message: 'must be clean or revise' }] },
    });
    expect(evidence.category).toBe('schema_or_json_violation');

    const directive = buildSmartRetryDirective({ evidence, rawContent: raw });
    expect(directive.mode).toBe('append_targeted_repair');
    expect(directive.retryUserMessage).toContain('$.verdict');
    expect(directive.retryUserMessage).toContain(raw);
  });
});

describe('createLlmNode smart retry wiring', () => {
  const basePromptVars = () => ({
    chapterTask: '测试任务',
    storyPlan: '[]',
    projectContext: '',
    styleContext: '',
    revisionFeedback: '',
    revisionIntent: '',
  });

  it('resends in-place on empty_response without mutating deps.thinking or fallbacks', async () => {
    const depsThinking: ThinkingControl = { level: 'high' };
    const fallbacks: GenerateFallbackEntry[] = [
      { ref: { keyId: 'fb-1', modelId: 'fb-model' }, thinking: { level: 'medium' } },
    ];
    const seenCalls: Array<{
      msgCount: number;
      thinking: ThinkingControl | undefined;
      fallbacks: GenerateFallbackEntry[] | undefined;
    }> = [];

    const generate = vi.fn(async (messages: SessionMessage[], _sys, _tools, _sig, opts) => {
      seenCalls.push({
        msgCount: messages.length,
        thinking: opts?.thinking,
        fallbacks: opts?.fallbacks,
      });
      if (seenCalls.length === 1) {
        return { content: '   ', finishReason: 'stop' };
      }
      return { content: '{"ok":true}', finishReason: 'stop' };
    });

    const node = createLlmNode(
      {
        nodeId: 'empty-retry-node',
        role: 'draft-writer-agent',
        contract: null,
        buildPrompt: basePromptVars,
        parseOutput: (content) => ({ stateKey: 'empty-retry-node', artifact: JSON.parse(content) }),
      },
      { generate: generate as never, thinking: depsThinking, fallbacks },
    );

    const res = await node.run({ run: makeRun() });
    expect(res.artifact).toEqual({ ok: true });
    expect(seenCalls).toHaveLength(2);
    expect(seenCalls[0]?.msgCount).toBe(1);
    expect(seenCalls[1]?.msgCount).toBe(1);
    expect(seenCalls[0]?.thinking).toEqual({ level: 'high' });
    expect(seenCalls[1]?.thinking).toEqual({ level: 'low' });
    expect(depsThinking.level).toBe('high');
    expect(seenCalls[1]?.fallbacks).toBe(fallbacks);
  });

  it('does not inject thinking={level:low} on empty_response when deps.thinking is undefined or already off/low', async () => {
    for (const initialThinking of [
      undefined,
      { level: 'off' as const },
      { level: 'low' as const },
      { level: 'auto' as const },
    ]) {
      const seenThinking: Array<ThinkingControl | undefined> = [];
      const generate = vi.fn(async (_messages: SessionMessage[], _sys, _tools, _sig, opts) => {
        seenThinking.push(opts?.thinking);
        if (seenThinking.length === 1) {
          return { content: '   ', finishReason: 'stop' };
        }
        return { content: '{"ok":true}', finishReason: 'stop' };
      });
      const node = createLlmNode(
        {
          nodeId: 'empty-no-inject-node',
          role: 'draft-writer-agent',
          contract: null,
          buildPrompt: basePromptVars,
          parseOutput: (content) => ({
            stateKey: 'empty-no-inject-node',
            artifact: JSON.parse(content),
          }),
        },
        { generate: generate as never, thinking: initialThinking },
      );

      const res = await node.run({ run: makeRun() });
      expect(res.artifact).toEqual({ ok: true });
      expect(seenThinking).toEqual([initialThinking, initialThinking]);
    }
  });

  it('degrades thinking to off only on retry for thinking_budget_exhausted and reports failureCategory', async () => {
    const depsThinking: ThinkingControl = { level: 'max' };
    const seenThinking: Array<ThinkingControl | undefined> = [];
    const seenMsgCounts: number[] = [];

    const generate = vi.fn(async (messages: SessionMessage[], _sys, _tools, _sig, opts) => {
      seenMsgCounts.push(messages.length);
      seenThinking.push(opts?.thinking);
      return {
        content: '',
        reasoning: '耗尽思考预算',
        usage: { thinkingTokens: 8192 },
        finishReason: 'length',
      };
    });

    const node = createLlmNode(
      {
        nodeId: 'thinking-exhaust-node',
        role: 'draft-writer-agent',
        contract: null,
        buildPrompt: basePromptVars,
        parseOutput: (content) => ({
          stateKey: 'thinking-exhaust-node',
          artifact: JSON.parse(content),
        }),
      },
      { generate: generate as never, thinking: depsThinking },
    );

    const res = await node.run({ run: makeRun() });
    expect(seenThinking).toEqual([{ level: 'max' }, { level: 'off' }]);
    expect(seenMsgCounts).toEqual([1, 2]);
    expect(depsThinking.level).toBe('max');
    const artifact = res.artifact as { error?: boolean; failureCategory?: string };
    expect(artifact.error).toBe(true);
    expect(artifact.failureCategory).toBe('thinking_budget_exhausted');
  });

  it('propagates AbortError thrown from parseOutput without retrying', async () => {
    const generate = vi.fn(async () => ({ content: '{"ok":true}', finishReason: 'stop' }));
    const node = createLlmNode(
      {
        nodeId: 'abort-node',
        role: 'draft-writer-agent',
        contract: null,
        buildPrompt: basePromptVars,
        parseOutput: () => {
          const err = new Error('cancelled');
          err.name = 'AbortError';
          throw err;
        },
      },
      { generate: generate as never },
    );
    await expect(node.run({ run: makeRun() })).rejects.toThrow('cancelled');
    expect(generate).toHaveBeenCalledTimes(1);
  });
});
