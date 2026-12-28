// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MacroReviewReport } from '@closure/shared-contracts';
import { MacroReviewCenter } from '../src/features/macro-review/MacroReviewCenter';
import { formatMacroIssueText } from '../src/features/macro-review/MacroReviewPulseCard';
import { useAppStore } from '../src/shared/store/appStore';
import { useMacroReviewStore } from '../src/shared/store/macroReviewStore';
import { runProjectResets } from '../src/shared/store/resetRegistry';

const PROJECT_PATH = '/projects/demo-book';

function makeReport(overrides?: Partial<MacroReviewReport>): MacroReviewReport {
  return {
    reviewId: 'rev-vol-1',
    projectId: 'proj-1',
    scopeLevel: 'volume',
    targetId: 'vol-1',
    milestoneIncluded: false,
    startChapterOrder: 1,
    endChapterOrder: 8,
    chapterSetSha256: 'abc123',
    ratingScope: 'general',
    status: 'completed',
    stale: true,
    staleReason: 'chapter_edited',
    layer1: {
      chapterCount: 8,
      craftRatio: 0.75,
      indulgentRatio: 0.25,
      coldCraftStreak: 6,
      findings: [
        {
          id: 'f-local',
          issueCode: 'depiction_repetition_fatigue',
          severity: 'warning',
          chapterIds: ['ch-2'],
          params: {},
          evidenceExcerpts: ['黑大衣在风中猎猎作响'],
          retconBridgeRecommended: false,
        },
        {
          id: 'f-retcon',
          issueCode: 'world_amnesia_zero_aftermath',
          severity: 'blocker',
          chapterIds: ['ch-1', 'ch-5'],
          params: {},
          retconBridgeRecommended: true,
        },
      ],
      metrics: {},
    },
    layer2: {
      readingPullSummary: '前四章钩子很足，第五章开始放缓。',
      pivotSuggestion: '把港口线提前两章与主线相撞。',
      chapterPulses: [
        { chapterId: 'ch-1', order: 1, pullScore: 5, note: '开篇抓住人' },
        { chapterId: 'ch-2', order: 2, pullScore: 2, note: '略平' },
      ],
      coreTasteFulfillment: '角色偏爱感写得很鲜活。',
      livingHumanVsCraftAssessment: '整体有活人感。',
      dualEmotionFlowAssessment: '张弛合适。',
      highlights: [
        {
          id: 'hl-1',
          chapterId: 'ch-1',
          excerpt: '雨停在旧灯罩边缘，她把半截冷面包推过桌面。',
          reason: '克制却有温度的关系细节',
          ratingScope: 'general',
        },
      ],
      skipRiskRanges: [],
    },
    conflicts: [
      {
        id: 'cf-1',
        topic: '第 2 章外貌回味是否重复',
        layer1Position: '短窗口内重复出现 3 次',
        layer2Position: '光影角度变化自然，读起来舒服',
        resolution: undefined,
      },
    ],
    handoff: {
      autoFacts: [
        {
          id: 'af-1',
          code: 'injury_state',
          chapterIds: ['ch-3'],
          params: {},
          summary: '主角左臂伤势尚未痊愈。',
        },
      ],
      proposedMandates: [
        {
          id: 'md-1',
          targetScope: 'outline',
          proposal: '下卷第 1 章先补写港口封锁余波',
          rationale: '接住第 1 章炸毁粮仓的后果',
          approvalState: 'pending_author_approval',
        },
      ],
    },
    createdAtMs: 1_000,
    updatedAtMs: 2_000,
    ...overrides,
  };
}

function createWorldMock() {
  const report = makeReport();
  const listItem = {
    reviewId: report.reviewId,
    projectId: report.projectId,
    scopeLevel: report.scopeLevel,
    targetId: report.targetId,
    milestoneIncluded: false,
    startChapterOrder: 1,
    endChapterOrder: 8,
    ratingScope: 'general' as const,
    status: report.status,
    stale: true,
    staleReason: 'chapter_edited',
    report,
    authorHighlights: ['雨夜那段留白很稳'],
    approvedMandates: [],
    costEstimate: {
      estimatedChunks: 2,
      estimatedInputTokens: 12000,
      estimatedOutputTokens: 2400,
      estimatedTotalTokens: 14400,
      estimatedUsdLow: 0.04,
      estimatedUsdHigh: 0.09,
      acpMode: false,
    },
    actualUsage: null,
    chunks: [],
    unread: false,
  };

  return {
    listMacroReviews: vi.fn(async () => ({
      items: [listItem],
      unreadCount: 0,
      backfillProgress: { done: 3, total: 8 },
    })),
    runMacroReviewPulse: vi.fn(async () => ({
      report: makeReport({ status: 'layer1_ready', layer2: undefined }),
      costEstimate: listItem.costEstimate,
      volumeRetrospectiveHandoffMarkdown: '',
      fromCache: false,
      persisted: true,
      sandboxReadonly: false,
      requiresPatchApproval: true,
      backfillProgress: { done: 5, total: 8 },
    })),
    runMacroReviewLayer2: vi.fn(async () => ({
      report,
      costEstimate: listItem.costEstimate,
      volumeRetrospectiveHandoffMarkdown: '',
      fromCache: false,
      persisted: true,
      sandboxReadonly: false,
      requiresPatchApproval: true,
      chunks: [],
      reusedChunkCount: 0,
      refusedChunkCount: 0,
      rescuedChunkCount: 0,
      failedChunkCount: 0,
      cancelled: false,
      actualUsage: { inputTokens: 10000, outputTokens: 2000 },
    })),
    cancelMacroReview: vi.fn(async () => ({ cancelled: true, reviewId: report.reviewId })),
    updateMacroReviewDecisions: vi.fn(async (input: Record<string, unknown>) => ({
      item: {
        ...listItem,
        authorHighlights:
          (input.authorHighlights as string[] | undefined) ?? listItem.authorHighlights,
      },
      promotedExemplarCount: input.promoteHighlightsToExemplars ? 1 : 0,
      retainedHindsightCount: input.retainHighlightsToHindsight ? 1 : 0,
    })),
    readMacroReviewTelemetry: vi.fn(async () => ({
      filePath: '.closure/diagnostics/macro-upstream-telemetry.jsonl',
      totalLines: 1,
      entries: [
        {
          runId: 'run-diag-1',
          reviewId: report.reviewId,
          projectId: 'proj-1',
          scopeLevel: 'volume' as const,
          targetId: 'vol-1',
          timestampIso: '2026-12-26T00:00:00Z',
          refusalDegraded: false,
          entries: [
            {
              issueCode: 'world_amnesia_zero_aftermath' as const,
              upstreamModule: 'world-state',
              severity: 'blocker' as const,
              chapterIds: ['ch-1'],
              retconBridgeRecommended: true,
            },
          ],
        },
      ],
    })),
  };
}

describe('MacroReviewCenter', () => {
  let worldMock: ReturnType<typeof createWorldMock>;

  beforeEach(() => {
    worldMock = createWorldMock();
    (window as unknown as { closureDesktop: { world: typeof worldMock } }).closureDesktop = {
      world: worldMock,
    };
    useMacroReviewStore.getState().reset();
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: { path: PROJECT_PATH, name: 'Demo', projectId: 'proj-1' } as never,
      novelChapters: [
        {
          id: 'ch-1',
          title: '第一章',
          sortOrder: 0,
          status: 'final',
          contentFile: 'chapters/01.md',
        } as never,
        {
          id: 'ch-2',
          title: '第二章',
          sortOrder: 1,
          status: 'final',
          contentFile: 'chapters/02.md',
        } as never,
      ],
      creativeFields: { outline: { phases: [{ id: 'vol-1', title: '第一卷' }] } } as never,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('renders 3-column report, backfill badge, stale notice, and lazy telemetry', async () => {
    render(<MacroReviewCenter projectPath={PROJECT_PATH} projectId="proj-1" />);
    await waitFor(() => expect(screen.getByTestId('macro-columns')).toBeTruthy());
    expect(screen.queryByTestId('macro-backfill-badge')).toBeNull();
    expect(screen.getByTestId('macro-stale-notice')).toBeTruthy();
    expect(screen.getByTestId('macro-col-findings')).toBeTruthy();
    expect(screen.getByTestId('macro-col-handoff')).toBeTruthy();
    expect(screen.getByTestId('macro-col-reader')).toBeTruthy();
    expect(worldMock.readMacroReviewTelemetry).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('macro-telemetry-toggle'));
    await waitFor(() => expect(worldMock.readMacroReviewTelemetry).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('macro-backfill-badge').textContent).toContain('3/8');
    expect(await screen.findByText('run-diag-1')).toBeTruthy();
  });

  it('runs free pulse check, shows cost card, supports Layer 2 launch & cancel', async () => {
    render(<MacroReviewCenter projectPath={PROJECT_PATH} projectId="proj-1" />);
    await waitFor(() => expect(worldMock.listMacroReviews).toHaveBeenCalled());

    fireEvent.click(screen.getByTestId('macro-run-unit-btn'));
    await waitFor(() => {
      expect(worldMock.runMacroReviewPulse).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('macro-pulse-card')).toBeTruthy();
    });
    expect(screen.getByTestId('macro-cost-estimate-badge').textContent).toContain('14400');

    let resolveL2!: (val: Awaited<ReturnType<typeof worldMock.runMacroReviewLayer2>>) => void;
    worldMock.runMacroReviewLayer2.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveL2 = resolve;
        }),
    );
    fireEvent.click(screen.getByTestId('macro-start-l2-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('macro-cancel-l2-btn')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('macro-cancel-l2-btn'));
    await waitFor(() => {
      expect(worldMock.cancelMacroReview).toHaveBeenCalledTimes(1);
    });
    resolveL2({
      report: makeReport({ status: 'cancelled' }),
      costEstimate: {
        estimatedChunks: 2,
        estimatedInputTokens: 12000,
        estimatedOutputTokens: 2400,
        estimatedTotalTokens: 14400,
        estimatedUsdLow: 0.04,
        estimatedUsdHigh: 0.09,
        acpMode: false,
      },
      volumeRetrospectiveHandoffMarkdown: '',
      fromCache: false,
      persisted: true,
      sandboxReadonly: false,
      requiresPatchApproval: true,
      chunks: [],
      reusedChunkCount: 0,
      refusedChunkCount: 0,
      rescuedChunkCount: 0,
      failedChunkCount: 0,
      cancelled: true,
      actualUsage: { inputTokens: 0, outputTokens: 0 },
    });
  });

  it('disables paid Layer 2 in 00000 read-only sandbox preview', async () => {
    worldMock.runMacroReviewPulse.mockResolvedValueOnce({
      report: makeReport({ status: 'layer1_ready', layer2: undefined }),
      costEstimate: {
        estimatedChunks: 1,
        estimatedInputTokens: 4000,
        estimatedOutputTokens: 800,
        estimatedTotalTokens: 4800,
        estimatedUsdLow: 0.01,
        estimatedUsdHigh: 0.02,
        acpMode: false,
      },
      volumeRetrospectiveHandoffMarkdown: '',
      fromCache: false,
      persisted: false,
      sandboxReadonly: true,
      requiresPatchApproval: false,
      backfillProgress: { done: 0, total: 0 },
    });

    render(<MacroReviewCenter projectPath={PROJECT_PATH} projectId="proj-1" />);
    fireEvent.click(screen.getByTestId('macro-run-milestone-btn'));
    await waitFor(() => expect(screen.getByTestId('macro-sandbox-notice')).toBeTruthy());
    expect((screen.getByTestId('macro-start-l2-btn') as HTMLButtonElement).disabled).toBe(true);
  });

  it('handles mandate checkbox, conflict choice, and highlight promotion', async () => {
    render(<MacroReviewCenter projectPath={PROJECT_PATH} projectId="proj-1" />);
    await waitFor(() => expect(screen.getByTestId('macro-mandate-md-1')).toBeTruthy());

    fireEvent.click(screen.getByTestId('macro-mandate-md-1'));
    await waitFor(() => {
      expect(worldMock.updateMacroReviewDecisions).toHaveBeenCalledWith(
        expect.objectContaining({
          mandateStates: { 'md-1': 'approved' },
          approvedMandates: ['下卷第 1 章先补写港口封锁余波'],
        }),
      );
    });

    fireEvent.click(screen.getByTestId('macro-conflict-l2-cf-1'));
    await waitFor(() => {
      expect(worldMock.updateMacroReviewDecisions).toHaveBeenCalledWith(
        expect.objectContaining({ conflictResolutions: { 'cf-1': 'follow_layer2' } }),
      );
    });

    fireEvent.click(screen.getByTestId('macro-promote-hl-1'));
    await waitFor(() => {
      expect(worldMock.updateMacroReviewDecisions).toHaveBeenCalledWith(
        expect.objectContaining({
          promoteHighlightsToExemplars: [expect.objectContaining({ id: 'hl-1' })],
          retainHighlightsToHindsight: [expect.objectContaining({ id: 'hl-1' })],
        }),
      );
    });
  });

  it('resets standalone macroReviewStore on project switch', async () => {
    await useMacroReviewStore.getState().loadList(PROJECT_PATH, 'proj-1');
    expect(useMacroReviewStore.getState().items.length).toBe(1);
    act(() => {
      runProjectResets({
        reason: 'switch',
        previousProjectPath: PROJECT_PATH,
        nextProjectPath: '/other',
      });
    });
    expect(useMacroReviewStore.getState().items.length).toBe(0);
    expect(useMacroReviewStore.getState().selectedReviewId).toBeNull();
  });

  it('slices volume pulse to current phase chapters and falls back to recent 30 chapters without outline mapping', async () => {
    const chapters = Array.from({ length: 40 }, (_, i) => ({
      id: `ch-${i + 1}`,
      title: `第${i + 1}章`,
      sortOrder: i,
      status: 'final',
      contentFile: `chapters/${i + 1}.md`,
    }));
    const episodes = Array.from({ length: 40 }, (_, i) => ({
      id: `ep-${i + 1}`,
      index: i,
      phase_ref: i < 10 ? 'vol-1' : 'vol-2',
    }));
    useAppStore.setState({
      novelChapters: chapters as never,
      creativeFields: {
        outline: {
          phases: [
            { id: 'vol-1', title: '第一卷' },
            { id: 'vol-2', title: '第二卷' },
          ],
        },
        episode_outlines: episodes,
      } as never,
    });

    const { unmount } = render(
      <MacroReviewCenter projectPath={PROJECT_PATH} projectId="proj-1" currentChapterId="ch-3" />,
    );
    await waitFor(() => expect(worldMock.listMacroReviews).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId('macro-run-volume-btn'));
    await waitFor(() => {
      expect(worldMock.runMacroReviewPulse).toHaveBeenLastCalledWith(
        expect.objectContaining({
          scopeLevel: 'volume',
          targetId: 'vol-1',
          volumeIndex: 1,
          chapterIds: chapters.slice(0, 10).map((c) => c.id),
        }),
      );
    });
    unmount();

    worldMock.listMacroReviews.mockClear();
    useAppStore.setState({ creativeFields: {} as never });
    render(<MacroReviewCenter projectPath={PROJECT_PATH} projectId="proj-1" />);
    await waitFor(() => expect(worldMock.listMacroReviews).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByTestId('macro-run-volume-btn'));
    await waitFor(() => {
      expect(worldMock.runMacroReviewPulse).toHaveBeenLastCalledWith(
        expect.objectContaining({
          scopeLevel: 'volume',
          chapterIds: chapters.slice(-30).map((c) => c.id),
        }),
      );
    });
  });

  it('strips internal [volume_retrospective_handoff] prompt tags when rendering autoFacts', async () => {
    const taggedReport = makeReport({
      handoff: {
        autoFacts: [
          {
            id: 'volume_retrospective_handoff',
            code: 'volume_retrospective_handoff',
            chapterIds: [],
            params: { volumeId: 'vol-1', volumeIndex: 1 },
            summary: [
              '[volume_retrospective_handoff volume="第一卷" index=1 chapters=1-8]',
              'fulfillment=3/5 (60%) | overdue=1 | pacing=chapters=8 avgWords=2750 range=2500-3100 unresolvedThreads=2',
              '[carry_over_foreshadows]',
              '- (foreshadow/open deadline<=ch12) 旧怀表: 尚未揭晓来源',
              '[carry_over_info_gaps]',
              '- 暗巷密信: 读者已知而主角未知',
              '[volume_character_growth]',
              '- 主角.伤势: 负伤 -> 痊愈',
              '[author_highlights]',
              '- 雨夜那段留白很稳',
              '[next_volume_mandates]',
              '- 下卷开篇补写港口封锁余波',
              '[/volume_retrospective_handoff]',
            ].join('\n'),
          },
        ],
        proposedMandates: [],
      },
    });
    worldMock.listMacroReviews.mockResolvedValueOnce({
      items: [
        {
          reviewId: taggedReport.reviewId,
          projectId: taggedReport.projectId,
          scopeLevel: taggedReport.scopeLevel,
          targetId: taggedReport.targetId,
          milestoneIncluded: false,
          startChapterOrder: 1,
          endChapterOrder: 8,
          ratingScope: 'general' as const,
          status: taggedReport.status,
          stale: false,
          staleReason: undefined,
          report: taggedReport,
          authorHighlights: [],
          approvedMandates: [],
          costEstimate: {
            estimatedChunks: 1,
            estimatedInputTokens: 1000,
            estimatedOutputTokens: 200,
            estimatedTotalTokens: 1200,
            estimatedUsdLow: 0.01,
            estimatedUsdHigh: 0.02,
            acpMode: false,
          },
          actualUsage: null,
          chunks: [],
          unread: false,
        },
      ],
      unreadCount: 0,
      backfillProgress: { done: 8, total: 8 },
    });

    render(<MacroReviewCenter projectPath={PROJECT_PATH} projectId="proj-1" />);
    const col = await screen.findByTestId('macro-col-handoff');
    expect(col.textContent).toContain('第 1 卷「第一卷」（第 1-8 章）交接摘要');
    expect(col.textContent).toContain('承诺兑现 3/5 (60%)');
    expect(col.textContent).toContain('旧怀表: 尚未揭晓来源');
    expect(col.textContent).toContain('延续伏笔');
    expect(col.textContent).toContain('未解信息差');
    expect(col.textContent).toContain('角色变化');
    expect(col.textContent).not.toContain('[volume_retrospective_handoff');
    expect(col.textContent).not.toContain('[/volume_retrospective_handoff]');
    expect(col.textContent).not.toContain('[carry_over_foreshadows]');
    expect(col.textContent).not.toContain('(foreshadow/open');
    expect(col.textContent).not.toContain('fulfillment=');
  });

  it('Fix Wave #16C: formatMacroIssueText attributes character_voice_drift alerts with character name', () => {
    const tFn = (k: string) => k;
    expect(
      formatMacroIssueText(
        {
          issueCode: 'character_voice_drift',
          params: { characterName: '林晚晴' },
        },
        tFn,
      ),
    ).toBe('林晚晴 · cocreation.macroReview.issue.characterVoiceDrift');
    expect(
      formatMacroIssueText(
        {
          issueCode: 'character_voice_drift',
          params: {},
          evidenceExcerpts: ['【陈暮】'],
        },
        tFn,
      ),
    ).toBe('陈暮 · cocreation.macroReview.issue.characterVoiceDrift');
  });
});
