import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_ACP_COMPILE_BYTE_THRESHOLDS,
  utf8ByteLength,
  type ChapterBrief,
} from '@closure/shared-contracts';
import type { RunSnapshot } from '../src/contracts/run';
import {
  applyAcpByteBudgetToCompiledReport,
  boundAdjudicatorVarsForAcp,
  isAdjudicatorAcpByteBudgetEnabled,
  isChapterChainAcpByteBudgetEnabled,
} from '../src/nodes/acpChainBudget';
import { createLlmNode, isContextOrTransferLimitError } from '../src/nodes/llm-node';
import { buildWriterStablePrefixContent } from '../src/nodes/writer-node';
import { setTaskSlotResolver } from '../src/runtime/taskModelRouting';
import {
  CHILD_SHARED_STORY_CONTEXT_MAX_UTF8_BYTES,
  TOOL_RESULT_HARD_MAX_UTF8_BYTES,
  capPinnedContextItemsUtf8Bytes,
  capToolResultOutputUtf8Bytes,
  hydrateCappedChildSharedStoryContext,
} from '../src/runtime/toolResultBudget';
import { executeModelToolCall } from '../src/gateway/pipeline';
import type { SessionMessage, ToolContext, ToolDefinition } from '../src/types';

function makeRunSnapshot(artifacts: Record<string, unknown>): RunSnapshot {
  return {
    runId: 'run-acp-test',
    projectPath: 'C:/tmp/fake-project',
    status: 'running',
    nodeStatuses: {},
    artifacts,
    revisionCount: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  } as unknown as RunSnapshot;
}

afterEach(() => {
  setTaskSlotResolver(undefined);
});

describe('ACP chain budget, llm-node overflow retry, subagent context cap & toolResult hard cap', () => {
  it('hydrates bare key_001 modelRef from writer slot without bleeding across keys and isolates adjudicator judge slot bidirectionally', () => {
    setTaskSlotResolver((slot) => {
      if (slot === 'writer-draft') {
        return { keyId: 'key_001', modelId: 'gemini-4-neon-high', protocol: 'antigravity-cli' };
      }
      if (slot === 'review-judge') {
        return { keyId: 'key_http', modelId: 'gpt-5', protocol: 'openai-compatible' };
      }
      return undefined;
    });

    // Bare stripped wire ref `{ keyId: 'key_001', modelId }` without `acp_byte_budget` artifact
    // hydrates `protocol: 'antigravity-cli'` from matching `writer-draft` slot!
    expect(
      isChapterChainAcpByteBudgetEnabled(makeRunSnapshot({}), {
        keyId: 'key_001',
        modelId: 'gemini-4-neon-high',
      }),
    ).toBe(true);
    // Unrelated bare ref `{ keyId: 'key_002', modelId }` does NOT bleed from `writer-draft`.
    expect(
      isChapterChainAcpByteBudgetEnabled(makeRunSnapshot({}), {
        keyId: 'key_002',
        modelId: 'gpt-5',
      }),
    ).toBe(false);
    // Explicit HTTP modelRef with protocol stays false.
    expect(
      isChapterChainAcpByteBudgetEnabled(makeRunSnapshot({}), {
        keyId: 'key_002',
        modelId: 'gpt-5',
        protocol: 'openai-compatible',
      }),
    ).toBe(false);

    // Bidirectional adjudicator isolation:
    // 1) writer=ACP (acp_byte_budget: true) + judge=1M HTTP -> adjudicator stays FALSE (not truncated!)
    expect(
      isAdjudicatorAcpByteBudgetEnabled(makeRunSnapshot({ acp_byte_budget: true }), {
        acp_byte_budget: true,
      }),
    ).toBe(false);

    // 2) writer=1M HTTP (acp_byte_budget: false) + judge=ACP -> adjudicator is TRUE!
    setTaskSlotResolver((slot) => {
      if (slot === 'writer-draft') {
        return { keyId: 'key_http', modelId: 'gpt-5', protocol: 'openai-compatible' };
      }
      if (slot === 'route-judge') {
        return { keyId: 'key_001', modelId: 'gemini-4-neon-high', protocol: 'antigravity-cli' };
      }
      return undefined;
    });
    expect(
      isAdjudicatorAcpByteBudgetEnabled(makeRunSnapshot({ acp_byte_budget: false }), {
        acp_byte_budget: false,
      }),
    ).toBe(true);

    // 3) Unconfigured judge slot falls back to run/initial `acp_byte_budget`.
    setTaskSlotResolver(undefined);
    expect(isAdjudicatorAcpByteBudgetEnabled(makeRunSnapshot({}), { acp_byte_budget: true })).toBe(
      true,
    );
    expect(isAdjudicatorAcpByteBudgetEnabled(makeRunSnapshot({}), { acp_byte_budget: false })).toBe(
      false,
    );
  });

  it('applies ACP UTF-8 ladder in brief-compiler only under ACP and recomputes report.segments & report.total', () => {
    const brief: ChapterBrief = {
      goal: '决战前夜伏笔收束',
      emotionTarget: { emotion: '压迫渐升' },
      preloadedSections: {
        feedbackAndMemory: '历史反馈'.repeat(12_000),
      },
    };
    const baseCompiled = {
      brief,
      tier: 'L0' as const,
      report: {
        segments: [
          { name: 'settings:core', token_estimate: 2_000 },
          { name: 'preload_feedback_memory', token_estimate: 14_000 },
          { name: 'goal', token_estimate: 10 },
        ],
        total: 16_010,
        overloaded: false,
      },
    };

    const httpRun = makeRunSnapshot({
      acp_byte_budget: false,
      settings_context: '世界设定'.repeat(5_000),
    });
    const httpOut = applyAcpByteBudgetToCompiledReport({
      run: httpRun,
      compiled: baseCompiled,
      sceneGraph: undefined,
      episodeId: 'ep-1',
      writingMemory: {},
      writingMemoryInstructions: '',
    });
    expect(httpOut).toBe(baseCompiled);
    expect(httpOut.brief.preloadedSections?.feedbackAndMemory).toBeDefined();

    const acpRun = makeRunSnapshot({
      acp_byte_budget: true,
      settings_context: '世界设定'.repeat(5_000),
      style_context: '文风要求'.repeat(500),
      previous_chapter_tail: '前章尾段'.repeat(200),
    });
    const acpOut = applyAcpByteBudgetToCompiledReport({
      run: acpRun,
      compiled: baseCompiled,
      sceneGraph: undefined,
      episodeId: 'ep-1',
      writingMemory: {},
      writingMemoryInstructions: '',
    });
    expect(acpOut.tier).toBe('L2');
    expect(acpOut.brief.preloadedSections?.feedbackAndMemory).toBeUndefined();
    expect(acpOut.brief.goal).toBe('决战前夜伏笔收束');
    expect(acpOut.report.degraded?.some((d) => d.segment === 'preload_feedback_memory')).toBe(true);
    expect(acpOut.report.segments.some((s) => s.name === 'preload_feedback_memory')).toBe(false);
    expect(acpOut.report.total).toBeLessThan(baseCompiled.report.total);
  });

  it('bounds writer stablePrefix under ACP while preserving previous_chapter_tail intact (even in hard fallback)', () => {
    const prevTail = '前章尾段锚点：暴雨倾盆，林舟推开祠堂木门，看见案上那枚沾血的青铜钥匙。';
    const hugeSettings = `核心目录：主角林舟。\n${'长篇设定资料详述'.repeat(10_000)}`;
    const run = makeRunSnapshot({
      acp_byte_budget: true,
      chapter_brief: { goal: '推进调查线索', emotionTarget: { emotion: '冷峻克制' } },
      settings_context: hugeSettings,
      previous_chapter_tail: prevTail,
      volume_retrospective_handoff: '卷末复盘参考'.repeat(3_000),
    });
    const template =
      '任务: {{chapterTask}}\n场结构: {{storyPlan}}\n资产: {{projectContext}}\n{{styleContext}}';

    const acpPrefix = buildWriterStablePrefixContent(template, run, null, false, {
      acpByteBudget: true,
    });
    expect(utf8ByteLength(acpPrefix)).toBeLessThanOrEqual(
      DEFAULT_ACP_COMPILE_BYTE_THRESHOLDS.moveToRetrievalBytes,
    );
    expect(acpPrefix).toContain(prevTail);
    expect(acpPrefix).toContain('inspect_world');

    const tightPrefix = buildWriterStablePrefixContent(template, run, null, false, {
      acpByteBudget: true,
      maxPrefixBytes: 20_000,
    });
    expect(utf8ByteLength(tightPrefix)).toBeLessThanOrEqual(20_000);
    expect(tightPrefix).toContain(prevTail);

    const httpPrefix = buildWriterStablePrefixContent(template, run, null, false, {
      acpByteBudget: false,
    });
    expect(utf8ByteLength(httpPrefix)).toBeGreaterThan(
      DEFAULT_ACP_COMPILE_BYTE_THRESHOLDS.hardBytes,
    );
  });

  it('bounds all adjudicator vars including existingDecisions & arcContext while deducting systemPromptBytes', () => {
    const bounded = boundAdjudicatorVarsForAcp(
      {
        chapterBrief: '简报'.repeat(15_000),
        draftText: '正文'.repeat(25_000),
        escalateFindings: '发现'.repeat(10_000),
        existingDecisions: '历史决策'.repeat(8_000),
        arcContext: '弧上下文'.repeat(8_000),
      },
      true,
      20_000,
    );
    const total = Object.values(bounded).reduce((sum, v) => sum + utf8ByteLength(v), 0);
    expect(total + 20_000).toBeLessThanOrEqual(120_000);
    expect(utf8ByteLength(bounded.existingDecisions ?? '')).toBeLessThanOrEqual(8_000);
    expect(utf8ByteLength(bounded.arcContext ?? '')).toBeLessThanOrEqual(10_000);
  });

  it('never appends retry user messages in llm-node on ACP overflow/413 and avoids auth false positives on author/authority', async () => {
    expect(
      isContextOrTransferLimitError(new Error('cli-acp-input-transfer-unqualified: 220KB')),
    ).toBe(true);
    expect(isContextOrTransferLimitError(new Error('HTTP 413 request_too_large'))).toBe(true);
    expect(isContextOrTransferLimitError({ status: 413, message: 'Entity Too Large' })).toBe(true);
    expect(
      isContextOrTransferLimitError(
        new Error('ask_author payload exceeds: cli-acp-input-transfer-unqualified'),
      ),
    ).toBe(true);
    expect(
      isContextOrTransferLimitError(new Error('authority check context_length_exceeded')),
    ).toBe(true);
    expect(isContextOrTransferLimitError(new Error('invalid_api_token'))).toBe(false);
    expect(isContextOrTransferLimitError(new Error('401 Unauthorized: auth failed'))).toBe(false);

    const seenMessageSnapshots: Array<{ count: number; bytes: number; hasImages: boolean }> = [];
    const generate = vi.fn(async (messages: SessionMessage[]) => {
      seenMessageSnapshots.push({
        count: messages.length,
        bytes: utf8ByteLength(messages[0]?.content ?? ''),
        hasImages: Boolean(messages[0]?.inlineImages?.length),
      });
      if (seenMessageSnapshots.length === 1) {
        throw new Error('cli-acp-input-transfer-unqualified: payload exceeds 180000 bytes');
      }
      return { content: '{"ok":true}' };
    });

    const node = createLlmNode(
      {
        nodeId: 'test-acp-node',
        role: 'draft-writer-agent',
        contract: null,
        buildPrompt: () => ({
          chapterTask: '正文内容'.repeat(16_000),
          storyPlan: '[]',
          projectContext: '',
          styleContext: '',
          revisionFeedback: '',
          revisionIntent: '',
        }),
        buildUserImages: () =>
          [{ mimeType: 'image/png', dataBase64: 'AAAA', label: 'ref' }] as never,
        parseOutput: (content) => ({ stateKey: 'test-acp-node', artifact: JSON.parse(content) }),
      },
      { generate: generate as never },
    );

    const result = await node.run({ run: makeRunSnapshot({}) });
    expect(result.artifact).toEqual({ ok: true });
    expect(seenMessageSnapshots).toHaveLength(2);
    expect(seenMessageSnapshots[0]?.count).toBe(1);
    expect(seenMessageSnapshots[1]?.count).toBe(1);
    expect(seenMessageSnapshots[0]!.bytes).toBeGreaterThan(180_000);
    expect(seenMessageSnapshots[1]!.bytes).toBeLessThan(seenMessageSnapshots[0]!.bytes);
    expect(seenMessageSnapshots[1]!.bytes).toBeLessThanOrEqual(115_000);
    expect(seenMessageSnapshots[1]!.hasImages).toBe(false);

    const compactGen = vi.fn(async () => {
      throw new Error('cli-acp-input-transfer-unqualified: system prompt too large');
    });
    const compactNode = createLlmNode(
      {
        nodeId: 'compact-fail-fast',
        role: 'draft-writer-agent',
        contract: null,
        buildPrompt: () => ({
          chapterTask: '短任务',
          storyPlan: '[]',
          projectContext: '',
          styleContext: '',
          revisionFeedback: '',
          revisionIntent: '',
        }),
        parseOutput: (content) => ({
          stateKey: 'compact-fail-fast',
          artifact: JSON.parse(content),
        }),
      },
      { generate: compactGen as never },
    );
    const compactRes = await compactNode.run({ run: makeRunSnapshot({}) });
    expect(compactGen).toHaveBeenCalledTimes(1);
    expect((compactRes.artifact as { error?: boolean }).error).toBe(true);
  });

  it('allocates subagent sharedStoryContext by descending priority (preserving l1-live-radar priority 90) within <= 48 KB', async () => {
    const capped = await hydrateCappedChildSharedStoryContext({
      compile: async () => ({
        pinnedItems: [
          {
            id: 'static-low',
            type: 'worldbuilding',
            label: '低优静态背景',
            content: '静态冗长设定'.repeat(3_500),
            priority: 10,
            createdAt: 0,
            source: 'auto',
          },
          {
            id: 'l0-bone',
            type: 'worldbuilding',
            label: '全书骨架',
            content: '核心设定'.repeat(1_500),
            priority: 100,
            createdAt: 0,
            source: 'auto',
          },
        ],
        formattedL1: '实时态势雷达关键状态'.repeat(800),
        watermark: 'v1',
      }),
    });

    expect(capped.truncated).toBe(true);
    expect(capped.totalBytesAfter).toBeLessThanOrEqual(CHILD_SHARED_STORY_CONTEXT_MAX_UTF8_BYTES);
    expect(capped.items.some((item) => item.id === 'shared-story:l1-live-radar')).toBe(true);
    expect(capped.items.some((item) => item.id === 'l0-bone')).toBe(true);
    const radar = capped.items.find((item) => item.id === 'shared-story:l1-live-radar');
    expect(radar?.content).toBe('实时态势雷达关键状态'.repeat(800));

    const extreme = capPinnedContextItemsUtf8Bytes(
      [{ label: '超长标签名称'.repeat(20), content: '正文', priority: 90 }],
      30,
    );
    expect(extreme.totalBytesAfter).toBeLessThanOrEqual(30);
  });

  it('caps 200 KB toolResult ONLY under ACP (JSON-safe + plain text) while leaving 1M HTTP untouched', async () => {
    const raw200KbText = `START_MARKER_${'卷宗记录内容'.repeat(11_500)}_END_MARKER`;
    expect(utf8ByteLength(raw200KbText)).toBeGreaterThan(200_000);

    const raw200KbJson = JSON.stringify({
      ok: true,
      chapters: Array.from({ length: 2_500 }, (_, i) => ({
        id: `ch-${i}`,
        summary: `第${i}章详细剧情脉络与人物状态变化记录`,
      })),
    });
    expect(utf8ByteLength(raw200KbJson)).toBeGreaterThan(200_000);

    const jsonCapped = capToolResultOutputUtf8Bytes(raw200KbJson, TOOL_RESULT_HARD_MAX_UTF8_BYTES);
    expect(jsonCapped.truncated).toBe(true);
    expect(jsonCapped.finalBytes).toBeLessThanOrEqual(TOOL_RESULT_HARD_MAX_UTF8_BYTES);
    const parsed = JSON.parse(jsonCapped.output) as {
      _truncated?: boolean;
      originalUtf8Bytes?: number;
      headPreview?: string;
      tailPreview?: string;
    };
    expect(parsed._truncated).toBe(true);
    expect(parsed.originalUtf8Bytes).toBe(utf8ByteLength(raw200KbJson));
    expect(parsed.headPreview?.startsWith('{"ok":true')).toBe(true);
    expect(parsed.tailPreview?.endsWith(']}')).toBe(true);

    const makeCallInput = (tool: ToolDefinition, extra?: { acpByteBudget?: boolean }) => ({
      call: { id: 'call-1', name: tool.id, arguments: '{}' },
      ctx: {
        projectPath: 'C:/tmp/fake-project',
        sessionId: 'sess-1',
        abort: new AbortController().signal,
      } as unknown as ToolContext,
      visibleTools: [tool],
      sessionMode: 'discussion' as const,
      activeSkill: {},
      methodology: {
        pendingQuestionAtDispatch: false,
        batchHasAskAuthor: false,
        historyHasUnansweredAskAuthor: false,
        answeredAskAuthorCount: 0,
      },
      sessionId: 'sess-1',
      sourceMessageId: 'msg-1',
      callIndex: 0,
      ...extra,
    });

    const bigTextTool: ToolDefinition = {
      id: 'recall_story',
      description: 'mock big text output',
      parameters: {},
      execute: async () => ({ output: raw200KbText, metadata: { ok: true } }),
    };

    // 1M HTTP default (non-ACP slot): ZERO truncation.
    setTaskSlotResolver(() => ({
      keyId: 'key_http',
      modelId: 'gpt-5',
      protocol: 'openai-compatible',
    }));
    const httpDispatched = await executeModelToolCall(makeCallInput(bigTextTool));
    expect(httpDispatched.content).toBe(raw200KbText);

    // ACP slot (key_001 + antigravity-cli): hard-capped <= 64 KB.
    setTaskSlotResolver(() => ({
      keyId: 'key_001',
      modelId: 'gemini-4-neon-high',
      protocol: 'antigravity-cli',
    }));
    const acpDispatched = await executeModelToolCall(makeCallInput(bigTextTool));
    expect(utf8ByteLength(acpDispatched.content)).toBeLessThanOrEqual(
      TOOL_RESULT_HARD_MAX_UTF8_BYTES,
    );
    expect(acpDispatched.content).toContain('[tool output truncated:');
    expect(acpDispatched.content.startsWith('START_MARKER_')).toBe(true);
    expect(acpDispatched.content.endsWith('_END_MARKER')).toBe(true);

    const throwingTool: ToolDefinition = {
      id: 'inspect_world',
      description: 'throws huge error',
      parameters: {},
      execute: async () => {
        throw new Error('巨大错误详情'.repeat(12_000));
      },
    };
    const errDispatched = await executeModelToolCall(makeCallInput(throwingTool));
    expect(utf8ByteLength(errDispatched.content)).toBeLessThanOrEqual(
      TOOL_RESULT_HARD_MAX_UTF8_BYTES,
    );
    expect(errDispatched.content).toContain('[tool output truncated:');
  });
});
