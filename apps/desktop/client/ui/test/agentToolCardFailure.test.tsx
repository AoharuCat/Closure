/** Failed tool result presentation tests: isToolErrorOutput, AgentToolCard, AgentMessages. */
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentMessages } from '../src/features/agent-panel/AgentMessages';
import { AgentToolCard } from '../src/features/agent-panel/AgentToolCard';
import { deriveTurnNarrativeReadSummaries } from '../src/features/agent-panel/narrativeReadUsage';
import {
  extractToolOutputFirstLine,
  humanizeToolErrorSlug,
  isToolErrorOutput,
  stripToolOutputHarnessShell,
  toolSummary,
} from '../src/features/agent-panel/toolMeta';
import { translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';
import type { AgentMessage } from '../src/shared/store/agentSlice';

function msg(
  partial: Partial<AgentMessage> & { id: string; role: AgentMessage['role'] },
): AgentMessage {
  return { content: '', createdAt: 1700000000, ...partial } as AgentMessage;
}

/** 桥车道失败 write_chapter 的实拍形态（persistToolCallPair 失败分支）：Error 前缀、无 metadata。 */
const BRIDGE_FAILED_WRITE_CHAPTER: AgentMessage = msg({
  id: 't-fail',
  role: 'tool',
  toolResults: [
    {
      toolCallId: 'tc-fail',
      toolName: 'write_chapter',
      output: 'Error: Unknown tool: write_chapter',
    },
  ],
});

beforeEach(() => {
  useAppStore.setState({
    resolvedLocale: 'zh-CN',
    activeSessionRunning: false,
    agentRunStates: {},
    agentSessionId: 'session-1',
    sendAgentMessage: vi.fn(),
    truncateAgentMessages: vi.fn(),
    agentMode: 'auto',
    pendingDiffsBySession: {},
  } as any);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('isToolErrorOutput（失败判据单源谓词）', () => {
  it('两车道失败合成形态 Error 前缀 → true', () => {
    expect(isToolErrorOutput('Error: Unknown tool: write_chapter')).toBe(true);
    expect(isToolErrorOutput('Error: 工具执行失败：路径越界')).toBe(true);
  });

  it('大小写与前导空白容忍 → true', () => {
    expect(isToolErrorOutput('error: boom')).toBe(true);
    expect(isToolErrorOutput('  Error: boom')).toBe(true);
  });

  it('非失败形态 → false（词边界防「Errors」等前缀近邻误判）', () => {
    expect(isToolErrorOutput('Errors were found in 3 places')).toBe(false);
    expect(isToolErrorOutput('第一章草稿完成，字数 2800')).toBe(false);
    expect(isToolErrorOutput('主角失败了，但伏笔已埋下')).toBe(false);
    expect(isToolErrorOutput('')).toBe(false);
  });

  it('非字符串入参 → false（unknown seam 形态守卫）', () => {
    expect(isToolErrorOutput(undefined)).toBe(false);
    expect(isToolErrorOutput(null)).toBe(false);
    expect(isToolErrorOutput(42)).toBe(false);
  });
});

describe('AgentToolCard 失败/成功两态（HTTP 先例呈现）', () => {
  it('失败输出 → 错误卡（⚠ + 错误类），展开可见错误原文', () => {
    const { container } = render(
      <AgentToolCard
        result={{ toolName: 'write_chapter', output: 'Error: Unknown tool: write_chapter' }}
      />,
    );
    expect(container.querySelector('.agent-tool-card--error')).not.toBeNull();
    // F4 fluent2：⚠ 字形迁 Fluent error 图标——断言失败态类（行为）非字形文本。
    expect(container.querySelector('.agent-tool-card-status--error')).not.toBeNull();
    // 默认折叠——展开后错误原文可读（失败可见性）。
    expect(container.querySelector('.agent-tool-card-output')).toBeNull();
    fireEvent.click(container.querySelector('.agent-tool-card-header') as HTMLElement);
    expect(container.querySelector('.agent-tool-card-output')?.textContent).toContain(
      'Unknown tool: write_chapter',
    );
  });

  it('只有草稿完成文字不证明正文落盘，显示待核实而不标失败', () => {
    const { container } = render(
      <AgentToolCard result={{ toolName: 'write_chapter', output: '第一章草稿完成，字数 2800' }} />,
    );
    expect(container.querySelector('.agent-tool-card--error')).toBeNull();
    // F4 fluent2：✓ 字形迁 Fluent check 图标——断言无错误态类（行为）非字形文本。
    expect(container.querySelector('.agent-tool-card-status--error')).toBeNull();
    expect(container.querySelector('.workbench-chapter-result')?.textContent).toBe(
      '写入结果待核实',
    );
  });

  it('bridge 工具卡不在主视觉行渲染「桥」徽标，仅保留于 title tooltip；wiki_search/web_search/web_fetch 输出语义单行摘要', () => {
    const { container } = render(
      <AgentToolCard
        bridge
        result={{
          toolName: 'wiki_search',
          output: 'results',
          metadata: { query: '烈焰升腾', count: 10 },
        }}
      />,
    );
    expect(container.querySelector('.agent-tool-card-bridge-badge')).toBeNull();
    const nameEl = container.querySelector('.agent-tool-card-name');
    expect(nameEl?.getAttribute('title')).toContain('MCP 工具桥');
    expect(container.querySelector('.agent-tool-card-summary')?.textContent).toBe(
      '“烈焰升腾” · 10 条',
    );

    const zhT = (key: string, vars?: Record<string, string | number>) => {
      if (key === 'agent.toolSummarySearchQueryCount')
        return `“${vars?.query}” · ${vars?.count} 条`;
      if (key === 'agent.toolSummarySearchCount') return `${vars?.count} 条结果`;
      return key;
    };
    expect(toolSummary({ toolName: 'web_search', metadata: { count: 5 } }, zhT)).toBe('5 条结果');
    expect(
      toolSummary({
        toolName: 'web_fetch',
        metadata: {
          url: 'https://example.com/old',
          finalUrl: 'https://www.zh.wikipedia.org/wiki/TFR_Mod',
        },
      }),
    ).toBe('zh.wikipedia.org/wiki/TFR_Mod');
  });
});

describe('渲染路由（AgentMessageItem WRITE_TOOLS 分支，F18 修复位）', () => {
  it('auto 档失败 write_chapter → 工具卡失败态，不再「✓ 已应用」误导壳', () => {
    const { container } = render(
      <AgentMessages messages={[BRIDGE_FAILED_WRITE_CHAPTER]} loading={false} error={null} />,
    );
    // 失败态：AgentToolCard 错误卡在场。
    expect(container.querySelector('.agent-tool-card--error')).not.toBeNull();
    // F4 fluent2：⚠ 字形迁 Fluent error 图标——断言失败态类（行为）非字形文本。
    expect(container.querySelector('.agent-tool-card-status--error')).not.toBeNull();
    // 不再成功壳：DiffCard 整卡缺席，「已应用」文案全树不出现。
    expect(container.querySelector('.agent-diff-card')).toBeNull();
    expect(container.textContent).not.toContain('已应用');
  });

  it('suggest 档失败 rewrite_passage → 工具卡失败态，不再「✓ 已处理」误导壳', () => {
    useAppStore.setState({ agentMode: 'suggest' } as any);
    const failedPassage = msg({
      id: 't-passage-fail',
      role: 'tool',
      toolResults: [
        {
          toolCallId: 'tc-pf',
          toolName: 'rewrite_passage',
          output: 'Error: 定位失败：quote 未命中',
        },
      ],
    });
    const { container } = render(
      <AgentMessages messages={[failedPassage]} loading={false} error={null} />,
    );
    expect(container.querySelector('.agent-tool-card--error')).not.toBeNull();
    expect(container.querySelector('.agent-diff-card')).toBeNull();
    expect(container.textContent).not.toContain('已处理');
  });

  it('旧 auto field_patch 只作为历史记录，不恢复当前 DiffCard 或已应用标签', () => {
    const success = msg({
      id: 't-ok',
      role: 'tool',
      toolResults: [
        {
          toolCallId: 'tc-ok',
          toolName: 'write_chapter',
          output: '第一章已完成',
          metadata: { type: 'field_patch', field: 'chapter_candidate', action: 'set', data: {} },
        },
      ],
    });
    const { container } = render(
      <AgentMessages messages={[success]} loading={false} error={null} />,
    );
    expect(container.querySelector('.agent-diff-card')).toBeNull();
    expect(container.querySelector('.workbench-chapter-result')?.textContent).toBe('历史记录');
    expect(container.textContent).not.toContain('已应用');
    expect(container.querySelector('.agent-tool-card--error')).toBeNull();
  });

  it('正文含「失败」词的成功写作产出不误判（前缀判据收窄的防误路由面）', () => {
    const proseSuccess = msg({
      id: 't-prose',
      role: 'tool',
      toolResults: [
        {
          toolCallId: 'tc-prose',
          toolName: 'write_chapter',
          output: '本章完成：主角计划失败了，但读者预期已反转',
          metadata: { type: 'field_patch', field: 'chapter_candidate', action: 'set', data: {} },
        },
      ],
    });
    const { container } = render(
      <AgentMessages messages={[proseSuccess]} loading={false} error={null} />,
    );
    // 中缀「失败」不触发失败路由——成功形照旧 DiffCard（suggest 审阅流不受词面污染）。
    expect(container.querySelector('.agent-tool-card--error')).toBeNull();
    expect(container.querySelector('.agent-diff-card')).toBeNull();
    expect(container.querySelector('.workbench-chapter-result')?.textContent).toBe('历史记录');
  });
});

describe('叙事读取使用反馈（narrativeReadUsage 契约与轮次摘要）', () => {
  const sampleScope = {
    workId: 'work-novel-1',
    contextSha256: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    h: {
      kind: 'chapter-bounded' as const,
      targetOrdinal: 12,
      includeTargetPreEdit: true,
    },
    t: {
      kind: 'actual-ordinal-bound' as const,
      ordinalDomainRef: {
        workId: 'work-novel-1',
        domainId: 'dom-main',
        revision: 'r3',
        registrationSource: {
          work: { namespace: 'project' as const, workId: 'work-novel-1', registryId: '10001' },
          domain: 'project-document' as const,
          sourceId: 'project.yaml',
          clock: 'project-document-version' as const,
          revision: '1',
          contentHash: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        },
      },
      point: '9007199254740993',
    },
    pov: {
      kind: 'character' as const,
      subjectId: 'char-lin',
      cardId: 'card-lin-01',
    },
  };

  it('SDK ready + deliveredHitCount > 0 与 ready-zero (deliveredHitCount === 0) 及本地 NWM 严格区分', () => {
    const deliveredCard = render(
      <AgentToolCard
        result={{
          toolName: 'query_cognition',
          output: '认知查询原文：林知晓北境密信。',
          metadata: {
            narrativeReadUsage: {
              version: 1,
              kind: 'cognition',
              status: 'available',
              scope: sampleScope,
              actualTime: 'qualified',
              sdk: {
                state: 'ready',
                candidates: { multipath: 4, neighbors: 3 },
                deliveredHitCount: 2,
              },
              sourceCount: 3,
              assertionCount: 5,
              gaps: [],
            },
          },
        }}
      />,
    );
    // Wave 15 declutter: collapsed header stays clean (no engineering pill wall); details live in expanded body.
    expect(
      deliveredCard.container.querySelector('.agent-tool-card-header')?.textContent,
    ).not.toContain('SDK 已交付 2 命中');
    fireEvent.click(
      deliveredCard.container.querySelector('.agent-tool-card-header') as HTMLElement,
    );
    expect(deliveredCard.container.textContent).toContain('认知状态 · 可用');
    expect(deliveredCard.container.textContent).toContain(
      'SDK 已交付 2 条命中（候选：多路径 4 / 邻域 3）',
    );
    expect(
      deliveredCard.container.querySelector('[data-scope-t-point="9007199254740993"]')?.textContent,
    ).toBe('dom-main@r3:9007199254740993');
    expect(deliveredCard.container.textContent).toContain('来源 3');
    expect(deliveredCard.container.textContent).toContain('断言 5');
    expect(deliveredCard.container.querySelector('.agent-tool-card-output')?.textContent).toContain(
      '认知查询原文：林知晓北境密信。',
    );
    deliveredCard.unmount();

    // Ready-zero: candidates > 0 但 deliveredHitCount === 0 → 绝不声称已采用 SDK 命中。
    const readyZeroCard = render(
      <AgentToolCard
        result={{
          toolName: 'query_world_state',
          output: '世界状态本地读取原文。',
          metadata: {
            narrativeReadUsage: {
              version: 1,
              kind: 'world',
              status: 'available',
              scope: sampleScope,
              actualTime: 'qualified',
              sdk: {
                state: 'ready',
                candidates: { multipath: 5, neighbors: 2 },
                deliveredHitCount: 0,
              },
              gaps: [],
            },
          },
        }}
      />,
    );
    fireEvent.click(
      readyZeroCard.container.querySelector('.agent-tool-card-header') as HTMLElement,
    );
    expect(readyZeroCard.container.textContent).toContain(
      'SDK 就绪但未交付任何命中（已交付 0；候选多路径 5 / 邻域 2 不计入已采用证据）',
    );
    // 未提供 sourceCount / assertionCount 时显「未测定」而非 0。
    expect(readyZeroCard.container.textContent).toContain('来源 未测定');
    expect(readyZeroCard.container.textContent).toContain('断言 未测定');
    readyZeroCard.unmount();
  });

  it('partial / unavailable / gaps / story unverified 诚实呈现，不伪造全绿核验勾', () => {
    const partialStoryCard = render(
      <AgentToolCard
        result={{
          toolName: 'query_story',
          output: '故事检索部分结果原文。',
          metadata: {
            ok: true,
            narrativeReadUsage: {
              version: 1,
              kind: 'story',
              status: 'partial',
              scope: sampleScope,
              actualTime: 'unverified',
              sdk: {
                state: 'index-required',
                reason: 'manifest-stale',
              },
              gaps: ['chapter-12-summary-missing', 'sdk-index-stale'],
            },
          },
        }}
      />,
    );
    expect(
      partialStoryCard.container.querySelector('.agent-tool-card--narrative-partial'),
    ).not.toBeNull();
    expect(
      partialStoryCard.container.querySelector('.agent-tool-card-status--partial'),
    ).not.toBeNull();
    fireEvent.click(
      partialStoryCard.container.querySelector('.agent-tool-card-header') as HTMLElement,
    );
    expect(partialStoryCard.container.textContent).toContain('故事读取 · 部分可用');
    expect(partialStoryCard.container.textContent).toContain('SDK 需先构建索引');
    expect(partialStoryCard.container.textContent).toContain(
      '即使已选定实际 T 坐标，故事读取仍保持时点未核验（unverified）',
    );
    expect(partialStoryCard.container.textContent).toContain('chapter-12-summary-missing');
    expect(partialStoryCard.container.textContent).toContain('sdk-index-stale');
    expect(
      partialStoryCard.container.querySelector('.agent-tool-card-output')?.textContent,
    ).toContain('故事检索部分结果原文。');
    partialStoryCard.unmount();
  });

  it('无 narrativeReadUsage 回执的叙事读取工具（如默认 Promise 作者参考路由或旧记录）保持中性未知态，不断言历史旧记录或已核验', () => {
    const messages: AgentMessage[] = [
      msg({ id: 'u-leg', role: 'user', content: '查 Promise 台账' }),
      msg({
        id: 't-leg',
        role: 'tool',
        toolResults: [
          { toolCallId: 'tc-leg', toolName: 'query_promise', output: '作者参考台账文本结果' },
        ],
      }),
      msg({ id: 'a-leg', role: 'assistant', content: '根据台账整理如下。' }),
    ];
    const { container } = render(
      <AgentMessages messages={messages} loading={false} error={null} />,
    );
    expect(container.querySelector('.agent-tool-card--narrative-legacy')).not.toBeNull();
    // 无绿色 check_circle 伪核验。
    expect(container.querySelector('.agent-tool-card-status')).toBeNull();
    // 轮次数据模型仍忠实记录 legacy，而消息流默认隐藏非故障轮次灰卡（Wave 15 降噪）
    const modelSummaries = deriveTurnNarrativeReadSummaries(messages, new Set(), false);
    expect(modelSummaries.get('a-leg')?.state).toBe('legacy');
    expect(container.querySelector('[data-testid="agent-narrative-turn-summary"]')).toBeNull();
  });

  it('sdk 缺省（如 readGuidanceRefusal 不可用或 query_story expand）显示中性「无 SDK 交付记录」，不谎称仅本地 NWM 或未调用 SDK', () => {
    const refusalCard = render(
      <AgentToolCard
        result={{
          toolName: 'query_story',
          output: '本次阅读范围尚未确定或依据已变化。',
          metadata: {
            ok: false,
            readContextStatus: 'unavailable',
            narrativeReadUsage: {
              version: 1,
              kind: 'story',
              status: 'unavailable',
              actualTime: 'unverified',
              gaps: ['read-context-unavailable'],
            },
          },
        }}
      />,
    );
    expect(
      refusalCard.container.querySelector('.agent-tool-card--narrative-unavailable'),
    ).not.toBeNull();
    expect(
      refusalCard.container.querySelector('.agent-tool-card-status--unavailable'),
    ).not.toBeNull();
    fireEvent.click(refusalCard.container.querySelector('.agent-tool-card-header') as HTMLElement);
    expect(refusalCard.container.textContent).toContain('故事读取 · 不可用');
    expect(refusalCard.container.textContent).toContain('无 SDK 交付记录');
    expect(refusalCard.container.textContent).not.toContain('仅本地 NWM');
    expect(refusalCard.container.textContent).not.toContain('未调用 SDK');
    refusalCard.unmount();
  });

  it('ready-zero + 0 来源/断言时不谎称「已使用叙事证据」；正常读取态在消息流默认隐藏统计胶囊墙', () => {
    const zeroReadMessages: AgentMessage[] = [
      msg({ id: 'u-zero', role: 'user', content: '查世界切片' }),
      msg({
        id: 't-zero',
        role: 'tool',
        toolResults: [
          {
            toolCallId: 'tc-z1',
            toolName: 'query_world_slice',
            output: '无匹配切片。',
            metadata: {
              narrativeReadUsage: {
                version: 1,
                kind: 'world',
                status: 'available',
                scope: sampleScope,
                actualTime: 'qualified',
                sdk: {
                  state: 'ready',
                  candidates: { multipath: 2, neighbors: 1 },
                  deliveredHitCount: 0,
                },
                sourceCount: 0,
                assertionCount: 0,
                gaps: [],
              },
            },
          },
        ],
      }),
      msg({ id: 'a-zero', role: 'assistant', content: '未查到对应切片。' }),
    ];
    const zeroModel = deriveTurnNarrativeReadSummaries(zeroReadMessages, new Set(), false).get(
      'a-zero',
    );
    expect(zeroModel?.state).toBe('used');
    expect(zeroModel?.evidenceDelivery).toBe('zero');
    const zeroRender = render(
      <AgentMessages messages={zeroReadMessages} loading={false} error={null} />,
    );
    expect(
      zeroRender.container.querySelector('[data-testid="agent-narrative-turn-summary"]'),
    ).toBeNull();
    zeroRender.unmount();

    // 同一轮两次读取（一次含计数 + 一次计数未测定）：汇总层保留跨读取计数与未测定标记，默认消息流不堆工程胶囊。
    const repeatedReadMessages: AgentMessage[] = [
      msg({ id: 'u-rep', role: 'user', content: '连续查两次世界与认知' }),
      msg({
        id: 't-rep',
        role: 'tool',
        toolResults: [
          {
            toolCallId: 'tc-r1',
            toolName: 'query_world_state',
            output: '世界读取 1',
            metadata: {
              narrativeReadUsage: {
                version: 1,
                kind: 'world',
                status: 'available',
                scope: sampleScope,
                actualTime: 'qualified',
                sdk: {
                  state: 'ready',
                  candidates: { multipath: 3, neighbors: 1 },
                  deliveredHitCount: 2,
                },
                sourceCount: 2,
                assertionCount: 3,
                gaps: [],
              },
            },
          },
          {
            toolCallId: 'tc-r2',
            toolName: 'build_world_snapshot',
            output: '快照读取 2',
            metadata: {
              narrativeReadUsage: {
                version: 1,
                kind: 'cognition',
                status: 'available',
                scope: sampleScope,
                actualTime: 'qualified',
                sdk: {
                  state: 'ready',
                  candidates: { multipath: 2, neighbors: 0 },
                  deliveredHitCount: 1,
                },
                gaps: [],
              },
            },
          },
        ],
      }),
      msg({ id: 'a-rep', role: 'assistant', content: '两次读取完成。' }),
    ];
    const repModel = deriveTurnNarrativeReadSummaries(repeatedReadMessages, new Set(), false).get(
      'a-rep',
    );
    expect(repModel?.sdkOverview).toMatchObject({ mode: 'ready-delivered', deliveredHitCount: 3 });
    expect(repModel?.establishedSources).toEqual({
      count: 2,
      hasUnestablished: true,
      anyEstablished: true,
    });
    expect(repModel?.establishedAssertions).toEqual({
      count: 3,
      hasUnestablished: true,
      anyEstablished: true,
    });
    const repRender = render(
      <AgentMessages messages={repeatedReadMessages} loading={false} error={null} />,
    );
    expect(
      repRender.container.querySelector('[data-testid="agent-narrative-turn-summary"]'),
    ).toBeNull();
    repRender.unmount();
  });

  it('轮次摘要：缺口态 InlineNotice 展开复用真实 recall 定位符 onOpenRecall；未读取轮隐藏灰卡；历史中断轮保持已中断', () => {
    const onOpenRecall = vi.fn();
    const multiTurnMessages: AgentMessage[] = [
      msg({ id: 'u1', role: 'user', content: '第一轮：查世界与关系（存在部分缺口）' }),
      msg({
        id: 'a1-call',
        role: 'assistant',
        content: '我先查一下。',
        toolCalls: [{ id: 'tc-w1', name: 'query_relations', arguments: '{}' }],
      }),
      msg({
        id: 't1',
        role: 'tool',
        toolResults: [
          {
            toolCallId: 'tc-w1',
            toolName: 'query_relations',
            output: '关系图谱返回 2 条断言。',
            metadata: {
              narrativeReadUsage: {
                version: 1,
                kind: 'relations',
                status: 'partial',
                scope: sampleScope,
                actualTime: 'qualified',
                sourceCount: 2,
                assertionCount: 2,
                gaps: ['relations-slice-partial'],
              },
            },
          },
        ],
      }),
      // 子代理工具消息不混入 leader 轮次摘要。
      msg({
        id: 'c1',
        role: 'tool',
        content: '[subagent:researcher-agent]',
        toolResults: [
          {
            toolCallId: 'tc-child',
            toolName: 'query_promise',
            output: 'Error: child failed',
          },
        ],
      }),
      msg({
        id: 'a1-final',
        nativeEntryId: '71',
        settledHistory: true,
        role: 'assistant',
        content: '第一轮最终回答。',
      }),
      msg({ id: 'u2', role: 'user', content: '第二轮：只闲聊不查库' }),
      msg({
        id: 'a2-final',
        role: 'assistant',
        content: '第二轮直接回答，未调用叙事读取。',
      }),
    ];

    const { container, rerender } = render(
      <AgentMessages
        messages={multiTurnMessages}
        loading={false}
        error={null}
        onOpenRecall={onOpenRecall}
      />,
    );
    const summaries = Array.from(
      container.querySelectorAll('[data-testid="agent-narrative-turn-summary"]'),
    );
    // 第一轮（partial 缺口）渲染 1 条 InlineNotice，第二轮（not-read）彻底隐藏灰卡。
    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.getAttribute('data-turn-read-state')).toBe('partial');
    expect(summaries[0]?.querySelector('.closure-inline-notice--warning')).not.toBeNull();
    expect(container.textContent).not.toContain('本轮未执行叙事读取');

    // 展开第一轮明细 → 有真实 nativeEntryId=71，点击触发 onOpenRecall('71')。
    const toggleBtn = summaries[0]?.querySelector(
      '.closure-inline-notice__actions button',
    ) as HTMLElement;
    fireEvent.click(toggleBtn);
    const recallBtn = summaries[0]?.querySelector(
      '.agent-narrative-turn-recall-btn',
    ) as HTMLElement;
    expect(recallBtn?.textContent).toContain('#71');
    fireEvent.click(recallBtn);
    expect(onOpenRecall).toHaveBeenCalledWith('71', expect.any(HTMLElement));

    // 场景 A：Turn 1 中断未完成 (build_world_snapshot)，Turn 2 正在运行且复用了 Turn 0 已完成的 toolCallId。
    useAppStore.setState({ activeSessionRunning: true } as any);
    const crossTurnLeakMessages: AgentMessage[] = [
      msg({ id: 'u0', role: 'user', content: '第零轮：已完成调用' }),
      msg({
        id: 'a0',
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'tc-reused', name: 'query_world_state', arguments: '{}' }],
      }),
      msg({
        id: 't0',
        role: 'tool',
        toolResults: [{ toolCallId: 'tc-reused', toolName: 'query_world_state', output: '结果0' }],
      }),
      msg({ id: 'a0-done', role: 'assistant', content: '第零轮完成。' }),
      msg({ id: 'u1-cancel', role: 'user', content: '第一轮：调用 build_world_snapshot 被中断' }),
      msg({
        id: 'a1-cancel',
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'tc-snap-canceled', name: 'build_world_snapshot', arguments: '{}' }],
      }),
      msg({ id: 'u2-running', role: 'user', content: '第二轮：正在运行且复用 tc-reused' }),
      msg({
        id: 'a2-running',
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'tc-reused', name: 'build_world_snapshot', arguments: '{}' }],
      }),
    ];
    // 数据模型层：Turn 1 保持 unavailable（已中断），Turn 2 保持 reading
    const runningMap = deriveTurnNarrativeReadSummaries(crossTurnLeakMessages, new Set(), true);
    expect(runningMap.get('a1-cancel')?.state).toBe('unavailable');
    expect(runningMap.get('a2-running')?.state).toBe('reading');

    rerender(<AgentMessages messages={crossTurnLeakMessages} loading={true} error={null} />);
    const turnSummaries = Array.from(
      container.querySelectorAll('[data-testid="agent-narrative-turn-summary"]'),
    );
    // 视图层仅渲染 Turn 1 的缺口告警（Turn 0 legacy 与 Turn 2 reading 保持安静）
    expect(turnSummaries).toHaveLength(1);
    expect(turnSummaries[0]?.getAttribute('data-turn-read-state')).toBe('unavailable');
    expect(turnSummaries[0]?.textContent).toContain('已中断未完成');

    // 会话停止且 Turn 2 的 tc-reused 仍无本轮结果 → 变为 unavailable（已中断），视图层两轮中断均显式告警。
    useAppStore.setState({ activeSessionRunning: false } as any);
    rerender(<AgentMessages messages={crossTurnLeakMessages} loading={false} error={null} />);
    const settledSummaries = Array.from(
      container.querySelectorAll('[data-testid="agent-narrative-turn-summary"]'),
    );
    expect(settledSummaries).toHaveLength(2);
    expect(settledSummaries[1]?.getAttribute('data-turn-read-state')).toBe('unavailable');
    expect(settledSummaries[1]?.textContent).toContain('已中断未完成');
  });
});

describe('PiDurable <harness> 外壳剥离、错误态识别与中止摘要本地化（Wave 13 Bug C）', () => {
  const tZh = (key: string, vars?: Record<string, string | number>) =>
    translate('zh-CN', key, vars);
  const tEn = (key: string, vars?: Record<string, string | number>) =>
    translate('en-US', key, vars);

  it('stripToolOutputHarnessShell 与 extractToolOutputFirstLine 正确剥离多行 <harness> 与 [error|warn|info]', () => {
    const abortedRaw = '<harness>\n[error] Tool ask_author was aborted\n</harness>';
    expect(stripToolOutputHarnessShell(abortedRaw)).toBe('[error] Tool ask_author was aborted');
    expect(extractToolOutputFirstLine(abortedRaw)).toBe('Tool ask_author was aborted');

    expect(
      stripToolOutputHarnessShell(
        '<harness>\r\n[error] Tool write_file is not available\r\n</harness>',
      ),
    ).toBe('[error] Tool write_file is not available');
    expect(
      extractToolOutputFirstLine('<harness>\n[error]\nTool ask_author was aborted\n</harness>'),
    ).toBe('Tool ask_author was aborted');
    expect(
      extractToolOutputFirstLine('<harness>\n[warn] Output truncated to its beginning\n</harness>'),
    ).toBe('Output truncated to its beginning');
    expect(extractToolOutputFirstLine('<harness>\n[info] Context note\n</harness>')).toBe(
      'Context note',
    );
    expect(
      stripToolOutputHarnessShell('正文片段<harness>\n[warn] Output truncated\n</harness>'),
    ).toBe('正文片段\n[warn] Output truncated');
    expect(stripToolOutputHarnessShell('<harness>\n</harness>')).toBe('');
    expect(extractToolOutputFirstLine('<harness>\n</harness>')).toBe('');
    expect(stripToolOutputHarnessShell('普通正文输出')).toBe('普通正文输出');
  });

  it('isToolErrorOutput 识别 <harness>\\n[error] 与 [error] 开头，且不误判 [warn]/[info] 或尾随截断提示', () => {
    expect(isToolErrorOutput('<harness>\n[error] Tool ask_author was aborted\n</harness>')).toBe(
      true,
    );
    expect(
      isToolErrorOutput('<harness>\r\n[error] Tool write_file is not available\r\n</harness>'),
    ).toBe(true);
    expect(isToolErrorOutput('[error] Tool ask_author was aborted')).toBe(true);
    expect(isToolErrorOutput('  [ERROR]: unexpected failure')).toBe(true);
    expect(isToolErrorOutput('<harness>\nError: harness failure\n</harness>')).toBe(true);

    expect(
      isToolErrorOutput('<harness>\n[warn] Output truncated to its beginning\n</harness>'),
    ).toBe(false);
    expect(isToolErrorOutput('<harness>\n[info] Diagnostic notice\n</harness>')).toBe(false);
    expect(isToolErrorOutput('正常返回的正文<harness>\n[warn] Output truncated\n</harness>')).toBe(
      false,
    );
    expect(isToolErrorOutput('[errors] 3 items found')).toBe(false);
  });

  it('humanizeToolErrorSlug 与 toolSummary 将 Tool ask_author / 通用 Tool <name> was aborted 本地化且绝不裸露 <harness>', () => {
    const askAborted = '<harness>\n[error] Tool ask_author was aborted\n</harness>';
    const genericAborted = '<harness>\n[error] Tool read_chapters was aborted\n</harness>';
    expect(humanizeToolErrorSlug(askAborted)).toBe('Tool ask_author was aborted');
    expect(toolSummary({ toolName: 'ask_author', output: askAborted }, tZh)).toBe('提问等待已中止');
    for (const [toolName, output, t, expected] of [
      ['ask_author', askAborted, tEn, 'Author prompt aborted'],
      ['read_chapters', genericAborted, tZh, '工具调用已中止'],
      ['read_chapters', genericAborted, tEn, 'Tool call aborted'],
      ['ask_author', '<harness>\n</harness>', tZh, undefined],
    ] as const) {
      expect(toolSummary({ toolName, output }, t)).toBe(expected);
    }
  });

  it('AgentMessages + TurnTrace 渲染中止的 ask_author 工具卡为错误态、显示自然摘要，且展开正文零 <harness> 裸露', () => {
    const abortedAskTurn: AgentMessage[] = [
      msg({ id: 'u-ask', role: 'user', content: '请帮我确认路线' }),
      msg({
        id: 'a-ask',
        role: 'assistant',
        content: '先向你确认一个关键选择。',
        toolCalls: [
          { id: 'tc-ask-1', name: 'ask_author', arguments: '{"question":"选择哪条路线？"}' },
        ],
      }),
      msg({
        id: 't-ask',
        role: 'tool',
        toolResults: [
          {
            toolCallId: 'tc-ask-1',
            toolName: 'ask_author',
            output: '<harness>\n[error] Tool ask_author was aborted\n</harness>',
          },
        ],
      }),
    ];

    const { container } = render(
      <AgentMessages messages={abortedAskTurn} loading={false} error={null} />,
    );

    const stepEl = container.querySelector('.agent-trace-step--error');
    expect(stepEl).not.toBeNull();
    expect(container.querySelector('.agent-tool-card--error')).not.toBeNull();
    expect(container.querySelector('.agent-tool-card-summary')?.textContent).toBe('提问等待已中止');
    expect(container.textContent).not.toContain('<harness>');
    expect(container.textContent).not.toContain('</harness>');

    // 展开正文也剥离 <harness> 外壳，同时保留错误诊断文本
    fireEvent.click(container.querySelector('.agent-trace-toggle') as HTMLElement);
    const bodyOutput = container.querySelector('.agent-tool-card-output')?.textContent ?? '';
    expect(bodyOutput).toContain('[error] Tool ask_author was aborted');
    expect(bodyOutput).not.toContain('<harness>');
    expect(bodyOutput).not.toContain('</harness>');
  });

  it('BUG B-B1: 展开 workbench-chapter-recovery 本地化错误且不裸露英文slug', () => {
    const raw = 'Chapter chain failed: native-chapter-operation:checkpoint-original-unavailable';
    const { container } = render(
      <AgentToolCard
        result={{
          toolName: 'write_chapter',
          output: raw,
          metadata: { type: 'workbench-chapter-recovery', reason: raw },
        }}
      />,
    );
    fireEvent.click(container.querySelector('.agent-tool-card-header') as HTMLElement);
    const out = container.querySelector('.agent-tool-card-output')?.textContent ?? '';
    expect(out).toBe(tZh('agent.errorNativeChapter'));
    expect(out).not.toMatch(/Chapter chain failed|native-chapter-operation/i);
  });
});
