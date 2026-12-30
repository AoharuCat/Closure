// @vitest-environment jsdom
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RuntimeIncidentCardPayload } from '@closure/shared-contracts';
import { AgentAttentionRail } from '../src/features/agent-panel/AgentAttentionRail';
import { isDuplicateChainTailError } from '../src/features/agent-panel/agentAttentionChainDedup';
import { RuntimeIncidentCard } from '../src/features/agent-panel/RuntimeIncidentCard';
import { useAppStore } from '../src/shared/store/appStore';
import { __clearAgentEventTracks, handleAgentStreamEvent } from '../src/shared/store/agentEvents';
import {
  isSessionChatIncidentCard,
  omitSessionChatIncidentCards,
} from '../src/shared/store/sessionChatIncidentCards';
import { _seedI18nMessagesForTest, translate } from '../src/shared/i18n/useI18n';
import { loadYamlDocument } from '../src/shared/utils/yaml';
import zhAgentRaw from '../src/shared/i18n/zh-CN/agent.yaml?raw';

const PROJECT_PATH = 'C:/fixture/session-chat-incident';
const OTHER_PROJECT_PATH = 'C:/fixture/other-project';
const SESSION_ID = 'sess-main-life';
const initialState = useAppStore.getState();
const zhT = (key: string, params?: Record<string, string | number>) =>
  translate('zh-CN', key, params);

function wrapper({ children }: { children: ReactNode }) {
  return <FluentProvider theme={webLightTheme}>{children}</FluentProvider>;
}

function makeCard(overrides: Partial<RuntimeIncidentCardPayload> = {}): RuntimeIncidentCardPayload {
  return {
    incidentId: 'inc-life-1',
    projectPath: PROJECT_PATH,
    sessionId: SESSION_ID,
    subsystem: 'dialogue',
    tier: 'D',
    severity: 'error',
    category: 'provider',
    title: 'Runtime incident',
    summary: '旧对话错误文案',
    occurrences: 1,
    autoResumeState: 'none',
    actions: ['retry_manual', 'dismiss'],
    createdAtMs: 1_760_000_000_000,
    ...overrides,
  };
}

function wireStore(overrides: Partial<ReturnType<typeof useAppStore.getState>> = {}) {
  useAppStore.setState({
    ...initialState,
    resolvedLocale: 'zh-CN',
    projectOpenEpoch: 1,
    currentProject: {
      projectId: 'p-life',
      name: 'Life Book',
      type: 'novel',
      path: PROJECT_PATH,
    } as ReturnType<typeof useAppStore.getState>['currentProject'],
  });
  useAppStore.setState({
    agentSessionId: SESSION_ID,
    agentMessages: [],
    agentError: null,
    agentSessionStatus: 'idle',
    activeSessionRunning: false,
    sessionSwitching: false,
    agentViewReadonly: false,
    runtimeIncidentCards: [],
    ...overrides,
  });
}

function renderRail(props: Partial<Parameters<typeof AgentAttentionRail>[0]> = {}) {
  return (
    <AgentAttentionRail
      resolvedLocale="zh-CN"
      projectPath={PROJECT_PATH}
      sessionId={SESSION_ID}
      enhancedStatus="available"
      enhancedGoals={[]}
      onRetryEnhanced={vi.fn()}
      hasLiveChatEnhancedGoal={false}
      isDialoguePendingError={false}
      showNativeResponseUnavailable={false}
      showTurnStoppedLine={false}
      hasSessionTailError={false}
      error={null}
      generating={false}
      retryScope={{ sessionId: SESSION_ID, projectPath: PROJECT_PATH, disabled: false }}
      retryMessage={null}
      hasTurnCheckpoint={false}
      onRetryMessage={vi.fn()}
      onResumeContinue={vi.fn()}
      onResumeRerun={vi.fn()}
      onClearAgentError={vi.fn()}
      t={zhT}
      {...props}
    />
  );
}

describe('session chat incident single-source lifecycle', () => {
  const prevDesktop = (window as unknown as { closureDesktop?: unknown }).closureDesktop;

  beforeEach(() => {
    _seedI18nMessagesForTest('zh-CN', loadYamlDocument(zhAgentRaw) as Record<string, unknown>);
    __clearAgentEventTracks();
    wireStore();
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      agent: {
        streamAgentMessage: vi.fn(async () => ({ status: 'ok' })),
        truncateAgentSession: vi.fn(async () => ({ ok: true })),
        fetchAgentSession: vi.fn(async () => null),
      },
    };
  });

  afterEach(() => {
    cleanup();
    __clearAgentEventTracks();
    useAppStore.setState(initialState, true);
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = prevDesktop;
  });

  it('scopes isSessionChatIncidentCard and omitSessionChatIncidentCards strictly by session, project, and includeUnscoped', () => {
    const cards = [
      makeCard({ incidentId: 'same-dlg', subsystem: 'dialogue' }),
      makeCard({
        incidentId: 'same-prov-sessionless',
        subsystem: 'provider',
        sessionId: undefined,
      }),
      makeCard({
        incidentId: 'global-prov',
        subsystem: 'provider',
        sessionId: undefined,
        projectPath: undefined,
      }),
      makeCard({ incidentId: 'other-sess', subsystem: 'dialogue', sessionId: 'sess-other' }),
      makeCard({
        incidentId: 'other-proj',
        subsystem: 'provider',
        sessionId: undefined,
        projectPath: OTHER_PROJECT_PATH,
      }),
      makeCard({ incidentId: 'bg-di', subsystem: 'deep-inquiry' }),
    ];

    expect(
      isSessionChatIncidentCard(cards[2]!, 'sess-other', OTHER_PROJECT_PATH, {
        includeUnscoped: false,
      }),
    ).toBe(false);

    expect(
      omitSessionChatIncidentCards(cards, SESSION_ID, PROJECT_PATH)?.map((c) => c.incidentId),
    ).toEqual(['other-sess', 'other-proj', 'bg-di']);

    expect(
      omitSessionChatIncidentCards(cards, 'sess-other', PROJECT_PATH, {
        includeUnscoped: false,
      })?.map((c) => c.incidentId),
    ).toEqual(['same-dlg', 'same-prov-sessionless', 'global-prov', 'other-proj', 'bg-di']);

    expect(
      omitSessionChatIncidentCards(cards, 'sess-other', OTHER_PROJECT_PATH, {
        includeUnscoped: false,
      })?.map((c) => c.incidentId),
    ).toEqual([
      'same-dlg',
      'same-prov-sessionless',
      'global-prov',
      'other-sess',
      'other-proj',
      'bg-di',
    ]);
  });

  it('clears chat/provider cards on active run-started, normal done, clearAgentError, and truncateAgentMessages while preserving global provider cards on inactive run-started', async () => {
    const seed = () =>
      useAppStore.setState({
        runtimeIncidentCards: [
          makeCard({ incidentId: 'dlg-cur', subsystem: 'dialogue' }),
          makeCard({
            incidentId: 'prov-global',
            subsystem: 'provider',
            sessionId: undefined,
            projectPath: undefined,
          }),
          makeCard({ incidentId: 'dlg-other', subsystem: 'dialogue', sessionId: 'sess-other' }),
          makeCard({ incidentId: 'bg-di', subsystem: 'deep-inquiry' }),
        ],
      });

    // Inactive session run-started must NOT delete active view's global unscoped provider card.
    seed();
    act(() => {
      handleAgentStreamEvent(useAppStore, {
        type: 'run-started',
        projectPath: OTHER_PROJECT_PATH,
        sessionId: 'sess-other',
      });
    });
    expect(useAppStore.getState().runtimeIncidentCards.map((c) => c.incidentId)).toEqual([
      'dlg-cur',
      'prov-global',
      'dlg-other',
      'bg-di',
    ]);

    // Same-project inactive session run-started clears only its own explicit session card.
    act(() => {
      handleAgentStreamEvent(useAppStore, {
        type: 'run-started',
        projectPath: PROJECT_PATH,
        sessionId: 'sess-other',
      });
    });
    expect(useAppStore.getState().runtimeIncidentCards.map((c) => c.incidentId)).toEqual([
      'dlg-cur',
      'prov-global',
      'bg-di',
    ]);

    // Active run-started clears current session dialogue + global provider cards, keeps background card.
    seed();
    act(() => {
      handleAgentStreamEvent(useAppStore, {
        type: 'run-started',
        projectPath: PROJECT_PATH,
        sessionId: SESSION_ID,
      });
    });
    expect(useAppStore.getState().runtimeIncidentCards.map((c) => c.incidentId)).toEqual([
      'dlg-other',
      'bg-di',
    ]);

    // Error done preserves cards; normal done clears active chat/provider cards.
    seed();
    act(() => {
      handleAgentStreamEvent(useAppStore, {
        type: 'done',
        projectPath: PROJECT_PATH,
        sessionId: SESSION_ID,
        data: { status: 'error' } as never,
      });
    });
    expect(useAppStore.getState().runtimeIncidentCards).toHaveLength(4);

    act(() => {
      useAppStore.setState({ runOutcomeBySession: {} });
      handleAgentStreamEvent(useAppStore, {
        type: 'done',
        projectPath: PROJECT_PATH,
        sessionId: SESSION_ID,
        data: { status: 'completed' } as never,
      });
    });
    expect(useAppStore.getState().runtimeIncidentCards.map((c) => c.incidentId)).toEqual([
      'dlg-other',
      'bg-di',
    ]);

    // clearAgentError clears chat/provider cards regardless of text mismatch.
    seed();
    act(() => {
      useAppStore.setState({ agentError: 'unrelated-text', agentSessionStatus: 'error' });
      useAppStore.getState().clearAgentError();
    });
    expect(useAppStore.getState().runtimeIncidentCards.map((c) => c.incidentId)).toEqual([
      'dlg-other',
      'bg-di',
    ]);

    // truncateAgentMessages clears chat/provider cards alongside agentError.
    seed();
    useAppStore.setState({
      agentError: 'old-error',
      agentMessages: [{ id: 'u1', role: 'user', content: 'hi', createdAt: 1 }],
    });
    await act(async () => {
      await useAppStore.getState().truncateAgentMessages('u1');
    });
    expect(useAppStore.getState().agentError).toBeNull();
    expect(useAppStore.getState().runtimeIncidentCards.map((c) => c.incidentId)).toEqual([
      'dlg-other',
      'bg-di',
    ]);
  });

  it('sendAgentMessage retry clears old chat/provider cards immediately so no card resurfaces while thinking', async () => {
    const userMsg = { id: 'u-retry-1', role: 'user' as const, content: '继续写', createdAt: 1 };
    const streamMock = vi.fn(
      () =>
        new Promise<{ status: 'ok' }>(() => {
          // Hold pending to inspect running/thinking state immediately after retry.
        }),
    );
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      agent: { streamAgentMessage: streamMock },
    };
    useAppStore.setState({
      agentMessages: [userMsg],
      agentError: 'model-admission-denied:tool-refresh-offered-definition-mismatch',
      agentSessionStatus: 'error',
      runtimeIncidentCards: [
        makeCard({ incidentId: 'old-dlg', subsystem: 'dialogue' }),
        makeCard({
          incidentId: 'old-prov',
          subsystem: 'provider',
          sessionId: undefined,
          projectPath: undefined,
        }),
        makeCard({ incidentId: 'bg-di', subsystem: 'deep-inquiry' }),
      ],
    });

    await act(async () => {
      const dispatched = await useAppStore.getState().sendAgentMessage('继续写', {
        projectPath: PROJECT_PATH,
        sessionId: SESSION_ID,
        messageId: 'u-retry-1',
      });
      expect(dispatched).toBe(true);
    });

    const state = useAppStore.getState();
    expect(state.activeSessionRunning).toBe(true);
    expect(state.agentError).toBeNull();
    expect(state.runtimeIncidentCards.map((c) => c.incidentId)).toEqual(['bg-di']);

    render(renderRail({ generating: true }), { wrapper });
    expect(
      screen
        .getAllByTestId('runtime-incident-card')
        .map((el) => el.getAttribute('data-incident-id')),
    ).toEqual(['bg-di']);
  });

  it('hides dialogue/provider cards during generating or tail error, wires selective AlertBanner settings buttons, and disables retry_manual while running', () => {
    const openSettingsSection = vi.fn();
    useAppStore.setState({
      openSettingsSection,
      runtimeIncidentCards: [
        makeCard({ incidentId: 'dlg', subsystem: 'dialogue', summary: '完全不同的文案' }),
        makeCard({ incidentId: 'prov', subsystem: 'provider', summary: '另一段文案' }),
        makeCard({ incidentId: 'bg', subsystem: 'deep-inquiry', summary: '后台异常' }),
      ],
    });

    const { rerender } = render(renderRail({ generating: true }), { wrapper });
    expect(
      screen
        .getAllByTestId('runtime-incident-card')
        .map((el) => el.getAttribute('data-incident-id')),
    ).toEqual(['bg']);

    rerender(
      renderRail({
        hasSessionTailError: true,
        error: 'model-admission-denied:tool-refresh-offered-definition-mismatch',
      }),
    );
    const modelBtn = screen.getByTestId('agent-message-error-open-settings');
    expect(modelBtn).toHaveTextContent(zhT('agent.runtimeIncident.actions.openModelSettings'));
    fireEvent.click(modelBtn);
    expect(openSettingsSection).toHaveBeenCalledWith('model');
    expect(screen.getByTestId('agent-attention-rail-overflow')).toHaveTextContent('+1');

    openSettingsSection.mockClear();
    rerender(
      renderRail({
        hasSessionTailError: true,
        error: 'cli-acp-location-unsupported',
      }),
    );
    const netBtn = screen.getByTestId('agent-message-error-open-settings');
    expect(netBtn).toHaveTextContent(zhT('agent.runtimeIncident.actions.openNetworkSettings'));
    fireEvent.click(netBtn);
    expect(openSettingsSection).toHaveBeenCalledWith('research');

    for (const nonSettingsErr of [
      'model request admission denied: run-budget-native-operation-tool-effect-unknown',
      'turn-parent-cancel-generation-mismatch',
      'admission-latch',
      'cancelled',
    ]) {
      rerender(renderRail({ hasSessionTailError: true, error: nonSettingsErr }));
      expect(screen.queryByTestId('agent-message-error-open-settings')).toBeNull();
    }

    cleanup();
    const onRetryManual = vi.fn();
    useAppStore.setState({
      activeSessionRunning: true,
      runtimeIncidentCards: [makeCard({ incidentId: 'inc-run', subsystem: 'dialogue' })],
    });
    const cardView = render(<RuntimeIncidentCard onRetryManual={onRetryManual} />);
    const btnRunning = screen.getByTestId('runtime-incident-action-retry_manual');
    expect(btnRunning).toBeDisabled();
    fireEvent.click(btnRunning);
    expect(onRetryManual).not.toHaveBeenCalled();

    useAppStore.setState({ activeSessionRunning: false });
    cardView.rerender(<RuntimeIncidentCard onRetryManual={onRetryManual} retryDisabled={true} />);
    const btnDisabled = screen.getByTestId('runtime-incident-action-retry_manual');
    expect(btnDisabled).toBeDisabled();
    fireEvent.click(btnDisabled);
    expect(onRetryManual).not.toHaveBeenCalled();
  });

  it('Run 30: hides continueFromCheckpoint on non-resumable chain error and dedups wrapped admission-denied tail errors', () => {
    expect(
      isDuplicateChainTailError({
        error: 'model request admission denied: native-chapter-author-revoked',
        isBrokenCheckpointError: false,
        chainRun: {
          sessionId: SESSION_ID,
          runId: 'run-1',
          status: 'error',
          errorMessage: 'Chapter chain failed: native-chapter-author-revoked',
        },
      }),
    ).toBe(true);
    expect(
      isDuplicateChainTailError({
        error: 'model request admission denied: reason-a',
        isBrokenCheckpointError: false,
        chainRun: {
          sessionId: SESSION_ID,
          runId: 'run-1',
          status: 'error',
          errorMessage: 'model request admission denied: reason-b',
        },
      }),
    ).toBe(false);

    render(
      <AgentAttentionRail
        resolvedLocale="zh-CN"
        projectPath={PROJECT_PATH}
        sessionId={SESSION_ID}
        inlineChainRun={{
          sessionId: SESSION_ID,
          runId: 'run-u',
          status: 'error',
          resumable: false,
          errorMessage: 'transient-upstream-error',
        }}
        enhancedStatus="idle"
        enhancedGoals={[]}
        onRetryEnhanced={vi.fn()}
        hasLiveChatEnhancedGoal={false}
        isDialoguePendingError={false}
        showNativeResponseUnavailable={false}
        showTurnStoppedLine={false}
        hasSessionTailError
        error="different-tail-error"
        generating={false}
        retryScope={{ sessionId: SESSION_ID, projectPath: PROJECT_PATH, disabled: false }}
        retryMessage={{ id: 'u-1', content: '再试一次' }}
        hasTurnCheckpoint
        onRetryMessage={vi.fn()}
        onResumeContinue={vi.fn()}
        onResumeRerun={vi.fn()}
        onClearAgentError={vi.fn()}
        t={zhT}
      />,
      { wrapper },
    );
    expect(
      screen.queryByRole('button', { name: zhT('agent.turnResume.continueFromCheckpoint') }),
    ).toBeNull();
    expect(screen.getByRole('button', { name: zhT('agent.retry') })).toBeVisible();
  });
});
