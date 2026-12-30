/**
 * 9.3 强制选择互动（task 09-22-e9-3 W3）：CandidateQuestionCard + AgentInput 提问门。
 *
 * 覆盖（implement.md W3 测试清单的卡/门部分）：
 * - 无预选默认（R2/AC）：radio 初始全不选中 + 提交禁用；
 * - 候选交互状态机（D5）：选 → 自写框预填（预填态视觉区分 + 说明行）→ 不编辑提交按候选计
 *   {kind:'candidate', index}（index-only 契约）；编辑后提交按自写计 {kind:'write', text}；
 * - 自写平级一等入口：自写框与候选同级渲染，直接输入后可提交；
 * - 开放必答态（D9 两态）：无候选 → 问题 + 自写 + 提交（同门必选，空文本禁提交）；
 * - 阐述默认收起（D11），手动展开可见；axisTag chip 渲染；
 * - 提交在途（busy）：控件禁用 + 提交中文案；
 * - CR-12：选候选后清空 textarea = 回到候选可提交态（不死局）；
 * - AgentInput 提问门（mirror hasToolConfirm）：pendingQuestion 存在 → 输入行被等待态接管
 *   （聊天 textarea 不渲染 + 「等待作者选择」横幅 + 停止钮保留）；解挂后输入面恢复。
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const apiMocks = vi.hoisted(() => ({
  resolveAgentQuestion: vi.fn(async () => ({})),
}));
vi.mock('../src/shared/api/agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/agent')>();
  return {
    ...actual,
    resolveAgentQuestion: (...args: unknown[]) => apiMocks.resolveAgentQuestion(...(args as [any])),
  };
});

import { AgentInput } from '../src/features/agent-panel/AgentInput';
import { CandidateQuestionCard } from '../src/features/agent-panel/CandidateQuestionCard';
import { MotionProvider } from '../src/shared/components/motion';
import { useAppStore } from '../src/shared/store/appStore';
import type { PendingQuestionView } from '../src/shared/store/agentDiffSlice';

const CANDIDATES = [
  { headline: '候选A：人为谋略阻碍', detail: '对手会用计谋挡住主角。', axisTag: '阻碍·人为谋略' },
  { headline: '候选B：内心自身阻碍' },
];

function question(partial: Partial<PendingQuestionView> = {}): PendingQuestionView {
  return {
    questionId: 'q-1',
    question: '主角的困境选哪种？',
    candidates: CANDIDATES,
    createdAt: 1,
    ...partial,
  };
}

function seedStore(overrides: Record<string, unknown> = {}): void {
  useAppStore.getState().resetAgentForProjectSwitch();
  useAppStore.setState({
    currentProject: { projectId: 'p1', name: 'P', path: '/proj-a', type: 'novel' },
  } as any);
  useAppStore.setState({
    resolvedLocale: 'zh-CN',
    agentSessionId: 'sess-a',
    activeSessionRunning: false,
    agentRunStates: {},
    agentError: null,
    chapters: [],
    openFiles: [],
    pendingAttachments: [],
    pendingToolConfirmBySession: {},
    pendingPassageResolveBySession: {},
    pendingQuestionsBySession: { 'sess-a': [question()] },
    submittingQuestionIds: {},
    agentMessages: [],
    ...overrides,
  } as any);
}

beforeEach(() => {
  apiMocks.resolveAgentQuestion.mockReset();
  apiMocks.resolveAgentQuestion.mockResolvedValue({});
  localStorage.clear();
  (window as any).closureDesktop = { agent: { abortAgentRun: vi.fn() } };
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('CandidateQuestionCard：候选态交互状态机（选-预填-编辑-提交）', () => {
  it('无预选默认：radio 全不选中 + 提交禁用（提交必须来自用户动作）', () => {
    seedStore();
    render(<CandidateQuestionCard />);
    const radios = screen.getAllByRole('radio');
    expect(radios.length).toBeGreaterThan(0);
    for (const radio of radios) {
      expect(radio).toHaveAttribute('aria-checked', 'false');
    }
    expect(screen.getByRole('button', { name: '提交答案' })).toBeDisabled();
  });

  it('问题与候选渲染：headline + axisTag chip + 阐述默认收起（D11）→ 手动展开可见', async () => {
    seedStore();
    const { container } = render(<CandidateQuestionCard />);
    expect(screen.getByText('主角的困境选哪种？')).toBeInTheDocument();
    expect(screen.getByText('候选A：人为谋略阻碍')).toBeInTheDocument();
    // axisTag chip 独立渲染。
    expect(screen.getByText('阻碍·人为谋略')).toBeInTheDocument();
    // 阐述默认收起。
    expect(screen.queryByText('对手会用计谋挡住主角。')).toBeNull();
    await userEvent.click(container.querySelector('.agent-question-candidate-detail-toggle')!);
    expect(screen.getByText('对手会用计谋挡住主角。')).toBeInTheDocument();
  });

  it('选候选 → 预填自写框（预填态说明行）→ 不编辑提交按候选计（index-only 契约）', async () => {
    seedStore();
    const { container } = render(<CandidateQuestionCard />);
    await userEvent.click(screen.getByRole('radio', { name: '候选B：内心自身阻碍' }));

    // 预填：textarea 值 = 候选 headline + 预填态说明行 + is-prefilled 视觉类。
    const textarea = container.querySelector<HTMLTextAreaElement>('.agent-question-card-textarea')!;
    expect(textarea.value).toBe('候选B：内心自身阻碍');
    expect(container.querySelector('.agent-question-card-write.is-prefilled')).not.toBeNull();
    expect(
      screen.getByText('已按候选预填——可直接提交，或改写后提交（改写按自写计）'),
    ).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: '提交答案' }));
    expect(apiMocks.resolveAgentQuestion).toHaveBeenCalledWith(
      'sess-a',
      'q-1',
      { kind: 'candidate', index: 1 },
      undefined,
    );
  });

  it('选后改写：编辑预填文本 → 提交按自写计（D5），预填态说明行消失', async () => {
    seedStore();
    const { container } = render(<CandidateQuestionCard />);
    await userEvent.click(screen.getByRole('radio', { name: '候选A：人为谋略阻碍' }));
    await userEvent.type(
      container.querySelector('.agent-question-card-textarea')!,
      '，但对手其实是他师父',
    );

    expect(container.querySelector('.agent-question-card-write.is-prefilled')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: '提交答案' }));
    expect(apiMocks.resolveAgentQuestion).toHaveBeenCalledWith(
      'sess-a',
      'q-1',
      {
        kind: 'write',
        text: '候选A：人为谋略阻碍，但对手其实是他师父',
      },
      undefined,
    );
  });

  it('CR-12：选候选后清空 textarea → 回到候选可提交态（清空提交按候选计，不死局）', async () => {
    seedStore();
    const { container } = render(<CandidateQuestionCard />);
    await userEvent.click(screen.getByRole('radio', { name: '候选B：内心自身阻碍' }));
    const textarea = container.querySelector<HTMLTextAreaElement>('.agent-question-card-textarea')!;
    await userEvent.clear(textarea);

    // 改写意图以「text 非空且与预填不同」为准——清空 = 放弃改写，预填态回归 + 提交钮可用。
    expect(container.querySelector('.agent-question-card-write.is-prefilled')).not.toBeNull();
    const submit = screen.getByRole('button', { name: '提交答案' });
    expect(submit).toBeEnabled();
    await userEvent.click(submit);
    expect(apiMocks.resolveAgentQuestion).toHaveBeenCalledWith(
      'sess-a',
      'q-1',
      { kind: 'candidate', index: 1 },
      undefined,
    );
  });

  it('自写平级一等入口：不选候选直接输入 → 可提交（write）', async () => {
    seedStore();
    const { container } = render(<CandidateQuestionCard />);
    await userEvent.type(
      container.querySelector('.agent-question-card-textarea')!,
      '我要一个两难：救人和钱财不可兼得',
    );
    await userEvent.click(screen.getByRole('button', { name: '提交答案' }));
    expect(apiMocks.resolveAgentQuestion).toHaveBeenCalledWith(
      'sess-a',
      'q-1',
      {
        kind: 'write',
        text: '我要一个两难：救人和钱财不可兼得',
      },
      undefined,
    );
  });

  it('提交在途：控件禁用 + 提交中文案（双击防抖）', () => {
    seedStore({ submittingQuestionIds: { 'q-1': true } });
    const { container } = render(<CandidateQuestionCard />);
    expect(screen.getByRole('button', { name: '提交中…' })).toBeDisabled();
    for (const radio of screen.getAllByRole('radio')) {
      expect(radio).toBeDisabled();
    }
    expect(
      container.querySelector<HTMLTextAreaElement>('.agent-question-card-textarea'),
    ).toBeDisabled();
  });

  it('支持 Markdown 渲染 + 字面量 \\n 归一 + 候选标题清洗（不裸露 ** / 反引号 / \\n\\n）', async () => {
    seedStore({
      pendingQuestionsBySession: {
        'sess-a': [
          question({
            question: '当前处于 **讨论态**（`state: "discussion"`）。\\n\\n请确认切入方向：',
            candidates: [
              {
                headline: '**方向一**：直接改写 `chapter_02`\\n立即动笔',
                detail: '第一段说明含 **重点** 与 `code`。\\n\\n第二段补充细节。',
              },
            ],
          }),
        ],
      },
    });
    const { container } = render(<CandidateQuestionCard />);
    const qEl = container.querySelector('.agent-question-card-question')!;
    expect(qEl.querySelector('strong')?.textContent).toBe('讨论态');
    expect(qEl.querySelector('code')?.textContent).toBe('state: "discussion"');
    expect(qEl.textContent).not.toContain('\\n');
    expect(qEl.querySelectorAll('p').length).toBeGreaterThanOrEqual(2);

    // 候选标题已剥离 **、反引号与字面量 \n，选中后预填进 textarea 也为干净文本
    const radio = screen.getByRole('radio', { name: '方向一：直接改写 chapter_02 立即动笔' });
    await userEvent.click(radio);
    const textarea = container.querySelector<HTMLTextAreaElement>('.agent-question-card-textarea')!;
    expect(textarea.value).toBe('方向一：直接改写 chapter_02 立即动笔');

    // 展开详情同样支持 Markdown 与 \n\n 分段
    await userEvent.click(container.querySelector('.agent-question-candidate-detail-toggle')!);
    const detailEl = container.querySelector('.agent-question-candidate-detail')!;
    expect(detailEl.querySelector('strong')?.textContent).toBe('重点');
    expect(detailEl.querySelector('code')?.textContent).toBe('code');
    expect(detailEl.textContent).not.toContain('\\n');
  });
});

describe('CandidateQuestionCard：开放必答态（D9 两态，无假选项）', () => {
  it('无候选 → 问题 + 开放提示 + 自写 + 提交；空文本禁提交；输入后可提交（write）', async () => {
    seedStore({ pendingQuestionsBySession: { 'sess-a': [question({ candidates: undefined })] } });
    const { container } = render(<CandidateQuestionCard />);
    expect(screen.queryAllByRole('radio')).toHaveLength(0);
    expect(screen.getByText('开放问题——请写下你的答案')).toBeInTheDocument();

    const submit = screen.getByRole('button', { name: '提交答案' });
    expect(submit).toBeDisabled();

    await userEvent.type(container.querySelector('.agent-question-card-textarea')!, '开放答案');
    expect(submit).toBeEnabled();
    await userEvent.click(submit);
    expect(apiMocks.resolveAgentQuestion).toHaveBeenCalledWith(
      'sess-a',
      'q-1',
      { kind: 'write', text: '开放答案' },
      undefined,
    );
  });
});

describe('AgentInput 提问门（mirror hasToolConfirm 输入面接管）', () => {
  it('pendingQuestion 存在（当前会话）→ 提问卡在场 + 聊天输入行隐藏 + 等待横幅 + 停止钮', () => {
    seedStore();
    const { container } = render(<AgentInput />);
    expect(container.querySelector('.agent-question-card')).not.toBeNull();
    // 聊天 textarea 不渲染（提问卡自带答案输入面——防绕过必选的旁路输入）。
    expect(container.querySelector('.agent-input-textarea')).toBeNull();
    expect(container.querySelector('.agent-input-question-banner')).not.toBeNull();
    expect(container.querySelector('.agent-input-question-banner')!.textContent).toContain(
      '等待作者选择',
    );
    // 中止出路保留（放弃本轮非空过）。
    const stop = Array.from(container.querySelectorAll('.agent-input-question-banner button')).find(
      (b) => b.textContent?.includes('停止'),
    );
    expect(stop).not.toBeUndefined();
  });

  it('后台会话的提问不接管当前视图（键控——只认当前视图会话的键）', () => {
    seedStore({ pendingQuestionsBySession: { 'sess-other': [question()] } });
    const { container } = render(<AgentInput />);
    expect(container.querySelector('.agent-question-card')).toBeNull();
    expect(container.querySelector('.agent-input-textarea')).not.toBeNull();
    expect(container.querySelector('.agent-input-question-banner')).toBeNull();
  });

  it('解挂后（resolved 移卡）→ 输入面恢复（门撤销）', () => {
    seedStore({ pendingQuestionsBySession: {} });
    const { container } = render(<AgentInput />);
    expect(container.querySelector('.agent-question-card')).toBeNull();
    expect(container.querySelector('.agent-input-textarea')).not.toBeNull();
    expect(container.querySelector('.agent-input-question-banner')).toBeNull();
  });
});

describe('CandidateQuestionCard：Fluent 2 输入区、快捷键与防退化 CSS 契约', () => {
  it('使用共享 Fluent Textarea 承载自定义输入，保留 GlidingTextareaOverlay 与 aria-keyshortcuts，并支持 Enter 换行 / Ctrl+Enter 提交（守住 IME）', async () => {
    seedStore({ animationEffects: true, typingRevealEffect: true });
    delete document.documentElement.dataset.motion;
    delete document.documentElement.dataset.typingReveal;
    (window as any).closureDesktop = {
      agent: { abortAgentRun: vi.fn() },
      system: { platform: 'win32' },
    };
    const { container } = render(
      <MotionProvider>
        <CandidateQuestionCard />
      </MotionProvider>,
    );

    const fluentField = container.querySelector('.fui-Textarea.agent-question-card-textarea-field');
    expect(fluentField).not.toBeNull();
    const textarea = fluentField!.querySelector<HTMLTextAreaElement>(
      '.agent-question-card-textarea',
    )!;
    expect(textarea).not.toBeNull();
    expect(textarea).toHaveAttribute('aria-keyshortcuts', 'Control+Enter Meta+Enter');

    // Verify shared Fluent Textarea retains built-in GlidingTextareaOverlay (exactly 1 active mirror).
    Object.defineProperty(textarea, 'clientWidth', { configurable: true, value: 420 });
    Object.defineProperty(textarea, 'clientHeight', { configurable: true, value: 68 });
    Object.defineProperty(textarea, 'offsetLeft', { configurable: true, value: 0 });
    Object.defineProperty(textarea, 'offsetTop', { configurable: true, value: 0 });
    Object.defineProperty(textarea, 'clientLeft', { configurable: true, value: 1 });
    Object.defineProperty(textarea, 'clientTop', { configurable: true, value: 1 });
    textarea.getBoundingClientRect = () =>
      ({
        left: 0,
        top: 0,
        right: 420,
        bottom: 68,
        width: 420,
        height: 68,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
    fireEvent.focus(textarea);
    expect(fluentField!.querySelectorAll('[data-typing-overlay-mirror="active"]')).toHaveLength(1);

    const shortcutHint = container.querySelector('.agent-question-card-shortcut-hint');
    expect(shortcutHint).not.toBeNull();
    expect(shortcutHint?.textContent).toContain('Ctrl');
    expect(shortcutHint?.textContent).toContain('Enter');

    // Empty + unselected: Ctrl+Enter must not submit.
    fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true });
    expect(apiMocks.resolveAgentQuestion).not.toHaveBeenCalled();

    // Plain Enter inserts newline instead of submitting.
    await userEvent.type(textarea, '第一行补充');
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(apiMocks.resolveAgentQuestion).not.toHaveBeenCalled();

    // During IME composition: Ctrl+Enter must not submit.
    fireEvent.compositionStart(textarea);
    fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true });
    expect(apiMocks.resolveAgentQuestion).not.toHaveBeenCalled();
    fireEvent.compositionEnd(textarea);

    // Ctrl+Enter submits write answer cleanly.
    fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true });
    expect(apiMocks.resolveAgentQuestion).toHaveBeenCalledWith(
      'sess-a',
      'q-1',
      { kind: 'write', text: '第一行补充' },
      undefined,
    );
  });

  it('macOS 下显示 ⌘ Enter 提示，选中候选后 Cmd+Enter 直接按候选提交', async () => {
    seedStore();
    (window as any).closureDesktop = {
      agent: { abortAgentRun: vi.fn() },
      system: { platform: 'darwin' },
    };
    const { container } = render(<CandidateQuestionCard />);

    const shortcutHint = container.querySelector('.agent-question-card-shortcut-hint');
    expect(shortcutHint?.textContent).toContain('⌘');
    expect(shortcutHint?.textContent).toContain('Enter');

    await userEvent.click(screen.getByRole('radio', { name: '候选A：人为谋略阻碍' }));
    const textarea = container.querySelector<HTMLTextAreaElement>('.agent-question-card-textarea')!;
    fireEvent.keyDown(textarea, { key: 'Enter', metaKey: true });
    expect(apiMocks.resolveAgentQuestion).toHaveBeenCalledWith(
      'sess-a',
      'q-1',
      { kind: 'candidate', index: 0 },
      undefined,
    );
  });

  it('chapter-content:* escalation questions render writing plan confirmation title', () => {
    seedStore({
      pendingQuestionsBySession: {
        'sess-a': [
          question({
            questionId: 'chapter-content:ep-6:plan-escalate',
            question: '确认本章主线走向？',
            candidates: [{ headline: '方案 A' }],
          }),
        ],
      },
    });
    const { container } = render(<CandidateQuestionCard />);
    expect(container.querySelector('.agent-question-card-label')?.textContent).toBe(
      '写作规划待确认',
    );
  });

  it('distinguishes research suspension, plan escalation, and draft review labels including manualChapter bare questionIds', () => {
    seedStore({
      pendingQuestionsBySession: {
        'sess-a': [
          question({
            questionId: 'chapter-content:research:ep-8:r1',
            question: '写前核查发现资料矛盾',
            candidates: [{ headline: '继续讨论' }],
          }),
          question({
            questionId: 'chapter-content:review:ep-8:r2',
            question:
              '章节核查或审读发现仍需讨论的内容问题。原生检查点与已有候选已经保留；请说明先解决什么，或保留草稿结束本轮。',
            candidates: [{ headline: '保留草稿，先讨论问题' }],
          }),
          question({
            questionId: 'chapter-content:manual-run-1',
            question:
              '写前资料核查连续 3 轮仍存在未补齐缺漏，本章尚未开写正文。\n\n未补齐核查缺漏：\n1. 缺少城门换防时间（核查线索：查第5章）',
            candidates: [{ headline: '认可规避方案，直接按当前规划开写' }],
          }),
          question({
            questionId: 'chapter-content:manual-run-2',
            question:
              '写前自查核对发现以下待确认冲突，本章尚未开写正文。\n\n发现的冲突：\n1. 场次时间线与前章冲突',
            candidates: [{ headline: '返回对话修改设定或大纲后再重跑' }],
          }),
          question({
            questionId: 'chapter-content:manual-run-3',
            question:
              '写前规划审核发现结构性冲突或硬缺口，本章尚未开写正文。\n\n主要冲突：\n1. 红线约束：提前泄密',
            candidates: [{ headline: '按审阅意见修正规划并继续写' }],
          }),
          question({
            questionId: 'chapter-content:manual-run-4',
            question:
              '章节写前核查发现待确认问题，本章尚未开写正文。\n\n请先返回对话补充说明，或取消本轮写章。',
            candidates: [{ headline: '返回对话补充说明' }],
          }),
        ],
      },
    });
    const { container } = render(<CandidateQuestionCard />);
    const labels = Array.from(container.querySelectorAll('.agent-question-card-label')).map(
      (el) => el.textContent,
    );
    expect(labels).toEqual([
      '写前核查待确认',
      '章稿审读待确认',
      '写前核查待确认',
      '写前核查待确认',
      '写作规划待确认',
      '写前核查待确认',
    ]);
  });

  it('R27-4a/P2-1: strips ep IDs in question & headline while preserving Markdown indent and hard breaks', () => {
    const readContextChoices = [
      {
        episodeId: 'ep-10',
        selection: {
          version: 1 as const,
          hBoundary: 'target-chapter' as const,
          pov: 'author' as const,
        },
      },
    ];
    useAppStore.setState({
      agentSessionId: 's1',
      pendingQuestionsBySession: {
        s1: [
          question({
            questionId: 'read-context:q10',
            question: '请确认撰写第 10 章（ep-10）时的故事查阅范围：  \n第二行\n\n- 外层\n  - 内层',
            candidates: [{ headline: '查看第 10 章（ep-10）范围' }],
            readContextChoices,
          }),
        ],
      },
    });
    const { container } = render(<CandidateQuestionCard />);
    const qEl = container.querySelector('.agent-question-card-question')!;
    expect(qEl.textContent).toContain('请确认撰写第 10 章时的故事查阅范围：');
    expect(qEl.textContent).not.toContain('ep-10');
    expect(qEl.querySelector('br')).not.toBeNull();
    expect(qEl.querySelector('ul ul li')?.textContent).toBe('内层');
    expect(container.querySelector('.agent-question-candidate-headline')?.textContent).toBe(
      '查看第 10 章范围',
    );
    expect(
      useAppStore.getState().pendingQuestionsBySession['s1']?.[0]?.readContextChoices?.[0]
        ?.episodeId,
    ).toBe('ep-10');
  });
});
