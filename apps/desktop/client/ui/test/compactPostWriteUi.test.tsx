// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CHAIN_COMPACT_NODE_ORDER,
  CHAIN_NODE_ORDER,
  isCompactChainObserved,
  resolveChainNodeOrder,
  resolveObservedChainPostWriteMode,
  type ChainRunState,
} from '../src/shared/store/chainStreamBuffer';
import type { ChainTimelineState, TimelineNodeEntry } from '../src/shared/store/chainTimeline';
import { projectOutcomeRows, projectTimelineFeed } from '../src/features/writing/chainTimelineView';
import { ChainRunMetaBar, ChainTimelineFeed } from '../src/features/writing/ChainTimeline';
import { ChainOutcome } from '../src/features/writing/ChainOutcome';
import { ChainRunCard } from '../src/features/agent-panel/ChainRunCard';
import { WorkbenchTaskCapsule } from '../src/features/agent-panel/WorkbenchTaskCapsule';
import {
  formatInterruptedWorkDetail,
  humanizeChainNodeId,
  sanitizeNodeIdsInDetail,
} from '../src/features/agent-panel/interruptedWorkFormat';
import { translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';

const BACKBONE_9 = CHAIN_COMPACT_NODE_ORDER.slice(0, 9);

function entry(nodeId: string, over: Partial<TimelineNodeEntry> = {}): TimelineNodeEntry {
  return {
    nodeId,
    seq: -1,
    status: 'done',
    tools: [],
    reasoning: [],
    at: 1_700_000_000_000,
    ...over,
  };
}

function runOf(over: Partial<ChainRunState> = {}): ChainRunState {
  return {
    sessionId: 'sess-compact',
    status: 'running',
    completedNodes: [],
    currentNodeId: null,
    errorNodeId: null,
    streamNodeId: null,
    streamRole: null,
    streamPhase: null,
    streamText: '',
    streaming: false,
    updatedAt: 1_700_000_060_000,
    ...over,
  };
}

const initialStore = useAppStore.getState();

beforeEach(() => {
  cleanup();
  useAppStore.setState(initialStore, true);
  useAppStore.setState({
    resolvedLocale: 'zh-CN',
    currentProject: { projectId: 'p1', name: 'P1', path: '/proj/compact', type: 'novel' } as never,
    agentSessionId: 'sess-compact',
    agentMessages: [],
    agentSessions: [],
    activeSessionRunning: false,
    chainRunBySession: {},
    chainRunAnchorByProject: {},
    chainTimelineBySession: {},
    pausedReviewBySession: {},
    pendingPatchBySession: {},
    novelChapters: [],
  } as never);
  (window as unknown as { closureDesktop?: Record<string, unknown> }).closureDesktop = {};
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('精简写后链（compact_budgeted）单源判定与时间线无幽灵灰预览', () => {
  it('isCompactChainObserved / resolveChainNodeOrder / resolveObservedChainPostWriteMode 边界判定', () => {
    expect(CHAIN_COMPACT_NODE_ORDER).toHaveLength(11);
    expect(CHAIN_NODE_ORDER).toHaveLength(23);

    expect(isCompactChainObserved(['route-agent', 'post-write-extract'])).toBe(true);
    expect(isCompactChainObserved(['post-write-settle'])).toBe(true);
    expect(isCompactChainObserved(['brief-compiler-node'], 11)).toBe(true);
    expect(isCompactChainObserved(['world-extractor-physical'], 11)).toBe(false);
    expect(isCompactChainObserved(['brief-compiler-node'], 23)).toBe(false);

    expect(resolveChainNodeOrder(['post-write-extract'])).toBe(CHAIN_COMPACT_NODE_ORDER);
    expect(resolveChainNodeOrder(['brief-compiler-node'])).toBe(CHAIN_NODE_ORDER);

    expect(resolveObservedChainPostWriteMode(['post-write-extract'])).toBe('compact');
    expect(resolveObservedChainPostWriteMode(['brief-compiler-node'], 11)).toBe('compact');
    expect(resolveObservedChainPostWriteMode(['world-extractor-physical'])).toBe('full');
    expect(
      resolveObservedChainPostWriteMode(['brief-compiler-node', 'draft-writer-agent']),
    ).toBeNull();
  });

  it('精简链时间线提取段仅含 2 个精简节点，无 14 个全量链幽灵灰预览', () => {
    const entries: TimelineNodeEntry[] = [
      ...BACKBONE_9.slice(0, 8).map((id) => entry(id)),
      entry('route-agent', {
        summary: { kind: 'route-decision', decision: 'accept', reason: 'ok' },
      }),
      entry('post-write-extract', {
        status: 'running',
        summary: { kind: 'line', line: '精简写后提取：1 次模型调用（auto-with-budget）' },
      }),
    ];

    const blocks = projectTimelineFeed(entries);
    const extractBlock = blocks[2];
    expect(extractBlock?.kind).toBe('plain');
    if (extractBlock?.kind !== 'plain') throw new Error('unreachable');
    expect(extractBlock.entries.map((e) => e.nodeId)).toEqual(['post-write-extract']);
    expect(extractBlock.pendingNodeIds).toEqual(['post-write-settle']);

    const { container } = render(
      <ChainTimelineFeed
        timeline={{ sessionId: 'sess-compact', entries, updatedAt: 1_700_000_010_000 }}
        run={runOf({
          completedNodes: [...BACKBONE_9],
          currentNodeId: 'post-write-extract',
          totalNodeCount: 11,
        })}
      />,
    );
    const pendingIds = Array.from(container.querySelectorAll('.writing-node--pending')).map((el) =>
      el.getAttribute('data-node-id'),
    );
    expect(pendingIds).toEqual(['post-write-settle']);
    expect(container.querySelector('[data-node-id="world-extractor-physical"]')).toBeNull();
  });

  it('ChainRunMetaBar 在精简链/全量提取段展示对应同步模式轻徽章，未进入提取段不提前误标', () => {
    const preExtract = render(
      <ChainRunMetaBar
        run={runOf({ currentNodeId: 'draft-writer-agent' })}
        timeline={{
          sessionId: 'sess-compact',
          entries: [entry('draft-writer-agent')],
          updatedAt: 1,
        }}
        chapterTitle="第 1 章"
        modelChip={null}
      />,
    );
    expect(preExtract.container.querySelector('[data-chain-sync-mode]')).toBeNull();
    preExtract.unmount();

    const compactView = render(
      <ChainRunMetaBar
        run={runOf({ currentNodeId: 'post-write-extract', totalNodeCount: 11 })}
        timeline={{
          sessionId: 'sess-compact',
          entries: [entry('post-write-extract')],
          updatedAt: 1,
        }}
        chapterTitle="第 2 章"
        modelChip={null}
      />,
    );
    const compactBadge = compactView.container.querySelector('[data-chain-sync-mode="compact"]');
    expect(compactBadge?.textContent).toBe('精简同步 · 11 步');
    compactView.unmount();

    const fullView = render(
      <ChainRunMetaBar
        run={runOf({ currentNodeId: 'world-extractor-physical' })}
        timeline={{
          sessionId: 'sess-compact',
          entries: [entry('world-extractor-physical')],
          updatedAt: 1,
        }}
        chapterTitle="第 3 章"
        modelChip={null}
      />,
    );
    const fullBadge = fullView.container.querySelector('[data-chain-sync-mode="full"]');
    expect(fullBadge?.textContent).toBe('完整同步 · 23 步');
  });
});

describe('ChainOutcome 终态产物区精简链落盘摘要', () => {
  it('呈现 post-write-extract / post-write-settle 的 line 帧摘要并遵循缺不造数', () => {
    const entries: TimelineNodeEntry[] = [
      entry('post-write-extract', {
        summary: { kind: 'line', line: '精简写后提取：1 次模型调用（auto-with-budget）' },
      }),
      entry('post-write-settle', {
        summary: { kind: 'line', line: '精简写后结算：完成（auto-with-budget · t=4）' },
      }),
    ];
    const rows = projectOutcomeRows({ entries, novelChapters: [] });
    expect(rows.notes).toEqual([
      { metric: 'compactExtract', line: '精简写后提取：1 次模型调用（auto-with-budget）' },
      { metric: 'compactSettle', line: '精简写后结算：完成（auto-with-budget · t=4）' },
    ]);

    const timeline: ChainTimelineState = {
      sessionId: 'sess-compact',
      entries,
      updatedAt: 1_700_000_050_000,
    };
    const { container, unmount } = render(
      <ChainOutcome
        sessionId="sess-compact"
        run={runOf({ status: 'completed', completedNodes: [...CHAIN_COMPACT_NODE_ORDER] })}
        timeline={timeline}
      />,
    );
    const extractItem = container.querySelector('[data-disk-metric="compactExtract"]');
    const settleItem = container.querySelector('[data-disk-metric="compactSettle"]');
    expect(extractItem?.textContent).toContain('精简提取');
    expect(extractItem?.textContent).toContain('精简写后提取：1 次模型调用');
    expect(settleItem?.textContent).toContain('精简结算');
    expect(settleItem?.textContent).toContain('精简写后结算：完成');
    unmount();

    // 缺失帧不造数
    const sparse = projectOutcomeRows({
      entries: [entry('post-write-extract', { summary: undefined })],
      novelChapters: [],
    });
    expect(sparse.notes).toEqual([]);
  });
});

describe('ChainRunCard 与 WorkbenchTaskCapsule 精简链 11 步分母与模式徽章', () => {
  it('ChainRunCard 精简链精确显示 11/11（不失真为 11/25）并展示精简同步轻徽章', () => {
    const { container } = render(
      <ChainRunCard
        run={runOf({
          status: 'running',
          completedNodes: [...CHAIN_COMPACT_NODE_ORDER],
          currentNodeId: 'post-write-settle',
          totalNodeCount: 11,
        })}
      />,
    );
    const summary = container.querySelector('.chain-run-card-summary');
    expect(summary?.textContent).toContain('11/11');
    expect(summary?.textContent).not.toContain('11/25');
    expect(container.querySelector('[data-chain-sync-mode="compact"]')?.textContent).toBe(
      '精简同步 · 11 步',
    );
    expect(container.querySelectorAll('.chain-run-card-step')).toHaveLength(11);
  });

  it('WorkbenchTaskCapsule 精简链步数分母精确为 11（显示 11/11）', () => {
    useAppStore.setState({
      chainRunBySession: {
        'sess-compact': runOf({
          status: 'running',
          completedNodes: [...CHAIN_COMPACT_NODE_ORDER],
          currentNodeId: 'post-write-settle',
          totalNodeCount: 11,
        }),
      },
      chainRunAnchorByProject: { '/proj/compact': 'sess-compact' },
    } as never);

    const { container } = render(
      <WorkbenchTaskCapsule locale="zh-CN" onInspectChild={vi.fn()} onShowAll={vi.fn()} />,
    );
    const trigger = container.querySelector('.wb-task-capsule') as HTMLButtonElement;
    expect(trigger).not.toBeNull();
    fireEvent.click(trigger);

    const popover = document.querySelector('.wb-task-pop');
    expect(popover?.textContent).toContain('第 11/11 步');
    expect(popover?.textContent).not.toContain('11/23');
    expect(popover?.textContent).not.toContain('11/25');
  });
});

describe('interruptedWorkFormat 精简写后节点本地化净化（零裸 ID 泄漏）', () => {
  it('zh-CN 与 en-US 下正确本地化 post-write-extract / post-write-settle 并净化自由文本', () => {
    const zhT = (key: string, vars?: Record<string, string | number>) =>
      translate('zh-CN', key, vars);
    const enT = (key: string, vars?: Record<string, string | number>) =>
      translate('en-US', key, vars);

    expect(humanizeChainNodeId('post-write-extract', zhT)).toBe('精简写后提取');
    expect(humanizeChainNodeId('post-write-settle', zhT)).toBe('精简写后结算');
    expect(humanizeChainNodeId('post-write-extract', enT)).toBe('Compact post-write extract');
    expect(humanizeChainNodeId('post-write-settle', enT)).toBe('Compact post-write settle');

    const sanitizedZh = sanitizeNodeIdsInDetail(
      '精简链在 post-write-extract 阶段超时，未进入 post-write-settle',
      zhT,
    );
    expect(sanitizedZh).toContain('精简写后提取');
    expect(sanitizedZh).toContain('精简写后结算');
    expect(sanitizedZh).not.toContain('post-write-extract');
    expect(sanitizedZh).not.toContain('post-write-settle');

    const formattedItem = formatInterruptedWorkDetail(
      {
        id: 'chain:compact-1',
        kind: 'chapter-chain',
        title: '写章流水线 · 第 5 章',
        status: 'error',
        completedNodeCount: 9,
        totalNodeCount: 11,
        failedNodeId: 'post-write-extract',
        updatedAt: 1,
      },
      zhT,
    );
    expect(formattedItem).toContain('9/11');
    expect(formattedItem).toContain('精简写后提取');
    expect(formattedItem).not.toContain('post-write-extract');
  });

  it('renders tool rows and count summary on non-writer nodes such as multi-review-agent', () => {
    const entries = [
      entry('multi-review-agent', {
        status: 'running',
        tools: [
          {
            nodeId: 'multi-review-agent',
            toolName: 'read_chapters',
            inputSummary: 'ch01',
            resultCount: 2,
            status: 'ok',
          },
        ],
      }),
    ];
    const { container } = render(
      <ChainTimelineFeed
        timeline={{ entries, runEnded: false }}
        run={{
          sessionId: 's-review',
          status: 'running',
          completedNodes: [],
          currentNodeId: 'multi-review-agent',
          errorNodeId: null,
          streamNodeId: null,
          streamRole: null,
          streamPhase: null,
          streamText: '',
          streaming: false,
          updatedAt: 1_700_000_001_000,
        }}
      />,
    );
    const reviewNode = container.querySelector(
      '[data-node-id="multi-review-agent"]',
    ) as HTMLElement;
    expect(reviewNode.querySelectorAll('.writing-tool-row')).toHaveLength(1);
    expect(reviewNode.querySelector('.writing-fold-summary-text')?.textContent).toContain('1');
  });
});
