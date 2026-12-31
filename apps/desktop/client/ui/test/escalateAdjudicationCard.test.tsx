/**
 * 09-13 子3 W5（design §4.2 / D-d）：escalate 灰区裁决卡（EscalateAdjudicationCard）测试。
 *
 * 覆盖：
 * - 数据源 = escalateFindingsBySession[sid]（勿读 chapter_review metadata——F5 定谳）渲染
 *   findings（severity 色分/quote/subClass）+ 补充说明框。
 * - 勾选路由：全接受 → reviewAcceptFinal(undefined, sid)（resume accept——StoryDecision 登记
 *   在服务侧单源，UI 零登记代码）；含修订 → reviewRedo(合成 feedback, sid)；全未勾或全忽略 →
 *   提交禁用。
 * - 合成 feedback 格式（synthesizeEscalateFeedback 单源——reviewPhaseHelpers.test 已钉格式；
 *   此处断言接线透传 + 补充说明并入）。
 * - 再点同钮 = 取消勾选（三态互斥可回退）；放弃 → reviewAbort(sid)。
 */
import { act, cleanup, screen, render } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EscalateAdjudicationCard } from '../src/features/writing/EscalateAdjudicationCard';
import { ArtifactCard, isInternalJsonPathQuote } from '../src/features/writing/ChainArtifactCard';
import { useAppStore } from '../src/shared/store/appStore';
import {
  applyChainNodeDone,
  CHAIN_RUN_SENTINEL_NODE_ID,
} from '../src/shared/store/chainStreamBuffer';
import { useChapterReviewStore } from '../src/shared/store/chapterReviewStore';
import type { EscalateFindingsEntry } from '../src/shared/store/chainTimeline';

const ENTRY: EscalateFindingsEntry = {
  source: 'reader-audit',
  runId: 'run-reader-shown',
  route: 'escalate_user',
  chapterId: 'ch_001',
  items: [
    {
      severity: 'block',
      subClass: '设定矛盾',
      quote: '林晚秋知道保险柜密码',
      location: '第3场',
      explanation: '与第7章知情圈设定冲突',
    },
    {
      severity: 'warn',
      subClass: '叙事机会',
      quote: '瞒了七年的翻转线',
      location: '第5场',
      explanation: '若接受为真相可开启翻转线',
    },
  ],
  at: 1,
};

/** null = 无条目（键缺席形态）；缺省 = ENTRY。显式传 null 勿传 undefined（默认参陷阱）。 */
function seed(entry: EscalateFindingsEntry | null = ENTRY) {
  const reviewAcceptFinal = vi.fn().mockResolvedValue(undefined);
  const reviewRedo = vi.fn().mockResolvedValue(undefined);
  const reviewAbort = vi.fn().mockResolvedValue(undefined);
  useAppStore.setState({
    resolvedLocale: 'en-US',
    escalateFindingsBySession: entry ? { 'sess-esc': entry } : {},
    chainRunBySession: {},
  } as any);
  useChapterReviewStore.setState({
    reviewResumingBySession: {},
    reviewAcceptFinal,
    reviewRedo,
    reviewAbort,
  } as any);
}

const getActions = () =>
  useChapterReviewStore.getState() as unknown as {
    reviewAcceptFinal: ReturnType<typeof vi.fn>;
    reviewRedo: ReturnType<typeof vi.fn>;
    reviewAbort: ReturnType<typeof vi.fn>;
  };

beforeEach(() => {
  seed();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const pickBtn = (itemIdx: number, choice: 'accept' | 'revise' | 'ignore') =>
  screen
    .getAllByRole('group')
    .at(itemIdx)
    ?.querySelector(`.writing-escalate-pc-btn--${choice}`) as HTMLElement;

describe('EscalateAdjudicationCard — 渲染 + 路由（D-d）', () => {
  it('渲染 findings（数据源 = escalateFindingsBySession）+ 空勾选提交禁用', () => {
    render(<EscalateAdjudicationCard sessionId="sess-esc" />);

    expect(screen.getByText('设定矛盾')).toBeTruthy();
    expect(screen.getByText(/与第7章知情圈设定冲突/)).toBeTruthy();
    expect(screen.getByText('「林晚秋知道保险柜密码」')).toBeTruthy();
    // 全未勾 → 提交禁用 + 提示。
    expect(screen.getByRole('button', { name: /Submit picks/ })).toBeDisabled();
    expect(screen.getByText(/none picked or all ignored/)).toBeTruthy();
  });

  it('条目缺席（无 escalateFindings 键）→ 渲染空（不猜数据）', () => {
    seed(null);
    const { container } = render(<EscalateAdjudicationCard sessionId="sess-esc" />);
    expect(container.querySelector('.writing-escalate')).toBeNull();
  });

  it('全接受 → reviewAcceptFinal(undefined, sid, 合成 feedback)（勾选意见随 accept 携带——服务侧登记 escalate_accepted 可知条目）', async () => {
    render(<EscalateAdjudicationCard sessionId="sess-esc" />);

    await userEvent.click(pickBtn(0, 'accept'));
    await userEvent.click(pickBtn(1, 'accept'));

    const submit = screen.getByRole('button', { name: /Submit picks/ });
    expect(submit).toBeEnabled();
    expect(submit.textContent).toContain('2 accepted');
    expect(submit.textContent).toContain('0 revised');

    await userEvent.click(submit);
    const call = getActions().reviewAcceptFinal.mock.calls[0];
    expect(call[0]).toBeUndefined();
    expect(call[1]).toBe('sess-esc');
    expect(call[3]).toBe(ENTRY);
    expect(String(call[2])).toContain('#1');
    expect(String(call[2])).toContain('接受为真相');
    expect(getActions().reviewRedo).not.toHaveBeenCalled();
  });

  it('全接受 + supplement 非空 → reviewAcceptFinal 第三参携带合成 feedback（CR-5：不静默丢用户输入）', async () => {
    render(<EscalateAdjudicationCard sessionId="sess-esc" />);

    await userEvent.click(pickBtn(0, 'accept'));
    await userEvent.click(pickBtn(1, 'accept'));
    await userEvent.type(screen.getByPlaceholderText(/Supplement/), '以正文为准，翻转线接受');

    await userEvent.click(screen.getByRole('button', { name: /Submit picks/ }));
    const call = getActions().reviewAcceptFinal.mock.calls[0];
    expect(call[0]).toBeUndefined();
    expect(call[1]).toBe('sess-esc');
    expect(call[3]).toBe(ENTRY);
    expect(String(call[2])).toContain('以正文为准，翻转线接受');
    expect(String(call[2])).toContain('接受为真相');
  });

  it('含修订 → reviewRedo(合成 feedback, sid)——勾选即意见 + 补充说明并入', async () => {
    render(<EscalateAdjudicationCard sessionId="sess-esc" />);

    await userEvent.click(pickBtn(0, 'accept'));
    await userEvent.click(pickBtn(1, 'revise'));
    await userEvent.type(screen.getByPlaceholderText(/Supplement/), '维持设定');

    await userEvent.click(screen.getByRole('button', { name: /Submit picks/ }));

    expect(getActions().reviewRedo).toHaveBeenCalledTimes(1);
    const [feedback, sid, source] = getActions().reviewRedo.mock.calls[0] as [
      string,
      string,
      EscalateFindingsEntry,
    ];
    expect(source).toBe(ENTRY);
    expect(sid).toBe('sess-esc');
    expect(feedback).toBe(
      '#1 [林晚秋知道保险柜密码] 接受为真相；#2 [瞒了七年的翻转线] 修订\n补充说明：维持设定',
    );
    expect(getActions().reviewAcceptFinal).not.toHaveBeenCalled();
  });

  it('全忽略 → 提交禁用（忽略不构成裁决）；再点同钮可取消勾选回退', async () => {
    render(<EscalateAdjudicationCard sessionId="sess-esc" />);

    await userEvent.click(pickBtn(0, 'ignore'));
    await userEvent.click(pickBtn(1, 'ignore'));
    expect(screen.getByRole('button', { name: /Submit picks/ })).toBeDisabled();

    // 取消第二条忽略 → 改勾修订 → 可提交。
    await userEvent.click(pickBtn(1, 'ignore'));
    await userEvent.click(pickBtn(1, 'revise'));
    expect(screen.getByRole('button', { name: /Submit picks/ })).toBeEnabled();
  });

  it('放弃 → reviewAbort(sid)；reviewResuming 在途全钮禁用', async () => {
    render(<EscalateAdjudicationCard sessionId="sess-esc" />);
    await userEvent.click(screen.getByRole('button', { name: /Abort chapter/ }));
    expect(getActions().reviewAbort).toHaveBeenCalledWith('sess-esc', ENTRY);

    // 在途：勾选钮 + 提交 + 放弃全禁用。
    act(() => {
      useChapterReviewStore.setState({ reviewResumingBySession: { 'sess-esc': true } } as any);
    });
    expect(pickBtn(0, 'accept')).toBeDisabled();
    expect(screen.getByRole('button', { name: /Submit picks/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Abort chapter/ })).toBeDisabled();
  });

  it('plan-review 本地化徽标/路由/维度并将 grounding 收入折叠明细，且终态 run 不渲染僵尸卡片', () => {
    const planEntry: EscalateFindingsEntry = {
      source: 'plan-review',
      runId: 'run-plan-1',
      route: 'escalate',
      chapterId: 'ch_001',
      items: [
        {
          dimension: 'info-gap-control',
          severity: 'soft',
          grounding: 'chapterBrief.manipulationDirectives[0..1]',
          note: '线索揭示过早',
        },
      ],
      at: 2,
    };
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      escalateFindingsBySession: { 'sess-esc': planEntry },
      chainRunBySession: {
        'sess-esc': { sessionId: 'sess-esc', runId: 'run-plan-1', status: 'paused' },
      },
    } as any);
    const { container, rerender } = render(<EscalateAdjudicationCard sessionId="sess-esc" />);
    expect(container.querySelector('.writing-escalate-tag')?.textContent).toBe('需作者拍板');
    expect(screen.getByText('信息差控制')).toBeTruthy();
    expect(screen.getByText(/审阅升级/)).toBeTruthy();
    expect(container.querySelector('.writing-escalate-grounding')).toBeTruthy();
    expect(container.querySelector('.writing-escalate-grounding-summary')?.textContent).toContain(
      '查看参考定位',
    );
    expect(container.querySelector('.writing-escalate-loc')).toBeNull();

    act(() => {
      useAppStore.setState({
        chainRunBySession: {
          'sess-esc': { sessionId: 'sess-esc', runId: 'run-plan-1', status: 'completed' },
        },
      } as any);
    });
    rerender(<EscalateAdjudicationCard sessionId="sess-esc" />);
    expect(container.querySelector('.writing-escalate')).toBeNull();
  });

  it('plan-review 全部 6 个 canonical 维度均正常本地化，不泄露原始英文键', () => {
    const canonicalDimensions = [
      'drama-quality',
      'book-fit',
      'pacing',
      'info-gap-control',
      'writability',
      'red-line',
    ] as const;
    const planEntry: EscalateFindingsEntry = {
      source: 'plan-review',
      runId: 'run-plan-all-dims',
      route: 'escalate',
      chapterId: 'ch_001',
      items: canonicalDimensions.map((dimension, i) => ({
        dimension,
        severity: dimension === 'red-line' || dimension === 'writability' ? 'hard' : 'soft',
        grounding: `brief.ref[${i}]`,
        note: `note-${i}`,
      })),
      at: 3,
    };

    for (const locale of ['zh-CN', 'en-US'] as const) {
      useAppStore.setState({
        resolvedLocale: locale,
        escalateFindingsBySession: { 'sess-esc': planEntry },
        chainRunBySession: {
          'sess-esc': { sessionId: 'sess-esc', runId: 'run-plan-all-dims', status: 'paused' },
        },
      } as any);
      const { container, unmount } = render(<EscalateAdjudicationCard sessionId="sess-esc" />);
      const renderedDims = [...container.querySelectorAll('.writing-escalate-note b')].map(
        (el) => el.textContent?.trim() ?? '',
      );
      expect(renderedDims).toHaveLength(canonicalDimensions.length);
      canonicalDimensions.forEach((rawDim, idx) => {
        expect(renderedDims[idx]).toBeTruthy();
        expect(renderedDims[idx]).not.toBe(rawDim);
        expect(renderedDims[idx]).not.toContain('writing.review.planEscalate.dimensions');
      });
      unmount();
    }
  });

  it('哨兵 aborted 终帧清除 escalateFindingsBySession[sid]，防止其他消费者读到过期裁决', () => {
    useAppStore.setState({
      escalateFindingsBySession: { 'sess-esc': ENTRY },
      chainRunBySession: {
        'sess-esc': {
          sessionId: 'sess-esc',
          runId: 'run-reader-shown',
          status: 'paused',
          completedNodes: [],
          nodeOutputs: {},
          streaming: false,
          updatedAt: 1,
        },
      },
    } as any);

    applyChainNodeDone(useAppStore, 'sess-esc', {
      runId: 'run-reader-shown',
      nodeId: CHAIN_RUN_SENTINEL_NODE_ID,
      status: 'aborted',
    });

    expect(useAppStore.getState().escalateFindingsBySession['sess-esc']).toBeUndefined();
    expect(useAppStore.getState().chainRunBySession['sess-esc']?.status).toBe('aborted');
  });

  it('ArtifactCard localizes verdict/dimension tokens and folds internal JSON path quotes', () => {
    expect(isInternalJsonPathQuote('chapterBrief.characterProgressions[1]')).toBe(true);
    expect(isInternalJsonPathQuote('episodes[2].beats[0]')).toBe(true);
    expect(isInternalJsonPathQuote('林晚秋的手指搭在铜钥匙上，停了半秒。')).toBe(false);
    expect(isInternalJsonPathQuote('She paused. Then she turned the key.')).toBe(false);

    useAppStore.setState({ resolvedLocale: 'zh-CN' } as any);
    const { container } = render(
      <ArtifactCard
        summary={{
          kind: 'findings',
          verdict: 'escalate',
          summary: '规划审核发现冲突',
          findings: [
            {
              label: 'red-line',
              severity: 'hard',
              quote: 'chapterBrief.characterProgressions[1]',
              note: '越界提前揭晓身份',
            },
            {
              label: 'info-gap-control',
              severity: 'soft',
              quote: '林晚秋的手指搭在铜钥匙上，停了半秒。',
              note: '线索揭示过早',
            },
          ],
          total: 2,
        }}
      />,
    );
    const text = container.textContent ?? '';
    expect(container.querySelector('.writing-artifact-verdict')?.textContent).toBe('审阅升级');
    expect(text).toContain('红线约束');
    expect(text).toContain('信息差控制');
    expect(text).not.toMatch(/\bescalate\b|\bred-line\b|\binfo-gap-control\b/);
    expect(text).not.toContain('「chapterBrief.characterProgressions[1]」');
    expect(text).not.toContain('chapterBrief.characterProgressions[1]');
    expect(text).toContain('查看参考定位');
    expect(text).toContain('「林晚秋的手指搭在铜钥匙上，停了半秒。」');
  });

  it('ArtifactCard sanitizes summary and finding notes from internal field names, entity IDs, and tool calls', () => {
    useAppStore.setState({ resolvedLocale: 'zh-CN' } as any);
    const { container } = render(
      <ArtifactCard
        summary={{
          kind: 'findings',
          verdict: 'escalate',
          summary: '【作者已放行冲突】plotPoints[0] 与 timeHorizon 冲突，请核查 rule-ash-index',
          findings: [
            {
              label: 'info-gap-control',
              severity: 'hard',
              quote: 'chapterBrief.mustHide',
              note: 'mustHide 与 readerKnows 在 manipulationDirectives[0] 矛盾，涉 assetRefs（调用 recall_story(mode="entries")），详见 read_chapters',
            },
          ],
          total: 1,
        }}
      />,
    );
    const text = container.textContent ?? '';
    expect(text).toContain('第1个情节点');
    expect(text).toContain('时间范围');
    expect(text).toContain('相关规则设定');
    expect(text).toContain('本章暂不揭露项');
    expect(text).toContain('读者已知信息');
    expect(text).toContain('第1条人物手法提示');
    expect(text).toContain('关联设定');
    expect(text).not.toMatch(
      /【作者已放行冲突】|plotPoints\[0\]|timeHorizon|rule-ash-index|mustHide|readerKnows|manipulationDirectives\[0\]|assetRefs|recall_story|read_chapters/,
    );
  });
});
