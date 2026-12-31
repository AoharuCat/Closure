/**
 * 「写作」页 W1 骨架测试（task 09-13-writing-page-ui）。
 *
 * 覆盖：
 * - 三区骨架：章节列 + chainbar 挂载门（W6 起真实多会话条——无链零 chip 整条不渲染，
 *   chip 态详测见 chainSessionBar.test.tsx）+ 相位容器；W3 起 runmeta 位由真实摘要条
 *   接管（无链不渲染）+ 观察链解析接线（显式选择 → 项目锚；章名派生 fallback「写章链」）；
 * - 章节列渲染：章行（ordinal = sortOrder+1 派生，mirror ChapterListPanel CR-4.1-18 口径）
 *   + 点章 → openWriting 流（readFile 桥 + openFile(activate:false) 页内打开——W11a：留在写作页，
 *     稿件在主区嵌入编辑器；分段切换 / 审阅胜出 / 补装）；
 * - 零章空态（章节列收起——§7.5/CR-1）；无 currentProject 守卫卡；
 * - 导航接线：setActivePage('writing') → WorkspaceLayout switch 渲染 WritingPage（lazy）
 *   + icon-rail「写作」钮（navItems.writingItem——原 openWriting 按钮已替换为页面路由）。
 *
 * mock 形态照 spec/ui/testing.md + settingPage.test.tsx 谱：真实 useAppStore + 两步落种
 * （先 currentProject 触发 projectSubscription reset、后落数据）+ useI18n mock（t 返回
 * 键名）+ mock window.orisonDesktop 桥（openWriting 走 readFile）。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ChapterDerivationStatusEntry } from '@closure/shared-contracts';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
// F5 D6 待审徽标：badge 计数按 getSessionProject 过滤——直登模块级会话→项目映射（agentEvents 谱）。
import { __clearAgentEventTracks, rememberSessionProject } from '../src/shared/store/agentEvents';

vi.mock('../src/shared/i18n/useI18n', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/i18n/useI18n')>();
  return {
    ...actual,
    useI18n: () => ({
      t: (key: string) => key,
      tOr: (_key: string, fallback: string) => fallback,
      hasKey: () => false,
      tArray: () => [],
      ready: true,
    }),
    translate: (_locale: string, key: string) => key,
    translateOr: (_locale: string, _key: string, fallback: string) => fallback,
    detectSystemLocale: () => 'zh-CN',
    availableLocales: ['zh-CN', 'en-US'],
    isChineseLocale: (locale: string) => locale.startsWith('zh'),
    isEnglishLocale: (locale: string) => locale.startsWith('en'),
  };
});

import { WritingPage } from '../src/features/writing/WritingPage';
import { WorkspaceLayout } from '../src/widgets/layout/WorkspaceLayout';
import { useAppStore } from '../src/shared/store/appStore';
import {
  useChapterReviewStore,
  type ChapterReviewState,
} from '../src/shared/store/chapterReviewStore';
import { useSourceUpdatesStore } from '../src/shared/store/sourceUpdatesStore';
import { useEnhancedGenerationRuntimeStore } from '../src/shared/store/enhancedGenerationRuntimeStore';

const CHAPTERS = [
  {
    id: 'ch-9',
    title: '雨夜来客',
    sortOrder: 8,
    status: 'final',
    sections: [{ id: 'sec-9', sortOrder: 0, contentFile: 'chapters/第09章.md' }],
  },
  {
    id: 'ch-12',
    title: '雨夜追凶',
    sortOrder: 11,
    status: 'draft',
    sections: [{ id: 'sec-12', sortOrder: 0, contentFile: 'chapters/第12章.md' }],
  },
];

const makeChainRun = (sessionId: string, overrides: Record<string, unknown> = {}) => ({
  sessionId,
  status: 'running',
  completedNodes: [],
  currentNodeId: null,
  errorNodeId: null,
  streamNodeId: null,
  streamRole: null,
  streamPhase: null,
  streamText: '',
  streaming: false,
  updatedAt: 1,
  ...overrides,
});

/** 两步落种：先 currentProject（null→path 触发 projectSubscription reset——同步清项目态，
 *  一步合落会被订阅 reset 把 novelChapters 当场抹掉），后落数据。 */
function seedState(overrides: Record<string, unknown> = {}) {
  const { pausedReviewBySession, ...rest } = overrides;
  useAppStore.setState({
    currentProject: { projectId: 'p1', name: 'P1', path: '/proj-1', type: 'novel' },
    resolvedLocale: 'zh-CN',
  } as any);
  useAppStore.setState({
    mainView: 'page',
    agentPanelOpen: false,
    ...rest,
  } as any);
  if (pausedReviewBySession !== undefined) {
    useChapterReviewStore.setState({
      pausedReviewBySession: pausedReviewBySession as ChapterReviewState['pausedReviewBySession'],
    });
  }
}

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  localStorage.clear();
  (window as any).closureDesktop = {
    project: { watchProject: vi.fn(async () => {}), unwatchProject: vi.fn(async () => {}) },
    fs: { readFile: vi.fn(async () => '# 第12章\n\n正文……'), writeFile: vi.fn() },
    chapter: {
      chapterDerivationStatus: vi.fn(async () => ({ chapters: [] })),
      resumeChapterChain: vi.fn(),
    },
  };
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  useAppStore.setState({
    activePage: 'overview',
    mainView: 'page',
    agentPanelOpen: false,
    currentProject: null,
    novelChapters: [],
    openFiles: [],
    activeFilePath: null,
    // W3：观察链数据面 + 指针（数据面模块不注册项目重置——测试显式清）。
    chainRunBySession: {},
    chainTimelineBySession: {},
    chainRunAnchorByProject: {},
    selectedChainSessionId: null,
    pendingPatchBySession: {},
    // W5：审阅相位面（相位态 + escalate findings 键）。
    escalateFindingsBySession: {},
    writingPhase: 'run',
    // W11a：页内稿件态。
    writingChapterId: null,
    writingView: 'run',
    // W6：章卡衍生状态面。
    chapterDerivationByChapter: {},
    chapterReExtracting: {},
  } as any);
  useChapterReviewStore.setState({ pausedReviewBySession: {} });
  useSourceUpdatesStore.setState({ sourceUpdatesMode: 'closed', sourceUpdatesChapterId: null });
  delete (window as any).closureDesktop;
});

describe('三区骨架（design §1.2）', () => {
  it('章节列 + chainbar 挂载门（无链 → 不渲染 chip 条）+ runmeta/时间线挂载门（空态卡）', () => {
    seedState({ novelChapters: CHAPTERS });
    const { container } = render(<WritingPage />);

    // 章节列（列标题 + 章行）。
    expect(screen.getByText('writing.chapters.title')).toBeInTheDocument();
    expect(container.querySelectorAll('.writing-chapter')).toHaveLength(2);

    // W6：chainbar 已由真实多会话条接管——无链零 chip 整条不渲染（无物可切）。
    expect(container.querySelector('[data-writing-chainbar]')).toBeNull();
    expect(container.querySelector('[data-writing-placeholder="chainbar"]')).toBeNull();
    expect(container.querySelector('[data-writing-phase="run"]')).not.toBeNull();

    // W3：runmeta 位已由真实摘要条接管——无观察链不渲染（无物可汇总）。
    expect(container.querySelector('[data-writing-placeholder="runmeta"]')).toBeNull();
    expect(container.querySelector('[data-writing-runmeta]')).toBeNull();

    // 无链引导卡（无链时时间线区内容）。F5（§7.5 空态上下文）：有章无运行 → idle 文案 +
    // 「打开最近稿件 / 讨论下一章」两动作（继续编辑/新讨论——不虚称运行中）。
    expect(screen.getByText('writing.empty.idleTitle')).toBeInTheDocument();
    expect(screen.getByText('writing.empty.idleBody')).toBeInTheDocument();
    expect(screen.getByText('writing.empty.openRecent')).toBeInTheDocument();
    expect(screen.getByText('writing.empty.discussNext')).toBeInTheDocument();
  });

  it('零章：章节列收起（§7.5/CR-1）+ 引导卡照常', () => {
    seedState({ novelChapters: [] });
    const { container } = render(<WritingPage />);

    // CR-1（§7.5「空章节列收起」）：零章态整列不渲染——空列是死重，主区空态卡承载引导。
    expect(container.querySelector('.writing-chapters')).toBeNull();
    expect(screen.queryByText('writing.chapters.title')).toBeNull();
    expect(screen.getByText('writing.empty.title')).toBeInTheDocument();
    expect(screen.getByText('writing.empty.viewOutline')).toBeInTheDocument();
    expect(screen.getByText('writing.empty.discussFirst')).toBeInTheDocument();
  });

  it('无 currentProject：守卫卡（materials/setting 先例守卫形态）', () => {
    useAppStore.setState({ currentProject: null, resolvedLocale: 'zh-CN' } as any);
    const { container } = render(<WritingPage />);

    expect(container.querySelector('[data-writing-guard="no-project"]')).not.toBeNull();
    expect(screen.getByText('writing.noProject.title')).toBeInTheDocument();
    // 守卫态不渲染章节列。
    expect(container.querySelector('.writing-chapters')).toBeNull();
  });
});

describe('章节列接线（openWriting 出口——W11a 页内打开）', () => {
  it('章行 ordinal = sortOrder+1 派生；点章（开稿件钮）→ readFile + openFile(activate:false)：留在写作页，稿件在主区编辑', async () => {
    seedState({ novelChapters: CHAPTERS, activePage: 'writing' });
    const { container } = render(<WritingPage />);

    const row = container.querySelector('[data-writing-chapter-id="ch-12"]') as HTMLElement;
    expect(row).not.toBeNull();
    expect(row.textContent).toContain('雨夜追凶');
    // ordinal 派生（sortOrder=11 → 12；非数组位置——0-based sortOrder 口径）。
    expect(row.querySelector('.writing-chapter-num')?.textContent).toBe('12');
    // W1 链状态点占位：恒 none（链→章映射弱承诺，W5 接 pausedReview.chapterId）。
    expect(row.getAttribute('data-chain-dot')).toBe('none');
    expect(row.getAttribute('data-selected')).toBeNull();

    // CR-15：行容器去 role=button 改 li 语义——「开稿件」是行内独立钮（交互不嵌套）。
    expect(row.tagName).toBe('LI');
    expect(row.getAttribute('role')).toBeNull();
    const openBtn = row.querySelector('.writing-chapter-open') as HTMLButtonElement;
    expect(openBtn).not.toBeNull();
    await act(async () => {
      fireEvent.click(openBtn);
      await Promise.resolve();
    });

    // openWriting 流：readFile（拼接路径 = projectPath/contentFile）→ openFile 落 openFiles，
    // 但不切文件视图、不换激活标签（W11a design §16.2）。
    expect((window as any).closureDesktop.fs.readFile).toHaveBeenCalledWith(
      '/proj-1/chapters/第12章.md',
    );
    const state = useAppStore.getState();
    expect(state.mainView).toBe('page');
    expect(state.activePage).toBe('writing');
    expect(state.activeFilePath).toBeNull();
    expect(state.openFiles).toHaveLength(1);
    expect(state.openFiles[0].name).toBe('第12章.md');
    expect(state.writingChapterId).toBe('ch-12');
    expect(state.writingView).toBe('manuscript');

    // 章节列仍在；选中态 = 当前打开章；主区 = 稿件视图 + 无重复头的嵌入编辑器（章标题与「在标签页中打开」合并至紧凑页头栏）。
    expect(container.querySelector('.writing-chapters')).not.toBeNull();
    expect(
      container.querySelector('[data-writing-chapter-id="ch-12"]')?.getAttribute('data-selected'),
    ).toBe('true');
    expect(
      container.querySelector('[data-writing-chapter-id="ch-9"]')?.getAttribute('data-selected'),
    ).toBeNull();
    expect(container.querySelector('.writing-main')?.getAttribute('data-writing-view')).toBe(
      'manuscript',
    );
    const editor = container.querySelector('[data-embedded-editor="/proj-1/chapters/第12章.md"]');
    expect(editor).not.toBeNull();
    expect(editor?.querySelector('.closure-embedded-editor__head')).toBeNull();
    expect(container.querySelector('.writing-header-chapter-title')?.textContent).toBe('雨夜追凶');

    // 「在标签页中打开」→ 切文件视图并激活该标签。
    fireEvent.click(container.querySelector('[data-embedded-open-in-tab]')!);
    expect(useAppStore.getState().mainView).toBe('files');
    expect(useAppStore.getState().activeFilePath).toBe('/proj-1/chapters/第12章.md');
  });

  it('分段切换：稿件 / 写作运行；有观察链时「写作运行」带状态点；未选章的稿件视图 = 选章提示', () => {
    seedState({
      novelChapters: CHAPTERS,
      chainRunBySession: { 'chain-1': makeChainRun('chain-1') },
      chainRunAnchorByProject: { '/proj-1': 'chain-1' },
      chainTimelineBySession: { 'chain-1': { sessionId: 'chain-1', entries: [], updatedAt: 1 } },
    });
    const { container } = render(<WritingPage />);

    // 缺省 = 写作运行视图（相位区在场）；状态点按链状态。
    expect(
      container.querySelector('[data-writing-view-tab="run"]')?.getAttribute('aria-selected'),
    ).toBe('true');
    expect(container.querySelector('[data-writing-run-dot="running"]')).not.toBeNull();
    expect(container.querySelector('.writing-phase')).not.toBeNull();

    // 切到稿件：未选章 → 选章提示；相位区卸下。
    fireEvent.click(container.querySelector('[data-writing-view-tab="manuscript"]')!);
    expect(useAppStore.getState().writingView).toBe('manuscript');
    expect(container.querySelector('[data-writing-manuscript="none"]')).not.toBeNull();
    expect(container.querySelector('.writing-phase')).toBeNull();
  });

  it('零章：不渲染分段切换（无稿件可编辑），主区恒为运行视图', () => {
    seedState({ novelChapters: [], writingView: 'manuscript' });
    const { container } = render(<WritingPage />);
    expect(container.querySelector('.writing-viewtabs')).toBeNull();
    expect(container.querySelector('.writing-main')?.getAttribute('data-writing-view')).toBe('run');
  });

  it('a legacy paused chain preserves raw history and never hijacks the selected manuscript', async () => {
    const RUN = makeChainRun('chain-1');
    seedState({
      novelChapters: CHAPTERS,
      chainRunBySession: { 'chain-1': RUN },
      chainRunAnchorByProject: { '/proj-1': 'chain-1' },
      chainTimelineBySession: { 'chain-1': { sessionId: 'chain-1', entries: [], updatedAt: 1 } },
    });
    render(<WritingPage />);
    await act(async () => {
      useAppStore.getState().selectWritingChapter('ch-9');
      await Promise.resolve();
    });
    expect(useAppStore.getState().writingView).toBe('manuscript');

    const raw = {
      'chain-1': {
        type: 'chapter_review',
        stage: 'draft',
        chapterId: 'ch-9',
        draftContent: 'Unapplied old draft',
      },
    };
    const nativeMessages = [
      {
        id: 'old-tool',
        nativeEntryId: 'actual-native-tool',
        role: 'tool',
        content: '',
        createdAt: 1,
        toolResults: [{ toolName: 'write_chapter', output: 'paused', metadata: raw['chain-1'] }],
      },
    ];
    const opened = useAppStore.getState().openFiles;
    act(() => {
      useAppStore.setState({
        chainRunBySession: { 'chain-1': { ...RUN, status: 'paused' } },
        agentMessages: nativeMessages,
      } as any);
      useChapterReviewStore.setState({
        pausedReviewBySession: raw as unknown as ChapterReviewState['pausedReviewBySession'],
      });
    });
    expect(useAppStore.getState().writingPhase).toBe('run');
    expect(useAppStore.getState().writingView).toBe('manuscript');
    expect(useAppStore.getState().writingChapterId).toBe('ch-9');
    expect(useAppStore.getState().openFiles).toBe(opened);
    expect(useChapterReviewStore.getState().pausedReviewBySession).toBe(raw);
    expect(useAppStore.getState().agentMessages).toBe(nativeMessages);
    expect((window as any).closureDesktop.chapter.resumeChapterChain).not.toHaveBeenCalled();
    expect((window as any).closureDesktop.fs.writeFile).not.toHaveBeenCalled();
    expect(document.querySelector('[data-writing-phase="review"]')).toBeNull();
  });

  it('选中章的稿件不在 openFiles（文件视图里被关掉）→ 回页时自动补装一次', async () => {
    seedState({ novelChapters: CHAPTERS, writingChapterId: 'ch-9', writingView: 'manuscript' });
    const { container } = render(<WritingPage />);
    // 读盘在途：加载骨架。
    expect(container.querySelector('[data-writing-manuscript="loading"]')).not.toBeNull();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect((window as any).closureDesktop.fs.readFile).toHaveBeenCalledWith(
      '/proj-1/chapters/第09章.md',
    );
    expect(useAppStore.getState().openFiles.map((f) => f.path)).toEqual([
      '/proj-1/chapters/第09章.md',
    ]);
    expect(useAppStore.getState().mainView).toBe('page');
    expect(
      container.querySelector('[data-embedded-editor="/proj-1/chapters/第09章.md"]'),
    ).not.toBeNull();
  });
});

// ════════════════════════════════════════════════════════════════════════════
// F5（09-27-fluent2-writing-reviews D6 · §7.5）：空态上下文动作 + 章行待审徽标——
// check 阶段补的焦点测试（分支派生全是真数据投影，锁「不造数 + 不虚称 + 不自动调模型」）。
// ════════════════════════════════════════════════════════════════════════════

describe('F5（§7.5）空态上下文动作 + 章行待审徽标（D6）', () => {
  // creativeFields 非 afterEach 全清面——本组测试独占改写，退出还原基线防串测。
  let baselineCreativeFields: unknown;
  beforeAll(() => {
    baselineCreativeFields = useAppStore.getState().creativeFields;
  });
  afterEach(() => {
    useAppStore.setState({ creativeFields: baselineCreativeFields } as any);
    // rememberSessionProject 落模块级 Map——清防跨测试泄漏（badge 计数按项目过滤）。
    __clearAgentEventTracks();
  });

  it('零章有大纲（outline.phases 非空）→ plannedTitle 分支 + 查看大纲/讨论首章', () => {
    seedState({
      novelChapters: [],
      creativeFields: { outline: { phases: [{ id: 'p1' }, { id: 'p2' }] } },
    });
    const { container } = render(<WritingPage />);

    expect(screen.getByText('writing.empty.plannedTitle')).toBeInTheDocument();
    // 大纲在场 → 不走「暂无运行」通用文案（分支互斥）。
    expect(screen.queryByText('writing.empty.title')).toBeNull();
    expect(screen.getByText('writing.empty.viewOutline')).toBeInTheDocument();
    expect(screen.getByText('writing.empty.discussFirst')).toBeInTheDocument();
    // CR-1（§7.5 明文「空章节列收起」）：零章态整列不渲染。
    expect(container.querySelector('.writing-chapters')).toBeNull();
  });

  it('零章大纲形态坏（phases 非数组）→ 守卫归零走如实文案（不造卷数）', () => {
    seedState({
      novelChapters: [],
      creativeFields: { outline: { phases: 'garbage-not-array' } },
    });
    render(<WritingPage />);

    expect(screen.getByText('writing.empty.title')).toBeInTheDocument();
    expect(screen.queryByText('writing.empty.plannedTitle')).toBeNull();
  });

  it('chapter rows never revive pending-review badges while original legacy payloads remain readable', () => {
    rememberSessionProject('sess-paused-a', '/proj-1');
    rememberSessionProject('sess-paused-b', '/proj-1');
    rememberSessionProject('sess-single', '/proj-1');
    rememberSessionProject('sess-other-proj', '/other-proj');
    seedState({
      novelChapters: CHAPTERS,
      pausedReviewBySession: {
        'sess-paused-a': { chapterId: 'ch-12' },
        'sess-paused-b': { chapterId: 'ch-12' },
        'sess-single': { chapterId: 'ch-9' },
        // 跨项目会话（getSessionProject ≠ /proj-1）→ 不计入本项目徽标。
        'sess-other-proj': { chapterId: 'ch-9' },
        // 无 chapterId（escalate findings 类）→ 不归属任何章，不造数。
        'sess-no-chapter': {},
      },
    });
    const { container } = render(<WritingPage />);

    const retained = useChapterReviewStore.getState().pausedReviewBySession;
    expect(container.querySelectorAll('[data-writing-chapter-pending]')).toHaveLength(0);
    expect(container.querySelectorAll('[data-writing-chapter-id]')).toHaveLength(2);
    expect(retained['sess-paused-a']?.chapterId).toBe('ch-12');
    expect(retained['sess-other-proj']?.chapterId).toBe('ch-9');
    expect(container.querySelector('[data-writing-phase="review"]')).toBeNull();
  });

  it('有章无运行空态动作：讨论下一章 = 预填草稿 + 开面板（作者发送，不自动调模型）；打开最近稿件 = openWriting 无参（sortOrder 末章）', async () => {
    seedState({ novelChapters: CHAPTERS });
    render(<WritingPage />);

    // discussNext → 只预填 F4 工作台草稿 + 开面板（i18n mock 下预填文本 = 键名）。
    fireEvent.click(screen.getByText('writing.empty.discussNext'));
    const state = useAppStore.getState();
    expect(state.draftPreset).toBe('writing.empty.discussNextDraft');
    expect(state.agentPanelOpen).toBe(true);

    // openRecent → openWriting() 无参：sortOrder 降序首章 = ch-12（sortOrder 11）。
    // W11a：页内打开——选中该章并切到稿件视图（空态卡随运行视图退场）。
    await act(async () => {
      fireEvent.click(screen.getByText('writing.empty.openRecent'));
      await Promise.resolve();
    });
    expect((window as any).closureDesktop.fs.readFile).toHaveBeenCalledWith(
      '/proj-1/chapters/第12章.md',
    );
    expect(useAppStore.getState().writingChapterId).toBe('ch-12');
    expect(useAppStore.getState().writingView).toBe('manuscript');
    expect(useAppStore.getState().mainView).toBe('page');
  });
});

describe('导航接线（design §1.1：types/navItems/SideNav/WorkspaceLayout 四文件）', () => {
  it('setActivePage("writing") → WorkspaceLayout 渲染 WritingPage（lazy）+ icon-rail 页面路由钮', async () => {
    seedState({ novelChapters: CHAPTERS, activePage: 'writing' });

    render(<WorkspaceLayout />);

    // lazy 加载后章行渲染（经 WorkspaceLayout switch case 'writing'）。
    expect(await screen.findByText('雨夜追凶')).toBeInTheDocument();

    // icon-rail「写作」钮（navItems.writingItem 经 NavButton 渲染——原 openWriting
    // 直调按钮已替换为页面路由；i18n mock 下 aria-label=键名）。
    expect(screen.getByRole('button', { name: 'nav.writing' })).toBeInTheDocument();
  });
});

// ════════════════════════════════════════════════════════════════════════════
// W3：观察链解析 + 摘要条/时间线挂载接线（resolveObservedChainSession——显式选择 → 项目锚）
// ════════════════════════════════════════════════════════════════════════════

describe('W3 观察链接线（runmeta + timeline 挂载门）', () => {
  const RUN = makeChainRun('chain-1', {
    completedNodes: ['brief-compiler-node'],
    currentNodeId: 'brief-reviewer-node',
    updatedAt: 1_700_000_000_000,
  });

  function seedChain(over: Record<string, unknown> = {}) {
    seedState({
      novelChapters: CHAPTERS,
      chainRunBySession: { 'chain-1': RUN },
      chainRunAnchorByProject: { '/proj-1': 'chain-1' },
      chainTimelineBySession: {
        'chain-1': {
          sessionId: 'chain-1',
          entries: [
            {
              nodeId: 'brief-compiler-node',
              seq: -1,
              status: 'done',
              summary: { kind: 'line', line: '任务卡已编译' },
              tools: [],
              reasoning: [],
              at: 1_700_000_000_000,
            },
          ],
          updatedAt: 1_700_000_000_000,
        },
      },
      ...over,
    });
  }

  it('项目锚解析 → runmeta 条 + 时间线渲染（节点行在场，空态卡退场）', () => {
    seedChain();
    const { container } = render(<WritingPage />);

    expect(container.querySelector('[data-writing-runmeta]')).not.toBeNull();
    expect(container.querySelector('[data-writing-empty="no-chain"]')).toBeNull();
    // 时间线渲染锚链会话的 entry（i18n mock 下节点名=键名，断言走 data 锚）。
    const node = container.querySelector('[data-node-id="brief-compiler-node"]');
    expect(node).not.toBeNull();
    expect(node?.getAttribute('data-node-status')).toBe('done');
  });

  it('显式选择优先（selectedChainSessionId 胜项目锚）；失效选择（会话已删）回落锚', () => {
    seedChain({
      selectedChainSessionId: 'chain-2',
      chainRunBySession: {
        'chain-1': RUN,
        'chain-2': { ...RUN, sessionId: 'chain-2', currentNodeId: 'lint-node' },
      },
      chainTimelineBySession: {
        'chain-1': { sessionId: 'chain-1', entries: [], updatedAt: 1 },
        'chain-2': {
          sessionId: 'chain-2',
          entries: [
            {
              nodeId: 'lint-node',
              seq: -1,
              status: 'done',
              summary: { kind: 'line', line: '0 命中' },
              tools: [],
              reasoning: [],
              at: 1,
            },
          ],
          updatedAt: 1,
        },
      },
    });
    const first = render(<WritingPage />);
    expect(first.container.querySelector('[data-node-id="lint-node"]')).not.toBeNull();
    first.unmount();

    // 选择指向已删会话（chain-2 不在 chainRunBySession）→ 回落项目锚 chain-1
    //（时间线已清——灰预览形态，lint-node 只剩 pending 行，无 done entry）。
    useAppStore.setState({
      selectedChainSessionId: 'chain-2',
      chainRunBySession: { 'chain-1': RUN },
      chainTimelineBySession: {},
    } as any);
    const second = render(<WritingPage />);
    expect(second.container.querySelector('[data-writing-runmeta]')).not.toBeNull();
    expect(
      second.container.querySelector('[data-node-id="lint-node"][data-node-status="done"]'),
    ).toBeNull();
  });

  it('章名派生：pausedReview.chapterId 命中 novelChapters → 章名条；未命中/缺席 → fallback「写章链」', () => {
    seedChain({
      pausedReviewBySession: {
        'chain-1': { type: 'chapter_review', stage: 'final', chapterId: 'ch-12' } as any,
      },
    });
    const withChapter = render(<WritingPage />);
    expect(withChapter.container.querySelector('.writing-runmeta-chapter')?.textContent).toBe(
      'writing.run.chapter',
    );
    withChapter.unmount();

    // 同路径 seed 不触发项目切换 reset（按 path 比较）——pausedReview 显式清。
    seedChain({ pausedReviewBySession: {} });
    const fallback = render(<WritingPage />);
    expect(fallback.container.querySelector('.writing-runmeta-chapter')?.textContent).toBe(
      'writing.run.fallbackTitle',
    );
  });
});

describe('章行两行布局契约（10-02 真机验收修复 #1：196px 列内徽标挤章名）', () => {
  it('keeps the actual mounted manuscript editor, dirty text and scroll through A/B navigation', async () => {
    seedState({ novelChapters: CHAPTERS, writingChapterId: 'ch-12', writingView: 'manuscript' });
    const path = '/proj-1/chapters/第12章.md';
    useAppStore
      .getState()
      .openFile(path, '第12章.md', '# Chapter\n\nOriginal manuscript.', { activate: false });
    useAppStore.getState().updateFileContent(path, '# Chapter\n\nUnfinished author draft.');
    const { container } = render(<WritingPage />);
    await waitFor(() => expect(container.querySelector('[contenteditable="true"]')).not.toBeNull());
    const editor = container.querySelector('[contenteditable="true"]') as HTMLElement;
    editor.scrollTop = 97;
    act(() => useSourceUpdatesStore.getState().showSourceUpdates('detail', 'ch-12'));
    expect(container.querySelector('[contenteditable="true"]')).toBe(editor);
    act(() => useSourceUpdatesStore.getState().showSourceUpdates('batch', 'ch-12'));
    expect(editor.isConnected).toBe(true);
    expect(editor.closest('.writing-workspace-stack')).toHaveAttribute('hidden');
    act(() => useSourceUpdatesStore.getState().closeSourceUpdates());
    expect(container.querySelector('[contenteditable="true"]')).toBe(editor);
    expect(editor.scrollTop).toBe(97);
    expect(useAppStore.getState().openFiles.find((file) => file.path === path)).toMatchObject({
      content: '# Chapter\n\nUnfinished author draft.',
      savedContent: '# Chapter\n\nOriginal manuscript.',
    });
    expect(window.closureDesktop?.fs?.writeFile).not.toHaveBeenCalled();
  });
  // 真机发现：196px 固定章节列中 stale 徽标（衍生待更新）+ 重提取钮全部 flex-shrink:0，
  // 章名（flex:1 min-width:0）被挤到 ~30px 截断成「第1…」。修复 = 开稿件钮独占首行
  // （writing.css flex-basis 100% + wrap），徽标组换行次行；链状态点移入开稿件钮行尾。
  // jsdom 无布局——此测试锁 DOM 契约（点在开稿件钮内、徽标为钮后平级兄弟），防结构回退
  // 把换行前提破坏（点留在钮外会在 wrap 布局下独占一行）。
  // 契约类型直接对齐（CR-PC-A3）：种子无 as any——shared-contracts 改必填字段时此
  // 种子在类型检查期即报错，不再静默漂移。
  const staleEntry: ChapterDerivationStatusEntry = {
    chapterId: 'ch-12',
    stale: true,
    synopsisStale: false,
    summaryPresent: false,
  };
  it('stale 章：活跃链状态点在开稿件钮内；来源详情与徽标在次行，旧的一键重提取入口已替换', () => {
    seedState({
      novelChapters: CHAPTERS,
      chapterDerivationByChapter: { 'ch-12': staleEntry },
      chainRunBySession: { 'chain-12': makeChainRun('chain-12', { status: 'paused' }) },
      chainRunAnchorByProject: { '/proj-1': 'chain-12' },
      pausedReviewBySession: {
        'chain-12': { type: 'chapter_review', stage: 'draft', chapterId: 'ch-12' },
      },
    });
    const { container } = render(<WritingPage />);

    const row = container.querySelector('[data-writing-chapter-id="ch-12"]') as HTMLElement;
    const mainRow = row.querySelector('.writing-chapter-main') as HTMLElement;
    const openBtn = row.querySelector('.writing-chapter-open') as HTMLElement;
    expect(openBtn).not.toBeNull();
    // 章名在开稿件钮内，活跃链状态点作为同排独立按钮位于 .writing-chapter-main（避免按钮嵌套）。
    expect(openBtn.querySelector('.writing-chapter-title')?.textContent).toBe('雨夜追凶');
    const dotBtn = row.querySelector(
      '[data-testid="writing-chapter-dot-btn-ch-12"]',
    ) as HTMLElement;
    expect(dotBtn).not.toBeNull();
    expect(dotBtn.querySelector('.writing-chapter-dot')).not.toBeNull();
    expect(dotBtn.parentElement).toBe(mainRow);
    // 来源详情只切视图；补建必须在统一工作区核对来源后显式发起。
    const staleBadge = row.querySelector('.writing-chapter-stale');
    const reextract = row.querySelector('.writing-chapter-reextract');
    expect(staleBadge?.textContent).toBe('writing.chapters.staleBadge');
    expect(reextract).toBeNull();
    expect(staleBadge?.parentElement).toBe(mainRow);
    const details = row.querySelector('.writing-chapter-source-btn') as HTMLElement;
    expect(details.textContent).toBe('sourceUpdates.details');
    expect(details.parentElement).toBe(row);
    fireEvent.click(details);
    expect(useSourceUpdatesStore.getState().sourceUpdatesMode).toBe('detail');
    expect(useSourceUpdatesStore.getState().sourceUpdatesChapterId).toBe('ch-12');
  });

  it('非 stale 且无活跃链章：无徽标无重提取钮且静默隐藏空状态点', () => {
    seedState({
      novelChapters: CHAPTERS,
      chapterDerivationByChapter: { 'ch-12': staleEntry },
    });
    const { container } = render(<WritingPage />);

    const row9 = container.querySelector('[data-writing-chapter-id="ch-9"]') as HTMLElement;
    expect(row9.querySelector('.writing-chapter-stale')).toBeNull();
    expect(row9.querySelector('.writing-chapter-reextract')).toBeNull();
    const openBtn9 = row9.querySelector('.writing-chapter-open') as HTMLElement;
    expect(openBtn9.querySelector('.writing-chapter-dot')).toBeNull();
  });

  it('BUG-P2-05：2A 同步清零 derivationStale 后 writing-reextract-btn 的 aria-label 即刻刷新（不残留记忆待同步）', () => {
    const ch12Path = '/proj/chapters/ch-12.md';
    seedState({
      novelChapters: CHAPTERS,
      writingChapterId: 'ch-12',
      openFiles: [
        {
          path: ch12Path,
          name: 'ch-12.md',
          content: '正文内容',
          savedContent: '正文内容',
        } as never,
      ],
      staleChapters: [{ chapterId: 'ch-12', title: '雨夜追凶' } as never],
      chapterDerivationByChapter: {
        'ch-12': { chapterId: 'ch-12', stale: true, synopsisStale: false, summaryPresent: false },
      },
    });
    const { container, rerender } = render(<WritingPage />);

    // 同步前：staleChapters 含 ch-12 → 按钮显示待同步文案与 primary 态
    let btn = container.querySelector(
      '[data-testid="writing-reextract-chapter-btn"]',
    ) as HTMLButtonElement | null;
    expect(btn).not.toBeNull();
    expect(btn?.getAttribute('aria-label')).toBe('writing.header.reExtractNeeded');
    expect(btn?.querySelector('.writing-reextract-dot')).not.toBeNull();

    // 2A 同步完成后：staleChapters 清零、synopsisStale=false，仅缺摘要 → aria-label 即刻切为补充摘要且取消红点
    useAppStore.setState({
      staleChapters: [],
      chapterDerivationByChapter: {
        'ch-12': { chapterId: 'ch-12', stale: true, synopsisStale: false, summaryPresent: false },
      },
    });
    rerender(<WritingPage />);
    btn = container.querySelector(
      '[data-testid="writing-reextract-chapter-btn"]',
    ) as HTMLButtonElement | null;
    expect(btn).not.toBeNull();
    expect(btn?.getAttribute('aria-label')).toBe('writing.header.reExtractSummaryMissing');
    expect(btn?.querySelector('.writing-reextract-dot')).toBeNull();

    // 若 summaryPresent 也已齐备 → 按钮彻底消失
    useAppStore.setState({
      staleChapters: [],
      chapterDerivationByChapter: {
        'ch-12': { chapterId: 'ch-12', stale: false, synopsisStale: false, summaryPresent: true },
      },
    });
    rerender(<WritingPage />);
    expect(container.querySelector('[data-testid="writing-reextract-chapter-btn"]')).toBeNull();
  });

  it('keeps error banner + EmptyState (and active chain) in a single vertical .enhanced-writing-run-stack inside row-flex .writing-phase', async () => {
    const prevSnapshots = useEnhancedGenerationRuntimeStore.getState().snapshots;
    const prevEntries = useEnhancedGenerationRuntimeStore.getState().entries;
    Object.assign(
      (window as unknown as { closureDesktop: { chapter: Record<string, unknown> } }).closureDesktop
        .chapter,
      {
        resolveGoals: vi.fn(async () => {
          throw new Error('runtime-read-failed');
        }),
        listGoals: vi.fn(async () => ({ status: 'available', goals: [] })),
        readGoal: vi.fn(async () => null),
        readContentRatings: vi.fn(async () => ({ status: 'unavailable', items: [] })),
        continueGoal: vi.fn(async () => null),
        cancelGoal: vi.fn(async () => null),
      },
    );
    useEnhancedGenerationRuntimeStore.setState({ snapshots: {}, entries: {} });
    try {
      seedState({ novelChapters: CHAPTERS });
      const { container, rerender } = render(<WritingPage />);

      const errorBanner = await screen.findByTestId('enhanced-runtime-error');
      const runPhase = container.querySelector('[data-writing-phase="run"]') as HTMLElement;
      expect(runPhase).not.toBeNull();
      // .writing-phase is display:flex (row); it MUST hold exactly one column stack child so
      // error strips and EmptyState stack vertically instead of 50/50 side-by-side.
      expect(runPhase.children).toHaveLength(1);
      const stack = runPhase.firstElementChild as HTMLElement;
      expect(stack).toHaveClass('enhanced-writing-run-stack');
      const emptyState = stack.querySelector('.writing-empty');
      expect(stack.contains(errorBanner)).toBe(true);
      expect(emptyState).not.toBeNull();
      expect(
        errorBanner.compareDocumentPosition(emptyState!) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();

      // Same single-column invariant when an active chain coexists with the error banner.
      seedState({
        novelChapters: CHAPTERS,
        chainRunBySession: { 'chain-err': makeChainRun('chain-err') },
        chainRunAnchorByProject: { '/proj-1': 'chain-err' },
        chainTimelineBySession: {
          'chain-err': { sessionId: 'chain-err', entries: [], updatedAt: 1 },
        },
      });
      rerender(<WritingPage />);
      expect(runPhase.children).toHaveLength(1);
      expect(runPhase.firstElementChild).toHaveClass('enhanced-writing-run-stack');
      expect(
        runPhase.firstElementChild!.querySelector('[data-testid="enhanced-runtime-error"]'),
      ).not.toBeNull();
      expect(runPhase.firstElementChild!.querySelector('.writing-empty')).toBeNull();
    } finally {
      useEnhancedGenerationRuntimeStore.setState({
        snapshots: prevSnapshots,
        entries: prevEntries,
      });
    }
  });
});
