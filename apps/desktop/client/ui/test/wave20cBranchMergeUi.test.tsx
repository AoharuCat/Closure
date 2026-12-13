// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  BranchDryRunMergeReport,
  DeepInquiryBranchMetadata,
  DeepInquiryDetailResult,
  DeepInquiryRunSummary,
} from '@closure/shared-contracts';
import { BranchMergeActionBar } from '../src/features/deep-creative/v2/BranchMergeActionBar';
import { DeepInquiryRunListCard } from '../src/features/deep-creative/v2/DeepInquiryRunListCard';
import { ScenarioLauncherSection } from '../src/features/deep-creative/v2/ScenarioLauncherSection';
import { DeepInquiryFocusStrip } from '../src/features/agent-panel/DeepInquiryFocusStrip';
import {
  DEEP_CREATIVE_HANDOFF_WINDOW_KEY,
  peekDeepCreativeHandoff,
} from '../src/features/deep-creative/v2/deepCreativeHandoff';
import { useAppStore } from '../src/shared/store/appStore';
import { runProjectResets } from '../src/shared/store/resetRegistry';
import { _seedI18nMessagesForTest } from '../src/shared/i18n/useI18n';
import { loadYamlDocument } from '../src/shared/utils/yaml';
import zhResearchRaw from '../src/shared/i18n/zh-CN/research.yaml?raw';
import enResearchRaw from '../src/shared/i18n/en-US/research.yaml?raw';
import zhWorkbenchRaw from '../src/shared/i18n/zh-CN/workbench.yaml?raw';
import zhAgentRaw from '../src/shared/i18n/zh-CN/agent.yaml?raw';

const PROJECT_PATH = '/proj/wave20c-branch-ui';
const initialState = useAppStore.getState();

function seedI18n() {
  const research = loadYamlDocument(zhResearchRaw) as Record<string, unknown>;
  const enResearch = loadYamlDocument(enResearchRaw) as Record<string, unknown>;
  const workbench = loadYamlDocument(zhWorkbenchRaw) as Record<string, unknown>;
  const agent = loadYamlDocument(zhAgentRaw) as Record<string, unknown>;
  _seedI18nMessagesForTest('zh-CN', { ...workbench, ...agent, ...research });
  _seedI18nMessagesForTest('en-US', enResearch);
}

function makeCleanReport(runId = 'inq-b1', branchName = 'di/inq-b1'): BranchDryRunMergeReport {
  return {
    runId,
    branchName,
    baseCommitOid: 'aaa111',
    mainHeadOid: 'aaa111',
    branchHeadOid: 'bbb222',
    status: 'clean',
    canDirectMerge: true,
    changedFiles: [
      {
        filePath: 'settings/factions.md',
        status: 'modified',
        domain: 'setting_md',
        addedLines: 14,
        removedLines: 2,
        previewUnifiedDiff: '@@ -1,2 +1,4 @@\n+北境盐政新增暗税条款',
      },
    ],
    domainChanges: [
      { domain: 'setting_md', added: 0, modified: 1, deleted: 0, summary: '更新北境盐政条目' },
    ],
    journalOpCount: 1,
    journalOpsSummary: [
      { opId: 'op-1', kind: 'hindsight_retain_project', summary: '记录盐税暗线设定' },
    ],
    conflicts: [],
    lockedConflictCount: 0,
    generatedAt: '2026-12-05T09:00:00.000Z',
  };
}

function makeConflictReport(runId = 'inq-b1', branchName = 'di/inq-b1'): BranchDryRunMergeReport {
  return {
    ...makeCleanReport(runId, branchName),
    status: 'conflict',
    canDirectMerge: false,
    lockedConflictCount: 1,
    conflicts: [
      {
        id: 'cf-1',
        filePath: 'project.yaml',
        domain: 'creative_brief',
        fieldPath: 'world.harbor_tariff_rate',
        reason: 'locked_field_protected',
        mainSummary: '维持 15% 固定港口税',
        branchSummary: '战时临时上调至 30%',
        locked: true,
      },
      {
        id: 'cf-2',
        filePath: 'settings/factions.md',
        domain: 'setting_md',
        reason: 'both_modified',
        mainSummary: '盐枭受港务司监管',
        branchSummary: '盐枭改由边军直接收编',
      },
    ],
  };
}

function makeRun(
  overrides: Partial<DeepInquiryRunSummary> = {},
  branchMetadata?: DeepInquiryBranchMetadata,
): DeepInquiryRunSummary {
  return {
    runId: 'inq-b1',
    projectPath: PROJECT_PATH,
    slug: '20261205-salt-branch',
    mode: 'research',
    title: '北境盐税与军饷沙盒分支推演',
    rootQuestion: '如何重构港务司暗税与边军补给链？',
    genrePreset: 'worldbuilding-progressive',
    scalePreset: 'standard',
    status: 'completed',
    currentPhase: 'report',
    dualLoopRound: 2,
    activeSistersCount: 0,
    unreadResults: 0,
    pendingAuthorDecisionCount: 0,
    tokensSettled: 42_000,
    unlimitedCeiling: true,
    leaseHealth: 'healthy',
    artifactDirRelPath: 'research/20261205-salt-branch',
    ...(branchMetadata ? { branchMetadata } : {}),
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_060_000,
    ...overrides,
  };
}

function makeDetail(run: DeepInquiryRunSummary): DeepInquiryDetailResult {
  return {
    ok: true,
    run,
    nodes: [],
    edges: [],
    cards: [],
    contradictions: [],
    divergenceOptions: [],
    consultations: [],
    steerReceipts: [],
    sources: [],
    branchMetadata: run.branchMetadata,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('Wave 20C Shadow Branch Merge UI & Store', () => {
  const mockBridge = {
    createRun: vi.fn(),
    listRuns: vi.fn(),
    getRunDetail: vi.fn(),
    controlRun: vi.fn(),
    sendSteerMessage: vi.fn(),
    markSeen: vi.fn(),
    submitDecision: vi.fn(),
    consultCard: vi.fn(),
    promoteConsultation: vi.fn(),
    stageApplyPlan: vi.fn(),
    startReading: vi.fn(),
    runReadingAction: vi.fn(),
    listReadingSessions: vi.fn(),
    getReadingDetail: vi.fn(),
    promoteNoteToInquiry: vi.fn(),
    dispatchCardBoard: vi.fn(),
    branchDryRun: vi.fn(),
    branchMerge: vi.fn(),
    branchDiscard: vi.fn(),
    onEvent: vi.fn(() => () => {}),
  };

  beforeEach(() => {
    cleanup();
    vi.clearAllMocks();
    seedI18n();
    delete (window as unknown as Record<string, unknown>)[DEEP_CREATIVE_HANDOFF_WINDOW_KEY];
    mockBridge.listRuns.mockResolvedValue({ ok: true, runs: [] });
    mockBridge.getRunDetail.mockImplementation(async ({ runId }: { runId: string }) =>
      makeDetail(makeRun({ runId })),
    );
    mockBridge.createRun.mockImplementation(async (input) => ({
      ok: true,
      run: makeRun({ runId: 'inq-new', rootQuestion: input.rootQuestion }),
    }));
    vi.stubGlobal('closureDesktop', {
      ...(window.closureDesktop ?? {}),
      deepInquiry: mockBridge,
    });
    useAppStore.setState(
      {
        ...initialState,
        resolvedLocale: 'zh-CN',
        currentProject: {
          projectId: 'proj-main',
          name: '北境长歌',
          type: 'novel',
          path: PROJECT_PATH,
        } as never,
      },
      true,
    );
    runProjectResets();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('stays strictly silent-by-default on readonly/none runs and renders run-list pills only for active/ready states', () => {
    const readonlyRun = makeRun(
      { runId: 'inq-ro' },
      {
        workspaceMode: 'readonly_research',
        mergeStatus: 'none',
        commitCount: 0,
        journalOpCount: 0,
      },
    );
    const mergedRun = makeRun(
      { runId: 'inq-merged' },
      {
        workspaceMode: 'branch_workspace',
        branchName: 'di/inq-m',
        mergeStatus: 'merged',
        commitCount: 2,
        journalOpCount: 0,
      },
    );
    const cleanRun = makeRun(
      { runId: 'inq-clean' },
      {
        workspaceMode: 'branch_workspace',
        branchName: 'di/inq-c',
        mergeStatus: 'ready_clean',
        commitCount: 3,
        journalOpCount: 1,
      },
    );
    const conflictRun = makeRun(
      { runId: 'inq-cf' },
      {
        workspaceMode: 'branch_workspace',
        branchName: 'di/inq-f',
        mergeStatus: 'ready_conflict',
        commitCount: 2,
        journalOpCount: 0,
      },
    );

    const { container } = render(<BranchMergeActionBar run={readonlyRun} />);
    expect(container.firstChild).toBeNull();

    const noop = vi.fn().mockResolvedValue(null);
    render(
      <>
        <DeepInquiryRunListCard
          run={readonlyRun}
          onOpen={noop}
          onArchive={noop}
          onUnarchive={noop}
          onDelete={noop}
        />
        <DeepInquiryRunListCard
          run={mergedRun}
          onOpen={noop}
          onArchive={noop}
          onUnarchive={noop}
          onDelete={noop}
        />
        <DeepInquiryRunListCard
          run={cleanRun}
          onOpen={noop}
          onArchive={noop}
          onUnarchive={noop}
          onDelete={noop}
        />
        <DeepInquiryRunListCard
          run={conflictRun}
          onOpen={noop}
          onArchive={noop}
          onUnarchive={noop}
          onDelete={noop}
        />
      </>,
    );

    expect(screen.queryByTestId('di-run-branch-badge-inq-ro')).toBeNull();
    expect(screen.queryByTestId('di-run-branch-badge-inq-merged')).toBeNull();
    expect(
      screen.getByTestId('di-run-branch-badge-inq-clean').getAttribute('data-branch-merge-status'),
    ).toBe('ready_clean');
    expect(
      screen.getByTestId('di-run-branch-badge-inq-cf').getAttribute('data-branch-merge-status'),
    ).toBe('ready_conflict');
  });

  it('toggles launcher workspaceMode, forwards it on create, and locks to readonly on 00000 sandbox or world-sandbox', async () => {
    const { rerender } = render(<ScenarioLauncherSection />);

    const branchBtn = screen.getByTestId('di-workspace-mode-branch');
    const readonlyBtn = screen.getByTestId('di-workspace-mode-readonly');
    expect(branchBtn.getAttribute('aria-checked')).toBe('true');
    expect(screen.queryByTestId('di-workspace-mode-locked-hint')).toBeNull();

    fireEvent.click(readonlyBtn);
    expect(readonlyBtn.getAttribute('aria-checked')).toBe('true');

    const textarea = document.querySelector('textarea')!;
    fireEvent.change(textarea, { target: { value: '检核北境边军补给线漏洞' } });
    fireEvent.click(screen.getByTestId('di-start-run-btn'));

    await waitFor(() => expect(mockBridge.createRun).toHaveBeenCalledTimes(1));
    expect(mockBridge.createRun).toHaveBeenLastCalledWith(
      expect.objectContaining({
        projectPath: PROJECT_PATH,
        workspaceMode: 'readonly_research',
      }),
    );

    // Switch to world-sandbox -> auto-locks to readonly with concise explanation
    const worldSandboxCard = document.querySelector<HTMLElement>(
      '[data-scenario-id="world-sandbox"]',
    )!;
    fireEvent.click(worldSandboxCard);
    expect(screen.getByTestId('di-workspace-mode-readonly').getAttribute('aria-checked')).toBe(
      'true',
    );
    expect((screen.getByTestId('di-workspace-mode-branch') as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(screen.getByTestId('di-workspace-mode-locked-hint')).toBeTruthy();

    // Switch back to worldbuilding on 00000 showcase sandbox -> still forced readonly & disabled
    act(() => {
      useAppStore.setState({
        currentProject: {
          projectId: '00000',
          name: '示范书',
          type: 'novel',
          path: '/proj/00000-demo',
          isSandboxShowcase: true,
        } as never,
      });
    });
    rerender(<ScenarioLauncherSection />);
    fireEvent.click(document.querySelector<HTMLElement>('[data-scenario-id="worldbuilding"]')!);
    expect((screen.getByTestId('di-workspace-mode-branch') as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(screen.getByTestId('di-workspace-mode-locked-hint').textContent).toContain('示范书沙盒');

    // Direct store safeguard: never calls merge/discard IPC on 00000 sandbox
    const mergeRes = await useAppStore.getState().diDirectMergeInquiryBranch({ runId: 'inq-b1' });
    const discardRes = await useAppStore.getState().diDiscardInquiryBranch({ runId: 'inq-b1' });
    expect(mergeRes?.ok).toBe(false);
    expect(discardRes?.ok).toBe(false);
    expect(mockBridge.branchMerge).not.toHaveBeenCalled();
    expect(mockBridge.branchDiscard).not.toHaveBeenCalled();
  });

  it('expands change summary via dry-run, direct-merges cleanly, and refreshes active run to merged badge', async () => {
    const cleanReport = makeCleanReport();
    const run = makeRun(
      { runId: 'inq-b1', status: 'completed' },
      {
        workspaceMode: 'branch_workspace',
        branchName: 'di/inq-b1',
        mergeStatus: 'ready_clean',
        commitCount: 2,
        journalOpCount: 1,
      },
    );
    const mergedRun = makeRun(
      { runId: 'inq-b1', status: 'completed' },
      {
        workspaceMode: 'branch_workspace',
        branchName: 'di/inq-b1',
        mergeStatus: 'merged',
        commitCount: 2,
        journalOpCount: 1,
        mergeCommitOid: 'ccc333',
      },
    );
    mockBridge.branchDryRun.mockResolvedValue({ ok: true, report: cleanReport });
    mockBridge.branchMerge.mockResolvedValue({
      ok: true,
      mergeCommitOid: 'ccc333',
      report: cleanReport,
    });
    mockBridge.getRunDetail.mockResolvedValue(makeDetail(mergedRun));
    mockBridge.listRuns.mockResolvedValue({ ok: true, runs: [mergedRun] });

    useAppStore.setState({
      diRuns: [run],
      diCurrentRunId: run.runId,
      diCurrentDetail: makeDetail(run),
    });

    function Harness() {
      const current = useAppStore((s) => s.diCurrentDetail?.run ?? s.diRuns[0]!);
      return <BranchMergeActionBar run={current} />;
    }
    render(<Harness />);

    // Expand summary -> fetches dry-run, localizes domain badges (no raw snake_case), and renders diff + journal ops
    fireEvent.click(screen.getByTestId('di-branch-toggle-summary-btn'));
    await waitFor(() =>
      expect(mockBridge.branchDryRun).toHaveBeenCalledWith({
        projectPath: PROJECT_PATH,
        runId: 'inq-b1',
      }),
    );
    expect(await screen.findByTestId('di-branch-files-list')).toBeTruthy();
    expect(screen.getByTestId('di-branch-domain-badge-setting_md').textContent).toBe('设定集文档');
    expect(screen.getByTestId('di-branch-journal-ops-list')).toBeTruthy();
    fireEvent.click(screen.getByTestId('di-branch-diff-toggle-settings/factions.md'));
    expect(screen.getByTestId('di-branch-diff-preview-settings/factions.md').textContent).toContain(
      '北境盐政新增暗税条款',
    );

    // Click direct merge -> calls branchMerge with requireCleanDirectMerge: true and transitions to merged
    fireEvent.click(screen.getByTestId('di-branch-direct-merge-btn'));
    await waitFor(() =>
      expect(mockBridge.branchMerge).toHaveBeenCalledWith({
        projectPath: PROJECT_PATH,
        runId: 'inq-b1',
        requireCleanDirectMerge: true,
      }),
    );
    await waitFor(() =>
      expect(
        screen.getByTestId('di-branch-merge-bar').getAttribute('data-branch-merge-status'),
      ).toBe('merged'),
    );
    expect(screen.queryByTestId('di-branch-direct-merge-btn')).toBeNull();
    expect(screen.queryByTestId('di-branch-discard-btn')).toBeNull();
  });

  it('auto-switches ready_clean to ready_conflict with error banner when live re-check detects new conflicts, and hands off to Leader', async () => {
    const conflictReport = makeConflictReport();
    const run = makeRun(
      { runId: 'inq-b1', status: 'completed' },
      {
        workspaceMode: 'branch_workspace',
        branchName: 'di/inq-b1',
        mergeStatus: 'ready_clean',
        commitCount: 2,
        journalOpCount: 0,
      },
    );
    mockBridge.branchMerge.mockResolvedValue({
      ok: false,
      reason: 'not_clean_for_direct_merge',
      report: conflictReport,
    });
    useAppStore.setState({
      diRuns: [run],
      diCurrentRunId: run.runId,
      diCurrentDetail: makeDetail(run),
    });

    function Harness() {
      const current = useAppStore((s) => s.diCurrentDetail?.run ?? s.diRuns[0]!);
      return <BranchMergeActionBar run={current} />;
    }
    render(<Harness />);

    fireEvent.click(screen.getByTestId('di-branch-direct-merge-btn'));

    await waitFor(() =>
      expect(
        screen.getByTestId('di-branch-merge-bar').getAttribute('data-branch-merge-status'),
      ).toBe('ready_conflict'),
    );
    expect(screen.getByTestId('di-branch-error-banner')).toBeTruthy();
    expect(screen.getByTestId('di-branch-locked-conflict-badge')).toBeTruthy();
    expect(screen.queryByTestId('di-branch-direct-merge-btn')).toBeNull();
    // Conflict domain badges render localized labels (never raw creative_brief / setting_md)
    fireEvent.click(screen.getByTestId('di-branch-toggle-summary-btn'));
    expect(screen.getByTestId('di-branch-conflict-domain-cf-1').textContent).toBe('构思立项');
    expect(screen.getByTestId('di-branch-conflict-domain-cf-2').textContent).toBe('设定集文档');

    // Handoff to Leader chat routes structured prompt containing runId, branchName, conflict count, and deep_inquiry_read
    fireEvent.click(screen.getByTestId('di-branch-handoff-leader-btn'));
    const handoff = peekDeepCreativeHandoff();
    expect(handoff?.target).toBe('leader_chat');
    expect(handoff?.runId).toBe('inq-b1');
    expect(handoff?.prompt).toContain('inq-b1');
    expect(handoff?.prompt).toContain('di/inq-b1');
    expect(handoff?.prompt).toContain('deep_inquiry_read');
    expect(handoff?.prompt).toContain('2');
  });

  it('supports 2-click inline discard, compact focus-strip auto-hide after merge, and project-switch stale-response guards', async () => {
    const cleanReport = makeCleanReport('inq-strip', 'di/inq-strip');
    const stripRun = makeRun(
      { runId: 'inq-strip', status: 'completed' },
      {
        workspaceMode: 'branch_workspace',
        branchName: 'di/inq-strip',
        mergeStatus: 'ready_clean',
        commitCount: 1,
        journalOpCount: 0,
        mergeReport: cleanReport,
      },
    );
    const discardedRun = makeRun(
      { runId: 'inq-strip', status: 'completed' },
      {
        workspaceMode: 'branch_workspace',
        branchName: 'di/inq-strip',
        mergeStatus: 'discarded',
        commitCount: 1,
        journalOpCount: 0,
      },
    );
    mockBridge.branchDiscard.mockResolvedValue({
      ok: true,
      branchName: 'di/inq-strip',
      refDeleted: true,
    });
    mockBridge.listRuns.mockResolvedValue({ ok: true, runs: [discardedRun] });

    useAppStore.setState({ diRuns: [stripRun] });
    render(<DeepInquiryFocusStrip />);

    expect(screen.getByTestId('agent-di-focus-strip')).toBeTruthy();
    expect(screen.getByTestId('di-branch-merge-bar-compact')).toBeTruthy();
    expect(screen.queryByTestId('agent-di-focus-top-badge')).toBeNull();
    expect(screen.queryByTestId('agent-di-focus-reply-chat')).toBeNull();

    // First click opens inline confirm; cancel does not call IPC
    fireEvent.click(screen.getByTestId('di-branch-discard-btn'));
    expect(screen.getByTestId('di-branch-discard-confirm-strip')).toBeTruthy();
    fireEvent.click(screen.getByTestId('di-branch-discard-cancel-btn'));
    expect(mockBridge.branchDiscard).not.toHaveBeenCalled();

    // Confirm discard -> transitions run to discarded and focus strip becomes silent again
    fireEvent.click(screen.getByTestId('di-branch-discard-btn'));
    fireEvent.click(screen.getByTestId('di-branch-discard-confirm-btn'));
    await waitFor(() =>
      expect(mockBridge.branchDiscard).toHaveBeenCalledWith({
        projectPath: PROJECT_PATH,
        runId: 'inq-strip',
      }),
    );
    await waitFor(() => expect(screen.queryByTestId('agent-di-focus-strip')).toBeNull());

    // Project switch epoch guard: stale dry-run response must not write into new project state
    const pendingDryRun = deferred<{ ok: boolean; report: BranchDryRunMergeReport }>();
    mockBridge.branchDryRun.mockReturnValueOnce(pendingDryRun.promise);
    const reqPromise = useAppStore.getState().diBranchDryRun({ runId: 'inq-stale' });
    act(() => {
      useAppStore.setState({
        currentProject: {
          projectId: 'proj-other',
          name: '另一本书',
          type: 'novel',
          path: '/proj/other',
        } as never,
      });
      runProjectResets();
    });
    pendingDryRun.resolve({ ok: true, report: makeCleanReport('inq-stale', 'di/inq-stale') });
    await reqPromise;
    expect(useAppStore.getState().diBranchDryRunByRunId['inq-stale']).toBeUndefined();
  });

  it('transitions journal_replay_failed to failed state, localizes dual_track_adult_rejected in en-US, and shows neutral empty badge', async () => {
    const cleanReport = makeCleanReport('inq-r1', 'di/inq-r1');
    const replayRun = makeRun(
      { runId: 'inq-r1', status: 'completed' },
      {
        workspaceMode: 'branch_workspace',
        branchName: 'di/inq-r1',
        mergeStatus: 'ready_clean',
        commitCount: 2,
        journalOpCount: 1,
        mergeReport: cleanReport,
      },
    );
    const failedDetailRun = makeRun(
      { runId: 'inq-r1', status: 'completed' },
      {
        workspaceMode: 'branch_workspace',
        branchName: 'di/inq-r1',
        mergeStatus: 'failed',
        commitCount: 2,
        journalOpCount: 1,
        mergeCommitOid: 'm-oid-9',
        preMergeSnapshotOid: 'snap-8',
      },
    );
    mockBridge.branchMerge.mockResolvedValueOnce({
      ok: false,
      reason: 'journal_replay_failed',
      report: cleanReport,
      mergeCommitOid: 'm-oid-9',
      preMergeSnapshotOid: 'snap-8',
      error: 'op-1 failed',
    });
    mockBridge.getRunDetail.mockResolvedValueOnce(makeDetail(failedDetailRun));
    mockBridge.listRuns.mockResolvedValueOnce({ ok: true, runs: [failedDetailRun] });
    useAppStore.setState({
      diRuns: [replayRun],
      diCurrentRunId: 'inq-r1',
      diCurrentDetail: makeDetail(replayRun),
    });

    function Harness() {
      const current = useAppStore((s) => s.diCurrentDetail?.run ?? s.diRuns[0]!);
      return <BranchMergeActionBar run={current} />;
    }
    const { unmount } = render(<Harness />);
    fireEvent.click(screen.getByTestId('di-branch-direct-merge-btn'));
    await waitFor(() =>
      expect(
        screen.getByTestId('di-branch-merge-bar').getAttribute('data-branch-merge-status'),
      ).toBe('failed'),
    );
    expect(screen.queryByTestId('di-branch-direct-merge-btn')).toBeNull();
    expect(screen.getByTestId('di-branch-handoff-leader-btn')).toBeTruthy();
    expect(screen.getByTestId('di-branch-error-banner').textContent).toContain('回放失败');
    expect(mockBridge.getRunDetail).toHaveBeenCalled();
    unmount();

    // Structured res.reason localization takes precedence over raw zh-CN res.error under en-US
    mockBridge.branchMerge.mockResolvedValueOnce({
      ok: false,
      reason: 'dual_track_adult_rejected',
      error: '当前处于全龄尺度轨，已拒绝合并',
    });
    useAppStore.setState({ resolvedLocale: 'en-US' });
    await useAppStore.getState().diDirectMergeInquiryBranch({ runId: 'inq-r1' });
    expect(useAppStore.getState().diBranchErrorByRunId['inq-r1']).toContain(
      'All-ages rating track',
    );

    // Empty dry-run report renders neutral statusEmptyBadge and hides Direct Merge
    const emptyReport: BranchDryRunMergeReport = {
      ...cleanReport,
      runId: 'inq-empty',
      branchName: 'di/inq-empty',
      status: 'empty',
      canDirectMerge: false,
      changedFiles: [],
      domainChanges: [],
      journalOpCount: 0,
      journalOpsSummary: [],
    };
    const emptyRun = makeRun(
      { runId: 'inq-empty', status: 'completed' },
      {
        workspaceMode: 'branch_workspace',
        branchName: 'di/inq-empty',
        mergeStatus: 'ready_clean',
        commitCount: 0,
        journalOpCount: 0,
        mergeReport: emptyReport,
      },
    );
    useAppStore.setState({ resolvedLocale: 'zh-CN', diRuns: [emptyRun] });
    const emptyView = render(<BranchMergeActionBar run={emptyRun} />);
    expect(screen.getByTestId('di-branch-status-badge').textContent).toContain('无可合并变更');
    expect(screen.queryByTestId('di-branch-direct-merge-btn')).toBeNull();
    emptyView.unmount();

    // !report && error after failed dry-run omits misleading empty hint and keeps recheck retry button
    const retryRun = makeRun(
      { runId: 'inq-err', status: 'completed' },
      {
        workspaceMode: 'branch_workspace',
        branchName: 'di/inq-err',
        mergeStatus: 'ready_clean',
        commitCount: 1,
        journalOpCount: 0,
      },
    );
    const retryReport = makeCleanReport('inq-err', 'di/inq-err');
    mockBridge.branchDryRun
      .mockResolvedValueOnce({ ok: false, error: 'transient check failed' })
      .mockResolvedValueOnce({ ok: true, report: retryReport });
    useAppStore.setState({
      diRuns: [retryRun],
      diCurrentRunId: 'inq-err',
      diCurrentDetail: makeDetail(retryRun),
    });
    render(<BranchMergeActionBar run={retryRun} />);
    fireEvent.click(screen.getByTestId('di-branch-toggle-summary-btn'));
    expect(await screen.findByTestId('di-branch-error-banner')).toBeTruthy();
    expect(screen.queryByTestId('di-branch-empty-hint')).toBeNull();
    fireEvent.click(screen.getByTestId('di-branch-recheck-btn'));
    await waitFor(() => expect(mockBridge.branchDryRun).toHaveBeenCalledTimes(2));
    expect(await screen.findByTestId('di-branch-files-list')).toBeTruthy();
  });
});
