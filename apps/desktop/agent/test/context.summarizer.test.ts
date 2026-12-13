import { describe, it, expect, vi } from 'vitest';
import { compactWithSummarization } from '../src/context/summarizer';
import { extractExemptMessages } from '../src/context/exemption';
import type { SessionMessage } from '../src/types';

function makeMessages(count: number): SessionMessage[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `msg-${i}`,
    role: (i % 2 === 0 ? 'user' : 'assistant') as SessionMessage['role'],
    content: `Message content number ${i}. `.repeat(10),
    createdAt: Date.now() + i * 1000,
  }));
}

describe('summarizer', () => {
  it('retains recent messages and compresses earlier ones', async () => {
    const messages = makeMessages(20);
    const mockGenerate = vi.fn().mockResolvedValue({
      content: '## Summary\n- User discussed 10 topics\n- Assistant provided solutions',
    });

    const result = await compactWithSummarization(messages, {
      preserveRecent: 6,
      generate: mockGenerate,
      abort: new AbortController().signal,
    });

    expect(result.retainedMessages).toHaveLength(6);
    expect(result.compactedCount).toBe(14);
    expect(result.summary).toContain('Summary');
    expect(mockGenerate).toHaveBeenCalledTimes(1);
  });

  it('returns empty result when nothing to compress', async () => {
    const messages = makeMessages(4);
    const mockGenerate = vi.fn();

    const result = await compactWithSummarization(messages, {
      preserveRecent: 6,
      generate: mockGenerate,
      abort: new AbortController().signal,
    });

    expect(result.compactedCount).toBe(0);
    expect(result.retainedMessages).toHaveLength(4);
    expect(mockGenerate).not.toHaveBeenCalled();
  });

  it('falls back to naive summary on generate failure', async () => {
    const messages = makeMessages(10);
    const mockGenerate = vi.fn().mockRejectedValue(new Error('API error'));

    const result = await compactWithSummarization(messages, {
      preserveRecent: 4,
      generate: mockGenerate,
      abort: new AbortController().signal,
    });

    expect(result.compactedCount).toBe(6);
    expect(result.summary).toContain('Message content');
    expect(result.retainedMessages).toHaveLength(4);
  });

  it('retains structured tool outputs up to 2400 chars and truncates oversized raw outputs beyond 2400', async () => {
    const messages: SessionMessage[] = [
      { id: '1', role: 'user', content: 'Read the file', createdAt: 1 },
      {
        id: '2',
        role: 'tool',
        content: '',
        toolResults: [
          { toolCallId: 'tc1', toolName: 'query_world_state', output: 'y'.repeat(2000) },
          { toolCallId: 'tc2', toolName: 'read_file', output: 'x'.repeat(3200) },
        ],
        createdAt: 2,
      },
      ...makeMessages(6),
    ];

    let capturedInput = '';
    const mockGenerate = vi.fn().mockImplementation(async (msgs) => {
      capturedInput = msgs[0].content;
      return { content: '## Summary\n- File was read' };
    });

    await compactWithSummarization(messages, {
      preserveRecent: 6,
      generate: mockGenerate,
      abort: new AbortController().signal,
    });

    // 2000-char structured receipt stays intact under the 2400-char threshold; 3200-char raw output is truncated
    expect(capturedInput).toContain('y'.repeat(2000));
    expect(capturedInput).toContain('truncated');
    expect(capturedInput).not.toContain('x'.repeat(3200));
  });

  it('preserves user verbal taboos and hard constraints verbatim during compaction', async () => {
    const tabooText = '禁忌：严禁主角背叛师门，不得删除任何前情伏笔。';
    const messages: SessionMessage[] = [
      { id: 'u1', role: 'user', content: tabooText, createdAt: 1 },
      { id: 'a1', role: 'assistant', content: '明白，已记住。', createdAt: 2 },
      ...makeMessages(6),
    ];

    const mockGenerate = vi.fn().mockResolvedValue({
      content: '## Summary\n- 常规摘要不含禁忌细节',
    });

    const result = await compactWithSummarization(messages, {
      preserveRecent: 6,
      generate: mockGenerate,
      abort: new AbortController().signal,
    });

    const preservedText = result.retainedMessages.map((m) => m.content).join('\n');
    expect(`${result.summary}\n${preservedText}`).toContain(tabooText);
  });

  it('includes existing summary as context for incremental compaction', async () => {
    const messages = makeMessages(10);
    let capturedInput = '';
    const mockGenerate = vi.fn().mockImplementation(async (msgs) => {
      capturedInput = msgs[0].content;
      return { content: '## Updated Summary\n- Previous + new context' };
    });

    await compactWithSummarization(messages, {
      preserveRecent: 4,
      existingSummary: '## Old Summary\n- Previous discussions',
      generate: mockGenerate,
      abort: new AbortController().signal,
    });

    expect(capturedInput).toContain('[Previous summary]');
    expect(capturedInput).toContain('Old Summary');
  });
});

// ── W3（09-23-e9-followup 战线 A / D-A3）：retention 压缩豁免摘回 ──

/** 方法论 skill 预载对（mirror workflow.createSkillPreloadMessages 双消息形态；retention 镜像 addMessage 分类结果）。 */
function skillPreloadPair(
  index: number,
  output = 'SKILL_PAYLOAD_x'.repeat(300),
): { assistant: SessionMessage; tool: SessionMessage } {
  const callId = `skill-call-${index}`;
  return {
    assistant: {
      id: `a-skill-${index}`,
      role: 'assistant',
      content: '',
      toolCalls: [
        { id: callId, name: 'skill', arguments: JSON.stringify({ name: 'six-step-method' }) },
      ],
      createdAt: 1_000 + index,
    },
    tool: {
      id: `t-skill-${index}`,
      role: 'tool',
      content: output,
      toolResults: [
        {
          toolCallId: callId,
          toolName: 'skill',
          output,
          metadata: {
            activeSkill: {
              name: 'six-step-method',
              kind: 'methodology',
              allowedTools: [],
              permission: 'suggest',
            },
          },
        },
      ],
      // mirror 会话内真实形态：消息经 addMessage → classifyRetention（D-A1 分类器）已标 critical。
      retention: 'critical',
      createdAt: 1_001 + index,
    },
  };
}

describe('W3 豁免摘回（compactWithSummarization 消费 retention）', () => {
  it('方法论载荷不进摘要输入（免 500 截断）+ 配对 assistant 连带摘回 + 时序原位 + compactedCount 诚实', async () => {
    const preload = skillPreloadPair(0);
    const fillers = makeMessages(6);
    const messages: SessionMessage[] = [
      { id: 'u-0', role: 'user', content: '开始六问', createdAt: 1 },
      preload.assistant,
      preload.tool,
      ...fillers, // 9 条 → splitIndex 3 → toCompressRaw = [u-0, a-skill, t-skill]
    ];

    let capturedInput = '';
    const mockGenerate = vi.fn().mockImplementation(async (msgs) => {
      capturedInput = msgs[0].content;
      return { content: '## Summary\n- compacted' };
    });

    const result = await compactWithSummarization(messages, {
      preserveRecent: 6,
      generate: mockGenerate,
      abort: new AbortController().signal,
    });

    // 摘回：9 − 1（u-0 实际压缩）= 8；豁免对时序原位（第 1/2 位，头部预载形态）。
    expect(result.compactedCount).toBe(1);
    expect(result.retainedMessages.map((m) => m.id)).toEqual([
      'a-skill-0',
      't-skill-0',
      ...fillers.map((m) => m.id),
    ]);
    // 方法论载荷全文在场（未被摘要吞、未被截断）。
    const retainedTool = result.retainedMessages.find((m) => m.id === 't-skill-0')!;
    expect(retainedTool.toolResults![0].output).toBe(preload.tool.toolResults![0].output);
    // 摘要输入只含实际压缩集：方法论载荷不进（500 截断不再触及）、user 消息进。
    expect(capturedInput).toContain('开始六问');
    expect(capturedInput).not.toContain('SKILL_PAYLOAD_');
    expect(mockGenerate).toHaveBeenCalledTimes(1);
  });

  it('压缩侧全为豁免消息 → 无可压（compactedCount 0、零摘要调用、全量原样保留）', async () => {
    const preload = skillPreloadPair(0);
    const fillers = makeMessages(6);
    const messages = [preload.assistant, preload.tool, ...fillers]; // 8 条 → toCompressRaw = 豁免对
    const mockGenerate = vi.fn();

    const result = await compactWithSummarization(messages, {
      preserveRecent: 6,
      generate: mockGenerate,
      abort: new AbortController().signal,
    });

    expect(result.compactedCount).toBe(0);
    expect(result.retainedMessages.map((m) => m.id)).toEqual([
      'a-skill-0',
      't-skill-0',
      ...fillers.map((m) => m.id),
    ]);
    expect(mockGenerate).not.toHaveBeenCalled(); // 摘后空集不烧摘要调用（CR-013 同口径）
  });

  it('user 消息的 critical（既有分类）不属豁免对象 → 普通会话/链车道压缩行为零变化', async () => {
    // mirror 普通会话真实形态：user 消息 retention critical（classifyRetention 既有产出）；
    // 链车道消息不经 addMessage，retention 恒 undefined——两形态下豁免摘回均恒空。
    const messages: SessionMessage[] = [
      { id: 'u-0', role: 'user', content: '问题一', createdAt: 1, retention: 'critical' },
      { id: 'a-0', role: 'assistant', content: '回答一', createdAt: 2 },
      ...makeMessages(6),
    ];
    const mockGenerate = vi.fn(async () => ({ content: '## Summary' }));

    const result = await compactWithSummarization(messages, {
      preserveRecent: 6,
      generate: mockGenerate,
      abort: new AbortController().signal,
    });

    expect(result.compactedCount).toBe(2); // 无摘回（user critical ≠ 豁免信号）
    expect(result.retainedMessages).toHaveLength(6);
  });

  it('配对判定边界（共享 helper 单元）：豁免 tool 连带所属 assistant 与同轮块兄弟 tool（无关轮次不连带）', () => {
    const messages: SessionMessage[] = [
      {
        id: 'a-other',
        role: 'assistant',
        content: '',
        createdAt: 1,
        toolCalls: [{ id: 'call-other', name: 'query_story', arguments: '{}' }],
      },
      {
        id: 't-other',
        role: 'tool',
        content: 'r',
        createdAt: 2,
        toolResults: [
          { toolCallId: 'call-other', toolName: 'query_story', output: 'r'.repeat(3000) },
        ],
        retention: 'compressible',
      },
      {
        id: 'a-skill',
        role: 'assistant',
        content: '',
        createdAt: 3,
        // 混合并行调用：一次 skill（critical）+ 一次 read_file（normal）——整个并行工具块原子连带摘回，确保全协议零孤儿。
        toolCalls: [
          { id: 'call-skill', name: 'skill', arguments: '{}' },
          { id: 'call-mixed', name: 'read_file', arguments: '{}' },
        ],
      },
      {
        id: 't-skill',
        role: 'tool',
        content: 'payload',
        createdAt: 4,
        toolResults: [{ toolCallId: 'call-skill', toolName: 'skill', output: 'payload' }],
        retention: 'critical',
      },
      {
        id: 't-mixed',
        role: 'tool',
        content: 'file',
        createdAt: 5,
        toolResults: [{ toolCallId: 'call-mixed', toolName: 'read_file', output: 'file' }],
        retention: 'normal',
      },
    ];
    const { exempt, rest } = extractExemptMessages(messages);
    expect(exempt.map((m) => m.id)).toEqual(['a-skill', 't-skill', 't-mixed']);
    expect(rest.map((m) => m.id)).toEqual(['a-other', 't-other']);
  });
});
