// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createStore } from 'zustand/vanilla';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeepInquiryDesktopApi, DeepInquiryProposalPayload } from '@closure/shared-contracts';
import { AgentMessages } from '../src/features/agent-panel/AgentMessages';
import { DeepInquiryProposalCard } from '../src/features/agent-panel/DeepInquiryProposalCard';
import { useAppStore } from '../src/shared/store/appStore';
import {
  buildDeepInquiryProposalKey,
  useDeepInquiryStore,
  DI_PROPOSAL_STATES_STORAGE_KEY,
  type DeepInquiryState as DeepInquirySlice,
} from '../src/shared/store/deepInquiryStore';
import { createDomainStoreProxy } from './helpers/domainStoreProxy';
import { runProjectResets } from '../src/shared/store/resetRegistry';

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

type TestSliceState = DeepInquirySlice & {
  currentProject: { path: string } | null;
};

const PROJECT_A = '/proj/proposal-persist-a';
const PROJECT_B = '/proj/proposal-persist-b';
const initialAppState = useAppStore.getState();

function makeProposal(
  overrides: Partial<DeepInquiryProposalPayload> = {},
): DeepInquiryProposalPayload {
  return {
    proposalId: 'prop-1',
    title: '宗门大比多线暗杀推演',
    reasonSummary: '涉及四名角色不在场证明交叉核验',
    rootQuestion: '三方刺客在同一时辰动手的动机与破绽',
    genrePreset: 'mystery-asymmetry',
    estimatedMinutes: 4,
    suggestedSisters: 4,
    relatedDocsCount: 2,
    ...overrides,
  };
}

function makeProposalMessage(id: string, proposal: DeepInquiryProposalPayload = makeProposal()) {
  return {
    id,
    role: 'assistant' as const,
    content: `这是建议正文。\n<DEEP_INQUIRY_PROPOSAL>${JSON.stringify(proposal)}</DEEP_INQUIRY_PROPOSAL>`,
    settledHistory: true,
  };
}

function createFreshSliceStore(projectPath: string | null = PROJECT_A) {
  return createDomainStoreProxy<TestSliceState>(useDeepInquiryStore, ['currentProject'], {
    currentProject: projectPath ? { path: projectPath } : null,
  });
}

function createMockBridge(
  runId = 'inq-persisted-42',
  ok = true,
  error?: string,
): DeepInquiryDesktopApi {
  return {
    createRun: vi.fn().mockResolvedValue(
      ok
        ? {
            ok: true,
            run: {
              runId,
              projectPath: PROJECT_A,
              slug: 'persisted-42',
              mode: 'research',
              title: '宗门大比多线暗杀推演',
              rootQuestion: '三方刺客在同一时辰动手的动机与破绽',
              genrePreset: 'mystery-asymmetry',
              scalePreset: 'standard',
              status: 'running',
              currentPhase: 'plan',
              dualLoopRound: 1,
              activeSistersCount: 4,
              unreadResults: 0,
              pendingAuthorDecisionCount: 0,
              tokensSettled: 0,
              unlimitedCeiling: true,
              leaseHealth: 'healthy',
              artifactDirRelPath: 'research/persisted-42',
              createdAtMs: Date.now(),
              updatedAtMs: Date.now(),
            },
          }
        : { ok: false, error: error ?? 'bridge create failed' },
    ),
    listRuns: vi.fn().mockResolvedValue({ ok: true, runs: [] }),
    getRunDetail: vi.fn().mockResolvedValue({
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
    controlRun: vi.fn(),
    sendSteerMessage: vi.fn(),
    markSeen: vi.fn(),
    submitDecision: vi.fn(),
    consultCard: vi.fn(),
    promoteConsultation: vi.fn(),
    stageApplyPlan: vi.fn(),
    startReading: vi.fn(),
    listReadingDocs: vi.fn().mockResolvedValue({ ok: true, docs: [] }),
    syncReadingTurnToChat: vi.fn().mockResolvedValue({ ok: true, notified: true }),
    runReadingAction: vi.fn(),
    listReadingSessions: vi.fn().mockResolvedValue({ ok: true, sessions: [] }),
    getReadingDetail: vi.fn(),
    promoteNoteToInquiry: vi.fn(),
    dispatchCardBoard: vi.fn(),
    onEvent: vi.fn().mockReturnValue(() => {}),
  };
}

describe('DeepInquiryProposalCard persistence & scoped key isolation', () => {
  let mockBridge: DeepInquiryDesktopApi;

  beforeEach(() => {
    cleanup();
    window.localStorage.removeItem(DI_PROPOSAL_STATES_STORAGE_KEY);
    useAppStore.setState({ ...initialAppState }, true);
    useDeepInquiryStore.setState({ diProposalsById: {} });
    mockBridge = createMockBridge();
    (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
      deepInquiry: mockBridge,
    };
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: {
        path: PROJECT_A,
        name: 'PersistProjA',
        createdAt: '2026-11-28T00:00:00Z',
        updatedAt: '2026-11-28T00:00:00Z',
      } as never,
    });
    // Project switch triggers runProjectResets(), which clears agentSessionId; set active session afterward.
    useAppStore.setState({
      agentSessionId: 'sid-1',
    });
  });

  afterEach(() => {
    cleanup();
    window.localStorage.removeItem(DI_PROPOSAL_STATES_STORAGE_KEY);
    vi.restoreAllMocks();
  });

  it('persists dismissed state across simulated window close & reopen (fresh store + project reset)', () => {
    const { unmount } = render(
      <AgentMessages
        messages={[makeProposalMessage('msg-dismiss-1')]}
        error={null}
        loading={false}
      />,
    );

    expect(screen.getByTestId('di-proposal-card')).toBeTruthy();
    fireEvent.click(
      document.querySelector('[data-proposal-dismiss="prop-1"]') as HTMLButtonElement,
    );
    expect(screen.getByTestId('di-proposal-dismissed')).toBeTruthy();
    unmount();

    const expectedKey = buildDeepInquiryProposalKey({
      projectPath: PROJECT_A,
      sessionId: 'sid-1',
      messageId: 'msg-dismiss-1',
      proposalId: 'prop-1',
    });

    // 1. Fresh store creation (cold boot) hydrates persisted dismissed state
    const coldStore = createFreshSliceStore(PROJECT_A);
    expect(coldStore.getState().diProposalsById[expectedKey]).toEqual({ status: 'dismissed' });

    // 2. Project reset on reopen / switch never wipes persisted proposal states
    useDeepInquiryStore.setState({ diProposalsById: {} });
    runProjectResets();
    expect(useDeepInquiryStore.getState().diProposalsById[expectedKey]).toEqual({
      status: 'dismissed',
    });

    // 3. Re-opening session sid-1 and rendering historical message stays dismissed (no resurrection)
    useAppStore.setState({ agentSessionId: 'sid-1' });
    render(
      <AgentMessages
        messages={[makeProposalMessage('msg-dismiss-1')]}
        error={null}
        loading={false}
      />,
    );
    expect(screen.getByTestId('di-proposal-dismissed')).toBeTruthy();
    expect(screen.queryByTestId('di-proposal-card')).toBeNull();
  });

  it('persists started state with runId across simulated window close & reopen', async () => {
    const { unmount } = render(
      <AgentMessages
        messages={[makeProposalMessage('msg-start-1')]}
        error={null}
        loading={false}
      />,
    );

    fireEvent.click(
      document.querySelector('[data-proposal-confirm="prop-1"]') as HTMLButtonElement,
    );

    await waitFor(() => {
      expect(mockBridge.createRun).toHaveBeenCalledTimes(1);
      expect(document.querySelector('[data-proposal-confirm="prop-1"]')).toBeNull();
    });
    unmount();

    const expectedKey = buildDeepInquiryProposalKey({
      projectPath: PROJECT_A,
      sessionId: 'sid-1',
      messageId: 'msg-start-1',
      proposalId: 'prop-1',
    });

    const coldStore = createFreshSliceStore(PROJECT_A);
    expect(coldStore.getState().diProposalsById[expectedKey]).toEqual({
      status: 'started',
      runId: 'inq-persisted-42',
    });

    useAppStore.setState({ diProposalsById: {} });
    runProjectResets();
    useAppStore.setState({ agentSessionId: 'sid-1' });

    render(
      <AgentMessages
        messages={[makeProposalMessage('msg-start-1')]}
        error={null}
        loading={false}
      />,
    );
    expect(document.querySelector('[data-proposal-confirm="prop-1"]')).toBeNull();
    expect(document.querySelector('.di-upgrade-proposal-card__started')).toBeTruthy();
  });

  it('isolates identical proposalId ("prop-1") across different messageIds, sessionIds, and projects', () => {
    const k1 = buildDeepInquiryProposalKey({
      projectPath: PROJECT_A,
      sessionId: 'sid-1',
      messageId: 'm-1',
      proposalId: 'prop-1',
    });
    const k2 = buildDeepInquiryProposalKey({
      projectPath: PROJECT_A,
      sessionId: 'sid-1',
      messageId: 'm-2',
      proposalId: 'prop-1',
    });
    const k3 = buildDeepInquiryProposalKey({
      projectPath: PROJECT_A,
      sessionId: 'sid-2',
      messageId: 'm-1',
      proposalId: 'prop-1',
    });
    const k4 = buildDeepInquiryProposalKey({
      projectPath: PROJECT_B,
      sessionId: 'sid-1',
      messageId: 'm-1',
      proposalId: 'prop-1',
    });

    expect(new Set([k1, k2, k3, k4]).size).toBe(4);
    expect(buildDeepInquiryProposalKey({ proposalId: 'prop-1' })).toBe('prop-1');

    // Two messages in the same session both have proposalId "prop-1"
    const { rerender } = render(
      <AgentMessages
        messages={[makeProposalMessage('m-1'), makeProposalMessage('m-2')]}
        error={null}
        loading={false}
      />,
    );

    const dismissButtons = document.querySelectorAll('[data-proposal-dismiss="prop-1"]');
    expect(dismissButtons).toHaveLength(2);

    // Dismiss only the first message's proposal
    fireEvent.click(dismissButtons[0] as HTMLButtonElement);
    expect(screen.getAllByTestId('di-proposal-dismissed')).toHaveLength(1);
    expect(screen.getAllByTestId('di-proposal-card')).toHaveLength(1);

    // Switch session: same messageId "m-1" + proposalId "prop-1" in sid-2 must remain idle
    useAppStore.setState({ agentSessionId: 'sid-2' });
    rerender(
      <AgentMessages messages={[makeProposalMessage('m-1')]} error={null} loading={false} />,
    );
    expect(screen.getByTestId('di-proposal-card')).toBeTruthy();
    expect(screen.queryByTestId('di-proposal-dismissed')).toBeNull();
  });

  it('does not persist transient starting or error states into localStorage', async () => {
    const failingBridge = createMockBridge('unused', false, 'temporary RPC outage');
    (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
      deepInquiry: failingBridge,
    };

    const key = buildDeepInquiryProposalKey({
      projectPath: PROJECT_A,
      sessionId: 'sid-1',
      messageId: 'msg-transient',
      proposalId: 'prop-1',
    });

    // Directly set starting and idle+error via slice action
    useDeepInquiryStore.getState().diSetProposalState(key, { status: 'starting' });
    expect(window.localStorage.getItem(DI_PROPOSAL_STATES_STORAGE_KEY)).toBeNull();

    useDeepInquiryStore
      .getState()
      .diSetProposalState(key, { status: 'idle', error: 'temporary failure' });
    expect(window.localStorage.getItem(DI_PROPOSAL_STATES_STORAGE_KEY)).toBeNull();

    // Also verify failed UI click does not pollute localStorage
    render(<DeepInquiryProposalCard proposal={makeProposal()} messageId="msg-transient" />);
    fireEvent.click(
      document.querySelector('[data-proposal-confirm="prop-1"]') as HTMLButtonElement,
    );

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('temporary RPC outage');
    });
    expect(window.localStorage.getItem(DI_PROPOSAL_STATES_STORAGE_KEY)).toBeNull();

    // Fresh store sees clean idle state (no stale starting/error)
    const coldStore = createFreshSliceStore(PROJECT_A);
    expect(coldStore.getState().diProposalsById[key]).toBeUndefined();
  });

  it('caps persisted entries at 300 most recent and tolerates corrupted or unavailable storage', () => {
    const store = createFreshSliceStore(PROJECT_A);
    for (let i = 1; i <= 310; i += 1) {
      store.getState().diSetProposalState(
        buildDeepInquiryProposalKey({
          projectPath: PROJECT_A,
          sessionId: 'sid-cap',
          messageId: `m-${i}`,
          proposalId: 'prop-1',
        }),
        { status: 'dismissed' },
      );
    }

    const raw = window.localStorage.getItem(DI_PROPOSAL_STATES_STORAGE_KEY);
    expect(raw).toBeTruthy();
    const parsed = JSON.parse(raw!) as Record<string, unknown>;
    expect(Object.keys(parsed)).toHaveLength(300);

    const oldestKey = buildDeepInquiryProposalKey({
      projectPath: PROJECT_A,
      sessionId: 'sid-cap',
      messageId: 'm-1',
      proposalId: 'prop-1',
    });
    const newestKey = buildDeepInquiryProposalKey({
      projectPath: PROJECT_A,
      sessionId: 'sid-cap',
      messageId: 'm-310',
      proposalId: 'prop-1',
    });
    expect(parsed[oldestKey]).toBeUndefined();
    expect(parsed[newestKey]).toBeDefined();

    // Corrupted JSON & bare legacy in-memory key fallback
    window.localStorage.setItem(DI_PROPOSAL_STATES_STORAGE_KEY, '{broken-json');
    const resilientStore = createFreshSliceStore(PROJECT_A);
    expect(resilientStore.getState().diProposalsById).toEqual({});

    useDeepInquiryStore.getState().diSetProposalState('prop-legacy', { status: 'dismissed' });
    render(
      <DeepInquiryProposalCard
        proposal={makeProposal({ proposalId: 'prop-legacy' })}
        messageId="m-legacy"
      />,
    );
    expect(screen.getByTestId('di-proposal-dismissed')).toBeTruthy();
  });

  it('routes deep-read proposals with docIds to startReading and opens reading workbench', async () => {
    const startReading = vi.fn().mockResolvedValue({
      ok: true,
      session: {
        sessionId: 'read-prop-99',
        projectPath: PROJECT_A,
        slug: 'read-99',
        title: '精读《世界设定集》',
        docIds: ['inbox/worldbook.pdf'],
        sourceSessionId: 'sid-1',
        status: 'active',
        turnCount: 1,
        artifactDirRelPath: 'reading/read-99',
        createdAtMs: Date.now(),
        updatedAtMs: Date.now(),
      },
      outline: [],
      turns: [],
    });
    (mockBridge.startReading as ReturnType<typeof vi.fn>).mockImplementation(startReading);

    const readProposal = makeProposal({
      proposalId: 'prop-read-1',
      scenarioId: 'deep-read',
      title: '精读《世界设定集》',
      rootQuestion: '梳理世界设定集里的核心势力矛盾',
      docIds: ['inbox/worldbook.pdf'],
    });
    render(<DeepInquiryProposalCard proposal={readProposal} messageId="m-read-1" />);

    expect(screen.getByText('开启深度共读')).toBeTruthy();
    fireEvent.click(
      document.querySelector('[data-proposal-confirm="prop-read-1"]') as HTMLButtonElement,
    );

    await waitFor(() => {
      expect(startReading).toHaveBeenCalledWith(
        expect.objectContaining({
          projectPath: PROJECT_A,
          docIds: ['inbox/worldbook.pdf'],
          title: '精读《世界设定集》',
          focusPrompt: '梳理世界设定集里的核心势力矛盾',
          initialAction: 'overview',
          sourceSessionId: 'sid-1',
        }),
      );
    });
    expect(mockBridge.createRun).not.toHaveBeenCalled();

    const openBtn = await waitFor(() => {
      const el = document.querySelector(
        '[data-proposal-open-reading="read-prop-99"]',
      ) as HTMLButtonElement | null;
      expect(el).toBeTruthy();
      return el!;
    });
    expect(useDeepInquiryStore.getState().diWorkbenchMode).toBe('read');
    expect(useDeepInquiryStore.getState().diCurrentReadingId).toBe('read-prop-99');

    useDeepInquiryStore.setState({ diWorkbenchMode: 'inquiry', diCurrentReadingId: null });
    fireEvent.click(openBtn);
    expect(useDeepInquiryStore.getState().diWorkbenchMode).toBe('read');
    expect(useDeepInquiryStore.getState().diCurrentReadingId).toBe('read-prop-99');

    // Cold boot + runProjectResets() must preserve readingSessionId in localStorage
    const expectedKey = buildDeepInquiryProposalKey({
      projectPath: PROJECT_A,
      sessionId: 'sid-1',
      messageId: 'm-read-1',
      proposalId: 'prop-read-1',
    });
    const coldStore = createFreshSliceStore(PROJECT_A);
    expect(coldStore.getState().diProposalsById[expectedKey]).toEqual({
      status: 'started',
      readingSessionId: 'read-prop-99',
    });
    useDeepInquiryStore.setState({ diProposalsById: {} });
    runProjectResets();
    expect(useDeepInquiryStore.getState().diProposalsById[expectedKey]).toEqual({
      status: 'started',
      readingSessionId: 'read-prop-99',
    });
  });

  it('opens read workbench with handoff when deep-read proposal has no matching docId', async () => {
    useDeepInquiryStore.setState({ diCurrentReadingId: 'stale-read-1' });
    const readProposal = makeProposal({
      proposalId: 'prop-read-missing',
      scenarioId: 'deep-read',
      title: '精读未导入资料',
      rootQuestion: '分析未知文件',
    });
    render(<DeepInquiryProposalCard proposal={readProposal} messageId="m-read-missing" />);

    fireEvent.click(
      document.querySelector('[data-proposal-confirm="prop-read-missing"]') as HTMLButtonElement,
    );

    await waitFor(() => {
      expect(useDeepInquiryStore.getState().diWorkbenchMode).toBe('read');
      expect(useDeepInquiryStore.getState().diCurrentReadingId).toBeNull();
    });
    expect(mockBridge.startReading).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(document.querySelector('[data-proposal-confirm="prop-read-missing"]')).toBeTruthy();
  });
});
