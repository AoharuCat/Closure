import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GatewayClaimUnlockCard } from '../src/features/agent-panel/GatewayClaimUnlockCard';
import { SourceUpdateAxisUsageSection } from '../src/features/source-updates/SourceUpdateAxisUsageSection';
import { SourceUpdateErrorNotice } from '../src/features/source-updates/SourceUpdateDetailParts';
import {
  shouldAutoPollSourceUpdates,
  useSourceUpdateAutoPoll,
} from '../src/features/source-updates/useSourceUpdateAutoPoll';
import { translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';
import { useSourceUpdatesStore } from '../src/shared/store/sourceUpdatesStore';
import { useToastStore } from '../src/shared/store/toastStore';

const listGatewayClaims = vi.fn();
const releaseGatewayClaim = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  useToastStore.setState({ toasts: [] });
  useAppStore.setState({
    currentProject: { projectId: '00001', path: '/proj', name: 'Test', type: 'novel' },
    projectOpenEpoch: 1,
    agentSessionId: 'sess-1',
    agentError: null,
    runtimeIncidentCards: [],
    agentMessages: [],
    resolvedLocale: 'zh-CN',
  });
  Object.defineProperty(window, 'closureDesktop', {
    configurable: true,
    value: {
      agent: { listGatewayClaims, releaseGatewayClaim },
    },
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  Reflect.deleteProperty(window, 'closureDesktop');
});

describe('GatewayClaimUnlockCard', () => {
  it('maps derived:* and field:* domains to plain-language labels and uses 写入保护 copy', async () => {
    listGatewayClaims.mockResolvedValue([
      {
        resourceId: 'derived:ep-1',
        toolId: '',
        holderInvocationId: 'inv-1',
        updatedAt: '2026-12-27T10:00:00.000Z',
        detail: 'unproven-builtin-effect',
        effects: [],
      },
      {
        resourceId: 'field:arc_registry',
        toolId: '',
        holderInvocationId: 'inv-2',
        updatedAt: '2026-12-27T10:01:00.000Z',
        detail: '',
        effects: [],
      },
      {
        resourceId: 'field:promise_registry',
        toolId: '',
        holderInvocationId: 'inv-3',
        updatedAt: '2026-12-27T10:02:00.000Z',
        detail: '',
        effects: [],
      },
      {
        resourceId: 'field:relationship_graph',
        toolId: '',
        holderInvocationId: 'inv-4',
        updatedAt: '2026-12-27T10:03:00.000Z',
        detail: '',
        effects: [],
      },
    ]);

    render(<GatewayClaimUnlockCard />);
    await waitFor(() => {
      expect(screen.getAllByTestId('gateway-claim-unlock-card')).toHaveLength(4);
    });
    expect(screen.getByTestId('gateway-claim-scroll-container').className).toContain(
      'gateway-claim-scroll',
    );
    expect(screen.getByTestId('gateway-claim-summary')).toHaveTextContent('待核验写入保护 · 4 项');
    expect(screen.getByText('章节衍生资料（第 1 章）')).toBeInTheDocument();
    expect(screen.getByText('设定字段：成长弧线')).toBeInTheDocument();
    expect(screen.getByText('设定字段：伏笔账本')).toBeInTheDocument();
    expect(screen.getByText('设定字段：人物关系网')).toBeInTheDocument();
    expect(screen.queryByText(/工具网关/)).toBeNull();
    expect(screen.getAllByText('写入保护').length).toBeGreaterThanOrEqual(4);

    fireEvent.click(screen.getByTestId('gateway-claim-toggle-btn'));
    expect(screen.queryByTestId('gateway-claim-scroll-container')).toBeNull();
    fireEvent.click(screen.getByTestId('gateway-claim-toggle-btn'));
    expect(screen.getAllByTestId('gateway-claim-unlock-card')).toHaveLength(4);
  });

  it('unlocks all claims sequentially and surfaces partial failures honestly', async () => {
    const items = [
      {
        resourceId: 'derived:ep-1',
        toolId: '',
        holderInvocationId: 'inv-1',
        updatedAt: '',
        detail: '',
        effects: [],
      },
      {
        resourceId: 'field:arc_registry',
        toolId: '',
        holderInvocationId: 'inv-2',
        updatedAt: '',
        detail: '',
        effects: [],
      },
    ];
    listGatewayClaims.mockResolvedValueOnce(items).mockResolvedValueOnce([items[1]!]);
    releaseGatewayClaim
      .mockResolvedValueOnce({ ok: true, releasedCount: 1 })
      .mockResolvedValueOnce({ ok: false, releasedCount: 0, error: 'still-busy' });

    render(<GatewayClaimUnlockCard />);
    await waitFor(() => {
      expect(screen.getByTestId('gateway-claim-unlock-all-btn')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId('gateway-claim-unlock-all-btn'));

    await waitFor(() => {
      expect(releaseGatewayClaim).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(screen.getAllByTestId('gateway-claim-unlock-card')).toHaveLength(1);
    });
    expect(useToastStore.getState().toasts.some((t) => t.level === 'warning')).toBe(true);
    expect(screen.getByTestId('gateway-claim-unlock-card')).toHaveAttribute(
      'data-resource-id',
      'field:arc_registry',
    );
  });
});

describe('useSourceUpdateAutoPoll', () => {
  it('uses self-scheduling timeouts, skips overlapping ticks, and stops cleanly when idle or unmounted', async () => {
    vi.useFakeTimers();
    let resolveFirst!: () => void;
    const onTick = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveFirst = resolve;
        }),
    );

    const { rerender, unmount } = renderHook(
      ({ active }) => useSourceUpdateAutoPoll({ active, intervalMs: 5000, onTick }),
      { initialProps: { active: true } },
    );

    expect(onTick).not.toHaveBeenCalled();
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(onTick).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    expect(onTick).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFirst();
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(onTick).toHaveBeenCalledTimes(2);

    rerender({ active: false });
    await act(async () => {
      vi.advanceTimersByTime(20_000);
    });
    expect(onTick).toHaveBeenCalledTimes(2);

    rerender({ active: true });
    unmount();
    await act(async () => {
      vi.advanceTimersByTime(20_000);
    });
    expect(onTick).toHaveBeenCalledTimes(2);
  });

  it('maps reconcile-in-progress to a calm notice and defaults axis usage disclosure collapsed', async () => {
    const tZh = (key: string, vars?: Record<string, string | number>) =>
      translate('zh-CN', key, vars);
    const reconcileNativeSourceUpdate = vi
      .fn()
      .mockRejectedValueOnce(new Error('native-source-update-reconcile-in-progress'));
    Object.defineProperty(window, 'closureDesktop', {
      configurable: true,
      value: { system: { reconcileNativeSourceUpdate } },
    });
    useSourceUpdatesStore.setState({
      sourceUpdatesError: null,
      sourceUpdatesControlBusy: false,
      sourceUpdatesView: {
        operation: { projectPath: '/proj', sessionId: 's1', originalRequestId: 'req-1' },
        conversationId: '1',
        submissionId: '1',
        inputEntryId: '1',
        packetHash: 'a'.repeat(64),
        state: 'recovery',
        facts: [],
        packet: {
          version: 1,
          purpose: 'source-update',
          actionId: 'a1',
          projectPath: '/proj',
          work: { namespace: 'project', registryId: '00001', workId: 'w1' },
          selections: [],
          stages: ['index'],
          recipe: { id: 'r', parser: 'p', sha256: 'a'.repeat(64) },
          steps: [],
          models: [],
          budget: null,
          sourceBasisSha256: 'a'.repeat(64),
          capturedAtMs: 1,
          unavailableStages: [],
        },
      },
    });
    await act(async () => {
      await useSourceUpdatesStore.getState().reconcileSourceUpdate();
    });
    expect(useSourceUpdatesStore.getState().sourceUpdatesError).toBe('reconcileInProgress');

    render(
      <>
        <SourceUpdateErrorNotice
          error="reconcileInProgress"
          hasPending={false}
          controlBusy={false}
          onRetryPending={vi.fn()}
          onRefresh={vi.fn()}
          t={tZh}
        />
        <SourceUpdateAxisUsageSection
          axisUsage={{
            operation: { projectPath: '/proj', sessionId: 's1', originalRequestId: 'req-1' },
            chapterId: 'ep-1',
            coverage: 'incomplete',
            gaps: ['unattributed-native-calls'],
            unattributedCallKeys: ['k1'],
            rows: [
              {
                stepId: 's1',
                axis: 'fact',
                qualification: 'unverified',
                accounting: 'unknown',
                gaps: ['native-completed-axis-proof-rejected', 'axis-usage-unsettled'],
                nativeCalls: [],
              },
            ],
          }}
          t={tZh}
        />
      </>,
    );
    expect(screen.getByRole('status')).toHaveTextContent('后台推进中');
    expect(screen.getByText(/存在未归属到本任务的调用记录/)).toBeInTheDocument();
    const toggle = screen.getByRole('button', { name: '展开各维度详情' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText(/本维度的完成记录未通过校验/)).toBeInTheDocument();
    expect(screen.getByText(/本维度用量记录尚未结算/)).toBeInTheDocument();
  });

  it('activates auto-poll for reconcileInProgress/recovery/unfinished/busy and preserves reconcileInProgress until terminal', async () => {
    const base = {
      projectPath: '/proj',
      viewState: 'recovery',
      latestResumeState: undefined,
      hasRunningGoal: false,
      hasRunningTask: false,
      busy: false,
      error: null as string | null,
    };
    expect(shouldAutoPollSourceUpdates(base)).toBe(false);
    expect(shouldAutoPollSourceUpdates({ ...base, error: 'reconcileInProgress' })).toBe(true);
    expect(shouldAutoPollSourceUpdates({ ...base, latestResumeState: 'unfinished' })).toBe(true);
    expect(shouldAutoPollSourceUpdates({ ...base, busy: true })).toBe(true);
    expect(shouldAutoPollSourceUpdates({ ...base, projectPath: undefined, busy: true })).toBe(
      false,
    );

    const hash = 'a'.repeat(64);
    const work = { namespace: 'project' as const, registryId: '00001', workId: 'w1' };
    const viewBase = {
      operation: { projectPath: '/proj', sessionId: 'a1', originalRequestId: 'a1#1' },
      conversationId: '1',
      submissionId: '1',
      inputEntryId: '1',
      packetHash: hash,
      state: 'recovery' as const,
      facts: [],
      packet: {
        version: 1 as const,
        purpose: 'source-update' as const,
        actionId: 'a1',
        projectPath: '/proj',
        work,
        selections: [
          {
            chapterId: 'ch-1',
            episodeId: 'ep-1',
            episodeIndex: 0,
            rawChapterSha256: hash,
            draftSha256: hash,
            sourceRefs: [
              {
                work,
                domain: 'chapter-file' as const,
                sourceId: 'ch-1',
                clock: 'chapter-file-sha' as const,
                revision: hash,
              },
            ],
          },
        ],
        stages: ['index' as const],
        recipe: { id: 'world-extractor-v1', parser: 'axis-extraction-v1', sha256: hash },
        steps: [],
        models: [],
        budget: null,
        sourceBasisSha256: hash,
        capturedAtMs: 1,
        unavailableStages: [],
      },
    };
    const readNativeSourceUpdate = vi
      .fn()
      .mockResolvedValueOnce({ ...viewBase, state: 'recovery' })
      .mockResolvedValueOnce({ ...viewBase, state: 'completed' });
    Object.defineProperty(window, 'closureDesktop', {
      configurable: true,
      value: { system: { readNativeSourceUpdate } },
    });
    useSourceUpdatesStore.setState({
      sourceUpdatesWork: work,
      sourceUpdatesView: viewBase,
      sourceUpdatesError: 'reconcileInProgress',
    });

    await act(async () => {
      await useSourceUpdatesStore.getState().refreshSourceUpdate();
    });
    expect(useSourceUpdatesStore.getState().sourceUpdatesError).toBe('reconcileInProgress');

    await act(async () => {
      await useSourceUpdatesStore.getState().refreshSourceUpdate();
    });
    expect(useSourceUpdatesStore.getState().sourceUpdatesError).toBeNull();
    expect(useSourceUpdatesStore.getState().sourceUpdatesView?.state).toBe('completed');
  });
});
