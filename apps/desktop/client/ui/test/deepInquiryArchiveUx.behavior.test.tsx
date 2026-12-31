// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DeepInquiryDesktopApi,
  DeepInquiryDetailResult,
  DeepInquiryRunSummary,
  DeleteDeepInquiryRunResult,
  ResearchActivitySummary,
} from '@closure/shared-contracts';
import { DeepCreativeView } from '../src/features/deep-creative/DeepCreativeView';
import { useAppStore } from '../src/shared/store/appStore';
import { useDeepInquiryStore } from '../src/shared/store/deepInquiryStore';
import { useModalStackStore } from '../src/shared/store/modalStackStore';
import { translate } from '../src/shared/i18n/useI18n';
import type { DeepInquiryRunSummaryWithArchive } from '../src/shared/api/deepInquiryApi';

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
if (typeof window !== 'undefined' && typeof window.ResizeObserver !== 'function') {
  Object.defineProperty(window, 'ResizeObserver', {
    value: ResizeObserverStub,
    configurable: true,
    writable: true,
  });
}

const PROJECT_A = '/proj/novel-alpha';
const PROJECT_B = '/proj/novel-beta';
const initialState = useAppStore.getState();
const initialDiState = useDeepInquiryStore.getState();

function makeRun(
  overrides: Partial<DeepInquiryRunSummaryWithArchive> = {},
): DeepInquiryRunSummaryWithArchive {
  return {
    runId: 'inq-active-1',
    projectPath: PROJECT_A,
    slug: '20261129-active-run',
    mode: 'research',
    title: '王都盐税危机推演',
    rootQuestion: '盐税上调后边镇是否哗变？',
    genrePreset: 'worldbuilding-progressive',
    scalePreset: 'standard',
    status: 'completed',
    currentPhase: 'report',
    dualLoopRound: 1,
    activeSistersCount: 0,
    unreadResults: 0,
    pendingAuthorDecisionCount: 0,
    tokensSettled: 42_000,
    unlimitedCeiling: true,
    leaseHealth: 'healthy',
    artifactDirRelPath: 'research/20261129-active-run',
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_050_000,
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
  };
}

type MockBridge = DeepInquiryDesktopApi & {
  deleteDeepInquiryRun: ReturnType<
    typeof vi.fn<
      (input: { projectPath: string; runId: string }) => Promise<DeleteDeepInquiryRunResult>
    >
  >;
};

describe('Deep Inquiry Archive, Run Card, Launcher & Project Isolation UX', () => {
  let runsStore: DeepInquiryRunSummaryWithArchive[];
  let legacyActivities: ResearchActivitySummary[];
  let mockBridge: MockBridge;

  beforeEach(() => {
    cleanup();
    useAppStore.setState(initialState, true);
    useDeepInquiryStore.setState(initialDiState, true);
    useModalStackStore.setState({ entries: [] });
    runsStore = [];
    legacyActivities = [];

    mockBridge = {
      createRun: vi.fn().mockImplementation(async (input) => {
        const created = makeRun({
          runId: 'inq-created-1',
          projectPath: input.projectPath,
          title: input.title ?? '新建推演任务',
          rootQuestion: input.rootQuestion,
        });
        runsStore = [created, ...runsStore];
        return { ok: true, run: created };
      }),
      listRuns: vi.fn().mockImplementation(async ({ projectPath }) => ({
        ok: true,
        runs: runsStore.filter((r) => r.projectPath === projectPath),
      })),
      getRunDetail: vi.fn().mockImplementation(async ({ runId }) => {
        const found = runsStore.find((r) => r.runId === runId);
        return found
          ? makeDetail(found)
          : {
              ok: false,
              error: 'not found',
              nodes: [],
              edges: [],
              cards: [],
              contradictions: [],
              divergenceOptions: [],
              consultations: [],
              steerReceipts: [],
              sources: [],
            };
      }),
      controlRun: vi.fn().mockImplementation(async (input) => {
        let updated: DeepInquiryRunSummary | undefined;
        runsStore = runsStore.map((r) => {
          if (r.runId !== input.runId) return r;
          if (input.action === 'archive') {
            updated = { ...r, archivedAtMs: 1_700_000_999_000 };
            return updated;
          }
          if (input.action === 'unarchive') {
            const copy: DeepInquiryRunSummary = { ...r };
            delete copy.archivedAtMs;
            updated = copy;
            return updated;
          }
          updated = r;
          return r;
        });
        return { ok: true, run: updated };
      }),
      deleteDeepInquiryRun: vi.fn().mockImplementation(async ({ runId }) => {
        runsStore = runsStore.filter((r) => r.runId !== runId);
        return {
          ok: true,
          deleted: true,
          runId,
          removedDbRows: 1,
          removedArtifactPaths: [],
        };
      }),
      sendSteerMessage: vi.fn().mockResolvedValue({ ok: true }),
      markSeen: vi.fn().mockResolvedValue({ ok: true }),
      submitDecision: vi.fn().mockResolvedValue({ ok: true }),
      consultCard: vi.fn().mockResolvedValue({ ok: true }),
      promoteConsultation: vi.fn().mockResolvedValue({
        ok: true,
        nodes: [],
        edges: [],
        cards: [],
        contradictions: [],
        divergenceOptions: [],
        consultations: [],
        steerReceipts: [],
        sources: [],
      }),
      stageApplyPlan: vi.fn().mockResolvedValue({ ok: true, stagedCount: 0 }),
      startReading: vi.fn().mockResolvedValue({ ok: true, turns: [] }),
      runReadingAction: vi.fn().mockResolvedValue({ ok: true, turns: [] }),
      listReadingSessions: vi.fn().mockResolvedValue({ ok: true, sessions: [] }),
      getReadingDetail: vi.fn().mockResolvedValue({ ok: true, turns: [] }),
      promoteNoteToInquiry: vi.fn().mockResolvedValue({ ok: true }),
      dispatchCardBoard: vi.fn().mockResolvedValue({
        ok: true,
        runId: 'b-1',
        boardTitle: 'b',
        status: 'running',
        cards: [],
      }),
      onEvent: vi.fn().mockReturnValue(() => {}),
    };

    (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
      deepInquiry: mockBridge,
      research: {
        activityList: vi.fn().mockImplementation(async () => ({ activities: legacyActivities })),
      },
    };

    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: {
        projectId: 'proj-a',
        path: PROJECT_A,
        name: 'Novel Alpha',
        createdAt: '2026-11-29T00:00:00Z',
        updatedAt: '2026-11-29T00:00:00Z',
      } as never,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('uses unified Fluent TabList across inquiry, read, and legacy archive modes with zero legacy raw mode buttons', async () => {
    render(<DeepCreativeView onClose={vi.fn()} />);

    const headerEl = await screen.findByTestId('di-mode-header');
    expect(headerEl).toBeTruthy();
    expect(screen.getByRole('tablist')).toBeTruthy();
    expect(screen.getByTestId('di-mode-inquiry').getAttribute('aria-selected')).toBe('true');

    fireEvent.click(screen.getByTestId('di-mode-read'));
    expect(screen.getByTestId('di-mode-read').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('di-mode-header')).toBe(headerEl);

    fireEvent.click(screen.getByTestId('di-mode-legacy'));
    expect(await screen.findByTestId('di-archive-view')).toBeTruthy();
    expect(screen.getByTestId('di-mode-header')).toBe(headerEl);
    expect(headerEl.classList.contains('di-legacy-switch-bar')).toBe(true);
    expect(screen.getByRole('tablist')).toBeTruthy();
    expect(screen.getByTestId('di-mode-legacy').getAttribute('aria-selected')).toBe('true');
    // Every mode tab must be a real Fluent Tab (role="tab"), never a raw fallback button
    const modeTabs = Array.from(document.querySelectorAll('.di-mode-tab'));
    expect(modeTabs.length).toBe(3);
    for (const tab of modeTabs) {
      expect(tab.getAttribute('role')).toBe('tab');
    }
  });

  it('hides the run list when clicking + 新建推演, provides ← 返回推演记录, and removes emoji from worldSandboxTitle', async () => {
    expect(translate('zh-CN', 'deepCreative.v2.scenarios.worldSandboxTitle')).not.toContain('⚔️');
    expect(translate('en-US', 'deepCreative.v2.scenarios.worldSandboxTitle')).not.toContain('⚔️');

    runsStore = [makeRun()];
    render(<DeepCreativeView onClose={vi.fn()} />);

    expect(await screen.findByTestId('di-runs-list')).toBeTruthy();
    expect(screen.queryByTestId('di-scenario-launcher')).toBeNull();

    // Click "+ 新建推演": run list must hide completely (no overlap), launcher + back button appear
    fireEvent.click(screen.getByTestId('di-new-inquiry-btn'));
    expect(screen.queryByTestId('di-runs-list')).toBeNull();
    expect(screen.getByTestId('di-scenario-launcher')).toBeTruthy();
    expect(screen.getByTestId('di-back-to-runs-btn')).toBeTruthy();

    // 7th scenario card title renders cleanly without sword emoji
    const sandboxCard = document.querySelector('[data-scenario-id="world-sandbox"]');
    expect(sandboxCard?.textContent).toContain('世界沙盘多方博弈推演');
    expect(sandboxCard?.textContent).not.toContain('⚔️');

    // Click "← 返回推演记录": returns to run list cleanly
    fireEvent.click(screen.getByTestId('di-back-to-runs-btn'));
    expect(screen.getByTestId('di-runs-list')).toBeTruthy();
    expect(screen.queryByTestId('di-scenario-launcher')).toBeNull();
  });

  it('renders non-nested run card, supports archive/unarchive, right-click context menu, and modalStack-registered delete dialog', async () => {
    const activeRun = makeRun({ runId: 'inq-1', title: '北境防线推演' });
    runsStore = [activeRun];

    render(<DeepCreativeView onClose={vi.fn()} />);

    const row = (await screen.findByText('北境防线推演')).closest('.di-run-row') as HTMLElement;
    expect(row.tagName).toBe('DIV');
    // Verify zero nested <button> inside <button>
    const nestedButtons = row.querySelectorAll('button button');
    expect(nestedButtons.length).toBe(0);

    // Right-click opens shared ContextMenu with Open / Archive / Delete
    fireEvent.contextMenu(row, { clientX: 120, clientY: 160 });
    expect(await screen.findByRole('menuitem', { name: '打开推演' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: '归档' })).toBeTruthy();
    const deleteMenuItem = screen.getByRole('menuitem', { name: '删除' });
    expect(deleteMenuItem).toBeTruthy();

    // Clicking Archive via button moves run out of active list into archive view
    fireEvent.click(screen.getByTestId('di-run-archive-inq-1'));
    await waitFor(() => {
      expect(mockBridge.controlRun).toHaveBeenCalledWith({
        projectPath: PROJECT_A,
        runId: 'inq-1',
        action: 'archive',
      });
    });

    // Active list becomes empty -> shows launcher
    expect(await screen.findByTestId('di-scenario-launcher')).toBeTruthy();

    // Switch to Legacy Archive tab -> archived run is shown (and zero "+ 新建活动" button)
    fireEvent.click(screen.getByTestId('di-mode-legacy'));
    expect(await screen.findByTestId('di-archived-runs-list')).toBeTruthy();
    expect(screen.getByText('北境防线推演')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /新建活动/ })).toBeNull();

    // Open archived run -> enters detail view; Back returns to legacy archive tab
    fireEvent.click(screen.getByText('北境防线推演').closest('button')!);
    expect(await screen.findByTestId('di-run-detail')).toBeTruthy();
    fireEvent.click(screen.getByTestId('di-detail-back-btn'));
    expect(await screen.findByTestId('di-archive-view')).toBeTruthy();

    // Restore (unarchive) from archive view -> calls controlRun(unarchive) and moves back to active
    fireEvent.click(screen.getByTestId('di-run-unarchive-inq-1'));
    await waitFor(() => {
      expect(mockBridge.controlRun).toHaveBeenCalledWith({
        projectPath: PROJECT_A,
        runId: 'inq-1',
        action: 'unarchive',
      });
    });

    // Archive page is now empty -> clean empty state without create button
    expect(await screen.findByText('暂无已归档的推演任务')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /新建活动/ })).toBeNull();

    // Switch back to Inquiry tab -> restored run is visible again, test delete dialog + modalStackStore
    fireEvent.click(screen.getByTestId('di-mode-inquiry'));
    expect(await screen.findByText('北境防线推演')).toBeTruthy();

    fireEvent.click(screen.getByTestId('di-run-delete-inq-1'));
    expect(await screen.findByTestId('di-delete-dialog-inq-1')).toBeTruthy();
    expect(
      useModalStackStore.getState().entries.some((e) => e.id === 'di-delete-run-dialog-inq-1'),
    ).toBe(true);
    expect(mockBridge.deleteDeepInquiryRun).not.toHaveBeenCalled();

    // Confirm delete -> invokes deleteDeepInquiryRun and removes run
    fireEvent.click(screen.getByTestId('di-delete-confirm-inq-1'));
    await waitFor(() => {
      expect(mockBridge.deleteDeepInquiryRun).toHaveBeenCalledWith({
        projectPath: PROJECT_A,
        runId: 'inq-1',
      });
    });
    await waitFor(() => {
      expect(screen.queryByText('北境防线推演')).toBeNull();
    });
    expect(
      useModalStackStore.getState().entries.some((e) => e.id === 'di-delete-run-dialog-inq-1'),
    ).toBe(false);
  });

  it('shows archived runs (including migrated v1 runs) in read-only archive view with zero legacy create buttons', async () => {
    runsStore = [
      makeRun({ runId: 'inq-arch-1', title: '已归档推演甲', archivedAtMs: 1_700_000_888_000 }),
      makeRun({
        runId: 'v1:legacy-act-1',
        title: '旧版世界观考据活动',
        archivedAtMs: 1_700_000_123_000,
      }),
    ];
    useDeepInquiryStore.setState({ diWorkbenchMode: 'legacy' });

    render(<DeepCreativeView onClose={vi.fn()} />);

    expect(await screen.findByTestId('di-archived-runs-list')).toBeTruthy();
    expect(screen.getByText('已归档推演甲')).toBeTruthy();
    expect(screen.getByText('旧版世界观考据活动')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /新建活动/ })).toBeNull();
  });

  it('clears diCurrentRunId and diCurrentDetail when archiving or deleting the currently open run', async () => {
    const run = makeRun({ runId: 'inq-open-1' });
    runsStore = [run];
    useDeepInquiryStore.setState({
      diRuns: [run],
      diCurrentRunId: 'inq-open-1',
      diCurrentDetail: makeDetail(run),
    });

    await act(async () => {
      await useDeepInquiryStore.getState().diArchiveRun('inq-open-1');
    });
    expect(useDeepInquiryStore.getState().diCurrentRunId).toBeNull();
    expect(useDeepInquiryStore.getState().diCurrentDetail).toBeNull();

    // Re-open and delete
    useDeepInquiryStore.setState({
      diCurrentRunId: 'inq-open-1',
      diCurrentDetail: makeDetail(run),
    });
    await act(async () => {
      await useDeepInquiryStore.getState().diDeleteRun('inq-open-1');
    });
    expect(useDeepInquiryStore.getState().diCurrentRunId).toBeNull();
    expect(useDeepInquiryStore.getState().diCurrentDetail).toBeNull();
    expect(useDeepInquiryStore.getState().diRuns.some((r) => r.runId === 'inq-open-1')).toBe(false);
  });

  it('resets local workbench and launcher state cleanly when switching novel projects', async () => {
    runsStore = [
      makeRun({ runId: 'inq-a', projectPath: PROJECT_A, title: '项目 A 推演' }),
      makeRun({ runId: 'inq-b', projectPath: PROJECT_B, title: '项目 B 推演' }),
    ];

    render(<DeepCreativeView onClose={vi.fn()} />);

    expect(await screen.findByText('项目 A 推演')).toBeTruthy();
    // Enter launcher in Project A and type draft text
    fireEvent.click(screen.getByTestId('di-new-inquiry-btn'));
    const textarea = screen.getByPlaceholderText(/用自然语言写下你想推演的设定细节/);
    fireEvent.change(textarea, { target: { value: '项目 A 的草稿问题不应泄漏' } });
    expect((textarea as HTMLTextAreaElement).value).toBe('项目 A 的草稿问题不应泄漏');

    // Switch project to Project B -> DeepInquiryWorkbench remounts cleanly via key={projectPath}
    act(() => {
      useAppStore.setState({
        currentProject: {
          projectId: 'proj-b',
          path: PROJECT_B,
          name: 'Novel Beta',
          createdAt: '2026-11-29T00:00:00Z',
          updatedAt: '2026-11-29T00:00:00Z',
        } as never,
      });
    });

    // Project B shows its own run list (showLauncherWhenHasRuns was reset!)
    expect(await screen.findByText('项目 B 推演')).toBeTruthy();
    expect(screen.queryByTestId('di-scenario-launcher')).toBeNull();

    // Opening launcher in Project B must start with clean empty input
    fireEvent.click(screen.getByTestId('di-new-inquiry-btn'));
    const nextTextarea = screen.getByPlaceholderText(
      /用自然语言写下你想推演的设定细节/,
    ) as HTMLTextAreaElement;
    expect(nextTextarea.value).toBe('');
  });
});
