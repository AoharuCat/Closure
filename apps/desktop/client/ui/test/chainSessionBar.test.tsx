/**
 * 09-13 子3 W6（design §1.2/§6.1）：多会话条测试。
 *
 * 覆盖：
 * - chip 列表 = `chainRunBySession` 全键 × 项目归属过滤（模块级 sessionProjectPaths——
 *   rememberSessionProject 登记；归属未知 / 他项目会话排除——chainRunAnchorByProject
 *   每项目只存最新 sid 不能当全集，design §1.2）。
 * - chip 四态（running 呼吸 / paused 待审 / completed / aborted）+ **badge 判据 =
 *   `status==='paused'`**——paused 但无 pausedReview 条目（escalate/stub 链，F5 连带）
 *   也计待审；主标签 = pausedReview.chapterId 查表命中 → 章号键，缺省 fallback「写章链」。
 * - 当前观察链高亮（data-chain-active / aria-pressed——CR-15 tablist 半实现降级为 group+pressed）
 *   + 点 chip = setSelectedChainSessionId 切观察目标（组件零相位写入——相位切换归 W5 相位机
 *   沿效应器）。
 * - 无 chip（本项目无链 / 无项目）→ 整条不渲染。
 *
 * 谱：writingPage.test.tsx（真实 useAppStore + 两步落种 + i18n mock t=键名，断言走 data 锚）。
 */
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/shared/i18n/useI18n', () => ({
  useI18n: (locale: string) => ({
    t: (key: string) => key,
    tOr: (key: string) => key,
    tArray: () => [],
    ready: true,
  }),
  translate: (locale: string, key: string) => key,
  detectSystemLocale: () => 'zh-CN',
  availableLocales: ['zh-CN', 'en-US'],
}));

import { ChainSessionBar } from '../src/features/writing/ChainSessionBar';
import {
  formatObservedChainChapterTitle,
  resolveChainChapterInfo,
} from '../src/features/writing/writingDirectorTypes';
import { useAppStore } from '../src/shared/store/appStore';
import { useChapterReviewStore } from '../src/shared/store/chapterReviewStore';
import { __clearAgentEventTracks, rememberSessionProject } from '../src/shared/store/agentEvents';

const RUN_BASE = {
  completedNodes: [],
  currentNodeId: null,
  errorNodeId: null,
  streamNodeId: null,
  streamRole: null,
  streamPhase: null,
  streamText: '',
  streaming: false,
};

const CHAPTERS = [
  { id: 'ch-9', title: '雨夜来客', sortOrder: 8, status: 'final', sections: [] },
  { id: 'ch-12', title: '雨夜追凶', sortOrder: 11, status: 'draft', sections: [] },
];

/** 两步落种（projectSubscription reset 先行——writingPage.test.tsx 同谱）。 */
function seedState(overrides: Record<string, unknown> = {}) {
  const { pausedReviewBySession, ...appOverrides } = overrides;
  useAppStore.setState({
    currentProject: { projectId: 'p1', name: 'P1', path: '/proj-1', type: 'novel' },
    resolvedLocale: 'zh-CN',
  } as any);
  useAppStore.setState({ mainView: 'page', ...appOverrides } as any);
  if (pausedReviewBySession !== undefined) {
    useChapterReviewStore.setState({
      pausedReviewBySession: pausedReviewBySession as any,
    });
  }
}

beforeEach(() => {
  localStorage.clear();
  __clearAgentEventTracks();
  useChapterReviewStore.setState({
    pausedReviewBySession: {},
    reviewResumingBySession: {},
    reviewResumeErrorBySession: {},
  });
});

afterEach(() => {
  cleanup();
  useChapterReviewStore.setState({
    pausedReviewBySession: {},
    reviewResumingBySession: {},
    reviewResumeErrorBySession: {},
  });
  useAppStore.setState({
    currentProject: null,
    novelChapters: [],
    chainRunBySession: {},
    chainRunAnchorByProject: {},
    selectedChainSessionId: null,
  } as any);
  __clearAgentEventTracks();
});

describe('chip 列表 = 全键 × 项目归属过滤（design §1.2/§6.1）', () => {
  it('本项目会话全列 chip；他项目 / 归属未知会话排除；updatedAt 降序（最近链在前）', () => {
    rememberSessionProject('c-old', '/proj-1');
    rememberSessionProject('c-new', '/proj-1');
    rememberSessionProject('c-other', '/other-proj');
    seedState({
      chainRunBySession: {
        'c-old': { ...RUN_BASE, sessionId: 'c-old', status: 'completed', updatedAt: 100 },
        'c-new': { ...RUN_BASE, sessionId: 'c-new', status: 'running', updatedAt: 200 },
        'c-other': { ...RUN_BASE, sessionId: 'c-other', status: 'running', updatedAt: 300 },
        'c-unknown': { ...RUN_BASE, sessionId: 'c-unknown', status: 'running', updatedAt: 400 },
      },
    });

    const { container } = render(<ChainSessionBar observedChainId="c-new" />);
    const chips = container.querySelectorAll('.writing-chain-chip');
    expect(chips).toHaveLength(2); // 他项目 + 归属未知排除
    expect(chips[0].getAttribute('data-chain-status')).toBe('running'); // updatedAt 200 > 100
    expect(chips[1].getAttribute('data-chain-status')).toBe('completed');
  });

  it('无本项目链 / 无 currentProject → 整条不渲染（无物可切）', () => {
    seedState({ chainRunBySession: {} });
    const empty = render(<ChainSessionBar observedChainId={null} />);
    expect(empty.container.querySelector('[data-writing-chainbar]')).toBeNull();
    empty.unmount();

    rememberSessionProject('c-1', '/proj-1');
    useAppStore.setState({
      currentProject: null,
      chainRunBySession: {
        'c-1': { ...RUN_BASE, sessionId: 'c-1', status: 'running', updatedAt: 1 },
      },
    } as any);
    const noProject = render(<ChainSessionBar observedChainId={null} />);
    expect(noProject.container.querySelector('[data-writing-chainbar]')).toBeNull();
  });
});

describe('badge 判据 = status paused（非 pausedReview 存在——escalate/stub 链也计）', () => {
  it('paused 无 pausedReview 条目 → badge 仍在 + fallback 主标签', () => {
    rememberSessionProject('c-esc', '/proj-1');
    seedState({
      chainRunBySession: {
        'c-esc': { ...RUN_BASE, sessionId: 'c-esc', status: 'paused', updatedAt: 1 },
      },
      pausedReviewBySession: {}, // escalate-pause 不产 pausedReview（F5）
    });

    const { container } = render(<ChainSessionBar observedChainId={null} />);
    const chip = container.querySelector('.writing-chain-chip') as HTMLElement;
    expect(chip.getAttribute('data-chain-status')).toBe('paused');
    expect(chip.querySelector('.writing-chain-chip-badge')?.textContent).toBe('writing.chip.badge');
    // 章号不可判（无 pausedReview.chapterId）→ fallback「写章链」。
    expect(chip.querySelector('.writing-chain-chip-label')?.textContent).toBe(
      'writing.run.fallbackTitle',
    );
  });

  it('paused + pausedReview.chapterId 命中 → 章号主标签；completed 无 badge 显状态文案', () => {
    rememberSessionProject('c-paused', '/proj-1');
    rememberSessionProject('c-done', '/proj-1');
    seedState({
      novelChapters: CHAPTERS,
      chainRunBySession: {
        'c-paused': { ...RUN_BASE, sessionId: 'c-paused', status: 'paused', updatedAt: 1 },
        'c-done': { ...RUN_BASE, sessionId: 'c-done', status: 'completed', updatedAt: 2 },
      },
      pausedReviewBySession: {
        'c-paused': { type: 'chapter_review', stage: 'final', chapterId: 'ch-12' } as any,
      },
    });

    const { container } = render(<ChainSessionBar observedChainId="c-paused" />);
    const chips = container.querySelectorAll('.writing-chain-chip');
    const pausedChip = chips[1]; // updatedAt 2 的 completed 在前
    const doneChip = chips[0];
    expect(pausedChip.querySelector('.writing-chain-chip-label')?.textContent).toBe(
      'writing.run.chapter',
    );
    expect(doneChip.querySelector('.writing-chain-chip-badge')).toBeNull();
    expect(doneChip.querySelector('.writing-chain-chip-state')?.textContent).toBe(
      'writing.run.status.completed',
    );
  });

  it('pausedReview.chapterId 未命中章表（stub/挂起）→ fallback 标签（弱承诺不造数）', () => {
    rememberSessionProject('c-1', '/proj-1');
    seedState({
      novelChapters: CHAPTERS,
      chainRunBySession: {
        'c-1': { ...RUN_BASE, sessionId: 'c-1', status: 'paused', updatedAt: 1 },
      },
      pausedReviewBySession: {
        'c-1': { type: 'chapter_review', stage: 'draft', chapterId: 'ch-nope' } as any,
      },
    });

    const { container } = render(<ChainSessionBar observedChainId="c-1" />);
    const chip = container.querySelector('.writing-chain-chip') as HTMLElement;
    expect(chip.querySelector('.writing-chain-chip-label')?.textContent).toBe(
      'writing.run.fallbackTitle',
    );
  });
});

describe('观察切换（点 chip = setSelectedChainSessionId）', () => {
  it('当前观察链高亮（data-chain-active / aria-pressed——CR-15 tablist 半实现降级为 group+pressed）；点他链 chip 写显式选择', () => {
    rememberSessionProject('c-a', '/proj-1');
    rememberSessionProject('c-b', '/proj-1');
    seedState({
      chainRunBySession: {
        'c-a': { ...RUN_BASE, sessionId: 'c-a', status: 'running', updatedAt: 2 },
        'c-b': { ...RUN_BASE, sessionId: 'c-b', status: 'paused', updatedAt: 1 },
      },
    });

    const { container } = render(<ChainSessionBar observedChainId="c-a" />);
    const chips = container.querySelectorAll('.writing-chain-chip');
    expect(chips[0].getAttribute('data-chain-active')).toBe('true');
    expect(chips[0].getAttribute('aria-pressed')).toBe('true');
    expect(chips[1].getAttribute('data-chain-active')).toBe('false');
    expect(chips[1].getAttribute('aria-pressed')).toBe('false');
    // tablist 半实现已退役：容器 role=group、chip 无 tab 角色（误导读屏为标签页控件）。
    expect(container.querySelector('[role="tablist"]')).toBeNull();
    expect(container.querySelector('[role="group"]')).not.toBeNull();
    expect(container.querySelector('[role="tab"]')).toBeNull();

    fireEvent.click(chips[1]);
    expect(useAppStore.getState().selectedChainSessionId).toBe('c-b');
  });

  it('Fix Wave #14：多个无章号终结会话（error + aborted）收敛去重，避免顶部并排出现双「写章链」矛盾徽章', () => {
    rememberSessionProject('c-err', '/proj-1');
    rememberSessionProject('c-abt', '/proj-1');
    seedState({
      chainRunBySession: {
        'c-err': { ...RUN_BASE, sessionId: 'c-err', status: 'error', updatedAt: 100 },
        'c-abt': { ...RUN_BASE, sessionId: 'c-abt', status: 'aborted', updatedAt: 200 },
      },
    });

    const observed = render(<ChainSessionBar observedChainId="c-err" />);
    const observedChips = observed.container.querySelectorAll('.writing-chain-chip');
    expect(observedChips).toHaveLength(1);
    expect(observedChips[0].getAttribute('data-chain-status')).toBe('error');
    expect(
      observed.container.querySelector('[data-writing-chainbar]')?.getAttribute('data-chain-count'),
    ).toBe('1');
    observed.unmount();

    const unobserved = render(<ChainSessionBar observedChainId={null} />);
    const unobservedChips = unobserved.container.querySelectorAll('.writing-chain-chip');
    expect(unobservedChips).toHaveLength(1);
    expect(unobservedChips[0].getAttribute('data-chain-status')).toBe('aborted');
  });

  it('uses fixed startedAt instead of drifting updatedAt when disambiguating chain chips', () => {
    rememberSessionProject('c-1', '/proj-1');
    rememberSessionProject('c-2', '/proj-1');
    const started = new Date(2026, 11, 28, 2, 58, 0).getTime();
    const drifted = new Date(2026, 11, 28, 3, 20, 0).getTime();
    seedState({
      chainRunBySession: {
        'c-1': {
          ...RUN_BASE,
          sessionId: 'c-1',
          status: 'running',
          startedAt: started,
          updatedAt: drifted,
        },
        'c-2': {
          ...RUN_BASE,
          sessionId: 'c-2',
          status: 'completed',
          startedAt: started - 600_000,
          updatedAt: drifted - 600_000,
        },
      },
    });
    const { container } = render(<ChainSessionBar observedChainId="c-1" />);
    const text = container.textContent ?? '';
    expect(text).toContain('02:58');
    expect(text).not.toContain('03:20');
  });

  it('shows neutral preparing status on active chip when suppressStaleRun is true', () => {
    rememberSessionProject('c-abt', '/proj-1');
    seedState({
      chainRunBySession: {
        'c-abt': { ...RUN_BASE, sessionId: 'c-abt', status: 'aborted', updatedAt: 200 },
      },
    });
    const { container } = render(<ChainSessionBar observedChainId="c-abt" suppressStaleRun />);
    const chip = container.querySelector('.writing-chain-chip');
    expect(chip?.getAttribute('data-chain-status')).toBe('preparing');
    expect(chip?.textContent).toContain('agent.chainPreparing');
    expect(chip?.textContent).not.toContain('writing.run.status.aborted');
  });

  it('Run 30: resolves running/error/completed chapter info from timeline brief-card and deduplicates redundant chapter titles', () => {
    rememberSessionProject('c-run', '/proj-1');
    rememberSessionProject('c-err', '/proj-1');
    seedState({
      novelChapters: [
        { id: 'ch-10', title: '第10章', sortOrder: 9, status: 'draft', sections: [] },
        {
          id: 'ch-11',
          title: '不疼的手指',
          sortOrder: 10,
          status: 'draft',
          episodeRefs: ['ep-11'],
          sections: [],
        },
      ],
      creativeFields: {
        episode_outlines: [{ id: 'ep-11', index: 10, title: '不疼的手指' }],
      },
      chainRunBySession: {
        'c-run': { ...RUN_BASE, sessionId: 'c-run', status: 'running', updatedAt: 200 },
        'c-err': {
          ...RUN_BASE,
          sessionId: 'c-err',
          status: 'error',
          chapterId: 'ch-10',
          updatedAt: 100,
        },
      },
      chainTimelineBySession: {
        'c-run': {
          sessionId: 'c-run',
          entries: [
            {
              nodeId: 'brief-compiler-node',
              seq: 0,
              status: 'done',
              tools: [],
              reasoning: [],
              at: 100,
              summary: { kind: 'brief-card', brief: { episodeId: 'ep-11' } },
            },
          ],
          runEnded: false,
          updatedAt: 200,
        },
      },
    });
    const { container } = render(<ChainSessionBar observedChainId="c-run" />);
    const chips = container.querySelectorAll('.writing-chain-chip');
    expect(chips).toHaveLength(2);
    // c-run matched ep-11 -> 第 11 章 · 不疼的手指
    expect(chips[0].querySelector('.writing-chain-chip-label')?.textContent).toBe(
      'writing.run.chapter',
    );
    // c-err matched ch-10 whose title is literally "第10章" -> deduplicated to writing.chip.chapter
    expect(chips[1].querySelector('.writing-chain-chip-label')?.textContent).toBe(
      'writing.chip.chapter',
    );

    const fmtT = (key: string, vars?: Record<string, string | number>) =>
      key === 'writing.chip.chapter'
        ? `第 ${vars?.n} 章`
        : key === 'writing.run.chapter'
          ? `第 ${vars?.n} 章 · ${vars?.title}`
          : key;
    expect(
      formatObservedChainChapterTitle({
        observedChainId: 'c-err',
        chapterNumber: 10,
        chapterTitle: '第10章',
        t: fmtT,
      }),
    ).toBe('第 10 章');
    expect(
      formatObservedChainChapterTitle({
        observedChainId: 'c-err',
        chapterNumber: 10,
        chapterTitle: '第 10 章',
        t: fmtT,
      }),
    ).toBe('第 10 章');
    expect(
      formatObservedChainChapterTitle({
        observedChainId: 'c-run',
        chapterNumber: 11,
        chapterTitle: '第11章 不疼的手指',
        t: fmtT,
      }),
    ).toBe('第 11 章 · 不疼的手指');
    expect(
      formatObservedChainChapterTitle({
        observedChainId: 'c-1',
        chapterNumber: 1,
        chapterTitle: '第01章',
        t: fmtT,
      }),
    ).toBe('第 1 章');
    expect(
      formatObservedChainChapterTitle({
        observedChainId: 'c-1',
        chapterNumber: 1,
        chapterTitle: '第01章 寒鸦落云',
        t: fmtT,
      }),
    ).toBe('第 1 章 · 寒鸦落云');
    expect(
      formatObservedChainChapterTitle({
        observedChainId: 'c-1',
        chapterNumber: 1,
        chapterTitle: 'Ch. 01',
        t: fmtT,
      }),
    ).toBe('第 1 章');
    expect(
      resolveChainChapterInfo({
        run: { episodeId: 'ep-gap' },
        novelChapters: [],
        episodeOutlines: [
          { id: 'ep-first', index: 1, title: '第01章 寒鸦落云' },
          { id: 'ep-gap', index: 5, title: '第02章 雨幕' },
        ],
      }),
    ).toEqual({ chapterNumber: 2, chapterTitle: '第02章 雨幕' });
    expect(
      resolveChainChapterInfo({
        run: { episodeId: 'ep-first' },
        novelChapters: [],
        episodeOutlines: [
          { id: 'ep-first', index: 1, title: '第01章 寒鸦落云' },
          { id: 'ep-gap', index: 5, title: '第02章 雨幕' },
        ],
      }),
    ).toEqual({ chapterNumber: 1, chapterTitle: '第01章 寒鸦落云' });
  });
});
