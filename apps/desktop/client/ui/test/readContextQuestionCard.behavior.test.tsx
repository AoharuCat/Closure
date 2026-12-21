/**
 * 原生阅读范围提问（read-context:）：CandidateQuestionCard 的选择前可见时钟/登记状态与作者选择。
 *
 * 合法类型的展示夹具，不代表原生权威或 App 验收（作者选择与时效/权威核验全在原生侧）：
 * - 无预选默认；无自写框，只按原生候选 index 提交；
 * - 选择前常显实际认知时间（精确大整数 / 负 40 位时点字符串）、旧版记录顺序、未绑定、未提供；
 * - 全局登记提示只取元数据 reason；元数据/选择缺省 = 未提供，不推断「无登记域」、不编造 label/unit；
 * - 标签/元数据纯文本渲染；提交在途禁用；同 questionId 的原生 ref 变化即重置选择。
 * 常规方法论/开放提问路径由 agentQuestionCard.test.tsx 回归覆盖。
 */
import { act, cleanup, render, screen } from '@testing-library/react';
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

import { CandidateQuestionCard } from '../src/features/agent-panel/CandidateQuestionCard';
import { useAppStore } from '../src/shared/store/appStore';
import type { PendingQuestionView } from '../src/shared/store/agentDiffSlice';

type Choice = NonNullable<PendingQuestionView['readContextChoices']>[number];
type DomainRef = NonNullable<Choice['selection']['ordinalDomainRef']>;
type QuestionRef = NonNullable<PendingQuestionView['readContextQuestion']>;

const QID = 'read-context:q-r';
const BIG = '9007199254740993';
const NEG40 = '-1234567890123456789012345678901234567890';
// 合法类型的展示用登记来源（非原生权威）：sameReadOrdinalDomain 会比较来源身份与来源修订；
// 两个域共用同一登记来源，只以 domainId/revision 区分；来源与哈希不应出现在可见文本中。
const SOURCE: DomainRef['registrationSource'] = {
  work: { namespace: 'project', workId: 'work-1', registryId: 'project-1' },
  domain: 'project-document',
  sourceId: 'project.yaml',
  clock: 'project-document-version',
  revision: '1',
  contentHash: 'a'.repeat(64),
};
const DYNASTY: DomainRef = {
  workId: 'work-1',
  domainId: 'dynasty',
  revision: 'rev-3',
  registrationSource: SOURCE,
};
const MOON: DomainRef = {
  workId: 'work-1',
  domainId: 'moon-count',
  revision: 'rev-1',
  registrationSource: SOURCE,
};
const SUBMIT = '提交答案';

function choice(clock: Partial<Choice['selection']> = {}): Choice {
  return {
    episodeId: 'episode-1',
    selection: {
      version: 1,
      hBoundary: 'target-chapter',
      pov: 'character',
      characterSubjectId: 'character-1',
      ...clock,
    },
  };
}

function ref(shaChar: string): QuestionRef {
  return {
    projectPath: '/proj-a',
    sessionId: 'sess-a',
    conversationId: '1',
    entryId: '11',
    questionId: QID,
    sha256: shaChar.repeat(64),
  };
}

function readQuestion(partial: Partial<PendingQuestionView> = {}): PendingQuestionView {
  return {
    questionId: QID,
    question: '按哪个阅读范围续写？',
    candidates: [
      { headline: '王朝纪年阅读范围', detail: '原生说明：目标章节与视角。' },
      { headline: '月数阅读范围' },
      { headline: '旧版记录顺序范围' },
      { headline: '不限时间范围' },
    ],
    readContextChoices: [
      choice({ ordinalDomainRef: DYNASTY, ordinalPoint: BIG }),
      choice({ ordinalDomainRef: MOON, ordinalPoint: NEG40 }),
      choice({ storyTime: 7 }),
      choice(),
    ],
    ordinalDomains: {
      status: 'available',
      options: [{ ref: DYNASTY, label: '<b>王朝纪年</b>', unit: '年' }],
    },
    readContextQuestion: ref('a'),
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
    pendingQuestionsBySession: { 'sess-a': [readQuestion()] },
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

describe('CandidateQuestionCard：原生阅读范围提问', () => {
  it('无预选默认、无自写框：只按作者显式选中的原生候选 index 提交', async () => {
    seedStore();
    const { container } = render(<CandidateQuestionCard />);
    expect(screen.getByText('选择阅读范围')).toBeInTheDocument();
    expect(screen.getByRole('radiogroup', { name: '选择阅读范围' })).toBeInTheDocument();
    expect(
      screen.getByText('决定 AI 本次查资料和写章时能看到哪些内容，选中确认后即生效。'),
    ).toBeInTheDocument();
    expect(container.querySelector('.agent-question-card-textarea')).toBeNull();
    const radios = screen.getAllByRole('radio');
    expect(radios).toHaveLength(4);
    for (const radio of radios) expect(radio).not.toBeChecked();
    const submit = screen.getByRole('button', { name: SUBMIT });
    expect(submit).toBeDisabled();

    await userEvent.click(screen.getByRole('radio', { name: '月数阅读范围' }));
    expect(submit).toBeEnabled();
    await userEvent.click(submit);
    expect(apiMocks.resolveAgentQuestion).toHaveBeenCalledTimes(1);
    expect(apiMocks.resolveAgentQuestion.mock.calls[0]?.slice(0, 3)).toEqual([
      'sess-a',
      QID,
      { kind: 'candidate', index: 1 },
    ]);
  });

  it('选择前常显实际时钟：精确时点字符串、真实 label/unit、无元数据不编造、旧版记录顺序与未绑定如实区分', async () => {
    seedStore();
    const { container } = render(<CandidateQuestionCard />);
    expect(screen.getByText(`故事时间上限：<b>王朝纪年</b> ${BIG} 年（修订 rev-3）`)).toBeVisible();
    expect(screen.getByText(`故事时间上限：moon-count ${NEG40}（修订 rev-1）`)).toBeVisible();
    expect(screen.getByText('按旧版记录顺序截断至第 7 条（不限故事时间）')).toBeVisible();
    expect(screen.getByText('时间范围：不限故事时间点')).toBeVisible();
    expect(container.querySelector('b')).toBeNull();
    expect(container.textContent).not.toContain('a'.repeat(64));
    expect(screen.queryByRole('status')).toBeNull();
    // 阅读范围卡的说明默认可见，点击折叠按钮可收起、再点可展开。
    const detailToggle = container.querySelector('.agent-question-candidate-detail-toggle')!;
    expect(detailToggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('原生说明：目标章节与视角。')).toBeVisible();
    await userEvent.click(detailToggle);
    expect(detailToggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('原生说明：目标章节与视角。')).toBeNull();
    await userEvent.click(detailToggle);
    expect(detailToggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('原生说明：目标章节与视角。')).toBeVisible();
    expect(apiMocks.resolveAgentQuestion).not.toHaveBeenCalled();
  });

  it.each([
    [
      'no-registered-ordinal-domain',
      '本书尚未设置故事时间标尺，本次不按故事时间点截断。',
      '暂时无法读取故事时间标尺，本次不按故事时间点截断。',
    ],
    [
      'registration-unavailable',
      '暂时无法读取故事时间标尺，本次不按故事时间点截断。',
      '本书尚未设置故事时间标尺，本次不按故事时间点截断。',
    ],
  ] as const)('登记元数据 unbound（%s）只显示对应的如实提示', (reason, shown, absent) => {
    seedStore({
      pendingQuestionsBySession: {
        'sess-a': [
          readQuestion({
            ordinalDomains: { status: 'unbound', reason },
            readContextChoices: [choice({ storyTime: 7 }), choice(), choice(), choice()],
          }),
        ],
      },
    });
    render(<CandidateQuestionCard />);
    expect(screen.getByRole('status')).toHaveTextContent(shown);
    expect(screen.queryByText(absent)).toBeNull();
  });

  it('元数据缺省 = 未提供：不出登记提示、不推断无登记域，有序数选择只用真实 domainId/revision/时点', () => {
    seedStore({
      pendingQuestionsBySession: { 'sess-a': [readQuestion({ ordinalDomains: undefined })] },
    });
    render(<CandidateQuestionCard />);
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getByText(`故事时间上限：dynasty ${BIG}（修订 rev-3）`)).toBeVisible();
    expect(screen.queryByText(/王朝纪年<\/b>/)).toBeNull();
  });

  it('原生提问缺选择数据：每个候选选择前如实标「未提供」，不显示为未绑定、不推断无登记域', () => {
    seedStore({
      pendingQuestionsBySession: {
        'sess-a': [readQuestion({ readContextChoices: undefined, ordinalDomains: undefined })],
      },
    });
    render(<CandidateQuestionCard />);
    expect(screen.getAllByText('时间范围：未提供时间点信息')).toHaveLength(4);
    expect(screen.queryByText('时间范围：不限故事时间点')).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getAllByRole('radio')).toHaveLength(4);
  });

  it('提交在途：原生候选 radio 与提交钮禁用（防重复提交）', () => {
    seedStore({ submittingQuestionIds: { [QID]: true } });
    render(<CandidateQuestionCard />);
    for (const radio of screen.getAllByRole('radio')) expect(radio).toBeDisabled();
    expect(screen.getByRole('button', { name: '提交中…' })).toBeDisabled();
  });

  it('同 questionId 的原生 ref（sha256）变化：选择态重置，提交回到禁用', async () => {
    seedStore();
    render(<CandidateQuestionCard />);
    await userEvent.click(screen.getByRole('radio', { name: '王朝纪年阅读范围' }));
    expect(screen.getByRole('radio', { name: '王朝纪年阅读范围' })).toBeChecked();
    expect(screen.getByRole('button', { name: SUBMIT })).toBeEnabled();

    act(() => {
      useAppStore.setState({
        pendingQuestionsBySession: { 'sess-a': [readQuestion({ readContextQuestion: ref('b') })] },
      } as any);
    });
    for (const radio of screen.getAllByRole('radio')) expect(radio).not.toBeChecked();
    expect(screen.getByRole('button', { name: SUBMIT })).toBeDisabled();
    expect(apiMocks.resolveAgentQuestion).not.toHaveBeenCalled();
  });
});
